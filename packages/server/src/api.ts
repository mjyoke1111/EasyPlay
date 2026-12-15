import { Router, type Request, type Response, type NextFunction } from 'express';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { timingSafeEqual } from 'node:crypto';
import type {
  SiteSource, AppSettings, IptvPlaylist, IptvChannel, EpgProgram,
  ResumeEntry, FavoriteEntry, MyListItem, ContinueEntry, SourceIndex,
  IptvPin, IptvHistoryEntry, StreamType, WatchedEntry,
  AutoPlayProfile, DebridProvider, DebridSettings, HomeRowConfig, SanitizedDebridAccount, NuvioPluginConfig
} from '@easyplay/core';
import {
  normalizeCatalog, buildSearchUrl, EASYPLAY_INDEX_URL, EASYPLAY_SITES_URL,
  parseHlsMaster, detectStreamType, continueTitle, streamKey,
  mergeIptvCategories, sortIptvCategories, siteStem, titleKey,
  hostOf, cleanHost, platformsForCountry, rankDeeplinks, APP_NAME, APP_VERSION,
  sanitizeDebridSettings, defaultAutoPlayProfile, normalizeHomeRows
} from '@easyplay/core';
import { validateStalkerMac, type IptvService } from './iptv';
import { DownloadManager } from './downloads';
import { discoverCastDevices, castToDevice, type CastDevice } from './cast';
import {
  searchSubtitles, downloadSubtitleVtt, searchSubdl, downloadSubdlVtt,
  searchTheSubtitleDb, searchSubsource, downloadSubsourceVtt,
  downloadRemoteSubtitleVtt, searchOpenSubtitlesAddon, mixSubtitleResults
} from './subtitles';
import { searchAddon, downloadAddonVtt, decodeAddonId } from './subaddon';
import { normalizeStreamAddonUrl, probeStreamAddonManifest, queryStreamAddons } from './streamaddon';
import {
  buildEpisodeCalendar,
  fetchStremioAddonCatalogItems,
  probeStremioCatalogAddon,
  type StremioCatalogMediaType
} from './nuvio-features';
import { isNuvioPluginManifestObject, normalizeNuvioPluginUrl, NuvioPluginService } from './nuvio-plugins';
import { stremioRoutes } from './stremio';
import { pairRoutes, type PairStore } from './pair';
import { syncRoutes } from './sync';
import { decodeToPcm, estimateOffset, estimateOffsetAdvanced, estimateOffsetFromVtt, fetchAudioHead } from './subsync';
import { proxyHandler, type ProxyHandler } from './proxy';
import { DebridService } from './debrid';
import { extractFromPage } from './extract';
import { siteRoutes } from './engine/routes';
import { PrecompressedCache, sendPrecompressed } from './compress';
import { getNativeOps, isNativeLoaded } from './native';
import { WatchPartyManager } from './watchparty';
import { LocalMediaService, parseLocalByteRange } from './localmedia';
import { JsonStore } from './storage';
import { applyCorsHeaders, CORS_EXPOSE_HEADERS, escapeHtml, fetchBuffer, isBlockedProxyTarget, lanAddresses, type Dispatcher, type Logger } from './util';
import {
  PinRateLimiter,
  SsrfError,
  clientIpOf,
  isDirectLoopbackRequest,
  isLoopbackAddress,
  isSafeKey,
  resolveSafeOrigin
} from './ssrf';

export { isDirectLoopbackRequest, isLoopbackAddress };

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
  watchParty?: WatchPartyManager;
  localMedia?: LocalMediaService;
  debrid?: DebridService;
  nuvioPlugins?: NuvioPluginService;
  proxy?: ProxyHandler;
  pinLimiter?: PinRateLimiter;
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

function trackerPage(title: string, message: string): string {
  const t = escapeHtml(title);
  const m = escapeHtml(message);
  return `<!doctype html><html><head><meta charset="utf-8"><title>easyPLAY · ${t}</title>
<style>body{font-family:system-ui;background:#0f0f14;color:#ececf1;display:flex;align-items:center;justify-content:center;height:100vh;margin:0}
.card{max-width:520px;padding:32px;border-radius:16px;background:#1a1a24;text-align:center}h1{font-size:1.3rem;margin:0 0 10px}p{color:#9a9aa5}</style>
</head><body><div class="card"><h1>${t}</h1><p>${m}</p></div></body></html>`;
}

export function pinMatches(expected: string, provided: string): boolean {
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(provided, 'utf8');
  return a.length > 0 && a.length === b.length && timingSafeEqual(a, b);
}

export function getAccessPin(settings: JsonStore<AppSettings>): string {
  return String(settings.get().accessPin ?? '').trim() || String(process.env.EASYPLAY_PIN ?? '').trim();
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

    const ip = clientIpOf(req);
    const rl = limiter.check(ip);
    if (!rl.allowed) {
      res.setHeader?.('Retry-After', String(rl.retryAfterSec));
      res.status(429).json({ error: 'Too many invalid PIN attempts', retryAfterSec: rl.retryAfterSec, pinRequired: true });
      return;
    }
    const provided = String(req.header('x-easyplay-pin') ?? req.query.pin ?? '');
    if (pinMatches(expected, provided)) {
      limiter.recordSuccess(ip);
      return next();
    }
    const failOut = limiter.recordFailure(ip);
    if (failOut.locked) {
      res.setHeader?.('Retry-After', String(failOut.retryAfterSec));
      res.status(429).json({ error: 'Too many invalid PIN attempts', retryAfterSec: failOut.retryAfterSec, pinRequired: true });
      return;
    }
    res.status(401).json({ error: 'PIN required', pinRequired: true });
  };
}

export function warpStatusPayload(ctx: Pick<ServerCtx, 'warp' | 'settings'>) {
  const st = ctx.warp.status();
  const s = ctx.settings.get();
  return { ...st, enabled: Boolean(s.warpCli || st.running), warpBrowser: Boolean(s.warpBrowser), proxyUrl: maskProxyUrl(s.proxyUrl ?? '') };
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

function etagMatchesHeader(ifNoneMatch: string | undefined, etag: string): boolean {
  if (!ifNoneMatch) return false;
  const trimmed = ifNoneMatch.trim();
  if (trimmed === '*') return true;
  const norm = (s: string): string => s.trim().replace(/^W\//i, '');
  const target = norm(etag);
  for (const part of trimmed.split(',')) {
    if (norm(part) === target) return true;
  }
  return false;
}

const DEBRID_PROVIDERS_LIST: readonly DebridProvider[] = ['realdebrid', 'torbox', 'alldebrid', 'premiumize'];
const DEBRID_PROVIDER_SET = new Set<string>(DEBRID_PROVIDERS_LIST);
const DEBRID_RACE_TIMEOUT_MS = 800;
const MASK_PLACEHOLDER_RE = /^\u2022{2,}/;
const VALID_MAX_RES = new Set<number>([2160, 1080, 720, 480]);
const SECRET_SETTINGS_KEYS = [
  'accessPin', 'traktClientSecret', 'traktToken', 'traktRefresh',
  'aniListToken', 'malToken', 'malRefresh', 'ppToken', 'ppRefresh',
  'simklToken', 'opensubtitlesKey', 'subdlKey', 'subsourceKey',
  'omdbKey', 'mdblistKey'
] as const;
const PROXY_AUTH_MASK_RE = /^([a-z][a-z0-9+.-]*:\/\/[^/@:\s]*):([^/@\s]+)@/i;
const MAX_RESUME_ENTRIES = 2000;
const MAX_INTRO_ENTRIES = 2000;
const MAX_SITE_RULES_ENTRIES = 1000;
const MAX_SITE_PLAYS_ENTRIES = 1000;
const MAX_PROBED_CATALOG_ADDONS = 128;

function isDebridProvider(value: unknown): value is DebridProvider {
  return typeof value === 'string' && DEBRID_PROVIDER_SET.has(value);
}

function isMaskedDebridKey(value: string): boolean {
  const trimmed = value.trim();
  return MASK_PLACEHOLDER_RE.test(trimmed) || trimmed.includes('\u2022\u2022\u2022\u2022');
}

function maskProxyUrl(raw?: string): string {
  const clean = typeof raw === 'string' ? raw : '';
  if (!clean) return '';
  return clean.replace(PROXY_AUTH_MASK_RE, '$1:\u2022\u2022\u2022\u2022@');
}

function restoreMaskedProxyUrl(incoming: string, current?: string): string {
  if (!incoming || !current) return incoming;
  const m = PROXY_AUTH_MASK_RE.exec(incoming);
  if (!m) return incoming;
  let passPart = m[2];
  try { passPart = decodeURIComponent(passPart); } catch { /* ignore */ }
  if (!isMaskedDebridKey(passPart)) return incoming;
  try {
    const incU = new URL(incoming);
    const curU = new URL(current);
    if (
      incU.protocol === curU.protocol &&
      incU.hostname.toLowerCase() === curU.hostname.toLowerCase() &&
      incU.port === curU.port &&
      incU.username === curU.username &&
      curU.password
    ) {
      return current;
    }
  } catch { /* fall through */ }
  return incoming;
}

function sanitizeSafeRecord<T>(raw: unknown, maxKeys: number): Record<string, T> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, T> = Object.create(null) as Record<string, T>;
  let count = 0;
  for (const [k, v] of Object.entries(raw as Record<string, T>)) {
    if (!isSafeKey(k)) continue;
    out[k] = v;
    count += 1;
    if (count >= maxKeys) break;
  }
  return { ...out };
}

function maskDebridForPublic(raw?: DebridSettings): {
  debrid: DebridSettings;
  debridStatus: Record<DebridProvider, SanitizedDebridAccount>;
} {
  const debridStatus = sanitizeDebridSettings(raw);
  const debrid: DebridSettings = {};
  for (const p of DEBRID_PROVIDERS_LIST) {
    const entry = debridStatus[p];
    if (entry.configured || raw?.[p]) {
      debrid[p] = {
        enabled: entry.enabled,
        ...(entry.maskedKey ? { apiKey: entry.maskedKey } : {}),
        ...(entry.label ? { label: entry.label } : {})
      };
    }
  }
  return { debrid, debridStatus };
}

function publicSettings(s: AppSettings): Omit<AppSettings, 'debrid'> & {
  debrid: DebridSettings;
  debridStatus: Record<DebridProvider, SanitizedDebridAccount>;
} {
  const { debrid, debridStatus } = maskDebridForPublic(s.debrid);
  const out = { ...s, debrid, debridStatus } as Record<string, unknown>;
  for (const key of SECRET_SETTINGS_KEYS) {
    const val = out[key];
    if (typeof val === 'string' && val.trim()) {
      out[key] = '\u2022\u2022\u2022\u2022';
    }
  }
  if (typeof out.proxyUrl === 'string' && out.proxyUrl) {
    out.proxyUrl = maskProxyUrl(out.proxyUrl);
  }
  return out as Omit<AppSettings, 'debrid'> & {
    debrid: DebridSettings;
    debridStatus: Record<DebridProvider, SanitizedDebridAccount>;
  };
}

function mergeDebridSettings(current: DebridSettings | undefined, incoming: unknown): DebridSettings | undefined {
  if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) return current;
  const src = incoming as Record<string, unknown>;
  const merged: DebridSettings = current ? { ...current } : {};
  for (const p of DEBRID_PROVIDERS_LIST) {
    if (!Object.prototype.hasOwnProperty.call(src, p)) continue;
    const rawEntry = src[p];
    if (rawEntry === null) {
      delete merged[p];
      continue;
    }
    if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) continue;
    const entry = rawEntry as Record<string, unknown>;
    const prev = current?.[p];
    const prevKey = typeof prev?.apiKey === 'string' ? prev.apiKey.trim() : '';

    let nextKey = prevKey;
    if (typeof entry.apiKey === 'string') {
      const trimmed = entry.apiKey.trim();
      if (!trimmed) nextKey = '';
      else if (isMaskedDebridKey(trimmed)) nextKey = prevKey;
      else nextKey = trimmed;
    } else if (entry.apiKey === null) {
      nextKey = '';
    }

    const nextEnabled = typeof entry.enabled === 'boolean' ? entry.enabled : Boolean(prev?.enabled);
    const nextLabel =
      typeof entry.label === 'string'
        ? entry.label.trim().slice(0, 64)
        : entry.label === null || !nextKey
          ? ''
          : (prev?.label ?? '');

    if (!nextKey && !nextLabel) {
      delete merged[p];
    } else {
      merged[p] = {
        enabled: nextEnabled && nextKey.length > 0,
        ...(nextKey ? { apiKey: nextKey } : {}),
        ...(nextLabel ? { label: nextLabel } : {})
      };
    }
  }
  return merged;
}

function normalizeAutoPlayProfile(current: AutoPlayProfile | undefined, incoming: unknown): AutoPlayProfile | undefined {
  if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) return current;
  const src = incoming as Record<string, unknown>;
  const base: AutoPlayProfile = { ...defaultAutoPlayProfile(), ...(current ?? {}) };
  if (typeof src.enabled === 'boolean') base.enabled = src.enabled;
  if (typeof src.maxResolution === 'number' && VALID_MAX_RES.has(src.maxResolution)) {
    base.maxResolution = src.maxResolution as 2160 | 1080 | 720 | 480;
  }
  if (typeof src.preferHdr === 'boolean') base.preferHdr = src.preferHdr;
  if (typeof src.avoidDolbyVision === 'boolean') base.avoidDolbyVision = src.avoidDolbyVision;
  if (typeof src.preferCached === 'boolean') base.preferCached = src.preferCached;
  if (typeof src.maxSizeGb === 'number' && Number.isFinite(src.maxSizeGb)) {
    base.maxSizeGb = Math.max(0, Math.min(500, src.maxSizeGb));
  }
  if (typeof src.preferredAudio === 'string') base.preferredAudio = src.preferredAudio.trim().slice(0, 32);
  if (typeof src.preferDebrid === 'boolean') base.preferDebrid = src.preferDebrid;
  return base;
}

export function buildRouter(ctx: ServerCtx): Router {
  const r = Router();
  const HAS_FFMPEG = DownloadManager.hasFfmpeg();
  const HAS_APK = Boolean(ctx.uiDir && fs.existsSync(path.join(ctx.uiDir, 'EasyPlay.apk')));
  const pinLimiter = ctx.pinLimiter ?? new PinRateLimiter();
  ctx.pinLimiter = pinLimiter;
  const bodyObj = <T extends Record<string, unknown>>(req: Request): T => ((req.body ?? {}) as T);
  const asType = (t: string): 'movie' | 'series' | null => (t === 'movie' || t === 'series' ? t : null);
  const catalogCache = (_req: Request, res: Response, next: NextFunction): void => {
    res.setHeader('Cache-Control', 'public, max-age=180, stale-while-revalidate=900');
    next();
  };
  const allowLoopbackProxy = (req: Request): boolean =>
    isDirectLoopbackRequest(req) || process.env.EASYPLAY_ALLOW_LOOPBACK_PROXY === '1';
  const assertAllowedProxyTarget = (req: Request, urlStr: string): void => {
    const blocked = isBlockedProxyTarget(urlStr, { allowLoopback: allowLoopbackProxy(req) });
    if (blocked) fail(403, `blocked target URL: ${blocked}`);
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
    for (const p of removed) ctx.iptv.clearPlaylist(p.id);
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
    if (!cleanKey || !isSafeKey(cleanKey) || !ch) return;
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
      hasApk: HAS_APK,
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
  r.use(createPinMiddleware(() => getAccessPin(ctx.settings), pinLimiter));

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

  const proxy = ctx.proxy ?? proxyHandler(ctx.log, (host) => ctx.dispatcherFor(host));
  ctx.proxy = proxy;
  const debrid = ctx.debrid ?? new DebridService(() => ctx.settings.get(), ctx.log, { dispatcher: ctx.dispatcher });
  ctx.debrid = debrid;

  const hasEnabledDebridProvider = (): boolean => {
    const status = debrid.status();
    return DEBRID_PROVIDERS_LIST.some((p) => status[p]?.enabled);
  };

  const resolveRaceDebridStreams = async (
    title: string,
    season?: number,
    episode?: number
  ): Promise<import('./engine/racer').RaceDebridStreamInput[]> => {
    const cleaned = title.trim();
    if (!cleaned || !hasEnabledDebridProvider()) return [];
    const resolveWork = async (): Promise<import('./engine/racer').RaceDebridStreamInput[]> => {
      const matches = await debrid.resolveForTitle(cleaned, season, episode);
      const ready = matches.filter((m) => m.status === 'ready').slice(0, 4);
      if (!ready.length) return [];
      const resolved = await Promise.allSettled(
        ready.map(async (item): Promise<import('./engine/racer').RaceDebridStreamInput | null> => {
          let url = item.streamUrl;
          if (!url && item.link) {
            const unlocked = await debrid.unrestrictUrl(item.provider, item.link);
            url = unlocked.url;
          }
          if (!url || !/^https?:\/\//i.test(url)) return null;
          return {
            url,
            label: item.name,
            provider: item.provider,
            ...(item.sizeBytes ? { sizeBytes: item.sizeBytes } : {}),
            ...(item.meta ? { meta: item.meta } : {})
          };
        })
      );
      const out: import('./engine/racer').RaceDebridStreamInput[] = [];
      for (const item of resolved) {
        if (item.status === 'fulfilled' && item.value) out.push(item.value);
      }
      return out;
    };
    return softBudget(resolveWork().catch(() => []), DEBRID_RACE_TIMEOUT_MS, []);
  };

  const racerForRoutes = ctx.racer
    ? new Proxy(ctx.racer, {
        get(target, prop, receiver) {
          if (prop === 'race') {
            return async (req: import('./engine/racer').RaceRequest) => {
              const autoPlayProfile = req.autoPlayProfile ?? ctx.settings.get().autoPlayProfile;
              let debridStreams = req.debridStreams;
              // Skip Debrid lookup when a fresh race cache/inflight entry already exists so 0-RTT hits stay 0ms.
              const hasWarmHit = !req.forceFresh && !req.enumerate && target.hasFreshCache(req.cacheKey);
              if (!hasWarmHit && (!debridStreams || debridStreams.length === 0) && req.title && !req.signal?.aborted && hasEnabledDebridProvider()) {
                const resolved = await resolveRaceDebridStreams(req.title, req.season, req.episode);
                if (resolved.length > 0) debridStreams = resolved;
              }
              return target.race({
                ...req,
                ...(autoPlayProfile ? { autoPlayProfile } : {}),
                ...(debridStreams && debridStreams.length > 0 ? { debridStreams } : {})
              });
            };
          }
          if (prop === 'warmRace') {
            return async (req: import('./engine/racer').RaceRequest) => {
              const autoPlayProfile = req.autoPlayProfile ?? ctx.settings.get().autoPlayProfile;
              let debridStreams = req.debridStreams;
              if ((!debridStreams || debridStreams.length === 0) && req.title && hasEnabledDebridProvider()) {
                const resolved = await resolveRaceDebridStreams(req.title, req.season, req.episode).catch(() => []);
                if (resolved.length > 0) debridStreams = resolved;
              }
              return target.warmRace({
                ...req,
                ...(autoPlayProfile ? { autoPlayProfile } : {}),
                ...(debridStreams && debridStreams.length > 0 ? { debridStreams } : {})
              });
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === 'function' ? value.bind(target) : value;
        }
      })
    : undefined;

  r.post('/api/site/race', (req, res, next) => {
    const b = bodyObj<Record<string, unknown>>(req);
    const hasSites =
      Array.isArray(b.sites) &&
      b.sites.some((s) => Boolean(s && typeof (s as { url?: unknown }).url === 'string' && /^https?:\/\//i.test((s as { url: string }).url)));
    const hasCoreTarget = hasSites || Boolean(b.preferredUrl || b.imdb || b.tmdb);
    const title = typeof b.title === 'string' ? b.title.trim() : '';
    const explicitDebrid = Array.isArray(b.debridStreams) ? (b.debridStreams as import('./engine/racer').RaceDebridStreamInput[]) : undefined;
    if (hasCoreTarget || !racerForRoutes || (!explicitDebrid?.length && (!title || !hasEnabledDebridProvider()))) {
      next();
      return;
    }
    const reqAc = new AbortController();
    const onDisconnect = (): void => {
      if (!res.writableEnded) reqAc.abort();
    };
    res.once('close', onDisconnect);
    const season = b.season !== undefined && Number.isFinite(Number(b.season)) ? Number(b.season) : undefined;
    const episode = b.episode !== undefined && Number.isFinite(Number(b.episode)) ? Number(b.episode) : undefined;
    const allowLoopback = allowLoopbackProxy(req);
    if (explicitDebrid) {
      for (const ds of explicitDebrid) {
        if (ds && typeof ds.url === 'string' && ds.url.trim()) {
          const blocked = isBlockedProxyTarget(ds.url.trim(), { allowLoopback });
          if (blocked) {
            res.off('close', onDisconnect);
            res.status(403).json({ error: `blocked target URL: ${blocked}` });
            return;
          }
        }
      }
    }
    void racerForRoutes
      .race({
        sites: [],
        title: title || undefined,
        year: typeof b.year === 'string' ? b.year : undefined,
        mediaType: b.mediaType === 'series' ? 'series' : b.mediaType === 'movie' ? 'movie' : undefined,
        season,
        episode,
        debridStreams: explicitDebrid,
        cacheKey: typeof b.cacheKey === 'string' ? b.cacheKey : undefined,
        forceFresh: Boolean(b.forceFresh),
        maxQuality: (typeof b.maxQuality === 'number' ? b.maxQuality : undefined) ?? (Number(ctx.settings.get().maxQuality ?? 0) || 0),
        signal: reqAc.signal,
        allowLoopback
      })
      .then((result) => {
        if (!res.writableEnded) res.json(result);
      })
      .catch(next)
      .finally(() => {
        res.off('close', onDisconnect);
      });
  });

  r.use(siteRoutes(ctx.site, {
    racer: racerForRoutes,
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
    if (!host || !isSafeKey(host)) fail(400, 'valid host required');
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
        const keys = Object.keys(rules);
        if (keys.length > MAX_SITE_RULES_ENTRIES) {
          for (const old of keys.slice(0, keys.length - MAX_SITE_RULES_ENTRIES)) {
            if (old !== host) delete rules[old];
          }
        }
      }
      s.siteRules = rules;
    });
    if (b.warp !== undefined) ctx.broadcast('warp:status', warpStatusPayload(ctx));
    res.json(ctx.settings.get().siteRules ?? {});
  }));
  r.post('/api/site-rules/outcome', wrap((req, res) => {
    const b = bodyObj<{ host?: string; ok?: boolean }>(req);
    const host = String(b.host ?? '').trim().replace(/^www\./i, '').toLowerCase();
    if (!host || !isSafeKey(host)) fail(400, 'valid host required');
    const ok = Boolean(b.ok);
    ctx.settings.update((s) => {
      const rules = { ...(s.siteRules ?? {}) };
      const cur = rules[host] ?? {};
      rules[host] = { ...cur, wins: (Number(cur.wins ?? 0) || 0) + (ok ? 1 : 0), fails: (Number(cur.fails ?? 0) || 0) + (ok ? 0 : 1), lastOutcomeAt: Date.now() };
      const keys = Object.keys(rules);
      if (keys.length > MAX_SITE_RULES_ENTRIES) {
        keys
          .sort((a, bKey) => Number(rules[a]?.lastOutcomeAt ?? 0) - Number(rules[bKey]?.lastOutcomeAt ?? 0))
          .slice(0, keys.length - MAX_SITE_RULES_ENTRIES)
          .forEach((old) => { if (old !== host) delete rules[old]; });
      }
      s.siteRules = rules;
    });
    res.json(ctx.settings.get().siteRules ?? {});
  }));

  r.get('/api/sites/prefs', (_req, res) => res.json({ plays: getSitePlaysCounts(), order: ctx.settings.get().siteOrder ?? {} }));
  r.post('/api/sites/played', wrap((req, res) => {
    const b = bodyObj<{ siteUrl?: string; host?: string; title?: string }>(req);
    const stem = siteStem(String(b.siteUrl ?? b.host ?? ''));
    const tk = titleKey(String(b.title ?? ''));
    if (!stem || !isSafeKey(stem) || !tk) fail(400, 'siteUrl (or host) and title required');
    getSitePlaysCounts();
    ctx.settings.update((s) => {
      const plays = { ...(s.sitePlays ?? {}) };
      const existing = Array.isArray(plays[stem]) ? [...plays[stem]] : [];
      if (!existing.includes(tk)) {
        existing.unshift(tk);
        if (existing.length > 200) existing.length = 200;
        plays[stem] = existing;
        const keys = Object.keys(plays);
        if (keys.length > MAX_SITE_PLAYS_ENTRIES) {
          for (const old of keys.slice(0, keys.length - MAX_SITE_PLAYS_ENTRIES)) {
            if (old !== stem) delete plays[old];
          }
        }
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
  const homeResponseCache = new PrecompressedCache(24, 12 * 1024 * 1024, HOME_STALE_MS);
  const catalogResponseCache = new PrecompressedCache(64, 16 * 1024 * 1024, 60_000);
  const watchParty = ctx.watchParty ?? new WatchPartyManager();
  const localMedia = ctx.localMedia ?? new LocalMediaService(new JsonStore<string[]>(ctx.dataDir, 'local-folders', []));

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

    let anyTimedOut = false;
    const trackBudget = <T>(p: Promise<T>, ms: number, fallback: T): Promise<T> => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      return Promise.race([
        p,
        new Promise<T>((resolve) => {
          timer = setTimeout(() => { anyTimedOut = true; resolve(fallback); }, ms);
          timer.unref?.();
        })
      ]).finally(() => { if (timer) clearTimeout(timer); });
    };
    const [movieNewRaw, moviePopularRaw, seriesNewRaw, aioRows, eventsOut, studiosRaw, kidsRaw, sites] = await Promise.all([
      trackBudget(pMovieNew, 2200, []),
      trackBudget(pMoviePop, 2200, []),
      trackBudget(pSeriesNew, 2200, []),
      trackBudget(pAio, 2200, []),
      trackBudget(pEvents, 2200, { events: [] as Awaited<ReturnType<typeof ctx.events.list>>['events'], updatedAt: null }),
      trackBudget(pStudios, 2200, []),
      trackBudget(pKids, 2200, []),
      trackBudget(pSites, 2200, { rows: {}, languages: {} })
    ]);
    const built = assemble(movieNewRaw, moviePopularRaw, seriesNewRaw, aioRows, eventsOut, studiosRaw, kidsRaw, sites);
    const complete = !anyTimedOut && built.catalogs.movieNew.length > 0 && built.catalogs.moviePopular.length > 0 && built.catalogs.seriesNew.length > 0;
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
    const forceRefresh = req.query.refresh === '1';
    const shared = await getHomeShared(country, forceRefresh);
    const expectedPin = getAccessPin(ctx.settings);
    const providedPin = String(req.header('x-easyplay-pin') ?? req.query.pin ?? '');
    const authBit = !expectedPin || isDirectLoopbackRequest(req) || pinMatches(expectedPin, providedPin) ? 1 : 0;
    const pinReqBit = expectedPin ? 1 : 0;
    const warpRunning = ctx.warp.status().running ? 1 : 0;
    const homeKey = `${country}|${pinReqBit}|${authBit}`;
    const homeRev =
      `${shared.at}|${ctx.settings.version}|${ctx.sources.version}|${ctx.resume.version}|${ctx.favorites.version}|` +
      `${ctx.mylist?.version ?? 0}|${ctx.cont?.version ?? 0}|${ctx.watched?.version() ?? 0}|${ctx.playlists.version}|` +
      `${ctx.iptvState.version}|${ctx.iptvHistory.version}|${warpRunning}|${ctx.health.progress().offline}`;

    if (!forceRefresh) {
      const hit = homeResponseCache.get(homeKey, homeRev);
      if (hit) {
        sendPrecompressed(req, res, hit, 'private, no-cache');
        return;
      }
    }

    const currentSettings = ctx.settings.get();
    const payload = {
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
      debridStatus: debrid.status(),
      homeRows: normalizeHomeRows(currentSettings.homeRows),
      autoPlayProfile: currentSettings.autoPlayProfile ?? defaultAutoPlayProfile(),
      platforms: platformsForCountry(country),
      hero: shared.hero,
      catalogs: shared.catalogs,
      aioRows: shared.aioRows,
      sportEvents: shared.sportEvents,
      sportChannels: readSportsChannels(country),
      studioBrands: shared.studioBrands,
      kidsBrands: shared.kidsBrands,
      sites: shared.sites
    };
    const entry = homeResponseCache.set(homeKey, payload, { rev: homeRev });
    sendPrecompressed(req, res, entry, 'private, no-cache');
  }));

  r.post('/api/auth/verify', (req, res) => {
    const expected = getAccessPin(ctx.settings);
    if (!expected) { res.json({ ok: true }); return; }
    const ip = clientIpOf(req);
    const rl = pinLimiter.check(ip);
    if (!rl.allowed) {
      res.setHeader('Retry-After', String(rl.retryAfterSec));
      res.status(429).json({ ok: false, error: 'Too many invalid PIN attempts', retryAfterSec: rl.retryAfterSec });
      return;
    }
    const ok = pinMatches(expected, String((req.body as { pin?: string })?.pin ?? ''));
    if (ok) {
      pinLimiter.recordSuccess(ip);
      res.json({ ok: true });
      return;
    }
    const failOut = pinLimiter.recordFailure(ip);
    if (failOut.locked) {
      res.setHeader('Retry-After', String(failOut.retryAfterSec));
      res.status(429).json({ ok: false, error: 'Too many invalid PIN attempts', retryAfterSec: failOut.retryAfterSec });
      return;
    }
    res.json({ ok: false });
  });

  const ALLOWED_SETTINGS_KEYS = new Set<string>([
    'adblock', 'proxyUrl', 'warpCli', 'opensubtitlesKey', 'subdlKey', 'subsourceKey', 'subtitleAddon', 'subtitleAddons',
    'streamAddons', 'nuvioPlugins', 'omdbKey', 'aioUrl', 'preferredLanguage', 'introAutoskip', 'introWindowStart',
    'introWindowEnd', 'showAdult', 'hideOffline', 'downloadConnections', 'downloadsFolder', 'autoSubs',
    'autoSubsLang', 'smoothVideo', 'warpBrowser', 'maxQuality', 'siteRules', 'traktClientId',
    'traktClientSecret', 'anilistClientId', 'malClientId', 'simklClientId', 'mdblistKey', 'mdblistLists',
    'catalogAddons', 'warpDns', 'eventsOffered', 'accessPin', 'loadingStyle', 'showAddressBar',
    'cursorMode', 'cursorLook', 'cursorSize', 'swipeControls', 'autoPip', 'audioLanguage',
    'defaultVolumeBoost', 'defaultDialogBoost', 'sitePlays', 'siteOrder', 'smartAutoPlay',
    'raceConcurrency', 'titleSources', 'theme', 'accent', 'uiDensity', 'reducedMotion',
    'debrid', 'autoPlayProfile', 'homeRows'
  ]);
  let catalogAddonsCache: { at: number; key: string; data: import('./nuvio-features').StremioCatalogRef[]; search: import('./nuvio-features').StremioCatalogRef[] } | null = null;
  let calendarCache: { at: number; profileId: string; data: import('@easyplay/core').CalendarEpisode[] } | null = null;
  const probedCatalogAddons = new Set<string>();

  r.get('/api/settings', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json(publicSettings(ctx.settings.get()));
  });
  r.post('/api/settings', wrap(async (req, res) => {
    const rawPatch = bodyObj<Record<string, unknown>>(req);
    const patch: Partial<AppSettings> = {};
    for (const [k, v] of Object.entries(rawPatch)) {
      if (ALLOWED_SETTINGS_KEYS.has(k)) (patch as Record<string, unknown>)[k] = v;
    }
    const cur = ctx.settings.get();
    const next: AppSettings = { ...cur, ...patch, port: cur.port };
    const curRec = cur as unknown as Record<string, unknown>;
    const nextRec = next as unknown as Record<string, unknown>;
    for (const key of SECRET_SETTINGS_KEYS) {
      if (Object.prototype.hasOwnProperty.call(patch, key)) {
        const incoming = (patch as Record<string, unknown>)[key];
        if (incoming === null || incoming === undefined || (typeof incoming === 'string' && !incoming.trim())) {
          delete nextRec[key];
        } else if (typeof incoming === 'string' && isMaskedDebridKey(incoming)) {
          nextRec[key] = curRec[key];
        }
      }
    }
    if (typeof patch.proxyUrl === 'string') {
      next.proxyUrl = restoreMaskedProxyUrl(patch.proxyUrl, cur.proxyUrl);
    }
    if (patch.siteRules !== undefined) {
      next.siteRules = sanitizeSafeRecord(patch.siteRules, MAX_SITE_RULES_ENTRIES) ?? cur.siteRules;
    }
    if (patch.sitePlays !== undefined) {
      next.sitePlays = sanitizeSafeRecord(patch.sitePlays, MAX_SITE_PLAYS_ENTRIES) ?? cur.sitePlays;
    }
    if (patch.titleSources !== undefined) {
      next.titleSources = sanitizeSafeRecord(patch.titleSources, 500) ?? cur.titleSources;
    }
    if (patch.debrid !== undefined) {
      next.debrid = mergeDebridSettings(cur.debrid, patch.debrid);
    }
    if (patch.autoPlayProfile !== undefined) {
      next.autoPlayProfile = normalizeAutoPlayProfile(cur.autoPlayProfile, patch.autoPlayProfile);
    }
    if (patch.homeRows !== undefined) {
      next.homeRows = normalizeHomeRows(Array.isArray(patch.homeRows) ? (patch.homeRows as HomeRowConfig[]) : undefined);
    }
    if (ctx.profiles?.list().active.kids) next.showAdult = false;
    if (patch.accessPin !== undefined && !String(next.accessPin ?? '').trim()) delete next.accessPin;
    ctx.settings.set(next);
    if (patch.debrid !== undefined) debrid.invalidateCache();
    if (patch.downloadConnections !== undefined) ctx.downloads.connections = Math.max(1, Math.min(8, Number(patch.downloadConnections) || 4));
    if (patch.warpDns !== undefined) ctx.warp.dns = String(patch.warpDns ?? '');
    if (patch.downloadsFolder !== undefined) ctx.downloads.downloadsFolder = String(patch.downloadsFolder ?? '');
    if (patch.aioUrl !== undefined) { ctx.catalog.clearMemo(); homeCache.clear(); }
    if (patch.mdblistKey !== undefined) ctx.mdblist?.clearCache();
    if (patch.catalogAddons !== undefined) catalogAddonsCache = null;
    if (patch.nuvioPlugins !== undefined) ctx.nuvioPlugins?.clearCache();
    if (patch.proxyUrl !== undefined || patch.warpCli !== undefined || patch.warpBrowser !== undefined) await notifyWarpChanged();
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ...publicSettings(next), restartRequired: false });
  }));

  /* ---- Debrid cloud & instant unrestrict ---- */

  r.get('/api/debrid/status', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: true, providers: debrid.status() });
  });

  r.post('/api/debrid/test', wrap(async (req, res) => {
    const b = bodyObj<{ provider?: unknown; apiKey?: unknown }>(req);
    if (!isDebridProvider(b.provider)) fail(400, 'valid debrid provider required (realdebrid|torbox|alldebrid|premiumize)');
    const rawKey = typeof b.apiKey === 'string' ? b.apiKey.trim() : '';
    const key =
      rawKey && !isMaskedDebridKey(rawKey)
        ? rawKey
        : String(ctx.settings.get().debrid?.[b.provider]?.apiKey ?? '').trim();
    if (!key) fail(400, 'apiKey required');
    res.setHeader('Cache-Control', 'no-store');
    res.json(await debrid.testAccount(b.provider, key));
  }));

  r.get('/api/debrid/cloud', wrap(async (req, res) => {
    const rawProv = String(req.query.provider ?? '').trim();
    let provider: DebridProvider | undefined;
    if (rawProv) {
      if (!isDebridProvider(rawProv)) fail(400, 'invalid debrid provider');
      provider = rawProv;
    }
    const forceRefresh = req.query.refresh === '1' || req.query.refresh === 'true';
    const items = await debrid.listCloud(provider, forceRefresh);
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: true, items, providers: debrid.status() });
  }));

  r.post('/api/debrid/unrestrict', wrap(async (req, res) => {
    const b = bodyObj<{ provider?: unknown; link?: unknown }>(req);
    if (!isDebridProvider(b.provider)) fail(400, 'valid debrid provider required');
    const link = typeof b.link === 'string' ? b.link.trim() : '';
    if (!link) fail(400, 'link required');
    const allowLoopback = allowLoopbackProxy(req);
    try {
      const unlocked = await debrid.unrestrictUrl(b.provider, link, { allowLoopback });
      void proxy.prewarmStream(unlocked.url, undefined, getAccessPin(ctx.settings), { allowLoopback }).catch(() => undefined);
      res.setHeader('Cache-Control', 'no-store');
      res.json({ ok: true, ...unlocked });
    } catch (err) {
      if (err instanceof SsrfError) throw err;
      const msg = (err as Error)?.message || 'Debrid unrestrict failed';
      if (/not configured|required|unsupported/i.test(msg)) fail(400, msg);
      fail(502, msg);
    }
  }));

  r.get('/api/debrid/match', wrap(async (req, res) => {
    const title = String(req.query.title ?? '').trim();
    if (!title) fail(400, 'title required');
    const rawSeason = String(req.query.season ?? '').trim();
    const rawEpisode = String(req.query.episode ?? '').trim();
    const season = rawSeason ? Number(rawSeason) : undefined;
    const episode = rawEpisode ? Number(rawEpisode) : undefined;
    const items = await debrid.resolveForTitle(
      title,
      season !== undefined && Number.isFinite(season) ? season : undefined,
      episode !== undefined && Number.isFinite(episode) ? episode : undefined
    );
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: true, items });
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
    const allowLoopback = allowLoopbackProxy(req);
    if (url) assertAllowedProxyTarget(req, url);
    const targets = [...(url ? [url] : []), ...(preset === 'easyplay' || preset === 'default' || !url ? [EASYPLAY_INDEX_URL, EASYPLAY_SITES_URL] : [])];
    const existing = new Set(ctx.sources.get().map((s) => `${s.name}|${new URL(s.url).hostname}`));
    let imported = 0;
    for (const target of targets) {
      try {
        const text = (await fetchBuffer(target, { dispatcher: ctx.dispatcher, allowLoopback })).body.toString('utf8');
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
    const allowLoopback = allowLoopbackProxy(req);
    assertAllowedProxyTarget(req, url);
    const idx = JSON.parse((await fetchBuffer(url, { dispatcher: ctx.dispatcher, timeoutMs: 20000, allowLoopback })).body.toString('utf8')) as {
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

  const nuvioSvc = ctx.nuvioPlugins ?? new NuvioPluginService({ dispatcher: ctx.dispatcher });

  r.post('/api/sources/import-bundle', wrap(async (req, res) => {
    const rawUrl = String(bodyObj<{ url?: string }>(req).url ?? '').trim();
    const target = normalizeNuvioPluginUrl(rawUrl);
    if (!/^https?:\/\//i.test(target)) fail(400, 'Enter a valid http(s)://, stremio://, or nuvio:// URL');
    const allowLoopback = allowLoopbackProxy(req);
    const topBlocked = isBlockedProxyTarget(target, { allowLoopback });
    if (topBlocked) fail(403, `blocked target URL: ${topBlocked}`);

    const added = {
      streamAddons: 0,
      catalogAddons: 0,
      subtitleAddons: 0,
      nuvioPlugins: 0,
      aio: false,
      subtitleAddon: false,
      playlists: 0,
      indexes: 0
    };
    const notes: string[] = [];

    const addStreamAddon = (u: string): void => {
      const root = normalizeStreamAddonUrl(u);
      if (!/^https?:\/\//i.test(root)) return;
      const cur = Array.isArray(ctx.settings.get().streamAddons) ? [...ctx.settings.get().streamAddons!] : [];
      if (!cur.includes(root) && cur.length < 24) {
        ctx.settings.update((s) => { s.streamAddons = [...cur, root]; });
        added.streamAddons += 1;
      }
    };
    const addCatalogAddon = (u: string, name: string): void => {
      const root = normalizeStreamAddonUrl(u);
      if (!/^https?:\/\//i.test(root)) return;
      const cur = Array.isArray(ctx.settings.get().catalogAddons) ? [...ctx.settings.get().catalogAddons!] : [];
      if (!cur.some((a) => normalizeStreamAddonUrl(a.url) === root) && cur.length < 16) {
        ctx.settings.update((s) => { s.catalogAddons = [...cur, { url: root, name: name || hostOf(root, 'Catalog Addon'), enabled: true }]; });
        catalogAddonsCache = null;
        added.catalogAddons += 1;
      }
    };
    const addSubtitleAddon = (u: string): void => {
      const root = normalizeStreamAddonUrl(u);
      if (!/^https?:\/\//i.test(root)) return;
      const manifestUrl = `${root}/manifest.json`;
      const curList = Array.isArray(ctx.settings.get().subtitleAddons) ? [...ctx.settings.get().subtitleAddons!] : [];
      const legacy = ctx.settings.get().subtitleAddon?.trim();
      if (legacy && !curList.some((x) => normalizeStreamAddonUrl(x) === normalizeStreamAddonUrl(legacy))) {
        curList.unshift(legacy);
      }
      if (!curList.some((x) => normalizeStreamAddonUrl(x) === root) && curList.length < 8) {
        curList.push(manifestUrl);
        ctx.settings.update((s) => {
          s.subtitleAddons = curList;
          if (!s.subtitleAddon) s.subtitleAddon = manifestUrl;
        });
        added.subtitleAddons += 1;
        added.subtitleAddon = true;
      }
    };
    const addNuvioPlugin = (probe: { kind?: 'repo' | 'script'; name?: string; url?: string; scrapers?: NuvioPluginConfig['scrapers'] }): void => {
      if (!probe.url || !probe.scrapers?.length) return;
      const cur = Array.isArray(ctx.settings.get().nuvioPlugins) ? [...ctx.settings.get().nuvioPlugins!] : [];
      const idx = cur.findIndex((p) => p.url === probe.url);
      if (idx >= 0) {
        const prevMap = new Map(cur[idx].scrapers.map((s) => [s.url, s.enabled]));
        cur[idx] = {
          ...cur[idx],
          name: probe.name || cur[idx].name,
          scrapers: probe.scrapers.map((s) => ({ ...s, enabled: prevMap.has(s.url) ? prevMap.get(s.url)! : s.enabled })),
          updatedAt: new Date().toISOString()
        };
        ctx.settings.update((s) => { s.nuvioPlugins = cur; });
        nuvioSvc.clearCache();
        return;
      }
      if (cur.length >= 12) return;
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
      added.nuvioPlugins += 1;
    };
    const addM3uPlaylist = async (name: string, plUrl: string, kind: IptvPlaylist['kind'] = 'm3u', epgUrl?: string): Promise<void> => {
      if (!/^https?:\/\//i.test(plUrl)) return;
      if (isBlockedProxyTarget(plUrl, { allowLoopback })) return;
      const safeEpg = epgUrl && !isBlockedProxyTarget(epgUrl, { allowLoopback }) ? epgUrl : undefined;
      if (ctx.playlists.get().some((p) => p.url === plUrl)) return;
      const pl: IptvPlaylist = {
        id: `iptv-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        name: name || hostOf(plUrl, 'IPTV Playlist'), kind, url: plUrl, epgUrl: safeEpg, enabled: true, updatedAt: new Date().toISOString()
      };
      ctx.playlists.update((list) => list.push(pl));
      added.playlists += 1;
      await refreshOnePlaylist(pl, allowLoopback).catch(() => undefined);
    };

    // GitHub repo shorthand (https://github.com/user/repo) or direct .js Nuvio scraper URL
    if (/^https?:\/\/github\.com\/[^/\s]+\/[^/\s#?]+(?:\.git)?\/?$/i.test(target) || /\.m?js(\?|#|$)/i.test(target)) {
      const probe = await nuvioSvc.probePluginUrl(target, { allowLoopback });
      if (!probe.ok || !probe.scrapers?.length) {
        fail(400, probe.error || 'Could not import Nuvio plugin from that URL');
      }
      addNuvioPlugin(probe);
      res.json({
        ok: true,
        summary: `Nuvio plugin: ${probe.name} (${probe.scrapers.length} scraper${probe.scrapers.length === 1 ? '' : 's'})`,
        added
      });
      return;
    }

    const fetched = await fetchBuffer(target, { dispatcher: ctx.dispatcher, timeoutMs: 20000, allowLoopback });
    if (fetched.status >= 400 || !fetched.body.length) fail(502, `URL returned HTTP ${fetched.status}`);
    const text = fetched.body.toString('utf8').trim();

    if (/^#EXTM3U/i.test(text) || /\.m3u8?(\?|$)/i.test(target)) {
      await addM3uPlaylist(hostOf(target, 'IPTV Playlist'), target);
      res.json({ ok: true, summary: added.playlists ? 'Added IPTV playlist' : 'IPTV playlist already added', added });
      return;
    }

    // Raw JS scraper served without a .js extension
    if (!text.startsWith('{') && !text.startsWith('[') && /\bgetStreams\b/.test(text)) {
      const probe = await nuvioSvc.probePluginUrl(target, { allowLoopback });
      if (probe.ok && probe.scrapers?.length) {
        addNuvioPlugin(probe);
        res.json({ ok: true, summary: `Nuvio plugin: ${probe.name} (1 scraper)`, added });
        return;
      }
    }

    let obj: Record<string, unknown>;
    try {
      const parsed = JSON.parse(text);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) fail(400, 'URL must point to a Stremio/Nuvio manifest.json, JS scraper, index.json, M3U, or bundle JSON');
      obj = parsed as Record<string, unknown>;
    } catch (err) {
      if (err instanceof HttpError) throw err;
      fail(400, 'URL did not return valid JSON, a Nuvio JS scraper, or an M3U playlist');
    }

    // 0. Nuvio JS Scraper Repository manifest (scrapers[] / providers[])
    if (isNuvioPluginManifestObject(obj)) {
      const probe = await nuvioSvc.probePluginUrl(target, { allowLoopback });
      if (!probe.ok || !probe.scrapers?.length) fail(400, probe.error || 'Nuvio manifest contains no valid scrapers');
      addNuvioPlugin(probe);
      res.json({
        ok: true,
        summary: `Nuvio plugin repo: ${probe.name} (${probe.scrapers.length} scraper${probe.scrapers.length === 1 ? '' : 's'})`,
        added
      });
      return;
    }

    // 1. Stremio / Nuvio HTTP / AIOMetadata addon manifest (imports ALL advertised resources in 1 click)
    if (Array.isArray(obj.resources)) {
      const hasRes = (n: string) => (obj.resources as unknown[]).some((x) => x === n || (x && typeof x === 'object' && (x as { name?: unknown }).name === n));
      const addonName = typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim() : hostOf(target, 'Addon');
      const root = normalizeStreamAddonUrl(target);
      if (hasRes('stream')) { addStreamAddon(root); notes.push(`Stream addon: ${addonName}`); }
      if (hasRes('meta') && (!ctx.settings.get().aioUrl || !hasRes('stream'))) {
        ctx.settings.update((s) => { s.aioUrl = root; });
        ctx.catalog.clearMemo();
        added.aio = true;
        notes.push(`AIOMetadata: ${addonName}`);
      }
      if (hasRes('catalog') && (!hasRes('meta') || hasRes('stream'))) {
        addCatalogAddon(root, addonName);
        notes.push(`Catalog addon: ${addonName}`);
      }
      if (hasRes('subtitles')) {
        addSubtitleAddon(root);
        notes.push(`Subtitle addon: ${addonName}`);
      }
      if (!notes.length) fail(400, `${addonName} does not advertise stream, catalog, meta, or subtitle resources`);
      res.json({ ok: true, summary: notes.join(' · '), added });
      return;
    }

    // 2. easyPLAY multi-addon config bundle ({ streamAddons, aioUrl, subtitleAddon, subtitleAddons, catalogAddons, nuvioPlugins, playlists, indexes })
    const isBundle = ['streamAddons', 'aioUrl', 'subtitleAddon', 'subtitleAddons', 'catalogAddons', 'nuvioPlugins', 'playlists', 'indexes'].some((k) => k in obj);
    if (isBundle) {
      if (Array.isArray(obj.streamAddons)) for (const u of obj.streamAddons) if (typeof u === 'string') addStreamAddon(u);
      if (typeof obj.aioUrl === 'string' && obj.aioUrl.trim() && !isBlockedProxyTarget(obj.aioUrl.trim().replace(/^(?:stremio|nuvio):\/\//i, 'https://'), { allowLoopback })) {
        const check = await ctx.catalog.aio.validate(obj.aioUrl.trim(), { allowLoopback });
        if (check.ok && check.cleanUrl) {
          ctx.settings.update((s) => { s.aioUrl = check.cleanUrl; });
          ctx.catalog.clearMemo();
          added.aio = true;
        }
      }
      if (typeof obj.subtitleAddon === 'string' && /^(?:https?|stremio|nuvio):\/\//i.test(obj.subtitleAddon.trim())) {
        const subUrl = obj.subtitleAddon.trim().replace(/^(?:stremio|nuvio):\/\//i, 'https://');
        if (!isBlockedProxyTarget(subUrl, { allowLoopback })) {
          ctx.settings.update((s) => { s.subtitleAddon = subUrl; });
          addSubtitleAddon(subUrl);
          added.subtitleAddon = true;
        }
      }
      if (Array.isArray(obj.subtitleAddons)) {
        for (const u of obj.subtitleAddons) {
          if (typeof u === 'string' && !isBlockedProxyTarget(normalizeStreamAddonUrl(u), { allowLoopback })) addSubtitleAddon(u);
        }
      }
      if (Array.isArray(obj.catalogAddons)) {
        for (const c of obj.catalogAddons) {
          const u = typeof c === 'string' ? c : (c && typeof c === 'object' ? String((c as { url?: unknown }).url ?? '') : '');
          const n = c && typeof c === 'object' ? String((c as { name?: unknown }).name ?? '') : '';
          if (u && !isBlockedProxyTarget(normalizeStreamAddonUrl(u), { allowLoopback })) addCatalogAddon(u, n);
        }
      }
      if (Array.isArray(obj.nuvioPlugins)) {
        for (const np of obj.nuvioPlugins) {
          const u = typeof np === 'string' ? np : (np && typeof np === 'object' ? String((np as { url?: unknown }).url ?? '') : '');
          if (!u) continue;
          const pr = await nuvioSvc.probePluginUrl(u, { allowLoopback }).catch(() => null);
          if (pr?.ok) addNuvioPlugin(pr);
        }
      }
      if (Array.isArray(obj.playlists)) {
        for (const p of obj.playlists as Array<Record<string, unknown>>) {
          if (p && typeof p.url === 'string') await addM3uPlaylist(String(p.name ?? ''), p.url, 'm3u', typeof p.epgUrl === 'string' ? p.epgUrl : undefined);
        }
      }
      if (Array.isArray(obj.indexes)) {
        for (const u of obj.indexes) {
          if (typeof u !== 'string' || !/^https?:\/\//i.test(u.trim())) continue;
          if (isBlockedProxyTarget(u.trim(), { allowLoopback })) continue;
          try {
            const idx = await ctx.indexes.add(u.trim(), { allowLoopback });
            const defs = idx.sources.filter((s) => !s.adult && (s.isDefault === true || s.default === true));
            for (const e of defs.length ? defs : idx.sources.filter((s) => !s.adult)) addIndexEntry(e);
            added.indexes += 1;
          } catch { /* skip bad index in bundle */ }
        }
      }
      if (added.streamAddons) notes.push(`${added.streamAddons} stream addon${added.streamAddons === 1 ? '' : 's'}`);
      if (added.catalogAddons) notes.push(`${added.catalogAddons} catalog addon${added.catalogAddons === 1 ? '' : 's'}`);
      if (added.nuvioPlugins) notes.push(`${added.nuvioPlugins} Nuvio plugin${added.nuvioPlugins === 1 ? '' : 's'}`);
      if (added.aio) notes.push('AIOMetadata');
      if (added.subtitleAddons || added.subtitleAddon) notes.push('subtitle addon');
      if (added.playlists) notes.push(`${added.playlists} IPTV playlist${added.playlists === 1 ? '' : 's'}`);
      if (added.indexes) notes.push(`${added.indexes} source index${added.indexes === 1 ? '' : 'es'}`);
      res.json({ ok: true, summary: notes.length ? `Imported ${notes.join(', ')}` : 'Everything in this bundle was already configured', added });
      return;
    }

    // 3. Standard source index (index.json with sources[])
    if (Array.isArray(obj.sources)) {
      const idx = await ctx.indexes.add(target, { allowLoopback });
      const defs = idx.sources.filter((s) => !s.adult && (s.isDefault === true || s.default === true));
      let enabledCount = 0;
      for (const e of defs.length ? defs : idx.sources.filter((s) => !s.adult)) if (addIndexEntry(e)) enabledCount += 1;
      added.indexes = 1;
      if (enabledCount > 0) { ctx.events.clear(); ctx.catalog.clearDeeplinks(); }
      res.json({ ok: true, summary: `${idx.name}: ${enabledCount || idx.sources.length} sources added`, added });
      return;
    }

    fail(400, 'Unrecognized JSON format — expected a Stremio manifest, easyPLAY bundle, or source index');
  }));

  r.post('/api/extract', wrap(async (req, res) => {
    const { pageUrl } = bodyObj<{ pageUrl?: string }>(req);
    if (!pageUrl || !/^https?:\/\//i.test(pageUrl)) fail(400, 'pageUrl required');
    assertAllowedProxyTarget(req, pageUrl);
    res.json(await extractFromPage(pageUrl, {
      adblock: ctx.settings.get().adblock, dispatcher: ctx.dispatcher, log: ctx.log,
      blocked: (host) => ctx.blocklist.blocked(host),
      allowLoopback: allowLoopbackProxy(req)
    }));
  }));
  r.post('/api/extract/resolve', wrap(async (req, res) => {
    const { streamUrl } = bodyObj<{ streamUrl?: string }>(req);
    if (!streamUrl) fail(400, 'streamUrl required');
    const type = detectStreamType(streamUrl);
    if (type === 'hls' && /^https?:\/\//i.test(streamUrl)) {
      assertAllowedProxyTarget(req, streamUrl);
      try {
        const variants = parseHlsMaster((await fetchBuffer(streamUrl, { dispatcher: ctx.dispatcher, allowLoopback: allowLoopbackProxy(req) })).body.toString('utf8'), streamUrl);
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
    const rawIdxUrl = String(body.url ?? '').trim();
    if (rawIdxUrl) assertAllowedProxyTarget(req, rawIdxUrl);
    let added: SourceIndex;
    try {
      added = await ctx.indexes.add(rawIdxUrl, { allowLoopback: allowLoopbackProxy(req) });
    } catch (err) {
      if (err instanceof SsrfError) throw err;
      fail(400, (err as Error).message);
    }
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
        void ctx.events.refresh(true, { allowLoopback: allowLoopbackProxy(req) }).catch(() => undefined);
      }
    }
    ctx.offerEvents?.();
    res.status(201).json({ ...publicIndex(added), ...(body.enableDefaults ? { enabledCount } : {}) });
  }));
  r.delete('/api/indexes/:id', (req, res) => res.status(ctx.indexes.remove(req.params.id) ? 204 : 404).end());
  r.post('/api/indexes/:id/refresh', wrap(async (req, res) => {
    ctx.catalog.clearFailedCache();
    ctx.catalog.clearMemo();
    const index = await ctx.indexes.refresh(req.params.id, { allowLoopback: allowLoopbackProxy(req) });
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
  r.put('/api/resume/:key', wrap((req, res) => {
    const key = req.params.key;
    if (!isSafeKey(key)) fail(400, 'invalid resume key');
    const e = req.body as ResumeEntry;
    ctx.resume.update((map) => {
      map[key] = { key, url: e.url, title: e.title ?? key, site: e.site, position: Number(e.position) || 0, duration: Number(e.duration) || 0, updatedAt: new Date().toISOString() };
      const keys = Object.keys(map);
      if (keys.length > MAX_RESUME_ENTRIES) {
        keys
          .sort((a, b) => (map[a]?.updatedAt ?? '').localeCompare(map[b]?.updatedAt ?? ''))
          .slice(0, keys.length - MAX_RESUME_ENTRIES)
          .forEach((old) => { if (old !== key) delete map[old]; });
      }
    });
    ctx.broadcast('resume', ctx.resume.get()[key]);
    res.status(204).end();
  }));
  r.delete('/api/resume/:key', (req, res) => {
    if (!isSafeKey(req.params.key)) { res.status(400).json({ error: 'invalid resume key' }); return; }
    ctx.resume.update((map) => delete map[req.params.key]);
    res.status(204).end();
  });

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
    if (!key || !isSafeKey(key) || start === undefined || end === undefined) fail(400, 'valid key, start, end required');
    ctx.intros.update((map) => {
      map[key] = { start: Number(start), end: Number(end) };
      const keys = Object.keys(map);
      if (keys.length > MAX_INTRO_ENTRIES) {
        for (const old of keys.slice(0, keys.length - MAX_INTRO_ENTRIES)) {
          if (old !== key) delete map[old];
        }
      }
    });
    res.status(204).end();
  }));
  r.delete('/api/intros/:key', (req, res) => {
    if (!isSafeKey(req.params.key)) { res.status(400).json({ error: 'invalid intro key' }); return; }
    ctx.intros.update((map) => delete map[req.params.key]);
    res.status(204).end();
  });

  /* ---- IPTV ---- */

  r.get('/api/iptv/playlists', (_req, res) => res.json(ctx.playlists.get()));
  r.post('/api/iptv/playlists', wrap(async (req, res) => {
    const b = req.body as Partial<IptvPlaylist>;
    if (!b.name || !b.kind) fail(400, 'name and kind required');
    if (b.kind !== 'stalker' && !b.url) fail(400, 'url required');
    if (b.url) assertAllowedProxyTarget(req, String(b.url));
    if (b.epgUrl) assertAllowedProxyTarget(req, String(b.epgUrl));
    let validatedMac = b.mac;
    if (b.kind === 'stalker') {
      try {
        validatedMac = validateStalkerMac(b.mac);
      } catch (err) {
        fail(400, (err as Error).message);
      }
    }
    const allowLoopback = allowLoopbackProxy(req);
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
      username: b.username, password: b.password, mac: validatedMac, enabled: true, updatedAt: new Date().toISOString()
    };
    ctx.playlists.update((list) => list.push(playlist));
    try {
      const count = await refreshOnePlaylist(playlist, allowLoopback);
      res.status(201).json({ ...playlist, channelCount: count });
    } catch (err) {
      res.status(201).json({ ...playlist, error: (err as Error).message });
    }
  }));
  r.post('/api/iptv/refresh-all', wrap(async (req, res) => {
    const allowLoopback = allowLoopbackProxy(req);
    const due = ctx.playlists.get().filter((p) => p.kind === 'm3u' && p.url);
    const results = await Promise.allSettled(due.map((pl) => refreshOnePlaylist(pl, allowLoopback)));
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
    if (playlist.url) assertAllowedProxyTarget(req, playlist.url);
    if (playlist.epgUrl) assertAllowedProxyTarget(req, playlist.epgUrl);
    const channelCount = playlist.kind === 'stream'
      ? ctx.iptv.channelsFor(playlist.id).length
      : await refreshOnePlaylist(playlist, allowLoopbackProxy(req));
    res.json({ ok: true, channelCount });
  }));
  r.delete('/api/iptv/playlists/:id', (req, res) => {
    ctx.playlists.set(ctx.playlists.get().filter((p) => p.id !== req.params.id));
    ctx.iptv.clearPlaylist(req.params.id);
    persistIptv(ctx);
    res.status(204).end();
  });

  const queryIptvChannelsPayload = (params: {
    playlistId?: string;
    q?: string;
    group?: string;
    language?: string;
    country?: string;
    show?: string;
    limit?: number;
    offset?: number;
  }) => {
    const playlistId = String(params.playlistId ?? '');
    const qRaw = String(params.q ?? '').trim();
    const q = qRaw.toLowerCase();
    const group = String(params.group ?? '').trim();
    const language = String(params.language ?? '').trim();
    const country = String(params.country ?? '').trim();
    const show = String(params.show ?? '').trim();
    const rawLimit = Number(params.limit ?? 500);
    const limit = Math.max(1, Math.min(Number.isFinite(rawLimit) && rawLimit > 0 ? Math.floor(rawLimit) : 500, 20000));
    const rawOffset = Number(params.offset ?? 0);
    const offset = Number.isFinite(rawOffset) && rawOffset > 0 ? Math.floor(rawOffset) : 0;
    const check = ctx.health.progress();
    const hideOffline = ctx.settings.get().hideOffline !== false;
    const healthMode: 0 | 1 | 2 | 3 =
      show === 'offline' ? 3 : show === 'working' ? 2 : (hideOffline && show !== 'all') ? 1 : 0;

    if (typeof ctx.iptv.queryChannels === 'function') {
      const fast = ctx.iptv.queryChannels(playlistId, {
        q: qRaw,
        group,
        language,
        country,
        offset,
        limit,
        healthMode,
        healthMaskFor: (_pid, chs) => ctx.health.buildMask(chs)
      });
      return {
        groups: fast.groups,
        languages: fast.languages,
        countries: fast.countries,
        channels: fast.channels,
        total: fast.total,
        hidden: fast.hidden ?? 0,
        workingCount: fast.workingCount ?? 0,
        check
      };
    }

    let channels = (playlistId ? ctx.iptv.channelsFor(playlistId) : ctx.iptv.allChannels()).map((c) => ({
      ...c, group: mergeIptvCategories(c.group || 'Other')
    }));
    const rawGroups = new Set<string>();
    for (const c of channels) for (const part of c.group.split(';')) { const g = part.trim(); if (g) rawGroups.add(g); }
    const groups = sortIptvCategories([...rawGroups]);
    const languages = [...new Set(channels.map((c) => c.language).filter(Boolean))].sort() as string[];
    const countries = [...new Set(channels.map((c) => c.country).filter(Boolean))].sort() as string[];
    if (q) channels = channels.filter((c) => c.name.toLowerCase().includes(q));
    if (group) channels = channels.filter((c) => c.group.split(';').some((p) => p.trim() === group));
    if (language) channels = channels.filter((c) => c.language === language);
    if (country) {
      const countryLower = country.toLowerCase();
      channels = channels.filter((c) => (c.country ?? '').toLowerCase() === countryLower);
    }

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
    return { groups, languages, countries, channels: visible.slice(offset, offset + limit), total: visible.length, hidden, workingCount, check };
  };

  r.get('/api/iptv/channels', (req, res) => {
    res.json(queryIptvChannelsPayload({
      playlistId: String(req.query.playlistId ?? ''),
      q: String(req.query.q ?? ''),
      group: String(req.query.group ?? ''),
      language: String(req.query.language ?? ''),
      country: String(req.query.country ?? ''),
      show: String(req.query.show ?? ''),
      limit: req.query.limit !== undefined ? Number(req.query.limit) : undefined,
      offset: req.query.offset !== undefined ? Number(req.query.offset) : undefined
    }));
  });
  r.get('/api/iptv/:id/channels', (req, res) => {
    res.json(queryIptvChannelsPayload({
      playlistId: String(req.params.id ?? ''),
      q: String(req.query.q ?? ''),
      group: String(req.query.group ?? ''),
      language: String(req.query.language ?? ''),
      country: String(req.query.country ?? ''),
      show: String(req.query.show ?? ''),
      limit: req.query.limit !== undefined ? Number(req.query.limit) : undefined,
      offset: req.query.offset !== undefined ? Number(req.query.offset) : undefined
    }));
  });
  r.post('/api/iptv/channels/query', (req, res) => {
    const b = bodyObj<{ playlistId?: string; q?: string; group?: string; language?: string; country?: string; show?: string; limit?: number; offset?: number }>(req);
    res.json(queryIptvChannelsPayload({
      playlistId: b.playlistId,
      q: b.q,
      group: b.group,
      language: b.language,
      country: b.country,
      show: b.show,
      limit: b.limit,
      offset: b.offset
    }));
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
    void ctx.health.check(channels, kinds, { allowLoopback: allowLoopbackProxy(req) }).catch(() => undefined);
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
  r.get('/api/iptv/:id/epg/grid', (req, res) => {
    const playlistId = String(req.params.id ?? '');
    const now = Date.now();
    const rawStart = Number(req.query.start);
    const start = Number.isFinite(rawStart) && rawStart > 0 ? Math.floor(rawStart) : now - 3600_000;
    const rawEnd = Number(req.query.end);
    const end = Number.isFinite(rawEnd) && rawEnd > start ? Math.floor(rawEnd) : start + 6 * 3600_000;
    const limit = Math.max(1, Math.min(500, Number(req.query.limit ?? 100) || 100));
    const channelsParam = String(req.query.channels ?? '').trim();

    const plChannels = ctx.iptv.channelsFor(playlistId);
    const byId = new Map<string, IptvChannel>();
    for (const ch of plChannels) byId.set(ch.id, ch);

    const reqPairs: Array<{ outKey: string; epgKey: string }> = [];
    const seenOut = new Set<string>();
    if (channelsParam) {
      for (const rawTok of channelsParam.split(',')) {
        const tok = rawTok.trim();
        if (!tok || seenOut.has(tok)) continue;
        seenOut.add(tok);
        const ch = byId.get(tok);
        const epgKey = ch ? (ch.epgId || ch.epgName || tok) : tok;
        reqPairs.push({ outKey: tok, epgKey });
        if (reqPairs.length >= limit) break;
      }
    } else {
      for (const ch of plChannels) {
        const epgKey = ch.epgId || ch.epgName;
        if (!epgKey || seenOut.has(epgKey)) continue;
        seenOut.add(epgKey);
        reqPairs.push({ outKey: epgKey, epgKey });
        if (reqPairs.length >= limit) break;
      }
      if (!reqPairs.length) {
        for (const cid of ctx.iptv.epgChannelIds(playlistId, limit)) {
          if (!cid || seenOut.has(cid)) continue;
          seenOut.add(cid);
          reqPairs.push({ outKey: cid, epgKey: cid });
          if (reqPairs.length >= limit) break;
        }
      }
    }

    const uniqueLookup = [...new Set(reqPairs.map((p) => p.epgKey))];
    const rawGrid = ctx.iptv.epgWindow(playlistId, uniqueLookup, start, end);
    const grid: Record<string, EpgProgram[]> = {};
    for (const { outKey, epgKey } of reqPairs) {
      const matched = rawGrid[epgKey];
      if (matched && matched.length) grid[outKey] = matched;
    }
    res.json({ playlistId, start, end, grid });
  });
  r.get('/api/iptv/:id/epg/search', (req, res) => {
    const playlistId = String(req.params.id ?? '');
    const q = String(req.query.q ?? '').trim();
    const limit = Math.max(1, Math.min(100, Number(req.query.limit ?? 50) || 50));
    res.json(q ? ctx.iptv.epgSearch(playlistId, q, limit) : []);
  });
  r.get('/api/iptv/stalker-link', wrap(async (req, res) => {
    const playlistId = String(req.query.playlistId ?? '');
    const playlist = ctx.playlists.get().find((p) => p.id === playlistId);
    const channel = ctx.iptv.channelsFor(playlistId).find((c) => c.id === req.query.channelId);
    if (!playlist || playlist.kind !== 'stalker' || !channel) fail(404, 'stalker playlist/channel not found');
    if (playlist.url) assertAllowedProxyTarget(req, playlist.url);
    res.json({ url: await ctx.iptv.stalkerLink(playlist, channel.url, { allowLoopback: allowLoopbackProxy(req) }) });
  }));
  const findXtream = (id: string) => {
    const pl = ctx.playlists.get().find((p) => p.id === id);
    return pl && pl.kind === 'xtream' ? pl : fail(404, 'xtream playlist not found');
  };
  r.get('/api/iptv/xtream/:playlistId/series', wrap(async (req, res) => {
    const playlist = findXtream(req.params.playlistId);
    if (playlist.url) assertAllowedProxyTarget(req, playlist.url);
    res.json(await ctx.iptv.xtreamSeries(playlist, { allowLoopback: allowLoopbackProxy(req) }));
  }));
  r.get('/api/iptv/xtream/:playlistId/series/:seriesId', wrap(async (req, res) => {
    const playlist = findXtream(req.params.playlistId);
    if (playlist.url) assertAllowedProxyTarget(req, playlist.url);
    const info = (await ctx.iptv.xtreamSeriesInfo(playlist, req.params.seriesId, { allowLoopback: allowLoopbackProxy(req) })) as unknown as {
      episodes?: Record<string, Array<Record<string, unknown>>>;
    };
    const base = playlist.url!.replace(/\/+$/, '');
    const encUser = encodeURIComponent(playlist.username ?? '');
    const encPass = encodeURIComponent(playlist.password ?? '');
    const seasons: Record<string, Array<{ id: string; title: string; num: number; url: string }>> = {};
    for (const [season, eps] of Object.entries(info.episodes ?? {})) {
      seasons[season] = eps.map((e) => {
        const rawExt = String(e.container_extension ?? 'mp4').trim();
        const safeExt = /^[a-z0-9]{1,8}$/i.test(rawExt) ? rawExt : 'mp4';
        return {
          id: String(e.id),
          title: String(e.title ?? `Episode ${e.episode_num}`),
          num: Number(e.episode_num ?? 0),
          url: `${base}/series/${encUser}/${encPass}/${encodeURIComponent(String(e.id ?? ''))}.${safeExt}`
        };
      });
    }
    res.json({ seasons });
  }));

  /* ---- downloads ---- */

  r.get('/api/downloads', (_req, res) => res.json(ctx.downloads.list()));
  r.post('/api/downloads', wrap((req, res) => {
    const { url, title, type, year, quality } = bodyObj<{ url?: string; title?: string; type?: 'hls' | 'dash' | 'file'; year?: string; quality?: string }>(req);
    if (!url || !/^https?:\/\//i.test(url)) fail(400, 'url required');
    assertAllowedProxyTarget(req, url);
    const detected = detectStreamType(url);
    const t = type ?? (detected === 'hls' ? 'hls' : detected === 'dash' ? 'dash' : 'file');
    res.status(201).json(ctx.downloads.start(url, title ?? 'easyPLAY download', t, { year, quality, allowLoopback: allowLoopbackProxy(req) }));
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
  const subSearchCache = new Map<string, { at: number; items: import('@easyplay/core').SubtitleCandidate[] }>();
  const subSearchInflight = new Map<string, Promise<import('@easyplay/core').SubtitleCandidate[]>>();

  r.get('/api/subtitles/search', wrap(async (req, res) => {
    const s = ctx.settings.get();
    const imdb = req.query.imdb ? String(req.query.imdb) : undefined;
    const subAddonUrls = [
      ...new Set(
        [s.subtitleAddon, ...(Array.isArray(s.subtitleAddons) ? s.subtitleAddons : [])]
          .filter((u): u is string => typeof u === 'string' && u.trim().length > 0)
          .map((u) => normalizeStreamAddonUrl(u))
          .filter((u) => /^https?:\/\//i.test(u))
      )
    ].slice(0, 8);
    if (!s.opensubtitlesKey && !s.subdlKey && !s.subsourceKey && !subAddonUrls.length && !imdb) {
      fail(400, 'Open a title with an IMDb id, or add an OpenSubtitles / SubDL / Subsource key or subtitle addon in Settings → Player');
    }
    const opts = {
      query: req.query.query ? String(req.query.query) : undefined,
      imdbId: imdb,
      season: req.query.season ? Number(req.query.season) : undefined,
      episode: req.query.episode ? Number(req.query.episode) : undefined,
      languages: req.query.languages ? String(req.query.languages) : s.preferredLanguage,
      dispatcher: ctx.dispatcher
    };
    const allowLoopback = allowLoopbackProxy(req);
    const subType = req.query.season ? 'series' : 'movie';
    const cacheKey = `${imdb ?? ''}|${opts.query ?? ''}|${opts.season ?? ''}|${opts.episode ?? ''}|${opts.languages ?? ''}|${subAddonUrls.join(',')}|${Boolean(s.opensubtitlesKey)}|${Boolean(s.subdlKey)}|${Boolean(s.subsourceKey)}`;
    const cachedSubs = req.query.refresh === '1' ? undefined : subSearchCache.get(cacheKey);
    if (cachedSubs && Date.now() - cachedSubs.at < 10 * 60_000) {
      res.json(cachedSubs.items);
      return;
    }
    let job = req.query.refresh === '1' ? undefined : subSearchInflight.get(cacheKey);
    if (!job) {
      job = (async () => {
        // Launch keyless OpenSubtitles addon in parallel from t=0 when no API key is configured, and bound every provider to 3s.
        const [osDirect, osKeyless, tsdbResults, subdlResults, subsourceResults, addonBatches] = await Promise.all([
          s.opensubtitlesKey ? softBudget(searchSubtitles(s.opensubtitlesKey, opts).catch(() => []), 3200, []) : Promise.resolve([]),
          !s.opensubtitlesKey && imdb ? softBudget(searchOpenSubtitlesAddon(opts).catch(() => []), 3200, []) : Promise.resolve([]),
          imdb ? softBudget(searchTheSubtitleDb(opts).catch(() => []), 3200, []) : Promise.resolve([]),
          s.subdlKey ? softBudget(searchSubdl(s.subdlKey, opts).catch(() => []), 3200, []) : Promise.resolve([]),
          s.subsourceKey ? softBudget(searchSubsource(s.subsourceKey, opts).catch(() => []), 3200, []) : Promise.resolve([]),
          subAddonUrls.length
            ? Promise.all(
                subAddonUrls.map((u) =>
                  softBudget(searchAddon(u, { imdb, type: subType, season: opts.season, episode: opts.episode, allowLoopback, dispatcher: ctx.dispatcher }).catch(() => []), 3200, [])
                )
              )
            : Promise.resolve([])
        ]);
        const addonResults = addonBatches.flat();
        const osResults = osDirect.length > 0
          ? osDirect
          : osKeyless.length > 0
            ? osKeyless
            : s.opensubtitlesKey && imdb
              ? await softBudget(searchOpenSubtitlesAddon(opts).catch(() => []), 2500, [])
              : [];
        const mixed = mixSubtitleResults(addonResults, [osResults, tsdbResults, subdlResults, subsourceResults]).slice(0, 100);
        if (mixed.length > 0) {
          if (subSearchCache.size >= 128) {
            const oldest = subSearchCache.keys().next().value;
            if (oldest !== undefined) subSearchCache.delete(oldest);
          }
          subSearchCache.set(cacheKey, { at: Date.now(), items: mixed });
        }
        return mixed;
      })().finally(() => {
        if (subSearchInflight.get(cacheKey) === job) subSearchInflight.delete(cacheKey);
      });
      subSearchInflight.set(cacheKey, job);
    }
    res.json(await job);
  }));
  r.get('/api/subtitles/proxy', wrap(async (req, res) => {
    const target = String(req.query.url ?? '').trim();
    if (!/^https?:\/\//i.test(target)) fail(400, 'valid http(s) url required');
    let host = '';
    try { host = new URL(target).hostname; } catch { fail(400, 'bad url'); }
    assertAllowedProxyTarget(req, target);
    const headers: Record<string, string> = {};
    if (req.query.ref) headers.referer = String(req.query.ref);
    if (req.query.ua) headers['user-agent'] = String(req.query.ua);
    sendVtt(res, await downloadRemoteSubtitleVtt(target, headers, ctx.dispatcherFor(host), { allowLoopback: allowLoopbackProxy(req) }));
  }));
  r.get('/api/subtitles/:fileId', wrap(async (req, res) => {
    const id = req.params.fileId;
    const s = ctx.settings.get();
    const allowLoopback = allowLoopbackProxy(req);
    if (id.startsWith('sa:')) {
      const addonSubUrl = decodeAddonId(id);
      if (!addonSubUrl) fail(400, 'bad addon subtitle id');
      assertAllowedProxyTarget(req, addonSubUrl);
      return sendVtt(res, await downloadRemoteSubtitleVtt(addonSubUrl, {}, ctx.dispatcher, { allowLoopback }));
    }
    if (id.startsWith('sd:')) {
      if (!s.subdlKey) fail(400, 'SubDL API key not configured');
      return sendVtt(res, await downloadSubdlVtt(s.subdlKey, Buffer.from(id.slice(3), 'base64url').toString('utf8')));
    }
    if (id.startsWith('ts:')) {
      const target = Buffer.from(id.slice(3), 'base64url').toString('utf8');
      assertAllowedProxyTarget(req, target);
      return sendVtt(res, await downloadRemoteSubtitleVtt(target, {}, undefined, { allowLoopback }));
    }
    if (id.startsWith('ss:')) {
      if (!s.subsourceKey) fail(400, 'Subsource API key not configured');
      return sendVtt(res, await downloadSubsourceVtt(s.subsourceKey, id.slice(3)));
    }
    if (!s.opensubtitlesKey) fail(400, 'OpenSubtitles API key not configured');
    sendVtt(res, await downloadSubtitleVtt(s.opensubtitlesKey, id));
  }));

  r.post('/api/subsync', wrap(async (req, res) => {
    const b = bodyObj<{ url?: string; headers?: Record<string, string>; cues?: Array<{ start: number; end: number }>; vtt?: string; seconds?: number }>(req);
    if (!b.url || !/^https?:\/\//i.test(b.url)) fail(400, 'url required');
    assertAllowedProxyTarget(req, b.url);
    const cues = (b.cues ?? []).filter((c) => Number.isFinite(c.start) && Number.isFinite(c.end));
    const vttText = typeof b.vtt === 'string' && b.vtt.trim() ? b.vtt : '';
    if (!cues.length && !vttText) fail(400, 'cues or vtt required');
    try {
      const audio = await fetchAudioHead({
        url: b.url,
        headers: b.headers,
        dispatcher: ctx.dispatcher,
        seconds: b.seconds ?? 180,
        allowLoopback: allowLoopbackProxy(req)
      });
      const pcm = await decodeToPcm(audio);
      let result = vttText && !cues.length ? estimateOffsetFromVtt(pcm, vttText) : estimateOffsetAdvanced(pcm, cues);
      if (result.score <= 0 && cues.length) {
        const legacy = estimateOffset(pcm, cues);
        if (legacy.score > 0) result = legacy;
      }
      if (result.score <= 0) { res.status(422).json({ error: "Can't hear this video's sound to sync it", ...result }); return; }
      res.json(result);
    } catch (err) {
      if (err instanceof SsrfError) throw err;
      fail(422, (err as Error).message);
    }
  }));

  /* ---- clients & casting ---- */

  r.get('/api/clients', (_req, res) => res.json(ctx.clients.list()));
  r.post('/api/cast-to', wrap((req, res) => {
    const b = bodyObj<{
      targetId?: string;
      from?: { id?: string; name?: string };
      stream?: {
        url?: string;
        title?: string;
        type?: string;
        headers?: Record<string, string>;
        site?: string;
        startSec?: number;
        imdb?: string;
        tmdb?: string;
        mediaType?: string;
        season?: number;
        episode?: number;
        poster?: string;
        backdrop?: string;
        live?: boolean;
        subtitles?: Array<{ url?: string; lang?: string; label?: string }>;
      };
    }>(req);
    const targetId = String(b.targetId ?? '');
    if (!targetId || !b.stream?.url) fail(400, 'targetId and stream.url required');
    const st = b.stream;
    const startSec = typeof st.startSec === 'number' && Number.isFinite(st.startSec) && st.startSec >= 0 ? Math.floor(st.startSec) : undefined;
    const season = typeof st.season === 'number' && Number.isFinite(st.season) && st.season > 0 ? Math.floor(st.season) : undefined;
    const episode = typeof st.episode === 'number' && Number.isFinite(st.episode) && st.episode > 0 ? Math.floor(st.episode) : undefined;
    const mediaType = st.mediaType === 'series' ? 'series' : st.mediaType === 'movie' ? 'movie' : undefined;
    const subtitles = Array.isArray(st.subtitles)
      ? st.subtitles
          .filter((s): s is { url: string; lang?: string; label?: string } => Boolean(s && typeof s.url === 'string' && s.url.trim()))
          .slice(0, 24)
          .map((s) => ({
            url: s.url.trim(),
            ...(typeof s.lang === 'string' && s.lang.trim() ? { lang: s.lang.trim().slice(0, 16) } : {}),
            ...(typeof s.label === 'string' && s.label.trim() ? { label: s.label.trim().slice(0, 64) } : {})
          }))
      : undefined;
    const ok = ctx.clients.offer(
      targetId,
      { id: String(b.from?.id ?? ''), name: String(b.from?.name ?? 'another screen') },
      {
        url: String(st.url),
        title: String(st.title ?? 'easyPLAY'),
        type: st.type,
        headers: st.headers,
        site: st.site,
        ...(startSec !== undefined ? { startSec } : {}),
        ...(typeof st.imdb === 'string' && st.imdb.trim() ? { imdb: st.imdb.trim().slice(0, 32) } : {}),
        ...(typeof st.tmdb === 'string' && st.tmdb.trim() ? { tmdb: st.tmdb.trim().slice(0, 32) } : {}),
        ...(mediaType ? { mediaType } : {}),
        ...(season !== undefined ? { season } : {}),
        ...(episode !== undefined ? { episode } : {}),
        ...(typeof st.poster === 'string' && st.poster.trim() ? { poster: st.poster.trim().slice(0, 512) } : {}),
        ...(typeof st.backdrop === 'string' && st.backdrop.trim() ? { backdrop: st.backdrop.trim().slice(0, 512) } : {}),
        ...(typeof st.live === 'boolean' ? { live: st.live } : {}),
        ...(subtitles?.length ? { subtitles } : {})
      }
    );
    res.status(ok ? 202 : 404).json({ ok, target: ctx.clients.nameOf(targetId) });
  }));
  r.get('/api/cast/devices', wrap(async (_req, res) => res.json(await discoverCastDevices())));
  r.post('/api/cast', wrap(async (req, res) => {
    const { device, url, title, type } = bodyObj<{ device?: CastDevice; url?: string; title?: string; type?: StreamType }>(req);
    if (!device || !url) fail(400, 'device and url required');
    res.json(await castToDevice(device, url, title ?? 'easyPLAY', type ?? 'unknown', ctx.log));
  }));

  /* ---- tracker OAuth landing pages ---- */

  r.get('/auth/anilist', (_req, res) => {
    res.type('html').send(`<!doctype html><html><head><meta charset="utf-8"><title>easyPLAY · AniList</title>
<style>body{font-family:system-ui;background:#0f0f14;color:#ececf1;display:flex;align-items:center;justify-content:center;height:100vh;margin:0}
.card{max-width:520px;padding:32px;border-radius:16px;background:#1a1a24;text-align:center}h1{font-size:1.3rem;margin:0 0 10px}p{color:#9a9aa5}</style></head>
<body><div class="card"><h1 id="t">Connecting to AniList…</h1><p id="m">One moment.</p></div>
<script>(async()=>{const t=document.getElementById('t'),m=document.getElementById('m'),token=new URLSearchParams(location.hash.replace(/^#/,'')).get('access_token');
if(!token){t.textContent='No token came back';m.textContent='AniList may have refused the connection. Close this tab and try again.';return}
try{const r=await fetch('/api/tracking/anilist/token',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({token})});if(!r.ok)throw new Error('HTTP '+r.status);t.textContent='AniList connected';m.textContent='You can close this tab — anime episodes now update your AniList progress.';history.replaceState(null,'','/auth/anilist')}
catch(e){t.textContent='Could not save the token';m.textContent=String(e&&e.message?e.message:e)}})()</script></body></html>`);
  });
  const malRedirect = (req: Request) => `${resolveSafeOrigin(req, ctx.port || ctx.settings.get().port)}/auth/mal/callback`;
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

  r.get('/api/proxy', proxy);
  ctx.racer?.setPrewarm((url, headers, preOpts) => proxy.prewarm(url, headers, getAccessPin(ctx.settings), preOpts));
  ctx.racer?.setPrewarmStream((url, headers, preOpts) => proxy.prewarmStream(url, headers, getAccessPin(ctx.settings), preOpts));
  ctx.racer?.setSeedManifest((url, rawText, headers, preOpts) => proxy.seedManifest(url, rawText, headers, getAccessPin(ctx.settings), preOpts));
  ctx.site.setOnManifest((url, rawText, headers) => proxy.seedManifest(url, rawText, headers, getAccessPin(ctx.settings)));

  r.post('/api/iptv/prewarm', wrap((req, res) => {
    const b = bodyObj<{ urls?: Array<{ url?: string; headers?: Record<string, string> }> }>(req);
    const list = Array.isArray(b.urls) ? b.urls.slice(0, 4) : [];
    const pin = getAccessPin(ctx.settings);
    const allowLoopback = allowLoopbackProxy(req);
    let warmed = 0;
    let firstBlocked: string | null = null;
    for (const item of list) {
      const targetUrl = typeof item?.url === 'string' ? item.url.trim() : '';
      if (!/^https?:\/\//i.test(targetUrl)) continue;
      const blocked = isBlockedProxyTarget(targetUrl, { allowLoopback });
      if (blocked) {
        if (!firstBlocked) firstBlocked = blocked;
        continue;
      }
      const cleanHdrs: Record<string, string> = {};
      if (item.headers && typeof item.headers === 'object' && !Array.isArray(item.headers)) {
        for (const [k, v] of Object.entries(item.headers)) {
          if (typeof v === 'string' && v.trim() && !/[\r\n]/.test(v)) cleanHdrs[k.toLowerCase()] = v.trim();
        }
      }
      proxy.prewarm(targetUrl, cleanHdrs, pin, { allowLoopback });
      warmed += 1;
    }
    if (warmed === 0 && firstBlocked) fail(403, `blocked target URL: ${firstBlocked}`);
    res.json({ warmed });
  }));

  /* ---- hover prefetch (catalog meta + Stremio addons + top manifest warm-up) ---- */

  const prefetchSeen = new Map<string, number>();
  const prefetchInflight = new Set<string>();
  const prefetchTimestamps: number[] = [];

  r.post('/api/prefetch/title', wrap((req, res) => {
    const b = bodyObj<{ type?: string; id?: string; season?: number; episode?: number }>(req);
    const type = asType(String(b.type ?? ''));
    const id = String(b.id ?? '').trim();
    if (!type || !id) fail(400, 'type (movie|series) and id required');
    const season = b.season !== undefined && Number.isFinite(Number(b.season)) ? Number(b.season) : undefined;
    const episode = b.episode !== undefined && Number.isFinite(Number(b.episode)) ? Number(b.episode) : undefined;
    const allowLoopback = allowLoopbackProxy(req);
    res.status(202).json({ ok: true });

    const now = Date.now();
    while (prefetchTimestamps.length && now - prefetchTimestamps[0] > 10_000) prefetchTimestamps.shift();
    if (prefetchTimestamps.length >= 20 || prefetchInflight.size >= 4) return;
    const key = `${type}:${id}:${season ?? ''}:${episode ?? ''}`;
    const last = prefetchSeen.get(key);
    if ((last && now - last < 60_000) || prefetchInflight.has(key)) return;
    if (prefetchSeen.size >= 256) {
      const oldest = prefetchSeen.keys().next().value;
      if (oldest !== undefined) prefetchSeen.delete(oldest);
    }
    prefetchSeen.set(key, now);
    prefetchTimestamps.push(now);
    prefetchInflight.add(key);

    void (async () => {
      try {
        const imdb = id.startsWith('tt') ? id : undefined;
        const directTmdb = id.startsWith('tmdb:') ? id.slice(5) : undefined;
        const addons = (ctx.settings.get().streamAddons ?? []).filter((u) => /^https?:\/\//i.test(u));
        const pin = getAccessPin(ctx.settings);
        const prewarmTopAddonItems = (items: Array<{ url?: string; headers?: Record<string, string>; qualityHeight?: number }>): void => {
          const top = [...items]
            .filter((it) => it?.url)
            .sort((a, b) => (b.qualityHeight ?? 0) - (a.qualityHeight ?? 0))
            .slice(0, 2);
          for (const it of top) {
            if (it.url) proxy.prewarm(it.url, it.headers, pin, { allowLoopback });
          }
        };
        const addonTask = addons.length && (imdb || directTmdb)
          ? queryStreamAddons(addons, { imdb, tmdb: directTmdb, type, season, episode, dispatcher: ctx.dispatcher, timeoutMs: 2500, allowLoopback })
              .then(prewarmTopAddonItems)
              .catch(() => undefined)
          : null;
        const earlyDeeplinksTask = directTmdb || imdb
          ? ctx.catalog.resolveDeeplinks(directTmdb ?? '', type, season ?? 1, episode ?? 1, false, imdb ?? '').catch(() => [])
          : null;

        const meta = await ctx.catalog.meta(type, id).catch(() => null);
        const tmdb = meta?.tmdb || directTmdb;
        const tasks: Array<Promise<unknown>> = [];
        if (addonTask) {
          tasks.push(addonTask);
        } else if (addons.length && tmdb) {
          tasks.push(
            queryStreamAddons(addons, { imdb, tmdb, type, season, episode, dispatcher: ctx.dispatcher, timeoutMs: 2500, allowLoopback })
              .then(prewarmTopAddonItems)
              .catch(() => undefined)
          );
        }
        if (earlyDeeplinksTask && (!tmdb || tmdb === directTmdb) && !meta?.anime) {
          tasks.push(earlyDeeplinksTask);
        } else if (tmdb || imdb) {
          tasks.push(
            ctx.catalog.resolveDeeplinks(tmdb ?? '', type, season ?? 1, episode ?? 1, Boolean(meta?.anime), imdb ?? '').catch(() => [])
          );
        }
        await Promise.allSettled(tasks);
      } finally {
        prefetchInflight.delete(key);
      }
    })();
  }));

  /* ---- Watch Party sync rooms ---- */

  r.post('/api/party/create', wrap((req, res) => {
    const b = bodyObj<{ title?: string; url?: string; type?: string; headers?: Record<string, string>; hostName?: string; allowGuestControl?: boolean }>(req);
    const url = String(b.url ?? '').trim();
    if (!url || (!/^https?:\/\//i.test(url) && !url.startsWith('/api/'))) {
      fail(400, 'valid stream url required');
    }
    const created = watchParty.create({
      title: b.title,
      url,
      type: b.type,
      headers: b.headers,
      hostName: b.hostName,
      allowGuestControl: b.allowGuestControl === true
    });
    res.status(201).json(created);
  }));
  r.get('/api/party/:code', (req, res) => {
    const room = watchParty.get(req.params.code);
    if (!room) { res.status(404).json({ error: 'party room not found' }); return; }
    res.setHeader('Cache-Control', 'no-store');
    res.json(room);
  });
  r.post('/api/party/:code/state', wrap((req, res) => {
    const b = bodyObj<{ hostToken?: string; playing?: boolean; time?: number; rate?: number }>(req);
    const out = watchParty.updateState(req.params.code, {
      hostToken: b.hostToken,
      playing: Boolean(b.playing),
      time: Number(b.time ?? 0),
      rate: b.rate !== undefined ? Number(b.rate) : undefined
    });
    if (!out.ok) {
      res.status(out.status).json({ error: out.error });
      return;
    }
    res.json(out);
  }));

  /* ---- Local Media Folder Library ---- */

  r.get('/api/local/folders', (_req, res) => res.json({ folders: localMedia.listFolders() }));
  r.post('/api/local/folders', wrap(async (req, res) => {
    const b = bodyObj<{ path?: string; filePath?: string; file?: string }>(req);
    const rawFile = String(b.filePath ?? b.file ?? req.query.file ?? req.query.filePath ?? '').trim();
    const rawPath = String(b.path ?? '').trim() ||
      (rawFile && !rawFile.includes('\0') && !rawFile.split(/[\\/]+/).includes('..') && path.isAbsolute(rawFile) ? path.dirname(rawFile) : '');
    try {
      const out = await localMedia.addFolder(rawPath);
      if (rawFile) {
        const matchedItem = localMedia.findItemByPath(rawFile);
        res.json({ ok: true, ...out, matchedItem });
        return;
      }
      res.json({ ok: true, ...out });
    } catch (err) {
      fail(400, (err as Error).message);
    }
  }));
  r.delete('/api/local/folders', wrap(async (req, res) => {
    const b = bodyObj<{ path?: string }>(req);
    const targetPath = String(b.path ?? req.query.path ?? '').trim();
    if (!targetPath) fail(400, 'path required');
    const folders = await localMedia.removeFolder(targetPath);
    res.json({ ok: true, folders });
  }));
  r.get('/api/local/items', wrap(async (req, res) => {
    const items = await localMedia.listItems(req.query.refresh === '1');
    const etag = localMedia.itemsEtag();
    res.setHeader('ETag', etag);
    res.setHeader('Cache-Control', 'private, no-cache');
    if (etagMatchesHeader(req.header('if-none-match'), etag)) {
      res.status(304).end();
      return;
    }
    res.json({ items });
  }));
  const streamLocalMedia = wrap(async (req, res) => {
    const id = req.params.id;
    const info = await localMedia.resolveVideo(id);
    if (!info) fail(404, 'local media item not found');
    const etag = `"${id}-${info.size}-${info.mtimeMs}"`;
    const rangeHeader = req.header('range');
    const isHead = req.method === 'HEAD';
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Expose-Headers', CORS_EXPOSE_HEADERS);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Type', info.mime);
    res.setHeader('Cache-Control', 'private, max-age=60');
    res.setHeader('ETag', etag);
    res.setHeader('Last-Modified', new Date(info.mtimeMs).toUTCString());
    if (etagMatchesHeader(req.header('if-none-match'), etag)) {
      res.status(304).end();
      return;
    }
    if (rangeHeader) {
      const slice = parseLocalByteRange(rangeHeader, info.size);
      if (!slice) {
        res.status(416).setHeader('Content-Range', `bytes */${info.size}`).end();
        return;
      }
      const len = slice.end - slice.start + 1;
      res.status(206)
        .setHeader('Content-Range', `bytes ${slice.start}-${slice.end}/${info.size}`)
        .setHeader('Content-Length', String(len));
      if (isHead) { res.end(); return; }
      const stream = fs.createReadStream(info.filePath, { start: slice.start, end: slice.end, highWaterMark: 256 * 1024 });
      res.once('close', () => { if (!stream.destroyed) stream.destroy(); });
      stream.once('error', () => { if (!res.writableEnded) res.end(); });
      stream.pipe(res);
      return;
    }
    res.status(200).setHeader('Content-Length', String(info.size));
    if (isHead) { res.end(); return; }
    const stream = fs.createReadStream(info.filePath, { highWaterMark: 256 * 1024 });
    res.once('close', () => { if (!stream.destroyed) stream.destroy(); });
    stream.once('error', () => { if (!res.writableEnded) res.end(); });
    stream.pipe(res);
  });
  r.head('/api/local/stream/:id', streamLocalMedia);
  r.get('/api/local/stream/:id', streamLocalMedia);
  r.get('/api/local/sub/:id/:idx', wrap(async (req, res) => {
    const idx = Number(req.params.idx);
    const vtt = await localMedia.resolveSubtitleVtt(req.params.id, idx);
    if (!vtt) fail(404, 'local subtitle not found');
    sendVtt(res, vtt);
  }));

  /* ---- Live Performance & Native Telemetry ---- */

  r.get('/api/perf', (_req, res) => {
    const mem = process.memoryUsage();
    let iptvChannels = 0;
    if (typeof ctx.iptv.totalChannelCount === 'function') {
      iptvChannels = ctx.iptv.totalChannelCount();
    } else {
      const chMap = ctx.iptv.getState?.()?.channels;
      if (chMap && typeof chMap === 'object') {
        for (const list of Object.values(chMap)) if (Array.isArray(list)) iptvChannels += list.length;
      } else {
        iptvChannels = ctx.iptv.allChannels().length;
      }
    }
    const nativeOps = getNativeOps();
    const proxyStats = proxy.stats();
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      nativeLoaded: isNativeLoaded(),
      nativeOps,
      proxy: {
        ...proxyStats,
        prewarmHits: proxyStats.prewarmHits ?? 0
      },
      homeCache: homeResponseCache.stats(),
      epgPrograms: ctx.iptv.epgTotalCount(),
      iptvChannels,
      blocklistSize: ctx.blocklist.size(),
      uptimeSec: Math.floor(process.uptime()),
      watchPartyRooms: watchParty.roomCount(),
      watchPartyMembers: watchParty.memberCount(),
      localMediaItems: localMedia.cachedCount(),
      memoryMB: {
        rss: Number((mem.rss / 1048576).toFixed(1)),
        heapUsed: Number((mem.heapUsed / 1048576).toFixed(1))
      }
    });
  });

  r.use(stremioRoutes(ctx));
  r.post('/api/stream-addons/probe', wrap(async (req, res) => {
    res.json(await probeStreamAddonManifest(String(bodyObj<{ url?: string }>(req).url ?? ''), ctx.dispatcher, { allowLoopback: allowLoopbackProxy(req) }));
  }));

  /* ---- catalog, deeplinks, adblock ---- */

  r.get('/api/catalog/aio/rows', catalogCache, wrap(async (_req, res) => res.json(await ctx.catalog.aio.homeRows())));
  r.post('/api/catalog/aio/validate', wrap(async (req, res) => res.json(await ctx.catalog.aio.validate(String(bodyObj<{ url?: string }>(req).url ?? ''), { allowLoopback: allowLoopbackProxy(req) }))));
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
    const isSearch = extra.startsWith('search=');
    const catKey = `list:${req.params.type}|${extra}|${country}|${compact ? 1 : 0}|${rawSkip}|${ctx.settings.version}`;
    if (!isSearch && req.query.refresh !== '1') {
      const hit = catalogResponseCache.get(catKey);
      if (hit) {
        sendPrecompressed(req, res, hit, 'public, max-age=180, stale-while-revalidate=900');
        return;
      }
    }
    if (req.params.type === 'anime') {
      const key = extra === 'new' ? 'animeNew'
        : extra === 'popular' ? 'animePopular'
        : extra === 'rated' ? 'animeRated'
        : extra === 'classics' ? 'animeClassics'
        : 'animeTrending';
      const rows = await ctx.catalog[key](rawSkip ? `skip=${rawSkip}` : '');
      const out = compact ? rows.map(compactCard) : rows;
      const entry = catalogResponseCache.set(catKey, out);
      sendPrecompressed(req, res, entry, 'public, max-age=180, stale-while-revalidate=900');
      return;
    }
    const type = asType(req.params.type) ?? fail(400, 'bad type');
    const withSkip = rawSkip > 0 && !isSearch ? (extra ? `${extra}&skip=${rawSkip}` : `skip=${rawSkip}`) : extra;
    const rows = (await ctx.catalog.list(type, withSkip, country)) ?? [];
    const out = compact ? rows.map(compactCard) : rows;
    if (!isSearch) {
      const entry = catalogResponseCache.set(catKey, out);
      sendPrecompressed(req, res, entry, 'public, max-age=180, stale-while-revalidate=900');
    } else {
      res.json(out);
    }
  }));
  const sendCatalogCached = (req: Request, res: Response, key: string, payload: unknown): void => {
    if (req.query.refresh === '1') { res.json(payload); return; }
    const hit = catalogResponseCache.get(key);
    if (hit) { sendPrecompressed(req, res, hit, 'public, max-age=180, stale-while-revalidate=900'); return; }
    const entry = catalogResponseCache.set(key, payload);
    sendPrecompressed(req, res, entry, 'public, max-age=180, stale-while-revalidate=900');
  };
  r.get('/api/catalog/:type/meta/:id', catalogCache, wrap(async (req, res) => {
    const type = asType(req.params.type) ?? fail(400, 'bad type');
    const country = String(req.query.country ?? '');
    const key = `meta:${type}|${req.params.id}|${country}|${ctx.settings.version}`;
    const cached = req.query.refresh === '1' ? undefined : catalogResponseCache.get(key);
    if (cached) { sendPrecompressed(req, res, cached, 'public, max-age=180, stale-while-revalidate=900'); return; }
    const meta = await ctx.catalog.meta(type, req.params.id, country);
    if (!meta) fail(404, 'title not found');
    sendCatalogCached(req, res, key, meta);
  }));
  r.get('/api/catalog/:type/similar/:id', catalogCache, wrap(async (req, res) => {
    const type = asType(req.params.type) ?? fail(400, 'bad type');
    const country = String(req.query.country ?? '');
    const key = `similar:${type}|${req.params.id}|${country}`;
    const cached = req.query.refresh === '1' ? undefined : catalogResponseCache.get(key);
    if (cached) { sendPrecompressed(req, res, cached, 'public, max-age=180, stale-while-revalidate=900'); return; }
    sendCatalogCached(req, res, key, await ctx.recs.like(type, req.params.id, country));
  }));
  r.get('/api/catalog/:type/recs/:id', catalogCache, wrap(async (req, res) => {
    const type = asType(req.params.type) ?? fail(400, 'bad type');
    const country = String(req.query.country ?? '');
    const key = `recs:${type}|${req.params.id}|${country}`;
    const cached = req.query.refresh === '1' ? undefined : catalogResponseCache.get(key);
    if (cached) { sendPrecompressed(req, res, cached, 'public, max-age=180, stale-while-revalidate=900'); return; }
    const meta = await ctx.catalog.meta(type, req.params.id, country);
    sendCatalogCached(req, res, key, meta ? await ctx.recs.rows(meta, country) : []);
  }));
  r.get('/api/catalog/search', catalogCache, wrap(async (req, res) => {
    const q = String(req.query.q ?? '').trim();
    if (!q) { res.json([]); return; }
    const country = String(req.query.country ?? '');
    const enc = encodeURIComponent(q);
    const allowLoopback = allowLoopbackProxy(req);
    const searchAddonCatalogs = async () => {
      const list = (ctx.settings.get().catalogAddons ?? []).filter((a) => a.enabled && a.url).slice(0, 8);
      if (!list.length) return [];
      const key = list.map((a) => a.url).join('|');
      let searchRefs = catalogAddonsCache && catalogAddonsCache.key === key && Date.now() - catalogAddonsCache.at < 900_000
        ? catalogAddonsCache.search
        : null;
      if (!searchRefs) {
        const probed = await Promise.all(list.map((a) => probeStremioCatalogAddon(a.url, ctx.dispatcher, { allowLoopback }).catch(() => ({ ok: false }))));
        const data = probed.flatMap((p) => ('catalogs' in p && Array.isArray(p.catalogs) ? p.catalogs : [])).slice(0, 24);
        searchRefs = probed.flatMap((p) => ('searchCatalogs' in p && Array.isArray(p.searchCatalogs) ? p.searchCatalogs : [])).slice(0, 6);
        catalogAddonsCache = { at: Date.now(), key, data, search: searchRefs };
      }
      if (!searchRefs.length) return [];
      const batches = await Promise.all(
        searchRefs.slice(0, 4).map((ref) =>
          fetchStremioAddonCatalogItems(ref.addonUrl, ref.type, ref.id, ctx.dispatcher, {
            allowLoopback,
            extra: `search=${enc}`,
            timeoutMs: 1800
          }).catch(() => [])
        )
      );
      return batches.flat();
    };
    const [movies, series, animeIds, addonHits] = await Promise.all([
      ctx.catalog.list('movie', `search=${enc}`, country),
      ctx.catalog.list('series', `search=${enc}`, country),
      ctx.catalog.animeTrending().catch(() => [] as never[]),
      softBudget(searchAddonCatalogs(), 2000, [])
    ]);
    const qLower = q.toLowerCase();
    const animeHits = animeIds.filter((t) => t.name.toLowerCase().includes(qLower)).map((t) => ({ ...t, anime: true }));
    const seen = new Set<string>();
    const merged = [];
    for (const item of [...(movies ?? []), ...(series ?? []), ...animeHits, ...addonHits]) {
      const k = `${item.type}:${item.id}`;
      if (seen.has(k)) continue;
      seen.add(k);
      merged.push(item);
      if (merged.length >= 50) break;
    }
    res.json(merged);
  }));
  r.get('/api/catalog/platforms', catalogCache, (req, res) => res.json(platformsForCountry(String(req.query.country ?? ''))));
  r.get('/api/catalog/platform/:id/list', catalogCache, wrap(async (req, res) => {
    const type = asType(String(req.query.type ?? 'movie')) ?? 'movie';
    const skip = Math.max(0, Math.min(1000, Number(req.query.skip ?? 0) || 0));
    const genre = String(req.query.genre ?? '');
    const country = String(req.query.country ?? '');
    const key = `plat:${req.params.id}:${type}:${skip}:${genre}:${country}`;
    const hit = req.query.refresh === '1' ? undefined : catalogResponseCache.get(key);
    if (hit) { sendPrecompressed(req, res, hit, 'public, max-age=180, stale-while-revalidate=900'); return; }
    const out = await ctx.catalog.platformList(type, req.params.id, skip, genre, country);
    const entry = catalogResponseCache.set(key, out);
    sendPrecompressed(req, res, entry, 'public, max-age=180, stale-while-revalidate=900');
  }));
  r.get('/api/catalog/brands/:platform', catalogCache, wrap(async (req, res) => {
    const key = `brands:${req.params.platform}`;
    const hit = req.query.refresh === '1' ? undefined : catalogResponseCache.get(key);
    if (hit) { sendPrecompressed(req, res, hit, 'public, max-age=180, stale-while-revalidate=900'); return; }
    const out = await ctx.catalog.brands(req.params.platform);
    const entry = catalogResponseCache.set(key, out);
    sendPrecompressed(req, res, entry, 'public, max-age=180, stale-while-revalidate=900');
  }));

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
    const sites = await ctx.catalog.resolveDeeplinks(
      String(req.query.tmdb ?? ''),
      type,
      Number(req.query.season ?? 1),
      Number(req.query.episode ?? 1),
      anime,
      String(req.query.imdb ?? '')
    );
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

  r.post('/api/addons/nuvio/probe', wrap(async (req, res) => {
    const b = bodyObj<{ url?: string }>(req);
    res.json(await nuvioSvc.probePluginUrl(String(b.url ?? ''), { allowLoopback: allowLoopbackProxy(req) }));
  }));
  r.post('/api/addons/nuvio/refresh', wrap(async (req, res) => {
    const b = bodyObj<{ id?: string; url?: string }>(req);
    const cur = Array.isArray(ctx.settings.get().nuvioPlugins) ? [...ctx.settings.get().nuvioPlugins!] : [];
    const idx = cur.findIndex((p) => (b.id && p.id === b.id) || (b.url && p.url === b.url));
    if (idx < 0) fail(404, 'Nuvio plugin not found');
    const target = cur[idx];
    const probe = await nuvioSvc.probePluginUrl(target.url, { allowLoopback: allowLoopbackProxy(req) });
    if (!probe.ok || !probe.scrapers?.length) fail(502, probe.error || 'Could not refresh Nuvio plugin');
    const prevMap = new Map(target.scrapers.map((s) => [s.url, s.enabled]));
    const updated: NuvioPluginConfig = {
      ...target,
      name: probe.name || target.name,
      scrapers: probe.scrapers.map((s) => ({ ...s, enabled: prevMap.has(s.url) ? prevMap.get(s.url)! : s.enabled })),
      updatedAt: new Date().toISOString()
    };
    cur[idx] = updated;
    ctx.settings.update((s) => { s.nuvioPlugins = cur; });
    nuvioSvc.clearCache();
    res.json({ ok: true, plugin: updated });
  }));

  r.post('/api/addons/catalog/probe', wrap(async (req, res) => {
    const b = bodyObj<{ url?: string }>(req);
    const out = await probeStremioCatalogAddon(String(b.url ?? ''), ctx.dispatcher, { allowLoopback: allowLoopbackProxy(req) });
    if (out.ok && out.root) {
      if (probedCatalogAddons.size >= MAX_PROBED_CATALOG_ADDONS && !probedCatalogAddons.has(out.root)) {
        const oldest = probedCatalogAddons.values().next().value;
        if (oldest !== undefined) probedCatalogAddons.delete(oldest);
      }
      probedCatalogAddons.add(out.root);
    }
    res.json(out);
  }));
  r.get('/api/addons/catalogs', wrap(async (req, res) => {
    const list = (ctx.settings.get().catalogAddons ?? []).filter((a) => a.enabled && a.url);
    const key = list.map((a) => a.url).join('|');
    if (!list.length) { res.json([]); return; }
    if (catalogAddonsCache && catalogAddonsCache.key === key && Date.now() - catalogAddonsCache.at < 900_000) {
      res.json(catalogAddonsCache.data);
      return;
    }
    const allowLoopback = allowLoopbackProxy(req);
    const results = await Promise.all(list.slice(0, 16).map((a) => probeStremioCatalogAddon(a.url, ctx.dispatcher, { allowLoopback })));
    const data = results.flatMap((r) => (r.ok && r.catalogs ? r.catalogs : [])).slice(0, 48);
    const search = results.flatMap((r) => (r.ok && r.searchCatalogs ? r.searchCatalogs : [])).slice(0, 16);
    catalogAddonsCache = { at: Date.now(), key, data, search };
    res.json(data);
  }));
  r.get('/api/addons/catalog/items', catalogCache, wrap(async (req, res) => {
    const addon = String(req.query.addon ?? '').trim().replace(/\/+$/, '').replace(/\/manifest\.json$/i, '');
    const configured = new Set((ctx.settings.get().catalogAddons ?? []).map((a) => a.url.replace(/\/+$/, '').replace(/\/manifest\.json$/i, '')));
    if (!addon || (!configured.has(addon) && !probedCatalogAddons.has(addon))) fail(403, 'catalog addon not configured');
    const rawType = String(req.query.type ?? 'movie').toLowerCase().trim();
    const type: StremioCatalogMediaType =
      rawType === 'series' || rawType === 'anime' || rawType === 'tv' || rawType === 'channel' ? rawType : 'movie';
    const catId = String(req.query.id ?? '').trim();
    const extra = req.query.extra ? String(req.query.extra).trim() : undefined;
    res.json(await fetchStremioAddonCatalogItems(addon, type, catId, ctx.dispatcher, { allowLoopback: allowLoopbackProxy(req), extra }));
  }));

  /* ---- live sports ---- */

  r.get('/api/sports/events', wrap(async (req, res) => {
    res.json(await ctx.events.list(
      String(req.query.country ?? ''),
      req.query.refresh === '1' || req.query.refresh === 'true',
      { allowLoopback: allowLoopbackProxy(req) }
    ));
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
