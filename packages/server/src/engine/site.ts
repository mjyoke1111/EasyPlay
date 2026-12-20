import type { Page } from 'playwright-core';
import { detectStreamType, isLikelyMediaUrl, isAudioLabel, isTrailerOrPromoUrl, DESKTOP_UA } from '@easyplay/core';
import type { StreamCandidate, SiteSubtitle } from '@easyplay/core';
import { Sniffer, type SniffHit } from '../sniffer';
import { isImageStreamUrl } from '../unpng';
import { loadSiteAssets } from './assets';
import { computeMinVodSec, probeManifestText } from './racer-probe';
import type { Logger } from '../util';
import { assertSafeUrl } from '../ssrf';
import {
  CAND_MIME_RE,
  CAND_URL_RE,
  CHALLENGE_PROBE_SCRIPT,
  DASH_CT_RE,
  FATAL_NAV_RE,
  HLS_HEAD_RE,
  HTTP_SCHEME_RE as HTTP_RE,
  JUNK_QUAL_RE,
  MANIFEST_CT_RE,
  MEDIA_EXT_RE,
  MPD_HEAD_RE,
  STATIC_ASSET_RE,
  VIDEO_CT_RE
} from './constants';

export type SiteStep = 'idle' | 'loading' | 'searching' | 'starting' | 'ready' | 'failed';

export interface SiteServer {
  k: string;
  label: string;
  kind: 's' | 'q' | 'a' | string;
  on: boolean;
  has4k?: boolean;
}

export interface SiteStreamCandidate extends StreamCandidate {
  qualityHeight?: number;
  qualityLabel?: string;
  bandwidth?: number;
  manifestVerified?: boolean;
  ttfbMs?: number;
}

export interface SiteSnapshot {
  id: string;
  url: string;
  title: string;
  step: SiteStep;
  message: string;
  streams: SiteStreamCandidate[];
  servers: SiteServer[];
  subtitles?: SiteSubtitle[];
  hasVideo: boolean;
  blocked: number;
  challenged?: boolean;
  error?: string;
}

export type SiteEvent =
  | { kind: 'state'; site: SiteSnapshot; ready?: boolean }
  | { kind: 'close'; id: string };

export interface SiteOpenOptions {
  url: string;
  title?: string;
  search?: string;
  year?: string;
  autoPlay?: boolean;
  lightweight?: boolean;
  silent?: boolean;
  allowLoopback?: boolean;
  mediaType?: 'movie' | 'series';
  expectedRuntimeMin?: number;
  has4k?: boolean;
}

interface BridgeMsg {
  t?: string;
  url?: string;
  dash?: boolean;
  pageUrl?: string;
  crossOrigin?: string;
  json?: string;
  href?: string;
  label?: string;
  page?: string;
  src?: string;
  blob?: boolean;
  duration?: number;
  width?: number;
  height?: number;
  resources?: string[];
}

interface ManifestMeta {
  qualityHeight: number;
  qualityLabel: string;
  bandwidth: number;
  manifestVerified: boolean;
  ttfbMs: number;
}

let seq = 0;

function extractReqHeaders(raw: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  if (raw.referer) out.referer = raw.referer;
  if (raw.origin) out.origin = raw.origin;
  if (raw['user-agent']) out['user-agent'] = raw['user-agent'];
  return out;
}

/** One browsed site running roles.js + spatnav.js + frame.js server-side for TV/mobile/browser clients. */
export class SiteSession {
  readonly id: string;
  readonly createdAt = Date.now();
  readonly initialHost: string;
  readonly allowLoopback: boolean;
  private sniffer: Sniffer;
  private page: Page | null = null;
  private timers: NodeJS.Timeout[] = [];
  private captured: SiteStreamCandidate[] = [];
  private manifestMeta = new Map<string, ManifestMeta>();
  private navStartedAt = Date.now();
  private servers: SiteServer[] = [];
  private blockedCount = 0;
  private step: SiteStep = 'idle';
  private message = '';
  private error = '';
  private readySent = false;
  private lastReadyUrl = '';
  private pendingReady = false;
  private readyTimer: ReturnType<typeof setTimeout> | null = null;
  private backAtUrl: string | null = null;
  private lastUsed = Date.now();
  private hasVideo = false;
  private challenged = false;
  private closed = false;
  private autoSearched = false;
  private auto4kPicked = false;
  private lastFrame: { at: number; data: { jpeg: string; width: number; height: number } } | null = null;
  private frameInFlight: Promise<{ jpeg: string; width: number; height: number } | null> | null = null;
  private lightweight: boolean;
  private silent: boolean;
  private opts: SiteOpenOptions;

  constructor(
    private readonly newPage: () => Promise<Page>,
    private readonly log: Logger,
    opts: SiteOpenOptions,
    private readonly emitEvent: (e: SiteEvent) => void,
    private readonly nativePlayerOffFor: (host: string) => boolean = () => false,
    private readonly onManifest?: (url: string, body: string, headers: Record<string, string>) => void
  ) {
    this.id = `site-${++seq}-${Math.random().toString(36).slice(2, 7)}`;
    this.opts = { ...opts };
    this.initialHost = safeHost(opts.url);
    this.allowLoopback = Boolean(opts.allowLoopback);
    this.lightweight = Boolean(opts.lightweight);
    this.silent = Boolean(opts.silent);
    this.sniffer = new Sniffer(log);
  }

  async start(): Promise<SiteSnapshot> {
    const page = await this.newPage();
    if (this.closed) {
      await page.close().catch(() => undefined);
      return this.snapshot();
    }
    this.page = page;
    if (!this.lightweight) {
      const assets = loadSiteAssets();
      await page.addInitScript({
        content: `window.__epRolesLoaded=1;\n${assets.roles}\n;\n${assets.spatnav}`
      }).catch(() => undefined);
    }
    this.wire(page);
    const nav = this.goto(this.opts.url);
    const wantAuto = this.opts.autoPlay !== false && Boolean(this.opts.autoPlay || this.opts.search || this.opts.title);
    if (this.lightweight) {
      if (wantAuto) this.autoFlow();
      await Promise.race([nav, new Promise<void>((r) => setTimeout(r, 60))]);
      return this.snapshot();
    }
    await Promise.race([nav, new Promise<void>((r) => setTimeout(r, 500))]);
    if (this.step !== 'failed' && wantAuto) {
      this.autoFlow();
    } else if (this.step !== 'failed') {
      this.step = 'idle';
      this.message = 'Browse the site — easyPLAY opens automatically when a video starts';
      this.emit();
    }
    return this.snapshot();
  }

  private async goto(url: string): Promise<void> {
    const page = this.page;
    if (!page) return;
    this.touch();
    this.navStartedAt = Date.now();
    this.clearTimers();
    this.step = 'loading';
    this.message = 'Loading the page…';
    this.error = '';
    this.emit();
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    } catch (err) {
      this.log.debug({ err, url }, 'site navigation problem');
      this.error = oneLine(err);
      if (!this.readySent && !this.captured.length && FATAL_NAV_RE.test(this.error)) {
        this.step = 'failed';
        this.message = 'Site unreachable — trying next source…';
        this.clearTimers();
        this.emit();
        return;
      }
    }
    await this.probeVideo();
    if (!this.readySent && this.opts.autoPlay !== false && !this.opts.search) void this.play();
  }

  private runAutosearch(): void {
    if (this.autoSearched || !this.opts.search || !this.page || this.closed) return;
    this.autoSearched = true;
    const assets = loadSiteAssets();
    void this.evaluate(`(${assets.autosearch})(${JSON.stringify(this.opts.search ?? '')}, ${JSON.stringify(this.opts.year ?? '')}, false)`);
  }

  private autoFlow(): void {
    if (!this.page) return;
    const slow = Boolean(this.opts.search);
    if (this.opts.search) {
      this.step = 'searching';
      this.message = 'Searching for the title…';
      this.emit();
      this.later(() => this.runAutosearch(), 250);
    }
    const playTimes = slow ? [1500, 3800, 7000] : this.lightweight ? [50, 350, 1000, 2200, 4000] : [250, 1000, 2400, 4800, 7200];
    playTimes.forEach((ms, i) => {
      this.later(() => {
        if (this.step === 'failed' || this.readySent || this.challenged) return;
        if (i === 0) {
          this.step = 'starting';
          this.message = 'Starting the video…';
          this.emit();
        }
        void this.play();
      }, ms);
    });
    const scanTimes: Array<[number, string]> = slow ? [[3000, 'a'], [6000, 'b'], [9500, 'c']] : this.lightweight ? [[450, 'a'], [1400, 'b'], [3200, 'c']] : [[1000, 'a'], [2800, 'b'], [5500, 'c']];
    for (const [ms, gen] of scanTimes) {
      this.later(() => {
        if (this.step !== 'failed' && !this.challenged) void this.scan(gen);
      }, ms);
    }
    this.later(() => {
      if (this.captured.length || this.servers.length || this.readySent) return;
      this.step = 'failed';
      this.message = 'This site did not start a video. Try another source, or press Play on the page.';
      this.emit();
    }, slow ? 14_000 : 10_500);
  }

  private later(fn: () => void, ms: number): void {
    const t = setTimeout(() => {
      this.timers = this.timers.filter((x) => x !== t);
      if (!this.closed) fn();
    }, ms);
    this.timers.push(t);
  }

  private clearReadyTimer(): void {
    if (this.readyTimer) {
      clearTimeout(this.readyTimer);
      this.readyTimer = null;
    }
    this.pendingReady = false;
  }

  private clearTimers(): void {
    for (const t of this.timers) clearTimeout(t);
    this.timers = [];
    this.clearReadyTimer();
  }

  private isNativeBlocked(): boolean {
    const host = this.siteHost.replace(/^www\./i, '').toLowerCase();
    return Boolean((host && this.nativePlayerOffFor(host)) || (this.backAtUrl && this.opts.url === this.backAtUrl));
  }

  private wire(page: Page): void {
    page.on('request', (req) => {
      this.touch();
      const url = req.url();
      if (url === this.opts.url || !isLikelyMediaUrl(url)) return;
      let headers: Record<string, string> = {};
      try {
        headers = extractReqHeaders(req.headers());
      } catch {
        /* headers unavailable */
      }
      this.sniffer.request(url, headers, (hit) => this.addStream(hit), { allowLoopback: this.allowLoopback });
      this.collect();
    });

    page.on('response', (res) => {
      const url = res.url();
      if (!url || url === this.opts.url || res.status() >= 400) return;
      const p = url.split('?')[0].toLowerCase();
      const ct = (res.headers()['content-type'] ?? '').toLowerCase();

      if (MANIFEST_CT_RE.test(ct)) {
        const headers = extractReqHeaders(res.request().headers());
        const isDash = DASH_CT_RE.test(ct);
        void Promise.race([
          res.body().catch(() => null),
          new Promise<null>((r) => { const t = setTimeout(() => r(null), 250); t.unref?.(); })
        ]).then((buf) => {
          if (this.closed) return;
          const text = buf?.length && buf.length <= 262_144 ? buf.toString('utf8') : '';
          const isMaster = !isDash && /#EXT-X-STREAM-INF\b/i.test(text);
          if (text) this.recordManifestMeta(url, text, headers);
          this.sniffer.manifest(url, isDash, headers, isMaster);
          this.collect();
        });
        return;
      }

      if (
        !STATIC_ASSET_RE.test(p) &&
        !/\.(json|mjs)(\?|$)/i.test(p) &&
        !ct.includes('text/html') &&
        !ct.includes('json') &&
        !ct.includes('javascript') &&
        (!ct.startsWith('image/') || isImageStreamUrl(url) || /\.(?:ts|m4s|m3u8|mpd)(\?|#|$)/i.test(url))
      ) {
        const len = Number(res.headers()['content-length'] ?? 0) || 0;
        if (len <= 524_288 && (CAND_MIME_RE.test(ct) || CAND_URL_RE.test(url))) {
          void res.body().then((buf) => {
            if (this.closed || !buf?.length || buf.length > 524_288) return;
            const head = buf.subarray(0, 128).toString('utf8');
            const isHls = HLS_HEAD_RE.test(head);
            if (!isHls && !MPD_HEAD_RE.test(head)) return;
            const headers = extractReqHeaders(res.request().headers());
            const text = buf.subarray(0, 262_144).toString('utf8');
            const isMaster = isHls && /#EXT-X-STREAM-INF\b/i.test(text);
            this.recordManifestMeta(url, text, headers);
            this.sniffer.manifest(url, !isHls, headers, isMaster);
            this.collect();
          }).catch(() => undefined);
        }
      }

      if (MEDIA_EXT_RE.test(p) || VIDEO_CT_RE.test(ct)) {
        const range = res.headers()['content-range'];
        const size = range?.includes('/')
          ? Number(range.slice(range.lastIndexOf('/') + 1).trim()) || 0
          : Number(res.headers()['content-length'] ?? 0) || 0;
        if (size > 0 && this.sniffer.noteMovieSize(url, size, extractReqHeaders(res.request().headers()))) {
          this.collect();
        }
      }
    });

    page.on('framenavigated', (frame) => {
      if (frame !== page.mainFrame()) {
        const fUrl = frame.url();
        if (!HTTP_RE.test(fUrl) || fUrl === this.opts.url) return;
        for (const ms of this.lightweight ? [200, 950, 2400] : [1200, 3500]) this.later(() => void this.probe(), ms);
        if (this.opts.autoPlay && !this.readySent && !this.challenged) {
          for (const ms of this.lightweight ? [300, 1100] : [1500]) {
            this.later(() => {
              if (!this.readySent && !this.challenged) void this.play();
            }, ms);
          }
        }
        return;
      }
      this.touch();
      const url = frame.url();
      this.sniffer.page(url);
      if (url.startsWith('http')) {
        if (this.backAtUrl && url !== this.backAtUrl) this.backAtUrl = null;
        this.opts.url = url;
      }
      this.emit();
    });

    page.on('domcontentloaded', () => {
      void this.probeVideo();
      if (this.opts.search && !this.autoSearched && !this.challenged && this.step !== 'failed') {
        this.runAutosearch();
      }
      if (this.opts.autoPlay && !this.opts.search && !this.readySent && !this.challenged && this.step !== 'failed') {
        this.step = 'starting';
        this.message = 'Starting the video…';
        this.emit();
        void this.play();
      }
    });
    page.on('close', () => this.finish());
    page.on('crash', () => {
      this.error = 'The page crashed.';
      this.step = 'failed';
      this.emit();
    });
  }

  private async probeVideo(): Promise<void> {
    const page = this.page;
    if (!page) return;
    try {
      const probe = (await page.evaluate(
        `(() => ({ hasVideo: Boolean(document.querySelector("video")), challenged: Boolean(${CHALLENGE_PROBE_SCRIPT}) }))()`
      )) as { hasVideo?: boolean; challenged?: boolean } | null;
      this.hasVideo = Boolean(probe?.hasVideo);
      this.challenged = Boolean(probe?.challenged);
    } catch {
      this.hasVideo = false;
      this.challenged = false;
    }
    if (this.challenged && !this.readySent) {
      this.step = 'failed';
      this.message = 'Site asked for human verification — try another source';
    }
    this.emit();
  }

  /** Handle messages posted by injected frame.js / spatnav.js over the Playwright bridge. */
  handleBridge(msg: BridgeMsg): void {
    if (msg.t !== 'videoPlaying') this.touch();
    if (msg.t === 'stream' && msg.url) {
      const origin = msg.crossOrigin || (msg.pageUrl ? safeOrigin(msg.pageUrl) : '') || safeOrigin(this.opts.url);
      this.sniffer.manifest(msg.url, Boolean(msg.dash), { ...(origin ? { referer: origin } : {}), 'user-agent': DESKTOP_UA });
      this.collect();
    } else if (msg.t === 'subtitle' && msg.url) {
      this.sniffer.subtitle(msg.url, msg.label ?? '');
      this.emit();
    } else if (msg.t === 'servers') {
      try {
        const cleaned: SiteServer[] = [];
        for (const x of JSON.parse(msg.json ?? '[]') as Array<Record<string, unknown>>) {
          const kind = String(x.kind ?? 's');
          const label = String(x.label ?? '');
          if ((kind === 'a' && !isAudioLabel(label)) || (kind === 'q' && isJunkQualityLabel(label))) continue;
          const has4k = Boolean(x.has4k || /\b(2160p?|4k|uhd|ultra\s*hd)\b/i.test(label));
          cleaned.push({ k: String(x.k ?? ''), label, kind, on: Boolean(x.on), ...(has4k ? { has4k: true } : {}) });
          if (cleaned.length >= 40) break;
        }
        this.servers = cleaned;
        // Auto-select an inactive 4K quality/server option once per session so 4K sites don't settle on 1080p
        const has4kChoice = cleaned.find((c) => c.has4k && !c.on && (c.kind === 'q' || c.kind === 's'));
        if (has4kChoice && !this.auto4kPicked && !this.captured.some((c) => (c.qualityHeight ?? 0) >= 2160)) {
          this.auto4kPicked = true;
          void this.choose(has4kChoice.k, has4kChoice.label, has4kChoice.kind);
        }
        this.emit();
      } catch {
        /* ignore malformed server list */
      }
    } else if (msg.t === 'videoPlaying') {
      let changed = !this.hasVideo;
      this.hasVideo = true;
      const prevCount = this.captured.length;
      const origin = (msg.pageUrl ? safeOrigin(msg.pageUrl) : '') || safeOrigin(this.opts.url);
      const headers: Record<string, string> = { ...(origin ? { referer: origin, origin } : {}), 'user-agent': DESKTOP_UA };
      const dur = Number(msg.duration ?? 0);
      const isShortClip = Number.isFinite(dur) && dur > 0 && dur < 300;
      if (!isShortClip && msg.src && HTTP_RE.test(msg.src) && !isTrailerOrPromoUrl(msg.src, this.opts.title) && (dur >= 45 || Number(msg.width ?? 0) >= 240)) {
        if (/\.(mp4|mkv|webm|mov|avi)(\?|#|$)/i.test(msg.src)) {
          this.sniffer.request(msg.src, headers, (hit) => this.addStream(hit), { allowLoopback: this.allowLoopback });
        } else {
          this.sniffer.confirmedVideo(msg.src, headers, { durationSec: dur });
        }
        this.collect();
      }
      if (Array.isArray(msg.resources) && msg.resources.length > 0) {
        for (const u of msg.resources) if (typeof u === 'string') this.sniffer.request(u, headers, (hit) => this.addStream(hit), { allowLoopback: this.allowLoopback });
        this.collect();
      }
      if (this.captured.length !== prevCount) changed = true;
      if (this.captured.length > 0 && this.captured[0].url !== this.lastReadyUrl && !this.pendingReady && !this.isNativeBlocked()) {
        changed = true;
        void this.flushReady();
      }
      if (changed) {
        this.touch();
        this.emit();
      }
    }
  }

  private collect(): void {
    const hits = this.sniffer.allManifests();
    for (const hit of hits) this.addStream(hit);
  }

  private recordManifestMeta(url: string, rawText: string, reqHeaders?: Record<string, string>): void {
    const probe = probeManifestText(rawText, url);
    if (probe.kind !== 'hls' && probe.kind !== 'dash') return;
    const minVodSec = computeMinVodSec(this.opts.mediaType, this.opts.expectedRuntimeMin);
    if (!this.allowLoopback && !probe.isMaster && probe.isVod && probe.totalDurationSec > 0 && probe.totalDurationSec < minVodSec) {
      return;
    }
    const height = probe.maxHeight;
    const bandwidth = probe.bandwidth;
    try {
      this.onManifest?.(url, rawText, deriveStreamHeaders(this.opts.url, reqHeaders));
    } catch {
      /* best-effort seed */
    }
    const meta: ManifestMeta = {
      qualityHeight: height,
      qualityLabel: height >= 2160 ? '4K' : height > 0 ? `${height}p` : 'Auto',
      bandwidth,
      manifestVerified: (probe.isMaster && probe.maxHeight > 0) || probe.totalDurationSec >= minVodSec,
      ttfbMs: Math.max(1, Math.min(2500, Date.now() - this.navStartedAt))
    };
    this.manifestMeta.set(url, meta);
    const existing = this.captured.find((s) => s.url === url);
    if (existing) Object.assign(existing, meta);
  }

  private addStream(hit: SniffHit): void {
    if (this.captured.some((s) => s.url === hit.url)) return;
    const type = hit.dash ? 'dash' : detectStreamType(hit.url);
    this.captured.unshift({
      url: hit.url,
      type: type === 'unknown' ? 'hls' : type,
      label: `Found stream ${this.captured.length + 1}`,
      headers: deriveStreamHeaders(this.opts.url, hit.headers),
      ...(this.manifestMeta.get(hit.url) ?? {})
    });
    if (this.captured.length > 20) this.captured.length = 20;
    if (!this.readySent || hit.url !== this.lastReadyUrl) {
      const host = this.siteHost.replace(/^www\./i, '').toLowerCase();
      if (host && this.nativePlayerOffFor(host)) {
        this.step = 'idle';
        this.message = 'Playing on the site';
        this.emit();
        return;
      }
      if (this.backAtUrl && this.opts.url === this.backAtUrl) {
        this.step = 'idle';
        this.message = 'Ready — press Play to reopen in easyPLAY';
        this.emit();
        return;
      }
      if (hit.master) {
        this.clearReadyTimer();
        this.pendingReady = true;
        void this.flushReady();
        return;
      }
      if (!this.pendingReady) {
        this.pendingReady = true;
        this.readyTimer = setTimeout(() => {
          this.readyTimer = null;
          void this.flushReady();
        }, this.lightweight ? 100 : 200);
      }
      return;
    }
    this.emit();
  }

  private async flushReady(): Promise<void> {
    this.clearReadyTimer();
    if (this.closed || !this.captured.length) return;
    const top = this.captured[0];
    if (this.readySent && top.url === this.lastReadyUrl) return;
    this.readySent = true;
    this.lastReadyUrl = top.url;
    this.step = 'ready';
    this.message = 'Found a stream — starting the player…';
    if (!(this.opts.has4k && this.lightweight && (top.qualityHeight ?? 0) < 2160)) {
      void this.postFrame({ fp: 'pause', hold: true });
    }
    if (this.page && !top.headers?.cookie) {
      try {
        const cookies = await Promise.race([
          this.page.context().cookies(top.url),
          new Promise<Array<{ name: string; value: string }>>((r) => {
            const t = setTimeout(() => r([]), this.lightweight ? 120 : 350);
            t.unref?.();
          })
        ]);
        if (this.closed) return;
        if (cookies.length) {
          top.headers = { ...top.headers, cookie: cookies.map((c) => `${c.name}=${c.value}`).join('; ') };
        }
      } catch {
        /* context unavailable */
      }
    }
    if (this.closed) return;
    this.emitEvent({ kind: 'state', site: this.snapshot(), ready: true });
  }

  private postFrame(msg: Record<string, unknown>): Promise<unknown> {
    return this.evaluate(`postMessage(${JSON.stringify(msg)},'*')`);
  }

  markBackFromPlayer(): void {
    this.clearReadyTimer();
    this.backAtUrl = this.opts.url;
    this.readySent = true;
    this.step = 'idle';
    this.message = 'Ready — press Play to reopen in easyPLAY';
    this.emit();
  }

  async play(): Promise<void> {
    this.backAtUrl = null;
    await this.postFrame({ fp: 'play' });
  }

  async resumePage(): Promise<void> {
    this.clearReadyTimer();
    this.backAtUrl = null;
    this.step = 'idle';
    this.message = 'Playing on the site';
    await this.evaluate(`postMessage({fp:'release'},'*');postMessage({fp:'play'},'*')`);
    this.emit();
  }

  async scan(gen = 'a'): Promise<void> {
    await this.postFrame({ fp: 'servers', gen });
  }

  async probe(): Promise<void> {
    this.touch();
    this.backAtUrl = null;
    this.readySent = false;
    this.lastReadyUrl = '';
    await this.probeVideo();
    await this.postFrame({ fp: 'probe' });
    if (this.captured.length > 0 && !this.readySent) void this.flushReady();
  }

  async choose(k: string, label: string, kind: string): Promise<void> {
    this.clearReadyTimer();
    this.backAtUrl = null;
    this.sniffer.switching();
    this.readySent = false;
    this.lastReadyUrl = '';
    this.captured = [];
    await this.postFrame({ fp: 'click', k, label, kind });
    this.emit();
  }

  async episode(season: number, episode: number): Promise<void> {
    this.backAtUrl = null;
    this.sniffer.switching();
    this.readySent = false;
    await this.postFrame({ fp: 'episode', s: season, e: episode });
  }

  async navigate(url: string): Promise<SiteSnapshot> {
    assertSafeUrl(url, { allowLoopback: this.allowLoopback });
    this.backAtUrl = null;
    this.opts.url = url;
    this.captured = [];
    this.manifestMeta.clear();
    this.servers = [];
    this.readySent = false;
    this.lastReadyUrl = '';
    this.auto4kPicked = false;
    this.lastFrame = null;
    await this.goto(url);
    return this.snapshot();
  }

  private rearmFromInput(): void {
    this.backAtUrl = null;
    this.sniffer.rearm();
    this.readySent = false;
    this.later(() => void this.probe(), 1400);
  }

  async key(name: string): Promise<void> {
    this.touch();
    if (name === 'Enter' || name === 'Space') this.rearmFromInput();
    try {
      await this.page?.keyboard.press(name);
    } catch {
      /* unknown key */
    }
  }

  async pointer(x: number, y: number, action: 'move' | 'down' | 'up' | 'click' | 'dblclick'): Promise<void> {
    this.touch();
    if (action === 'click' || action === 'dblclick') this.rearmFromInput();
    const page = this.page;
    if (!page) return;
    try {
      await page.mouse.move(x, y);
      if (action === 'down') await page.mouse.down();
      else if (action === 'up') await page.mouse.up();
      else if (action === 'click') await page.mouse.click(x, y);
      else if (action === 'dblclick') await page.mouse.dblclick(x, y);
    } catch {
      /* page gone */
    }
  }

  async text(value: string): Promise<void> {
    this.touch();
    await this.page?.keyboard.type(value, { delay: 25 });
  }

  async scroll(dx: number, dy: number): Promise<void> {
    this.touch();
    await this.page?.mouse.wheel(dx, dy);
  }

  async back(): Promise<void> {
    this.touch();
    try {
      await this.page?.goBack({ timeout: 10_000 });
    } catch {
      /* no history */
    }
  }

  async evaluate(script: string): Promise<unknown> {
    if (!this.page) return null;
    try {
      return await this.page.evaluate(script);
    } catch (err) {
      this.log.debug({ err }, 'page evaluate failed');
      return null;
    }
  }

  async frame(): Promise<{ jpeg: string; width: number; height: number } | null> {
    const page = this.page;
    if (!page) return null;
    if (this.lastFrame && Date.now() - this.lastFrame.at < 120) return this.lastFrame.data;
    if (this.frameInFlight) return this.frameInFlight;
    this.frameInFlight = (async () => {
      try {
        const buf = await page.screenshot({ type: 'jpeg', quality: 55, timeout: 8000 });
        const data = { jpeg: buf.toString('base64'), width: 1280, height: 720 };
        this.lastFrame = { at: Date.now(), data };
        return data;
      } catch {
        return this.lastFrame?.data ?? null;
      } finally {
        this.frameInFlight = null;
      }
    })();
    return this.frameInFlight;
  }

  private emit(): void {
    if (!this.closed) this.emitEvent({ kind: 'state', site: this.snapshot() });
  }

  snapshot(): SiteSnapshot {
    return {
      id: this.id,
      url: this.opts.url,
      title: this.opts.title ?? '',
      step: this.step,
      message: this.message,
      streams: this.captured.map((s) => ({ ...s, ...(this.manifestMeta.get(s.url) ?? {}) })),
      servers: this.servers.map((s) => ({ ...s })),
      subtitles: this.sniffer.subtitles(),
      hasVideo: this.hasVideo,
      blocked: this.blockedCount,
      ...(this.challenged ? { challenged: true } : {}),
      ...(this.error ? { error: this.error } : {})
    };
  }

  noteBlocked(): void {
    this.blockedCount += 1;
  }

  touch(): void {
    this.lastUsed = Date.now();
  }

  idleMs(): number {
    return Date.now() - this.lastUsed;
  }

  get sourceUrl(): string {
    return this.opts.url;
  }

  get siteHost(): string {
    return safeHost(this.opts.url);
  }

  get bestStream(): StreamCandidate | undefined {
    return this.captured[0];
  }

  get isLightweight(): boolean {
    return this.lightweight;
  }

  setLightweight(on: boolean): void {
    const wasLight = this.lightweight;
    this.lightweight = on;
    if (wasLight && !on && this.page && !this.closed) {
      const assets = loadSiteAssets();
      const content = `if(!window.__epRolesLoaded){window.__epRolesLoaded=1;\n${assets.roles}\n;\n${assets.spatnav}\n}`;
      void this.page.addInitScript({ content }).catch(() => undefined);
      void this.evaluate(content);
    }
  }

  get isSilent(): boolean {
    return this.silent;
  }

  setSilent(on: boolean): void {
    this.silent = on;
  }

  ownsPage(page: Page | null | undefined): boolean {
    return Boolean(page) && this.page === page;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.clearTimers();
    const page = this.page;
    this.page = null;
    if (page) await page.close().catch(() => undefined);
    this.emitEvent({ kind: 'close', id: this.id });
  }

  private finish(): void {
    if (this.closed) return;
    this.closed = true;
    this.clearTimers();
    this.emitEvent({ kind: 'close', id: this.id });
  }
}

export function isJunkQualityLabel(label: string): boolean {
  return JUNK_QUAL_RE.test(String(label ?? '').trim());
}

export function deriveStreamHeaders(pageUrl: string, hitHeaders: Record<string, string> = {}): Record<string, string> {
  const pageOrigin = safeOrigin(pageUrl);
  const effReferer = hitHeaders.referer || pageOrigin;
  const effOrigin = hitHeaders.origin || (effReferer ? safeOrigin(effReferer) : '') || pageOrigin;
  return {
    'user-agent': DESKTOP_UA,
    ...hitHeaders,
    ...(effReferer ? { referer: effReferer } : {}),
    ...(effOrigin ? { origin: effOrigin } : {})
  };
}

function safeOrigin(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return '';
  }
}

function safeHost(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

function oneLine(err: unknown): string {
  return String((err as Error)?.message ?? err).split('\n')[0];
}
