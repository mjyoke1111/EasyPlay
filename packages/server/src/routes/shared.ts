import { Router, type NextFunction, type Request, type Response } from 'express';
import * as fs from 'node:fs';
import {
  cleanHost,
  hostOf,
  platformsForCountry,
  siteStem,
  titleKey,
  APP_NAME,
  APP_VERSION,
  WARP_REGIONS,
  type AppSettings,
  type CalendarEpisode,
  type CatalogEpisode,
  type CatalogSourceEntry,
  type CatalogTitle,
  type DebridProvider,
  type EpgProgram,
  type FavoriteEntry,
  type IptvChannel,
  type IptvHistoryEntry,
  type IptvPin,
  type IptvPlaylist,
  type MyListItem,
  type NuvioPluginConfig,
  type ResumeEntry,
  type ContinueEntry,
  type SiteSource,
  type SourceIndex
} from '@easyplay/core';
import type { PrecompressedCache } from '../compress';
import { sendPrecompressed } from '../compress';
import type { DebridService } from '../debrid';
import type { DownloadManager } from '../downloads';
import type { IptvService } from '../iptv';
import type { LocalMediaService } from '../localmedia';
import type { NuvioPluginService } from '../nuvio-plugins';
import { probeStremioCatalogAddon, type StremioCatalogRef } from '../nuvio-features';
import type { PairStore } from '../pair';
import type { ProxyHandler } from '../proxy';
import {
  PinRateLimiter,
  clientIpOf,
  isDirectLoopbackRequest,
  isLoopbackAddress,
  isSafeKey
} from '../ssrf';
import type { JsonStore } from '../storage';
import {
  CORS_EXPOSE_HEADERS,
  applyCorsHeaders,
  escapeHtml,
  isBlockedProxyTarget,
  lanAddresses,
  timingSafeStringEqual,
  validateProxyUrl
} from '../util';
import type { WatchPartyManager } from '../watchparty';

export { isDirectLoopbackRequest, isLoopbackAddress };
export const HEALTH_RETRY_AFTER_SYMBOL = Symbol('easyplay.healthRetryAfter');

export type IptvStateFile = { channels: Record<string, IptvChannel[]>; epg: Record<string, EpgProgram[]> };

export interface ServerCtx {
  dataDir: string;
  uiDir?: string;
  host: string;
  port?: number;
  log: import('../util').Logger;
  dispatcher: import('../util').Dispatcher;
  settings: JsonStore<AppSettings>;
  sources: JsonStore<SiteSource[]>;
  playlists: JsonStore<IptvPlaylist[]>;
  iptvState: JsonStore<IptvStateFile>;
  resume: JsonStore<Record<string, ResumeEntry>>;
  favorites: JsonStore<FavoriteEntry[]>;
  intros: JsonStore<Record<string, { start: number; end: number }>>;
  iptv: IptvService;
  downloads: DownloadManager;
  catalog: import('../catalog').CatalogService;
  recs: import('../recs').RecsService;
  tracking: import('../tracking').TrackingService;
  punchplay: import('../punchplay').PunchPlayService;
  warp: import('../warp').WarpService;
  site: import('../engine/manager').SiteManager;
  racer?: import('../engine/racer').StreamRacer;
  indexes: import('../indexes').IndexService;
  events: import('../events').EventsService;
  offerEvents?: () => number;
  library: import('../library').LibraryService;
  mylist?: JsonStore<MyListItem[]>;
  cont?: JsonStore<ContinueEntry[]>;
  pair?: PairStore;
  dispatcherFor: (host: string) => import('../util').Dispatcher | undefined;
  reloadDispatcher?: () => Promise<void>;
  clients: import('../clients').ClientRegistry;
  health: import('../health').ChannelHealth;
  pins: JsonStore<IptvPin[]>;
  iptvHistory: JsonStore<IptvHistoryEntry[]>;
  simkl: import('../simkl').SimklService;
  mdblist?: import('../mdblist').MdbListService;
  watched?: import('../nuvio-features').WatchedManager;
  profiles?: import('../nuvio-features').ProfileManager;
  update: import('../update').UpdateService;
  blocklist: import('../hagezi').Blocklist;
  watchParty?: WatchPartyManager;
  localMedia?: LocalMediaService;
  debrid?: DebridService;
  nuvioPlugins?: NuvioPluginService;
  proxy?: ProxyHandler;
  pinLimiter?: PinRateLimiter;
  broadcast: (type: string, data: unknown) => void;
}

export class HttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly extra?: Record<string, unknown>
  ) {
    super(message);
  }
}

export function fail(status: number, message: string, extra?: Record<string, unknown>): never {
  throw new HttpError(status, message, extra);
}

export const wrap = (fn: (req: Request, res: Response) => unknown) =>
  (req: Request, res: Response, next: NextFunction): void => {
    Promise.resolve().then(() => fn(req, res)).catch(next);
  };

export const bodyObj = <T extends Record<string, unknown>>(req: Request): T => ((req.body ?? {}) as T);
export const asType = (t: string): 'movie' | 'series' | null => (t === 'movie' || t === 'series' ? t : null);

export const MASK_PLACEHOLDER_RE = /^\u2022{2,}/;
export function maskProxyUrl(raw?: string): string {
  const checked = validateProxyUrl(raw);
  if (!checked.ok || !checked.url) return '';
  const u = new URL(checked.url);
  return u.password ? `${u.protocol}//${u.username}:••••@${u.host}` : checked.url;
}

export function publicWarpSettings(s: AppSettings) {
  const warpRoutes: AppSettings['warpRoutes'] = {};
  for (const region of WARP_REGIONS) {
    const url = maskProxyUrl(s.warpRoutes?.[region]);
    if (url) warpRoutes[region] = url;
  }
  return { warpRegion: s.warpRegion ?? 'auto', warpRoutes };
}

export function pinMatches(expected: string, provided: string): boolean {
  return timingSafeStringEqual(expected, provided);
}

export function getAccessPin(settings: JsonStore<AppSettings>): string {
  return String(settings.get().accessPin ?? '').trim() || String(process.env.EASYPLAY_PIN ?? '').trim();
}

export function verifyPinRequest(
  req: Request,
  expected: string,
  limiter: PinRateLimiter,
  providedOverride?: string
): { ok: boolean; pin: string; locked?: boolean; retryAfterSec?: number } {
  if (!expected) return { ok: true, pin: '' };
  const provided = providedOverride || String(req.header('x-easyplay-pin') ?? req.query.pin ?? '');
  if (isDirectLoopbackRequest(req)) return { ok: true, pin: pinMatches(expected, provided) ? expected : '' };
  const ip = clientIpOf(req);
  const rl = limiter.check(ip);
  if (!rl.allowed) return { ok: false, pin: '', locked: true, retryAfterSec: rl.retryAfterSec };
  if (pinMatches(expected, provided)) {
    limiter.recordSuccess(ip);
    return { ok: true, pin: provided };
  }
  const failOut = limiter.recordFailure(ip);
  if (failOut.locked) return { ok: false, pin: '', locked: true, retryAfterSec: failOut.retryAfterSec };
  return { ok: false, pin: '' };
}

export function createPinMiddleware(getPin: () => string | undefined, limiter: PinRateLimiter = new PinRateLimiter()) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (req.method === 'OPTIONS') return next();
    const expected = String(getPin() ?? '').trim();
    if (!expected || isDirectLoopbackRequest(req)) return next();
    const p = (req.path || '').toLowerCase();
    const requiresPin =
      p === '/auth/mal' ||
      (p.startsWith('/api/') &&
        p !== '/api/health' &&
        p !== '/api/discover' &&
        p !== '/api/auth/verify' &&
        p !== '/api/pair/start' &&
        !p.startsWith('/api/pair/status/') &&
        !p.startsWith('/api/pair/complete/'));
    if (!requiresPin) return next();

    const auth = verifyPinRequest(req, expected, limiter);
    if (auth.ok) return next();
    if (auth.locked) {
      res.setHeader?.('Retry-After', String(auth.retryAfterSec));
      res.status(429).json({ error: 'Too many invalid PIN attempts', retryAfterSec: auth.retryAfterSec, pinRequired: true });
      return;
    }
    res.status(401).json({ error: 'PIN required', pinRequired: true });
  };
}

export function warpStatusPayload(ctx: Pick<ServerCtx, 'warp' | 'settings'>) {
  const st = ctx.warp.status();
  const s = ctx.settings.get();
  return { ...st, enabled: Boolean(s.warpCli || st.running), warpBrowser: Boolean(s.warpBrowser), ...publicWarpSettings(s), proxyUrl: maskProxyUrl(s.proxyUrl) };
}

export function persistIptv(ctx: ServerCtx): void {
  ctx.iptvState.set(ctx.iptv.getState());
}

export const allowLoopbackProxy = (req: Request): boolean =>
  isDirectLoopbackRequest(req) || process.env.EASYPLAY_ALLOW_LOOPBACK_PROXY === '1';

export function assertAllowedProxyTarget(req: Request, urlStr: string): void {
  const blocked = isBlockedProxyTarget(urlStr, { allowLoopback: allowLoopbackProxy(req) });
  if (blocked) fail(403, `blocked target URL: ${blocked}`);
}

export const sendVtt = (res: Response, vtt: string): void => {
  res.setHeader('content-type', 'text/vtt; charset=utf-8');
  res.send(vtt);
};

export const catalogCache = (_req: Request, res: Response, next: NextFunction): void => {
  res.setHeader('Cache-Control', 'public, max-age=180, stale-while-revalidate=900');
  next();
};

export function trackerPage(title: string, message: string): string {
  const t = escapeHtml(title);
  const m = escapeHtml(message);
  return `<!doctype html><html><head><meta charset="utf-8"><title>easyPLAY · ${t}</title>
<style>body{font-family:system-ui;background:#0f0f14;color:#ececf1;display:flex;align-items:center;justify-content:center;height:100vh;margin:0}
.card{max-width:520px;padding:32px;border-radius:16px;background:#1a1a24;text-align:center}h1{font-size:1.3rem;margin:0 0 10px}p{color:#9a9aa5}</style>
</head><body><div class="card"><h1>${t}</h1><p>${m}</p></div></body></html>`;
}

export function pruneRecord<T>(
  map: Record<string, T>,
  maxKeys: number,
  keepKey: string,
  sortScore?: (val: T) => number
): void {
  const keys = Object.keys(map);
  if (keys.length <= maxKeys) return;
  const victims = sortScore
    ? [...keys].sort((a, b) => sortScore(map[a]) - sortScore(map[b])).slice(0, keys.length - maxKeys)
    : keys.slice(0, keys.length - maxKeys);
  for (const old of victims) if (old !== keepKey) delete map[old];
}

export const compactCard = (t: CatalogTitle) => ({
  id: t.id, tmdb: t.tmdb, type: t.type, name: t.name, year: t.year, released: t.released,
  rating: t.rating, poster: t.poster, background: '', overview: '', runtime: t.runtime,
  genres: t.genres, trailer: '', anime: t.anime, episodes: [] as CatalogTitle['episodes'],
  ...(t.ageRating ? { ageRating: t.ageRating } : {}),
  ...(t.logo ? { logo: t.logo } : {}),
  ...(t.votes ? { votes: t.votes } : {}),
  ...(t.popularity ? { popularity: t.popularity } : {})
});

export const compactHero = (t: CatalogTitle) => ({
  ...t,
  episodes: [] as CatalogTitle['episodes'],
  overview: (t.overview ?? '').slice(0, 320)
});

export async function cachedCatalog<T>(
  req: Request,
  res: Response,
  cache: PrecompressedCache,
  key: string,
  compute: () => Promise<T>,
  cc = 'public, max-age=180, stale-while-revalidate=900',
  rev?: string
): Promise<void> {
  const bypass = req.query.refresh === '1';
  if (!bypass) {
    const hit = cache.get(key, rev);
    if (hit) { sendPrecompressed(req, res, hit, cc); return; }
  }
  const payload = await compute();
  if (bypass) { res.json(payload); return; }
  sendPrecompressed(req, res, cache.set(key, payload, rev !== undefined ? { rev } : undefined), cc);
}

export function enableDefaultSources(
  sources: CatalogSourceEntry[],
  addEntry: (entry: { name: string; url: string; type: string; adult?: boolean }) => boolean
): number {
  const defs = sources.filter((s) => !s.adult && (s.isDefault === true || s.default === true));
  const pool = defs.length ? defs : sources.filter((s) => !s.adult);
  let count = 0;
  for (const entry of pool) if (addEntry(entry)) count += 1;
  return count;
}

export function pipeFileRange(
  res: Response,
  filePath: string,
  opts?: { start?: number; end?: number }
): void {
  const stream = fs.createReadStream(
    filePath,
    opts?.start !== undefined && opts?.end !== undefined
      ? { start: opts.start, end: opts.end, highWaterMark: 256 * 1024 }
      : { highWaterMark: 256 * 1024 }
  );
  res.once('close', () => { if (!stream.destroyed) stream.destroy(); });
  stream.once('error', () => { if (!res.writableEnded) res.end(); });
  stream.pipe(res);
}

export function upsertNuvioPlugin(
  ctx: ServerCtx,
  nuvioSvc: NuvioPluginService,
  probe: { kind?: 'repo' | 'script'; name?: string; url?: string; scrapers?: NuvioPluginConfig['scrapers'] }
): { added: boolean; plugin?: NuvioPluginConfig } {
  if (!probe.url || !probe.scrapers?.length) return { added: false };
  const cur = Array.isArray(ctx.settings.get().nuvioPlugins) ? [...ctx.settings.get().nuvioPlugins!] : [];
  const idx = cur.findIndex((p) => p.url === probe.url);
  if (idx >= 0) {
    const prevMap = new Map(cur[idx].scrapers.map((s) => [s.url, s.enabled]));
    const updated: NuvioPluginConfig = {
      ...cur[idx],
      name: probe.name || cur[idx].name,
      scrapers: probe.scrapers.map((s) => ({ ...s, enabled: prevMap.has(s.url) ? prevMap.get(s.url)! : s.enabled })),
      updatedAt: new Date().toISOString()
    };
    cur[idx] = updated;
    ctx.settings.update((s) => { s.nuvioPlugins = cur; });
    nuvioSvc.clearCache();
    return { added: false, plugin: updated };
  }
  if (cur.length >= 12) return { added: false };
  const entry: NuvioPluginConfig = {
    id: `nuvio-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    name: probe.name || hostOf(probe.url, 'Nuvio Plugins'),
    url: probe.url,
    kind: probe.kind ?? 'repo',
    enabled: true,
    scrapers: probe.scrapers,
    updatedAt: new Date().toISOString()
  };
  ctx.settings.update((s) => { s.nuvioPlugins = [...cur, entry]; });
  return { added: true, plugin: entry };
}

export interface CatalogAddonsCache {
  at: number;
  key: string;
  data: StremioCatalogRef[];
  search: StremioCatalogRef[];
}

export async function getCatalogAddons(
  ctx: ServerCtx,
  deps: RouteDeps,
  allowLoopback: boolean,
  capRefs = 48,
  capSearch = 16
): Promise<CatalogAddonsCache | null> {
  const list = (ctx.settings.get().catalogAddons ?? []).filter((a) => a.enabled && a.url).slice(0, 16);
  if (!list.length) return null;
  const key = list.map((a) => a.url).join('|');
  const cur = deps.getCatalogAddonsCache();
  if (cur && cur.key === key && Date.now() - cur.at < 900_000) return cur;
  const results = await Promise.all(list.map((a) => probeStremioCatalogAddon(a.url, ctx.dispatcher, { allowLoopback }).catch(() => ({ ok: false }))));
  const data = results.flatMap((r) => ('catalogs' in r && Array.isArray(r.catalogs) ? r.catalogs : [])).slice(0, capRefs);
  const search = results.flatMap((r) => ('searchCatalogs' in r && Array.isArray(r.searchCatalogs) ? r.searchCatalogs : [])).slice(0, capSearch);
  const next: CatalogAddonsCache = { at: Date.now(), key, data, search };
  deps.setCatalogAddonsCache(next);
  return next;
}

export interface HomeShared {
  hero: ReturnType<typeof compactHero>[];
  catalogs: {
    movieNew: ReturnType<typeof compactCard>[];
    moviePopular: ReturnType<typeof compactCard>[];
    seriesNew: ReturnType<typeof compactCard>[];
  };
  aioRows: Awaited<ReturnType<ServerCtx['catalog']['aio']['homeRows']>>;
  sportEvents: Awaited<ReturnType<ServerCtx['events']['list']>>['events'];
  studioBrands: Array<{ id: string; name: string; color?: string }>;
  kidsBrands: Array<{ id: string; name: string; color?: string }>;
  sites: {
    rows: Record<string, Array<{ name: string; url: string; tags?: string[]; pick?: boolean; index?: boolean }>>;
    languages?: Record<string, Array<{ name: string; url: string }>>;
  };
  at: number;
}

export interface RouteDeps {
  ctx: ServerCtx;
  debrid: DebridService;
  proxy: ProxyHandler;
  watchParty: WatchPartyManager;
  localMedia: LocalMediaService;
  nuvioSvc: NuvioPluginService;
  pinLimiter: PinRateLimiter;
  HAS_FFMPEG: boolean;
  HAS_APK: boolean;
  homeCache: Map<string, HomeShared>;
  homeInflight: Map<string, Promise<HomeShared>>;
  homeResponseCache: PrecompressedCache;
  catalogResponseCache: PrecompressedCache;
  getCatalogRev: () => string;
  getHomeSettingsRev: () => string;
  probedCatalogAddons: Set<string>;
  getCatalogAddonsCache: () => CatalogAddonsCache | null;
  setCatalogAddonsCache: (v: CatalogAddonsCache | null) => void;
  getCalendarCache: () => { at: number; profileId: string; data: CalendarEpisode[] } | null;
  setCalendarCache: (v: { at: number; profileId: string; data: CalendarEpisode[] } | null) => void;
  notifyWarpChanged: () => Promise<void>;
  getSitePlaysCounts: () => Record<string, number>;
  refreshOnePlaylist: (playlist: IptvPlaylist, allowLoopback?: boolean) => Promise<number>;
  syncPlaylistSource: (entry: { name: string; url: string; type?: string }, action: 'add' | 'remove') => void;
  addIndexEntry: (entry: { name: string; url: string; type: string; adult?: boolean }) => boolean;
  upsertTitleSource: (key: string, pref: { host: string; siteUrl?: string; pageUrl?: string; qualityHeight?: number; qualityLabel?: string }) => void;
  buildHealth: (req: Request) => Record<string, unknown>;
  readHistoryList: () => ResumeEntry[];
  readSitesDirectory: (force?: boolean) => Promise<HomeShared['sites']>;
  readSportsChannels: (countryRaw?: string) => IptvChannel[];
  trackingSummary: () => Record<string, unknown>;
  publicIndex: (index: SourceIndex, adult?: boolean) => SourceIndex;
}

export function isMaskedDebridKey(value: string): boolean {
  const trimmed = value.trim();
  return MASK_PLACEHOLDER_RE.test(trimmed) || trimmed.includes('\u2022\u2022\u2022\u2022');
}

export function sanitizeSafeRecord<T>(raw: unknown, maxKeys: number): Record<string, T> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, T> = Object.create(null) as Record<string, T>;
  let count = 0;
  for (const [k, v] of Object.entries(raw as Record<string, T>)) {
    if (!isSafeKey(k)) continue;
    out[k] = v;
    if (++count >= maxKeys) break;
  }
  return { ...out };
}

export function readSitePlaysMap(ctx: ServerCtx): Record<string, number> {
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
}
