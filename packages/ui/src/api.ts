import { loadPartyEngine, loadStandalone } from './tv-vendor';
import { normalizePartyCode, unwrapShareablePartyUrl } from './player/party-utils';
import {
  convertSubtitleTextToVtt, decodeSubtitleBytes, isImageStreamUrl, normalizeAndConvertSubtitleToVtt,
  type Brand, type CalendarEpisode, type CatalogTitle, type ContinueEntry, type DebridCloudItem,
  type DebridProvider, type DeeplinkSite, type DownloadJob,
  type EpgProgram, type ExtractionResult, type FavoriteEntry, type IptvChannel, type IptvHistoryEntry, type IptvPin,
  type IptvPlaylist, type MdbBatchEntry, type MdbRatings, type MyListItem, type PlatformService, type ResumeEntry,
  type SiteSource, type SkipPart, type SourceIndex, type SportEvent,
  type SubtitleCandidate, type TitleSourcePref, type UserProfile, type WatchedEntry
} from '@easyplay/core';
import { idbClear, idbDeleteByPrefix, idbGet, idbGetSync, idbSet, idbWarmFrontCache } from './idb-cache';
import { lsDel, lsGet, lsSet, readJsonLs, writeJsonLs } from './storage';
import { iosNativeBridge } from './tv-native';
import type {
  CastDeviceInfo, CastStream, DebridStatusMap, DebridTestResult, DebridUnrestrictResult,
  DesktopBridge, DesktopHardwareCaps, DesktopLocalFile, DesktopSiteMeta, DiscoveredServer,
  DiscoverInfo, HealthInfo, HomeBootstrap, HostTelemetry, LocalMediaItem, NativeAndroidBridge, NativeIosBridge,
  PairStartResult, PairStatusResult, PartyAmbiance, PartyCreateResult, PartyMediaMeta, PartyRoomInfo, PartyRosterPeer, PartyState,
  PerfDiagnostics, PlatformInfo, PlayerRequest, RaceProgressEvent, RaceProgressResponse,
  RaceRequestPayload, RaceResult, RaceSiteInput, SiteCatalogEntry, SiteRule, SiteSnapshot,
  StreamType, StremioCatalogRef, ProfilesState, SyncMergeResult, SyncSnapshot, UpdateCheckResult, WarpStatus
} from './api-types';

export * from './api-types';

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

export function buildQuery(params: Record<string, string | number | boolean | null | undefined>): URLSearchParams {
  const p = new URLSearchParams();
  for (const k in params) {
    if (!Object.prototype.hasOwnProperty.call(params, k)) continue;
    const v = params[k];
    if (v !== undefined && v !== null) p.set(k, String(v));
  }
  return p;
}

export function getStoredPin(): string {
  const found = queryParam('pin').trim();
  if (found && found !== '••••') { lsSet(PIN_KEY, found); return found; }
  const stored = lsGet(PIN_KEY).trim();
  if (stored === '••••') { lsDel(PIN_KEY); return ''; }
  return stored;
}

export function setStoredPin(pin: string): void {
  const clean = pin.trim();
  if (clean === '••••') return;
  if (clean) lsSet(PIN_KEY, clean);
  else lsDel(PIN_KEY);
}

const persistKey = (key: string): string => `${SWR_PREFIX}${key}`;

if (typeof window !== 'undefined') {
  void idbWarmFrontCache(140).catch(() => undefined);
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

async function rawReq<T>(base: string, method: string, path: string, body?: unknown, opts?: { priority?: 'low' | 'high' }): Promise<T> {
  if (!base && typeof location !== 'undefined' && location.protocol === 'file:') {
    throw new Error('No easyPLAY server configured');
  }
  const pin = getStoredPin();
  const headers: Record<string, string> = {};
  if (pin) headers['x-easyplay-pin'] = pin;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const init: RequestInit & { priority?: 'low' | 'high' } = {
    method,
    headers: Object.keys(headers).length ? headers : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined
  };
  if (opts?.priority) init.priority = opts.priority;
  const res = await fetch(base + path, init);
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

async function req<T>(method: string, path: string, body?: unknown, opts?: { priority?: 'low' | 'high' }): Promise<T> {
  if (isStandaloneMode()) {
    const { handleStandaloneRequest } = await loadStandalone();
    return handleStandaloneRequest<T>(method, path, body);
  }
  const base = serverBase();
  try {
    return await rawReq<T>(base, method, path, body, opts);
  } catch (err) {
    const stored = lsGet('easyplay.server');
    const canFallback = Boolean((window as unknown as { EASYPLAY_API?: string }).EASYPLAY_API) || (typeof location !== 'undefined' && location.protocol.startsWith('http'));
    if (canFallback && stored && base.replace(/\/+$/, '') === normalizeServerUrl(stored)) {
      const isNetwork = err instanceof TypeError || (err instanceof Error && /fetch|network|ECONN|Failed to fetch/i.test(err.message));
      if (isNetwork) {
        try {
          const recovered = await rawReq<T>(fallbackBase(), method, path, body, opts);
          lsDel('easyplay.server');
          return recovered;
        } catch { /* fall through */ }
      }
    }
    throw err;
  }
}

const get = <T>(path: string, priority?: 'low' | 'high'): Promise<T> => req<T>('GET', path, undefined, priority ? { priority } : undefined);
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

function cachedReq<T>(
  path: string,
  ttlMs = 180_000,
  opts?: { persist?: boolean; staleMs?: number; skipEmptyArray?: boolean; priority?: 'low' | 'high' }
): Promise<T> {
  const key = cacheKeyFor(path);
  const staleMs = opts?.staleMs ?? SWR_DEFAULT_STALE_MS;
  const isEmptySkip = (v: unknown): boolean => Boolean(opts?.skipEmptyArray && Array.isArray(v) && v.length === 0);
  const hit = apiCache.get(key) ?? (opts?.persist ? readSwr(key) ?? undefined : undefined);
  const refresh = (prio?: 'low' | 'high'): Promise<T> => {
    const active = inflight.get(key);
    if (active) return active as Promise<T>;
    const p = get<T>(path, prio ?? opts?.priority)
      .then((data) => {
        if (!isEmptySkip(data)) {
          const entry = { at: Date.now(), ttl: ttlMs, staleMs, data };
          putApiCache(key, entry);
          if (opts?.persist) writeSwr(key, entry);
        }
        return data;
      })
      .finally(() => inflight.delete(key));
    inflight.set(key, p);
    return p;
  };
  if (hit && !isEmptySkip(hit.data)) {
    const age = Date.now() - hit.at;
    if (age < hit.ttl) return Promise.resolve(hit.data as T);
    if (age < hit.staleMs) { void refresh('low').catch(() => undefined); return Promise.resolve(hit.data as T); }
  }
  if (opts?.persist) {
    return idbGet<T>(key).then((idbHit) => {
      if (idbHit && !isEmptySkip(idbHit.data)) {
        putApiCache(key, idbHit);
        const age = Date.now() - idbHit.at;
        if (age < idbHit.ttl) return idbHit.data;
        if (age < idbHit.staleMs) {
          void refresh('low').catch(() => undefined);
          return idbHit.data;
        }
      }
      return refresh();
    });
  }
  return refresh();
}

export const catalogRowsCachePath = (type: string, country?: string): string =>
  `/api/catalog/${type}/rows${country ? `?country=${enc(country)}` : ''}`;

export const catalogListCachePath = (type: string, extra: string, skip?: number, compact?: boolean, fastOnly?: boolean): string => {
  const isPerson = extra.startsWith('person=');
  return `/api/catalog/${type}/list?extra=${enc(extra)}${skip ? `&skip=${skip}` : ''}${compact ? '&compact=1' : ''}${fastOnly && isPerson ? '&fast=1' : ''}${isPerson ? '' : countryQuery(countryCode(), '&')}`;
};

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
  const resumeRaw = readJsonLs<Record<string, ResumeEntry>>('easyplay.sa.resume', {});
  const watchedRaw = readJsonLs<Record<string, WatchedEntry>>('easyplay.sa.watched', {});
  const arr = <T,>(k: string): T[] => { const v = readJsonLs<unknown>(k, []); return Array.isArray(v) ? (v as T[]) : []; };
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
  if (snapshot.resume && typeof snapshot.resume === 'object' && !Array.isArray(snapshot.resume)) writeJsonLs('easyplay.sa.resume', snapshot.resume);
  if (Array.isArray(snapshot.favorites)) writeJsonLs('easyplay.sa.favorites', snapshot.favorites);
  if (Array.isArray(snapshot.myList)) writeJsonLs('easyplay.sa.mylist', snapshot.myList);
  if (Array.isArray(snapshot.playlists)) writeJsonLs('easyplay.sa.iptv.playlists', snapshot.playlists);
  if (Array.isArray(snapshot.sites)) writeJsonLs('easyplay.sa.sources', snapshot.sites);
  if (Array.isArray(snapshot.watched)) {
    const map: Record<string, WatchedEntry> = {};
    for (const w of snapshot.watched) if (w?.key && w.imdb) map[w.key] = w;
    writeJsonLs('easyplay.sa.watched', map);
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

const qs = (params: Record<string, string | number | boolean | undefined>): string => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== '' && v !== false && v !== 0) p.set(k, v === true ? '1' : String(v));
  }
  return p.toString();
};

const partyTransports = new Map<string, 'server' | 'relay'>();

export function getPartyTransport(code: string): 'server' | 'relay' | null {
  const clean = normalizePartyCode(code);
  return clean ? (partyTransports.get(clean) ?? null) : null;
}

export function setPartyTransport(code: string, transport: 'server' | 'relay' | null): void {
  const clean = normalizePartyCode(code);
  if (!clean) return;
  if (!transport) partyTransports.delete(clean);
  else partyTransports.set(clean, transport);
}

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
    check: (force = false) => get<UpdateCheckResult>(`/api/update${force ? '?force=1' : ''}`)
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
      const longRows: Array<[string, unknown, number, boolean]> = [
        [`/api/catalog/movie/list?extra=new${cSuf}`, data.catalogs?.movieNew, 300_000, true],
        [`/api/catalog/movie/list?extra=${cSuf}`, data.catalogs?.moviePopular, 300_000, true],
        [`/api/catalog/series/list?extra=new${cSuf}`, data.catalogs?.seriesNew, 300_000, true],
        [`/api/catalog/platforms${qSuf}`, data.platforms, 600_000, true],
        ['/api/catalog/aio/rows', data.aioRows, 300_000, true],
        [`/api/sports/events?country=${enc(cc)}`, data.sportEvents?.length ? { events: data.sportEvents, updatedAt: null } : null, 120_000, false],
        ['/api/continue', data.continueList, 20_000, false],
        ['/api/favorites', data.favorites, 20_000, false],
        ['/api/mylist', data.myList, 20_000, false],
        ['/api/watched', data.watched, 20_000, false],
        ['/api/profiles', data.profilesState, 20_000, false]
      ];
      for (const [k, val, ttl, persist] of longRows) {
        if (val && (!Array.isArray(val) || val.length > 0)) hydrateCache(k, val, ttl, persist);
      }
      if (data.sites && Object.keys(data.sites.rows ?? {}).length > 0) hydrateCache('/api/sources/sites', data.sites, 300_000, true);
      hydrateCache(`/api/sports/channels?country=${enc(cc)}`, { channels: data.sportChannels ?? [] }, 120_000);
      return data;
    }
  },
  catalog: {
    rows: (type: string, country?: string, opts?: { priority?: 'low' | 'high' }) =>
      cachedReq<Array<{ key: string; label: string; extra: string; anime?: boolean }>>(catalogRowsCachePath(type, country), 300_000, { persist: true, priority: opts?.priority }),
    list: (type: string, extra: string, skip?: number, opts?: { compact?: boolean; priority?: 'low' | 'high'; fastOnly?: boolean }) => {
      const isPerson = extra.startsWith('person=');
      return cachedReq<CatalogTitle[]>(
        catalogListCachePath(type, extra, skip, opts?.compact, opts?.fastOnly),
        300_000,
        { persist: (!skip || skip <= 50) && !opts?.fastOnly, skipEmptyArray: isPerson || !skip, priority: opts?.priority }
      );
    },
    meta: (type: string, id: string, opts?: { priority?: 'low' | 'high' }) =>
      cachedReq<CatalogTitle>(`/api/catalog/${type}/meta/${id}${countryQuery()}`, 600_000, { persist: true, priority: opts?.priority })
        .then((m) => {
          if (m?.people) {
            for (let i = 0; i < m.people.length; i++) {
              const p = m.people[i];
              if (p?.name && p.photo) seedPersonPhoto(p.name, p.photo);
            }
          }
          return m;
        }),
    cast: (type: string, id: string, names?: string[]) => {
      const cleanNames = (names ?? []).map((n) => n.trim()).filter(Boolean).slice(0, 12);
      const q = cleanNames.length ? `?names=${enc(cleanNames.join('|'))}` : '';
      return cachedReq<Array<{ name: string; character?: string; photo?: string }>>(
        `/api/catalog/${type}/cast/${enc(id)}${q}`,
        600_000,
        { persist: true, skipEmptyArray: true, priority: 'low' }
      ).then((arr) => {
        for (let i = 0; i < (arr?.length ?? 0); i++) {
          const p = arr[i];
          if (p?.name && p.photo) seedPersonPhoto(p.name, p.photo);
        }
        return arr;
      });
    },
    personPhotos: (names: string[]) => {
      const cleanNames = names.map((n) => n.trim()).filter(Boolean).slice(0, 12);
      if (!cleanNames.length) return Promise.resolve<Record<string, string>>({});
      return cachedReq<Record<string, string>>(
        `/api/catalog/people/photos?names=${enc(cleanNames.join('|'))}`,
        3_600_000,
        { persist: true, priority: 'low' }
      ).then((map) => {
        if (map) {
          const keys = Object.keys(map);
          for (let i = 0; i < keys.length; i++) {
            const k = keys[i];
            if (map[k]) seedPersonPhoto(k, map[k]);
          }
        }
        return map;
      });
    },
    similar: (type: string, id: string) => cachedReq<CatalogTitle[]>(`/api/catalog/${type}/similar/${id}${countryQuery()}`, 600_000, { persist: true }),
    recs: (type: string, id: string) =>
      cachedReq<Array<{ key: string; title: string; subtitle: string; extra?: string; items: CatalogTitle[] }>>(`/api/catalog/${type}/recs/${id}${countryQuery()}`, 600_000, { persist: true }),
    aioRows: () => cachedReq<Array<{ type: string; id: string; name: string; extra: string }>>('/api/catalog/aio/rows', 300_000, { persist: true }),
    aioValidate: (url: string) => post<{ ok: boolean; cleanUrl: string; host: string; homeCount: number; error?: string }>('/api/catalog/aio/validate', { url }),
    search: (q: string, skip?: number) => skip && skip > 0
      ? cachedReq<CatalogTitle[]>(`/api/catalog/search?q=${enc(q)}&skip=${skip}${countryQuery(countryCode(), '&')}`, 60_000)
      : cachedReq<CatalogTitle[]>(`/api/catalog/search?q=${enc(q)}${countryQuery(countryCode(), '&')}`, 60_000),
    skipTimes: (o: { tmdb?: string; imdb?: string; season?: number; episode?: number; anime?: boolean }) =>
      cachedReq<SkipPart[]>(`/api/skip-times?${qs(o)}`, 3_600_000, { persist: true }),
    deeplinks: (tmdb: string, type: string, season = 1, episode = 1, anime = false, imdb?: string) =>
      cachedReq<DeeplinkSite[]>(`/api/deeplinks?tmdb=${enc(tmdb)}${imdb ? `&imdb=${enc(imdb)}` : ''}&type=${type}&season=${season}&episode=${episode}${anime ? '&anime=1' : ''}`, 300_000, { persist: true }),
    platforms: (country?: string) => cachedReq<PlatformService[]>(`/api/catalog/platforms${country ? `?country=${enc(country)}` : ''}`, 600_000, { persist: true }),
    platformList: (id: string, type: string, skip = 0, genre = '', opts?: { priority?: 'low' | 'high' }) =>
      cachedReq<CatalogTitle[]>(`/api/catalog/platform/${id}/list?${qs({ type, skip, genre, country: countryCode() })}`, 600_000, { persist: skip === 0, priority: opts?.priority }),
    brands: (platform: string) => cachedReq<Brand[]>(`/api/catalog/brands/${platform}`, 600_000, { persist: true, skipEmptyArray: true })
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
    batch: (ids: string[]) => post<Record<string, MdbBatchEntry>>('/api/mdblist/batch', { ids }),
    lists: () => cachedReq<Array<{ id: string; name: string; items?: number; mediatype?: string }>>('/api/mdblist/lists', 300_000),
    listItems: (id: string) => cachedReq<CatalogTitle[]>(`/api/mdblist/lists/${enc(id)}`, 300_000, { persist: true })
  },
  calendar: {
    list: () => dedupGet<CalendarEpisode[]>('/api/calendar')
  },
  profiles: {
    list: () => cachedReq<ProfilesState>('/api/profiles', 20_000),
    create: (p: { name: string; avatar?: string; color?: string; kids?: boolean }) =>
      mut<{ created: UserProfile } & ProfilesState>('POST', '/api/profiles', p, ['/api/profiles', '/api/home']),
    update: (id: string, p: { name?: string; avatar?: string; color?: string; kids?: boolean }) =>
      mut<{ updated: UserProfile } & ProfilesState>('PUT', `/api/profiles/${enc(id)}`, p, ['/api/profiles', '/api/home']),
    remove: (id: string) =>
      mut<ProfilesState>('DELETE', `/api/profiles/${enc(id)}`, undefined, ['/api/profiles', '/api/home', '/api/continue', '/api/mylist', '/api/favorites', '/api/watched', '/api/calendar']),
    activate: (id: string) =>
      mut<ProfilesState>('POST', '/api/profiles/activate', { id }, ['/api/profiles', '/api/home', '/api/continue', '/api/mylist', '/api/favorites', '/api/watched', '/api/calendar'])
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
    const q = qs({ provider, refresh });
    const raw = await get<DebridCloudItem[] | { items?: DebridCloudItem[] }>(`/api/debrid/cloud${q ? `?${q}` : ''}`);
    return Array.isArray(raw) ? raw : Array.isArray(raw?.items) ? raw.items : [];
  },
  debridUnrestrict: (provider: DebridProvider, link: string): Promise<DebridUnrestrictResult> =>
    post<DebridUnrestrictResult>('/api/debrid/unrestrict', { provider, link }),
  debridMatch: async (title: string, season?: number, episode?: number): Promise<DebridCloudItem[]> => {
    const raw = await get<DebridCloudItem[] | { items?: DebridCloudItem[] }>(`/api/debrid/match?${qs({ title, season: season && season > 0 ? season : 0, episode: episode && episode > 0 ? episode : 0 })}`);
    return Array.isArray(raw) ? raw : Array.isArray(raw?.items) ? raw.items : [];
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
    cachedRace: (cacheKey: string) =>
      get<{ hit: boolean; winner?: RaceResult['winner']; backups: NonNullable<RaceResult['backups']> }>(`/api/site/race/cached?cacheKey=${enc(cacheKey)}`),
    warmRace: (payload: RaceRequestPayload) => post<{ started: boolean; cached: boolean; raceId?: string }>('/api/site/race/warm', payload),
    cancelWarm: () => del('/api/site/race/warm'),
    raceProgress: (cacheKey?: string) => get<RaceProgressResponse>(`/api/site/race/progress${cacheKey ? `?cacheKey=${enc(cacheKey)}` : ''}`),
    raceStats: () => get<Record<string, HostTelemetry>>('/api/site/race/stats'),
    probeHosts: (sites: Array<{ host: string; url: string }>, force = false) =>
      post<{ ok: boolean; results: Record<string, { ok: boolean; ms: number; status?: number; challenged?: boolean }> }>('/api/site/race/probe', { sites, force }),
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
    add: (url?: string, enableDefaults = false) =>
      mut<SourceIndex & { enabledCount?: number; kind?: 'playlist'; alreadyAdded?: boolean; playlist?: IptvPlaylist }>('POST', '/api/indexes', { url, enableDefaults }),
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
    channels: (playlistId: string, opts?: { q?: string; group?: string; language?: string; country?: string; show?: string; limit?: number; offset?: number }) => {
      const p = buildQuery({ playlistId });
      if (opts?.q) p.set('q', opts.q);
      if (opts?.group) p.set('group', opts.group);
      if (opts?.language) p.set('language', opts.language);
      if (opts?.country) p.set('country', opts.country);
      if (opts?.show) p.set('show', opts.show);
      if (opts?.offset && opts.offset > 0) p.set('offset', String(opts.offset));
      p.set('limit', String(opts?.limit ?? 20000));
      return get<{ groups: string[]; languages: string[]; countries?: string[]; countryCounts?: Record<string, number>; channels: IptvChannel[]; total: number; hidden: number; workingCount?: number; check: { running: boolean; tested: number; total: number; offline: number } }>(`/api/iptv/channels?${p}`);
    },
    markWorking: (id: string) => post<{ ok: boolean }>('/api/iptv/working', { id }),
    check: (playlistId?: string, opts?: { onlyUnchecked?: boolean }) =>
      post<{ started: boolean; running: boolean; tested: number; total: number; offline: number }>(
        '/api/iptv/check',
        opts?.onlyUnchecked ? { playlistId, onlyUnchecked: true } : { playlistId }
      ),
    checkStatus: () => get<{ running: boolean; tested: number; total: number; offline: number }>('/api/iptv/check'),
    offline: () => get<{ total: number; channels: Array<IptvChannel & { playlistName: string }> }>('/api/iptv/offline'),
    restore: (id?: string, all?: boolean) => post<{ restored: number }>('/api/iptv/restore', { id, all }),
    history: () => get<IptvHistoryEntry[]>('/api/iptv/history'),
    recordHistory: (e: { channelId: string; playlistId: string; name: string; logo?: string; group?: string; country?: string; url?: string }) => post<IptvHistoryEntry>('/api/iptv/history', e),
    pins: () => get<IptvPin[]>('/api/iptv/pins'),
    pin: (p: { name: string; playlistId?: string; group?: string; language?: string; country?: string }) => post<{ pin: IptvPin & { country?: string } }>('/api/iptv/pins', p),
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
    create: async (body: { title: string; url: string; type?: string; headers?: Record<string, string>; hostName?: string; allowGuestControl?: boolean; roomName?: string; ambiance?: PartyAmbiance; media?: PartyMediaMeta }): Promise<PartyCreateResult> => {
      const unwrapped = unwrapShareablePartyUrl(body.url, body.headers);
      if (!unwrapped.ok) throw new Error(unwrapped.error);
      const cleanBody = {
        ...body,
        url: unwrapped.url,
        ...(unwrapped.headers ? { headers: unwrapped.headers } : { headers: undefined })
      };
      if (isStandaloneMode()) {
        if (unwrapped.localOnly) throw new Error('Local Media Watch Party requires a connected easyPLAY server');
        const res = await post<PartyCreateResult>('/api/party/create', cleanBody);
        setPartyTransport(res.code, 'relay');
        return { ...res, relay: true };
      }
      if (unwrapped.localOnly) {
        const srvRes = await post<PartyCreateResult>('/api/party/create', cleanBody);
        setPartyTransport(srvRes.code, 'server');
        return srvRes;
      }
      try {
        const mod = await loadPartyEngine();
        const relayRes = await mod.relayCreate({
          title: cleanBody.title,
          url: cleanBody.url,
          type: cleanBody.type,
          headers: cleanBody.headers,
          allowGuestControl: cleanBody.allowGuestControl === true,
          roomName: cleanBody.roomName,
          ambiance: cleanBody.ambiance,
          media: cleanBody.media
        });
        const connected = await mod.relayWaitConnected(relayRes.code, 2500);
        if (connected) {
          setPartyTransport(relayRes.code, 'relay');
          return relayRes as unknown as PartyCreateResult;
        }
        mod.relayDestroy(relayRes.code);
      } catch {
        // Fall through to connected host server when relay/broker is blocked or unavailable
      }
      const srvRes = await post<PartyCreateResult>('/api/party/create', cleanBody);
      setPartyTransport(srvRes.code, 'server');
      return srvRes;
    },
    get: async (code: string): Promise<PartyRoomInfo> => {
      const clean = normalizePartyCode(code);
      if (clean.length < 4) throw new Error('Enter a valid room code');
      if (isStandaloneMode()) {
        const room = await get<PartyRoomInfo>(`/api/party/${enc(clean)}`);
        setPartyTransport(room.code, 'relay');
        return { ...room, relay: true };
      }
      if (getPartyTransport(clean) === 'relay') {
        const mod = await loadPartyEngine();
        const room = await mod.relayGet(clean);
        return { ...(room as unknown as PartyRoomInfo), relay: true };
      }
      try {
        const room = await get<PartyRoomInfo>(`/api/party/${enc(clean)}`);
        setPartyTransport(room.code, 'server');
        return room;
      } catch (srvErr) {
        try {
          const mod = await loadPartyEngine();
          const room = await mod.relayGet(clean);
          setPartyTransport(room.code, 'relay');
          return { ...(room as unknown as PartyRoomInfo), relay: true };
        } catch {
          throw srvErr instanceof Error ? srvErr : new Error('Watch Party room not found');
        }
      }
    },
    setState: async (code: string, body: { hostToken?: string; playing: boolean; time: number; rate?: number }): Promise<{ ok: boolean; state: PartyState; serverTimeMs: number }> => {
      const clean = normalizePartyCode(code);
      if (!isStandaloneMode() && getPartyTransport(clean) === 'relay') {
        const mod = await loadPartyEngine();
        return mod.relaySetState(clean, body);
      }
      return post<{ ok: boolean; state: PartyState; serverTimeMs: number }>(`/api/party/${enc(clean)}/state`, body);
    }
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
    search: (query: string, season?: number, episode?: number, imdb?: string, languages?: string, tmdb?: string) =>
      get<SubtitleCandidate[]>(`/api/subtitles/search?query=${enc(query)}${typeof season === 'number' && season >= 0 ? `&season=${season}` : ''}${typeof episode === 'number' && episode >= 0 ? `&episode=${episode}` : ''}${imdb ? `&imdb=${enc(imdb)}` : ''}${tmdb ? `&tmdb=${enc(tmdb)}` : ''}${languages ? `&languages=${enc(languages)}` : ''}`),
    vtt: async (fileId: string, opts?: { season?: number; episode?: number; lang?: string }): Promise<string> => {
      if (isStandaloneMode()) {
        if (!fileId.startsWith('ext:')) throw new Error('Server subtitles require a connected PC server');
        const subUrl = fileId.slice(4);
        const pb = nativeProxyBase();
        const res = await fetch(pb ? `${pb}/api/fetch?url=${enc(subUrl)}` : subUrl);
        if (!res.ok) throw new Error(`subtitle HTTP ${res.status}`);
        const buf = new Uint8Array(await res.arrayBuffer());
        return normalizeAndConvertSubtitleToVtt(decodeSubtitleBytes(buf, opts?.lang || lsGet('easyplay.subLang') || undefined));
      }
      const qs = buildQuery({
        season: typeof opts?.season === 'number' && opts.season >= 0 ? opts.season : undefined,
        episode: typeof opts?.episode === 'number' && opts.episode >= 0 ? opts.episode : undefined,
        lang: opts?.lang || undefined
      }).toString();
      const res = await fetch(`${serverBase()}/api/subtitles/${enc(fileId)}${qs ? `?${qs}` : ''}`, { headers: pinHeaders() });
      if (!res.ok) throw new Error(`subtitle HTTP ${res.status}`);
      return res.text();
    },
    proxyVtt: async (url: string, headers?: Record<string, string>): Promise<string> => {
      if (url.startsWith('blob:')) {
        const res = await fetch(url);
        if (!res.ok) throw new Error(`subtitle HTTP ${res.status}`);
        return normalizeAndConvertSubtitleToVtt(decodeSubtitleBytes(new Uint8Array(await res.arrayBuffer())));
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
        return normalizeAndConvertSubtitleToVtt(decodeSubtitleBytes(new Uint8Array(await res.arrayBuffer())));
      }
      const p = buildQuery({ url });
      if (headers?.referer) p.set('ref', headers.referer);
      if (headers?.['user-agent']) p.set('ua', headers['user-agent']);
      const sa = isStandaloneMode();
      const pb = sa ? nativeProxyBase() : '';
      const res = await fetch(sa ? (pb ? `${pb}/api/fetch?${p}` : url) : `${base}/api/subtitles/proxy?${p}`, sa ? undefined : { headers: pinHeaders() });
      if (!res.ok) throw new Error(`subtitle HTTP ${res.status}`);
      if (sa) {
        return normalizeAndConvertSubtitleToVtt(decodeSubtitleBytes(new Uint8Array(await res.arrayBuffer())));
      }
      return res.text();
    },
    sync: async (url: string, headers: Record<string, string> | undefined, cues: Array<{ start: number; end: number }>) => {
      if (isStandaloneMode()) {
        throw new Error('Auto-sync requires a connected EasyPlay server');
      }
      return post<{ offset: number; score: number; audioSeconds: number }>('/api/subsync', { url, headers, cues });
    }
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
    let ws: WebSocket | null = null, closed = false, retry = 2000, opened = false, retryTimer = 0, consecutiveFailBeforeOpen = 0;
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
        consecutiveFailBeforeOpen = 0;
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
        if (closed) return;
        if (!opened && !isDesktop() && !isPackagedClient()) {
          consecutiveFailBeforeOpen += 1;
          if (consecutiveFailBeforeOpen === 1 && typeof fetch === 'function') {
            const healthUrl = `${httpBase || ''}/api/health`;
            void fetch(healthUrl, { cache: 'no-store' })
              .then((r) => {
                if (closed) return;
                if (r.status === 404) {
                  closed = true;
                  return;
                }
                schedule(Math.max(retry, 4000));
              })
              .catch(() => {
                if (!closed) schedule(Math.max(retry, 4000));
              });
            return;
          }
        }
        schedule(opened ? retry : Math.max(retry, 4000));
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
    const onOffline = (): void => {
      onStatus?.(false);
    };
    if (typeof window !== 'undefined') {
      window.addEventListener('online', onWake);
      window.addEventListener('offline', onOffline);
    }
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onWake);
    connect();
    return () => {
      closed = true;
      window.clearTimeout(retryTimer);
      if (typeof window !== 'undefined') {
        window.removeEventListener('online', onWake);
        window.removeEventListener('offline', onOffline);
      }
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onWake);
      socketSend = null;
      ws?.close();
    };
  }
};

export function sendToServer(msg: unknown): void {
  if (msg && typeof msg === 'object') {
    const m = msg as Record<string, unknown>;
    const kind = String(m.type ?? m.op ?? '');
    if (kind.startsWith('party:')) {
      const nested = m.data && typeof m.data === 'object' ? (m.data as Record<string, unknown>) : null;
      const code = normalizePartyCode(m.code !== undefined ? m.code : nested?.code);
      const useRelay = isStandaloneMode() || (Boolean(code) && getPartyTransport(code) === 'relay');
      if (useRelay) {
        void loadPartyEngine().then((mod) => mod.relayHandle(m)).catch(() => undefined);
      } else {
        try { socketSend?.(msg); } catch { /* socket gone */ }
      }
      if (code && (kind === 'party:leave' || kind === 'party:end')) {
        setPartyTransport(code, null);
      }
      return;
    }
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
  if (reqt.url.indexOf('/api/proxy?') >= 0) return { url: reqt.url, proxied: true };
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
  const readHdr = (key: string): string | undefined => {
    if (!h) return undefined;
    const direct = h[key];
    if (direct) return direct;
    const lower = key.toLowerCase();
    const keys = Object.keys(h);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (k.toLowerCase() === lower && h[k]) return h[k];
    }
    return undefined;
  };
  const ua = readHdr('user-agent'), ref = readHdr('referer'), originHdr = readHdr('origin'), ck = readHdr('cookie');
  const saProxy = sa ? nativeProxyBase() : '';
  const needsManifest = reqt.type === 'hls' || reqt.type === 'dash' || /\.(m3u8|mpd)(\?|#|$)/i.test(reqt.url);
  const needsProxy = Boolean(reqt.forceProxy || ua || ref || originHdr || ck || isImageStreamUrl(reqt.url));
  const useProxy = sa ? Boolean(saProxy && (needsProxy || needsManifest)) : needsProxy || getPlatformInfo().isTv || isDesktop() || needsManifest;
  if (!useProxy) return { url: reqt.url, proxied: false };
  const p = buildQuery({ url: reqt.url });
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

const titlePreviewCache = new Map<string, { at: number; title: CatalogTitle }>();
const personPhotoMemo = new Map<string, string>();
const streamPrewarmSeen = new Map<string, number>();
const preconnectedStreamOrigins = new Set<string>();

export function seedTitlePreview(title: CatalogTitle): void {
  if (!title?.id || !title.type) return;
  const key = `${title.type}:${title.id}`;
  if (titlePreviewCache.has(key)) titlePreviewCache.delete(key);
  else if (titlePreviewCache.size >= 120) {
    const oldest = titlePreviewCache.keys().next().value;
    if (oldest !== undefined) titlePreviewCache.delete(oldest);
  }
  titlePreviewCache.set(key, { at: Date.now(), title });
}

export function peekTitlePreview(type: string, id: string): CatalogTitle | null {
  const key = `${type === 'series' ? 'series' : 'movie'}:${id}`;
  const hit = titlePreviewCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at >= 600_000) {
    titlePreviewCache.delete(key);
    return null;
  }
  return hit.title;
}

export function seedPersonPhoto(name: string, url: string): void {
  const key = String(name ?? '').trim().toLowerCase();
  const cleanUrl = String(url ?? '').trim();
  if (!key || !/^https:\/\//i.test(cleanUrl)) return;
  if (personPhotoMemo.has(key)) personPhotoMemo.delete(key);
  else if (personPhotoMemo.size >= 256) {
    const oldest = personPhotoMemo.keys().next().value;
    if (oldest !== undefined) personPhotoMemo.delete(oldest);
  }
  personPhotoMemo.set(key, cleanUrl);
}

export function peekPersonPhoto(name: string): string {
  const key = String(name ?? '').trim().toLowerCase();
  return key ? (personPhotoMemo.get(key) ?? '') : '';
}

export function prewarmStreamUrl(url: string, headers?: Record<string, string>): void {
  const clean = String(url ?? '').trim();
  if (!/^https?:\/\//i.test(clean)) return;
  if (clean.indexOf('/api/proxy?') >= 0 || clean.indexOf('/api/local/stream/') >= 0 || clean.indexOf('/api/downloads/') >= 0) return;
  const h = headers ?? {};
  const key = `${clean}\0${h.referer ?? ''}\0${h['user-agent'] ?? ''}`;
  const now = Date.now();
  const prev = streamPrewarmSeen.get(key);
  if (prev && now - prev < 30_000) return;
  if (streamPrewarmSeen.size >= 64) {
    const oldest = streamPrewarmSeen.keys().next().value;
    if (oldest !== undefined) streamPrewarmSeen.delete(oldest);
  }
  streamPrewarmSeen.set(key, now);
  if (typeof document !== 'undefined' && document.head) {
    try {
      const origin = new URL(clean).origin;
      if (origin && /^https?:\/\//i.test(origin) && !preconnectedStreamOrigins.has(origin)) {
        if (preconnectedStreamOrigins.size >= 16) {
          const oldestOrigin = preconnectedStreamOrigins.values().next().value;
          if (oldestOrigin !== undefined) preconnectedStreamOrigins.delete(oldestOrigin);
        }
        preconnectedStreamOrigins.add(origin);
        const link = document.createElement('link');
        link.rel = 'preconnect';
        link.href = origin;
        link.crossOrigin = 'anonymous';
        document.head.appendChild(link);
      }
    } catch { /* ignore invalid origin */ }
  }
  try {
    const isTv = typeof __TV_CLASSIC__ !== 'undefined' && __TV_CLASSIC__;
    if (!isTv) {
      nativeAndroidBridge()?.proxyPrewarm?.(clean, JSON.stringify(h));
      iosNativeBridge()?.avPrewarm?.(JSON.stringify({ url: clean, headers: h }));
    }
  } catch { /* ignore native bridge errors */ }
  if (!isStandaloneMode()) {
    void post<{ ok: boolean }>('/api/proxy/prewarm', { url: clean, headers: h }).catch(() => undefined);
  }
}

const prefetchedTitles = new Set<string>();
const prefetchedPersons = new Set<string>();
const prefetchedCatalogRows = new Set<string>();
let prefetchTimer: number | undefined;
let prefetchPersonTimer: number | undefined;

export function cancelPrefetchTitle(): void {
  if (prefetchTimer !== undefined) {
    window.clearTimeout(prefetchTimer);
    prefetchTimer = undefined;
  }
}

export function cancelPrefetchPerson(): void {
  if (prefetchPersonTimer !== undefined) {
    window.clearTimeout(prefetchPersonTimer);
    prefetchPersonTimer = undefined;
  }
}

export function prefetchPerson(type: string, name: string, immediate = false): void {
  const clean = name.trim();
  if (!clean) return;
  const normType: 'movie' | 'series' = type === 'series' ? 'series' : 'movie';
  const key = `${normType}:${clean.toLowerCase()}`;
  if (prefetchedPersons.has(key)) return;
  const run = (): void => {
    if (prefetchedPersons.has(key)) return;
    if (prefetchedPersons.size >= 64) {
      const oldest = prefetchedPersons.values().next().value;
      if (oldest !== undefined) prefetchedPersons.delete(oldest);
    }
    prefetchedPersons.add(key);
    void import('./screens/list').catch(() => undefined);
    void api.catalog.list(normType, `person=${clean}`, 0, { priority: 'low', fastOnly: true }).catch(() => undefined);
  };
  if (immediate) {
    run();
    return;
  }
  cancelPrefetchPerson();
  prefetchPersonTimer = window.setTimeout(() => {
    prefetchPersonTimer = undefined;
    run();
  }, 25);
}

export function prefetchCatalogRow(type: string, extra: string): void {
  const key = `${type}|${extra}|${countryCode()}`;
  if (prefetchedCatalogRows.has(key)) return;
  if (prefetchedCatalogRows.size >= 48) {
    const oldest = prefetchedCatalogRows.values().next().value;
    if (oldest !== undefined) prefetchedCatalogRows.delete(oldest);
  }
  prefetchedCatalogRows.add(key);
  void api.catalog.list(type, extra, 0, { priority: 'low' }).catch(() => undefined);
}

export function prefetchTitle(type: string, id: string, season?: number, episode?: number, tmdb?: string): void {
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
    void api.prefetchTitle({ type: normType, id, season, episode }).catch(() => undefined);
    const cleanTmdb = tmdb ? String(tmdb).trim() : '';
    if (cleanTmdb) {
      void api.catalog.deeplinks(cleanTmdb, normType, season ?? 1, episode ?? 1).catch(() => undefined);
    }
    void api.catalog.meta(normType, id, { priority: 'low' }).then((meta) => {
      if (meta?.tmdb && (meta.tmdb !== cleanTmdb || meta.anime)) {
        void api.catalog.deeplinks(meta.tmdb, normType, season ?? 1, episode ?? 1, Boolean(meta.anime)).catch(() => undefined);
      }
    }).catch(() => undefined);
  }, 35);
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
