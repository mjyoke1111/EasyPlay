import { Router, type Request, type Response, type NextFunction } from 'express';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { timingSafeEqual } from 'node:crypto';
import type {
  SiteSource, AppSettings, IptvPlaylist, IptvChannel, EpgProgram,
  ResumeEntry, FavoriteEntry, MyListItem, ContinueEntry, SourceIndex,
  IptvPin, IptvHistoryEntry, StreamType, WatchedEntry
} from '@easyplay/core';
import {
  normalizeCatalog, buildSearchUrl, EASYPLAY_INDEX_URL, EASYPLAY_SITES_URL,
  parseHlsMaster, detectStreamType, continueTitle, streamKey,
  mergeIptvCategories, sortIptvCategories, siteStem, titleKey,
  hostOf, cleanHost, platformsForCountry, rankDeeplinks, APP_NAME, APP_VERSION
} from '@easyplay/core';
import type { JsonStore } from './storage';
import type { IptvService } from './iptv';
import { DownloadManager } from './downloads';
import { discoverCastDevices, castToDevice, type CastDevice } from './cast';
import {
  searchSubtitles, downloadSubtitleVtt, searchSubdl, downloadSubdlVtt,
  searchTheSubtitleDb, searchSubsource, downloadSubsourceVtt,
  downloadRemoteSubtitleVtt, searchOpenSubtitlesAddon, mixSubtitleResults
} from './subtitles';
import { searchAddon, downloadAddonVtt } from './subaddon';
import { normalizeStreamAddonUrl, probeStreamAddonManifest } from './streamaddon';
import { buildEpisodeCalendar, fetchStremioAddonCatalogItems, probeStremioCatalogAddon } from './nuvio-features';
import { stremioRoutes } from './stremio';
import { pairRoutes, type PairStore } from './pair';
import { syncRoutes } from './sync';
import { decodeToPcm, estimateOffset, fetchAudioHead } from './subsync';
import { proxyHandler } from './proxy';
import { extractFromPage } from './extract';
import { siteRoutes } from './engine/routes';
import { applyCorsHeaders, escapeHtml, fetchBuffer, lanAddresses, type Dispatcher, type Logger } from './util';

export interface ServerCtx {
  dataDir: string;
  uiDir?: string;
  host: string;
  port?: number;
  log: Logger;
  dispatcher: Dispatcher;
  settings: JsonStore<AppSettings>;
  sources: JsonStore<SiteSource[]>;
  playlists: JsonStore<IptvPlaylist[]>;
  iptvState: JsonStore<IptvStateFile>;
  resume: JsonStore<Record<string, ResumeEntry>>;
  favorites: JsonStore<FavoriteEntry[]>;
  intros: JsonStore<Record<string, { start: number; end: number }>>;
  iptv: IptvService;
  downloads: DownloadManager;
  catalog: import('./catalog').CatalogService;
  recs: import('./recs').RecsService;
  tracking: import('./tracking').TrackingService;
  punchplay: import('./punchplay').PunchPlayService;
  warp: import('./warp').WarpService;
  site: import('./engine/manager').SiteManager;
  racer?: import('./engine/racer').StreamRacer;
  indexes: import('./indexes').IndexService;
  events: import('./events').EventsService;
  offerEvents?: () => number;
  library: import('./library').LibraryService;
  mylist?: JsonStore<MyListItem[]>;
  cont?: JsonStore<ContinueEntry[]>;
  pair?: PairStore;
  dispatcherFor: (host: string) => Dispatcher | undefined;
  reloadDispatcher?: () => Promise<void>;
  clients: import('./clients').ClientRegistry;
  health: import('./health').ChannelHealth;
  pins: JsonStore<IptvPin[]>;
  iptvHistory: JsonStore<IptvHistoryEntry[]>;
  simkl: import('./simkl').SimklService;
  mdblist?: import('./mdblist').MdbListService;
  watched?: import('./nuvio-features').WatchedManager;
  profiles?: import('./nuvio-features').ProfileManager;
  update: import('./update').UpdateService;
  blocklist: import('./hagezi').Blocklist;
  broadcast: (type: string, data: unknown) => void;
}

type IptvStateFile = { channels: Record<string, IptvChannel[]>; epg: Record<string, EpgProgram[]> };
export type { IptvStateFile };

class HttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly extra?: Record<string, unknown>
  ) {
    super(message);
  }
}

function fail(status: number, message: string, extra?: Record<string, unknown>): never {
  throw new HttpError(status, message, extra);
}

const wrap = (fn: (req: Request, res: Response) => unknown) =>
  (req: Request, res: Response, next: NextFunction): void => {
    Promise.resolve().then(() => fn(req, res)).catch(next);
  };

const PROXY_HEADERS = [
  'x-forwarded-for', 'forwarded', 'x-real-ip', 'cf-connecting-ip',
  'true-client-ip', 'x-forwarded-host', 'x-forwarded-proto'
] as const;

function trackerPage(title: string, message: string): string {
  const t = escapeHtml(title);
  const m = escapeHtml(message);
  return `<!doctype html><html><head><meta charset="utf-8"><title>Easy Play · ${t}</title>
<style>body{font-family:system-ui;background:#0f0f14;color:#ececf1;display:flex;align-items:center;justify-content:center;height:100vh;margin:0}
.card{max-width:520px;padding:32px;border-radius:16px;background:#1a1a24;text-align:center}h1{font-size:1.3rem;margin:0 0 10px}p{color:#9a9aa5}</style>
</head><body><div class="card"><h1>${t}</h1><p>${m}</p></div></body></html>`;
}

export function isLoopbackAddress(addr?: string): boolean {
  const a = (addr ?? '').trim();
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
}

export function pinMatches(expected: string, provided: string): boolean {
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(provided, 'utf8');
  return a.length > 0 && a.length === b.length && timingSafeEqual(a, b);
}

/** True when a request came directly from localhost (not relayed through a proxy or cross-site web origin). */
export function isDirectLoopbackRequest(req: {
  socket?: { remoteAddress?: string };
  headers?: Record<string, unknown>;
  header?: (name: string) => string | undefined;
}): boolean {
  if (!isLoopbackAddress(req.socket?.remoteAddress)) return false;
  const hdr = (name: string): string => {
    const v = req.headers?.[name] ?? req.header?.(name);
    if (Array.isArray(v)) return String(v[0] ?? '').trim();
    return v == null ? '' : String(v).trim();
  };
  for (const h of PROXY_HEADERS) if (hdr(h)) return false;
  if (hdr('sec-fetch-site').toLowerCase() === 'cross-site') return false;
  const origin = hdr('origin');
  if (/^https?:\/\//i.test(origin) && !/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(origin)) {
    return false;
  }
  return true;
}

export function getAccessPin(settings: JsonStore<AppSettings>): string {
  return String(settings.get().accessPin ?? '').trim() || String(process.env.EASYPLAY_PIN ?? '').trim();
}

export function createPinMiddleware(getPin: () => string | undefined) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (req.method === 'OPTIONS') return next();
    const expected = String(getPin() ?? '').trim();
    if (!expected || isDirectLoopbackRequest(req)) return next();
    const p = (req.path || '').toLowerCase();
    if (
      !p.startsWith('/api/') ||
      p === '/api/health' ||
      p === '/api/discover' ||
      p === '/api/auth/verify' ||
      p === '/api/pair/start' ||
      p.startsWith('/api/pair/status/') ||
      p.startsWith('/api/pair/complete/')
    ) return next();
    const provided = String(req.header('x-easyplay-pin') ?? req.query.pin ?? '');
    if (pinMatches(expected, provided)) return next();
    res.status(401).json({ error: 'PIN required', pinRequired: true });
  };
}

export function warpStatusPayload(ctx: Pick<ServerCtx, 'warp' | 'settings'>) {
  const st = ctx.warp.status();
  const s = ctx.settings.get();
  return { ...st, enabled: Boolean(s.warpCli || st.running), warpBrowser: Boolean(s.warpBrowser), proxyUrl: s.proxyUrl ?? '' };
}

function softBudget<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise<T>((resolve) => {
    let settled = false;
    const done = (val: T): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(val);
    };
    const timer = setTimeout(() => done(fallback), ms);
    timer.unref?.();
    p.then(done, () => done(fallback));
  });
}

const sendVtt = (res: Response, vtt: string): void => {
  res.setHeader('content-type', 'text/vtt; charset=utf-8');
  res.send(vtt);
};

export function buildRouter(ctx: ServerCtx): Router {
  const r = Router();
  const HAS_FFMPEG = DownloadManager.hasFfmpeg();
  const bodyObj = <T extends Record<string, unknown>>(req: Request): T => ((req.body ?? {}) as T);
  const asType = (t: string): 'movie' | 'series' | null => (t === 'movie' || t === 'series' ? t : null);
  const catalogCache = (_req: Request, res: Response, next: NextFunction): void => {
    res.setHeader('Cache-Control', 'public, max-age=180, stale-while-revalidate=900');
    next();
  };

  /* ---- shared helpers ---- */

  const notifyWarpChanged = async (): Promise<void> => {
    if (ctx.reloadDispatcher) await ctx.reloadDispatcher();
    else ctx.broadcast('warp:status', warpStatusPayload(ctx));
  };

  const getSitePlaysCounts = (): Record<string, number> => {
    let map = ctx.settings.get().sitePlays;
    if (map === undefined) {
      const seeded: Record<string, string[]> = {};
      const addSeed = (siteOrUrl?: string, title?: string): void => {
        const stem = siteStem(siteOrUrl ?? '');
        const tk = titleKey(title ?? '');
        if (!stem || !tk) return;
        const arr = (seeded[stem] ??= []);
        if (!arr.includes(tk) && arr.length < 200) arr.push(tk);
      };
      for (const c of ctx.library.listContinue()) addSeed(c.siteUrl || c.site, c.name);
      for (const rItem of Object.values(ctx.resume.get())) addSeed(rItem.site, rItem.title);
      ctx.settings.update((s) => { if (s.sitePlays === undefined) s.sitePlays = seeded; });
      map = ctx.settings.get().sitePlays ?? seeded;
    }
    const counts: Record<string, number> = {};
    for (const [k, list] of Object.entries(map ?? {})) if (Array.isArray(list) && list.length > 0) counts[k] = list.length;
    return counts;
  };

  const refreshOnePlaylist = async (playlist: IptvPlaylist): Promise<number> => {
    const count = await ctx.iptv.refresh(playlist, () => persistIptv(ctx));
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
        name: entry.name || hostOf(entry.url, 'stream'),
        kind: 'm3u',
        url: entry.url,
        enabled: true,
        updatedAt: new Date().toISOString()
      };
      ctx.playlists.update((list) => list.push(pl));
      ctx.broadcast('iptv', ctx.playlists.get());
      void refreshOnePlaylist(pl).then(() => ctx.broadcast('iptv', ctx.playlists.get())).catch(() => undefined);
      return;
    }
    const removed = ctx.playlists.get().filter((p) => p.url === entry.url);
    if (!removed.length) return;
    ctx.playlists.set(ctx.playlists.get().filter((p) => p.url !== entry.url));
    const state = ctx.iptv.getState();
    for (const p of removed) { delete state.channels[p.id]; delete state.epg[p.id]; }
    persistIptv(ctx);
    ctx.broadcast('iptv', ctx.playlists.get());
  };

  const addIndexEntry = (entry: { name: string; url: string; type: string; adult?: boolean }): boolean => {
    if (ctx.sources.get().some((s) => s.url === entry.url)) return false;
    ctx.sources.update((list) => list.push({
      id: `src-${entry.type}-${Math.random().toString(36).slice(2, 8)}`,
      name: entry.name,
      url: entry.url,
      category: entry.type === 'playlist' ? 'iptv' : entry.type === 'events' ? 'sports' : 'movies',
      type: entry.type,
      adult: entry.adult,
      enabled: true,
      addedAt: new Date().toISOString()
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
      const keys = Object.keys(map);
      if (keys.length > 500) {
        keys
          .sort((a, b) => Date.parse(map[a]?.updatedAt ?? '') - Date.parse(map[b]?.updatedAt ?? ''))
          .slice(0, keys.length - 500)
          .forEach((old) => delete map[old]);
      }
      s.titleSources = map;
    });
  };

  const buildHealth = (req: Request) => {
    const expected = getAccessPin(ctx.settings);
    const provided = String(req.header('x-easyplay-pin') ?? req.query.pin ?? '');
    return {
      ok: true,
      app: APP_NAME,
      version: APP_VERSION,
      platform: process.platform,
      siteEngine: ctx.site.available(),
      ips: lanAddresses(),
      port: ctx.port || ctx.settings.get().port,
      adblock: ctx.settings.get().adblock,
      ffmpeg: HAS_FFMPEG,
      hasApk: Boolean(ctx.uiDir && fs.existsSync(path.join(ctx.uiDir, 'EasyPlay.apk'))),
      pinRequired: Boolean(expected),
      authenticated: !expected || isDirectLoopbackRequest(req) || pinMatches(expected, provided)
    };
  };

  const readHistoryList = () =>
    Object.values(ctx.resume.get()).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, 100);

  const readSitesDirectory = async (force = false): Promise<{
    rows: Record<string, Array<{ name: string; url: string; tags?: string[]; pick?: boolean; index?: boolean }>>;
    languages?: Record<string, Array<{ name: string; url: string }>>;
  }> => {
    if (force) { ctx.catalog.clearFailedCache(); ctx.catalog.clearMemo(); }
    const sitesSource = ctx.sources.get().find((s) => (s as unknown as { type?: string }).type === 'sites');
    if (!sitesSource) return { rows: {}, languages: {} };
    const rawText = await ctx.catalog.fetchCached(sitesSource.url, true, force);
    if (!rawText) throw new Error('failed to load sites catalog');
    const parsed = JSON.parse(rawText) as {
      rows: Record<string, Array<{ name: string; url: string; tags?: string[]; pick?: boolean; index?: boolean }>>;
      languages?: Record<string, Array<{ name: string; url: string }>>;
    };
    ctx.catalog.setSitesCatalog(parsed.rows ?? {});
    return parsed;
  };

  const readSportsChannels = (countryRaw = ''): IptvChannel[] => {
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
    const rank = (c: IptvChannel): number => {
      const w = historyOrder.get(c.id);
      if (w !== undefined) return w;
      if (country && (c.country ?? '').trim().toUpperCase() === country) return 1000;
      if (countryRe?.test(c.name)) return 1500;
      return 2000;
    };
    return sports.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name)).slice(0, 80);
  };

  const trackingSummary = () => ({ ...ctx.tracking.status(), punchplay: ctx.punchplay.status(), simkl: ctx.simkl.status() });
  const publicIndex = (index: SourceIndex, adult = Boolean(ctx.settings.get().showAdult)) => ({
    ...index,
    sources: index.sources.filter((s) => adult || !s.adult)
  });

  /* ---- CORS + PIN middleware ---- */

  r.use((req, res, next) => {
    applyCorsHeaders(req, res);
    if (req.method === 'OPTIONS') { res.status(204).end(); return; }
    next();
  });
  r.use(createPinMiddleware(() => getAccessPin(ctx.settings)));

  /* ---- WARP ---- */

  r.get('/api/warp/status', (_req, res) => res.json(ctx.warp.status()));
  r.get('/api/warp/log', (req, res) => res.json({ log: ctx.warp.logTail(Math.min(400, Number(req.query.lines ?? 80) || 80)) }));
  r.post('/api/warp/start', wrap(async (_req, res) => {
    const out = await ctx.warp.start();
    await notifyWarpChanged();
    res.json({ started: true, already: out.already, ...ctx.warp.status() });
  }));
  r.post('/api/warp/stop', wrap(async (_req, res) => {
    ctx.warp.stop();
    await notifyWarpChanged();
    res.json({ stopped: true, ...ctx.warp.status() });
  }));
  r.post('/api/warp/register', wrap(async (_req, res) => res.json(await ctx.warp.registerAccount())));

  /* ---- site engine & racer ---- */

  r.use(siteRoutes(ctx.site, {
    racer: ctx.racer,
    resolveSticky: (key) => ctx.settings.get().titleSources?.[key],
    getMaxQuality: () => Number(ctx.settings.get().maxQuality ?? 0) || 0,
    getConcurrency: () => { const c = Number(ctx.settings.get().raceConcurrency ?? 0) || 0; return c >= 1 ? c : undefined; }
  }));

  /* ---- title sources, site rules & site prefs ---- */

  r.get('/api/title-sources', (_req, res) => res.json(ctx.settings.get().titleSources ?? {}));
  r.post('/api/title-sources', wrap((req, res) => {
    const b = bodyObj<{ key?: string; imdb?: string; tmdb?: string; host?: string; siteUrl?: string; pageUrl?: string; qualityHeight?: number; qualityLabel?: string }>(req);
    const host = String(b.host ?? '');
    const keys = [b.key, b.imdb, b.tmdb].filter((k): k is string => Boolean(k && String(k).trim()));
    if (!keys.length || !host.trim()) fail(400, 'key and host required');
    for (const k of keys) {
      upsertTitleSource(String(k), {
        host,
        siteUrl: b.siteUrl ? String(b.siteUrl) : undefined,
        pageUrl: b.pageUrl ? String(b.pageUrl) : undefined,
        qualityHeight: Number(b.qualityHeight ?? 0) || undefined,
        qualityLabel: b.qualityLabel ? String(b.qualityLabel) : undefined
      });
    }
    res.json(ctx.settings.get().titleSources ?? {});
  }));

  r.get('/api/site-rules', (_req, res) => res.json(ctx.settings.get().siteRules ?? {}));
  r.post('/api/site-rules', wrap((req, res) => {
    const b = bodyObj<{ host?: string; adblock?: boolean; nativePlayer?: boolean; warp?: boolean }>(req);
    const host = String(b.host ?? '').trim().toLowerCase();
    if (!host) fail(400, 'host required');
    ctx.settings.update((s) => {
      const rules = { ...(s.siteRules ?? {}) };
      if (b.adblock === undefined && b.nativePlayer === undefined && b.warp === undefined) delete rules[host];
      else {
        rules[host] = {
          ...(rules[host] ?? {}),
          ...(b.adblock === undefined ? {} : { adblock: Boolean(b.adblock) }),
          ...(b.nativePlayer === undefined ? {} : { nativePlayer: Boolean(b.nativePlayer) }),
          ...(b.warp === undefined ? {} : { warp: Boolean(b.warp) })
        };
      }
      s.siteRules = rules;
    });
    if (b.warp !== undefined) ctx.broadcast('warp:status', warpStatusPayload(ctx));
    res.json(ctx.settings.get().siteRules ?? {});
  }));
  r.post('/api/site-rules/outcome', wrap((req, res) => {
    const b = bodyObj<{ host?: string; ok?: boolean }>(req);
    const host = String(b.host ?? '').trim().replace(/^www\./i, '').toLowerCase();
    if (!host) fail(400, 'host required');
    const ok = Boolean(b.ok);
    ctx.settings.update((s) => {
      const rules = { ...(s.siteRules ?? {}) };
      const cur = rules[host] ?? {};
      rules[host] = { ...cur, wins: (Number(cur.wins ?? 0) || 0) + (ok ? 1 : 0), fails: (Number(cur.fails ?? 0) || 0) + (ok ? 0 : 1), lastOutcomeAt: Date.now() };
      s.siteRules = rules;
    });
    res.json(ctx.settings.get().siteRules ?? {});
  }));

  r.get('/api/sites/prefs', (_req, res) => res.json({ plays: getSitePlaysCounts(), order: ctx.settings.get().siteOrder ?? {} }));
  r.post('/api/sites/played', wrap((req, res) => {
    const b = bodyObj<{ siteUrl?: string; host?: string; title?: string }>(req);
    const stem = siteStem(String(b.siteUrl ?? b.host ?? ''));
    const tk = titleKey(String(b.title ?? ''));
    if (!stem || !tk) fail(400, 'siteUrl (or host) and title required');
    getSitePlaysCounts();
    ctx.settings.update((s) => {
      const plays = { ...(s.sitePlays ?? {}) };
      const existing = Array.isArray(plays[stem]) ? [...plays[stem]] : [];
      if (!existing.includes(tk)) {
        existing.unshift(tk);
        if (existing.length > 200) existing.length = 200;
        plays[stem] = existing;
        s.sitePlays = plays;
      }
    });
    res.json({ plays: getSitePlaysCounts() });
  }));
  r.put('/api/sites/order', wrap((req, res) => {
    const b = bodyObj<{ kind?: string; order?: unknown }>(req);
    const kind = String(b.kind ?? '');
    if (kind !== 'movie' && kind !== 'series' && kind !== 'anime') fail(400, 'kind must be movie, series or anime');
    const clean = Array.isArray(b.order) ? b.order.map((x) => String(x).trim()).filter(Boolean).slice(0, 200) : [];
    ctx.settings.update((s) => {
      const next = { ...(s.siteOrder ?? {}) };
      if (clean.length) next[kind] = clean;
      else delete next[kind];
      s.siteOrder = next;
    });
    res.json({ order: ctx.settings.get().siteOrder ?? {} });
  }));

  /* ---- update / health / discover / home / auth / settings ---- */

  r.get('/api/update', wrap(async (req, res) => res.json(await ctx.update.check(String(req.query.force ?? '') === '1'))));
  r.get('/api/health', (req, res) => res.json(buildHealth(req)));
  r.get('/api/discover', (_req, res) => {
    const port = ctx.port || ctx.settings.get().port;
    const lanUrls = lanAddresses().map((ip) => `http://${ip}:${port}`);
    res.setHeader('Cache-Control', 'no-cache');
    res.json({
      app: APP_NAME, version: APP_VERSION, platform: process.platform, hostname: os.hostname(),
      port, urls: lanUrls, stremioUrl: lanUrls[0] ? `${lanUrls[0]}/stremio/manifest.json` : null,
      pinRequired: Boolean(getAccessPin(ctx.settings)),
      capabilities: { siteEngine: Boolean(ctx.site?.available?.()), stremio: true, sync: true, cast: true, downloads: true }
    });
  });
  r.use(pairRoutes(ctx));
  r.use(syncRoutes(ctx));

  type HomeShared = {
    hero: ReturnType<typeof compactHero>[];
    catalogs: { movieNew: ReturnType<typeof compactCard>[]; moviePopular: ReturnType<typeof compactCard>[]; seriesNew: ReturnType<typeof compactCard>[] };
    aioRows: Awaited<ReturnType<typeof ctx.catalog.aio.homeRows>>;
    sportEvents: Awaited<ReturnType<typeof ctx.events.list>>['events'];
    studioBrands: Array<{ id: string; name: string; color?: string }>;
    kidsBrands: Array<{ id: string; name: string; color?: string }>;
    sites: Awaited<ReturnType<typeof readSitesDirectory>>;
    at: number;
  };
  const compactCard = (t: import('@easyplay/core').CatalogTitle) => ({
    id: t.id, tmdb: t.tmdb, type: t.type, name: t.name, year: t.year, released: t.released,
    rating: t.rating, poster: t.poster, background: '', overview: '', runtime: t.runtime,
    genres: t.genres, trailer: '', anime: t.anime, episodes: [] as import('@easyplay/core').CatalogTitle['episodes'],
    ...(t.ageRating ? { ageRating: t.ageRating } : {}),
    ...(t.logo ? { logo: t.logo } : {})
  });
  const compactHero = (t: import('@easyplay/core').CatalogTitle) => ({
    ...t,
    episodes: [] as import('@easyplay/core').CatalogTitle['episodes'],
    overview: (t.overview ?? '').slice(0, 320)
  });
  const HOME_FRESH_MS = 60_000;
  const HOME_STALE_MS = 10 * 60_000;
  const homeCache = new Map<string, HomeShared>();
  const homeInflight = new Map<string, Promise<HomeShared>>();

  const buildHomeShared = async (country: string): Promise<HomeShared> => {
    const pMovieNew = ctx.catalog.list('movie', 'new', country).then((x) => x ?? []).catch(() => [] as import('@easyplay/core').CatalogTitle[]);
    const pMoviePop = ctx.catalog.list('movie', '', country).then((x) => x ?? []).catch(() => [] as import('@easyplay/core').CatalogTitle[]);
    const pSeriesNew = ctx.catalog.list('series', 'new', country).then((x) => x ?? []).catch(() => [] as import('@easyplay/core').CatalogTitle[]);
    const pAio = ctx.catalog.aio.homeRows().catch(() => [] as Array<{ type: string; id: string; name: string; extra: string }>);
    const pEvents = ctx.events.list(country, false).catch(() => ({ events: [] as Awaited<ReturnType<typeof ctx.events.list>>['events'], updatedAt: null }));
    const pStudios = ctx.catalog.brands('studios').catch(() => [] as Awaited<ReturnType<typeof ctx.catalog.brands>>);
    const pKids = ctx.catalog.brands('kids').catch(() => [] as Awaited<ReturnType<typeof ctx.catalog.brands>>);
    const pSites = readSitesDirectory(false).catch(() => ({ rows: {}, languages: {} }));

    const assemble = (
      movieNewRaw: import('@easyplay/core').CatalogTitle[],
      moviePopularRaw: import('@easyplay/core').CatalogTitle[],
      seriesNewRaw: import('@easyplay/core').CatalogTitle[],
      aioRows: Array<{ type: string; id: string; name: string; extra: string }>,
      eventsOut: { events: Awaited<ReturnType<typeof ctx.events.list>>['events'] },
      studiosRaw: Awaited<ReturnType<typeof ctx.catalog.brands>>,
      kidsRaw: Awaited<ReturnType<typeof ctx.catalog.brands>>,
      sites: HomeShared['sites']
    ): HomeShared => ({
      hero: movieNewRaw.filter((t) => t.background).slice(0, 6).map(compactHero),
      catalogs: {
        movieNew: movieNewRaw.slice(0, 24).map(compactCard),
        moviePopular: moviePopularRaw.slice(0, 24).map(compactCard),
        seriesNew: seriesNewRaw.slice(0, 24).map(compactCard)
      },
      aioRows,
      sportEvents: (eventsOut.events ?? []).slice(0, 24),
      studioBrands: studiosRaw.slice(0, 12).map(({ id, name, color }) => ({ id, name, color })),
      kidsBrands: kidsRaw.slice(0, 12).map(({ id, name, color }) => ({ id, name, color })),
      sites,
      at: Date.now()
    });

    const storeShared = (entry: HomeShared): void => {
      if (homeCache.size >= 16) {
        const oldest = homeCache.keys().next().value;
        if (oldest !== undefined) homeCache.delete(oldest);
      }
      homeCache.set(country, entry);
    };

    const [movieNewRaw, moviePopularRaw, seriesNewRaw, aioRows, eventsOut, studiosRaw, kidsRaw, sites] = await Promise.all([
      softBudget(pMovieNew, 2200, []),
      softBudget(pMoviePop, 2200, []),
      softBudget(pSeriesNew, 2200, []),
      softBudget(pAio, 2200, []),
      softBudget(pEvents, 2200, { events: [] as Awaited<ReturnType<typeof ctx.events.list>>['events'], updatedAt: null }),
      softBudget(pStudios, 2200, []),
      softBudget(pKids, 2200, []),
      softBudget(pSites, 2200, { rows: {}, languages: {} })
    ]);
    const built = assemble(movieNewRaw, moviePopularRaw, seriesNewRaw, aioRows, eventsOut, studiosRaw, kidsRaw, sites);
    const complete = built.catalogs.movieNew.length > 0 && built.catalogs.moviePopular.length > 0 && built.catalogs.seriesNew.length > 0;
    if (complete) {
      storeShared(built);
    } else {
      // Cache briefly (3s) so rapid retries never double-stall, while upgrading the cache as soon as the inflight fetches settle.
      storeShared({ ...built, at: Date.now() - HOME_FRESH_MS + 3_000 });
      void Promise.all([pMovieNew, pMoviePop, pSeriesNew, pAio, pEvents, pStudios, pKids, pSites])
        .then(([mn, mp, sn, ar, ev, st, kd, si]) => {
          const full = assemble(mn, mp, sn, ar, ev, st, kd, si);
          if (full.catalogs.movieNew.length > 0 || full.catalogs.moviePopular.length > 0 || full.catalogs.seriesNew.length > 0) {
            storeShared(full);
          }
        })
        .catch(() => undefined);
    }
    return built;
  };

  const getHomeShared = (country: string, forceFresh = false): Promise<HomeShared> => {
    const cached = !forceFresh ? homeCache.get(country) : undefined;
    const age = cached ? Date.now() - cached.at : Infinity;
    if (cached && age < HOME_FRESH_MS) return Promise.resolve(cached);
    let inflight = homeInflight.get(country);
    if (!inflight) {
      inflight = buildHomeShared(country).finally(() => homeInflight.delete(country));
      homeInflight.set(country, inflight);
    }
    if (cached && age < HOME_STALE_MS) {
      void inflight.catch(() => undefined);
      return Promise.resolve(cached);
    }
    return inflight;
  };

  r.get('/api/home', wrap(async (req, res) => {
    const country = String(req.query.country ?? '').trim();
    const shared = await getHomeShared(country, req.query.refresh === '1');
    res.setHeader('Cache-Control', 'private, no-cache');
    res.json({
      health: buildHealth(req),
      sourceCount: ctx.sources.get().length,
      history: readHistoryList(),
      favorites: ctx.favorites.get(),
      continueList: ctx.library.listContinue(),
      myList: ctx.library.listMyList(),
      watched: ctx.watched?.list() ?? [],
      profile: ctx.profiles?.list().active,
      profilesState: ctx.profiles?.list(),
      warp: warpStatusPayload(ctx),
      platforms: platformsForCountry(country),
      hero: shared.hero,
      catalogs: shared.catalogs,
      aioRows: shared.aioRows,
      sportEvents: shared.sportEvents,
      sportChannels: readSportsChannels(country),
      studioBrands: shared.studioBrands,
      kidsBrands: shared.kidsBrands,
      sites: shared.sites
    });
  }));

  r.post('/api/auth/verify', (req, res) => {
    const expected = getAccessPin(ctx.settings);
    res.json({ ok: !expected || pinMatches(expected, String((req.body as { pin?: string })?.pin ?? '')) });
  });

  const ALLOWED_SETTINGS_KEYS = new Set<string>([
    'adblock', 'proxyUrl', 'warpCli', 'opensubtitlesKey', 'subdlKey', 'subsourceKey', 'subtitleAddon',
    'streamAddons', 'omdbKey', 'aioUrl', 'preferredLanguage', 'introAutoskip', 'introWindowStart',
    'introWindowEnd', 'showAdult', 'hideOffline', 'downloadConnections', 'downloadsFolder', 'autoSubs',
    'autoSubsLang', 'smoothVideo', 'warpBrowser', 'maxQuality', 'siteRules', 'traktClientId',
    'traktClientSecret', 'anilistClientId', 'malClientId', 'simklClientId', 'mdblistKey', 'mdblistLists',
    'catalogAddons', 'warpDns', 'eventsOffered', 'accessPin', 'loadingStyle', 'showAddressBar',
    'cursorMode', 'cursorLook', 'cursorSize', 'swipeControls', 'autoPip', 'audioLanguage',
    'defaultVolumeBoost', 'defaultDialogBoost', 'sitePlays', 'siteOrder', 'smartAutoPlay',
    'raceConcurrency', 'titleSources', 'theme', 'accent', 'uiDensity', 'reducedMotion'
  ]);
  let catalogAddonsCache: { at: number; key: string; data: import('./nuvio-features').StremioCatalogRef[] } | null = null;
  let calendarCache: { at: number; profileId: string; data: import('@easyplay/core').CalendarEpisode[] } | null = null;
  const probedCatalogAddons = new Set<string>();

  r.get('/api/settings', (_req, res) => res.json(ctx.settings.get()));
  r.post('/api/settings', wrap(async (req, res) => {
    const rawPatch = bodyObj<Record<string, unknown>>(req);
    const patch: Partial<AppSettings> = {};
    for (const [k, v] of Object.entries(rawPatch)) {
      if (ALLOWED_SETTINGS_KEYS.has(k)) (patch as Record<string, unknown>)[k] = v;
    }
    const cur = ctx.settings.get();
    const next: AppSettings = { ...cur, ...patch, port: cur.port };
    if (ctx.profiles?.list().active.kids) next.showAdult = false;
    if (patch.accessPin !== undefined && !String(patch.accessPin).trim()) delete next.accessPin;
    ctx.settings.set(next);
    if (patch.downloadConnections !== undefined) ctx.downloads.connections = Math.max(1, Math.min(8, Number(patch.downloadConnections) || 4));
    if (patch.warpDns !== undefined) ctx.warp.dns = String(patch.warpDns ?? '');
    if (patch.downloadsFolder !== undefined) ctx.downloads.downloadsFolder = String(patch.downloadsFolder ?? '');
    if (patch.aioUrl !== undefined) { ctx.catalog.clearMemo(); homeCache.clear(); }
    if (patch.mdblistKey !== undefined) ctx.mdblist?.clearCache();
    if (patch.catalogAddons !== undefined) catalogAddonsCache = null;
    if (patch.proxyUrl !== undefined || patch.warpCli !== undefined || patch.warpBrowser !== undefined) await notifyWarpChanged();
    res.json({ ...next, restartRequired: false });
  }));

  /* ---- sources & extraction ---- */

  r.get('/api/sources', (_req, res) => {
    const list = ctx.sources.get();
    res.json(ctx.profiles?.list().active.kids ? list.filter((s) => !s.adult) : list);
  });
  r.post('/api/sources', wrap((req, res) => {
    const body = req.body as Partial<SiteSource>;
    if (!body.name || !body.url || !/^https?:\/\//i.test(body.url)) fail(400, 'name and http(s) url required');
    const src: SiteSource = {
      id: `src-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      name: body.name, url: body.url, category: body.category ?? 'other',
      language: body.language, search: body.search, enabled: true, addedAt: new Date().toISOString()
    };
    ctx.sources.update((list) => list.push(src));
    ctx.events.clear();
    ctx.catalog.clearDeeplinks();
    res.status(201).json(src);
  }));
  r.delete('/api/sources/:id', (req, res) => {
    let removed: SiteSource | undefined;
    ctx.sources.update((list) => {
      const i = list.findIndex((s) => s.id === req.params.id);
      if (i >= 0) removed = list.splice(i, 1)[0];
    });
    if (removed) { syncPlaylistSource(removed, 'remove'); ctx.events.clear(); ctx.catalog.clearDeeplinks(); }
    res.status(removed ? 204 : 404).end();
  });
  r.post('/api/sources/import', wrap(async (req, res) => {
    const { url, preset } = bodyObj<{ url?: string; preset?: string }>(req);
    const targets = [...(url ? [url] : []), ...(preset === 'easyplay' || preset === 'default' || !url ? [EASYPLAY_INDEX_URL, EASYPLAY_SITES_URL] : [])];
    const existing = new Set(ctx.sources.get().map((s) => `${s.name}|${new URL(s.url).hostname}`));
    let imported = 0;
    for (const target of targets) {
      try {
        const text = (await fetchBuffer(target, { dispatcher: ctx.dispatcher })).body.toString('utf8');
        let parsed: unknown;
        try { parsed = JSON.parse(text); } catch {
          parsed = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#')).map((line) => {
            const [label = '', u = ''] = line.split('|');
            const tag = label.trim().toLowerCase();
            return {
              name: label.replace(/^@/, ''), url: u.trim(),
              category: tag.startsWith('@deeplinks') ? 'movies' : tag.startsWith('@events') ? 'sports' : 'other',
              ...(tag.startsWith('@events') ? { type: 'events' } : {})
            };
          });
        }
        for (const src of normalizeCatalog(parsed)) {
          const dedupeKey = `${src.name}|${new URL(src.url).hostname}`;
          if (existing.has(dedupeKey)) continue;
          existing.add(dedupeKey);
          ctx.sources.update((list) => list.push(src));
          imported++;
        }
      } catch (err) {
        ctx.log.warn({ err, target }, 'source import failed for target');
      }
    }
    if (imported) ctx.events.clear();
    res.json({ imported, sources: ctx.sources.get() });
  }));
  r.post('/api/sources/search-url', wrap((req, res) => {
    const { sourceId, query } = bodyObj<{ sourceId?: string; query?: string }>(req);
    const src = ctx.sources.get().find((s) => s.id === sourceId);
    if (!src || !query) fail(400, 'sourceId and query required');
    res.json({ url: buildSearchUrl(src, query) });
  }));
  r.get('/api/sources/sites', wrap(async (req, res) => {
    const force = req.query.refresh === '1' || req.query.refresh === 'true';
    try {
      const parsed = await readSitesDirectory(force);
      if (Object.keys(parsed.rows ?? {}).length > 0 || Object.keys(parsed.languages ?? {}).length > 0) {
        res.setHeader('Cache-Control', 'public, max-age=120, stale-while-revalidate=600');
      }
      res.json(parsed);
    } catch (err) {
      fail(502, (err as Error).message);
    }
  }));
  r.post('/api/sources/import-index', wrap(async (req, res) => {
    ctx.catalog.clearFailedCache();
    ctx.catalog.clearMemo();
    const url = String(bodyObj<{ url?: string }>(req).url ?? EASYPLAY_INDEX_URL);
    const idx = JSON.parse((await fetchBuffer(url, { dispatcher: ctx.dispatcher, timeoutMs: 20000 })).body.toString('utf8')) as {
      sources?: Array<Record<string, unknown>>;
    };
    const adultOn = Boolean(ctx.settings.get().showAdult);
    let added = 0;
    for (const o of idx.sources ?? []) {
      const e = {
        id: `cat-${String(o.id ?? o.url)}`, name: String(o.name ?? o.id ?? o.url), url: String(o.url ?? ''),
        category: String(o.type ?? 'other'), type: String(o.type ?? 'playlist'),
        description: o.description ? String(o.description) : undefined, adult: Boolean(o.adult),
        enabled: true, addedAt: new Date().toISOString()
      } as unknown as SiteSource;
      if (!e.url.startsWith('http') || (e.adult && !adultOn)) continue;
      let pushed = false;
      ctx.sources.update((list) => { if (!list.some((s) => s.id === e.id)) { list.push(e); pushed = true; } });
      if (pushed) { syncPlaylistSource(e, 'add'); added++; }
    }
    res.json({ imported: added, sources: ctx.sources.get() });
  }));

  r.post('/api/sources/import-bundle', wrap(async (req, res) => {
    const rawUrl = String(bodyObj<{ url?: string }>(req).url ?? '').trim();
    const target = rawUrl.replace(/^stremio:\/\//i, 'https://');
    if (!/^https?:\/\//i.test(target)) fail(400, 'Enter a valid http(s):// or stremio:// URL');
    const fetched = await fetchBuffer(target, { dispatcher: ctx.dispatcher, timeoutMs: 20000 });
    if (fetched.status >= 400 || !fetched.body.length) fail(502, `URL returned HTTP ${fetched.status}`);
    const text = fetched.body.toString('utf8').trim();
    const added = { streamAddons: 0, aio: false, subtitleAddon: false, playlists: 0, indexes: 0 };
    const notes: string[] = [];

    const addStreamAddon = (u: string): void => {
      const root = normalizeStreamAddonUrl(u);
      if (!/^https?:\/\//i.test(root)) return;
      const cur = Array.isArray(ctx.settings.get().streamAddons) ? [...ctx.settings.get().streamAddons!] : [];
      if (!cur.includes(root) && cur.length < 6) {
        ctx.settings.update((s) => { s.streamAddons = [...cur, root]; });
        added.streamAddons += 1;
      }
    };
    const addM3uPlaylist = async (name: string, plUrl: string, kind: IptvPlaylist['kind'] = 'm3u', epgUrl?: string): Promise<void> => {
      if (!/^https?:\/\//i.test(plUrl)) return;
      if (ctx.playlists.get().some((p) => p.url === plUrl)) return;
      const pl: IptvPlaylist = {
        id: `iptv-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        name: name || hostOf(plUrl, 'IPTV Playlist'), kind, url: plUrl, epgUrl, enabled: true, updatedAt: new Date().toISOString()
      };
      ctx.playlists.update((list) => list.push(pl));
      added.playlists += 1;
      await refreshOnePlaylist(pl).catch(() => undefined);
    };

    if (/^#EXTM3U/i.test(text) || /\.m3u8?(\?|$)/i.test(target)) {
      await addM3uPlaylist(hostOf(target, 'IPTV Playlist'), target);
      res.json({ ok: true, summary: added.playlists ? 'Added IPTV playlist' : 'IPTV playlist already added', added });
      return;
    }

    let obj: Record<string, unknown>;
    try {
      const parsed = JSON.parse(text);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) fail(400, 'URL must point to a manifest.json, index.json, M3U, or bundle JSON');
      obj = parsed as Record<string, unknown>;
    } catch (err) {
      if (err instanceof HttpError) throw err;
      fail(400, 'URL did not return valid JSON or an M3U playlist');
    }

    // 1. Stremio / Nuvio / AIOMetadata addon manifest
    if (Array.isArray(obj.resources)) {
      const hasRes = (n: string) => (obj.resources as unknown[]).some((x) => x === n || (x && typeof x === 'object' && (x as { name?: unknown }).name === n));
      const addonName = typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim() : hostOf(target, 'Addon');
      const root = normalizeStreamAddonUrl(target);
      if (hasRes('stream')) { addStreamAddon(root); notes.push(`Stream addon: ${addonName}`); }
      if (hasRes('meta') || (!hasRes('stream') && hasRes('catalog'))) {
        ctx.settings.update((s) => { s.aioUrl = root; });
        ctx.catalog.clearMemo();
        added.aio = true;
        notes.push(`Catalog / AIOMetadata: ${addonName}`);
      }
      if (hasRes('subtitles') && !hasRes('stream') && !hasRes('meta')) {
        ctx.settings.update((s) => { s.subtitleAddon = `${root}/manifest.json`; });
        added.subtitleAddon = true;
        notes.push(`Subtitle addon: ${addonName}`);
      }
      if (!notes.length) fail(400, `${addonName} does not advertise stream, catalog, meta, or subtitle resources`);
      res.json({ ok: true, summary: notes.join(' · '), added });
      return;
    }

    // 2. Easy Play multi-addon config bundle ({ streamAddons, aioUrl, subtitleAddon, playlists, indexes })
    const isBundle = ['streamAddons', 'aioUrl', 'subtitleAddon', 'playlists', 'indexes'].some((k) => k in obj);
    if (isBundle) {
      if (Array.isArray(obj.streamAddons)) for (const u of obj.streamAddons) if (typeof u === 'string') addStreamAddon(u);
      if (typeof obj.aioUrl === 'string' && obj.aioUrl.trim()) {
        const check = await ctx.catalog.aio.validate(obj.aioUrl.trim());
        if (check.ok && check.cleanUrl) {
          ctx.settings.update((s) => { s.aioUrl = check.cleanUrl; });
          ctx.catalog.clearMemo();
          added.aio = true;
        }
      }
      if (typeof obj.subtitleAddon === 'string' && /^https?:\/\/|^stremio:\/\//i.test(obj.subtitleAddon.trim())) {
        ctx.settings.update((s) => { s.subtitleAddon = obj.subtitleAddon!.toString().trim().replace(/^stremio:\/\//i, 'https://'); });
        added.subtitleAddon = true;
      }
      if (Array.isArray(obj.playlists)) {
        for (const p of obj.playlists as Array<Record<string, unknown>>) {
          if (p && typeof p.url === 'string') await addM3uPlaylist(String(p.name ?? ''), p.url, 'm3u', typeof p.epgUrl === 'string' ? p.epgUrl : undefined);
        }
      }
      if (Array.isArray(obj.indexes)) {
        for (const u of obj.indexes) {
          if (typeof u !== 'string' || !/^https?:\/\//i.test(u.trim())) continue;
          try {
            const idx = await ctx.indexes.add(u.trim());
            const defs = idx.sources.filter((s) => !s.adult && (s.isDefault === true || s.default === true));
            for (const e of defs.length ? defs : idx.sources.filter((s) => !s.adult)) addIndexEntry(e);
            added.indexes += 1;
          } catch { /* skip bad index in bundle */ }
        }
      }
      if (added.streamAddons) notes.push(`${added.streamAddons} stream addon${added.streamAddons === 1 ? '' : 's'}`);
      if (added.aio) notes.push('AIOMetadata');
      if (added.subtitleAddon) notes.push('subtitle addon');
      if (added.playlists) notes.push(`${added.playlists} IPTV playlist${added.playlists === 1 ? '' : 's'}`);
      if (added.indexes) notes.push(`${added.indexes} source index${added.indexes === 1 ? '' : 'es'}`);
      res.json({ ok: true, summary: notes.length ? `Imported ${notes.join(', ')}` : 'Everything in this bundle was already configured', added });
      return;
    }

    // 3. Standard source index (index.json with sources[])
    if (Array.isArray(obj.sources)) {
      const idx = await ctx.indexes.add(target);
      const defs = idx.sources.filter((s) => !s.adult && (s.isDefault === true || s.default === true));
      let enabledCount = 0;
      for (const e of defs.length ? defs : idx.sources.filter((s) => !s.adult)) if (addIndexEntry(e)) enabledCount += 1;
      added.indexes = 1;
      if (enabledCount > 0) { ctx.events.clear(); ctx.catalog.clearDeeplinks(); }
      res.json({ ok: true, summary: `${idx.name}: ${enabledCount || idx.sources.length} sources added`, added });
      return;
    }

    fail(400, 'Unrecognized JSON format — expected a Stremio manifest, Easy Play bundle, or source index');
  }));

  r.post('/api/extract', wrap(async (req, res) => {
    const { pageUrl } = bodyObj<{ pageUrl?: string }>(req);
    if (!pageUrl || !/^https?:\/\//i.test(pageUrl)) fail(400, 'pageUrl required');
    res.json(await extractFromPage(pageUrl, {
      adblock: ctx.settings.get().adblock, dispatcher: ctx.dispatcher, log: ctx.log,
      blocked: (host) => ctx.blocklist.blocked(host)
    }));
  }));
  r.post('/api/extract/resolve', wrap(async (req, res) => {
    const { streamUrl } = bodyObj<{ streamUrl?: string }>(req);
    if (!streamUrl) fail(400, 'streamUrl required');
    const type = detectStreamType(streamUrl);
    if (type === 'hls') {
      try {
        const variants = parseHlsMaster((await fetchBuffer(streamUrl, { dispatcher: ctx.dispatcher })).body.toString('utf8'), streamUrl);
        if (variants.length) {
          res.json({
            type: 'hls',
            qualities: variants.sort((a, b) => b.bandwidth - a.bandwidth).map((v) => ({
              url: v.url, label: v.resolution ?? `${Math.round(v.bandwidth / 1000)} kbps`, bandwidth: v.bandwidth
            }))
          });
          return;
        }
      } catch (err) {
        ctx.log.debug({ err }, 'hls resolve failed, returning plain url');
      }
    }
    res.json({ type, qualities: [{ url: streamUrl, label: 'auto' }] });
  }));

  /* ---- source indexes ---- */

  r.get('/api/indexes', (_req, res) => res.json(ctx.indexes.list().map((i) => publicIndex(i))));
  r.post('/api/indexes', wrap(async (req, res) => {
    const body = bodyObj<{ url?: string; enableDefaults?: boolean }>(req);
    let added: SourceIndex;
    try { added = await ctx.indexes.add(String(body.url ?? '').trim()); } catch (err) { fail(400, (err as Error).message); }
    let enabledCount = 0;
    if (body.enableDefaults) {
      const defaults = added.sources.filter((s) => !s.adult && (s.isDefault === true || s.default === true));
      for (const entry of defaults.length ? defaults : added.sources.filter((s) => !s.adult)) {
        if (addIndexEntry(entry)) enabledCount += 1;
      }
      if (enabledCount > 0) {
        ctx.events.clear();
        ctx.catalog.clearDeeplinks();
        void ctx.catalog.ensureSitesMeta().catch(() => undefined);
        void ctx.events.refresh(true).catch(() => undefined);
      }
    }
    ctx.offerEvents?.();
    res.status(201).json({ ...publicIndex(added), ...(body.enableDefaults ? { enabledCount } : {}) });
  }));
  r.delete('/api/indexes/:id', (req, res) => res.status(ctx.indexes.remove(req.params.id) ? 204 : 404).end());
  r.post('/api/indexes/:id/refresh', wrap(async (req, res) => {
    ctx.catalog.clearFailedCache();
    ctx.catalog.clearMemo();
    const index = await ctx.indexes.refresh(req.params.id);
    if (!index) fail(404, 'index not found');
    ctx.offerEvents?.();
    res.json(publicIndex(index));
  }));
  const findIndexEntry = (req: Request) => {
    const index = ctx.indexes.list().find((i) => i.id === req.params.id);
    return index?.sources.find((s) => s.id === req.body?.sourceId) ?? fail(404, 'source not found in that index');
  };
  r.post('/api/indexes/:id/add', wrap((req, res) => {
    const entry = findIndexEntry(req);
    const added = addIndexEntry(entry);
    if (added) {
      if (entry.type === 'events') ctx.events.clear();
      if (entry.type === 'deeplinks') ctx.catalog.clearDeeplinks();
    }
    res.status(added ? 201 : 200).json({ added, sources: ctx.sources.get() });
  }));
  r.post('/api/indexes/:id/remove', wrap((req, res) => {
    const entry = findIndexEntry(req);
    ctx.sources.update((list) => { const at = list.findIndex((s) => s.url === entry.url); if (at >= 0) list.splice(at, 1); });
    syncPlaylistSource(entry, 'remove');
    if (entry.type === 'events') ctx.events.clear();
    if (entry.type === 'deeplinks') ctx.catalog.clearDeeplinks();
    res.json({ removed: true, sources: ctx.sources.get() });
  }));

  /* ---- library: My List, Continue Watching, Resume, Favorites, Intros ---- */

  r.get('/api/mylist', (_req, res) => res.json(ctx.library.listMyList()));
  r.post('/api/mylist', wrap((req, res) => {
    const b = bodyObj<{ id?: string; type?: 'movie' | 'series'; name?: string; poster?: string; year?: string }>(req);
    if (!b.id || !b.name) fail(400, 'id and name required');
    res.json(ctx.library.toggleMyList({
      key: b.id, id: b.id, type: b.type === 'series' ? 'series' : 'movie', name: b.name, poster: b.poster, year: b.year
    }));
  }));
  r.delete('/api/mylist/:key', (req, res) => res.status(ctx.library.removeMyList(req.params.key) ? 204 : 404).end());
  r.delete('/api/mylist', (_req, res) => { ctx.library.clearMyList(); res.status(204).end(); });

  r.get('/api/continue', (_req, res) => res.json(ctx.library.listContinue()));
  r.put('/api/continue/:key', wrap((req, res) => {
    const b = bodyObj<Partial<ContinueEntry>>(req);
    if (!b.id) fail(400, 'id required');
    let name = continueTitle(String(b.name ?? b.id), b.site);
    if (!name && !b.name) {
      const rawId = String(b.id).trim();
      if (rawId && !/^webpage not available$/i.test(rawId)) name = rawId;
    }
    const key = String(req.params.key);
    const entry = ctx.library.putContinue({
      key, id: String(b.id), type: b.type === 'series' ? 'series' : 'movie', name,
      poster: b.poster, season: b.season, episode: b.episode,
      position: Number(b.position) || 0, duration: Number(b.duration) || 0, live: Boolean(b.live),
      site: b.site ? String(b.site) : undefined, siteUrl: b.siteUrl ? String(b.siteUrl) : undefined,
      pageUrl: b.pageUrl ? String(b.pageUrl) : undefined, tmdb: b.tmdb ? String(b.tmdb) : undefined,
      anime: b.anime !== undefined ? Boolean(b.anime) : undefined, done: b.done !== undefined ? Boolean(b.done) : undefined
    });
    if (!entry) { res.status(204).end(); return; }
    if (!b.live && b.site && (b.pageUrl || b.siteUrl)) {
      const pref = { host: String(b.site), siteUrl: b.siteUrl ? String(b.siteUrl) : undefined, pageUrl: b.pageUrl ? String(b.pageUrl) : undefined };
      if (b.type === 'series' && b.season && b.episode) upsertTitleSource(`${key}:s${Number(b.season)}:e${Number(b.episode)}`, pref);
      upsertTitleSource(key, pref);
      if (b.tmdb && String(b.tmdb) !== key) upsertTitleSource(String(b.tmdb), pref);
    }
    ctx.broadcast('continue', entry);
    res.json(entry);
  }));
  r.delete('/api/continue/:key', (req, res) => res.status(ctx.library.removeContinue(req.params.key) ? 204 : 404).end());
  r.delete('/api/continue', (_req, res) => { ctx.library.clearContinue(); res.status(204).end(); });

  r.get('/api/resume', (_req, res) => res.json(ctx.resume.get()));
  r.get('/api/history', (_req, res) => res.json(readHistoryList()));
  r.put('/api/resume/:key', (req, res) => {
    const key = req.params.key;
    const e = req.body as ResumeEntry;
    ctx.resume.update((map) => {
      map[key] = { key, url: e.url, title: e.title ?? key, site: e.site, position: Number(e.position) || 0, duration: Number(e.duration) || 0, updatedAt: new Date().toISOString() };
    });
    ctx.broadcast('resume', ctx.resume.get()[key]);
    res.status(204).end();
  });
  r.delete('/api/resume/:key', (req, res) => { ctx.resume.update((map) => delete map[req.params.key]); res.status(204).end(); });

  r.get('/api/favorites', (_req, res) => res.json(ctx.favorites.get()));
  r.post('/api/favorites', wrap((req, res) => {
    const e = req.body as Partial<FavoriteEntry>;
    if (!e.url || !e.title) fail(400, 'url and title required');
    const key = e.key ?? streamKey(e.url, e.site);
    ctx.favorites.update((list) => {
      if (!list.some((f) => f.key === key)) {
        list.unshift({ key, url: e.url!, title: e.title!, kind: e.kind ?? 'stream', site: e.site, addedAt: new Date().toISOString() });
      }
    });
    res.status(201).json(ctx.favorites.get().find((f) => f.key === key));
  }));
  r.delete('/api/favorites/:key', (req, res) => {
    ctx.favorites.set(ctx.favorites.get().filter((f) => f.key !== req.params.key));
    res.status(204).end();
  });

  r.get('/api/intros', (_req, res) => res.json(ctx.intros.get()));
  r.post('/api/intros', wrap((req, res) => {
    const { key, start, end } = bodyObj<{ key?: string; start?: number; end?: number }>(req);
    if (!key || start === undefined || end === undefined) fail(400, 'key, start, end required');
    ctx.intros.update((map) => { map[key] = { start: Number(start), end: Number(end) }; });
    res.status(204).end();
  }));
  r.delete('/api/intros/:key', (req, res) => { ctx.intros.update((map) => delete map[req.params.key]); res.status(204).end(); });

  /* ---- IPTV ---- */

  r.get('/api/iptv/playlists', (_req, res) => res.json(ctx.playlists.get()));
  r.post('/api/iptv/playlists', wrap(async (req, res) => {
    const b = req.body as Partial<IptvPlaylist>;
    if (!b.name || !b.kind) fail(400, 'name and kind required');
    if (b.kind !== 'stalker' && !b.url) fail(400, 'url required');
    const id = `iptv-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    if (b.kind === 'stream') {
      const name = b.name || hostOf(String(b.url), 'stream');
      ctx.iptvState.update((state) => { state.channels[id] = [{ id: `${id}:stream`, playlistId: id, name, url: String(b.url), group: 'My streams' }]; });
      const single: IptvPlaylist = { id, name, kind: 'stream', url: b.url, enabled: true, channelCount: 1, updatedAt: new Date().toISOString() };
      ctx.playlists.update((list) => list.push(single));
      persistIptv(ctx);
      res.status(201).json(single);
      return;
    }
    const playlist: IptvPlaylist = {
      id, name: b.name, kind: b.kind, url: b.url, epgUrl: b.epgUrl,
      username: b.username, password: b.password, mac: b.mac, enabled: true, updatedAt: new Date().toISOString()
    };
    ctx.playlists.update((list) => list.push(playlist));
    try {
      const count = await refreshOnePlaylist(playlist);
      res.status(201).json({ ...playlist, channelCount: count });
    } catch (err) {
      res.status(201).json({ ...playlist, error: (err as Error).message });
    }
  }));
  r.post('/api/iptv/refresh-all', wrap(async (_req, res) => {
    const due = ctx.playlists.get().filter((p) => p.kind === 'm3u' && p.url);
    const results = await Promise.allSettled(due.map((pl) => refreshOnePlaylist(pl)));
    let refreshed = 0;
    let channels = 0;
    results.forEach((rItem, i) => {
      if (rItem.status === 'fulfilled') { refreshed += 1; channels += rItem.value; }
      else ctx.log.warn({ err: rItem.reason, playlist: due[i].id }, 'playlist refresh failed');
    });
    res.json({ refreshed, channels, playlists: ctx.playlists.get() });
  }));
  r.post('/api/iptv/playlists/:id/refresh', wrap(async (req, res) => {
    const playlist = ctx.playlists.get().find((p) => p.id === req.params.id) ?? fail(404, 'playlist not found');
    const channelCount = playlist.kind === 'stream' ? ctx.iptv.channelsFor(playlist.id).length : await refreshOnePlaylist(playlist);
    res.json({ ok: true, channelCount });
  }));
  r.delete('/api/iptv/playlists/:id', (req, res) => {
    ctx.playlists.set(ctx.playlists.get().filter((p) => p.id !== req.params.id));
    ctx.iptvState.update((state) => { delete state.channels[req.params.id]; delete state.epg[req.params.id]; });
    res.status(204).end();
  });

  r.get('/api/iptv/channels', (req, res) => {
    const playlistId = String(req.query.playlistId ?? '');
    const q = String(req.query.q ?? '').toLowerCase();
    const group = String(req.query.group ?? '');
    const language = String(req.query.language ?? '');
    const show = String(req.query.show ?? '');
    const limit = Math.min(Number(req.query.limit ?? 500), 2000);
    let channels = (playlistId ? ctx.iptv.channelsFor(playlistId) : ctx.iptv.allChannels()).map((c) => ({
      ...c, group: mergeIptvCategories(c.group || 'Other')
    }));
    const rawGroups = new Set<string>();
    for (const c of channels) for (const part of c.group.split(';')) { const g = part.trim(); if (g) rawGroups.add(g); }
    const groups = sortIptvCategories([...rawGroups]);
    const languages = [...new Set(channels.map((c) => c.language).filter(Boolean))].sort() as string[];
    if (q) channels = channels.filter((c) => c.name.toLowerCase().includes(q));
    if (group) channels = channels.filter((c) => c.group.split(';').some((p) => p.trim() === group));
    if (language) channels = channels.filter((c) => c.language === language);

    const hideOffline = ctx.settings.get().hideOffline !== false;
    const visible: typeof channels = [];
    let hidden = 0;
    let workingCount = 0;
    for (const ch of channels) {
      const off = ctx.health.offline(ch.id);
      const ok = ctx.health.working(ch.id);
      if (off) hidden += 1;
      if (ok) workingCount += 1;
      if (show === 'offline' ? off : show === 'working' ? ok : !(off && hideOffline && show !== 'all')) visible.push(ch);
    }
    res.json({ groups, languages, channels: visible.slice(0, limit), total: visible.length, hidden, workingCount, check: ctx.health.progress() });
  });
  r.post('/api/iptv/working', wrap((req, res) => {
    const id = String(bodyObj<{ id?: string }>(req).id ?? '').trim();
    if (!id) fail(400, 'id required');
    ctx.health.markWorking(id);
    res.json({ ok: true });
  }));
  r.get('/api/iptv/check', (_req, res) => res.json(ctx.health.progress()));
  r.post('/api/iptv/check', (req, res) => {
    if (ctx.health.progress().running) { res.json({ started: false, ...ctx.health.progress() }); return; }
    const playlistId = String(bodyObj<{ playlistId?: string }>(req).playlistId ?? '');
    const channels = playlistId ? ctx.iptv.channelsFor(playlistId) : ctx.iptv.allChannels();
    const kinds = Object.fromEntries(ctx.playlists.get().map((p) => [p.id, p.kind]));
    void ctx.health.check(channels, kinds).catch(() => undefined);
    res.json({ started: true, ...ctx.health.progress() });
  });
  r.get('/api/iptv/offline', (_req, res) => {
    const names = Object.fromEntries(ctx.playlists.get().map((p) => [p.id, p.name]));
    const hidden = ctx.iptv.allChannels().filter((c) => ctx.health.offline(c.id));
    res.json({ total: hidden.length, channels: hidden.slice(0, 500).map((c) => ({ ...c, playlistName: names[c.playlistId] ?? '' })) });
  });
  r.post('/api/iptv/restore', wrap((req, res) => {
    const b = bodyObj<{ id?: string; all?: boolean }>(req);
    if (b.all) {
      const ids = ctx.iptv.allChannels().filter((c) => ctx.health.offline(c.id)).map((c) => c.id);
      res.json({ restored: ctx.health.restoreAll(ids) });
      return;
    }
    if (!b.id) fail(400, 'id or all required');
    ctx.health.restore(String(b.id));
    res.json({ restored: 1 });
  }));

  r.get('/api/iptv/pins', (_req, res) => res.json(ctx.pins.get()));
  r.post('/api/iptv/pins', wrap((req, res) => {
    const b = bodyObj<{ name?: string; playlistId?: string; group?: string; language?: string }>(req);
    if (!b.name) fail(400, 'name required');
    const pin: IptvPin = {
      id: `pin-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      name: b.name, playlistId: b.playlistId || undefined, group: b.group || undefined,
      language: b.language || undefined, createdAt: new Date().toISOString()
    };
    ctx.pins.update((list) => list.push(pin));
    res.status(201).json({ pin, pins: ctx.pins.get() });
  }));
  r.delete('/api/iptv/pins/:id', (req, res) => {
    ctx.pins.update((list) => { const at = list.findIndex((p) => p.id === req.params.id); if (at >= 0) list.splice(at, 1); });
    res.status(204).end();
  });

  r.get('/api/iptv/history', (_req, res) =>
    res.json(ctx.iptvHistory.get().slice(0, 24).map((h) => ({ ...h, group: h.group ? mergeIptvCategories(h.group) : h.group })))
  );
  r.post('/api/iptv/history', wrap((req, res) => {
    const b = bodyObj<Partial<IptvHistoryEntry>>(req);
    if (!b.channelId) fail(400, 'channelId required');
    const entry: IptvHistoryEntry = {
      channelId: String(b.channelId), playlistId: String(b.playlistId ?? ''), name: String(b.name ?? 'Channel'),
      logo: b.logo, group: b.group ? mergeIptvCategories(b.group) : b.group, at: new Date().toISOString()
    };
    ctx.iptvHistory.update((list) => {
      const at = list.findIndex((h) => h.channelId === entry.channelId);
      if (at >= 0) list.splice(at, 1);
      list.unshift(entry);
      if (list.length > 40) list.length = 40;
    });
    res.status(201).json(entry);
  }));

  r.delete('/api/data/:what', wrap(async (req, res) => {
    const what = String(req.params.what);
    const cleared: string[] = [];
    const actions: Array<[string, () => void]> = [
      ['favorites', () => ctx.favorites.set([])],
      ['history', () => ctx.resume.set({})],
      ['continue', () => ctx.library.clearContinue()],
      ['mylist', () => { ctx.library.clearMyList(); calendarCache = null; }],
      ['watched', () => { ctx.watched?.clear(); calendarCache = null; }],
      ['iptv-history', () => ctx.iptvHistory.set([])],
      ['intros', () => ctx.intros.set({})]
    ];
    for (const [name, fn] of actions) if (what === 'all' || what === name) { fn(); cleared.push(name); }
    if (what === 'web') { await ctx.site.clearWebsiteData(); cleared.push('web'); }
    if (!cleared.length) fail(400, 'what must be all, favorites, history, continue, mylist, iptv-history, intros or web');
    res.json({ cleared });
  }));

  r.get('/api/iptv/epg', (req, res) => {
    const playlistId = String(req.query.playlistId ?? '');
    const channel = ctx.iptv.channelsFor(playlistId).find((c) => c.id === String(req.query.channelId ?? ''));
    res.json(channel ? ctx.iptv.nowNext(playlistId, channel) : {});
  });
  r.get('/api/iptv/stalker-link', wrap(async (req, res) => {
    const playlistId = String(req.query.playlistId ?? '');
    const playlist = ctx.playlists.get().find((p) => p.id === playlistId);
    const channel = ctx.iptv.channelsFor(playlistId).find((c) => c.id === req.query.channelId);
    if (!playlist || playlist.kind !== 'stalker' || !channel) fail(404, 'stalker playlist/channel not found');
    res.json({ url: await ctx.iptv.stalkerLink(playlist, channel.url) });
  }));
  const findXtream = (id: string) => {
    const pl = ctx.playlists.get().find((p) => p.id === id);
    return pl && pl.kind === 'xtream' ? pl : fail(404, 'xtream playlist not found');
  };
  r.get('/api/iptv/xtream/:playlistId/series', wrap(async (req, res) => {
    res.json(await ctx.iptv.xtreamSeries(findXtream(req.params.playlistId)));
  }));
  r.get('/api/iptv/xtream/:playlistId/series/:seriesId', wrap(async (req, res) => {
    const playlist = findXtream(req.params.playlistId);
    const info = (await ctx.iptv.xtreamSeriesInfo(playlist, req.params.seriesId)) as unknown as {
      episodes?: Record<string, Array<Record<string, unknown>>>;
    };
    const base = playlist.url!.replace(/\/+$/, '');
    const seasons: Record<string, Array<{ id: string; title: string; num: number; url: string }>> = {};
    for (const [season, eps] of Object.entries(info.episodes ?? {})) {
      seasons[season] = eps.map((e) => ({
        id: String(e.id),
        title: String(e.title ?? `Episode ${e.episode_num}`),
        num: Number(e.episode_num ?? 0),
        url: `${base}/series/${playlist.username}/${playlist.password}/${e.id}.${e.container_extension ?? 'mp4'}`
      }));
    }
    res.json({ seasons });
  }));

  /* ---- downloads ---- */

  r.get('/api/downloads', (_req, res) => res.json(ctx.downloads.list()));
  r.post('/api/downloads', wrap((req, res) => {
    const { url, title, type, year, quality } = bodyObj<{ url?: string; title?: string; type?: 'hls' | 'dash' | 'file'; year?: string; quality?: string }>(req);
    if (!url || !/^https?:\/\//i.test(url)) fail(400, 'url required');
    const detected = detectStreamType(url);
    const t = type ?? (detected === 'hls' ? 'hls' : detected === 'dash' ? 'dash' : 'file');
    res.status(201).json(ctx.downloads.start(url, title ?? 'Easy Play download', t, { year, quality }));
  }));
  r.post('/api/downloads/:id/pause', (req, res) => res.status(ctx.downloads.pause(req.params.id) ? 204 : 404).end());
  r.post('/api/downloads/:id/resume', (req, res) => res.status(ctx.downloads.resume(req.params.id) ? 204 : 404).end());
  r.post('/api/downloads/:id/convert', wrap(async (req, res) => {
    const out = await ctx.downloads.convert(req.params.id);
    if (!out.ok) fail(400, out.error ?? 'convert failed');
    res.json({ ok: true, filePath: out.filePath, jobs: ctx.downloads.list() });
  }));
  r.get('/api/downloads/:id/file', wrap((req, res) => {
    const file = ctx.downloads.fileOf(req.params.id);
    if (!file) fail(404, 'file not found');
    res.sendFile(file);
  }));
  r.delete('/api/downloads/:id', (req, res) => {
    res.status(ctx.downloads.remove(req.params.id, String(req.query.file ?? '') !== 'keep') ? 204 : 404).end();
  });

  /* ---- subtitles & subsync ---- */

  r.get('/api/subtitles/search', wrap(async (req, res) => {
    const s = ctx.settings.get();
    const imdb = req.query.imdb ? String(req.query.imdb) : undefined;
    if (!s.opensubtitlesKey && !s.subdlKey && !s.subsourceKey && !s.subtitleAddon && !imdb) {
      fail(400, 'Open a title with an IMDb id, or add an OpenSubtitles / SubDL / Subsource key or subtitle addon in Settings → Player');
    }
    const opts = {
      query: req.query.query ? String(req.query.query) : undefined,
      imdbId: imdb,
      season: req.query.season ? Number(req.query.season) : undefined,
      episode: req.query.episode ? Number(req.query.episode) : undefined,
      languages: req.query.languages ? String(req.query.languages) : s.preferredLanguage
    };
    const [osDirect, tsdbResults, subdlResults, subsourceResults, addonResults] = await Promise.all([
      s.opensubtitlesKey ? searchSubtitles(s.opensubtitlesKey, opts).catch(() => []) : Promise.resolve([]),
      imdb ? searchTheSubtitleDb(opts).catch(() => []) : Promise.resolve([]),
      s.subdlKey ? searchSubdl(s.subdlKey, opts).catch(() => []) : Promise.resolve([]),
      s.subsourceKey ? searchSubsource(s.subsourceKey, opts).catch(() => []) : Promise.resolve([]),
      s.subtitleAddon
        ? searchAddon(s.subtitleAddon, { imdb, type: req.query.season ? 'series' : 'movie', season: opts.season, episode: opts.episode }).catch(() => [])
        : Promise.resolve([])
    ]);
    const osResults = osDirect.length > 0 || !imdb ? osDirect : await searchOpenSubtitlesAddon(opts).catch(() => []);
    res.json(mixSubtitleResults(addonResults, [osResults, tsdbResults, subdlResults, subsourceResults]).slice(0, 80));
  }));
  r.get('/api/subtitles/proxy', wrap(async (req, res) => {
    const target = String(req.query.url ?? '').trim();
    if (!/^https?:\/\//i.test(target)) fail(400, 'valid http(s) url required');
    let host = '';
    try { host = new URL(target).hostname; } catch { fail(400, 'bad url'); }
    const headers: Record<string, string> = {};
    if (req.query.ref) headers.referer = String(req.query.ref);
    if (req.query.ua) headers['user-agent'] = String(req.query.ua);
    sendVtt(res, await downloadRemoteSubtitleVtt(target, headers, ctx.dispatcherFor(host)));
  }));
  r.get('/api/subtitles/:fileId', wrap(async (req, res) => {
    const id = req.params.fileId;
    const s = ctx.settings.get();
    if (id.startsWith('sa:')) return sendVtt(res, await downloadAddonVtt(id));
    if (id.startsWith('sd:')) {
      if (!s.subdlKey) fail(400, 'SubDL API key not configured');
      return sendVtt(res, await downloadSubdlVtt(s.subdlKey, Buffer.from(id.slice(3), 'base64url').toString('utf8')));
    }
    if (id.startsWith('ts:')) {
      return sendVtt(res, await downloadRemoteSubtitleVtt(Buffer.from(id.slice(3), 'base64url').toString('utf8')));
    }
    if (id.startsWith('ss:')) {
      if (!s.subsourceKey) fail(400, 'Subsource API key not configured');
      return sendVtt(res, await downloadSubsourceVtt(s.subsourceKey, id.slice(3)));
    }
    if (!s.opensubtitlesKey) fail(400, 'OpenSubtitles API key not configured');
    sendVtt(res, await downloadSubtitleVtt(s.opensubtitlesKey, id));
  }));

  r.post('/api/subsync', wrap(async (req, res) => {
    const b = bodyObj<{ url?: string; headers?: Record<string, string>; cues?: Array<{ start: number; end: number }>; seconds?: number }>(req);
    if (!b.url || !/^https?:\/\//i.test(b.url)) fail(400, 'url required');
    const cues = (b.cues ?? []).filter((c) => Number.isFinite(c.start) && Number.isFinite(c.end));
    if (!cues.length) fail(400, 'cues required');
    try {
      const audio = await fetchAudioHead({ url: b.url, headers: b.headers, dispatcher: ctx.dispatcher, seconds: b.seconds ?? 180 });
      const result = estimateOffset(await decodeToPcm(audio), cues);
      if (result.score <= 0) { res.status(422).json({ error: "Can't hear this video's sound to sync it", ...result }); return; }
      res.json(result);
    } catch (err) {
      fail(422, (err as Error).message);
    }
  }));

  /* ---- clients & casting ---- */

  r.get('/api/clients', (_req, res) => res.json(ctx.clients.list()));
  r.post('/api/cast-to', wrap((req, res) => {
    const b = bodyObj<{ targetId?: string; from?: { id?: string; name?: string }; stream?: { url?: string; title?: string; type?: string; headers?: Record<string, string>; site?: string } }>(req);
    const targetId = String(b.targetId ?? '');
    if (!targetId || !b.stream?.url) fail(400, 'targetId and stream.url required');
    const ok = ctx.clients.offer(
      targetId,
      { id: String(b.from?.id ?? ''), name: String(b.from?.name ?? 'another screen') },
      { url: String(b.stream.url), title: String(b.stream.title ?? 'Easy Play'), type: b.stream.type, headers: b.stream.headers, site: b.stream.site }
    );
    res.status(ok ? 202 : 404).json({ ok, target: ctx.clients.nameOf(targetId) });
  }));
  r.get('/api/cast/devices', wrap(async (_req, res) => res.json(await discoverCastDevices())));
  r.post('/api/cast', wrap(async (req, res) => {
    const { device, url, title, type } = bodyObj<{ device?: CastDevice; url?: string; title?: string; type?: StreamType }>(req);
    if (!device || !url) fail(400, 'device and url required');
    res.json(await castToDevice(device, url, title ?? 'Easy Play', type ?? 'unknown', ctx.log));
  }));

  /* ---- tracker OAuth landing pages ---- */

  r.get('/auth/anilist', (_req, res) => {
    res.type('html').send(`<!doctype html><html><head><meta charset="utf-8"><title>Easy Play · AniList</title>
<style>body{font-family:system-ui;background:#0f0f14;color:#ececf1;display:flex;align-items:center;justify-content:center;height:100vh;margin:0}
.card{max-width:520px;padding:32px;border-radius:16px;background:#1a1a24;text-align:center}h1{font-size:1.3rem;margin:0 0 10px}p{color:#9a9aa5}</style></head>
<body><div class="card"><h1 id="t">Connecting to AniList…</h1><p id="m">One moment.</p></div>
<script>(async()=>{const t=document.getElementById('t'),m=document.getElementById('m'),token=new URLSearchParams(location.hash.replace(/^#/,'')).get('access_token');
if(!token){t.textContent='No token came back';m.textContent='AniList may have refused the connection. Close this tab and try again.';return}
try{const r=await fetch('/api/tracking/anilist/token',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({token})});if(!r.ok)throw new Error('HTTP '+r.status);t.textContent='AniList connected';m.textContent='You can close this tab — anime episodes now update your AniList progress.';history.replaceState(null,'','/auth/anilist')}
catch(e){t.textContent='Could not save the token';m.textContent=String(e&&e.message?e.message:e)}})()</script></body></html>`);
  });
  const malRedirect = (req: Request) => `${req.protocol}://${req.get('host') ?? `localhost:${ctx.settings.get().port}`}/auth/mal/callback`;
  r.get('/auth/mal', (req, res) => {
    const clientId = String(ctx.settings.get().malClientId ?? '').trim();
    const redirectUri = malRedirect(req);
    if (!clientId) {
      res.status(400).send(trackerPage('MyAnimeList needs an app', `Register one at myanimelist.net/apiconfig, paste its client id in Settings → Tracking, and add ${redirectUri} as its redirect URI.`));
      return;
    }
    res.redirect(ctx.tracking.malAuthUrl(clientId, redirectUri));
  });
  r.get('/auth/mal/callback', wrap(async (req, res) => {
    const code = String(req.query.code ?? '');
    if (!code) { res.status(400).send(trackerPage('MyAnimeList did not send a code', 'Close this tab and press Connect again.')); return; }
    try {
      await ctx.tracking.malExchange(code, malRedirect(req), req.query.state ? String(req.query.state) : undefined);
      res.send(trackerPage('MyAnimeList connected', 'You can close this tab — anime episodes now update your MAL progress.'));
    } catch (err) {
      res.status(400).send(trackerPage('Could not connect MyAnimeList', (err as Error).message));
    }
  }));

  /* ---- stream proxy & Stremio addons ---- */

  const proxy = proxyHandler(ctx.log, (host) => ctx.dispatcherFor(host));
  r.get('/api/proxy', proxy);
  ctx.racer?.setPrewarm((url, headers) => proxy.prewarm(url, headers, getAccessPin(ctx.settings)));
  ctx.racer?.setSeedManifest((url, rawText, headers) => proxy.seedManifest(url, rawText, headers, getAccessPin(ctx.settings)));
  ctx.site.setOnManifest((url, rawText, headers) => proxy.seedManifest(url, rawText, headers, getAccessPin(ctx.settings)));
  r.use(stremioRoutes(ctx));
  r.post('/api/stream-addons/probe', wrap(async (req, res) => {
    res.json(await probeStreamAddonManifest(String(bodyObj<{ url?: string }>(req).url ?? ''), ctx.dispatcher));
  }));

  /* ---- catalog, deeplinks, adblock ---- */

  r.get('/api/catalog/aio/rows', catalogCache, wrap(async (_req, res) => res.json(await ctx.catalog.aio.homeRows())));
  r.post('/api/catalog/aio/validate', wrap(async (req, res) => res.json(await ctx.catalog.aio.validate(String(bodyObj<{ url?: string }>(req).url ?? '')))));
  r.get('/api/catalog/:type/rows', catalogCache, wrap((req, res) => {
    const type = asType(req.params.type === 'anime' ? 'series' : req.params.type);
    if (!type) fail(400, 'type must be movie, series or anime');
    res.json(ctx.catalog.rows(req.params.type === 'anime' ? 'anime' : type, String(req.query.country ?? '')));
  }));
  r.get('/api/catalog/:type/list', catalogCache, wrap(async (req, res) => {
    const extra = String(req.query.extra ?? '');
    const country = String(req.query.country ?? '');
    const compact = req.query.compact === '1' || req.query.compact === 'true';
    const rawSkip = Math.max(0, Math.min(10000, Number(req.query.skip ?? 0) || 0));
    if (req.params.type === 'anime') {
      const key = extra === 'new' ? 'animeNew' : extra === 'popular' ? 'animePopular' : 'animeTrending';
      const rows = await ctx.catalog[key](rawSkip ? `skip=${rawSkip}` : '');
      res.json(compact ? rows.map(compactCard) : rows);
      return;
    }
    const type = asType(req.params.type) ?? fail(400, 'bad type');
    const withSkip = rawSkip > 0 && !extra.startsWith('search=') ? (extra ? `${extra}&skip=${rawSkip}` : `skip=${rawSkip}`) : extra;
    const rows = (await ctx.catalog.list(type, withSkip, country)) ?? [];
    res.json(compact ? rows.map(compactCard) : rows);
  }));
  r.get('/api/catalog/:type/meta/:id', catalogCache, wrap(async (req, res) => {
    const type = asType(req.params.type) ?? fail(400, 'bad type');
    const meta = await ctx.catalog.meta(type, req.params.id, String(req.query.country ?? ''));
    if (!meta) fail(404, 'title not found');
    res.json(meta);
  }));
  r.get('/api/catalog/:type/similar/:id', catalogCache, wrap(async (req, res) => {
    const type = asType(req.params.type) ?? fail(400, 'bad type');
    res.json(await ctx.recs.like(type, req.params.id, String(req.query.country ?? '')));
  }));
  r.get('/api/catalog/:type/recs/:id', catalogCache, wrap(async (req, res) => {
    const type = asType(req.params.type) ?? fail(400, 'bad type');
    const country = String(req.query.country ?? '');
    const meta = await ctx.catalog.meta(type, req.params.id, country);
    res.json(meta ? await ctx.recs.rows(meta, country) : []);
  }));
  r.get('/api/catalog/search', catalogCache, wrap(async (req, res) => {
    const q = String(req.query.q ?? '').trim();
    if (!q) { res.json([]); return; }
    const country = String(req.query.country ?? '');
    const enc = encodeURIComponent(q);
    const [movies, series, animeIds] = await Promise.all([
      ctx.catalog.list('movie', `search=${enc}`, country),
      ctx.catalog.list('series', `search=${enc}`, country),
      ctx.catalog.animeTrending().catch(() => [] as never[])
    ]);
    const qLower = q.toLowerCase();
    const animeHits = animeIds.filter((t) => t.name.toLowerCase().includes(qLower)).map((t) => ({ ...t, anime: true }));
    res.json([...(movies ?? []), ...(series ?? []), ...animeHits].slice(0, 40));
  }));
  r.get('/api/catalog/platforms', catalogCache, (req, res) => res.json(platformsForCountry(String(req.query.country ?? ''))));
  r.get('/api/catalog/platform/:id/list', catalogCache, wrap(async (req, res) => {
    const type = asType(String(req.query.type ?? 'movie')) ?? 'movie';
    const skip = Math.max(0, Math.min(1000, Number(req.query.skip ?? 0) || 0));
    res.json(await ctx.catalog.platformList(type, req.params.id, skip, String(req.query.genre ?? ''), String(req.query.country ?? '')));
  }));
  r.get('/api/catalog/brands/:platform', catalogCache, wrap(async (req, res) => res.json(await ctx.catalog.brands(req.params.platform))));

  r.get('/api/skip-times', wrap(async (req, res) => {
    res.json(await ctx.catalog.skipTimes({
      tmdb: req.query.tmdb ? String(req.query.tmdb) : undefined,
      imdb: req.query.imdb ? String(req.query.imdb) : undefined,
      season: req.query.season ? Number(req.query.season) : undefined,
      episode: req.query.episode ? Number(req.query.episode) : undefined,
      anime: req.query.anime === '1' || req.query.anime === 'true'
    }));
  }));
  r.get('/api/deeplinks', catalogCache, wrap(async (req, res) => {
    const type = asType(String(req.query.type ?? 'movie')) ?? 'movie';
    const anime = req.query.anime === '1' || req.query.anime === 'true';
    const sites = await ctx.catalog.resolveDeeplinks(String(req.query.tmdb ?? ''), type, Number(req.query.season ?? 1), Number(req.query.episode ?? 1), anime);
    const s = ctx.settings.get();
    const favs = ctx.favorites.get().filter((f) => f.kind === 'site' || f.kind === 'source').map((f) => f.url);
    res.json(rankDeeplinks(sites, s.siteRules ?? {}, { sitePlays: s.sitePlays, siteOrder: s.siteOrder?.[anime ? 'anime' : type], favorites: favs }));
  }));
  r.get('/api/deeplinks/hosts', catalogCache, wrap(async (_req, res) => res.json(await ctx.catalog.deeplinkHosts())));

  r.get('/api/adblock/status', (_req, res) => res.json({ domains: ctx.blocklist.size() }));
  r.post('/api/adblock/refresh', wrap(async (_req, res) => res.json({ ok: await ctx.blocklist.refresh(), domains: ctx.blocklist.size() })));

  /* ---- tracking (Trakt / AniList / MAL / PunchPlay / Simkl) ---- */

  r.get('/api/tracking/status', (_req, res) => res.json(trackingSummary()));
  r.post('/api/tracking/simkl/key', (req, res) => { ctx.simkl.setClientId(String(bodyObj<{ clientId?: string }>(req).clientId ?? '')); res.json(ctx.simkl.status()); });
  r.post('/api/tracking/simkl/start', wrap(async (_req, res) => {
    try { res.json(await ctx.simkl.newCode()); } catch (err) { fail(400, (err as Error).message); }
  }));
  r.get('/api/tracking/simkl/poll', wrap(async (_req, res) => res.json({ result: await ctx.simkl.poll() })));
  r.post('/api/tracking/simkl/disconnect', (_req, res) => { ctx.simkl.signOut(); res.json(ctx.simkl.status()); });

  r.post('/api/tracking/punchplay/start', wrap(async (_req, res) => res.json(await ctx.punchplay.newCode())));
  r.get('/api/tracking/punchplay/poll', wrap(async (_req, res) => res.json({ result: await ctx.punchplay.poll() })));
  r.post('/api/tracking/punchplay/scrobble', (req, res) => {
    const b = bodyObj<{ action?: 'start' | 'pause' | 'stop'; imdb?: string; title?: string; type?: 'movie' | 'series'; season?: number; episode?: number; position?: number; duration?: number; session?: string }>(req);
    res.status(204).end();
    if (b.action && b.imdb && b.session) {
      const ep = b.type === 'series' && b.season && b.episode ? [b.season, b.episode] : null;
      ctx.punchplay.scrobble(b.action, b.imdb, b.title ?? '', ep, Number(b.position ?? 0), Number(b.duration ?? 0), b.session);
    }
  });

  r.post('/api/tracking/trakt/start', wrap(async (req, res) => {
    const { clientId, clientSecret } = bodyObj<{ clientId?: string; clientSecret?: string }>(req);
    if (!clientId) fail(400, 'clientId required (create a free app at trakt.tv/oauth/applications)');
    res.json(await ctx.tracking.traktStartPairing(clientId, clientSecret ?? ''));
  }));
  r.get('/api/tracking/trakt/poll', wrap(async (_req, res) => res.json({ result: await ctx.tracking.traktPoll() })));
  r.post('/api/tracking/anilist/token', (req, res) => {
    ctx.settings.update((s) => { s.aniListToken = bodyObj<{ token?: string }>(req).token || undefined; });
    res.status(204).end();
  });
  r.post('/api/tracking/mal/token', (req, res) => {
    const { token, refreshToken } = bodyObj<{ token?: string; refreshToken?: string }>(req);
    ctx.settings.update((s) => {
      s.malToken = token || undefined;
      s.malRefresh = refreshToken || undefined;
      s.malUntil = token ? Date.now() + 2_678_400_000 : undefined;
    });
    res.status(204).end();
  });

  const disconnectors: Record<string, () => void> = {
    trakt: () => ctx.settings.update((s) => { s.traktToken = undefined; s.traktRefresh = undefined; s.traktUntil = undefined; }),
    anilist: () => ctx.settings.update((s) => { s.aniListToken = undefined; }),
    mal: () => ctx.settings.update((s) => { s.malToken = undefined; s.malRefresh = undefined; s.malUntil = undefined; }),
    punchplay: () => ctx.punchplay.signOut()
  };
  for (const [svc, fn] of Object.entries(disconnectors)) {
    r.post(`/api/tracking/${svc}/disconnect`, (_req, res) => { fn(); res.json(trackingSummary()); });
  }

  r.post('/api/tracking/mark', (req, res) => {
    const b = bodyObj<{ imdb?: string; type?: 'movie' | 'series'; season?: number; episode?: number; anime?: boolean; progress?: number; title?: string }>(req);
    res.status(204).end();
    void (async () => {
      const imdb = b.imdb ?? '';
      const progress = b.progress ?? 100;
      const ep = b.type === 'series' && b.season && b.episode ? [b.season, b.episode] : null;
      if (progress >= 80 && imdb.startsWith('tt')) {
        ctx.watched?.mark({ imdb, type: b.type === 'series' ? 'series' : 'movie', season: b.season, episode: b.episode, title: b.title, source: 'local' });
        ctx.broadcast?.('watched', ctx.watched?.list() ?? []);
      }
      if (ctx.tracking.signedInTrakt()) await ctx.tracking.traktScrobble('stop', imdb, ep, progress);
      if (progress >= 80) {
        void ctx.simkl.markWatched({ imdb, type: b.type === 'series' ? 'series' : 'movie', season: b.season, episode: b.episode }).catch(() => undefined);
      }
      if (b.anime && b.imdb) {
        const meta = await ctx.catalog.meta('series', b.imdb).catch(() => null);
        let episodesBefore = 0;
        const sNum = b.season ?? 1;
        const eNum = b.episode ?? 1;
        if (meta) {
          for (const e of meta.episodes) if (e.season < sNum || (e.season === sNum && e.number <= eNum)) episodesBefore++;
        }
        const ids = await ctx.catalog.animeIds(b.imdb, sNum, eNum, episodesBefore);
        if (ids.anilist !== undefined) await ctx.tracking.aniListWatched(Number(ids.anilist), ids.episode);
        if (ids.mal !== undefined) await ctx.tracking.malWatched(Number(ids.mal), ids.episode);
      }
    })().catch((err) => ctx.log.warn({ err }, 'tracking mark failed'));
  });

  /* ---- bidirectional Trakt/Simkl sync, Watched state, MDBList, Profiles, Calendar & Stremio Catalog Addons ---- */

  r.post('/api/tracking/sync', wrap(async (_req, res) => {
    const providers: string[] = [];
    let importedWatched = 0;
    let importedWatchlist = 0;
    const errors: string[] = [];
    const mergeItems = (w: WatchedEntry[], wl: MyListItem[]) => {
      if (ctx.watched) importedWatched += ctx.watched.merge(w);
      for (const item of wl) {
        if (!ctx.library.hasMyList(item.key)) {
          ctx.library.toggleMyList({ key: item.key, id: item.id, type: item.type, name: item.name, poster: item.poster, year: item.year });
          importedWatchlist += 1;
        }
      }
    };
    if (ctx.tracking.signedInTrakt()) {
      const tr = await ctx.tracking.traktPullSync();
      if (tr.ok) { providers.push('Trakt'); mergeItems(tr.watched, tr.watchlist); }
      else if (tr.error) errors.push(`Trakt: ${tr.error}`);
    }
    if (ctx.simkl.status().connected) {
      const sk = await ctx.simkl.pullSync();
      if (sk.ok) { providers.push('Simkl'); mergeItems(sk.watched, sk.watchlist); }
      else if (sk.error) errors.push(`Simkl: ${sk.error}`);
    }
    if (importedWatched > 0) ctx.broadcast?.('watched', ctx.watched?.list() ?? []);
    if (importedWatchlist > 0) ctx.broadcast?.('mylist', ctx.library.listMyList());
    res.json({ ok: providers.length > 0 || errors.length === 0, providers, importedWatched, importedWatchlist, errors });
  }));

  r.get('/api/watched', (_req, res) => res.json(ctx.watched?.list() ?? []));
  r.post('/api/watched/toggle', wrap(async (req, res) => {
    const b = bodyObj<{ imdb?: string; type?: 'movie' | 'series'; season?: number; episode?: number; title?: string; watched?: boolean }>(req);
    const imdb = String(b.imdb ?? '').trim();
    if (!imdb) fail(400, 'imdb required');
    const type: 'movie' | 'series' = b.type === 'series' ? 'series' : 'movie';
    const result = ctx.watched?.toggle({ imdb, type, season: b.season, episode: b.episode, title: b.title, watched: b.watched, source: 'local' }) ?? { watched: false };
    calendarCache = null;
    ctx.broadcast?.('watched', ctx.watched?.list() ?? []);
    if (imdb.startsWith('tt') && (type === 'movie' || (b.season !== undefined && b.episode !== undefined))) {
      if (ctx.tracking.signedInTrakt()) void ctx.tracking.traktMarkWatched(imdb, type, b.season, b.episode, result.watched).catch(() => undefined);
      if (ctx.simkl.status().connected) {
        if (result.watched) void ctx.simkl.markWatched({ imdb, type, title: b.title, season: b.season, episode: b.episode }).catch(() => undefined);
        else void ctx.simkl.removeWatched({ imdb, type, season: b.season, episode: b.episode }).catch(() => undefined);
      }
    }
    res.json({ ...result, list: ctx.watched?.list() ?? [] });
  }));
  r.post('/api/watched/batch', wrap(async (req, res) => {
    const b = bodyObj<{
      imdb?: string;
      season?: number;
      title?: string;
      episodes?: Array<number | { season?: number; episode: number; title?: string }>;
      watched?: boolean;
    }>(req);
    const imdb = String(b.imdb ?? '').trim();
    if (!imdb || !Array.isArray(b.episodes) || !b.episodes.length) fail(400, 'imdb and episodes required');
    const watched = b.watched !== false;
    const defSeason = typeof b.season === 'number' && Number.isFinite(b.season) ? b.season : NaN;
    const defTitle = b.title ? String(b.title) : undefined;
    const cleanEps = b.episodes
      .slice(0, 500)
      .map((e) => {
        if (typeof e === 'number') return { season: defSeason, episode: e, title: defTitle };
        return {
          season: Number(e?.season ?? defSeason),
          episode: Number(e?.episode),
          title: e?.title ? String(e.title) : defTitle
        };
      })
      .filter((e) => Number.isFinite(e.season) && e.season >= 0 && Number.isFinite(e.episode) && e.episode >= 1);
    const changed = ctx.watched?.setBatch(imdb, 'series', cleanEps, watched) ?? 0;
    calendarCache = null;
    ctx.broadcast?.('watched', ctx.watched?.list() ?? []);
    if (imdb.startsWith('tt') && Number.isFinite(defSeason)) {
      if (ctx.tracking.signedInTrakt()) void ctx.tracking.traktMarkWatched(imdb, 'series', defSeason, undefined, watched).catch(() => undefined);
      if (ctx.simkl.status().connected) {
        if (watched) void ctx.simkl.markWatched({ imdb, type: 'series', season: defSeason }).catch(() => undefined);
        else void ctx.simkl.removeWatched({ imdb, type: 'series', season: defSeason }).catch(() => undefined);
      }
    }
    res.json({ ok: true, count: cleanEps.length, changed, watched, list: ctx.watched?.list() ?? [] });
  }));

  r.get('/api/mdblist/status', (_req, res) => res.json(ctx.mdblist?.status() ?? { configured: false }));
  r.get('/api/mdblist/ratings/:type/:id', catalogCache, wrap(async (req, res) => {
    const type = asType(req.params.type) ?? 'movie';
    const id = req.params.id;
    const tmdb = req.query.tmdb ? String(req.query.tmdb) : undefined;
    const data = await ctx.mdblist?.ratings(id, type, tmdb);
    res.json(data ?? null);
  }));
  r.get('/api/mdblist/lists', wrap(async (_req, res) => res.json(await (ctx.mdblist?.userLists() ?? Promise.resolve([])))));
  r.get('/api/mdblist/lists/:id', catalogCache, wrap(async (req, res) => res.json(await (ctx.mdblist?.listItems(req.params.id) ?? Promise.resolve([])))));

  r.get('/api/calendar', wrap(async (req, res) => {
    if (!ctx.watched) { res.json([]); return; }
    const profileId = ctx.profiles?.list().activeId ?? 'default';
    if (req.query.refresh !== '1' && calendarCache && calendarCache.profileId === profileId && Date.now() - calendarCache.at < 300_000) {
      res.json(calendarCache.data);
      return;
    }
    const data = await buildEpisodeCalendar(ctx.library, ctx.catalog, ctx.watched);
    calendarCache = { at: Date.now(), profileId, data };
    res.json(data);
  }));

  r.get('/api/profiles', (_req, res) => res.json(ctx.profiles?.list() ?? { activeId: 'default', profiles: [] }));
  r.post('/api/profiles', wrap((req, res) => {
    if (!ctx.profiles) fail(500, 'profiles unavailable');
    const b = bodyObj<{ name?: string; avatar?: string; color?: string; kids?: boolean }>(req);
    try {
      const created = ctx.profiles.create({ name: b.name ?? '', avatar: b.avatar, color: b.color, kids: b.kids });
      ctx.broadcast?.('profiles', ctx.profiles.list());
      res.status(201).json({ created, ...ctx.profiles.list() });
    } catch (err) { fail(400, (err as Error).message); }
  }));
  r.put('/api/profiles/:id', wrap((req, res) => {
    if (!ctx.profiles) fail(500, 'profiles unavailable');
    const b = bodyObj<{ name?: string; avatar?: string; color?: string; kids?: boolean }>(req);
    try {
      const updated = ctx.profiles.update(req.params.id, b);
      ctx.broadcast?.('profiles', ctx.profiles.list());
      res.json({ updated, ...ctx.profiles.list() });
    } catch (err) { fail(400, (err as Error).message); }
  }));
  r.delete('/api/profiles/:id', wrap((req, res) => {
    if (!ctx.profiles) fail(500, 'profiles unavailable');
    try {
      const next = ctx.profiles.remove(req.params.id);
      ctx.broadcast?.('profiles', next);
      res.json(next);
    } catch (err) { fail(400, (err as Error).message); }
  }));
  r.post('/api/profiles/activate', wrap((req, res) => {
    if (!ctx.profiles) fail(500, 'profiles unavailable');
    const b = bodyObj<{ id?: string }>(req);
    try {
      const next = ctx.profiles.activate(String(b.id ?? 'default'));
      calendarCache = null;
      ctx.broadcast?.('profiles', next);
      ctx.broadcast?.('continue', ctx.library.listContinue());
      ctx.broadcast?.('mylist', ctx.library.listMyList());
      ctx.broadcast?.('watched', ctx.watched?.list() ?? []);
      res.json(next);
    } catch (err) { fail(400, (err as Error).message); }
  }));

  r.post('/api/addons/catalog/probe', wrap(async (req, res) => {
    const b = bodyObj<{ url?: string }>(req);
    const out = await probeStremioCatalogAddon(String(b.url ?? ''), ctx.dispatcher);
    if (out.ok && out.root) probedCatalogAddons.add(out.root);
    res.json(out);
  }));
  r.get('/api/addons/catalogs', wrap(async (_req, res) => {
    const list = (ctx.settings.get().catalogAddons ?? []).filter((a) => a.enabled && a.url);
    const key = list.map((a) => a.url).join('|');
    if (!list.length) { res.json([]); return; }
    if (catalogAddonsCache && catalogAddonsCache.key === key && Date.now() - catalogAddonsCache.at < 900_000) {
      res.json(catalogAddonsCache.data);
      return;
    }
    const results = await Promise.all(list.slice(0, 6).map((a) => probeStremioCatalogAddon(a.url, ctx.dispatcher)));
    const data = results.flatMap((r) => (r.ok && r.catalogs ? r.catalogs : [])).slice(0, 24);
    catalogAddonsCache = { at: Date.now(), key, data };
    res.json(data);
  }));
  r.get('/api/addons/catalog/items', catalogCache, wrap(async (req, res) => {
    const addon = String(req.query.addon ?? '').trim().replace(/\/+$/, '').replace(/\/manifest\.json$/i, '');
    const configured = new Set((ctx.settings.get().catalogAddons ?? []).map((a) => a.url.replace(/\/+$/, '').replace(/\/manifest\.json$/i, '')));
    if (!addon || (!configured.has(addon) && !probedCatalogAddons.has(addon))) fail(403, 'catalog addon not configured');
    const type = asType(String(req.query.type ?? 'movie')) ?? 'movie';
    const catId = String(req.query.id ?? '').trim();
    res.json(await fetchStremioAddonCatalogItems(addon, type, catId, ctx.dispatcher));
  }));

  /* ---- live sports ---- */

  r.get('/api/sports/events', wrap(async (req, res) => {
    res.json(await ctx.events.list(String(req.query.country ?? ''), req.query.refresh === '1' || req.query.refresh === 'true'));
  }));
  r.get('/api/sports/channels', (req, res) => res.json({ channels: readSportsChannels(String(req.query.country ?? '')) }));

  /* ---- fallthrough error handler ---- */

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

export function persistIptv(ctx: ServerCtx): void {
  ctx.iptvState.set(ctx.iptv.getState());
}
