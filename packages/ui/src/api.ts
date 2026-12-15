import { loadPartyEngine, loadStandalone } from './tv-vendor';
import {
  convertSubtitleTextToVtt, isImageStreamUrl,
  type AutoPlayProfile, type Brand, type CalendarEpisode, type CatalogTitle, type ContinueEntry, type DebridCloudItem,
  type DebridProvider, type DeeplinkSite, type DownloadJob,
  type EpgProgram, type ExtractionResult, type FavoriteEntry, type HomeRowConfig, type IptvChannel, type IptvHistoryEntry, type IptvPin,
  type IptvPlaylist, type MdbRatings, type MyListItem, type PlatformService, type RaceStreamCandidate, type ResumeEntry,
  type SanitizedDebridAccount, type SiteSource, type SiteSubtitle, type SkipPart, type SourceIndex, type SportEvent,
  type StreamMetaTags, type StreamType, type SubtitleCandidate, type TitleSourcePref, type UserProfile, type WatchedEntry
} from '@easyplay/core';
import { idbClear, idbDeleteByPrefix, idbGet, idbGetSync, idbSet, idbWarmFrontCache } from './idb-cache';
import { iosNativeBridge, type IosNativeBridge } from './tv-native';
export type NativeIosBridge = IosNativeBridge;

export interface WarpStatus { running: boolean; paired: boolean; socksUrl: string; httpUrl?: string; enabled?: boolean; warpBrowser?: boolean; }
export interface NativeAndroidBridge {
  isTv?: () => boolean;
  setKeepScreenOn?: (on: boolean) => void;
  setImmersive?: (active: boolean) => void;
  setScreenBrightness?: (level: number) => void;
  setOrientation?: (mode: 'landscape' | 'portrait' | 'auto') => void;
  enterPictureInPicture?: (aspectW?: number, aspectH?: number) => boolean;
  setPlaybackActive?: (active: boolean, autoPip?: boolean) => void;
  setSystemBarColor?: (hex: string, lightBars: boolean) => void;
  getProxyBaseUrl?: () => string;
  getStremioAddonUrl?: () => string;
  getStremioLanUrl?: () => string;
  isLanProxyEnabled?: () => boolean;
  setLanProxyEnabled?: (enabled: boolean) => boolean | void;
  hasSiteEngine?: () => boolean;
  raceSites?: (reqId: string, payloadJson: string) => void;
  cancelRace?: (reqId: string) => void;
  openSite?: (url: string, title: string, metaJson: string) => void;
  closeSite?: () => void;
  discoverServers?: () => string;
  setNowPlaying?: (title: string, subtitle: string, playing: boolean) => void;
  openExternalPlayer?: (url: string, title: string, pkg: string) => boolean;
  hasExoPlayer?: () => boolean;
  exoLoad?: (url: string, headersJson: string, startSec: number, live: boolean) => boolean;
  exoPlay?: () => void;
  exoPause?: () => void;
  exoSeek?: (sec: number) => void;
  exoSetSpeed?: (speed: number) => void;
  exoSetVolume?: (vol: number, boostPct: number) => void;
  exoSetZoom?: (mode: 'fit' | 'crop' | 'stretch') => void;
  exoSetQuality?: (maxHeight: number, trackIdx: number) => void;
  exoSetAudioTrack?: (trackIdx: number) => void;
  exoSetSubtitleTrack?: (trackIdx: number) => void;
  exoStop?: () => void;
  getAdblockDomains?: () => number;
  refreshAdblock?: () => boolean;
  checkForUpdate?: () => string;
  getUpdateStatus?: () => string;
  installUpdate?: () => boolean;
  castScan?: (reqId: string) => void;
  castTo?: (reqId: string, payloadJson: string) => void;
  getCastProxyBase?: () => string;
  hasNativeDownloader?: () => boolean;
  downloadList?: () => string;
  downloadAdd?: (payloadJson: string) => string;
  downloadPause?: (id: string) => boolean;
  downloadResume?: (id: string) => boolean;
  downloadRemove?: (id: string, keepFile: boolean) => boolean;
  downloadFileUrl?: (id: string) => string;
  getDisplayCapabilities?: () => string;
  exoSetAudioDsp?: (json: string) => void;
  exoSetFrameRateMatch?: (enabled: boolean) => void;
  setAvoidDolbyVision?: (avoid: boolean) => void;
  exoGetCacheStats?: () => string;
}
export interface PartyState {
  playing: boolean;
  time: number;
  rate: number;
  updatedAt: number;
}
export interface PartyRosterPeer {
  peerId: string;
  name: string;
  audio: boolean;
  video: boolean;
  screen?: boolean;
  host?: boolean;
}
export interface PartyCreateResult {
  code: string;
  hostToken: string;
  createdAt: number;
  state: PartyState;
  members: number;
  allowGuestControl?: boolean;
  locked?: boolean;
  roster?: PartyRosterPeer[];
}
export interface PartyRoomInfo {
  code: string;
  title: string;
  url: string;
  type?: StreamType;
  headers?: Record<string, string>;
  state: PartyState;
  members: number;
  serverTimeMs: number;
  allowGuestControl?: boolean;
  locked?: boolean;
  roster?: PartyRosterPeer[];
}
export interface LocalMediaItem {
  id: string;
  name: string;
  title: string;
  year?: number;
  season?: number;
  episode?: number;
  ext: string;
  size: number;
  mtimeMs: number;
  folder: string;
  streamUrl: string;
  subtitles: Array<{ label: string; url: string }>;
}
export type DebridStatusMap = Record<DebridProvider, SanitizedDebridAccount>;
export interface DebridTestResult {
  ok: boolean;
  provider: DebridProvider;
  username?: string;
  premium?: boolean;
  expiresAt?: string;
  error?: string;
}
export interface DebridUnrestrictResult {
  url: string;
  filename?: string;
  sizeBytes?: number;
  streamType: StreamType;
}
export interface PerfDiagnostics {
  nativeLoaded: boolean;
  nativeOps: string[];
  proxy: {
    hits: number;
    misses: number;
    hitRate: number;
    segCacheBytes: number;
    rangeCacheBytes: number;
    rangeHits: number;
    rangeCoalesced?: number;
    prewarmHits?: number;
  };
  homeCache: {
    cachedKeys: number;
    compressedBytes: number;
  };
  epgPrograms: number;
  blocklistSize: number;
  memoryMB: {
    rss: number;
    heapUsed: number;
  };
  prewarmHits?: number;
}
export interface DesktopHardwareCaps {
  gpuAccel: boolean;
  hevc: boolean;
  av1: boolean;
  hdr: boolean;
  platform: string;
}
export interface DesktopLocalFile {
  path: string;
  name: string;
  ext: string;
}
export interface HealthInfo {
  ok: boolean; app: string; version: string; platform?: string; siteEngine?: boolean;
  ips: string[]; port: number; adblock: boolean; ffmpeg?: boolean; hasApk?: boolean;
  pinRequired?: boolean; authenticated?: boolean;
}
type SiteCatalogEntry = { name: string; url: string; group?: string; tags?: string[]; pick?: boolean; index?: boolean; mirrors?: string[] };
type SiteRule = { adblock?: boolean; nativePlayer?: boolean; warp?: boolean; wins?: number; fails?: number };
export interface HomeBootstrap {
  health: HealthInfo; sourceCount: number; history: ResumeEntry[]; favorites: FavoriteEntry[];
  continueList: ContinueEntry[]; myList: MyListItem[]; watched?: WatchedEntry[]; profile?: UserProfile;
  profilesState?: ProfilesState; warp?: WarpStatus;
  debridStatus?: DebridStatusMap; homeRows?: HomeRowConfig[]; autoPlayProfile?: AutoPlayProfile;
  platforms: PlatformService[]; hero: CatalogTitle[];
  catalogs: { movieNew: CatalogTitle[]; moviePopular: CatalogTitle[]; seriesNew: CatalogTitle[] };
  aioRows: Array<{ type: string; id: string; name: string; extra: string }>;
  sportEvents: SportEvent[]; sportChannels: IptvChannel[];
  studioBrands: Array<{ id: string; name: string; color?: string }>;
  kidsBrands: Array<{ id: string; name: string; color?: string }>;
  sites: { rows: Record<string, SiteCatalogEntry[]>; languages?: Record<string, SiteCatalogEntry[]> };
}
export interface StremioCatalogRef {
  addonUrl: string; addonName: string; type: 'movie' | 'series' | 'anime' | 'tv' | 'channel'; id: string; name: string;
  defaultExtra?: string; supportsSearch?: boolean;
}
export interface ProfilesState {
  activeId: string; active: UserProfile; profiles: UserProfile[];
}
export interface DiscoverInfo {
  app: string; version: string; platform: string; hostname: string; port: number; urls: string[];
  stremioUrl: string | null; pinRequired: boolean;
  capabilities?: { siteEngine?: boolean; stremio?: boolean; sync?: boolean; cast?: boolean; downloads?: boolean };
}
export interface DiscoveredServer {
  url: string; name: string; host?: string; port?: number; version?: string; platform?: string;
  pinRequired?: boolean; stremioUrl?: string | null; source: 'native' | 'mdns' | 'recent' | 'probe';
}
export interface PairStartResult { code: string; expiresAt: number; pairUrl: string; qrSvg: string; }
export interface PairStatusResult { status: 'pending' | 'paired' | 'expired'; serverUrl?: string; pin?: string; deviceName?: string; }
export interface SyncSnapshot {
  exportedAt: number; version: number; resume: Record<string, ResumeEntry>;
  favorites: FavoriteEntry[]; myList: MyListItem[]; playlists: IptvPlaylist[]; sites: SiteSource[];
  watched?: WatchedEntry[];
}
export interface SyncMergeResult {
  ok: boolean;
  merged: { resume: number; favorites: number; myList: number; playlists: number; sites: number; watched?: number };
  snapshot: SyncSnapshot;
}
export interface PlatformInfo {
  id: string; label: string; isTv: boolean; isMobile: boolean; isIos: boolean;
  isAndroid: boolean; isSafari: boolean; isDesktop: boolean;
}
export interface PlayerRequest {
  url: string; title: string; type?: StreamType; headers?: Record<string, string>;
  site?: string; siteUrl?: string; pageUrl?: string; live?: boolean; fromStart?: boolean;
  seriesKey?: string; tmdb?: string; imdb?: string; poster?: string; backdrop?: string;
  season?: number; episode?: number; anime?: boolean; next?: { url: string; title: string };
  channels?: Array<{ id: string; playlistId: string; name: string; url: string; logo?: string; group?: string; headers?: Record<string, string> }>;
  channelId?: string; forceProxy?: boolean; siteSession?: string; subtitles?: SiteSubtitle[];
  name?: string; qualityHint?: string; ttfbMs?: number; via?: string; autoReRaced?: boolean;
  backups?: Array<{ url: string; type: StreamType; headers?: Record<string, string>; subtitles?: SiteSubtitle[]; host: string; pageUrl: string; qualityLabel?: string; ttfbMs?: number; label?: string; meta?: StreamMetaTags }>;
  raceContext?: {
    sites: RaceSiteInput[]; title: string; year?: string; cacheKey: string; titleKey?: string;
    imdb?: string; tmdb?: string; anime?: boolean;
    mediaType?: 'movie' | 'series'; season?: number; episode?: number; streamAddons?: string[];
  };
  startSec?: number;
  partyCode?: string;
  partyHostToken?: string;
  chapters?: Array<{ title: string; start: number; end?: number }>;
}
export interface SiteSnapshot {
  id: string; url: string; title: string;
  step: 'idle' | 'loading' | 'searching' | 'starting' | 'ready' | 'failed';
  message: string;
  streams: Array<{ url: string; type: string; label?: string; headers?: Record<string, string> }>;
  servers: Array<{ k: string; label: string; kind: string; on: boolean }>;
  subtitles?: SiteSubtitle[]; hasVideo: boolean; blocked: number; challenged?: boolean; error?: string;
}
export interface CastStream {
  url: string;
  title: string;
  type?: string;
  headers?: Record<string, string>;
  site?: string;
  startSec?: number;
  imdb?: string;
  tmdb?: string;
  mediaType?: 'movie' | 'series';
  season?: number;
  episode?: number;
  poster?: string;
  backdrop?: string;
  live?: boolean;
  subtitles?: Array<{ url: string; lang?: string; label?: string }>;
}
export interface CastDeviceInfo { id: string; kind: 'chromecast' | 'dlna'; name: string; host: string; controlUrl?: string; }
export interface RaceSiteInput { url: string; host: string; search?: boolean; query?: string; has4k?: boolean; }
export interface RaceRequestPayload {
  sites: RaceSiteInput[]; title?: string; year?: string; cacheKey?: string; titleKey?: string;
  imdb?: string; tmdb?: string; mediaType?: 'movie' | 'series'; season?: number; episode?: number;
  streamAddons?: string[]; preferredHost?: string; preferredUrl?: string; skipSticky?: boolean;
  forceFresh?: boolean; maxQuality?: number; meta?: DesktopSiteMeta;
  autoPlayProfile?: AutoPlayProfile;
  enumerate?: boolean; maxResults?: number; enumerateBudgetMs?: number;
}
export interface RaceResult {
  ok: boolean; raceId: string; winner?: RaceStreamCandidate; backups: RaceStreamCandidate[];
  tried: number; elapsedMs: number; fromCache?: boolean; stickyHit?: boolean; error?: string;
}
export interface RaceProgressEvent {
  raceId: string; activeHosts: string[]; tried: number; total: number;
  bestQuality: string; bestHost: string; elapsedMs: number;
  streams?: RaceStreamCandidate[];
}
export interface RaceProgressResponse {
  raceId?: string; cacheKey?: string; active: boolean; activeHosts?: string[];
  tried?: number; total?: number; bestQuality?: string; bestHost?: string; elapsedMs?: number;
  streams?: RaceStreamCandidate[];
}
export interface HostTelemetry { wins: number; fails: number; avgMs: number; avgHeight: number; cooldownUntil: number; challengedUntil: number; }
export interface DesktopSiteMeta { imdb?: string; tmdb?: string; name?: string; poster?: string; backdrop?: string; season?: number; episode?: number; anime?: boolean; }
export interface DesktopBridge {
  openSite(url: string, title?: string, extra?: { search?: string; year?: string; manual?: boolean; meta?: DesktopSiteMeta }): void;
  openSiteChain(sites: Array<{ url: string; host: string; search?: boolean; query?: string }>, title: string, year?: string, meta?: DesktopSiteMeta): void;
  cancelChain(): void;
  onCapturedStreams(cb: (streams: Array<{ url: string; type: string; label?: string; headers?: Record<string, string> }>) => void): (() => void) | void;
  clearCaptured(): void;
  reportPlaying?(): void;
  reportPlayFailed?(): void;
  siteOnlyFallback?(host: string): void;
  scanServers(): void;
  chooseServer(choice: { k: string; label: string; kind: string }): void;
  onServers(cb: (list: Array<{ k: string; label: string; on: boolean; kind: string }>) => void): (() => void) | void;
  onSiteStream(cb: (stream: { url: string; type: string; headers?: Record<string, string>; subtitles?: SiteSubtitle[]; title: string; site?: string; siteUrl?: string; pageUrl?: string } & DesktopSiteMeta) => void): (() => void) | void;
  onSiteSubtitles?(cb: (subs: SiteSubtitle[]) => void): (() => void) | void;
  onChainProgress(cb: (p: { idx: number; total: number; host: string }) => void): (() => void) | void;
  onChainDone(cb: (d: { ok: boolean; host?: string; canceled?: boolean }) => void): (() => void) | void;
  raceSites?(payload: RaceRequestPayload): Promise<RaceResult>;
  warmRace?(payload: RaceRequestPayload): Promise<{ started: boolean; cached: boolean; raceId?: string }>;
  cancelWarmRace?(): void;
  cancelRace?(): void;
  onRaceProgress?(cb: (p: RaceProgressEvent) => void): (() => void) | void;
  onDeepLink?(cb: (url: string) => void): (() => void) | void;
  setPlaybackActive?(active: boolean): void;
  getLanInfo?(): Promise<{ lanUrls: string[]; stremioUrl: string | null; port: number }>;
  platform?: string;
  updateCheck(): Promise<{ ok: boolean; available?: boolean; version?: string; reason?: string }>;
  updateInstall(): Promise<{ ok: boolean; reason?: string }>;
  onUpdateProgress?(cb: (p: { percent: number; bytesPerSecond: number; transferred: number; total: number }) => void): (() => void) | void;
  onUpdateDownloaded?(cb: (info: { version: string }) => void): (() => void) | void;
  toggleFullscreen?(): Promise<boolean>;
  isFullscreen?(): Promise<boolean>;
  detectExternalPlayers?(): Promise<Array<{ id: string; name: string }>>;
  openExternalPlayer?(opts: { url: string; playerId?: string; title?: string; headers?: Record<string, string> }): Promise<{ ok: boolean; player?: string; error?: string }>;
  showSite?(): void;
  setDiscordPresence?(payload: { title: string; subtitle?: string; playing?: boolean; startMs?: number; endMs?: number } | null): Promise<boolean>;
  getHardwareCaps?(): Promise<DesktopHardwareCaps>;
  openLocalFiles?(): Promise<DesktopLocalFile[]>;
  onLocalDrop?(cb: (files: DesktopLocalFile[]) => void): () => void;
  isDesktop: true;
}

const RECENT_SERVERS_KEY = 'easyplay.recentServers';
const PIN_KEY = 'easyplay.pin';
const SWR_PREFIX = 'easyplay.swr.v2:';
const SWR_MAX_KEYS = 32;
const SWR_DEFAULT_STALE_MS = 6 * 3600_000;

const API_CACHE_MAX = 150;
const apiCache = new Map<string, { at: number; ttl: number; staleMs: number; data: unknown }>();
function putApiCache(key: string, entry: { at: number; ttl: number; staleMs: number; data: unknown }): void {
  if (apiCache.has(key)) apiCache.delete(key);
  else if (apiCache.size >= API_CACHE_MAX) {
    const oldest = apiCache.keys().next().value;
    if (oldest !== undefined) apiCache.delete(oldest);
  }
  apiCache.set(key, entry);
}
const inflight = new Map<string, Promise<unknown>>();
let engineProbe: Promise<boolean> | null = null;
let socketSend: ((msg: unknown) => void) | null = null;

const lsGet = (k: string): string => { try { return localStorage.getItem(k) ?? ''; } catch { return ''; } };
const lsSet = (k: string, v: string): void => { try { localStorage.setItem(k, v); } catch { /* storage unavailable */ } };
const lsDel = (k: string): void => { try { localStorage.removeItem(k); } catch { /* storage unavailable */ } };
const queryParam = (name: string): string => {
  try {
    return (new URLSearchParams(window.location.search).get(name) ?? new URLSearchParams(window.location.hash.split('?')[1] ?? '').get(name) ?? '').trim();
  } catch { return ''; }
};
const enc = encodeURIComponent;
const countryCode = (): string => lsGet('easyplay.country');
const countryQuery = (cc = countryCode(), prefix: '?' | '&' = '?'): string => (cc ? `${prefix}country=${enc(cc)}` : '');

function normalizeServerUrl(url: string): string {
  let clean = url.trim().replace(/\/+$/, '');
  if (clean && !/^https?:\/\//i.test(clean)) clean = `http://${clean}`;
  return clean;
}

export function getRecentServers(): string[] {
  try {
    const raw = JSON.parse(lsGet(RECENT_SERVERS_KEY) || '[]');
    return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string' && /^https?:\/\//i.test(x)).slice(0, 5) : [];
  } catch { return []; }
}

export function rememberServer(url: string): void {
  const clean = normalizeServerUrl(url);
  if (!/^https?:\/\//i.test(clean)) return;
  lsSet(RECENT_SERVERS_KEY, JSON.stringify([clean, ...getRecentServers().filter((x) => x !== clean)].slice(0, 5)));
}

export function nativeAndroidBridge(): NativeAndroidBridge | null {
  if (typeof __TV_CLASSIC__ !== 'undefined' && __TV_CLASSIC__) return null;
  return typeof window === 'undefined' ? null : ((window as unknown as { EasyPlayNative?: NativeAndroidBridge }).EasyPlayNative ?? null);
}

function nativeProxyBase(): string {
  if (typeof __TV_CLASSIC__ !== 'undefined' && __TV_CLASSIC__) return '';
  const raw = nativeAndroidBridge()?.getProxyBaseUrl?.() || iosNativeBridge()?.getProxyBaseUrl?.() || '';
  return raw.replace(/\/+$/, '');
}

export function isDesktop(): boolean {
  if (typeof __TV_CLASSIC__ !== 'undefined' && __TV_CLASSIC__) return false;
  const w = window as unknown as { easyplay?: unknown; easyplayDesktop?: unknown };
  return Boolean(w.easyplay || w.easyplayDesktop);
}

export function desktopBridge(): DesktopBridge | null {
  if (typeof __TV_CLASSIC__ !== 'undefined' && __TV_CLASSIC__) return null;
  const w = window as unknown as { easyplay?: DesktopBridge; easyplayDesktop?: Partial<DesktopBridge> };
  if (w.easyplay?.isDesktop) {
    if (w.easyplayDesktop && w.easyplayDesktop !== w.easyplay) {
      return Object.assign({}, w.easyplayDesktop, w.easyplay) as DesktopBridge;
    }
    return w.easyplay;
  }
  if (w.easyplayDesktop) return { ...(w.easyplayDesktop as DesktopBridge), isDesktop: true };
  return null;
}

export function isPackagedClient(): boolean {
  if (typeof window === 'undefined' || isDesktop()) return false;
  const w = window as unknown as { EasyPlayNative?: unknown; Capacitor?: { isNativePlatform?: () => boolean }; tizen?: unknown; webOS?: unknown };
  if (w.EasyPlayNative || w.Capacitor?.isNativePlatform?.() || w.tizen || w.webOS) return true;
  return location.protocol === 'file:' || location.protocol === 'capacitor:' || location.protocol === 'ionic:';
}

export function isStandaloneMode(): boolean {
  if (!isPackagedClient()) return false;
  if ((window as unknown as { EASYPLAY_API?: string }).EASYPLAY_API) return false;
  if (queryParam('server')) return false;
  if (/^https?:\/\//i.test(lsGet('easyplay.server').trim())) return false;
  return true;
}

export function serverBase(): string {
  const injected = (window as unknown as { EASYPLAY_API?: string }).EASYPLAY_API;
  if (injected) return injected.replace(/\/+$/, '');
  const paired = normalizeServerUrl(queryParam('server'));
  if (/^https?:\/\//i.test(paired)) {
    lsSet('easyplay.server', paired);
    rememberServer(paired);
    return paired;
  }
  const stored = normalizeServerUrl(lsGet('easyplay.server'));
  if (/^https?:\/\//i.test(stored)) return stored;
  if (isStandaloneMode()) return '';
  return location.protocol.startsWith('http') ? location.origin : 'http://localhost:8085';
}

function fallbackBase(): string {
  const injected = (window as unknown as { EASYPLAY_API?: string }).EASYPLAY_API;
  if (injected) return injected.replace(/\/+$/, '');
  return location.protocol.startsWith('http') ? location.origin : 'http://localhost:8085';
}

export function setServerBase(url: string): void {
  const clean = normalizeServerUrl(url);
  if (clean) { lsSet('easyplay.server', clean); rememberServer(clean); }
  else lsDel('easyplay.server');
  engineProbe = null;
}

export function getStoredPin(): string {
  const found = queryParam('pin');
  if (found) { lsSet(PIN_KEY, found); return found; }
  return lsGet(PIN_KEY);
}

export function setStoredPin(pin: string): void {
  const clean = pin.trim();
  if (clean) lsSet(PIN_KEY, clean);
  else lsDel(PIN_KEY);
}

const persistKey = (key: string): string => `${SWR_PREFIX}${key}`;

if (typeof window !== 'undefined') {
  void idbWarmFrontCache(80).catch(() => undefined);
}

function readSwr(key: string): { at: number; ttl: number; staleMs: number; data: unknown } | null {
  const idbHit = idbGetSync(key);
  if (idbHit) {
    putApiCache(key, idbHit);
    return idbHit;
  }
  try {
    const raw = localStorage.getItem(persistKey(key));
    if (!raw) return null;
    const p = JSON.parse(raw) as { at?: number; ttl?: number; staleMs?: number; data?: unknown };
    if (typeof p?.at !== 'number' || p.data === undefined) return null;
    const entry = { at: p.at, ttl: typeof p.ttl === 'number' ? p.ttl : 180_000, staleMs: typeof p.staleMs === 'number' ? p.staleMs : SWR_DEFAULT_STALE_MS, data: p.data };
    putApiCache(key, entry);
    idbSet(key, entry);
    return entry;
  } catch { return null; }
}

function writeSwr(key: string, entry: { at: number; ttl: number; staleMs: number; data: unknown }): void {
  idbSet(key, entry);
  // Keep synchronous localStorage mirror strictly for compact boot entries (<= 32 KB);
  // larger catalog payloads persist asynchronously via IndexedDB without blocking the main thread.
  try {
    const serialized = JSON.stringify(entry);
    if (serialized.length > 32_000) return;
    const keys: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k?.startsWith(SWR_PREFIX)) keys.push(k);
    }
    if (keys.length >= SWR_MAX_KEYS && !localStorage.getItem(persistKey(key))) {
      keys.sort();
      for (let i = 0; i < keys.length - SWR_MAX_KEYS + 1; i++) localStorage.removeItem(keys[i]);
    }
    localStorage.setItem(persistKey(key), serialized);
  } catch { /* quota full; IDB still persists it */ }
}

/** Targeted cache invalidation by API path prefix — avoids wiping unrelated catalogs/IDB on minor writes. */
export function invalidateApiCache(prefixes: string[]): void {
  const base = serverBase();
  const fullPrefixes = prefixes.map((p) => `${base}${p}`);
  for (const k of [...apiCache.keys()]) {
    if (fullPrefixes.some((pf) => k.startsWith(pf))) apiCache.delete(k);
  }
  for (const k of [...inflight.keys()]) {
    if (fullPrefixes.some((pf) => k.startsWith(pf))) inflight.delete(k);
  }
  idbDeleteByPrefix(fullPrefixes);
  try {
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const k = localStorage.key(i);
      if (!k?.startsWith(SWR_PREFIX)) continue;
      const raw = k.slice(SWR_PREFIX.length);
      if (fullPrefixes.some((pf) => raw.startsWith(pf))) localStorage.removeItem(k);
    }
  } catch { /* ignore */ }
}

export function clearApiCache(): void {
  apiCache.clear();
  inflight.clear();
  engineProbe = null;
  idbClear();
  try {
    const rm: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k?.startsWith(SWR_PREFIX)) rm.push(k);
    }
    for (const k of rm) localStorage.removeItem(k);
  } catch { /* ignore */ }
}

async function rawReq<T>(base: string, method: string, path: string, body?: unknown): Promise<T> {
  if (!base && typeof location !== 'undefined' && location.protocol === 'file:') {
    throw new Error('No easyPLAY server configured');
  }
  const pin = getStoredPin();
  const headers: Record<string, string> = {};
  if (pin) headers['x-easyplay-pin'] = pin;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(base + path, {
    method,
    headers: Object.keys(headers).length ? headers : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  if (!res.ok) {
    let message = `HTTP ${res.status}`, pinRequired = false;
    try {
      const j = (await res.json()) as { error?: string; pinRequired?: boolean };
      if (j.error) message = j.error;
      if (j.pinRequired) pinRequired = true;
    } catch { /* not json */ }
    if (res.status === 401 && pinRequired && typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('easyplay:pin-required'));
    }
    throw new Error(message);
  }
  if (res.status === 204) return undefined as T;
  if (/text\/html/i.test(res.headers.get('content-type') ?? '')) {
    throw new Error('That address returned a web page instead of an easyPLAY server');
  }
  const text = await res.text();
  if (text.trim().startsWith('<')) throw new Error('That address returned a web page instead of an easyPLAY server');
  return JSON.parse(text) as T;
}

async function req<T>(method: string, path: string, body?: unknown): Promise<T> {
  if (isStandaloneMode()) {
    const { handleStandaloneRequest } = await loadStandalone();
    return handleStandaloneRequest<T>(method, path, body);
  }
  const base = serverBase();
  try {
    return await rawReq<T>(base, method, path, body);
  } catch (err) {
    const stored = lsGet('easyplay.server');
    const canFallback = Boolean((window as unknown as { EASYPLAY_API?: string }).EASYPLAY_API) || (typeof location !== 'undefined' && location.protocol.startsWith('http'));
    if (canFallback && stored && base.replace(/\/+$/, '') === normalizeServerUrl(stored)) {
      const isNetwork = err instanceof TypeError || (err instanceof Error && /fetch|network|ECONN|Failed to fetch/i.test(err.message));
      if (isNetwork) {
        try {
          const recovered = await rawReq<T>(fallbackBase(), method, path, body);
          lsDel('easyplay.server');
          return recovered;
        } catch { /* fall through */ }
      }
    }
    throw err;
  }
}

const get = <T>(path: string): Promise<T> => req<T>('GET', path);
const post = <T>(path: string, body?: unknown): Promise<T> => req<T>('POST', path, body);
const put = <T>(path: string, body?: unknown): Promise<T> => req<T>('PUT', path, body);
const del = <T = void>(path: string): Promise<T> => req<T>('DELETE', path);
const mut = async <T>(method: string, path: string, body?: unknown, prefixes?: string[]): Promise<T> => {
  const res = await req<T>(method, path, body);
  if (prefixes && prefixes.length) invalidateApiCache(prefixes);
  else clearApiCache();
  return res;
};

const cacheKeyFor = (path: string): string => `${serverBase()}${path}`;

export function peekCache<T>(path: string, allowStale = true): T | undefined {
  const key = cacheKeyFor(path);
  const hit = apiCache.get(key) ?? readSwr(key) ?? undefined;
  if (!hit) return undefined;
  const age = Date.now() - hit.at;
  return age < hit.ttl || (allowStale && age < hit.staleMs) ? (hit.data as T) : undefined;
}

export function hydrateCache(path: string, data: unknown, ttlMs = 180_000, persist = false, staleMs = SWR_DEFAULT_STALE_MS): void {
  const key = cacheKeyFor(path);
  const entry = { at: Date.now(), ttl: ttlMs, staleMs, data };
  putApiCache(key, entry);
  if (persist) writeSwr(key, entry);
}

function dedupGet<T>(path: string): Promise<T> {
  const key = `inflight:${cacheKeyFor(path)}`;
  const active = inflight.get(key);
  if (active) return active as Promise<T>;
  const p = get<T>(path).finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}

function cachedReq<T>(path: string, ttlMs = 180_000, opts?: { persist?: boolean; staleMs?: number }): Promise<T> {
  const key = cacheKeyFor(path);
  const staleMs = opts?.staleMs ?? SWR_DEFAULT_STALE_MS;
  const hit = apiCache.get(key) ?? (opts?.persist ? readSwr(key) ?? undefined : undefined);
  const refresh = (): Promise<T> => {
    const active = inflight.get(key);
    if (active) return active as Promise<T>;
    const p = get<T>(path)
      .then((data) => {
        const entry = { at: Date.now(), ttl: ttlMs, staleMs, data };
        putApiCache(key, entry);
        if (opts?.persist) writeSwr(key, entry);
        return data;
      })
      .finally(() => inflight.delete(key));
    inflight.set(key, p);
    return p;
  };
  if (hit) {
    const age = Date.now() - hit.at;
    if (age < hit.ttl) return Promise.resolve(hit.data as T);
    if (age < hit.staleMs) { void refresh().catch(() => undefined); return Promise.resolve(hit.data as T); }
  }
  if (opts?.persist) {
    return idbGet<T>(key).then((idbHit) => {
      if (idbHit) {
        putApiCache(key, idbHit);
        const age = Date.now() - idbHit.at;
        if (age < idbHit.ttl) return idbHit.data;
        if (age < idbHit.staleMs) {
          void refresh().catch(() => undefined);
          return idbHit.data;
        }
      }
      return refresh();
    });
  }
  return refresh();
}

export async function testServerConnection(url: string): Promise<HealthInfo> {
  const clean = normalizeServerUrl(url);
  if (!clean) throw new Error('Enter a server URL first');
  return rawReq<HealthInfo>(clean, 'GET', '/api/health');
}

async function probeDiscoverUrl(baseUrl: string, timeoutMs = 1800): Promise<DiscoverInfo | null> {
  const clean = normalizeServerUrl(baseUrl);
  if (!/^https?:\/\//i.test(clean)) return null;
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  let timer = 0;
  try {
    const timeout = new Promise<null>((resolve) => {
      timer = window.setTimeout(() => { try { ctrl?.abort(); } catch { /* ignore */ } resolve(null); }, timeoutMs);
    });
    const fetchPromise = fetch(`${clean}/api/discover`, ctrl ? { signal: ctrl.signal } : undefined).catch(() => null);
    const res = await Promise.race([fetchPromise, timeout]);
    if (!res || !res.ok || /text\/html/i.test(res.headers.get('content-type') ?? '')) return null;
    const text = await Promise.race([res.text().catch(() => null), timeout]);
    if (!text || text.trim().startsWith('<')) return null;
    const p = JSON.parse(text) as Partial<DiscoverInfo>;
    if (!p || typeof p !== 'object' || (!p.app && !Array.isArray(p.urls))) return null;
    return {
      app: typeof p.app === 'string' ? p.app : 'easyPLAY',
      version: typeof p.version === 'string' ? p.version : '',
      platform: typeof p.platform === 'string' ? p.platform : '',
      hostname: typeof p.hostname === 'string' ? p.hostname : '',
      port: typeof p.port === 'number' ? p.port : 8085,
      urls: Array.isArray(p.urls) ? p.urls.filter((u): u is string => typeof u === 'string') : [clean],
      stremioUrl: typeof p.stremioUrl === 'string' ? p.stremioUrl : null,
      pinRequired: Boolean(p.pinRequired),
      capabilities: p.capabilities
    };
  } catch { return null; } finally { if (timer) window.clearTimeout(timer); }
}

export async function discoverLanServers(): Promise<DiscoveredServer[]> {
  const nativeMap = new Map<string, DiscoveredServer>();
  const probeSet = new Map<string, DiscoveredServer['source']>();
  const add = (rawUrl: string, source: DiscoveredServer['source']): string => {
    const clean = normalizeServerUrl(rawUrl);
    if (!/^https?:\/\//i.test(clean)) return '';
    if (!probeSet.has(clean)) probeSet.set(clean, source);
    return clean;
  };
  const addNativeList = (items: unknown): void => {
    if (!Array.isArray(items)) return;
    for (const it of items as Array<{ name?: string; url?: string; host?: string; port?: number }>) {
      const url = add(it?.url || (it?.host ? `http://${it.host}:${it.port || 8085}` : ''), 'native');
      if (url) nativeMap.set(url, { url, name: (it?.name || it?.host || url.replace(/^https?:\/\//i, '')).trim(), host: it?.host, port: typeof it?.port === 'number' ? it.port : undefined, source: 'native' });
    }
  };
  try { const raw = nativeAndroidBridge()?.discoverServers?.(); if (typeof raw === 'string' && raw.trim()) addNativeList(JSON.parse(raw)); } catch { /* ignore */ }
  try { const ios = (window as unknown as { __easyplayIosServers?: unknown }).__easyplayIosServers; if (Array.isArray(ios)) addNativeList(ios); } catch { /* ignore */ }

  const cur = serverBase();
  if (cur) add(cur, 'recent');
  const stored = lsGet('easyplay.server');
  if (stored) add(stored, 'recent');
  for (const r of getRecentServers()) add(r, 'recent');
  if (typeof location !== 'undefined' && /^https?:$/i.test(location.protocol) && location.origin) add(location.origin, 'probe');
  add('http://easyplay.local:8085', 'mdns');

  const results = await Promise.all([...probeSet.entries()].map(async ([url, source]) => ({ url, source, info: await probeDiscoverUrl(url, 1800) })));
  const byUrl = new Map<string, DiscoveredServer>();
  for (const { url, source, info } of results) {
    const nat = nativeMap.get(url);
    if (info) {
      let host = nat?.host, port = info.port || nat?.port;
      try { const u = new URL(url); host = host || u.hostname; port = port || (u.port ? Number(u.port) : 8085); } catch { /* ignore */ }
      byUrl.set(url, {
        url, name: info.hostname || nat?.name || host || info.app || 'easyPLAY', host, port,
        version: info.version, platform: info.platform, pinRequired: info.pinRequired, stremioUrl: info.stremioUrl,
        source: nat ? 'native' : source
      });
    } else if (nat) byUrl.set(url, nat);
  }
  const rank = (s: DiscoveredServer): number => (s.source === 'native' ? 0 : s.source === 'mdns' ? 1 : s.source === 'recent' ? 2 : 3);
  return [...byUrl.values()].sort((a, b) => rank(a) - rank(b));
}

export function readLocalSyncSnapshot(): SyncSnapshot {
  const rd = <T,>(k: string, fb: T): T => { try { const r = localStorage.getItem(k); return r ? (JSON.parse(r) as T) : fb; } catch { return fb; } };
  const resumeRaw = rd<Record<string, ResumeEntry>>('easyplay.sa.resume', {});
  const watchedRaw = rd<Record<string, WatchedEntry>>('easyplay.sa.watched', {});
  const arr = <T,>(k: string): T[] => { const v = rd<unknown>(k, []); return Array.isArray(v) ? (v as T[]) : []; };
  return {
    exportedAt: Date.now(), version: 1,
    resume: resumeRaw && typeof resumeRaw === 'object' && !Array.isArray(resumeRaw) ? resumeRaw : {},
    favorites: arr<FavoriteEntry>('easyplay.sa.favorites'),
    myList: arr<MyListItem>('easyplay.sa.mylist'),
    playlists: arr<IptvPlaylist>('easyplay.sa.iptv.playlists'),
    sites: arr<SiteSource>('easyplay.sa.sources'),
    watched: watchedRaw && typeof watchedRaw === 'object' && !Array.isArray(watchedRaw) ? Object.values(watchedRaw) : []
  };
}

export function applyLocalSyncSnapshot(snapshot: Partial<SyncSnapshot> | null | undefined): void {
  if (!snapshot || typeof snapshot !== 'object') return;
  const wr = (k: string, v: unknown): void => lsSet(k, JSON.stringify(v));
  if (snapshot.resume && typeof snapshot.resume === 'object' && !Array.isArray(snapshot.resume)) wr('easyplay.sa.resume', snapshot.resume);
  if (Array.isArray(snapshot.favorites)) wr('easyplay.sa.favorites', snapshot.favorites);
  if (Array.isArray(snapshot.myList)) wr('easyplay.sa.mylist', snapshot.myList);
  if (Array.isArray(snapshot.playlists)) wr('easyplay.sa.iptv.playlists', snapshot.playlists);
  if (Array.isArray(snapshot.sites)) wr('easyplay.sa.sources', snapshot.sites);
  if (Array.isArray(snapshot.watched)) {
    const map: Record<string, WatchedEntry> = {};
    for (const w of snapshot.watched) if (w?.key && w.imdb) map[w.key] = w;
    wr('easyplay.sa.watched', map);
  }
  clearApiCache();
}

export function getPlatformInfo(): PlatformInfo {
  const desktop = desktopBridge();
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
  const w = typeof window !== 'undefined'
    ? (window as unknown as { tizen?: unknown; webOS?: unknown; Capacitor?: { isNativePlatform?: () => boolean }; EasyPlayNative?: { isTv?: () => boolean } })
    : {};
  const isTizen = Boolean(w.tizen) || /Tizen/i.test(ua);
  const isWebOS = Boolean(w.webOS) || /Web0S|webOS/i.test(ua);
  const isFireTv = /AFT[A-Z0-9]*|FireTV|Silk/i.test(ua);
  const isAndroidTv = /Android TV|GoogleTV|BRAVIA|SHIELD|MIBOX|CrKey|ADT-/i.test(ua) || Boolean(w.EasyPlayNative?.isTv?.());
  const isTv = isTizen || isWebOS || isFireTv || isAndroidTv || /SMART-TV|SMARTTV|HbbTV|NetCast/i.test(ua);
  const isIos = /iPhone|iPad|iPod/i.test(ua) || (typeof navigator !== 'undefined' && navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const isAndroid = /Android/i.test(ua);
  const isSafari = /Safari/i.test(ua) && !/Chrome|Chromium|CriOS|FxiOS|Edg|Android/i.test(ua);
  const capNative = Boolean(w.Capacitor?.isNativePlatform?.());
  const isDesk = Boolean(desktop);
  const os = desktop?.platform === 'win32' ? 'Windows' : desktop?.platform === 'darwin' ? 'macOS' : desktop?.platform === 'linux' ? 'Linux' : 'Desktop';
  const [id, label] =
    isDesk ? ['desktop', `Desktop (${os})`]
    : isTizen ? ['tizen', 'Samsung TV (Tizen)']
    : isWebOS ? ['webos', 'LG TV (webOS)']
    : isFireTv ? ['firetv', 'Amazon Fire TV']
    : isAndroidTv ? ['androidtv', 'Android TV']
    : isIos ? [capNative ? 'ios-app' : 'ios-safari', capNative ? 'iOS App (Capacitor)' : 'iOS / Safari PWA']
    : isAndroid ? [capNative ? 'android-app' : 'android-web', capNative ? 'Android App' : 'Android Browser / PWA']
    : isSafari ? ['safari', 'Safari (macOS)']
    : ['web', 'Web / PWA'];
  return { id, label, isTv, isMobile: !isTv && (isIos || isAndroid || capNative), isIos, isAndroid, isSafari, isDesktop: isDesk };
}

const pinHeaders = (): Record<string, string> | undefined => { const p = getStoredPin(); return p ? { 'x-easyplay-pin': p } : undefined; };
const withUrlOrLocal = <T>(method: string, path: string, url?: string, body?: unknown): Promise<T> => {
  const clean = url ? normalizeServerUrl(url) : '';
  return clean ? rawReq<T>(clean, method, path, body) : req<T>(method, path, body);
};
const withServerUrl = <T>(method: string, url: string, path: string, body?: unknown): Promise<T> => {
  const clean = normalizeServerUrl(url || serverBase());
  return clean ? rawReq<T>(clean, method, path, body) : Promise.reject(new Error('Enter or discover a server URL first'));
};

export const api = {
  auth: { verify: (pin: string) => post<{ ok: boolean }>('/api/auth/verify', { pin }) },
  data: {
    clear: (what: 'all' | 'favorites' | 'history' | 'continue' | 'mylist' | 'iptv-history' | 'intros' | 'web') =>
      del<{ cleared: string[] }>(`/api/data/${what}`)
  },
  sitesPrefs: {
    get: () => cachedReq<{ plays: Record<string, number>; order: Record<string, string[]> }>('/api/sites/prefs', 60_000),
    played: (siteUrl: string, title: string, host?: string) => post<{ plays: Record<string, number> }>('/api/sites/played', { siteUrl, host, title }),
    setOrder: (kind: 'movie' | 'series' | 'anime', order: string[]) => mut<{ order: Record<string, string[]> }>('PUT', '/api/sites/order', { kind, order }, ['/api/sites/prefs', '/api/deeplinks'])
  },
  siteRules: {
    list: () => get<Record<string, SiteRule>>('/api/site-rules'),
    set: (host: string, rule?: { adblock?: boolean; nativePlayer?: boolean; warp?: boolean }) =>
      mut<Record<string, SiteRule>>('POST', '/api/site-rules', { host, ...(rule ?? {}) }, ['/api/site-rules', '/api/deeplinks']),
    outcome: (host: string, ok: boolean) => post<Record<string, SiteRule>>('/api/site-rules/outcome', { host, ok })
  },
  update: {
    check: (force = false) => get<{ current: string; latest?: string; url?: string; available: boolean; checkedAt?: string; error?: string }>(`/api/update${force ? '?force=1' : ''}`)
  },
  warp: {
    status: () => get<WarpStatus>('/api/warp/status'),
    start: () => post<WarpStatus & { started: boolean; already?: boolean }>('/api/warp/start'),
    stop: () => post<WarpStatus & { stopped: boolean }>('/api/warp/stop')
  },
  warpLog: () => get<{ log: string }>('/api/warp/log?lines=120'),
  health: (): Promise<HealthInfo> => dedupGet('/api/health'),
  home: {
    bootstrap: async (country = ''): Promise<HomeBootstrap> => {
      const cc = country || countryCode();
      const data = await dedupGet<HomeBootstrap>(`/api/home${countryQuery(cc)}`);
      const cSuf = countryQuery(cc, '&'), qSuf = countryQuery(cc, '?');
      if (data.catalogs?.movieNew?.length) hydrateCache(`/api/catalog/movie/list?extra=new${cSuf}`, data.catalogs.movieNew, 300_000, true);
      if (data.catalogs?.moviePopular?.length) hydrateCache(`/api/catalog/movie/list?extra=${cSuf}`, data.catalogs.moviePopular, 300_000, true);
      if (data.catalogs?.seriesNew?.length) hydrateCache(`/api/catalog/series/list?extra=new${cSuf}`, data.catalogs.seriesNew, 300_000, true);
      if (data.platforms?.length) hydrateCache(`/api/catalog/platforms${qSuf}`, data.platforms, 600_000, true);
      if (data.aioRows) hydrateCache('/api/catalog/aio/rows', data.aioRows, 300_000, true);
      if (data.sites && Object.keys(data.sites.rows ?? {}).length > 0) hydrateCache('/api/sources/sites', data.sites, 300_000, true);
      if (data.sportEvents?.length) hydrateCache(`/api/sports/events?country=${enc(cc)}`, { events: data.sportEvents, updatedAt: null }, 120_000);
      hydrateCache(`/api/sports/channels?country=${enc(cc)}`, { channels: data.sportChannels ?? [] }, 120_000);
      if (Array.isArray(data.continueList)) hydrateCache('/api/continue', data.continueList, 20_000);
      if (Array.isArray(data.favorites)) hydrateCache('/api/favorites', data.favorites, 20_000);
      if (Array.isArray(data.myList)) hydrateCache('/api/mylist', data.myList, 20_000);
      if (Array.isArray(data.watched)) hydrateCache('/api/watched', data.watched, 20_000);
      if (data.profilesState) hydrateCache('/api/profiles', data.profilesState, 20_000);
      return data;
    }
  },
  catalog: {
    rows: (type: string, country?: string) =>
      cachedReq<Array<{ key: string; label: string; extra: string; anime?: boolean }>>(`/api/catalog/${type}/rows${country ? `?country=${enc(country)}` : ''}`, 300_000, { persist: true }),
    list: (type: string, extra: string, skip?: number, opts?: { compact?: boolean }) =>
      cachedReq<CatalogTitle[]>(
        `/api/catalog/${type}/list?extra=${enc(extra)}${skip ? `&skip=${skip}` : ''}${opts?.compact ? '&compact=1' : ''}${countryQuery(countryCode(), '&')}`,
        300_000,
        { persist: !skip || skip <= 50 }
      ),
    meta: (type: string, id: string) => cachedReq<CatalogTitle>(`/api/catalog/${type}/meta/${id}${countryQuery()}`, 600_000, { persist: true }),
    similar: (type: string, id: string) => cachedReq<CatalogTitle[]>(`/api/catalog/${type}/similar/${id}${countryQuery()}`, 600_000, { persist: true }),
    recs: (type: string, id: string) =>
      cachedReq<Array<{ key: string; title: string; subtitle: string; extra?: string; items: CatalogTitle[] }>>(`/api/catalog/${type}/recs/${id}${countryQuery()}`, 600_000, { persist: true }),
    aioRows: () => cachedReq<Array<{ type: string; id: string; name: string; extra: string }>>('/api/catalog/aio/rows', 300_000, { persist: true }),
    aioValidate: (url: string) => post<{ ok: boolean; cleanUrl: string; host: string; homeCount: number; error?: string }>('/api/catalog/aio/validate', { url }),
    search: (q: string) => cachedReq<CatalogTitle[]>(`/api/catalog/search?q=${enc(q)}${countryQuery(countryCode(), '&')}`, 60_000),
    skipTimes: (o: { tmdb?: string; imdb?: string; season?: number; episode?: number; anime?: boolean }) => {
      const p = new URLSearchParams();
      if (o.tmdb) p.set('tmdb', o.tmdb);
      if (o.imdb) p.set('imdb', o.imdb);
      if (o.season) p.set('season', String(o.season));
      if (o.episode) p.set('episode', String(o.episode));
      if (o.anime) p.set('anime', '1');
      return cachedReq<SkipPart[]>(`/api/skip-times?${p}`, 3_600_000, { persist: true });
    },
    deeplinks: (tmdb: string, type: string, season = 1, episode = 1, anime = false) =>
      cachedReq<DeeplinkSite[]>(`/api/deeplinks?tmdb=${enc(tmdb)}&type=${type}&season=${season}&episode=${episode}${anime ? '&anime=1' : ''}`, 300_000, { persist: true }),
    platforms: (country?: string) => cachedReq<PlatformService[]>(`/api/catalog/platforms${country ? `?country=${enc(country)}` : ''}`, 600_000, { persist: true }),
    platformList: (id: string, type: string, skip = 0, genre = '') => {
      const cc = countryCode();
      const p = new URLSearchParams({ type });
      if (skip > 0) p.set('skip', String(skip));
      if (genre) p.set('genre', genre);
      if (cc) p.set('country', cc);
      return cachedReq<CatalogTitle[]>(`/api/catalog/platform/${id}/list?${p}`, 600_000, { persist: skip === 0 });
    },
    brands: (platform: string) => cachedReq<Brand[]>(`/api/catalog/brands/${platform}`, 600_000, { persist: true })
  },
  sports: {
    events: (country?: string, refresh?: boolean) =>
      refresh
        ? get<{ events: SportEvent[]; updatedAt: string | null }>(`/api/sports/events?country=${enc(country ?? '')}&refresh=1`)
        : cachedReq<{ events: SportEvent[]; updatedAt: string | null }>(`/api/sports/events?country=${enc(country ?? '')}`, 120_000),
    channels: (country?: string) => cachedReq<{ channels: IptvChannel[] }>(`/api/sports/channels?country=${enc(country ?? '')}`, 120_000)
  },
  tracking: {
    status: () => get<{ trakt: boolean; anilist: boolean; mal: boolean; punchplay: boolean; simkl: { connected: boolean; hasKey: boolean } }>('/api/tracking/status'),
    traktStart: (clientId: string, clientSecret: string) => post<{ user: string; page: string; interval: number }>('/api/tracking/trakt/start', { clientId, clientSecret }),
    traktPoll: () => get<{ result: string }>('/api/tracking/trakt/poll'),
    anilistToken: (token: string) => post<void>('/api/tracking/anilist/token', { token }),
    malToken: (token: string, refreshToken?: string) => post<void>('/api/tracking/mal/token', { token, refreshToken }),
    punchplayStart: () => post<{ user: string; page: string }>('/api/tracking/punchplay/start', {}),
    punchplayPoll: () => get<{ result: string }>('/api/tracking/punchplay/poll'),
    simklKey: (clientId: string) => post<{ connected: boolean; hasKey: boolean }>('/api/tracking/simkl/key', { clientId }),
    simklStart: () => post<{ user: string; page: string }>('/api/tracking/simkl/start', {}),
    simklPoll: () => get<{ result: string }>('/api/tracking/simkl/poll'),
    simklDisconnect: () => post<{ connected: boolean; hasKey: boolean }>('/api/tracking/simkl/disconnect', {}),
    traktDisconnect: () => post<Record<string, unknown>>('/api/tracking/trakt/disconnect', {}),
    anilistDisconnect: () => post<Record<string, unknown>>('/api/tracking/anilist/disconnect', {}),
    malDisconnect: () => post<Record<string, unknown>>('/api/tracking/mal/disconnect', {}),
    punchplayDisconnect: () => post<Record<string, unknown>>('/api/tracking/punchplay/disconnect', {}),
    punchplayScrobble: (o: { action: 'start' | 'pause' | 'stop'; imdb?: string; title?: string; type?: 'movie' | 'series'; season?: number; episode?: number; position?: number; duration?: number; session?: string }) =>
      post<void>('/api/tracking/punchplay/scrobble', o),
    mark: (o: { imdb?: string; type?: 'movie' | 'series'; season?: number; episode?: number; anime?: boolean; progress?: number; title?: string }) =>
      post<void>('/api/tracking/mark', o),
    sync: () => post<{ ok: boolean; providers: string[]; importedWatched: number; importedWatchlist: number; errors: string[] }>('/api/tracking/sync', {})
  },
  watched: {
    list: () => cachedReq<WatchedEntry[]>('/api/watched', 20_000),
    toggle: (o: { imdb: string; type: 'movie' | 'series'; season?: number; episode?: number; title?: string; watched?: boolean }) =>
      mut<{ watched: boolean; entry?: WatchedEntry; list: WatchedEntry[] }>('POST', '/api/watched/toggle', o, ['/api/watched', '/api/home']),
    batch: (o: { imdb: string; season: number; episodes: Array<number | { season?: number; episode: number; title?: string }>; title?: string; watched: boolean }) =>
      mut<{ ok: boolean; count?: number; changed: number; watched: boolean; list: WatchedEntry[] }>('POST', '/api/watched/batch', o, ['/api/watched', '/api/home'])
  },
  mdblist: {
    status: () => get<{ configured: boolean }>('/api/mdblist/status'),
    ratings: (type: 'movie' | 'series', id: string, tmdb?: string) =>
      cachedReq<MdbRatings | null>(`/api/mdblist/ratings/${type}/${enc(id)}${tmdb ? `?tmdb=${enc(tmdb)}` : ''}`, 600_000, { persist: true }),
    lists: () => cachedReq<Array<{ id: string; name: string; items?: number; mediatype?: string }>>('/api/mdblist/lists', 300_000),
    listItems: (id: string) => cachedReq<CatalogTitle[]>(`/api/mdblist/lists/${enc(id)}`, 300_000, { persist: true })
  },
  calendar: {
    list: () => dedupGet<CalendarEpisode[]>('/api/calendar')
  },
  profiles: {
    list: () => cachedReq<ProfilesState>('/api/profiles', 20_000),
    create: (p: { name: string; avatar?: string; color?: string; kids?: boolean }) =>
      mut<{ created: UserProfile } & ProfilesState>('POST', '/api/profiles', p),
    update: (id: string, p: { name?: string; avatar?: string; color?: string; kids?: boolean }) =>
      mut<{ updated: UserProfile } & ProfilesState>('PUT', `/api/profiles/${enc(id)}`, p),
    remove: (id: string) => mut<ProfilesState>('DELETE', `/api/profiles/${enc(id)}`),
    activate: (id: string) => mut<ProfilesState>('POST', '/api/profiles/activate', { id })
  },
  addons: {
    probeCatalog: (url: string) =>
      post<{ ok: boolean; root?: string; name?: string; catalogs?: StremioCatalogRef[]; error?: string }>('/api/addons/catalog/probe', { url }),
    catalogs: () => cachedReq<StremioCatalogRef[]>('/api/addons/catalogs', 300_000, { persist: true }),
    catalogItems: (addon: string, type: StremioCatalogRef['type'], id: string, extra?: string) =>
      cachedReq<CatalogTitle[]>(`/api/addons/catalog/items?addon=${enc(addon)}&type=${type}&id=${enc(id)}${extra ? `&extra=${enc(extra)}` : ''}`, 300_000, { persist: true }),
    refreshNuvio: (id: string) => mut<{ ok: boolean; plugin?: unknown }>('POST', '/api/addons/nuvio/refresh', { id }, ['/api/settings', '/api/addons'])
  },
  settings: {
    get: () => cachedReq<Record<string, unknown>>('/api/settings', 60_000),
    save: (patch: Record<string, unknown>) => mut<Record<string, unknown>>('POST', '/api/settings', patch, ['/api/settings', '/api/home', '/api/catalog', '/api/deeplinks', '/api/sources', '/api/addons'])
  },
  saveSettings: (patch: Record<string, unknown>) => mut<Record<string, unknown>>('POST', '/api/settings', patch, ['/api/settings', '/api/home', '/api/catalog', '/api/deeplinks', '/api/sources', '/api/addons']),
  debridStatus: async (): Promise<DebridStatusMap> => {
    const raw = await get<DebridStatusMap | { providers?: DebridStatusMap; accounts?: DebridStatusMap }>('/api/debrid/status');
    if (raw && typeof raw === 'object') {
      if ('providers' in raw && raw.providers && typeof raw.providers === 'object') return raw.providers;
      if ('accounts' in raw && raw.accounts && typeof raw.accounts === 'object') return raw.accounts;
    }
    return raw as DebridStatusMap;
  },
  debridTest: (provider: DebridProvider, apiKey: string): Promise<DebridTestResult> =>
    post<DebridTestResult>('/api/debrid/test', { provider, apiKey }),
  debridCloud: async (provider?: DebridProvider, refresh?: boolean): Promise<DebridCloudItem[]> => {
    const p = new URLSearchParams();
    if (provider) p.set('provider', provider);
    if (refresh) p.set('refresh', '1');
    const qs = p.toString();
    const raw = await get<DebridCloudItem[] | { items?: DebridCloudItem[] }>(`/api/debrid/cloud${qs ? `?${qs}` : ''}`);
    if (Array.isArray(raw)) return raw;
    return Array.isArray(raw?.items) ? raw.items : [];
  },
  debridUnrestrict: (provider: DebridProvider, link: string): Promise<DebridUnrestrictResult> =>
    post<DebridUnrestrictResult>('/api/debrid/unrestrict', { provider, link }),
  debridMatch: async (title: string, season?: number, episode?: number): Promise<DebridCloudItem[]> => {
    const p = new URLSearchParams();
    if (title) p.set('title', title);
    if (season !== undefined && season > 0) p.set('season', String(season));
    if (episode !== undefined && episode > 0) p.set('episode', String(episode));
    const raw = await get<DebridCloudItem[] | { items?: DebridCloudItem[] }>(`/api/debrid/match?${p.toString()}`);
    if (Array.isArray(raw)) return raw;
    return Array.isArray(raw?.items) ? raw.items : [];
  },
  sources: {
    list: () => dedupGet<SiteSource[]>('/api/sources'),
    add: (s: Partial<SiteSource>) => mut<SiteSource>('POST', '/api/sources', s),
    remove: (id: string) => mut<void>('DELETE', `/api/sources/${id}`),
    import: (preset?: string, url?: string) => mut<{ imported: number }>('POST', '/api/sources/import', { preset, url }),
    importBundle: (url: string) =>
      mut<{ ok: boolean; summary: string; added: { streamAddons: number; catalogAddons?: number; subtitleAddons?: number; nuvioPlugins?: number; aio: boolean; subtitleAddon: boolean; playlists: number; indexes: number } }>(
        'POST',
        '/api/sources/import-bundle',
        { url }
      ),
    searchUrl: (sourceId: string, query: string) => post<{ url: string }>('/api/sources/search-url', { sourceId, query })
  },
  extract: (pageUrl: string) => post<ExtractionResult>('/api/extract', { pageUrl }),
  site: {
    status: () => get<{ available: boolean; why: string; open: number }>('/api/site/status'),
    open: (o: { url: string; title?: string; search?: string; year?: string; autoPlay?: boolean }) => post<SiteSnapshot>('/api/site', o),
    get: (id: string) => get<SiteSnapshot>(`/api/site/${id}`),
    navigate: (id: string, url: string) => post<SiteSnapshot>(`/api/site/${id}/navigate`, { url }),
    scan: (id: string) => post<SiteSnapshot>(`/api/site/${id}/scan`, {}),
    probe: (id: string) => post<SiteSnapshot>(`/api/site/${id}/probe`, {}),
    play: (id: string) => post<SiteSnapshot>(`/api/site/${id}/play`, {}),
    resumePage: (id: string) => post<SiteSnapshot>(`/api/site/${id}/resume-page`, {}),
    backFromPlayer: (id: string) => post<SiteSnapshot>(`/api/site/${id}/back-from-player`, {}),
    choose: (id: string, k: string, label: string, kind: string) => post<SiteSnapshot>(`/api/site/${id}/choose`, { k, label, kind }),
    episode: (id: string, season: number, episode: number) => post<SiteSnapshot>(`/api/site/${id}/episode`, { season, episode }),
    back: (id: string) => post<SiteSnapshot>(`/api/site/${id}/back`, {}),
    input: (id: string, body: Record<string, unknown>) => post<{ ok: boolean }>(`/api/site/${id}/input`, body),
    close: (id: string) => del(`/api/site/${id}`),
    reset: () => post<{ ok: boolean; available: boolean }>('/api/site/reset', {}),
    frameUrl: (id: string) => {
      const pin = getStoredPin();
      return `${serverBase()}/api/site/${id}/frame?t=${Date.now()}${pin ? `&pin=${enc(pin)}` : ''}`;
    },
    race: (payload: RaceRequestPayload) => post<RaceResult>('/api/site/race', payload),
    warmRace: (payload: RaceRequestPayload) => post<{ started: boolean; cached: boolean; raceId?: string }>('/api/site/race/warm', payload),
    cancelWarm: () => del('/api/site/race/warm'),
    raceProgress: (cacheKey?: string) => get<RaceProgressResponse>(`/api/site/race/progress${cacheKey ? `?cacheKey=${enc(cacheKey)}` : ''}`),
    raceStats: () => get<Record<string, HostTelemetry>>('/api/site/race/stats'),
    resetRaceStats: () => del('/api/site/race/stats'),
    cancelRace: (raceId: string, keepSessionId?: string) => del(`/api/site/race/${enc(raceId)}${keepSessionId ? `?keep=${enc(keepSessionId)}` : ''}`)
  },
  streamAddons: {
    probe: (url: string) => post<{ ok: boolean; name?: string; root?: string; hasStream?: boolean; error?: string }>('/api/stream-addons/probe', { url })
  },
  titleSources: {
    list: () => cachedReq<Record<string, TitleSourcePref>>('/api/title-sources', 30_000, { persist: true }),
    save: (body: { key?: string; imdb?: string; tmdb?: string; host: string; siteUrl?: string; pageUrl?: string; qualityHeight?: number; qualityLabel?: string }) =>
      mut<Record<string, TitleSourcePref>>('POST', '/api/title-sources', body, ['/api/title-sources'])
  },
  resolve: (streamUrl: string) => post<{ type: string; qualities: Array<{ url: string; label: string }> }>('/api/extract/resolve', { streamUrl }),
  resume: {
    all: () => get<Record<string, ResumeEntry>>('/api/resume'),
    put: (key: string, entry: Partial<ResumeEntry>) => put<void>(`/api/resume/${enc(key)}`, entry),
    remove: (key: string) => del(`/api/resume/${enc(key)}`),
    history: () => dedupGet<ResumeEntry[]>('/api/history')
  },
  favorites: {
    list: () => cachedReq<FavoriteEntry[]>('/api/favorites', 20_000),
    add: (f: Partial<FavoriteEntry>) => mut<void>('POST', '/api/favorites', f, ['/api/favorites', '/api/home', '/api/deeplinks']),
    remove: (key: string) => mut<void>('DELETE', `/api/favorites/${enc(key)}`, undefined, ['/api/favorites', '/api/home', '/api/deeplinks'])
  },
  typedSources: {
    sites: () => cachedReq<{ rows: Record<string, SiteCatalogEntry[]>; languages?: Record<string, SiteCatalogEntry[]> }>('/api/sources/sites', 300_000, { persist: true }),
    importIndex: () => mut<{ imported: number }>('POST', '/api/sources/import-index', {})
  },
  indexes: {
    list: () => get<SourceIndex[]>('/api/indexes'),
    add: (url?: string, enableDefaults = false) => mut<SourceIndex & { enabledCount?: number }>('POST', '/api/indexes', { url, enableDefaults }),
    refresh: (id: string) => mut<SourceIndex>('POST', `/api/indexes/${id}/refresh`, {}),
    remove: (id: string) => mut<void>('DELETE', `/api/indexes/${id}`),
    addSource: (id: string, sourceId: string) => mut<{ added: boolean }>('POST', `/api/indexes/${id}/add`, { sourceId }),
    removeSource: (id: string, sourceId: string) => mut<{ removed: boolean }>('POST', `/api/indexes/${id}/remove`, { sourceId })
  },
  mylist: {
    list: () => cachedReq<MyListItem[]>('/api/mylist', 20_000),
    toggle: (t: { id: string; name: string; type: 'movie' | 'series'; poster?: string; year?: string }) =>
      mut<{ added: boolean; list: MyListItem[] }>('POST', '/api/mylist', t, ['/api/mylist', '/api/home']),
    remove: (key: string) => mut<void>('DELETE', `/api/mylist/${enc(key)}`, undefined, ['/api/mylist', '/api/home'])
  },
  continueWatching: {
    list: () => cachedReq<ContinueEntry[]>('/api/continue', 20_000),
    put: (key: string, e: Partial<ContinueEntry>) => mut<ContinueEntry>('PUT', `/api/continue/${enc(key)}`, e, ['/api/continue', '/api/home']),
    remove: (key: string) => mut<void>('DELETE', `/api/continue/${enc(key)}`, undefined, ['/api/continue', '/api/home'])
  },
  iptv: {
    playlists: () => dedupGet<IptvPlaylist[]>('/api/iptv/playlists'),
    add: (p: Partial<IptvPlaylist>) => post<IptvPlaylist>('/api/iptv/playlists', p),
    refresh: (id: string) => post<{ channelCount: number }>(`/api/iptv/playlists/${id}/refresh`),
    refreshAll: () => post<{ refreshed: number; channels: number; playlists: IptvPlaylist[] }>('/api/iptv/refresh-all', {}),
    remove: (id: string) => del(`/api/iptv/playlists/${id}`),
    channels: (playlistId: string, opts?: { q?: string; group?: string; language?: string; country?: string; show?: string; limit?: number }) => {
      const p = new URLSearchParams({ playlistId });
      if (opts?.q) p.set('q', opts.q);
      if (opts?.group) p.set('group', opts.group);
      if (opts?.language) p.set('language', opts.language);
      if (opts?.country) p.set('country', opts.country);
      if (opts?.show) p.set('show', opts.show);
      p.set('limit', String(opts?.limit ?? 20000));
      return get<{ groups: string[]; languages: string[]; countries?: string[]; channels: IptvChannel[]; total: number; hidden: number; workingCount?: number; check: { running: boolean; tested: number; total: number; offline: number } }>(`/api/iptv/channels?${p}`);
    },
    markWorking: (id: string) => post<{ ok: boolean }>('/api/iptv/working', { id }),
    check: (playlistId?: string) => post<{ started: boolean; running: boolean; tested: number; total: number; offline: number }>('/api/iptv/check', { playlistId }),
    checkStatus: () => get<{ running: boolean; tested: number; total: number; offline: number }>('/api/iptv/check'),
    offline: () => get<{ total: number; channels: Array<IptvChannel & { playlistName: string }> }>('/api/iptv/offline'),
    restore: (id?: string, all?: boolean) => post<{ restored: number }>('/api/iptv/restore', { id, all }),
    history: () => get<IptvHistoryEntry[]>('/api/iptv/history'),
    recordHistory: (e: { channelId: string; playlistId: string; name: string; logo?: string; group?: string }) => post<IptvHistoryEntry>('/api/iptv/history', e),
    pins: () => get<IptvPin[]>('/api/iptv/pins'),
    pin: (p: { name: string; playlistId?: string; group?: string; language?: string }) => post<{ pin: IptvPin }>('/api/iptv/pins', p),
    unpin: (id: string) => del(`/api/iptv/pins/${id}`),
    epg: (playlistId: string, channelId: string) =>
      get<{ now?: { title: string; stop: string }; next?: { title: string; start: string } }>(`/api/iptv/epg?playlistId=${enc(playlistId)}&channelId=${enc(channelId)}`),
    epgGrid: (playlistId: string, opts?: { start?: number; end?: number; channels?: string[]; limit?: number }) => {
      const p = new URLSearchParams();
      if (opts?.start !== undefined) p.set('start', String(Math.round(opts.start)));
      if (opts?.end !== undefined) p.set('end', String(Math.round(opts.end)));
      if (opts?.channels?.length) p.set('channels', opts.channels.join(','));
      if (opts?.limit !== undefined) p.set('limit', String(opts.limit));
      const qs = p.toString();
      return cachedReq<{ playlistId: string; start: number; end: number; grid: Record<string, EpgProgram[]> }>(
        `/api/iptv/${enc(playlistId)}/epg/grid${qs ? `?${qs}` : ''}`,
        60_000,
        { persist: true, staleMs: 300_000 }
      );
    },
    epgSearch: (playlistId: string, q: string, limit = 60) =>
      get<EpgProgram[]>(`/api/iptv/${enc(playlistId)}/epg/search?q=${enc(q)}&limit=${limit}`),
    prewarm: (urls: Array<{ url: string; headers?: Record<string, string> }>) =>
      post<{ warmed: number }>('/api/iptv/prewarm', { urls: urls.slice(0, 4) }),
    stalkerLink: (playlistId: string, channelId: string) => get<{ url: string }>(`/api/iptv/stalker-link?playlistId=${enc(playlistId)}&channelId=${enc(channelId)}`),
    series: (playlistId: string) => get<Array<Record<string, unknown>>>(`/api/iptv/xtream/${playlistId}/series`),
    episodes: (playlistId: string, seriesId: string) =>
      get<{ seasons: Record<string, Array<{ id: string; title: string; num: number; url: string }>> }>(`/api/iptv/xtream/${playlistId}/series/${seriesId}`)
  },
  prefetchTitle: (body: { type: 'movie' | 'series'; id: string; season?: number; episode?: number }) =>
    post<{ ok: boolean }>('/api/prefetch/title', body),
  party: {
    create: (body: { title: string; url: string; type?: string; headers?: Record<string, string>; hostName?: string; allowGuestControl?: boolean }) =>
      post<PartyCreateResult>('/api/party/create', body),
    get: (code: string) => get<PartyRoomInfo>(`/api/party/${enc(code.trim().toUpperCase())}`),
    setState: (code: string, body: { hostToken?: string; playing: boolean; time: number; rate?: number }) =>
      post<{ ok: boolean; state: PartyState; serverTimeMs: number }>(`/api/party/${enc(code.trim().toUpperCase())}/state`, body)
  },
  local: {
    folders: () => get<{ folders: string[] }>('/api/local/folders'),
    addFolder: (path: string, filePath?: string) =>
      mut<{ ok: boolean; folders: string[]; itemCount: number; matchedItem?: LocalMediaItem }>(
        'POST',
        '/api/local/folders',
        filePath ? { path, filePath } : { path }
      ),
    removeFolder: (path: string) => mut<{ ok: boolean; folders: string[] }>('DELETE', '/api/local/folders', { path }),
    items: (refresh = false) => get<{ items: LocalMediaItem[] }>(`/api/local/items${refresh ? '?refresh=1' : ''}`)
  },
  perf: () => get<PerfDiagnostics>('/api/perf'),
  downloads: {
    list: () => get<DownloadJob[]>('/api/downloads'),
    add: (url: string, title: string, type?: 'hls' | 'dash' | 'file', extra?: { year?: string; quality?: string; headers?: Record<string, string>; connections?: number }) =>
      post<DownloadJob>('/api/downloads', { url, title, type, ...extra }),
    pause: (id: string) => post<void>(`/api/downloads/${id}/pause`, {}),
    resume: (id: string) => post<void>(`/api/downloads/${id}/resume`, {}),
    convert: (id: string) => post<{ ok: boolean; jobs: DownloadJob[] }>(`/api/downloads/${id}/convert`, {}),
    remove: (id: string, keepFile?: boolean) => del(`/api/downloads/${id}${keepFile ? '?file=keep' : ''}`),
    fileUrl: (id: string) => {
      if (isStandaloneMode()) {
        const natUrl = nativeAndroidBridge()?.downloadFileUrl?.(id);
        if (natUrl) return natUrl;
      }
      const pin = getStoredPin();
      return `${serverBase()}/api/downloads/${id}/file${pin ? `?pin=${enc(pin)}` : ''}`;
    }
  },
  subs: {
    search: (query: string, season?: number, episode?: number, imdb?: string, languages?: string) =>
      get<SubtitleCandidate[]>(`/api/subtitles/search?query=${enc(query)}${season ? `&season=${season}` : ''}${episode ? `&episode=${episode}` : ''}${imdb ? `&imdb=${enc(imdb)}` : ''}${languages ? `&languages=${enc(languages)}` : ''}`),
    vtt: async (fileId: string): Promise<string> => {
      if (isStandaloneMode()) {
        if (!fileId.startsWith('ext:')) throw new Error('Server subtitles require a connected PC server');
        const subUrl = fileId.slice(4);
        const pb = nativeProxyBase();
        const res = await fetch(pb ? `${pb}/api/fetch?url=${enc(subUrl)}` : subUrl);
        if (!res.ok) throw new Error(`subtitle HTTP ${res.status}`);
        return res.text();
      }
      const res = await fetch(`${serverBase()}/api/subtitles/${enc(fileId)}`, { headers: pinHeaders() });
      if (!res.ok) throw new Error(`subtitle HTTP ${res.status}`);
      return res.text();
    },
    proxyVtt: async (url: string, headers?: Record<string, string>): Promise<string> => {
      if (url.startsWith('blob:')) {
        const res = await fetch(url);
        if (!res.ok) throw new Error(`subtitle HTTP ${res.status}`);
        return convertSubtitleTextToVtt(await res.text());
      }
      const base = serverBase();
      const origin = typeof location !== 'undefined' && location.origin && location.origin !== 'null' ? location.origin : '';
      const isLocalSub =
        url.startsWith('/api/local/sub/') ||
        (Boolean(base) && url.startsWith(`${base}/api/local/sub/`)) ||
        (Boolean(origin) && url.startsWith(`${origin}/api/local/sub/`));
      if (isLocalSub) {
        const fullUrl = url.startsWith('/') ? `${base}${url}` : url;
        const res = await fetch(fullUrl, { headers: pinHeaders() });
        if (!res.ok) throw new Error(`subtitle HTTP ${res.status}`);
        const text = await res.text();
        return /^WEBVTT\b/.test(text.replace(/^\uFEFF/, '').trim()) ? text : convertSubtitleTextToVtt(text);
      }
      const p = new URLSearchParams({ url });
      if (headers?.referer) p.set('ref', headers.referer);
      if (headers?.['user-agent']) p.set('ua', headers['user-agent']);
      const sa = isStandaloneMode();
      const pb = sa ? nativeProxyBase() : '';
      const res = await fetch(sa ? (pb ? `${pb}/api/fetch?${p}` : url) : `${base}/api/subtitles/proxy?${p}`, sa ? undefined : { headers: pinHeaders() });
      if (!res.ok) throw new Error(`subtitle HTTP ${res.status}`);
      return res.text();
    },
    sync: (url: string, headers: Record<string, string> | undefined, cues: Array<{ start: number; end: number }>) =>
      post<{ offset: number; score: number; audioSeconds: number }>('/api/subsync', { url, headers, cues })
  },
  cast: {
    devices: () => get<CastDeviceInfo[]>('/api/cast/devices'),
    play: (device: CastDeviceInfo, url: string, title: string, type: StreamType) => post<{ ok: boolean; error?: string }>('/api/cast', { device, url, title, type })
  },
  intros: {
    list: () => get<Record<string, { start: number; end: number }>>('/api/intros'),
    set: (key: string, start: number, end: number) => post<void>('/api/intros', { key, start, end }),
    remove: (key: string) => del(`/api/intros/${enc(key)}`)
  },
  discover: (url?: string) => withUrlOrLocal<DiscoverInfo>('GET', '/api/discover', url),
  pairStart: (url: string, info?: { deviceName?: string; platform?: string }) => withServerUrl<PairStartResult>('POST', url, '/api/pair/start', info ?? {}),
  pairStatus: (url: string, code: string) => withServerUrl<PairStatusResult>('GET', url, `/api/pair/status/${enc(code)}`),
  syncSnapshot: (url?: string) => withUrlOrLocal<SyncSnapshot>('GET', '/api/sync/snapshot', url),
  syncMerge: (snapshot: Partial<SyncSnapshot>, url?: string) => withUrlOrLocal<SyncMergeResult>('POST', '/api/sync/merge', url, snapshot),
  ws: (onEvent: (type: string, data: unknown) => void, onStatus?: (connected: boolean) => void, onReady?: (send: (msg: unknown) => void) => void): (() => void) => {
    if (isStandaloneMode()) { onStatus?.(true); return () => undefined; }
    let ws: WebSocket | null = null, closed = false, retry = 2000, opened = false, retryTimer = 0;
    const schedule = (wait: number): void => {
      if (closed) return;
      window.clearTimeout(retryTimer);
      retryTimer = window.setTimeout(connect, wait);
      retry = Math.min(wait * 2, 30_000);
    };
    const connect = (): void => {
      if (closed) return;
      const httpBase = serverBase();
      if (!httpBase && typeof location !== 'undefined' && location.protocol === 'file:') { onStatus?.(false); return; }
      const pin = getStoredPin();
      const wsUrl = `${httpBase.replace(/^http/i, 'ws')}/ws${pin ? `?pin=${enc(pin)}` : ''}`;
      opened = false;
      try { ws = new WebSocket(wsUrl); } catch { schedule(retry); return; }
      ws.onopen = () => {
        opened = true;
        retry = 2000;
        onStatus?.(true);
        try { socketSend = (msg) => ws?.send(JSON.stringify(msg)); onReady?.(socketSend); } catch { /* socket closed */ }
      };
      ws.onmessage = (ev) => {
        try { const msg = JSON.parse(ev.data as string) as { type: string; data: unknown }; onEvent(msg.type, msg.data); } catch { /* bad frame */ }
      };
      ws.onclose = () => {
        socketSend = null;
        onStatus?.(false);
        if (!closed) schedule(opened ? retry : Math.max(retry, 4000));
      };
      ws.onerror = () => ws?.close();
    };
    const onWake = (): void => {
      if (closed) return;
      if (typeof document !== 'undefined' && document.hidden) return;
      if (!ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
        retry = 1000;
        window.clearTimeout(retryTimer);
        connect();
      }
    };
    if (typeof window !== 'undefined') window.addEventListener('online', onWake);
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onWake);
    connect();
    return () => {
      closed = true;
      window.clearTimeout(retryTimer);
      if (typeof window !== 'undefined') window.removeEventListener('online', onWake);
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onWake);
      socketSend = null;
      ws?.close();
    };
  }
};

export function sendToServer(msg: unknown): void {
  // Standalone phones/TVs (no host server): Watch Party frames go through the encrypted serverless relay
  if (msg && typeof msg === 'object' && String((msg as { type?: unknown }).type ?? '').startsWith('party:') && (!socketSend || isStandaloneMode())) {
    void loadPartyEngine().then((m) => m.relayHandle(msg as Record<string, unknown>)).catch(() => undefined);
    return;
  }
  try { socketSend?.(msg); } catch { /* socket gone */ }
}

export function clientIdentity(): { id: string; name: string; kind: string } {
  const p = getPlatformInfo();
  const base =
    p.id === 'tizen' ? { name: 'Samsung TV', kind: 'tv' }
    : p.id === 'webos' ? { name: 'LG TV', kind: 'tv' }
    : p.id === 'firetv' ? { name: 'Fire TV', kind: 'tv' }
    : p.id === 'androidtv' ? { name: 'Android TV', kind: 'tv' }
    : p.isTv ? { name: 'Smart TV', kind: 'tv' }
    : p.isAndroid ? { name: 'Android device', kind: 'phone' }
    : p.isIos ? { name: 'iPhone / iPad', kind: 'phone' }
    : { name: 'This computer', kind: 'desktop' };
  const randId = () => `c-${Math.random().toString(36).slice(2, 10)}`;
  let id = lsGet('easyplay.clientId');
  if (!id) { id = randId(); lsSet('easyplay.clientId', id); }
  return { id, name: lsGet('easyplay.clientName') || base.name, kind: base.kind };
}

export const screenClients = {
  list: () => get<Array<{ id: string; name: string; kind: string }>>('/api/clients'),
  castTo: (targetId: string, from: { id: string; name: string }, stream: CastStream) =>
    post<{ ok: boolean; target: string }>('/api/cast-to', { targetId, from, stream })
};

export function playUrl(reqt: PlayerRequest): { url: string; proxied: boolean } {
  if (reqt.url.startsWith('blob:')) return { url: reqt.url, proxied: false };
  const sa = isStandaloneMode();
  const base = serverBase();
  const origin = typeof location !== 'undefined' && location.origin && location.origin !== 'null' ? location.origin : '';
  const isLocalApiStream =
    reqt.url.startsWith('/api/local/stream/') ||
    reqt.url.startsWith('/api/downloads/') ||
    (Boolean(base) && (reqt.url.startsWith(`${base}/api/local/stream/`) || reqt.url.startsWith(`${base}/api/downloads/`))) ||
    (Boolean(origin) && (reqt.url.startsWith(`${origin}/api/local/stream/`) || reqt.url.startsWith(`${origin}/api/downloads/`)));
  if (isLocalApiStream) {
    let outUrl = reqt.url.startsWith('/') && base ? `${base}${reqt.url}` : reqt.url;
    if (!sa) {
      const pin = getStoredPin();
      if (pin && !/[?&]pin=/i.test(outUrl)) {
        outUrl += `${outUrl.indexOf('?') >= 0 ? '&' : '?'}pin=${enc(pin)}`;
      }
    }
    return { url: outUrl, proxied: false };
  }
  const h = reqt.headers;
  const ua = h?.['user-agent'], ref = h?.referer, originHdr = h?.origin, ck = h?.cookie;
  const saProxy = sa ? nativeProxyBase() : '';
  const needsManifest = reqt.type === 'hls' || reqt.type === 'dash' || /\.(m3u8|mpd)(\?|#|$)/i.test(reqt.url);
  const needsProxy = Boolean(reqt.forceProxy || ua || ref || originHdr || ck || isImageStreamUrl(reqt.url));
  const useProxy = sa ? Boolean(saProxy && (needsProxy || needsManifest)) : needsProxy || getPlatformInfo().isTv;
  if (!useProxy) return { url: reqt.url, proxied: false };
  const p = new URLSearchParams({ url: reqt.url });
  if (ua) p.set('ua', ua);
  if (ref) p.set('ref', ref);
  if (originHdr) p.set('origin', originHdr);
  if (ck) p.set('ck', ck);
  if (!sa) { const pin = getStoredPin(); if (pin) p.set('pin', pin); }
  return { url: `${sa ? saProxy : base}/api/proxy?${p}`, proxied: true };
}

export function siteEngineAvailable(): Promise<boolean> {
  if (!engineProbe) engineProbe = api.site.status().then((s) => s.available).catch(() => false);
  return engineProbe;
}

export async function copyText(text: string): Promise<boolean> {
  try { if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(text); return true; } } catch { /* fallback */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    Object.assign(ta.style, { position: 'fixed', left: '-9999px' });
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch { return false; }
}

const prefetchedTitles = new Set<string>();
let prefetchTimer: number | undefined;

export function cancelPrefetchTitle(): void {
  if (prefetchTimer !== undefined) {
    window.clearTimeout(prefetchTimer);
    prefetchTimer = undefined;
  }
}

export function prefetchTitle(type: string, id: string, season?: number, episode?: number): void {
  if (!id) return;
  const normType: 'movie' | 'series' = type === 'series' ? 'series' : 'movie';
  const key = `${normType}:${id}`;
  if (prefetchedTitles.has(key)) return;
  cancelPrefetchTitle();
  prefetchTimer = window.setTimeout(() => {
    prefetchTimer = undefined;
    if (prefetchedTitles.has(key)) return;
    if (prefetchedTitles.size >= 100) {
      const oldest = prefetchedTitles.values().next().value;
      if (oldest !== undefined) prefetchedTitles.delete(oldest);
    }
    prefetchedTitles.add(key);
    void import('./screens/title').catch(() => undefined);
    if (!isStandaloneMode()) {
      void api.prefetchTitle({ type: normType, id, season, episode }).catch(() => undefined);
    }
    void api.catalog.meta(normType, id).then((meta) => {
      if (meta?.tmdb) void api.catalog.deeplinks(meta.tmdb, normType, season ?? 1, episode ?? 1, Boolean(meta.anime)).catch(() => undefined);
    }).catch(() => undefined);
  }, 90);
}

interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}
let deferredInstallPrompt: BeforeInstallPromptEvent | null = null;
const pwaInstallListeners = new Set<(ready: boolean) => void>();

if (typeof window !== 'undefined') {
  window.addEventListener('beforeinstallprompt', (ev) => {
    ev.preventDefault();
    deferredInstallPrompt = ev as BeforeInstallPromptEvent;
    for (const cb of pwaInstallListeners) cb(true);
  });
  window.addEventListener('appinstalled', () => {
    deferredInstallPrompt = null;
    for (const cb of pwaInstallListeners) cb(false);
  });
}

export const canInstallPwa = (): boolean => deferredInstallPrompt !== null;
export const onPwaInstallChange = (cb: (ready: boolean) => void): (() => void) => {
  pwaInstallListeners.add(cb);
  return () => pwaInstallListeners.delete(cb);
};
export async function promptInstallPwa(): Promise<boolean> {
  if (!deferredInstallPrompt) return false;
  const ev = deferredInstallPrompt;
  deferredInstallPrompt = null;
  for (const cb of pwaInstallListeners) cb(false);
  await ev.prompt();
  return (await ev.userChoice.catch(() => ({ outcome: 'dismissed' as const }))).outcome === 'accepted';
}
