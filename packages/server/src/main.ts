import * as http from 'node:http';
import * as path from 'node:path';
import * as fs from 'node:fs';
import * as os from 'node:os';
import express from 'express';
import { WebSocketServer, WebSocket } from 'ws';
import { DEFAULT_SETTINGS, APP_NAME, APP_VERSION } from '@easyplay/core';
import type {
  AppSettings, SiteSource, IptvPlaylist, IptvChannel, EpgProgram,
  ResumeEntry, FavoriteEntry, MyListItem, ContinueEntry, SourceIndex,
  IptvPin, IptvHistoryEntry, WatchedEntry
} from '@easyplay/core';
import { flushAllStoresSync, JsonStore } from './storage';
import { IptvService } from './iptv';
import { DownloadManager } from './downloads';
import { CatalogService } from './catalog';
import { RecsService } from './recs';
import { TrackingService } from './tracking';
import { PunchPlayService } from './punchplay';
import { IndexService, DEFAULT_INDEX_URL } from './indexes';
import { EventsService } from './events';
import { LibraryService } from './library';
import { ChannelHealth, type ChannelCheck } from './health';
import { SimklService } from './simkl';
import { MdbListService } from './mdblist';
import { ProfileManager, WatchedManager, type ProfileSnapshot } from './nuvio-features';
import { UpdateService } from './update';
import { ClientRegistry } from './clients';
import { WarpService } from './warp';
import { SiteManager } from './engine/manager';
import { StreamRacer, type HostStats } from './engine/racer';
import { isLowProcEnv } from './engine/browser';
import { Blocklist } from './hagezi';
import { buildRouter, getAccessPin, isDirectLoopbackRequest, persistIptv, pinMatches, warpStatusPayload, type ServerCtx } from './api';
import { compressionMiddleware } from './compress';
import { startMdnsAdvertiser } from './mdns';
import { PairStore, pairPageHandler } from './pair';
import { WatchPartyManager } from './watchparty';
import { LocalMediaService } from './localmedia';
import { DebridService } from './debrid';
import { NuvioPluginService } from './nuvio-plugins';
import { proxyHandler } from './proxy';
import { applyCorsHeaders, createDirectDispatcher, createLogger, lanAddresses, MutableDispatcher, warpOff } from './util';
import { PinRateLimiter, clientIpOf, isLoopbackAddress, parseLoopbackHostHeader, validateHostHeader } from './ssrf';

/** Validate WebSocket `/ws` upgrade Origin against CSWSH on both loopback and LAN. */
export function isAllowedWsUpgradeOrigin(
  req: {
    httpVersion?: string;
    socket?: { remoteAddress?: string };
    headers?: Record<string, unknown>;
    header?: (name: string) => string | undefined;
  },
  onLoopback: boolean,
  directLoopback: boolean
): boolean {
  const originRaw = Array.isArray(req.headers?.origin)
    ? String(req.headers?.origin[0] ?? '').trim()
    : String(req.headers?.origin ?? '').trim();
  const sfs = String(req.headers?.['sec-fetch-site'] ?? '').trim().toLowerCase();

  if (onLoopback) {
    if (directLoopback) return true;
    if (sfs && sfs !== 'same-origin' && sfs !== 'none') return false;
    const hostHdr = String(req.headers?.host ?? '').trim();
    if (!parseLoopbackHostHeader(hostHdr)) return false;
    const lowerOrig = originRaw.toLowerCase();
    return lowerOrig === 'capacitor://localhost' || lowerOrig === 'ionic://localhost';
  }

  const rawHostVal = req.headers?.host;
  if (Array.isArray(rawHostVal) && rawHostVal.length !== 1) return false;
  const hostHdr = String(rawHostVal ?? '').trim();
  if (hostHdr && !validateHostHeader(hostHdr)) return false;
  const trustProxy = process.env.TRUST_PROXY === '1';
  const fwdHost = trustProxy ? String(req.headers?.['x-forwarded-host'] ?? '').split(',')[0].trim() : '';
  const safeHost = validateHostHeader(fwdHost) ?? (hostHdr ? validateHostHeader(hostHdr) : null);

  if (!originRaw) {
    return !sfs || sfs === 'same-origin' || sfs === 'none';
  }

  const lowerOrig = originRaw.toLowerCase();
  if (
    lowerOrig === 'null' ||
    lowerOrig.startsWith('file://') ||
    lowerOrig === 'capacitor://localhost' ||
    lowerOrig === 'ionic://localhost' ||
    lowerOrig === 'http://localhost' ||
    lowerOrig === 'https://localhost'
  ) {
    return true;
  }

  if (sfs && sfs !== 'same-origin' && sfs !== 'none') return false;
  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(originRaw);
  } catch {
    return false;
  }
  if (parsedOrigin.protocol !== 'http:' && parsedOrigin.protocol !== 'https:') return false;
  if (!safeHost) return false;

  let safeHostname = '';
  let safePort = '';
  if (safeHost.startsWith('[')) {
    const close = safeHost.indexOf(']');
    if (close < 0) return false;
    safeHostname = safeHost.slice(0, close + 1).toLowerCase();
    const rest = safeHost.slice(close + 1);
    safePort = rest.startsWith(':') ? rest.slice(1) : '';
  } else {
    const colon = safeHost.lastIndexOf(':');
    safeHostname = (colon >= 0 ? safeHost.slice(0, colon) : safeHost).toLowerCase();
    safePort = colon >= 0 ? safeHost.slice(colon + 1) : '';
  }
  if (parsedOrigin.hostname.toLowerCase() !== safeHostname) return false;
  const originPort = parsedOrigin.port || (parsedOrigin.protocol === 'https:' ? '443' : '80');
  if (safePort) return originPort === safePort;
  return originPort === '80' || originPort === '443';
}

export interface ServerOptions {
  port?: number;
  portShift?: number;
  host?: string;
  dataDir?: string;
  uiDir?: string;
  /** Skip background Playwright Chromium warmup (e.g. Desktop Electron uses its own native racing windows). */
  skipSiteWarmup?: boolean;
}

export interface EasyPlayHandle {
  app: express.Express;
  server: http.Server;
  port: number;
  host: string;
  ctx: ServerCtx;
  broadcast: (type: string, data: unknown) => void;
  close: () => Promise<void>;
}

const TWELVE_HOURS = 12 * 3600 * 1000;
const THIRTY_MINUTES = 30 * 60 * 1000;

export async function createEasyPlayServer(opts: ServerOptions = {}): Promise<EasyPlayHandle> {
  const log = createLogger('easyplay-server');
  const dataDir = opts.dataDir ?? process.env.EASYPLAY_DATA_DIR ?? path.join(os.homedir(), '.easyplay');
  fs.mkdirSync(dataDir, { recursive: true });

  let uiDir = opts.uiDir;
  if (!uiDir) {
    const devUi = path.resolve(__dirname, '../../../ui/dist');
    if (fs.existsSync(path.join(devUi, 'index.html'))) uiDir = devUi;
    else if (fs.existsSync(path.join(__dirname, 'index.html'))) uiDir = __dirname;
  }

  const settings = new JsonStore<AppSettings>(dataDir, 'settings', DEFAULT_SETTINGS);
  const sources = new JsonStore<SiteSource[]>(dataDir, 'sources', []);
  const playlists = new JsonStore<IptvPlaylist[]>(dataDir, 'iptv', []);
  const iptvState = new JsonStore<{ channels: Record<string, IptvChannel[]>; epg: Record<string, EpgProgram[]> }>(
    dataDir, 'iptv-state', { channels: {}, epg: {} }
  );
  const resume = new JsonStore<Record<string, ResumeEntry>>(dataDir, 'resume', {});
  const favorites = new JsonStore<FavoriteEntry[]>(dataDir, 'favorites', []);
  const intros = new JsonStore<Record<string, { start: number; end: number }>>(dataDir, 'intros', {});
  const indexes = new JsonStore<SourceIndex[]>(dataDir, 'indexes', []);
  const mylist = new JsonStore<MyListItem[]>(dataDir, 'mylist', []);
  const cont = new JsonStore<ContinueEntry[]>(dataDir, 'continue', []);
  const healthStore = new JsonStore<Record<string, ChannelCheck>>(dataDir, 'iptv-health', {});
  const pins = new JsonStore<IptvPin[]>(dataDir, 'iptv-pins', []);
  const iptvHistory = new JsonStore<IptvHistoryEntry[]>(dataDir, 'iptv-history', []);
  const raceStats = new JsonStore<Record<string, HostStats>>(dataDir, 'race-stats', {});
  const watchedStore = new JsonStore<Record<string, WatchedEntry>>(dataDir, 'watched', {});
  const profileVault = new JsonStore<Record<string, ProfileSnapshot>>(dataDir, 'profiles-data', {});
  const localFolders = new JsonStore<string[]>(dataDir, 'local-folders', []);
  const localMedia = new LocalMediaService(localFolders);
  const watchParty = new WatchPartyManager();

  const direct = createDirectDispatcher();
  const clients = new ClientRegistry();
  let wsServer: WebSocketServer | null = null;
  const broadcast = (type: string, data: unknown): void => {
    if (!wsServer) return;
    const msg = JSON.stringify({ type, data });
    for (const c of wsServer.clients) {
      if (c.readyState === WebSocket.OPEN) {
        try { c.send(msg); } catch { /* ignore broken socket */ }
      }
    }
  };

  const warp = new WarpService(dataDir, log, APP_VERSION, (info) => broadcast('warp:failed', info));
  warp.dns = settings.get().warpDns ?? '';
  const dispatcher = new MutableDispatcher(await warp.dispatcher(settings.get()));
  let reloadId = 0;
  const iptv = new IptvService(dispatcher, log, iptvState.get());
  // Pre-index persisted IPTV channels synchronously so the channel list opens instantly at boot.
  for (const plId of Object.keys(iptvState.get().channels ?? {})) iptv.indexPlaylist(plId);
  const downloads = new DownloadManager(path.join(dataDir, 'downloads'), dispatcher, log, () => broadcast('downloads', downloads.list()));
  downloads.connections = Number(settings.get().downloadConnections ?? 4);
  downloads.downloadsFolder = settings.get().downloadsFolder ?? '';

  const indexService = new IndexService(indexes, dispatcher, log);
  let racerRef: StreamRacer | undefined;
  const catalog = new CatalogService(
    dataDir, dispatcher, log,
    () => settings.get().omdbKey,
    () => settings.get().aioUrl,
    () => sources.get().filter((s) => s.enabled !== false && s.type === 'deeplinks').map((s) => s.url),
    () => sources.get().filter((s) => s.enabled !== false && s.type === 'sites').map((s) => s.url),
    {
      workingUrls: () => indexService.workingUrls(),
      hostStats: () => racerRef?.getHostStats() ?? {},
      siteRules: () => settings.get().siteRules
    }
  );
  const recs = new RecsService(catalog, catalog.aio, dataDir, dispatcher, log);
  const tracking = new TrackingService(settings, dispatcher, log);
  const punchplay = new PunchPlayService(settings, dispatcher, log);
  const blocklist = new Blocklist(dataDir, dispatcher, log);
  const events = new EventsService(sources, settings, dispatcher, log);
  const pair = new PairStore();
  const simkl = new SimklService(settings, dispatcher, log);
  const mdblist = new MdbListService(settings, dispatcher, log);
  const watched = new WatchedManager(watchedStore);
  const profiles = new ProfileManager(settings, profileVault, { mylist, cont, favorites, resume, watched: watchedStore });
  const update = new UpdateService(dispatcher, log);
  const channelHealth = new ChannelHealth(healthStore, dispatcher, log, (p) => broadcast('iptv:check', p));

  const offerEvents = (): number => {
    if (settings.get().eventsOffered === true) return 0;
    const allIdx = indexService.list();
    const targetIdx = allIdx.find((i) => i.url === DEFAULT_INDEX_URL) ?? allIdx.find((i) => i.sources.some((s) => s.type === 'events'));
    const entry = targetIdx?.sources.find((s) => s.type === 'events');
    if (!entry) return 0;
    let added = 0;
    if (!sources.get().some((s) => s.url === entry.url)) {
      sources.update((list) => list.push({
        id: `src-events-${Math.random().toString(36).slice(2, 8)}`,
        name: entry.name, url: entry.url, category: 'sports', type: 'events',
        adult: entry.adult, enabled: true, addedAt: new Date().toISOString()
      }));
      added = 1;
    }
    settings.update((s) => { s.eventsOffered = true; });
    if (added) void events.refresh(true).catch(() => undefined);
    return added;
  };

  const isLiveHost = (siteOrHost: string): boolean => {
    const clean = siteOrHost.replace(/^www\./i, '').toLowerCase();
    const stem = clean.replace(/\.[^.]+$/, '');
    const liveHosts = catalog.liveSiteHosts();
    return Boolean(stem && (liveHosts.has(clean) || liveHosts.has(stem)));
  };
  const library = new LibraryService(mylist, cont, isLiveHost);

  const envPort = Number(process.env.PORT ?? process.env.EASYPLAY_PORT ?? 0) || 0;
  const port = (opts.port ?? (envPort || Number(settings.get().port))) + (opts.portShift ?? 0);
  const host = opts.host ?? process.env.EASYPLAY_HOST ?? '0.0.0.0';

  const site = new SiteManager(
    dataDir, blocklist, log, broadcast,
    (h) => settings.get().siteRules?.[h]?.adblock === false,
    () => settings.get().smoothVideo !== false,
    () => (settings.get().warpBrowser ? 'socks5://127.0.0.1:40000' : undefined),
    (h) => {
      if (settings.get().siteRules?.[h]?.challenged) return;
      settings.update((s) => {
        s.siteRules = { ...(s.siteRules ?? {}), [h]: { ...(s.siteRules?.[h] ?? {}), challenged: true } };
      });
    },
    (h) => {
      const cur = settings.get();
      return cur.sitePlayerMode === 'manual' || cur.sitePlayerMode === 'off' || cur.siteRules?.[h]?.nativePlayer === false;
    },
    () => catalog.lateHosts().catch(() => [])
  );
  const racer = new StreamRacer(
    site, dispatcher, blocklist, log, broadcast,
    () => settings.get().siteRules ?? {},
    () => settings.get().adblock !== false,
    raceStats,
    () => settings.get().streamAddons ?? []
  );
  racerRef = racer;
  const dispatcherFor = (h: string) => (warpOff(h, settings.get().siteRules) ? direct : dispatcher);
  const proxy = proxyHandler(log, dispatcherFor);
  const debrid = new DebridService(() => settings.get(), log, { dispatcher });
  const nuvioPlugins = new NuvioPluginService({ dispatcher });
  const pinLimiter = new PinRateLimiter();
  racer.setPrewarm((url, headers, preOpts) => proxy.prewarm(url, headers, getAccessPin(settings), preOpts));
  racer.setPrewarmStream((url, headers, preOpts) => proxy.prewarmStream(url, headers, getAccessPin(settings), preOpts));
  racer.setSeedManifest((url, rawText, headers, preOpts) => proxy.seedManifest(url, rawText, headers, getAccessPin(settings), preOpts));
  racer.setInfoHashResolver(
    (hash, infoOpts) => debrid.resolveInfoHash(hash, infoOpts),
    () => debrid.hasEnabledProvider()
  );
  racer.setNuvioPluginRunner(
    (qOpts) => nuvioPlugins.queryPlugins(settings.get().nuvioPlugins ?? [], qOpts),
    () => (settings.get().nuvioPlugins ?? []).some((p) => p.enabled && p.scrapers.some((s) => s.enabled))
  );

  const ctx: ServerCtx = {
    dataDir, uiDir, host, log, dispatcher, settings, sources, playlists, iptvState,
    resume, favorites, intros, iptv, downloads, catalog, recs, tracking, punchplay,
    warp, site, racer, blocklist, indexes: indexService, events, offerEvents, library,
    mylist, cont, pair, simkl, mdblist, watched, profiles, update, health: channelHealth,
    clients, pins, iptvHistory, watchParty, localMedia, debrid, nuvioPlugins, proxy, pinLimiter, broadcast,
    dispatcherFor,
    reloadDispatcher: async () => {
      const id = ++reloadId;
      const next = await warp.dispatcher(settings.get());
      // A slow local WARP probe must not overwrite a newer region selection.
      if (id !== reloadId) return next.close();
      dispatcher.set(next);
      broadcast('warp:status', warpStatusPayload(ctx));
    }
  };

  const app = express();
  app.use((req, res, next) => {
    applyCorsHeaders(req, res);
    if (req.method === 'OPTIONS') { res.status(204).end(); return; }
    next();
  });
  app.use(express.json({ limit: '2mb' }));
  app.use(compressionMiddleware());

  app.get('/pair', pairPageHandler(ctx));
  app.use(buildRouter(ctx));
  if (uiDir) {
    app.use(express.static(uiDir, {
      setHeaders: (res, filePath) => {
        const rel = path.relative(uiDir!, filePath).replace(/\\/g, '/');
        if (rel.startsWith('assets/')) res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        else if (rel === 'index.html' || rel === 'sw.js' || rel === 'manifest.webmanifest') res.setHeader('Cache-Control', 'no-cache');
      }
    }));
    app.get('*', (_req, res) => {
      res.setHeader('Cache-Control', 'no-cache');
      res.sendFile(path.join(uiDir!, 'index.html'));
    });
  } else {
    app.get('/', (_req, res) => { res.status(200).type('html').send(welcomeHtml(port)); });
  }

  const server = http.createServer(app);
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;
  wsServer = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  const wsAlive = new WeakMap<WebSocket, boolean>();
  const wsHeartbeat = setInterval(() => {
    if (!wsServer) return;
    for (const c of wsServer.clients) {
      if (wsAlive.get(c) === false) { c.terminate(); continue; }
      wsAlive.set(c, false);
      try { c.ping(); } catch { c.terminate(); }
    }
  }, 15_000);
  wsHeartbeat.unref?.();

  server.on('upgrade', (req, socket, head) => {
    if (!req.url?.startsWith('/ws')) { socket.destroy(); return; }
    const expected = getAccessPin(settings);
    const onLoopback = isLoopbackAddress(req.socket?.remoteAddress);
    const directLoopback = isDirectLoopbackRequest(req);
    // H1 CSWSH guard: enforce Origin validation on both loopback and LAN
    // (permits Origin: null / file:// on LAN for Smart TVs and capacitor:// / http://localhost for mobile Capacitor).
    if (!isAllowedWsUpgradeOrigin(req, onLoopback, directLoopback)) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    if (expected && !directLoopback) {
      const ip = clientIpOf(req);
      const rl = pinLimiter.check(ip);
      if (!rl.allowed) {
        socket.write(`HTTP/1.1 429 Too Many Requests\r\nRetry-After: ${rl.retryAfterSec}\r\nConnection: close\r\n\r\n`);
        socket.destroy();
        return;
      }
      let given = '';
      try { given = new URL(req.url, 'http://localhost').searchParams.get('pin') ?? ''; } catch { /* ignore */ }
      if (!pinMatches(expected, given)) {
        const failOut = pinLimiter.recordFailure(ip);
        if (failOut.locked) {
          socket.write(`HTTP/1.1 429 Too Many Requests\r\nRetry-After: ${failOut.retryAfterSec}\r\nConnection: close\r\n\r\n`);
        } else {
          socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
        }
        socket.destroy();
        return;
      }
      pinLimiter.recordSuccess(ip);
    }
    wsServer!.handleUpgrade(req, socket, head, (ws) => {
      wsAlive.set(ws, true);
      let wsMsgTimestamps: number[] = [];
      ws.on('pong', () => wsAlive.set(ws, true));
      ws.on('error', () => undefined);
      try { ws.send(JSON.stringify({ type: 'hello', data: { app: APP_NAME, version: APP_VERSION } })); } catch { /* ignore */ }
      ws.on('message', (raw) => {
        const now = Date.now();
        wsMsgTimestamps = wsMsgTimestamps.filter((ts) => now - ts < 10_000);
        if (wsMsgTimestamps.length >= 60) {
          try { ws.send(JSON.stringify({ type: 'error', data: { error: 'rate limit exceeded' } })); } catch { /* ignore */ }
          return;
        }
        wsMsgTimestamps.push(now);
        let msg: Record<string, unknown> & { op?: string; data?: Record<string, unknown> };
        try { msg = JSON.parse(String(raw)) as Record<string, unknown> & { op?: string; data?: Record<string, unknown> }; } catch { return; }
        if (watchParty.handleWsMessage(ws, msg)) return;
        const data = msg.data ?? {};
        if (msg.op === 'register') {
          const accepted = clients.add(ws, String(data.id ?? ''), String(data.name ?? ''), String(data.kind ?? ''));
          if (accepted) {
            broadcast('clients', clients.list());
          } else {
            try { ws.send(JSON.stringify({ type: 'error', data: { error: 'client id already active or invalid' } })); } catch { /* ignore */ }
          }
        } else if (msg.op === 'cast:answer') {
          const selfId = clients.idOf(ws);
          const fromId = String(data.to ?? '');
          if (!selfId || !fromId) return;
          const accept = Boolean(data.accept);
          if (accept && data.always) clients.allow(selfId, fromId);
          clients.send(fromId, accept ? 'cast:start' : 'cast:declined', { by: clients.nameOf(selfId) });
        } else if (msg.op === 'remote') {
          const selfId = clients.idOf(ws);
          const to = String(data.to ?? '');
          const action = String(data.action ?? '');
          if (selfId && to && ['play', 'pause', 'seek', 'stop'].includes(action)) {
            clients.send(to, 'remote:cmd', { from: clients.nameOf(selfId), action, value: Number(data.value ?? 0) });
          }
        }
      });
      ws.on('close', () => { watchParty.leave(ws); clients.remove(ws); broadcast('clients', clients.list()); });
    });
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error): void => {
      server.off('listening', onListening);
      clearInterval(wsHeartbeat);
      wsServer?.close();
      reject(err);
    };
    const onListening = (): void => { server.off('error', onError); resolve(); };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
  const actualPort = (server.address() as { port: number })?.port ?? port;
  ctx.port = actualPort;

  const mdns = startMdnsAdvertiser({
    host, port: actualPort, log, version: APP_VERSION, getPinRequired: () => Boolean(getAccessPin(settings))
  });

  let sweep: ReturnType<typeof setInterval> | null = null;
  let eventsSweep: ReturnType<typeof setInterval> | null = null;
  let warmTimer: ReturnType<typeof setTimeout> | null = null;
  let closePromise: Promise<void> | null = null;

  const handle: EasyPlayHandle = {
    app, server, port: actualPort, host, ctx, broadcast,
    close: () => (closePromise ??= (async () => {
      clearInterval(wsHeartbeat);
      if (sweep) clearInterval(sweep);
      if (eventsSweep) clearInterval(eventsSweep);
      if (warmTimer) clearTimeout(warmTimer);
      watchParty.close();
      await mdns.close().catch(() => undefined);
      persistIptv(ctx);
      flushAllStoresSync();
      warp.stop();
      await site.closeAll().catch(() => undefined);
      await dispatcher.close().catch(() => undefined);
      await direct.close().catch(() => undefined);
      if (wsServer) {
        for (const c of wsServer.clients) { try { c.terminate(); } catch { /* ignore */ } }
        wsServer.close();
      }
      server.closeIdleConnections?.();
      await Promise.race([
        new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections?.(); }),
        new Promise<void>((resolve) => { const t = setTimeout(resolve, 5000); t.unref?.(); })
      ]);
    })())
  };

  log.info({ port: actualPort, dataDir, ui: uiDir ?? 'built-in welcome' }, `${APP_NAME} server ready`);
  if (opts.port !== 0 && process.env.EASYPLAY_SMOKE !== '1') {
    void Promise.allSettled([
      catalog.list('movie', 'new'), catalog.list('movie', ''),
      catalog.list('series', 'new'), catalog.list('series', ''),
      catalog.animeNew(''), catalog.animeTrending(''),
      catalog.brands('studios'), catalog.brands('kids'),
      catalog.deeplinkHosts(), catalog.ensureSitesMeta()
    ]);
  }

  void indexService.refreshStale().then(() => {
    offerEvents();
    void events.refresh().catch(() => undefined);
  }).catch(() => undefined);

  const refreshPlaylists = async (onlyStale: boolean): Promise<number> => {
    const due = playlists.get().filter((p) => {
      if (p.kind !== 'm3u' || !p.url) return false;
      const age = p.updatedAt ? Date.now() - Date.parse(p.updatedAt) : Infinity;
      return !onlyStale || age >= TWELVE_HOURS;
    });
    const results = await Promise.allSettled(
      due.map(async (pl) => {
        const count = await iptv.refresh(pl, () => persistIptv(ctx));
        playlists.update((list) => {
          const target = list.find((p) => p.id === pl.id);
          if (target) { target.channelCount = count; target.updatedAt = new Date().toISOString(); }
        });
      })
    );
    let changed = 0;
    results.forEach((r, i) => {
      if (r.status === 'fulfilled') changed += 1;
      else log.warn({ err: r.reason, playlist: due[i].id }, 'playlist refresh failed');
    });
    if (changed) broadcast('iptv', playlists.get());
    return changed;
  };
  void refreshPlaylists(true).catch(() => undefined);
  catalog.warmup();
  if (!opts.skipSiteWarmup && opts.port !== 0 && !isLowProcEnv() && process.env.EASYPLAY_SMOKE !== '1' && process.env.EASYPLAY_NO_WARMUP !== '1') {
    warmTimer = setTimeout(() => site.warmup(), 200);
    warmTimer.unref?.();
  }
  sweep = setInterval(() => void refreshPlaylists(false).catch(() => undefined), TWELVE_HOURS);
  sweep.unref?.();
  eventsSweep = setInterval(() => void events.refresh(true).catch(() => undefined), THIRTY_MINUTES);
  eventsSweep.unref?.();
  return handle;
}

export function startCli(): void {
  for (const ev of ['uncaughtException', 'unhandledRejection'] as const) {
    if (process.listenerCount(ev) === 0) {
      process.on(ev, (err) => console.error(`[easyplay] ${ev} (server kept alive):`, err));
    }
  }
  createEasyPlayServer()
    .then((h) => {
      let shuttingDown = false;
      const shutdown = (): void => {
        if (shuttingDown) return;
        shuttingDown = true;
        setTimeout(() => process.exit(0), 8000).unref?.();
        void h.close().catch(() => undefined).finally(() => process.exit(0));
      };
      process.once('SIGINT', shutdown);
      process.once('SIGTERM', shutdown);
      const ips = lanAddresses();
      console.log(`\n  ${APP_NAME} v${APP_VERSION} — server running\n\n  On this PC:      http://localhost:${h.port}`);
      for (const ip of ips) console.log(`  On TV / phone:   http://${ip}:${h.port}`);
      console.log(`\n  Data dir:        ${h.ctx.dataDir}\n  Ctrl+C to stop.\n`);
      if (process.env.EASYPLAY_SMOKE === '1') {
        setTimeout(() => void h.close().catch(() => undefined).finally(() => process.exit(0)), 2000);
      }
    })
    .catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE') {
        console.error(`Port ${process.env.PORT ?? process.env.EASYPLAY_PORT ?? 8085} is already in use.\nAnother easyPLAY instance (desktop app or server) is probably running.\nClose it, or set PORT / EASYPLAY_PORT to another port, then try again.`);
      } else {
        console.error('Failed to start easyPLAY server:', err);
      }
      process.exit(1);
    });
}

function welcomeHtml(port: number): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>easyPLAY</title>
<style>body{font-family:system-ui;background:#0b1020;color:#e8ecff;display:flex;justify-content:center;padding:40px}.card{max-width:640px;background:#131a33;border-radius:16px;padding:32px}code{background:#1c2547;padding:2px 6px;border-radius:6px}a{color:#7dd3fc}</style></head>
<body><div class="card"><h1>▶ easyPLAY server</h1>
<p>The server is running, but the web UI bundle was not found next to it.</p>
<p>Build it with <code>npm run build -w @easyplay/ui</code> from the EasyPlay repo, or point the desktop app at it.</p>
<p>API base: <code>http://localhost:${port}/api/health</code></p>
<p>From a TV on the same network open <code>http://&lt;this-pc-ip&gt;:${port}</code> once the UI is built.</p>
</div></body></html>`;
}

if (typeof require !== 'undefined' && typeof require.main !== 'undefined' && require.main === module) {
  startCli();
}
