import type { BrowserContext, Page } from 'playwright-core';
import { cleanHost, isBlockedUrl, isLikelyMediaUrl } from '@easyplay/core';
import { BrowserHost, isLowProcEnv } from './browser';
import { SiteSession, type SiteEvent, type SiteOpenOptions, type SiteSnapshot } from './site';
import { BRIDGE_BINDING, BRIDGE_SCRIPT } from './bridge';
import { loadSiteAssets } from './assets';
import { isImageStreamUrl } from '../unpng';
import type { Blocklist } from '../hagezi';
import type { Logger } from '../util';
import { Semaphore, assertSafeUrl, assertSafeUrlAsync, isBlockedUrlTarget, isLoopbackHostname } from '../ssrf';

const ROUTE_SCHEME_RE = /^(?:https?|wss?):/i;
const SAFE_LOCAL_SCHEME_RE = /^(?:data|blob|about):/i;
const MAX_BROWSER_SESSIONS = 4;
const LIGHT_ASSET_RE = /\.(woff2?|ttf|otf|eot|ico|svg|map)(\?|$)/i;
const LIGHT_TRACKER_RE =
  /(?:cloudflareinsights\.com|hotjar\.com|clarity\.ms|intercom\.io|disqus\.com|sentry\.io|crisp\.chat|facebook\.net|google-analytics\.com|googletagmanager\.com|doubleclick\.net|segment\.io|mixpanel\.com|amplitude\.com|bugsnag\.com|datadoghq\.com|tawk\.to|zendesk\.com)/i;
const LIGHT_SEG_RE = /\.(ts|m4s|m4a|aac)(\?|#|$)/i;
const LIGHT_KEEP_RE = /\.(m3u8|mpd|mp4|png)(\?|#|$)/i;
const LIGHT_BLOCK_RT = new Set(['font', 'ping', 'cspviolationreport']);

/** Owns the shared persistent Chromium context, adblock/SSRF routing, spare tab pool, and open SiteSessions. */
export class SiteManager {
  private host: BrowserHost;
  private context: BrowserContext | null = null;
  private starting: Promise<BrowserContext> | null = null;
  private sessions = new Map<string, SiteSession>();
  private sessionReleases = new Map<string, () => void>();
  private readonly sessionSem = new Semaphore(MAX_BROWSER_SESSIONS, 24);
  private owned = new WeakSet<Page>();
  private expecting = 0;
  private sweeper: NodeJS.Timeout | null = null;
  private sparePages: Page[] = [];
  private warmingSpare = 0;
  private lastError = '';
  private onManifestFn?: (url: string, body: string, headers: Record<string, string>) => void;

  constructor(
    private readonly hostDataDir: string,
    private readonly blocklist: Blocklist,
    private readonly log: Logger,
    private readonly broadcast: (type: string, data: unknown) => void,
    private readonly adblockOffFor: (host: string) => boolean = () => false,
    private readonly smoothVideo: () => boolean = () => true,
    private readonly browserProxy: () => string | undefined = () => undefined,
    private readonly noteChallenge: (host: string) => void = () => undefined,
    private readonly nativePlayerOffFor: (host: string) => boolean = () => false,
    private readonly lateHosts: () => Promise<string[]> = async () => []
  ) {
    this.host = new BrowserHost({ dataDir: hostDataDir, log, proxy: browserProxy() });
    this.ensureSweeper();
  }

  private ensureSweeper(): void {
    if (this.sweeper) return;
    this.sweeper = setInterval(() => this.sweep(), 60_000);
    this.sweeper.unref?.();
  }

  private async ctx(): Promise<BrowserContext> {
    if (this.context) return this.context;
    if (this.starting) return this.starting;
    this.starting = this.setup();
    try {
      this.context = await this.starting;
      return this.context;
    } finally {
      this.starting = null;
    }
  }

  private async setup(): Promise<BrowserContext> {
    const context = await this.host.getContext();
    context.on('close', () => {
      if (this.context === context) this.context = null;
    });

    await context.exposeBinding(BRIDGE_BINDING, (source, msg: unknown) => {
      this.sessionForPage((source as { page?: Page }).page)?.handleBridge(msg as Record<string, never>);
    });

    const assets = loadSiteAssets();
    const late = await Promise.race([
      this.lateHosts().catch(() => [] as string[]),
      new Promise<string[]>((r) => { const tm = setTimeout(() => r([]), 600); tm.unref?.(); })
    ]);
    // Bundle all init scripts into a single CDP call to cut browser startup latency
    await context.addInitScript({
      content: [
        `window.__epClean = ${this.smoothVideo() ? 'true' : 'false'};`,
        BRIDGE_SCRIPT,
        `window.__apLate = ${JSON.stringify(late)};`,
        assets.roles,
        assets.spatnav,
        assets.frame
      ].join('\n;\n')
    });

    await context.route('**/*', async (route) => {
      try {
        const request = route.request();
        const url = request.url();
        if (SAFE_LOCAL_SCHEME_RE.test(url)) return route.continue().catch(() => undefined);
        if (!ROUTE_SCHEME_RE.test(url)) return route.abort('blockedbyclient').catch(() => undefined);
        let session: SiteSession | undefined;
        try {
          session = this.sessionForPage(request.frame()?.page());
        } catch {
          /* service worker requests have no frame */
        }
        let reqHost: string;
        try {
          reqHost = new URL(url).hostname;
        } catch {
          return route.abort('blockedbyclient').catch(() => undefined);
        }
        // Fast synchronous checks first (literal IP/SSRF, lightweight asset/tracker drop, adblock)
        // BEFORE awaiting async DNS resolution — avoids 40-80 wasted DNS lookups on blocked ads.
        const allowLoopback = session
          ? Boolean(session.allowLoopback && isLoopbackHostname(session.initialHost))
          : [...this.sessions.values()].some((s) => s.allowLoopback && isLoopbackHostname(s.initialHost));
        const httpEquiv = url.replace(/^ws(s?):/i, 'http$1:');
        if (isBlockedUrlTarget(httpEquiv, { allowLoopback, allowPrivate: false })) {
          return route.abort('blockedbyclient').catch(() => undefined);
        }
        if (session?.isLightweight) {
          const rt = request.resourceType();
          if (
            LIGHT_BLOCK_RT.has(rt) ||
            (rt === 'image' && !isImageStreamUrl(url) && !isLikelyMediaUrl(url)) ||
            LIGHT_ASSET_RE.test(url) ||
            LIGHT_TRACKER_RE.test(url) ||
            (LIGHT_SEG_RE.test(url) && !LIGHT_KEEP_RE.test(url))
          ) {
            return route.abort('blockedbyclient').catch(() => undefined);
          }
        }
        const owner = session?.siteHost ?? '';
        const ownerClean = owner ? cleanHost(owner) : '';
        const hostClean = cleanHost(reqHost);
        const exempt =
          (owner && (this.adblockOffFor(owner) || (ownerClean && this.adblockOffFor(ownerClean)))) ||
          this.adblockOffFor(reqHost) ||
          (hostClean && this.adblockOffFor(hostClean));
        if (!exempt && (isBlockedUrl(url) || this.blocklist.blocked(reqHost))) {
          session?.noteBlocked();
          return route.abort('blockedbyclient').catch(() => undefined);
        }
        try {
          await assertSafeUrlAsync(httpEquiv, { allowLoopback, allowPrivate: false });
        } catch {
          return route.abort('blockedbyclient').catch(() => undefined);
        }
        return route.continue().catch(() => undefined);
      } catch {
        return route.abort('blockedbyclient').catch(() => undefined);
      }
    });

    context.on('page', (page) => {
      if (this.owned.has(page) || this.expecting > 0) return;
      void page.close().catch(() => undefined);
    });

    this.log.info('site engine ready');
    return context;
  }

  available(): boolean {
    return this.host.available();
  }

  setOnManifest(fn: (url: string, body: string, headers: Record<string, string>) => void): void {
    this.onManifestFn = fn;
  }

  warmup(): void {
    if (this.available()) {
      void this.ctx().then((c) => this.warmSparePage(c)).catch(() => undefined);
    }
  }

  private warmSparePage(context: BrowserContext): void {
    const targetPool = isLowProcEnv() ? 2 : 3;
    this.sparePages = this.sparePages.filter((p) => !p.isClosed());
    while (this.sparePages.length + this.warmingSpare < targetPool) {
      this.warmingSpare += 1;
      this.expecting += 1;
      void context
        .newPage()
        .then((page) => {
          if (!this.context || page.isClosed() || this.sparePages.length >= targetPool) {
            void page.close().catch(() => undefined);
            return;
          }
          this.owned.add(page);
          page.on('close', () => {
            this.owned.delete(page);
            this.sparePages = this.sparePages.filter((p) => p !== page);
          });
          this.sparePages.push(page);
        })
        .catch(() => undefined)
        .finally(() => {
          this.expecting -= 1;
          this.warmingSpare = Math.max(0, this.warmingSpare - 1);
        });
    }
  }

  private async takePage(context: BrowserContext): Promise<Page> {
    while (this.sparePages.length > 0) {
      const page = this.sparePages.shift()!;
      if (!page.isClosed()) {
        this.warmSparePage(context);
        return page;
      }
    }
    this.expecting += 1;
    try {
      const page = await context.newPage();
      this.owned.add(page);
      page.on('close', () => this.owned.delete(page));
      this.warmSparePage(context);
      return page;
    } finally {
      this.expecting -= 1;
    }
  }

  why(): string {
    return this.host.available() ? this.lastError : this.host.why();
  }

  private releaseSessionSlot(id: string): void {
    const rel = this.sessionReleases.get(id);
    if (!rel) return;
    this.sessionReleases.delete(id);
    rel();
  }

  async open(opts: SiteOpenOptions, listener?: (e: SiteEvent) => void): Promise<SiteSnapshot> {
    assertSafeUrl(opts.url, { allowLoopback: Boolean(opts.allowLoopback) });
    const release = await this.sessionSem.acquire();
    let sessionId = '';
    try {
      const context = await this.ctx();
      const session: SiteSession = new SiteSession(
        () => this.takePage(context),
        this.log,
        opts,
        (event) => {
          listener?.(event);
          this.onEvent(event, session.isSilent);
        },
        (host) => this.nativePlayerOffFor(host),
        this.onManifestFn
      );
      sessionId = session.id;
      this.sessionReleases.set(session.id, release);
      this.sessions.set(session.id, session);
      try {
        return await session.start();
      } catch (err) {
        this.lastError = (err as Error).message;
        this.sessions.delete(session.id);
        await session.close();
        this.releaseSessionSlot(session.id);
        throw err;
      }
    } catch (err) {
      if (sessionId) this.releaseSessionSlot(sessionId);
      else release();
      throw err;
    }
  }

  get(id: string): SiteSession | undefined {
    return this.sessions.get(id);
  }

  list(): SiteSnapshot[] {
    return [...this.sessions.values()].map((s) => s.snapshot());
  }

  async close(id: string): Promise<boolean> {
    const session = this.sessions.get(id);
    if (!session) return false;
    this.sessions.delete(id);
    await session.close();
    this.releaseSessionSlot(id);
    return true;
  }

  async resetBrowser(): Promise<void> {
    await this.closeAll();
    this.host = new BrowserHost({ dataDir: this.hostDataDir, log: this.log, proxy: this.browserProxy() });
    this.ensureSweeper();
  }

  async clearWebsiteData(): Promise<void> {
    await this.closeAll();
    await this.host.clearData();
    this.host = new BrowserHost({ dataDir: this.hostDataDir, log: this.log, proxy: this.browserProxy() });
    this.ensureSweeper();
  }

  async closeAll(): Promise<void> {
    if (this.starting) {
      await Promise.race([
        this.starting.catch(() => undefined),
        new Promise<void>((r) => setTimeout(r, 5000).unref?.())
      ]);
    }
    this.context = null;
    const spares = this.sparePages.splice(0);
    for (const spare of spares) if (!spare.isClosed()) await spare.close().catch(() => undefined);
    for (const session of [...this.sessions.values()]) await session.close();
    this.sessions.clear();
    for (const id of [...this.sessionReleases.keys()]) this.releaseSessionSlot(id);
    if (this.sweeper) {
      clearInterval(this.sweeper);
      this.sweeper = null;
    }
    await this.host.close();
  }

  private onEvent(event: SiteEvent, silent = false): void {
    if (event.kind === 'state') {
      if (event.site.challenged) {
        const host = cleanHost(event.site.url);
        if (host) this.noteChallenge(host);
      }
      if (!silent) {
        this.broadcast('site', event.site);
        if (event.ready) this.broadcast('site:ready', event.site);
      }
    } else if (event.kind === 'close') {
      this.sessions.delete(event.id);
      this.releaseSessionSlot(event.id);
      if (!silent) this.broadcast('site:close', { id: event.id });
    }
  }

  private sessionForPage(page: Page | null | undefined): SiteSession | undefined {
    if (!page) return undefined;
    for (const session of this.sessions.values()) if (session.ownsPage(page)) return session;
    return undefined;
  }

  private sweep(): void {
    for (const [id, session] of this.sessions) {
      if (session.idleMs() > 10 * 60_000) void this.close(id);
    }
  }
}
