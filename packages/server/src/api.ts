import { Router, type Request, type Response, type NextFunction } from 'express';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { APP_NAME, APP_VERSION, cleanHost, hostOf, type CalendarEpisode, type IptvPlaylist, type SourceIndex } from '@easyplay/core';
import { PrecompressedCache } from './compress';
import { DebridService } from './debrid';
import { DownloadManager } from './downloads';
import { LocalMediaService } from './localmedia';
import { NuvioPluginService } from './nuvio-plugins';
import { proxyHandler } from './proxy';
import { PinRateLimiter, clientIpOf } from './ssrf';
import { JsonStore } from './storage';
import { applyCorsHeaders, lanAddresses } from './util';
import { WatchPartyManager } from './watchparty';
import {
  HEALTH_RETRY_AFTER_SYMBOL,
  HttpError,
  createPinMiddleware,
  getAccessPin,
  isDirectLoopbackRequest,
  isLoopbackAddress,
  persistIptv,
  pinMatches,
  pruneRecord,
  readSitePlaysMap,
  verifyPinRequest,
  warpStatusPayload,
  type CatalogAddonsCache,
  type HomeShared,
  type IptvStateFile,
  type RouteDeps,
  type ServerCtx
} from './routes/shared';
import { mountAuthSettingsRoutes } from './routes/auth-settings';
import { mountCatalogRoutes } from './routes/catalog';
import { mountDebridRoutes } from './routes/debrid';
import { mountHomeRoutes } from './routes/home';
import { mountIptvRoutes } from './routes/iptv';
import { mountLibraryRoutes } from './routes/library';
import { mountMediaRoutes } from './routes/media';
import { mountSitesPrefsRoutes } from './routes/sites-prefs';
import { mountSourcesRoutes } from './routes/sources';
import { mountTrackingProfileRoutes } from './routes/tracking-profiles';

export {
  createPinMiddleware,
  getAccessPin,
  isDirectLoopbackRequest,
  isLoopbackAddress,
  persistIptv,
  pinMatches,
  verifyPinRequest,
  warpStatusPayload,
  type IptvStateFile,
  type ServerCtx
};

export function buildRouter(ctx: ServerCtx): Router {
  const r = Router();
  const HAS_FFMPEG = DownloadManager.hasFfmpeg();
  const HAS_APK = Boolean(ctx.uiDir && fs.existsSync(path.join(ctx.uiDir, 'EasyPlay.apk')));
  const pinLimiter = ctx.pinLimiter ?? new PinRateLimiter();
  ctx.pinLimiter = pinLimiter;
  const debrid = ctx.debrid ?? new DebridService(() => ctx.settings.get(), ctx.log, { dispatcher: ctx.dispatcher });
  ctx.debrid = debrid;
  const proxy = ctx.proxy ?? proxyHandler(ctx.log, (host) => ctx.dispatcherFor(host));
  ctx.proxy = proxy;
  const nuvioSvc = ctx.nuvioPlugins ?? new NuvioPluginService({ dispatcher: ctx.dispatcher });
  const watchParty = ctx.watchParty ?? new WatchPartyManager();
  const localMedia = ctx.localMedia ?? new LocalMediaService(new JsonStore<string[]>(ctx.dataDir, 'local-folders', []));

  let catalogAddonsCache: CatalogAddonsCache | null = null;
  let calendarCache: { at: number; profileId: string; data: CalendarEpisode[] } | null = null;
  const homeCache = new Map<string, HomeShared>();
  const homeInflight = new Map<string, Promise<HomeShared>>();
  const homeResponseCache = new PrecompressedCache(24, 12 * 1024 * 1024, 10 * 60_000);
  const catalogResponseCache = new PrecompressedCache(64, 16 * 1024 * 1024, 60_000);
  const probedCatalogAddons = new Set<string>();

  ctx.catalog.setEventEmitter?.((event, data) => {
    const payload = (data && typeof data === 'object' ? data : {}) as { type?: string; id?: string; name?: string };
    if (event === 'meta:enriched' && payload.type && payload.id) {
      catalogResponseCache.deleteByPrefix(`meta:${payload.type}|${payload.id}|`);
    } else if (event === 'person:enriched' && payload.type && payload.name) {
      catalogResponseCache.deleteByPrefix(`list:${payload.type}|person=${encodeURIComponent(payload.name)}`);
      catalogResponseCache.deleteByPrefix(`list:${payload.type}|person=${payload.name}`);
    }
    ctx.broadcast(event, data);
  });

  let lastSettingsVersion = -1;
  let lastCatalogSig = '';
  let lastHomeSettingsSig = '';
  let catalogRevCounter = 0;
  let homeSettingsRevCounter = 0;
  const syncSettingRevs = (): void => {
    const ver = ctx.settings.version;
    if (ver === lastSettingsVersion) return;
    lastSettingsVersion = ver;
    const s = ctx.settings.get();
    const catSig = JSON.stringify([
      s.aioUrl ?? '',
      Boolean(s.showAdult),
      s.preferredLanguage ?? '',
      s.catalogAddons ?? null,
      s.omdbKey ?? '',
      s.mdblistKey ?? '',
      s.mdblistLists ?? null,
      s.traktClientId ?? '',
      s.traktToken ?? '',
      s.anilistClientId ?? '',
      s.aniListToken ?? '',
      s.malClientId ?? '',
      s.malToken ?? '',
      s.simklClientId ?? '',
      s.simklToken ?? '',
      s.ppToken ?? ''
    ]);
    if (catSig !== lastCatalogSig) {
      lastCatalogSig = catSig;
      catalogRevCounter += 1;
    }
    const homeSig = JSON.stringify([
      catSig,
      Boolean(s.adblock),
      s.proxyUrl ?? '',
      s.warpRegion ?? 'auto',
      s.warpRoutes ?? {},
      Boolean(s.warpCli),
      Boolean(s.warpBrowser),
      s.debrid ?? null,
      s.homeRows ?? null,
      s.autoPlayProfile ?? null,
      s.hideOffline !== false,
      s.accessPin ?? '',
      s.activeProfileId ?? 'default',
      s.profiles ?? null
    ]);
    if (homeSig !== lastHomeSettingsSig) {
      lastHomeSettingsSig = homeSig;
      homeSettingsRevCounter += 1;
    }
  };
  const getCatalogRev = (): string => {
    syncSettingRevs();
    return String(catalogRevCounter);
  };
  const getHomeSettingsRev = (): string => {
    syncSettingRevs();
    return String(homeSettingsRevCounter);
  };

  const refreshOnePlaylist = async (playlist: IptvPlaylist, allowLoopback = false): Promise<number> => {
    const count = await ctx.iptv.refresh(playlist, () => persistIptv(ctx), { allowLoopback });
    ctx.playlists.update((list) => {
      const target = list.find((p) => p.id === playlist.id);
      if (target) {
        target.channelCount = count;
        target.updatedAt = new Date().toISOString();
      }
    });
    return count;
  };

  const syncPlaylistSource = (entry: { name: string; url: string; type?: string }, action: 'add' | 'remove'): void => {
    if (entry.type !== 'playlist') return;
    if (action === 'add') {
      if (!/^https?:\/\//i.test(entry.url) || ctx.playlists.get().some((p) => p.url === entry.url)) return;
      const pl: IptvPlaylist = {
        id: `iptv-src-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        name: entry.name || hostOf(entry.url, 'stream'), kind: 'm3u', url: entry.url, enabled: true, updatedAt: new Date().toISOString()
      };
      ctx.playlists.update((list) => list.push(pl));
      ctx.broadcast('iptv', ctx.playlists.get());
      void refreshOnePlaylist(pl).then(() => ctx.broadcast('iptv', ctx.playlists.get())).catch(() => undefined);
      return;
    }
    const removed = ctx.playlists.get().filter((p) => p.url === entry.url);
    if (!removed.length) return;
    ctx.playlists.set(ctx.playlists.get().filter((p) => p.url !== entry.url));
    for (const p of removed) ctx.iptv.clearPlaylist(p.id);
    persistIptv(ctx);
    ctx.broadcast('iptv', ctx.playlists.get());
  };

  const addIndexEntry = (entry: { name: string; url: string; type: string; adult?: boolean }): boolean => {
    if (ctx.sources.get().some((s) => s.url === entry.url)) return false;
    ctx.sources.update((list) => list.push({
      id: `src-${entry.type}-${Math.random().toString(36).slice(2, 8)}`,
      name: entry.name, url: entry.url,
      category: entry.type === 'playlist' ? 'iptv' : entry.type === 'events' ? 'sports' : 'movies',
      type: entry.type, adult: entry.adult, enabled: true, addedAt: new Date().toISOString()
    }));
    syncPlaylistSource(entry, 'add');
    return true;
  };

  const upsertTitleSource = (
    key: string,
    pref: { host: string; siteUrl?: string; pageUrl?: string; qualityHeight?: number; qualityLabel?: string }
  ): void => {
    const cleanKey = key.trim();
    const ch = cleanHost(pref.host);
    if (!cleanKey || !ch) return;
    ctx.settings.update((s) => {
      const map = { ...(s.titleSources ?? {}) };
      map[cleanKey] = {
        host: ch,
        ...(pref.siteUrl ? { siteUrl: pref.siteUrl } : {}),
        ...(pref.pageUrl ? { pageUrl: pref.pageUrl } : {}),
        ...(pref.qualityHeight ? { qualityHeight: pref.qualityHeight } : {}),
        ...(pref.qualityLabel ? { qualityLabel: pref.qualityLabel } : {}),
        updatedAt: new Date().toISOString()
      };
      pruneRecord(map, 500, cleanKey, (v) => Date.parse(v?.updatedAt ?? '') || 0);
      s.titleSources = map;
    });
  };

  const deps: RouteDeps = {
    ctx,
    debrid,
    proxy,
    watchParty,
    localMedia,
    nuvioSvc,
    pinLimiter,
    HAS_FFMPEG,
    HAS_APK,
    homeCache,
    homeInflight,
    homeResponseCache,
    catalogResponseCache,
    getCatalogRev,
    getHomeSettingsRev,
    probedCatalogAddons,
    getCatalogAddonsCache: () => catalogAddonsCache,
    setCatalogAddonsCache: (v) => { catalogAddonsCache = v; },
    getCalendarCache: () => calendarCache,
    setCalendarCache: (v) => { calendarCache = v; },
    notifyWarpChanged: async () => {
      if (ctx.reloadDispatcher) await ctx.reloadDispatcher();
      else ctx.broadcast('warp:status', warpStatusPayload(ctx));
    },
    getSitePlaysCounts: () => readSitePlaysMap(ctx),
    refreshOnePlaylist,
    syncPlaylistSource,
    addIndexEntry,
    upsertTitleSource,
    buildHealth: (req: Request) => {
      const expected = getAccessPin(ctx.settings);
      const provided = String(req.header('x-easyplay-pin') ?? req.query.pin ?? '');
      let authenticated = true;
      let lockedRetryAfterSec = 0;
      if (expected && !isDirectLoopbackRequest(req)) {
        const ip = clientIpOf(req);
        const rl = pinLimiter.check(ip);
        if (!rl.allowed) {
          authenticated = false;
          if (provided) lockedRetryAfterSec = rl.retryAfterSec;
        } else if (provided) {
          if (pinMatches(expected, provided)) {
            pinLimiter.recordSuccess(ip);
            authenticated = true;
          } else {
            authenticated = false;
            const failOut = pinLimiter.recordFailure(ip);
            if (failOut.locked) lockedRetryAfterSec = failOut.retryAfterSec;
          }
        } else {
          authenticated = false;
        }
      }
      const out: Record<string, unknown> & { [HEALTH_RETRY_AFTER_SYMBOL]?: number } = {
        ok: true, app: APP_NAME, version: APP_VERSION, platform: process.platform,
        siteEngine: ctx.site.available(), ips: lanAddresses(),
        port: ctx.port || ctx.settings.get().port, adblock: ctx.settings.get().adblock,
        ffmpeg: HAS_FFMPEG, hasApk: HAS_APK, pinRequired: Boolean(expected),
        authenticated
      };
      if (lockedRetryAfterSec > 0) out[HEALTH_RETRY_AFTER_SYMBOL] = lockedRetryAfterSec;
      return out;
    },
    readHistoryList: () => Object.values(ctx.resume.get()).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, 100),
    readSitesDirectory: async (force = false) => {
      if (force) { ctx.catalog.clearFailedCache(); ctx.catalog.clearMemo(); }
      const sitesSource = ctx.sources.get().find((s) => (s as unknown as { type?: string }).type === 'sites');
      if (!sitesSource) return { rows: {}, languages: {} };
      const rawText = await ctx.catalog.fetchCached(sitesSource.url, true, force);
      if (!rawText) throw new Error('failed to load sites catalog');
      const parsed = JSON.parse(rawText) as HomeShared['sites'];
      ctx.catalog.setSitesCatalog(parsed.rows ?? {});
      if (parsed.rows && typeof parsed.rows === 'object') {
        void ctx.catalog.ensureWorkingSites().catch(() => undefined);
        for (const [rowKey, items] of Object.entries(parsed.rows)) {
          if (!Array.isArray(items)) continue;
          const kind = rowKey === 'anime' ? 'anime' : rowKey === 'tv' ? 'episode' : 'movie';
          for (const item of items) {
            if (item && typeof item === 'object' && typeof item.url === 'string' && item.url) {
              (item as { working?: 1 | 0 | -1 }).working = ctx.catalog.computeWorkingStatus(item.url, kind);
            }
          }
        }
      }
      return parsed;
    },
    readSportsChannels: (countryRaw = '') => {
      const cleaned = countryRaw.trim().toUpperCase().replace(/[^A-Z]/g, '');
      const country = /^[A-Z]{2,3}$/.test(cleaned) ? cleaned : '';
      const countryRe = country ? new RegExp(`^\\[?${country}\\]?[:\\s-]`, 'i') : null;
      const hideOffline = ctx.settings.get().hideOffline !== false;
      const historyOrder = new Map<string, number>();
      ctx.iptvHistory.get().forEach((h, i) => { if (!historyOrder.has(h.channelId)) historyOrder.set(h.channelId, i); });
      const sports = ctx.iptv.allChannels().filter((c) => {
        if (hideOffline && ctx.health.offline(c.id)) return false;
        const g = c.group ?? '';
        return /\bsports?\b/i.test(g) || (!g && /\bsports?\b/i.test(c.name));
      });
      const rank = (c: (typeof sports)[number]): number => {
        const w = historyOrder.get(c.id);
        if (w !== undefined) return w;
        if (country && (c.country ?? '').trim().toUpperCase() === country) return 1000;
        if (countryRe?.test(c.name)) return 1500;
        return 2000;
      };
      return sports.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name)).slice(0, 80);
    },
    trackingSummary: () => ({ ...ctx.tracking.status(), punchplay: ctx.punchplay.status(), simkl: ctx.simkl.status() }),
    publicIndex: (index: SourceIndex, adult = Boolean(ctx.settings.get().showAdult)) => ({
      ...index,
      sources: index.sources.filter((s) => adult || !s.adult)
    })
  };

  r.use((req, res, next) => {
    applyCorsHeaders(req, res);
    if (req.method === 'OPTIONS') { res.status(204).end(); return; }
    next();
  });
  r.use(createPinMiddleware(() => getAccessPin(ctx.settings), pinLimiter));

  mountAuthSettingsRoutes(r, deps);
  mountSitesPrefsRoutes(r, deps);
  mountHomeRoutes(r, deps);
  mountDebridRoutes(r, deps);
  mountSourcesRoutes(r, deps);
  mountLibraryRoutes(r, deps);
  mountIptvRoutes(r, deps);
  mountMediaRoutes(r, deps);
  mountCatalogRoutes(r, deps);
  mountTrackingProfileRoutes(r, deps);

  r.use((err: Error & { statusCode?: number; status?: number; extra?: Record<string, unknown> }, req: Request, res: Response, _next: NextFunction) => {
    const status = Number(err.statusCode ?? err.status ?? 500) || 500;
    if (status >= 500) ctx.log.error({ err }, 'api error');
    else if (!(err instanceof HttpError)) ctx.log.warn({ err, status }, 'api client error');
    if (!res.headersSent) {
      applyCorsHeaders(req, res);
      res.status(status).json({ error: err.message, ...(err.extra ?? {}) });
    }
  });

  return r;
}
