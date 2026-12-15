import {
  APP_NAME, APP_VERSION, BUNDLED_FALLBACK_DEEPLINKS, BUNDLED_FALLBACK_INDEX,
  COLLECTION_MIRRORS, DEEPLINK_MIRRORS, DEFAULT_SETTINGS, EASYPLAY_INDEX_URL, INDEX_MIRRORS,
  LANGUAGE_BASE_MIRRORS, MOVIE_GENRES, TV_GENRES, cinemetaExtra, cleanAioUrl, cleanHost, defaultAutoPlayProfile,
  detectStreamType,
  extractIframeUrlsFromHtml, extractMediaUrlsFromHtml, filterStreamUrls, hostOf, isChallengeHtml,
  languagesForCountry, mergeIptvCategories, normalizeCatalog, normalizeHomeRows, parseAniSkip, parseBrandTitle,
  parseCinemetaList, parseCinemetaMeta, parseHlsMaster, parseIntroDb, parseM3U, parseScoredEvents,
  parseSourceIndex, parseStremioStreamList, parseTmdbAddonList, platformsForCountry, rankDeeplinks,
  sanitizeDebridSettings, scoreStreamForProfile, siteStem, sortIptvCategories
} from '@easyplay/core';
import type {
  AppSettings, AutoPlayProfile, Brand, CalendarEpisode, CatalogTitle, ContinueEntry, DeeplinkSite, FavoriteEntry, IptvChannel,
  IptvHistoryEntry, IptvPin, IptvPlaylist, MdbRatingItem, MdbRatings, MyListItem, ResumeEntry, SiteSource, SkipPart,
  SourceIndex, SportEvent, TitleSourcePref, UserProfile, WatchedEntry
} from '@easyplay/core';
import type { NativeAndroidBridge } from './api';
import { rewriteCastLoopbackUrl } from './ux-helpers';
import { iosNativeBridge } from './tv-native';
import { loadPartyEngine } from './tv-vendor';

const IS_BYO_SOURCES = import.meta.env.VITE_BYO_SOURCES === '1';
const CINEMETA = 'https://v3-cinemeta.strem.io';
const KITSU = 'https://anime-kitsu.strem.fun';
const TMDB_ADDON = import.meta.env.VITE_BYO_SOURCES === '1' ? '' : 'https://tmdb.elfhosted.com';
const PLATFORMS = import.meta.env.VITE_BYO_SOURCES === '1' ? '' : 'https://7a82163c306e-stremio-netflix-catalog-addon.baby-beamup.club';
const DEFAULT_SUBTITLE_ADDON = import.meta.env.VITE_BYO_SOURCES === '1' ? '' : 'https://opensubtitles-v3.strem.io';
const INTRO_DB = 'https://api.theintrodb.org/v2/media?tmdb_id=';
const ARM = 'https://arm.haglund.dev/api/v2/imdb?id=';
const ANISKIP = 'https://api.aniskip.com/v2/skip-times/';

const K = {
  settings: 'easyplay.sa.settings', indexes: 'easyplay.sa.indexes', sources: 'easyplay.sa.sources',
  favorites: 'easyplay.sa.favorites', mylist: 'easyplay.sa.mylist', continueList: 'easyplay.sa.continue',
  resume: 'easyplay.sa.resume', intros: 'easyplay.sa.intros', titleSources: 'easyplay.sa.titleSources',
  raceStats: 'easyplay.sa.raceStats', playlists: 'easyplay.sa.iptv.playlists', channels: 'easyplay.sa.iptv.channels',
  iptvHistory: 'easyplay.sa.iptv.history', iptvPins: 'easyplay.sa.iptv.pins', workingChannels: 'easyplay.sa.iptv.working',
  offlineChannels: 'easyplay.sa.iptv.offline', bootstrapped: 'easyplay.sa.bootstrapped',
  watched: 'easyplay.sa.watched', profileVault: 'easyplay.sa.profileVault'
};

const SA_STARTED_AT = Date.now();

const SA_DEFAULT_PROFILE: UserProfile = {
  id: 'default', name: 'Main', avatar: '🎬', color: '#FF2E5B', kids: false, createdAt: '2026-01-01T00:00:00.000Z'
};

function dispatchSaEvent(name: string, detail: unknown): void {
  try {
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
      window.dispatchEvent(new CustomEvent(name, { detail }));
    }
  } catch { /* ignore */ }
}

const saWatchedKey = (imdb: string, season?: number, episode?: number): string =>
  season && episode ? `${imdb.trim()}:s${season}:e${episode}` : imdb.trim();

function saReadWatched(): Record<string, WatchedEntry> {
  return readJson<Record<string, WatchedEntry>>(K.watched, {});
}
function saListWatched(): WatchedEntry[] {
  return Object.values(saReadWatched()).sort((a, b) => b.watchedAt.localeCompare(a.watchedAt));
}
function saProfilesState(): { activeId: string; active: UserProfile; profiles: UserProfile[] } {
  const s = getSettings();
  const profiles = Array.isArray(s.profiles) && s.profiles.length ? s.profiles : [SA_DEFAULT_PROFILE];
  const activeId = s.activeProfileId || profiles[0].id;
  const active = profiles.find((p) => p.id === activeId) ?? profiles[0];
  return { activeId: active.id, active, profiles };
}
function saParseMdbRatings(raw: unknown): MdbRatings | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as { ratings?: Array<{ source?: string; value?: number | string | null; score?: number | null }> };
  if (!Array.isArray(obj.ratings)) return null;
  const out: MdbRatings = { items: [] };
  const map: Record<string, { label: string; field: keyof Omit<MdbRatings, 'items'>; pct?: boolean; outOf10?: boolean; outOf5?: boolean }> = {
    imdb: { label: 'IMDb', field: 'imdb', outOf10: true },
    tmdb: { label: 'TMDB', field: 'tmdb', pct: true },
    tomatoes: { label: 'RT', field: 'rt', pct: true },
    tomatoesaudience: { label: 'Popcorn', field: 'popcorn', pct: true },
    metacritic: { label: 'Metacritic', field: 'metacritic' },
    trakt: { label: 'Trakt', field: 'trakt', pct: true },
    letterboxd: { label: 'Letterboxd', field: 'letterboxd', outOf5: true },
    myanimelist: { label: 'MAL', field: 'mal', outOf10: true }
  };
  for (const r of obj.ratings) {
    const src = String(r.source ?? '').toLowerCase();
    const spec = map[src];
    if (!spec) continue;
    const score = typeof r.score === 'number' && Number.isFinite(r.score) ? r.score : 0;
    const rawVal = r.value !== null && r.value !== undefined && r.value !== '' ? Number(r.value) : NaN;
    if (!Number.isFinite(rawVal) && score <= 0) continue;
    let formatted = '';
    if (spec.pct) formatted = `${Math.round(score > 0 ? score : (Number.isFinite(rawVal) ? (rawVal <= 10 ? rawVal * 10 : rawVal) : 0))}%`;
    else if (spec.outOf10) formatted = Number.isFinite(rawVal) ? rawVal.toFixed(1) : (score / 10).toFixed(1);
    else if (spec.outOf5) formatted = Number.isFinite(rawVal) ? rawVal.toFixed(1) : (score / 20).toFixed(1);
    else formatted = String(Math.round(score > 0 ? score : (Number.isFinite(rawVal) ? rawVal : 0)));
    out[spec.field] = formatted;
    const item: MdbRatingItem = { source: spec.label, score: score || (Number.isFinite(rawVal) ? rawVal : 0), value: formatted };
    out.items.push(item);
  }
  return out.items.length ? out : null;
}

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const isSafeKey = (k: unknown): k is string => typeof k === 'string' && k.length > 0 && !UNSAFE_KEYS.has(k);
const uid = (prefix: string): string => `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
const lsGet = (k: string): string => { try { return localStorage.getItem(k) ?? ''; } catch { return ''; } };
const lsSet = (k: string, v: string): void => { try { localStorage.setItem(k, v); } catch { /* quota */ } };
const lsDel = (k: string): void => { try { localStorage.removeItem(k); } catch { /* ignore */ } };
const readJson = <T>(k: string, fb: T): T => { try { const r = localStorage.getItem(k); return r ? (JSON.parse(r) as T) : fb; } catch { return fb; } };
const writeJson = (k: string, v: unknown): void => lsSet(k, JSON.stringify(v));

// ---- IPTV channel store (IndexedDB-backed) ----
// 10k+ channel playlists (e.g. iptv-org ~11k) exceed the ~5 MB localStorage quota; a failed
// setItem used to be swallowed, leaving the playlist with a channel count but an empty list.
const CH_DB = 'easyplay-iptv';
const CH_STORE = 'kv';
const CH_KEY = 'channels';
let memChannels: IptvChannel[] | null = null;
let chLoadPromise: Promise<IptvChannel[]> | null = null;
function chDb(): Promise<IDBDatabase | null> {
  return new Promise((resolve) => {
    try {
      if (typeof indexedDB === 'undefined') { resolve(null); return; }
      const req = indexedDB.open(CH_DB, 1);
      req.onupgradeneeded = () => { try { req.result.createObjectStore(CH_STORE); } catch { /* exists */ } };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch { resolve(null); }
  });
}
async function idbGetChannels(): Promise<IptvChannel[] | null> {
  const db = await chDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const r = db.transaction(CH_STORE, 'readonly').objectStore(CH_STORE).get(CH_KEY);
      r.onsuccess = () => resolve(Array.isArray(r.result) ? (r.result as IptvChannel[]) : null);
      r.onerror = () => resolve(null);
    } catch { resolve(null); }
  });
}
async function idbPutChannels(list: IptvChannel[]): Promise<boolean> {
  const db = await chDb();
  if (!db) return false;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(CH_STORE, 'readwrite');
      tx.objectStore(CH_STORE).put(list, CH_KEY);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
      tx.onabort = () => resolve(false);
    } catch { resolve(false); }
  });
}
/** Synchronous view of the cached channel list (call loadChannelStore() first in async paths). */
function getChannels(): IptvChannel[] {
  if (memChannels) return memChannels;
  return readJson<IptvChannel[]>(K.channels, []);
}
async function loadChannelStore(): Promise<IptvChannel[]> {
  if (memChannels) return memChannels;
  if (!chLoadPromise) {
    chLoadPromise = (async () => {
      const fromIdb = await idbGetChannels();
      const legacy = readJson<IptvChannel[]>(K.channels, []);
      memChannels = fromIdb && fromIdb.length ? fromIdb : legacy;
      if ((!fromIdb || !fromIdb.length) && legacy.length && (await idbPutChannels(legacy))) lsDel(K.channels);
      return memChannels;
    })();
  }
  return chLoadPromise;
}
function setChannels(list: IptvChannel[]): void {
  memChannels = list;
  void idbPutChannels(list).then((ok) => {
    if (ok) lsDel(K.channels);
    else lsSet(K.channels, JSON.stringify(list));
  });
}

const getSettings = (): AppSettings => ({
  ...DEFAULT_SETTINGS,
  smartAutoPlay: true,
  adblock: true,
  ...(IS_BYO_SOURCES ? { streamAddons: [] } : {}),
  ...readJson<Partial<AppSettings>>(K.settings, {})
}) as AppSettings;
const setSettings = (patch: Partial<AppSettings>): AppSettings => { const next = { ...getSettings(), ...patch }; writeJson(K.settings, next); return next; };
const IS_TV_CLASSIC = typeof __TV_CLASSIC__ !== 'undefined' && __TV_CLASSIC__;
const nativeAndroidBridge = (): NativeAndroidBridge | null =>
  IS_TV_CLASSIC || typeof window === 'undefined'
    ? null
    : ((window as unknown as { EasyPlayNative?: NativeAndroidBridge }).EasyPlayNative ?? null);
const proxyBase = (): string => IS_TV_CLASSIC ? '' : (() => { try { return (nativeAndroidBridge()?.getProxyBaseUrl?.() || iosNativeBridge()?.getProxyBaseUrl?.() || '').replace(/\/+$/, ''); } catch { return ''; } })();

const cleanAddonUrl = (raw: string): string =>
  String(raw ?? '').trim().replace(/^(?:stremio|nuvio):\/\//i, 'https://').replace(/\/+$/, '').replace(/\/manifest\.json$/i, '');

const AIO_OWN_CATALOGS = new Set([
  'tmdb.top', 'tmdb.trending', 'tmdb.year', 'tmdb.language',
  'mal.airing', 'mal.season_top', 'mal.most_popular', 'mal.top_anime'
]);
const AIO_PREFIX_RE = /^(TMDB|TVDB|MAL|MyAnimeList|AniList|Trakt|MDBList|Simkl|Letterboxd|IMDb|Kitsu|TVmaze|LumiereDB|Lumiere|StremThru|FlixPatrol|PublicMetaDB|MovieLens|AIOMetadata|AIOM)\b\s*[:\-\u2013\u00b7|]?\s*/i;

interface SaAioCatalogDef {
  type: string;
  id: string;
  name?: string;
  showInHome?: boolean;
  extraRequired?: unknown[];
  extra?: Array<{ name?: string; isRequired?: boolean; options?: unknown[] }>;
}
interface SaAioManifest {
  name?: string;
  catalogs?: SaAioCatalogDef[];
  resources?: unknown[];
}

const getAioBase = (): string => cleanAioUrl(String(getSettings().aioUrl ?? ''));

function hasManifestResource(resources: unknown, name: string): boolean {
  return Array.isArray(resources) && resources.some((r) => r === name || Boolean(r && typeof r === 'object' && (r as { name?: unknown }).name === name));
}

function aioHomeCatalogs(m: SaAioManifest): Array<{ type: string; id: string; name: string; extra: string }> {
  const out: Array<{ type: string; id: string; name: string; extra: string }> = [];
  for (const c of Array.isArray(m.catalogs) ? m.catalogs : []) {
    if (!c?.id || !c.type || c.showInHome === false) continue;
    const reqExtra = (Array.isArray(c.extra) && c.extra.some((e) => e?.isRequired)) || (Array.isArray(c.extraRequired) && c.extraRequired.length > 0);
    if (reqExtra || AIO_OWN_CATALOGS.has(c.id) || c.id.startsWith('streaming.')) continue;
    const label = String(c.name || c.id).replace(AIO_PREFIX_RE, '').trim() || String(c.name || c.id);
    out.push({ type: c.type, id: c.id, name: label, extra: `aio=${c.type}/${c.id}` });
  }
  return out;
}

async function fetchAioManifest(base: string, force = false): Promise<SaAioManifest | null> {
  if (!base) return null;
  const txt = await fetchExternalText(`${base}/manifest.json`, { ttlMs: 6 * 3600_000, force });
  if (!txt) return null;
  try {
    const parsed = JSON.parse(txt) as SaAioManifest;
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch { return null; }
}

function parseAioMetaObj(o: Record<string, unknown>, catalogType: string): CatalogTitle | null {
  if (!o || typeof o !== 'object') return null;
  const rawId = String(o.id ?? '');
  let imdb = rawId.startsWith('tt') ? rawId : String(o.imdb_id ?? o._imdbId ?? '');
  if (!imdb.startsWith('tt') && Array.isArray(o.links)) {
    for (const l of o.links as Array<{ url?: string }>) {
      const m = /imdb\.com\/title\/(tt\d+)/.exec(String(l?.url ?? ''));
      if (m) { imdb = m[1]; break; }
    }
  }
  imdb = imdb.replace(/:.*$/, '');
  if (!imdb.startsWith('tt')) return null;
  const rawType = String(o.type ?? '');
  const type: 'movie' | 'series' = rawType === 'movie' || rawType === 'series' ? rawType : catalogType.endsWith('movie') ? 'movie' : 'series';
  const merged: Record<string, unknown> = { ...o, id: imdb };
  if (!merged.moviedb_id) {
    const tmdbNum = Number(o._tmdbId ?? 0);
    if (tmdbNum > 0) merged.moviedb_id = String(tmdbNum);
    else if (rawId.startsWith('tmdb:')) merged.moviedb_id = rawId.slice(5);
  }
  const out = parseCinemetaMeta(merged, type);
  if (!out.name) return null;
  if (typeof o.logo === 'string' && o.logo.trim()) out.logo = o.logo.trim();
  const extras = (o.app_extras ?? {}) as { certifications?: Record<string, unknown>; certificationLocal?: unknown; certification?: unknown; cast?: Array<Record<string, unknown>> };
  const cert = String(extras.certifications?.US ?? extras.certificationLocal ?? extras.certification ?? o.ageRating ?? '').replace(/\s+-\s.*$/, '').trim();
  if (cert && !/^(?:nr|not rated|unrated|none)$/i.test(cert)) out.ageRating = cert;
  if (Array.isArray(extras.cast) && extras.cast.length) {
    out.people = extras.cast.slice(0, 20).map((p) => ({ name: String(p.name ?? '').trim(), character: p.character ? String(p.character).trim() : undefined, photo: p.photo ? String(p.photo).trim() : undefined })).filter((p) => p.name);
    if (!out.cast?.length) out.cast = out.people.map((p) => p.name);
  }
  if (catalogType.startsWith('anime') || Number(o._malId ?? o.mal_id ?? 0) > 0) out.anime = true;
  return out;
}

function parseAioListText(txt: string | null, catalogType: string): CatalogTitle[] {
  if (!txt) return [];
  try {
    const metas = (JSON.parse(txt) as { metas?: Array<Record<string, unknown>> }).metas;
    if (!Array.isArray(metas)) return [];
    const out: CatalogTitle[] = [];
    for (const m of metas) {
      const t = parseAioMetaObj(m, catalogType);
      if (t) out.push(t);
    }
    return out;
  } catch { return []; }
}

const localCrud = <T extends Record<string, unknown>>(storageKey: string, idField: keyof T, max = 0) => ({
  list: (): T[] => readJson<T[]>(storageKey, []),
  upsert: (item: T): T[] => {
    const next = [item, ...readJson<T[]>(storageKey, []).filter((x) => x[idField] !== item[idField])];
    const trimmed = max > 0 ? next.slice(0, max) : next;
    writeJson(storageKey, trimmed);
    return trimmed;
  },
  remove: (id: unknown): T[] => {
    const next = readJson<T[]>(storageKey, []).filter((x) => x[idField] !== id);
    writeJson(storageKey, next);
    return next;
  }
});

const continueStore = localCrud<ContinueEntry & Record<string, unknown>>(K.continueList, 'key', 100);
const favStore = localCrud<FavoriteEntry & Record<string, unknown>>(K.favorites, 'key', 200);
const iptvHistStore = localCrud<IptvHistoryEntry & Record<string, unknown>>(K.iptvHistory, 'channelId', 50);

const SA_SWR_PREFIX = 'easyplay.sa.swr.v1:';
const SA_SWR_MAX_KEYS = 24;
const SA_SWR_STALE_MS = 24 * 3600_000;
const memTextCache = new Map<string, { at: number; text: string }>();
const inflightText = new Map<string, Promise<string | null>>();

function readSaSwr(url: string): { at: number; text: string } | null {
  try {
    const raw = localStorage.getItem(SA_SWR_PREFIX + url);
    if (!raw) return null;
    const p = JSON.parse(raw) as { at?: number; text?: string };
    return typeof p?.at === 'number' && typeof p.text === 'string' ? { at: p.at, text: p.text } : null;
  } catch { return null; }
}

function writeSaSwr(url: string, text: string): void {
  if (!text || text.length > 180_000) return;
  try {
    const k = SA_SWR_PREFIX + url;
    const keys: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key?.startsWith(SA_SWR_PREFIX)) keys.push(key);
    }
    if (keys.length >= SA_SWR_MAX_KEYS && !localStorage.getItem(k)) localStorage.removeItem(keys[0]);
    localStorage.setItem(k, JSON.stringify({ at: Date.now(), text }));
  } catch { /* quota */ }
}

const PERSON_UA = import.meta.env.VITE_BYO_SOURCES === '1'
  ? 'easyPLAY (https://github.com/mjyoke1111/EasyPlay-Tizen)'
  : 'easyPLAY (https://github.com/mjyoke1111/EasyPlay)';

async function fetchExternalText(url: string, opts?: { timeoutMs?: number; ttlMs?: number; force?: boolean; ref?: string; ua?: string }): Promise<string | null> {
  const ttlMs = opts?.ttlMs ?? 900_000;
  const reqKey = opts?.ref ? `${url}|${opts.ref}` : url;
  const doFetch = (): Promise<string | null> => {
    const active = inflightText.get(reqKey);
    if (active) return active;
    const job = (async (): Promise<string | null> => {
      const pb = proxyBase();
      const targetUrl = pb
        ? `${pb}/api/fetch?url=${encodeURIComponent(url)}${opts?.ref ? `&ref=${encodeURIComponent(opts.ref)}` : ''}${opts?.ua ? `&ua=${encodeURIComponent(opts.ua)}` : ''}`
        : url;
      const timeoutMs = opts?.timeoutMs ?? 15_000;
      const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
      let tmr = 0;
      try {
        const timeout = new Promise<never>((_, reject) => {
          tmr = window.setTimeout(() => { try { ctrl?.abort(); } catch { /* ignore */ } reject(new Error('timeout')); }, timeoutMs);
        });
        const fetchPromise = fetch(targetUrl, ctrl ? { signal: ctrl.signal } : undefined);
        void fetchPromise.catch(() => undefined);
        const res = await Promise.race([fetchPromise, timeout]);
        if (!res.ok) return null;
        const text = await Promise.race([res.text(), timeout]);
        if (text) {
          memTextCache.set(url, { at: Date.now(), text });
          writeSaSwr(url, text);
        }
        return text;
      } catch {
        return memTextCache.get(url)?.text ?? null;
      } finally {
        if (tmr) window.clearTimeout(tmr);
      }
    })().finally(() => inflightText.delete(reqKey));
    inflightText.set(reqKey, job);
    return job;
  };
  if (!opts?.force) {
    let hit = memTextCache.get(url);
    if (!hit) { const disk = readSaSwr(url); if (disk) { memTextCache.set(url, disk); hit = disk; } }
    if (hit) {
      const age = Date.now() - hit.at;
      if (age < ttlMs) return hit.text;
      if (age < SA_SWR_STALE_MS) { void doFetch(); return hit.text; }
    }
  }
  return doFetch();
}

let fastMirrorOrigin = '';
const originOfUrl = (u: string): string => { try { return new URL(u).origin; } catch { return ''; } };

async function firstMirrorText(urls: readonly string[], opts?: { timeoutMs?: number; ttlMs?: number; force?: boolean }): Promise<string | null> {
  if (!urls.length) return null;
  if (!opts?.force) {
    for (let i = 0; i < urls.length; i++) {
      const hit = memTextCache.get(urls[i]) ?? readSaSwr(urls[i]);
      if (hit && Date.now() - hit.at < (opts?.ttlMs ?? 900_000)) {
        memTextCache.set(urls[i], hit);
        return hit.text;
      }
    }
  }
  const ordered = fastMirrorOrigin && urls.length > 1
    ? [...urls.filter((u) => originOfUrl(u) === fastMirrorOrigin), ...urls.filter((u) => originOfUrl(u) !== fastMirrorOrigin)]
    : urls;
  if (ordered.length === 1) return fetchExternalText(ordered[0], opts);
  // Hedged mirror race: start primary immediately, fan out remaining mirrors after 350ms if primary hasn't answered.
  return new Promise<string | null>((resolve) => {
    let settled = false;
    let remaining = ordered.length;
    let hedgeTimer = 0;
    const finish = (val: string | null, winUrl?: string): void => {
      if (settled) return;
      settled = true;
      if (hedgeTimer) window.clearTimeout(hedgeTimer);
      if (winUrl) fastMirrorOrigin = originOfUrl(winUrl);
      resolve(val);
    };
    const launch = (u: string): void => {
      void fetchExternalText(u, opts)
        .then((txt) => {
          if (txt) finish(txt, u);
          else if (--remaining <= 0) finish(null);
        })
        .catch(() => { if (--remaining <= 0) finish(null); });
    };
    launch(ordered[0]);
    hedgeTimer = window.setTimeout(() => {
      hedgeTimer = 0;
      if (settled) return;
      for (let i = 1; i < ordered.length; i++) launch(ordered[i]);
    }, 350);
  });
}

function syncPlaylistSource(src: SiteSource, action: 'add' | 'remove'): void {
  if (src.type !== 'playlist') return;
  const pls = readJson<IptvPlaylist[]>(K.playlists, []);
  if (action === 'add') {
    if (!pls.some((p) => p.url === src.url)) {
      writeJson(K.playlists, [...pls, { id: src.id, name: src.name, kind: 'm3u', url: src.url, enabled: true }]);
    }
  } else {
    writeJson(K.playlists, pls.filter((p) => p.id !== src.id && p.url !== src.url));
    void loadChannelStore().then((all) => setChannels(all.filter((c) => c.playlistId !== src.id)));
  }
}

async function addIndexInternal(url?: string, enableDefaults = false): Promise<SourceIndex & { enabledCount?: number }> {
  const clean = String(url ?? '').trim();
  const target = IS_BYO_SOURCES ? clean : (clean || EASYPLAY_INDEX_URL);
  if (!/^https?:\/\//i.test(target)) throw new Error('Enter a valid http(s) index link');

  const indexes = readJson<SourceIndex[]>(K.indexes, []);
  let existing = indexes.find((i) => i.url === target);
  if (!existing) {
    const isDefault = !IS_BYO_SOURCES && (target === EASYPLAY_INDEX_URL || INDEX_MIRRORS.includes(target));
    const urlsToTry = !IS_BYO_SOURCES && isDefault ? [...new Set([target, ...INDEX_MIRRORS])] : [target];
    let text = await firstMirrorText(urlsToTry, { timeoutMs: 15_000, force: true });
    if (!IS_BYO_SOURCES && !text && isDefault) text = JSON.stringify(BUNDLED_FALLBACK_INDEX);
    if (!text) throw new Error('Could not read index');
    const parsed = parseSourceIndex(text);
    if (!parsed.validJson) throw new Error('This link does not point to a valid JSON source index');
    if (!parsed.sources.length) throw new Error('This index listed no valid sources');
    const now = new Date().toISOString();
    existing = {
      id: uid('idx'),
      name: parsed.name || (!IS_BYO_SOURCES && target === EASYPLAY_INDEX_URL ? 'easyPLAY index' : hostOf(target, target)),
      url: target, addedAt: now, fetchedAt: now, lastTriedAt: now, sources: parsed.sources
    };
    indexes.push(existing);
    writeJson(K.indexes, indexes);
  }

  let enabledCount = 0;
  if (enableDefaults && existing.sources.length) {
    const adult = Boolean(getSettings().showAdult);
    const sources = readJson<SiteSource[]>(K.sources, []);
    const allowed = existing.sources.filter((s) => !s.adult || adult);
    const defaults = allowed.filter((s) => s.isDefault ?? s.default);
    for (const s of defaults.length ? defaults : allowed) {
      if (sources.some((x) => x.url === s.url)) continue;
      const entry: SiteSource = { id: `${existing.id}:${s.id}`, name: s.name, url: s.url, category: s.type, type: s.type, adult: s.adult, enabled: true, addedAt: new Date().toISOString() };
      sources.push(entry);
      syncPlaylistSource(entry, 'add');
      enabledCount += 1;
    }
    writeJson(K.sources, sources);
  }
  return { ...existing, enabledCount };
}

let bootstrapPromise: Promise<void> | null = null;
async function ensureBootstrapped(): Promise<void> {
  if (IS_BYO_SOURCES || lsGet(K.bootstrapped) === '1') return;
  if (readJson<SiteSource[]>(K.sources, []).length > 0) { lsSet(K.bootstrapped, '1'); return; }
  // Seed synchronously from the bundled index on first launch so /api/home paints in 0ms, then refresh live index in background.
  const fb = parseSourceIndex(JSON.stringify(BUNDLED_FALLBACK_INDEX));
  if (fb.sources.length) {
    const now = new Date().toISOString();
    const idxId = uid('idx');
    const idxEntry: SourceIndex = { id: idxId, name: fb.name || 'easyPLAY index', url: EASYPLAY_INDEX_URL, addedAt: now, fetchedAt: now, lastTriedAt: now, sources: fb.sources };
    writeJson(K.indexes, [idxEntry]);
    const adult = Boolean(getSettings().showAdult);
    const allowed = fb.sources.filter((s) => !s.adult || adult);
    const defaults = allowed.filter((s) => s.isDefault ?? s.default);
    const seedSources: SiteSource[] = (defaults.length ? defaults : allowed).map((s) => ({
      id: `${idxId}:${s.id}`, name: s.name, url: s.url, category: s.type, type: s.type, adult: s.adult, enabled: true, addedAt: now
    }));
    writeJson(K.sources, seedSources);
    for (const s of seedSources) syncPlaylistSource(s, 'add');
    lsSet(K.bootstrapped, '1');
    if (!bootstrapPromise) {
      bootstrapPromise = addIndexInternal(EASYPLAY_INDEX_URL, false).then(() => { bootstrapPromise = null; }, () => { bootstrapPromise = null; });
    }
    return;
  }
  if (!bootstrapPromise) {
    bootstrapPromise = (async () => {
      try { await addIndexInternal(EASYPLAY_INDEX_URL, true); lsSet(K.bootstrapped, '1'); } catch { /* retry later */ }
      finally { bootstrapPromise = null; }
    })();
  }
  await bootstrapPromise;
}

async function catalogKitsu(catalog: string, extra: string, fromYear = 0): Promise<CatalogTitle[]> {
  const skip = Number(/skip=(\d+)/.exec(extra)?.[1] ?? 0);
  const texts = await Promise.all([skip, skip + 20, skip + 40].map((s) => fetchExternalText(`${KITSU}/catalog/anime/${catalog}${s ? '/skip=' + s : ''}.json`, { ttlMs: 1800_000 })));
  const out = new Map<string, CatalogTitle>();
  for (const text of texts) {
    if (!text) continue;
    try {
      for (const o of (JSON.parse(text).metas ?? []) as Array<Record<string, unknown>>) {
        const imdb = String(o.imdb_id ?? '');
        if (!imdb.startsWith('tt')) continue;
        if (fromYear && Number(/(\d{4})/.exec(String(o.releaseInfo ?? ''))?.[1] ?? 0) < fromYear) continue;
        const t = parseCinemetaMeta(o, String(o.type) === 'movie' ? 'movie' : 'series');
        t.id = imdb; t.anime = true;
        out.set(t.id, t);
      }
    } catch { /* ignore bad page */ }
  }
  return [...out.values()];
}

/** Keyless actor filmography for standalone mode (Wikidata cast credits, TVMaze fallback for series). */
async function wikidataPersonQid(name: string): Promise<string> {
  const url = `https://www.wikidata.org/w/api.php?action=wbsearchentities&search=${encodeURIComponent(name)}&language=en&uselang=en&format=json&limit=6&type=item&origin=*`;
  const txt = await fetchExternalText(url, { ttlMs: 1800_000, timeoutMs: 9000, ua: PERSON_UA });
  if (!txt) return '';
  try {
    const list = ((JSON.parse(txt) as { search?: Array<{ id?: string; description?: string }> }).search ?? [])
      .filter((x) => /^Q\d+$/.test(String(x.id ?? '')));
    const personRe = /actor|actress|film|movie|director|screenwriter|producer|comedian|entertainer|voice|performer|television/i;
    const hit = list.find((x) => personRe.test(String(x.description ?? '')) && !/filmography/i.test(String(x.description ?? ''))) ?? list[0];
    return String(hit?.id ?? '');
  } catch { return ''; }
}

async function tvmazePersonCredits(name: string): Promise<Array<{ imdb: string; label: string; released: string }>> {
  const sTxt = await fetchExternalText(`https://api.tvmaze.com/search/people?q=${encodeURIComponent(name)}`, { ttlMs: 1800_000, timeoutMs: 9000, ua: PERSON_UA });
  if (!sTxt) return [];
  let pid = 0;
  try {
    const arr = JSON.parse(sTxt) as Array<{ person?: { id?: number } }>;
    for (const x of Array.isArray(arr) ? arr : []) { if (Number(x.person?.id) > 0) { pid = Number(x.person?.id); break; } }
  } catch { /* ignore */ }
  if (!pid) return [];
  const cTxt = await fetchExternalText(`https://api.tvmaze.com/people/${pid}/castcredits?embed=show`, { ttlMs: 1800_000, timeoutMs: 9000, ua: PERSON_UA });
  if (!cTxt) return [];
  const out = new Map<string, { imdb: string; label: string; released: string }>();
  try {
    const arr = JSON.parse(cTxt) as Array<{ _embedded?: { show?: { name?: string; premiered?: string; externals?: { imdb?: string } } } }>;
    for (const c of Array.isArray(arr) ? arr : []) {
      const show = c._embedded?.show;
      const imdb = String(show?.externals?.imdb ?? '');
      if (!show?.name || !/^tt\d+$/.test(imdb) || out.has(imdb)) continue;
      out.set(imdb, { imdb, label: show.name, released: String(show.premiered ?? '').slice(0, 10) });
    }
  } catch { /* ignore */ }
  return [...out.values()];
}

async function catalogPerson(type: 'movie' | 'series', name: string, skip: number): Promise<CatalogTitle[]> {
  const clean = name.trim();
  if (!clean) return [];
  const map = new Map<string, { imdb: string; label: string; released: string; series: boolean }>();
  const qid = await wikidataPersonQid(clean);
  if (qid) {
    const sparql = `SELECT ?film ?filmLabel ?imdb ?date ?instance ?instanceLabel WHERE {
  ?film wdt:P161 wd:${qid} .
  OPTIONAL { ?film wdt:P345 ?imdb. }
  OPTIONAL { ?film wdt:P577 ?date. }
  OPTIONAL { ?film wdt:P31 ?instance. }
  SERVICE wikibase:label { bd:serviceParam wikibase:language "en". }
} LIMIT 500`;
    const txt = await fetchExternalText(`https://query.wikidata.org/sparql?format=json&query=${encodeURIComponent(sparql)}`, { ttlMs: 1800_000, timeoutMs: 12000, ua: PERSON_UA });
    if (txt) {
      try {
        type Row = { filmLabel?: { value?: string }; imdb?: { value?: string }; date?: { value?: string }; instanceLabel?: { value?: string } };
        const rows = ((JSON.parse(txt) as { results?: { bindings?: Row[] } }).results?.bindings ?? []);
        for (const r of rows) {
          const imdb = String(r.imdb?.value ?? '').trim();
          if (!/^tt\d+$/.test(imdb)) continue;
          const instLabel = String(r.instanceLabel?.value ?? '');
          if (/\bepisode\b/i.test(instLabel)) continue;
          const label = String(r.filmLabel?.value ?? '').trim();
          const date = String(r.date?.value ?? '').slice(0, 10);
          let e = map.get(imdb);
          if (!e) { e = { imdb, label: '', released: '', series: false }; map.set(imdb, e); }
          if (label && !/^Q\d+$/.test(label) && !e.label) e.label = label;
          if (date && (!e.released || date < e.released)) e.released = date;
          if (/series|program|soap opera/i.test(instLabel) && !/film/i.test(instLabel)) e.series = true;
        }
      } catch { /* ignore */ }
    }
  }
  let picked = [...map.values()].filter((e) => (type === 'series' ? e.series : !e.series));
  if (!picked.length && type === 'series') {
    picked = (await tvmazePersonCredits(clean)).map((x) => ({ ...x, series: true }));
  }
  picked.sort((a, b) => (b.released || '').localeCompare(a.released || ''));
  const out: CatalogTitle[] = picked.map((e) => ({
    id: e.imdb, tmdb: '', type, name: e.label, year: e.released.slice(0, 4), released: e.released,
    rating: '', poster: '', background: '', overview: '', runtime: '', genres: '', trailer: '',
    anime: false, episodes: []
  }));
  return (await enrichCinemeta(type, out)).slice(skip, skip + 200);
}

/** Fill IMDb ratings, posters and blurbs from Cinemeta so Rating/Newest sorts work on cast pages. */
async function enrichCinemeta(type: 'movie' | 'series', list: CatalogTitle[]): Promise<CatalogTitle[]> {
  const out = list.map((t) => ({ ...t }));
  let i = 0;
  const work = async (): Promise<void> => {
    while (i < out.length) {
      const t = out[i++];
      const txt = await fetchExternalText(`${CINEMETA}/meta/${type}/${t.id}.json`, { ttlMs: 1800_000, timeoutMs: 8000, ua: PERSON_UA });
      if (!txt) continue;
      try {
        const raw = (JSON.parse(txt) as { meta?: Record<string, unknown> }).meta;
        if (!raw) continue;
        const m = parseCinemetaMeta(raw, type);
        for (const k of ['name', 'rating', 'poster', 'background', 'overview', 'runtime', 'genres', 'year', 'released', 'tmdb'] as const) {
          if (m[k] && (k !== 'name' || !t.name)) (t as unknown as Record<string, unknown>)[k] = m[k];
        }
      } catch { /* keep Wikidata data */ }
    }
  };
  await Promise.all(Array.from({ length: Math.min(8, out.length) }, () => work()));
  return out.filter((t) => t.name);
}
async function catalogList(type: 'movie' | 'series' | 'anime', extra: string, _country: string): Promise<CatalogTitle[]> {
  if (type === 'anime') {
    if (extra === 'new' || extra.startsWith('new&')) return catalogKitsu('kitsu-anime-airing', extra, new Date().getFullYear() - 1);
    return catalogKitsu(extra === 'popular' || extra.startsWith('popular&') || !extra ? 'kitsu-anime-popular' : 'kitsu-anime-trending', extra);
  }
  const skip = Number(/(?:^|&)skip=(\d+)/.exec(extra)?.[1] ?? 0);
  const rest = extra.replace(/&?skip=\d+/g, '').replace(/^&/, '');
  const aioBase = getAioBase();
  if (rest.startsWith('aio=')) {
    if (!aioBase) return [];
    const spec = rest.slice(4);
    const parts = spec.split('/');
    if (parts.length < 2) return [];
    const rawType = parts[0], rawId = parts[1], rawRest = parts.slice(2).join('/');
    const extraPath = rawRest ? `/${rawRest}${skip > 0 ? `&skip=${skip}` : ''}` : skip > 0 ? `/skip=${skip}` : '';
    return parseAioListText(await fetchExternalText(`${aioBase}/catalog/${encodeURIComponent(rawType)}/${encodeURIComponent(rawId)}${extraPath}.json`, { ttlMs: 1800_000 }), rawType);
  }
  if (rest.startsWith('person=')) {
    return catalogPerson(type, decodeURIComponent(rest.slice(7)), skip);
  }
  if (rest.startsWith('lang:')) {
    const body = rest.slice(5);
    const sortNew = body.endsWith(':new');
    const lang = sortNew ? body.slice(0, -4) : body;
    if (aioBase) {
      const aList = parseAioListText(await fetchExternalText(`${aioBase}/catalog/${type}/tmdb.language/genre=${encodeURIComponent(lang)}${skip ? `&skip=${skip}` : ''}.json`, { ttlMs: 1800_000 }), type);
      if (aList.length) return sortNew ? [...aList].sort((a, b) => b.released.localeCompare(a.released)) : aList;
    }
    if (!IS_BYO_SOURCES && (skip === 0 || !sortNew)) {
      const scraperText = await firstMirrorText(LANGUAGE_BASE_MIRRORS.map((b) => `${b}${encodeURIComponent(lang)}.json`), { ttlMs: 1800_000 });
      if (scraperText) {
        try {
          const raw = (JSON.parse(scraperText) as Record<string, Record<string, unknown[]>>)[type]?.[sortNew ? 'new' : 'popular'];
          if (Array.isArray(raw) && raw.length) {
            return raw.map((x) => parseBrandTitle(x as Record<string, unknown>)).filter((t): t is CatalogTitle => t !== null).slice(skip, skip + 50);
          }
        } catch { /* fallback */ }
      }
    }
    if (IS_BYO_SOURCES || !TMDB_ADDON) return [];
    const list = parseTmdbAddonList(
      await fetchExternalText(`${TMDB_ADDON}/catalog/${type}/tmdb.language/genre=${encodeURIComponent(lang)}${sortNew ? '&sort=new' : ''}${skip ? `&skip=${skip}` : ''}.json`, { ttlMs: 1800_000 }),
      type
    );
    return sortNew ? [...list].sort((a, b) => b.released.localeCompare(a.released)) : list;
  }
  if (rest === 'new' || rest === 'genre=New') {
    if (skip > 0) return [];
    const yr = new Date().getFullYear();
    const urls: string[] = [];
    for (const y of [yr, yr - 1]) urls.push(`${CINEMETA}/catalog/${type}/year/genre=${y}.json`, `${CINEMETA}/catalog/${type}/year/genre=${y}&skip=50.json`);
    const found = new Map<string, CatalogTitle>();
    for (const txt of await Promise.all(urls.map((u) => fetchExternalText(u, { ttlMs: 1800_000 })))) {
      for (const t of parseCinemetaList(txt, type)) {
        if (t.released.length >= 10) {
          const age = (Date.now() - Date.parse(t.released.slice(0, 10))) / 86_400_000;
          if (age >= 0 && age <= 200) found.set(t.id, t);
        }
      }
    }
    const sorted = [...found.values()].sort((a, b) => b.released.localeCompare(a.released));
    return sorted.length ? sorted : parseCinemetaList(await fetchExternalText(`${CINEMETA}/catalog/${type}/top.json`, { ttlMs: 1800_000 }), type);
  }
  const mapped = cinemetaExtra(type, extra);
  return parseCinemetaList(await fetchExternalText(`${CINEMETA}/catalog/${type}/top${mapped ? '/' + mapped : ''}.json`, { ttlMs: 1800_000 }), type);
}

async function catalogMeta(type: 'movie' | 'series', id: string): Promise<CatalogTitle | null> {
  const aioBase = getAioBase();
  const tmdbP = !IS_BYO_SOURCES && TMDB_ADDON
    ? fetchExternalText(`${TMDB_ADDON}/meta/${type}/${id}.json`, { ttlMs: 1800_000, timeoutMs: 2200 })
    : Promise.resolve(null);
  const [aText, cText] = await Promise.all([
    aioBase ? fetchExternalText(`${aioBase}/meta/${type}/${encodeURIComponent(id)}.json`, { ttlMs: 1800_000, timeoutMs: 3000 }) : Promise.resolve(null),
    fetchExternalText(`${CINEMETA}/meta/${type}/${id}.json`, { ttlMs: 1800_000 })
  ]);
  if (aText) {
    try {
      const m = (JSON.parse(aText) as { meta?: Record<string, unknown> }).meta;
      const parsed = m ? parseAioMetaObj(m, type) : null;
      if (parsed) return parsed;
    } catch { /* fallback to Cinemeta */ }
  }
  let tText: string | null = null;
  if (!IS_BYO_SOURCES && TMDB_ADDON) {
    let timer = 0;
    try {
      tText = await Promise.race([
        tmdbP,
        new Promise<null>((resolve) => { timer = window.setTimeout(() => resolve(null), cText ? 350 : 2200); })
      ]);
    } finally {
      if (timer) window.clearTimeout(timer);
    }
  }
  if (!cText && !tText) return null;
  try {
    const base = cText ? (JSON.parse(cText).meta as Record<string, unknown>) : {};
    const extra = tText ? (JSON.parse(tText).meta as Record<string, unknown>) : {};
    const merged: Record<string, unknown> = { ...extra, ...base };
    for (const k of ['ageRating', 'app_extras']) if (extra[k] !== undefined) merged[k] = extra[k];
    if (!merged.moviedb_id && extra.id) merged.moviedb_id = String(extra.id).replace(/^tmdb:/, '');
    const out = parseCinemetaMeta(merged, type);
    if (!out.name) return null;
    const cast = ((merged.app_extras ?? {}) as { cast?: Array<Record<string, unknown>> }).cast;
    if (Array.isArray(cast) && cast.length) {
      out.people = cast.slice(0, 20).map((p) => ({ name: String(p.name ?? ''), character: p.character ? String(p.character) : undefined, photo: p.photo ? String(p.photo) : undefined })).filter((p) => p.name);
      if (!out.cast?.length) out.cast = out.people.map((p) => p.name);
    }
    if (type === 'movie' && out.genres.includes('Animation')) {
      let armTimer = 0;
      try {
        const arm = await Promise.race([
          fetchExternalText(`${ARM}${out.id}`, { ttlMs: 3600_000, timeoutMs: 2500 }),
          new Promise<null>((resolve) => { armTimer = window.setTimeout(() => resolve(null), 450); })
        ]);
        out.anime = Boolean(arm && arm.trim().startsWith('[{'));
      } finally {
        if (armTimer) window.clearTimeout(armTimer);
      }
    }
    return out;
  } catch { return null; }
}

async function skipTimes(tmdb?: string, imdb?: string, season = 1, episode = 1, anime = false): Promise<SkipPart[]> {
  if (tmdb) {
    const parts = parseIntroDb(await fetchExternalText(`${INTRO_DB}${encodeURIComponent(tmdb)}&season=${season}&episode=${episode}`, { ttlMs: 3600_000, timeoutMs: 4000 }));
    if (parts.length) return parts;
  }
  if (!anime || !imdb) return [];
  const armText = await fetchExternalText(`${ARM}${encodeURIComponent(imdb)}`, { ttlMs: 3600_000, timeoutMs: 4000 });
  if (!armText) return [];
  try {
    const tv = (JSON.parse(armText) as Array<Record<string, unknown>>).filter((o) => o.media !== 'OVA' && o.media !== 'SPECIAL');
    const pick = tv.find((o) => Number(o['thetvdb-season'] ?? -1) === season) ?? (tv.length === 1 ? tv[0] : null);
    const mal = pick?.myanimelist ? String(pick.myanimelist) : '';
    if (!mal) return [];
    return parseAniSkip(await fetchExternalText(`${ANISKIP}${mal}/${episode}?types=op&types=ed&types=mixed-op&types=mixed-ed&types=recap&episodeLength=0`, { ttlMs: 3600_000, timeoutMs: 4000 }));
  } catch { return []; }
}

async function resolveDeeplinks(tmdb: string, type: 'movie' | 'series', season = 1, episode = 1, anime = false): Promise<DeeplinkSite[]> {
  if (!tmdb) return [];
  await ensureBootstrapped();
  const sources = readJson<SiteSource[]>(K.sources, []);
  const dlUrls = sources.filter((s) => s.enabled !== false && s.type === 'deeplinks' && /^https?:\/\//i.test(s.url)).map((s) => s.url);
  if (IS_BYO_SOURCES && dlUrls.length === 0) return [];
  const table: Record<string, { movie?: string; tv?: string; episode?: string; anime?: string; stable?: boolean; cloudflare?: boolean }> = {};
  const mergeObj = (raw: Record<string, unknown>): void => {
    for (const [k, v] of Object.entries(raw)) {
      if (!k.startsWith('@') && v && typeof v === 'object' && !Array.isArray(v)) {
        table[k] = { ...(table[k] ?? {}), ...(v as { movie?: string; tv?: string; episode?: string; anime?: string; stable?: boolean; cloudflare?: boolean }) };
      }
    }
  };
  if (!IS_BYO_SOURCES) mergeObj(BUNDLED_FALLBACK_DEEPLINKS as Record<string, unknown>);
  const sitesSrc = sources.find((s) => s.type === 'sites' && s.enabled !== false);
  const customDlUrls = [...new Set(dlUrls.filter((u) => IS_BYO_SOURCES || !DEEPLINK_MIRRORS.includes(u)))];
  // Fetch default deeplink mirrors, custom deeplink feeds, and sites metadata ALL in parallel with 4s timeout.
  const [mirrorText, customTexts, sText] = await Promise.all([
    IS_BYO_SOURCES ? Promise.resolve(null) : firstMirrorText(DEEPLINK_MIRRORS, { ttlMs: 3600_000, timeoutMs: 4000 }),
    Promise.all(customDlUrls.map((u) => fetchExternalText(u, { ttlMs: 3600_000, timeoutMs: 4000 }).catch(() => null))),
    sitesSrc ? fetchExternalText(sitesSrc.url, { ttlMs: 1800_000, timeoutMs: 4000 }).catch(() => null) : Promise.resolve(null)
  ]);
  if (mirrorText) try { mergeObj(JSON.parse(mirrorText) as Record<string, unknown>); } catch { /* ignore */ }
  for (let i = 0; i < customTexts.length; i++) {
    const text = customTexts[i];
    if (text) try { mergeObj(JSON.parse(text) as Record<string, unknown>); } catch { /* ignore */ }
  }

  const sitesMeta = new Map<string, { stable?: boolean; has4k?: boolean }>();
  if (sText) {
    try {
      const parsed = JSON.parse(sText) as { rows?: Record<string, Array<{ url?: string; pick?: boolean; stable?: boolean; tags?: string[] }>> };
      for (const list of Object.values(parsed.rows ?? {})) {
        for (const item of list ?? []) {
          if (!item?.url) continue;
          const h = cleanHost(item.url), tags = (item.tags ?? []).map((x) => String(x).toLowerCase());
          const stable = Boolean(item.pick || item.stable || tags.some((x) => /stable|fast|pick/.test(x)));
          const has4k = tags.some((x) => /\b4k\b/.test(x));
          for (const key of [h, siteStem(h)].filter(Boolean)) {
            const prev = sitesMeta.get(key);
            sitesMeta.set(key, { stable: Boolean(prev?.stable || stable), has4k: Boolean(prev?.has4k || has4k) });
          }
        }
      }
    } catch { /* ignore */ }
  }

  const kinds: Array<'movie' | 'tv' | 'episode' | 'anime'> = type === 'series' ? (anime ? ['anime', 'episode', 'tv'] : ['episode', 'tv']) : ['movie'];
  const out: DeeplinkSite[] = [];
  for (const [host, tpl] of Object.entries(table)) {
    let support = 0;
    for (let i = 0; i < kinds.length; i++) if (tpl[kinds[i]]) support |= 1 << (kinds.length - 1 - i);
    const tmpl = type === 'movie' ? tpl.movie : anime && tpl.anime ? tpl.anime : episode <= 1 ? (tpl.tv ?? tpl.episode) : (tpl.episode ?? tpl.tv);
    if (!tmpl) continue;
    const ch = cleanHost(host);
    const meta = sitesMeta.get(ch) ?? sitesMeta.get(siteStem(ch));
    const stable = Boolean(tpl.stable || meta?.stable);
    out.push({
      host,
      url: 'https://' + host + tmpl.replace('{tmdb}', tmdb).replace('{season}', String(season)).replace('{episode}', String(episode)),
      support,
      ...(stable ? { stable: true } : {}),
      ...(meta?.has4k ? { has4k: true } : {}),
      ...(tpl.cloudflare ? { challenged: true } : {})
    });
  }
  const settings = getSettings();
  return rankDeeplinks(out, settings.siteRules ?? {}, {
    sitePlays: settings.sitePlays,
    siteOrder: settings.siteOrder?.[anime ? 'anime' : type],
    favorites: readJson<FavoriteEntry[]>(K.favorites, []).map((f) => f.url)
  });
}

/* ---- Standalone Stream Racer ---- */

interface HostStatEntry { wins: number; fails: number; avgMs: number; avgHeight: number; cooldownUntil: number; challengedUntil: number; }
const pendingNativeRaces = new Map<string, { resolve: (v: unknown) => void }>();
const raceCache = new Map<string, { at: number; result: Record<string, unknown> }>();
const warmPromises = new Map<string, Promise<unknown>>();
let warmRaceId = '';
let currentProgress: Record<string, unknown> = { active: false };

interface SaCastDevice { id: string; kind: 'chromecast' | 'dlna'; name: string; host: string; controlUrl?: string; }
const pendingCastScans = new Map<string, (devices: SaCastDevice[]) => void>();
const pendingCasts = new Map<string, (res: { ok: boolean; error?: string }) => void>();

function ensureNativeCastGlobals(): void {
  if (typeof window === 'undefined') return;
  const w = window as unknown as {
    __epCastScanDone?: (id: string, devices: unknown) => void;
    __epCastDone?: (id: string, res: unknown) => void;
  };
  if (!w.__epCastScanDone) {
    w.__epCastScanDone = (id, devices) => {
      const r = pendingCastScans.get(id);
      if (r) { pendingCastScans.delete(id); r(Array.isArray(devices) ? devices as SaCastDevice[] : []); }
    };
  }
  if (!w.__epCastDone) {
    w.__epCastDone = (id, res) => {
      const r = pendingCasts.get(id);
      if (r) {
        pendingCasts.delete(id);
        const out = (res && typeof res === 'object') ? res as { ok?: boolean; error?: string } : {};
        r({ ok: Boolean(out.ok), error: out.error ? String(out.error) : undefined });
      }
    };
  }
}

async function nativeCastDevices(): Promise<SaCastDevice[]> {
  if (IS_TV_CLASSIC) return [];
  const nat = nativeAndroidBridge();
  if (!nat?.castScan) return [];
  ensureNativeCastGlobals();
  const reqId = 'cs-' + Math.random().toString(36).slice(2, 10);
  return new Promise<SaCastDevice[]>((resolve) => {
    const timer = window.setTimeout(() => { pendingCastScans.delete(reqId); resolve([]); }, 9000);
    pendingCastScans.set(reqId, (devices) => { window.clearTimeout(timer); resolve(devices); });
    try { nat.castScan?.(reqId); } catch { window.clearTimeout(timer); pendingCastScans.delete(reqId); resolve([]); }
  });
}

async function nativeCastPlay(device: SaCastDevice, url: string, title: string, type: string): Promise<{ ok: boolean; error?: string }> {
  if (IS_TV_CLASSIC) return { ok: false, error: 'Casting is not available on this TV build' };
  const nat = nativeAndroidBridge();
  if (!nat?.castTo) return { ok: false, error: 'Casting requires the easyPLAY Android app, Desktop app, or a paired host server.' };
  let targetUrl = url;
  if (/^http:\/\/(?:127\.0\.0\.1|localhost):\d+/i.test(targetUrl)) {
    // The cast device fetches the stream itself; a loopback proxy URL is unreachable on the TV.
    let lan = '';
    try { lan = nat.getCastProxyBase?.() ?? ''; } catch { lan = ''; }
    if (!lan) return { ok: false, error: 'Could not expose the local stream proxy on your Wi-Fi network' };
    targetUrl = rewriteCastLoopbackUrl(targetUrl, lan);
  }
  ensureNativeCastGlobals();
  const reqId = 'cast-' + Math.random().toString(36).slice(2, 10);
  return new Promise<{ ok: boolean; error?: string }>((resolve) => {
    const timer = window.setTimeout(() => { pendingCasts.delete(reqId); resolve({ ok: false, error: 'Cast timed out' }); }, 25_000);
    pendingCasts.set(reqId, (res) => { window.clearTimeout(timer); resolve(res); });
    try {
      nat.castTo?.(reqId, JSON.stringify({
        device: { id: device.id, kind: device.kind, name: device.name, host: device.host || '', controlUrl: device.controlUrl || '' },
        url: targetUrl, title, type
      }));
    } catch (e) {
      window.clearTimeout(timer);
      pendingCasts.delete(reqId);
      resolve({ ok: false, error: String((e as Error)?.message || e) });
    }
  });
}

function ensureNativeRaceGlobals(): void {
  if (typeof window === 'undefined') return;
  const w = window as unknown as { __epNativeRaceDone?: (id: string, result: unknown) => void };
  if (!w.__epNativeRaceDone) {
    w.__epNativeRaceDone = (id, result) => {
      const entry = pendingNativeRaces.get(id);
      if (entry) { pendingNativeRaces.delete(id); entry.resolve(result); }
    };
  }
}

function getRaceStats(): Record<string, HostStatEntry> {
  const now = Date.now(), out: Record<string, HostStatEntry> = {};
  for (const [k, v] of Object.entries(readJson<Record<string, HostStatEntry>>(K.raceStats, {}))) {
    out[k] = { ...v, cooldownUntil: v.cooldownUntil > now ? v.cooldownUntil : 0, challengedUntil: v.challengedUntil > now ? v.challengedUntil : 0 };
  }
  return out;
}

function recordRaceStat(host: string, ok: boolean, ttfbMs = 0, height = 0): void {
  if (!host) return;
  const clean = host.replace(/^www\./i, '').toLowerCase();
  const stats = getRaceStats();
  const cur = stats[clean] ?? { wins: 0, fails: 0, avgMs: 0, avgHeight: 0, cooldownUntil: 0, challengedUntil: 0 };
  if (ok) {
    cur.wins += 1;
    if (ttfbMs > 0) cur.avgMs = cur.avgMs ? Math.round((cur.avgMs + ttfbMs) / 2) : ttfbMs;
    if (height > 0) cur.avgHeight = cur.avgHeight ? Math.round((cur.avgHeight + height) / 2) : height;
    cur.cooldownUntil = 0;
  } else {
    cur.fails += 1;
    if (cur.fails >= 3) cur.cooldownUntil = Date.now() + 10 * 60_000;
  }
  stats[clean] = cur;
  writeJson(K.raceStats, stats);
}

const scanStandaloneHtml = (html: string, baseUrl: string): string[] => filterStreamUrls(extractMediaUrlsFromHtml(html, baseUrl), false);

async function queryStandaloneStreamAddons(payload: Record<string, unknown>, t0: number) {
  const settingsAddons = Array.isArray(getSettings().streamAddons) ? (getSettings().streamAddons as string[]) : [];
  const reqAddons = Array.isArray(payload.streamAddons) ? (payload.streamAddons as string[]) : settingsAddons;
  const unique = [...new Set(reqAddons.map(cleanAddonUrl).filter((u) => /^https?:\/\//i.test(u)))].slice(0, 24);
  const imdb = String(payload.imdb ?? ''), tmdb = String(payload.tmdb ?? '');
  const baseId = imdb.startsWith('tt') ? imdb : tmdb ? `tmdb:${tmdb}` : '';
  if (!unique.length || !baseId) return [];
  const season = Number(payload.season ?? 0), episode = Number(payload.episode ?? 0);
  const mediaType = payload.mediaType === 'series' || (season > 0 && episode > 0) ? 'series' : 'movie';
  const id = mediaType === 'series' && season > 0 && episode > 0 ? `${baseId}:${season}:${episode}` : baseId;
  const forceFresh = Boolean(payload.forceFresh);
  const maxQuality = Number(payload.maxQuality ?? getSettings().maxQuality ?? 0) || 0;
  const profile: AutoPlayProfile | undefined = payload.autoPlayProfile && typeof payload.autoPlayProfile === 'object'
    ? (payload.autoPlayProfile as AutoPlayProfile)
    : (getSettings().autoPlayProfile as AutoPlayProfile | undefined);
  const lists = await Promise.all(unique.map(async (root) => {
    const txt = await fetchExternalText(`${root}/stream/${mediaType}/${encodeURIComponent(id)}.json`, { ttlMs: 60_000, timeoutMs: 2800, force: forceFresh });
    if (!txt) return [];
    try { return parseStremioStreamList(JSON.parse(txt), hostOf(root, 'addon')); } catch { return []; }
  }));
  const seen = new Set<string>();
  const out = [];
  for (const list of lists) {
    for (const it of list) {
      if (seen.has(it.url)) continue;
      seen.add(it.url);
      if (maxQuality > 0 && it.qualityHeight > maxQuality && !payload.enumerate) continue;
      out.push({
        url: it.url, type: it.type, headers: it.headers, subtitles: it.subtitles, host: it.addonHost,
        siteUrl: it.url, pageUrl: it.url, qualityHeight: it.qualityHeight, qualityLabel: it.qualityLabel,
        ttfbMs: Math.max(1, Date.now() - t0), via: 'addon' as const,
        ...(it.label ? { label: it.label } : {}),
        ...(it.meta ? { meta: it.meta } : {})
      });
    }
  }
  const maxCap = payload.enumerate ? Math.max(8, Math.min(30, Number(payload.maxResults ?? 16) || 16)) : 8;
  if (profile && profile.enabled !== false && out.length > 1) {
    const scored = out.map((item, idx) => ({
      item,
      pScore: scoreStreamForProfile({ url: item.url, label: item.label || item.host, quality: item.qualityLabel, qualityHeight: item.qualityHeight, source: item.host, meta: item.meta }, profile),
      idx
    }));
    scored.sort((a, b) => (b.pScore - a.pScore) || (b.item.qualityHeight - a.item.qualityHeight) || (a.idx - b.idx));
    return scored.slice(0, maxCap).map((x) => x.item);
  }
  return out.sort((a, b) => b.qualityHeight - a.qualityHeight).slice(0, maxCap);
}

async function tier1HttpExtract(url: string): Promise<{ streams: Array<{ url: string; type: ReturnType<typeof detectStreamType> }>; referer: string }> {
  const origin = (() => { try { return new URL(url).origin + '/'; } catch { return url; } })();
  const html = await fetchExternalText(url, { timeoutMs: 3000, force: true });
  if (!html || isChallengeHtml(html)) return { streams: [], referer: origin };
  const direct = scanStandaloneHtml(html, url);
  if (direct.length) return { streams: direct.map((u) => ({ url: u, type: detectStreamType(u) })), referer: origin };
  const visited = new Set<string>([url]);
  const initialFrames = extractIframeUrlsFromHtml(html, url, { adblock: true, limit: 3 }).filter((u) => !visited.has(u));
  if (!initialFrames.length) return { streams: [], referer: origin };

  const hit = await new Promise<{ streams: Array<{ url: string; type: ReturnType<typeof detectStreamType> }>; referer: string } | null>((resolve) => {
    let active = 0, done = false, total = 0;
    const finish = (val: { streams: Array<{ url: string; type: ReturnType<typeof detectStreamType> }>; referer: string } | null): void => {
      if (!done) { done = true; resolve(val); }
    };
    const launch = (fUrl: string, ref: string, depth: number): void => {
      if (done || total >= 6 || visited.has(fUrl)) return;
      visited.add(fUrl); total += 1; active += 1;
      void (async () => {
        try {
          const fHtml = await fetchExternalText(fUrl, { timeoutMs: depth === 1 ? 2000 : 1400, force: true, ref });
          if (!fHtml || done || isChallengeHtml(fHtml)) return;
          const fRef = (() => { try { return new URL(fUrl).origin + '/'; } catch { return ref; } })();
          const list = scanStandaloneHtml(fHtml, fUrl);
          if (list.length) { finish({ streams: list.map((u) => ({ url: u, type: detectStreamType(u) })), referer: fRef }); return; }
          if (depth < 2 && !done) for (const n of extractIframeUrlsFromHtml(fHtml, fUrl, { adblock: true, limit: 2 })) launch(n, fRef, depth + 1);
        } catch { /* ignore */ } finally {
          active -= 1;
          if (active <= 0) finish(null);
        }
      })();
    };
    for (const fUrl of initialFrames) launch(fUrl, origin, 1);
    if (active === 0) finish(null);
  });
  return hit ?? { streams: [], referer: origin };
}

const pendingStandaloneCancels = new Map<string, () => void>();

function cancelPendingNativeRace(id: string): void {
  if (!id) return;
  if (!IS_TV_CLASSIC) nativeAndroidBridge()?.cancelRace?.(id);
  const stopHttp = pendingStandaloneCancels.get(id);
  if (stopHttp) {
    pendingStandaloneCancels.delete(id);
    stopHttp();
  }
  const entry = pendingNativeRaces.get(id);
  if (entry) {
    pendingNativeRaces.delete(id);
    entry.resolve({ ok: false, canceled: true, raceId: id, backups: [], tried: 0, elapsedMs: 0, error: 'Canceled' });
  }
}

async function runStandaloneRace(payload: Record<string, unknown>, fixedRaceId?: string): Promise<Record<string, unknown>> {
  const cacheKey = String(payload.cacheKey ?? '');
  const enumerate = Boolean(payload.enumerate);
  const maxResults = Math.max(1, Math.min(30, Number(payload.maxResults ?? (enumerate ? 16 : 4)) || (enumerate ? 16 : 4)));
  if (!enumerate && cacheKey && !payload.forceFresh) {
    const hit = raceCache.get(cacheKey);
    if (hit && Date.now() - hit.at < 300_000) return { ...hit.result, fromCache: true };
    const inflight = warmPromises.get(cacheKey);
    if (inflight) return (await inflight) as Record<string, unknown>;
  }
  const sites = Array.isArray(payload.sites) ? (payload.sites as Array<{ url: string; host: string; search?: boolean; query?: string; has4k?: boolean }>) : [];
  const raceId = fixedRaceId || uid('sa-race');
  const t0 = Date.now();

  // Don't block site racing for 3.2s when an addon is slow: give addons a 550ms head-start if sites exist,
  // and keep collecting addon results in the background to merge with site winners.
  const addonP = queryStandaloneStreamAddons(payload, t0);
  let addonCands: Awaited<ReturnType<typeof queryStandaloneStreamAddons>> = [];
  if (sites.length > 0 && !enumerate) {
    let headTimer = 0;
    try {
      const fast = await Promise.race([
        addonP.then((list) => ({ settled: true as const, list })),
        new Promise<{ settled: false; list: [] }>((resolve) => { headTimer = window.setTimeout(() => resolve({ settled: false, list: [] }), 550); })
      ]);
      addonCands = fast.list;
    } finally {
      if (headTimer) window.clearTimeout(headTimer);
    }
  } else {
    addonCands = await addonP;
  }
  if (addonCands.length > 0 && (!enumerate || !sites.length)) {
    const [winner, ...rest] = addonCands;
    const out = { ok: true, raceId, winner, backups: rest.slice(0, enumerate ? maxResults : 8), tried: addonCands.length, elapsedMs: Date.now() - t0 };
    if (!enumerate && cacheKey) raceCache.set(cacheKey, { at: Date.now(), result: out });
    if (!IS_TV_CLASSIC && winner.url) {
      iosNativeBridge()?.avPrewarm?.(JSON.stringify({ url: winner.url, headers: winner.headers ?? {} }));
    }
    currentProgress = { active: false };
    return out;
  }
  if (!sites.length) return { ok: false, raceId: '', backups: [], tried: 0, elapsedMs: 0, error: 'No sites to race' };

  const mergeWithAddons = (res: Record<string, unknown>): Record<string, unknown> => {
    if (!addonCands.length) return res;
    type CandLike = { url: string; qualityHeight?: number; ttfbMs?: number };
    const combined: CandLike[] = [];
    const seen = new Set<string>();
    const pushItem = (c: unknown): void => {
      if (!c || typeof c !== 'object') return;
      const item = c as CandLike;
      if (!item.url || seen.has(item.url)) return;
      seen.add(item.url);
      combined.push(item);
    };
    for (let i = 0; i < addonCands.length; i++) pushItem(addonCands[i]);
    if (res.winner) pushItem(res.winner);
    if (Array.isArray(res.backups)) {
      for (let i = 0; i < res.backups.length; i++) pushItem(res.backups[i]);
    }
    if (!combined.length) return res;
    combined.sort((a, b) => (b.qualityHeight ?? 0) - (a.qualityHeight ?? 0) || (a.ttfbMs ?? 99999) - (b.ttfbMs ?? 99999));
    return {
      ok: true,
      raceId: String(res.raceId || raceId),
      winner: combined[0],
      backups: combined.slice(1, maxResults + 1),
      tried: Math.max(Number(res.tried ?? 0), addonCands.length),
      elapsedMs: Date.now() - t0
    };
  };

  const nat = IS_TV_CLASSIC ? null : nativeAndroidBridge();
  const stats = getRaceStats(), now = Date.now();
  const prefHost = !payload.skipSticky ? String(payload.preferredHost ?? '').replace(/^www\./i, '').toLowerCase() : '';
  const ordered = [...sites].sort((a, b) => {
    const hA = a.host.replace(/^www\./i, '').toLowerCase(), hB = b.host.replace(/^www\./i, '').toLowerCase();
    if (prefHost && (hA === prefHost) !== (hB === prefHost)) return hA === prefHost ? -1 : 1;
    const coolDiff = ((stats[hA]?.cooldownUntil ?? 0) > now ? 1 : 0) - ((stats[hB]?.cooldownUntil ?? 0) > now ? 1 : 0);
    return coolDiff || (stats[hB]?.wins ?? 0) - (stats[hA]?.wins ?? 0);
  });

  if (nat?.raceSites) {
    ensureNativeRaceGlobals();
    currentProgress = { active: true, raceId, cacheKey, tried: 0, total: ordered.length, elapsedMs: 0 };
    const result = await new Promise<Record<string, unknown>>((resolve) => {
      const timer = window.setTimeout(() => {
        if (pendingNativeRaces.delete(raceId)) {
          nat.cancelRace?.(raceId);
          resolve({ ok: false, raceId, backups: [], tried: ordered.length, elapsedMs: Date.now() - t0, error: 'Source search timed out' });
        }
      }, 25_000);
      pendingNativeRaces.set(raceId, {
        resolve: (val) => {
          window.clearTimeout(timer);
          resolve((val && typeof val === 'object' ? val : { ok: false, raceId, backups: [], tried: 0, elapsedMs: Date.now() - t0 }) as Record<string, unknown>);
        }
      });
      nat.raceSites!(raceId, JSON.stringify({ ...payload, sites: ordered }));
    });
    currentProgress = { active: false };
    const w = result.winner as { host?: string; qualityHeight?: number; qualityLabel?: string; siteUrl?: string; pageUrl?: string; ttfbMs?: number } | undefined;
    if (result.ok && w?.host) {
      recordRaceStat(w.host, true, w.ttfbMs ?? 0, w.qualityHeight ?? 0);
      if (!enumerate) {
        const tKey = String(payload.titleKey ?? payload.imdb ?? payload.tmdb ?? '');
        if (tKey) {
          const map = readJson<Record<string, TitleSourcePref>>(K.titleSources, {});
          map[tKey] = { host: w.host, siteUrl: w.siteUrl, pageUrl: w.pageUrl, qualityHeight: w.qualityHeight, qualityLabel: w.qualityLabel, updatedAt: new Date().toISOString() };
          writeJson(K.titleSources, map);
        }
        if (cacheKey) raceCache.set(cacheKey, { at: Date.now(), result });
      }
    }
    return mergeWithAddons(result);
  }

  const direct = ordered.filter((s) => !s.search).slice(0, enumerate ? 10 : 6);
  currentProgress = { active: true, raceId, cacheKey, tried: direct.length, total: ordered.length, elapsedMs: 0, ...(addonCands.length ? { streams: addonCands } : {}) };
  if (direct.length) {
    type HttpCand = { url: string; type: ReturnType<typeof detectStreamType>; headers: Record<string, string>; host: string; siteUrl: string; pageUrl: string; qualityHeight: number; qualityLabel: string; ttfbMs: number; via: 'http' };
    const foundList: HttpCand[] = [];
    let resolvedEarly = false;
    await new Promise<void>((resolve) => {
      let pending = direct.length, graceTimer: number | undefined;
      const done = (): void => {
        if (!resolvedEarly) {
          resolvedEarly = true;
          pendingStandaloneCancels.delete(raceId);
          window.clearTimeout(graceTimer);
          resolve();
        }
      };
      pendingStandaloneCancels.set(raceId, done);
      if (enumerate) {
        const enumCap = Math.max(4000, Math.min(20_000, Number(payload.enumerateBudgetMs ?? 10_000) || 10_000));
        graceTimer = window.setTimeout(done, Math.min(enumCap, 10_000));
      }
      for (const s of direct) {
        void (async () => {
          const { streams, referer } = await tier1HttpExtract(s.url);
          if (!streams.length || resolvedEarly) return;
          // Prefer highest inferred quality & HLS/DASH first instead of blindly taking streams[0]
          const rankUrl = (u: string, tp: string): number => {
            const lu = u.toLowerCase();
            const q = /(?:2160|4k|uhd)/.test(lu) ? 40 : /1440/.test(lu) ? 30 : /(?:1080|fhd)/.test(lu) ? 20 : /720/.test(lu) ? 10 : 0;
            return q + (tp === 'hls' ? 3 : tp === 'dash' ? 2 : 0);
          };
          const sortedStreams = [...streams].sort((a, b) => rankUrl(b.url, b.type) - rankUrl(a.url, a.type));
          let qualityHeight = 0, qualityLabel = 'Auto';
          const first = sortedStreams[0];
          if (first.type === 'hls') {
            const mText = await fetchExternalText(first.url, { timeoutMs: 2500, ref: referer });
            if (mText) {
              for (const v of parseHlsMaster(mText, first.url)) {
                const mh = /(\d+)x(\d+)/.exec(v.resolution ?? '');
                const vh = mh ? Number(mh[2]) : v.bandwidth >= 3_500_000 ? 1080 : v.bandwidth >= 1_500_000 ? 720 : 0;
                if (vh > qualityHeight) { qualityHeight = vh; qualityLabel = vh >= 2100 ? '4K' : `${vh}p`; }
              }
            }
          }
          if (resolvedEarly) return;
          const cand: HttpCand = { url: first.url, type: first.type, headers: { referer }, host: s.host, siteUrl: s.url, pageUrl: s.url, qualityHeight, qualityLabel, ttfbMs: Math.max(1, Date.now() - t0), via: 'http' };
          foundList.push(cand);
          recordRaceStat(s.host, true, cand.ttfbMs, cand.qualityHeight);
          if (enumerate) {
            const liveSorted = [...addonCands, ...foundList].sort((a, b) => (b.qualityHeight ?? 0) - (a.qualityHeight ?? 0));
            currentProgress = { active: true, raceId, cacheKey, tried: direct.length, total: ordered.length, elapsedMs: Date.now() - t0, streams: liveSorted.slice(0, maxResults) };
          }
          if (!enumerate) {
            const has4kSite = direct.some((d) => Boolean(d.has4k));
            if (cand.qualityHeight >= 2100 || (cand.qualityHeight >= 1080 && !has4kSite)) done();
            else if (graceTimer === undefined) graceTimer = window.setTimeout(done, cand.qualityHeight >= 1080 ? 350 : 450);
          } else if (foundList.length >= Math.min(maxResults, 8)) {
            done();
          }
        })().catch(() => undefined).finally(() => { if (--pending <= 0) done(); });
      }
    });
    if (foundList.length) {
      foundList.sort((a, b) => b.qualityHeight - a.qualityHeight || a.ttfbMs - b.ttfbMs);
      const [winner, ...rest] = foundList;
      const out = { ok: true, raceId, winner, backups: rest.slice(0, enumerate ? maxResults : 4), tried: direct.length, elapsedMs: Date.now() - t0 };
      if (!enumerate && cacheKey) raceCache.set(cacheKey, { at: Date.now(), result: out });
      currentProgress = { active: false };
      return mergeWithAddons(out);
    }
  }
  currentProgress = { active: false };
  if (addonCands.length) return mergeWithAddons({ ok: false, raceId, backups: [], tried: direct.length, elapsedMs: Date.now() - t0 });
  return { ok: false, raceId, backups: [], tried: direct.length, elapsedMs: Date.now() - t0, error: 'Site stream extraction on this device requires an easyPLAY host PC in Settings → Connection' };
}

async function refreshPlaylistById(pl: IptvPlaylist): Promise<IptvChannel[]> {
  if (pl.kind === 'stream' && pl.url) {
    const ch: IptvChannel = { id: `ch-${pl.id}-0`, playlistId: pl.id, name: pl.name, url: pl.url, group: 'General' };
    await loadChannelStore();
    setChannels([...getChannels().filter((c) => c.playlistId !== pl.id), ch]);
    return [ch];
  }
  if (!pl.url) return [];
  const text = await fetchExternalText(pl.url, { timeoutMs: 25_000, force: true });
  if (!text) throw new Error('Could not download M3U playlist');
  const parsed: IptvChannel[] = parseM3U(text).map((e, i) => ({
    id: `ch-${pl.id}-${i}`, playlistId: pl.id, name: e.name, url: e.url, logo: e.logo,
    group: mergeIptvCategories(e.group), language: e.language, country: e.country,
    epgId: e.epgId, epgName: e.epgName, userAgent: e.userAgent, referrer: e.referrer
  }));
  await loadChannelStore();
  setChannels([...getChannels().filter((c) => c.playlistId !== pl.id), ...parsed]);
  writeJson(K.playlists, readJson<IptvPlaylist[]>(K.playlists, []).map((p) => (p.id === pl.id ? { ...p, channelCount: parsed.length, updatedAt: new Date().toISOString() } : p)));
  return parsed;
}

const healthPayload = (nat: ReturnType<typeof nativeAndroidBridge>) => ({
  ok: true, app: APP_NAME, version: APP_VERSION,
  platform: nat || (typeof navigator !== 'undefined' && /Android/i.test(navigator.userAgent)) ? 'android-standalone' : 'standalone',
  standalone: true, siteEngine: Boolean(nat?.hasSiteEngine?.() ?? nat?.raceSites),
  ips: [], port: 0, adblock: Boolean(nat), ffmpeg: false, pinRequired: false, authenticated: true
});

function mergeTimestampedList<T extends { key: string; addedAt?: string }>(key: string, incoming: unknown): { next: T[]; merged: number } {
  const map = new Map<string, T>(readJson<T[]>(key, []).map((x) => [x.key, x]));
  let merged = 0;
  for (const item of Array.isArray(incoming) ? (incoming as T[]) : []) {
    if (!item || !isSafeKey(item.key)) continue;
    const ex = map.get(item.key);
    if (!ex || (Date.parse(item.addedAt || '') || 0) > (Date.parse(ex.addedAt || '') || 0)) { map.set(item.key, item); merged += 1; }
  }
  const next = [...map.values()];
  writeJson(key, next);
  return { next, merged };
}

export async function handleStandaloneRequest<T>(method: string, rawPath: string, body?: unknown): Promise<T> {
  const qIdx = rawPath.indexOf('?');
  const pathname = qIdx >= 0 ? rawPath.slice(0, qIdx) : rawPath;
  const query = new URLSearchParams(qIdx >= 0 ? rawPath.slice(qIdx + 1) : '');
  const m = method.toUpperCase();
  const b = (body ?? {}) as Record<string, unknown>;
  const nat = IS_TV_CLASSIC ? null : nativeAndroidBridge();
  const asT = <V>(v: V): T => v as unknown as T;

  if (pathname === '/api/discover') {
    const h = healthPayload(nat);
    return asT({
      app: h.app, version: h.version, platform: h.platform, hostname: 'standalone', port: 0, urls: [],
      stremioUrl: nat?.getStremioAddonUrl?.() ?? null, pinRequired: false,
      capabilities: {
        siteEngine: h.siteEngine,
        stremio: Boolean(nat?.getStremioAddonUrl?.()),
        sync: true,
        cast: false,
        downloads: Boolean(nat?.hasNativeDownloader?.())
      }
    });
  }
  if (pathname === '/api/sync/snapshot') {
    return asT({
      exportedAt: Date.now(), version: 1,
      resume: readJson<Record<string, ResumeEntry>>(K.resume, {}),
      favorites: readJson<FavoriteEntry[]>(K.favorites, []),
      myList: readJson<MyListItem[]>(K.mylist, []),
      playlists: readJson<IptvPlaylist[]>(K.playlists, []),
      sites: readJson<SiteSource[]>(K.sources, []),
      watched: saListWatched()
    });
  }
  if (pathname === '/api/sync/merge' && m === 'POST') {
    const curResume = readJson<Record<string, ResumeEntry>>(K.resume, {});
    const inc = b.resume;
    const resumeEntries: ResumeEntry[] = Array.isArray(inc)
      ? (inc as ResumeEntry[])
      : inc && typeof inc === 'object'
        ? Object.entries(inc as Record<string, ResumeEntry>).filter(([k]) => isSafeKey(k)).map(([, v]) => v)
        : [];
    let mergedResume = 0;
    for (const item of resumeEntries) {
      if (!item || !isSafeKey(item.key)) continue;
      const existing = Object.prototype.hasOwnProperty.call(curResume, item.key) ? curResume[item.key] : undefined;
      const inTs = Date.parse(item.updatedAt || '') || 0;
      const exTs = existing ? (Date.parse(existing.updatedAt || '') || 0) : -1;
      if (!existing || inTs > exTs || (inTs === exTs && (item.position || 0) > (existing.position || 0))) {
        curResume[item.key] = item;
        mergedResume += 1;
      }
    }
    writeJson(K.resume, curResume);
    const fav = mergeTimestampedList<FavoriteEntry>(K.favorites, b.favorites);
    const ml = mergeTimestampedList<MyListItem>(K.mylist, b.myList);
    const normUrl = (u?: string): string => String(u ?? '').trim().replace(/\/+$/, '').toLowerCase();
    const curPlaylists = readJson<IptvPlaylist[]>(K.playlists, []);
    let mergedPlaylists = 0;
    for (const item of Array.isArray(b.playlists) ? (b.playlists as IptvPlaylist[]) : []) {
      if (!item || (!item.url && !item.id)) continue;
      const nu = normUrl(item.url);
      if (!curPlaylists.some((p) => (nu && normUrl(p.url) === nu) || p.id === item.id)) { curPlaylists.push(item); mergedPlaylists += 1; }
    }
    writeJson(K.playlists, curPlaylists);
    const curSites = readJson<SiteSource[]>(K.sources, []);
    let mergedSites = 0;
    for (const item of Array.isArray(b.sites) ? (b.sites as SiteSource[]) : []) {
      if (!item || !item.url) continue;
      const nu = normUrl(item.url);
      if (!curSites.some((s) => normUrl(s.url) === nu)) { curSites.push(item); mergedSites += 1; }
    }
    writeJson(K.sources, curSites);
    const curWatched = saReadWatched();
    let mergedWatched = 0;
    for (const raw of Array.isArray(b.watched) ? (b.watched as WatchedEntry[]) : []) {
      if (!raw?.imdb || !raw.key || !isSafeKey(raw.key)) continue;
      const ex = Object.prototype.hasOwnProperty.call(curWatched, raw.key) ? curWatched[raw.key] : undefined;
      if (!ex || String(raw.watchedAt || '') > String(ex.watchedAt || '')) {
        curWatched[raw.key] = raw;
        if (!ex) mergedWatched += 1;
      }
    }
    if (mergedWatched > 0) writeJson(K.watched, curWatched);
    return asT({
      ok: true,
      merged: { resume: mergedResume, favorites: fav.merged, myList: ml.merged, playlists: mergedPlaylists, sites: mergedSites, ...(mergedWatched > 0 ? { watched: mergedWatched } : {}) },
      snapshot: { exportedAt: Date.now(), version: 1, resume: curResume, favorites: fav.next, myList: ml.next, playlists: curPlaylists, sites: curSites, watched: saListWatched() }
    });
  }
  if (pathname === '/api/health') return asT(healthPayload(nat));
  if (pathname === '/api/home') {
    await ensureBootstrapped();
    const cc = query.get('country') ?? '';
    const soft = <V,>(p: Promise<V>, ms: number, fb: V): Promise<V> =>
      new Promise<V>((resolve) => {
        let settled = false;
        const finish = (v: V): void => { if (!settled) { settled = true; window.clearTimeout(tmr); resolve(v); } };
        const tmr = window.setTimeout(() => finish(fb), ms);
        p.then(finish).catch(() => finish(fb));
      });
    const [movieNew, moviePopular, seriesNew, studiosBrands, kidsBrands, sitesData, sportEvRes, aioRows, sportChRes] = await Promise.all([
      soft(catalogList('movie', 'new', cc), 1800, [] as CatalogTitle[]),
      soft(catalogList('movie', '', cc), 1800, [] as CatalogTitle[]),
      soft(catalogList('series', 'new', cc), 1800, [] as CatalogTitle[]),
      soft(handleStandaloneRequest<Brand[]>('GET', '/api/catalog/brands/studios'), 1200, [] as Brand[]),
      soft(handleStandaloneRequest<Brand[]>('GET', '/api/catalog/brands/kids'), 1200, [] as Brand[]),
      soft(handleStandaloneRequest<{ rows: Record<string, unknown[]>; languages?: Record<string, unknown[]> }>('GET', '/api/sources/sites'), 1200, { rows: {}, languages: {} }),
      soft(handleStandaloneRequest<{ events: SportEvent[] }>('GET', `/api/sports/events?country=${encodeURIComponent(cc)}`), 1200, { events: [] as SportEvent[] }),
      soft(handleStandaloneRequest<Array<{ type: string; id: string; name: string; extra: string }>>('GET', '/api/catalog/aio/rows'), 1200, [] as Array<{ type: string; id: string; name: string; extra: string }>),
      soft(handleStandaloneRequest<{ channels: IptvChannel[] }>('GET', '/api/sports/channels'), 1200, { channels: [] as IptvChannel[] })
    ]);
    const history = Object.values(readJson<Record<string, ResumeEntry>>(K.resume, {})).sort((a, b2) => (b2.updatedAt || '').localeCompare(a.updatedAt || '')).slice(0, 100);
    const saSettings = getSettings();
    const streamAddonCount = Array.isArray(saSettings.streamAddons) ? (saSettings.streamAddons as string[]).length : 0;
    const playlistCount = readJson<IptvPlaylist[]>(K.playlists, []).length;
    const profilesState = saProfilesState();
    return asT({
      health: healthPayload(nat), sourceCount: readJson<SiteSource[]>(K.sources, []).length + streamAddonCount + playlistCount, history,
      favorites: readJson<FavoriteEntry[]>(K.favorites, []), continueList: readJson<ContinueEntry[]>(K.continueList, []),
      myList: readJson<MyListItem[]>(K.mylist, []), watched: saListWatched(), profile: profilesState.active,
      profilesState,
      debridStatus: sanitizeDebridSettings(saSettings.debrid),
      homeRows: normalizeHomeRows(saSettings.homeRows),
      autoPlayProfile: saSettings.autoPlayProfile ?? defaultAutoPlayProfile(),
      platforms: platformsForCountry(cc),
      hero: movieNew.filter((t) => t.background).slice(0, 6),
      catalogs: { movieNew: movieNew.slice(0, 24), moviePopular: moviePopular.slice(0, 24), seriesNew: seriesNew.slice(0, 24) },
      aioRows,
      sportEvents: sportEvRes.events ?? [], sportChannels: sportChRes.channels ?? [],
      studioBrands: studiosBrands.slice(0, 12).map((br) => ({ id: br.id, name: br.name, color: br.color })),
      kidsBrands: kidsBrands.slice(0, 12).map((br) => ({ id: br.id, name: br.name, color: br.color })), sites: sitesData
    });
  }
  if (pathname === '/api/update') {
    // Android/iOS shells own the real updater; ask them instead of pretending to be current.
    const nativeCheck = nat && typeof (nat as { checkForUpdate?: () => string }).checkForUpdate === 'function'
      ? (nat as { checkForUpdate: () => string }).checkForUpdate()
      : '';
    if (nativeCheck) {
      try {
        const st = JSON.parse(nativeCheck) as { current?: string; latest?: string; available?: boolean; error?: string; releaseUrl?: string };
        return asT({
          current: st.current || APP_VERSION,
          latest: st.latest || undefined,
          available: Boolean(st.available),
          url: st.releaseUrl,
          error: st.error || undefined,
          checkedAt: new Date().toISOString()
        });
      } catch { /* malformed bridge payload: fall through */ }
    }
    return asT({ current: APP_VERSION, available: false });
  }
  if (pathname === '/api/adblock/status') {
    const domains = nat?.getAdblockDomains ? nat.getAdblockDomains() : (nat ? 80 : 0);
    return asT({ domains });
  }
  if (pathname === '/api/adblock/refresh' && m === 'POST') {
    nat?.refreshAdblock?.();
    const domains = nat?.getAdblockDomains ? nat.getAdblockDomains() : (nat ? 80 : 0);
    return asT({ ok: true, domains });
  }
  if (pathname === '/api/settings') return asT(m === 'POST' ? { ...setSettings(b as Partial<AppSettings>), restartRequired: false } : getSettings());
  if (pathname.startsWith('/api/data/') && m === 'DELETE') {
    const what = pathname.slice('/api/data/'.length);
    const cleared: string[] = [];
    const targets: Array<[string, string]> = [
      ['favorites', K.favorites], ['history', K.resume], ['continue', K.continueList],
      ['mylist', K.mylist], ['iptv-history', K.iptvHistory], ['intros', K.intros], ['watched', K.watched]
    ];
    for (const [name, key] of targets) if (what === 'all' || what === name) { lsDel(key); cleared.push(name); }
    if (what === 'all' || what === 'web') cleared.push('web');
    return asT({ cleared });
  }
  if (pathname === '/api/clients') return asT([]);
  if (pathname === '/api/cast/devices') {
    if (IS_TV_CLASSIC) return asT([] as SaCastDevice[]);
    const list = await nativeCastDevices();
    return asT(list.sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'chromecast' ? -1 : 1)));
  }
  if (pathname === '/api/cast' && m === 'POST') {
    if (IS_TV_CLASSIC) return asT({ ok: false, error: 'Casting is not available on this TV build' });
    const dev = (b.device && typeof b.device === 'object' ? b.device : null) as SaCastDevice | null;
    const url = String(b.url ?? '');
    if (!dev || !url) return asT({ ok: false, error: 'device and url required' });
    const kind: 'chromecast' | 'dlna' = dev.kind === 'chromecast' ? 'chromecast' : 'dlna';
    return asT(await nativeCastPlay({ ...dev, kind }, url, String(b.title ?? 'easyPLAY'), String(b.type ?? 'unknown')));
  }
  if (pathname === '/api/downloads') {
    if (nat?.hasNativeDownloader?.()) {
      if (m === 'GET') {
        try { return asT(JSON.parse(nat.downloadList?.() || '[]')); } catch { return asT([]); }
      }
      if (m === 'POST') {
        const s = getSettings();
        const payload = { ...b, connections: Number(b.connections ?? s.downloadConnections ?? 4) || 4 };
        const raw = nat.downloadAdd?.(JSON.stringify(payload)) || '{}';
        const parsed = (() => { try { return JSON.parse(raw) as Record<string, unknown>; } catch { return { error: 'Download failed' }; } })();
        if (parsed.error) throw new Error(String(parsed.error));
        return asT(parsed);
      }
    }
    if (m === 'POST') throw new Error('Offline downloads require easyPLAY on Android, Desktop, or a paired server.');
    return asT([]);
  }
  if (pathname.startsWith('/api/downloads/') && nat?.hasNativeDownloader?.()) {
    const tail = pathname.slice('/api/downloads/'.length);
    const parts = tail.split('/');
    const dlId = decodeURIComponent(parts[0] ?? '');
    const action = parts[1] ?? '';
    if (m === 'POST' && action === 'pause') { nat.downloadPause?.(dlId); return asT({ ok: true }); }
    if (m === 'POST' && action === 'resume') { nat.downloadResume?.(dlId); return asT({ ok: true }); }
    if (m === 'DELETE' && !action) { nat.downloadRemove?.(dlId, query.get('file') === 'keep'); return asT({ ok: true }); }
  }
  if (pathname === '/api/catalog/aio/rows') {
    const base = getAioBase();
    if (!base) return asT([]);
    const manifest = await fetchAioManifest(base);
    return asT(manifest ? aioHomeCatalogs(manifest) : []);
  }
  if (pathname === '/api/catalog/aio/validate' && m === 'POST') {
    const cleanUrl = cleanAioUrl(String(b.url ?? ''));
    if (!cleanUrl) return asT({ ok: false, cleanUrl: '', host: '', homeCount: 0, error: 'Enter a valid http(s):// or stremio:// AIOMetadata link' });
    const host = hostOf(cleanUrl, cleanUrl);
    const manifest = await fetchAioManifest(cleanUrl, true);
    if (!manifest) return asT({ ok: false, cleanUrl, host, homeCount: 0, error: 'Could not reach manifest.json at that URL' });
    if (!hasManifestResource(manifest.resources, 'meta') && !hasManifestResource(manifest.resources, 'catalog')) {
      return asT({ ok: false, cleanUrl, host, homeCount: 0, error: 'Manifest does not advertise meta or catalog resources' });
    }
    return asT({ ok: true, cleanUrl, host, homeCount: aioHomeCatalogs(manifest).length });
  }
  if (pathname === '/api/tracking/status') return asT({ trakt: false, anilist: false, mal: false, punchplay: false, simkl: { connected: false, hasKey: false } });
  if (pathname === '/api/tracking/mark' && m === 'POST') {
    const imdb = String(b.imdb ?? '').trim();
    const progress = Number(b.progress ?? 100);
    if (progress >= 80 && imdb.startsWith('tt')) {
      const season = typeof b.season === 'number' && b.season >= 0 ? b.season : undefined;
      const episode = typeof b.episode === 'number' && b.episode > 0 ? b.episode : undefined;
      const key = saWatchedKey(imdb, season, episode);
      if (isSafeKey(key)) {
        const map = saReadWatched();
        map[key] = { key, imdb, type: b.type === 'series' ? 'series' : 'movie', season, episode, title: b.title ? String(b.title) : undefined, watchedAt: new Date().toISOString(), source: 'local' };
        writeJson(K.watched, map);
        dispatchSaEvent('easyplay:watched', saListWatched());
      }
    }
    return asT(undefined);
  }
  if (pathname === '/api/tracking/sync' && m === 'POST') {
    return asT({ ok: false, providers: [], importedWatched: 0, importedWatchlist: 0, errors: ['Connect a PC/Desktop server to run Trakt & Simkl OAuth sync'] });
  }
  if (pathname.startsWith('/api/tracking/')) {
    if (pathname.endsWith('/disconnect') || m === 'DELETE') {
      return asT({ ok: true, connected: false, hasKey: false });
    }
    throw new Error('Account tracking OAuth requires a connected easyPLAY host server (Settings → Connection).');
  }
  if (pathname === '/api/watched') return asT(saListWatched());
  if (pathname === '/api/watched/batch' && m === 'POST') {
    const imdb = String(b.imdb ?? '').trim();
    const eps = Array.isArray(b.episodes) ? (b.episodes as Array<number | { season?: number; episode?: number; title?: string }>) : [];
    const defSeason = typeof b.season === 'number' && Number.isFinite(b.season) ? b.season : NaN;
    const defTitle = b.title ? String(b.title) : undefined;
    const watched = b.watched !== false;
    const map = saReadWatched();
    const now = new Date().toISOString();
    let changed = 0;
    let count = 0;
    for (const ep of eps) {
      const s = typeof ep === 'number' ? defSeason : Number(ep?.season ?? defSeason);
      const e = typeof ep === 'number' ? ep : Number(ep?.episode);
      const title = typeof ep === 'number' ? defTitle : (ep?.title ? String(ep.title) : defTitle);
      if (!Number.isFinite(s) || s < 0 || !Number.isFinite(e) || e < 1) continue;
      count += 1;
      const key = saWatchedKey(imdb, s, e);
      if (!isSafeKey(key)) continue;
      if (watched) {
        if (!Object.prototype.hasOwnProperty.call(map, key)) changed += 1;
        map[key] = { key, imdb, type: 'series', season: s, episode: e, title, watchedAt: now, source: 'local' };
      } else if (Object.prototype.hasOwnProperty.call(map, key)) {
        delete map[key];
        changed += 1;
      }
    }
    writeJson(K.watched, map);
    const list = saListWatched();
    dispatchSaEvent('easyplay:watched', list);
    return asT({ ok: true, count, changed, watched, list });
  }
  if (pathname === '/api/watched/toggle' && m === 'POST') {
    const imdb = String(b.imdb ?? '').trim();
    if (!imdb) throw new Error('imdb required');
    const season = typeof b.season === 'number' && b.season >= 0 ? b.season : undefined;
    const episode = typeof b.episode === 'number' && b.episode > 0 ? b.episode : undefined;
    const key = saWatchedKey(imdb, season, episode);
    if (!isSafeKey(key)) throw new Error('invalid key');
    const map = saReadWatched();
    const exists = Object.prototype.hasOwnProperty.call(map, key);
    const target = b.watched !== undefined ? Boolean(b.watched) : !exists;
    let entry: WatchedEntry | undefined;
    if (target) {
      entry = { key, imdb, type: b.type === 'series' ? 'series' : 'movie', season, episode, title: b.title ? String(b.title) : undefined, watchedAt: new Date().toISOString(), source: 'local' };
      map[key] = entry;
    } else {
      delete map[key];
    }
    writeJson(K.watched, map);
    const list = saListWatched();
    dispatchSaEvent('easyplay:watched', list);
    return asT({ watched: target, entry, list });
  }
  if (pathname === '/api/profiles') {
    const state = saProfilesState();
    if (m === 'GET') return asT(state);
    if (m === 'POST') {
      if (state.profiles.length >= 8) throw new Error('Maximum 8 profiles supported');
      const name = String(b.name ?? '').trim().slice(0, 28);
      if (!name) throw new Error('Profile name is required');
      const kids = Boolean(b.kids);
      const prof: UserProfile = {
        id: uid('prof'), name,
        avatar: String(b.avatar || (kids ? '🧸' : '🍿')).slice(0, 4),
        color: /^#[0-9a-fA-F]{6}$/.test(String(b.color ?? '')) ? String(b.color) : (kids ? '#38BDF8' : '#8B5CF6'),
        kids, createdAt: new Date().toISOString()
      };
      setSettings({ profiles: [...state.profiles, prof] });
      const vault = readJson<Record<string, unknown>>(K.profileVault, {});
      vault[prof.id] = { myList: [], continueList: [], favorites: [], resume: {}, watched: {} };
      writeJson(K.profileVault, vault);
      return asT({ created: prof, ...saProfilesState() });
    }
  }
  if (pathname === '/api/profiles/activate' && m === 'POST') {
    const state = saProfilesState();
    const targetId = String(b.id ?? 'default');
    const target = state.profiles.find((p) => p.id === targetId);
    if (!target) throw new Error('Profile not found');
    if (state.activeId !== target.id) {
      const vault = readJson<Record<string, { myList?: MyListItem[]; continueList?: ContinueEntry[]; favorites?: FavoriteEntry[]; resume?: Record<string, ResumeEntry>; watched?: Record<string, WatchedEntry> }>>(K.profileVault, {});
      vault[state.activeId] = {
        myList: readJson<MyListItem[]>(K.mylist, []),
        continueList: readJson<ContinueEntry[]>(K.continueList, []),
        favorites: readJson<FavoriteEntry[]>(K.favorites, []),
        resume: readJson<Record<string, ResumeEntry>>(K.resume, {}),
        watched: saReadWatched()
      };
      const snap = vault[target.id] ?? {};
      writeJson(K.profileVault, vault);
      writeJson(K.mylist, snap.myList ?? []);
      writeJson(K.continueList, snap.continueList ?? []);
      writeJson(K.favorites, snap.favorites ?? []);
      writeJson(K.resume, snap.resume ?? {});
      writeJson(K.watched, snap.watched ?? {});
      setSettings({ activeProfileId: target.id, ...(target.kids ? { showAdult: false } : {}) });
    }
    return asT(saProfilesState());
  }
  if (pathname.startsWith('/api/profiles/')) {
    const id = decodeURIComponent(pathname.slice('/api/profiles/'.length));
    const state = saProfilesState();
    if (m === 'PUT') {
      const cur = state.profiles.find((p) => p.id === id);
      if (!cur) throw new Error('Profile not found');
      const updated: UserProfile = {
        ...cur,
        ...(b.name && String(b.name).trim() ? { name: String(b.name).trim().slice(0, 28) } : {}),
        ...(b.avatar && String(b.avatar).trim() ? { avatar: String(b.avatar).trim().slice(0, 4) } : {}),
        ...(b.color && /^#[0-9a-fA-F]{6}$/.test(String(b.color)) ? { color: String(b.color) } : {}),
        ...(b.kids !== undefined && id !== 'default' ? { kids: Boolean(b.kids) } : {})
      };
      setSettings({
        profiles: state.profiles.map((p) => (p.id === id ? updated : p)),
        ...(state.activeId === id && updated.kids ? { showAdult: false } : {})
      });
      return asT({ updated, ...saProfilesState() });
    }
    if (m === 'DELETE') {
      if (id === 'default') throw new Error('Main profile cannot be deleted');
      if (state.activeId === id) await handleStandaloneRequest('POST', '/api/profiles/activate', { id: 'default' });
      const latest = saProfilesState();
      setSettings({ profiles: latest.profiles.filter((p) => p.id !== id) });
      const vault = readJson<Record<string, unknown>>(K.profileVault, {});
      delete vault[id];
      writeJson(K.profileVault, vault);
      return asT(saProfilesState());
    }
  }
  if (pathname === '/api/calendar') {
    const showMap = new Map<string, { id: string; name: string; poster?: string; tmdb?: string }>();
    for (const c of readJson<ContinueEntry[]>(K.continueList, [])) {
      if (c.type === 'series' && c.id && !showMap.has(c.id)) showMap.set(c.id, { id: c.id, name: c.name, poster: c.poster, tmdb: c.tmdb });
    }
    for (const ml of readJson<MyListItem[]>(K.mylist, [])) {
      if (ml.type === 'series' && ml.id && !showMap.has(ml.id)) showMap.set(ml.id, { id: ml.id, name: ml.name, poster: ml.poster });
    }
    const shows = [...showMap.values()].slice(0, 16);
    if (!shows.length) return asT([]);
    const wMap = saReadWatched();
    const DAY = 86_400_000;
    const today0 = new Date(); today0.setUTCHours(0, 0, 0, 0);
    const t0 = today0.getTime();
    const metas = await Promise.all(shows.map((s) => catalogMeta('series', s.id).catch(() => null)));
    const eps: CalendarEpisode[] = [];
    for (let i = 0; i < shows.length; i++) {
      const s = shows[i], meta = metas[i];
      if (!meta?.episodes?.length) continue;
      for (const ep of meta.episodes) {
        if (!ep.released) continue;
        const ms = Date.parse(ep.released);
        if (!Number.isFinite(ms) || ms < t0 - 14 * DAY || ms > t0 + 35 * DAY) continue;
        const bucket: CalendarEpisode['bucket'] = ms >= t0 && ms < t0 + DAY ? 'today' : ms >= t0 + DAY && ms < t0 + 7 * DAY ? 'week' : ms >= t0 + 7 * DAY ? 'upcoming' : 'recent';
        eps.push({
          imdb: meta.id || s.id, tmdb: meta.tmdb || s.tmdb, showName: meta.name || s.name, poster: meta.poster || s.poster,
          season: ep.season, episode: ep.number, episodeTitle: ep.title, overview: ep.overview, thumb: ep.thumb, released: ep.released,
          bucket, watched: Boolean(wMap[saWatchedKey(meta.id || s.id, ep.season, ep.number)])
        });
      }
    }
    return asT(eps.sort((a, b2) => Date.parse(a.released) - Date.parse(b2.released)));
  }
  if (pathname === '/api/mdblist/status') return asT({ configured: Boolean((getSettings().mdblistKey ?? '').trim()) });
  if (pathname.startsWith('/api/mdblist/ratings/')) {
    const key = (getSettings().mdblistKey ?? '').trim();
    if (!key) return asT(null);
    const rest = pathname.slice('/api/mdblist/ratings/'.length).split('/');
    const tp = rest[0] === 'series' ? 'show' : 'movie';
    const id = decodeURIComponent(rest[1] ?? '');
    const tmdb = query.get('tmdb') ?? '';
    const url = id.startsWith('tt')
      ? `https://api.mdblist.com/imdb/${encodeURIComponent(id)}?apikey=${encodeURIComponent(key)}`
      : tmdb ? `https://api.mdblist.com/tmdb/${tp}/${encodeURIComponent(tmdb)}?apikey=${encodeURIComponent(key)}` : '';
    if (!url) return asT(null);
    const txt = await fetchExternalText(url, { timeoutMs: 7000, ttlMs: 3600_000 });
    try { return asT(txt ? saParseMdbRatings(JSON.parse(txt)) : null); } catch { return asT(null); }
  }
  if (pathname === '/api/mdblist/lists') {
    const key = (getSettings().mdblistKey ?? '').trim();
    if (!key) return asT([]);
    const txt = await fetchExternalText(`https://api.mdblist.com/lists/user?apikey=${encodeURIComponent(key)}`, { timeoutMs: 8000, ttlMs: 600_000 });
    try {
      const arr = txt ? JSON.parse(txt) : [];
      return asT(Array.isArray(arr) ? arr.slice(0, 30).map((x: Record<string, unknown>) => ({ id: String(x.id ?? ''), name: String(x.name ?? 'List'), items: Number(x.items ?? 0) || undefined, mediatype: x.mediatype ? String(x.mediatype) : undefined })).filter((x) => x.id) : []);
    } catch { return asT([]); }
  }
  if (pathname.startsWith('/api/mdblist/lists/')) {
    const key = (getSettings().mdblistKey ?? '').trim();
    const listId = decodeURIComponent(pathname.slice('/api/mdblist/lists/'.length));
    if (!key || !listId) return asT([]);
    const txt = await fetchExternalText(`https://api.mdblist.com/lists/${encodeURIComponent(listId)}/items?apikey=${encodeURIComponent(key)}`, { timeoutMs: 9000, ttlMs: 900_000 });
    try {
      const parsed = txt ? (JSON.parse(txt) as unknown) : {};
      const out: CatalogTitle[] = [];
      const addList = (arr: Array<Record<string, unknown>> | undefined, fallbackTp: 'movie' | 'series') => {
        if (!Array.isArray(arr)) return;
        for (const it of arr) {
          const imdb = String(it.imdb_id ?? it.imdb ?? '').trim();
          const tmdb = String(it.tmdb_id ?? it.id ?? '').trim();
          const title = String(it.title ?? it.name ?? '').trim();
          if (!title || (!imdb && !tmdb)) continue;
          const mt = String(it.mediatype ?? it.type ?? '').toLowerCase();
          const tp: 'movie' | 'series' = mt === 'show' || mt === 'series' || mt === 'tv' ? 'series' : mt === 'movie' ? 'movie' : fallbackTp;
          out.push({
            id: imdb || `tmdb:${tmdb}`, tmdb, type: tp, name: title, year: it.release_year ? String(it.release_year) : '',
            released: '', rating: '', poster: imdb ? `https://images.metahub.space/poster/medium/${imdb}/img` : '',
            background: '', overview: '', runtime: '', genres: '', trailer: '', anime: false, episodes: []
          });
        }
      };
      if (Array.isArray(parsed)) addList(parsed as Array<Record<string, unknown>>, 'movie');
      else if (parsed && typeof parsed === 'object') {
        const data = parsed as { movies?: Array<Record<string, unknown>>; shows?: Array<Record<string, unknown>> };
        addList(data.movies, 'movie'); addList(data.shows, 'series');
      }
      return asT(out.slice(0, 40));
    } catch { return asT([]); }
  }
  if (pathname === '/api/addons/catalog/probe' && m === 'POST') {
    const root = cleanAddonUrl(String(b.url ?? ''));
    if (!/^https?:\/\//i.test(root)) return asT({ ok: false, error: 'Addon URL must start with http://, https://, stremio://, or nuvio://' });
    const txt = await fetchExternalText(`${root}/manifest.json`, { timeoutMs: 8000, force: true });
    if (!txt) return asT({ ok: false, error: 'Could not reach addon manifest.json' });
    try {
      const manifest = JSON.parse(txt) as { name?: string; catalogs?: Array<{ type?: string; id?: string; name?: string; extra?: Array<{ name?: string; isRequired?: boolean; options?: unknown[] }> }> };
      const addonName = String(manifest.name ?? '').trim() || hostOf(root, 'Addon');
      const catalogs: Array<{ addonUrl: string; addonName: string; type: 'movie' | 'series' | 'anime' | 'tv' | 'channel'; id: string; name: string; defaultExtra?: string }> = [];
      for (const c of Array.isArray(manifest.catalogs) ? manifest.catalogs : []) {
        const rawTp = String(c.type ?? '').toLowerCase();
        const tp = (rawTp === 'movie' || rawTp === 'series' || rawTp === 'anime' || rawTp === 'tv' || rawTp === 'channel') ? rawTp : null;
        if (!tp || !c.id) continue;
        const reqEx = Array.isArray(c.extra) ? c.extra.filter((e) => e?.isRequired) : [];
        if (reqEx.length > 1 || (reqEx.length === 1 && reqEx[0].name === 'search')) continue;
        let defaultExtra: string | undefined;
        if (reqEx.length === 1) {
          const opt = Array.isArray(reqEx[0].options) ? reqEx[0].options.find((o) => typeof o === 'string' && o.trim()) : undefined;
          if (typeof opt !== 'string' || !reqEx[0].name) continue;
          defaultExtra = `${encodeURIComponent(reqEx[0].name)}=${encodeURIComponent(opt.trim())}`;
        }
        catalogs.push({ addonUrl: root, addonName, type: tp, id: String(c.id), name: String(c.name || c.id), ...(defaultExtra ? { defaultExtra } : {}) });
        if (catalogs.length >= 16) break;
      }
      return asT({ ok: true, root, name: addonName, catalogs });
    } catch { return asT({ ok: false, error: 'Invalid addon manifest JSON' }); }
  }
  if (pathname === '/api/addons/catalogs') {
    const list = (getSettings().catalogAddons ?? []).filter((a) => a.enabled && a.url).slice(0, 16);
    if (!list.length) return asT([]);
    const out: Array<{ addonUrl: string; addonName: string; type: 'movie' | 'series' | 'anime' | 'tv' | 'channel'; id: string; name: string; defaultExtra?: string }> = [];
    const results = await Promise.all(
      list.map(async (a) => {
        const root = cleanAddonUrl(a.url);
        const txt = await fetchExternalText(`${root}/manifest.json`, { timeoutMs: 7000, ttlMs: 900_000 });
        if (!txt) return [] as typeof out;
        try {
          const manifest = JSON.parse(txt) as { name?: string; catalogs?: Array<{ type?: string; id?: string; name?: string; extra?: Array<{ name?: string; isRequired?: boolean; options?: unknown[] }> }> };
          const addonName = String(manifest.name ?? '').trim() || a.name || hostOf(root, 'Addon');
          const rows: typeof out = [];
          for (const c of Array.isArray(manifest.catalogs) ? manifest.catalogs : []) {
            const rawTp = String(c.type ?? '').toLowerCase();
            const tp = (rawTp === 'movie' || rawTp === 'series' || rawTp === 'anime' || rawTp === 'tv' || rawTp === 'channel') ? rawTp : null;
            if (!tp || !c.id) continue;
            const reqEx = Array.isArray(c.extra) ? c.extra.filter((e) => e?.isRequired) : [];
            if (reqEx.length > 1 || (reqEx.length === 1 && reqEx[0].name === 'search')) continue;
            let defaultExtra: string | undefined;
            if (reqEx.length === 1) {
              const opt = Array.isArray(reqEx[0].options) ? reqEx[0].options.find((o) => typeof o === 'string' && o.trim()) : undefined;
              if (typeof opt !== 'string' || !reqEx[0].name) continue;
              defaultExtra = `${encodeURIComponent(reqEx[0].name)}=${encodeURIComponent(opt.trim())}`;
            }
            rows.push({ addonUrl: root, addonName, type: tp, id: String(c.id), name: String(c.name || c.id), ...(defaultExtra ? { defaultExtra } : {}) });
            if (rows.length >= 16) break;
          }
          return rows;
        } catch { return [] as typeof out; }
      })
    );
    for (const r of results) for (const c of r) out.push(c);
    return asT(out.slice(0, 48));
  }
  if (pathname === '/api/addons/catalog/items') {
    const addon = cleanAddonUrl(query.get('addon') ?? '');
    const rawTp = (query.get('type') ?? 'movie').toLowerCase();
    const tp = (rawTp === 'series' || rawTp === 'anime' || rawTp === 'tv' || rawTp === 'channel') ? rawTp : 'movie';
    const catId = query.get('id') ?? '';
    const extra = (query.get('extra') ?? '').trim();
    if (!/^https?:\/\//i.test(addon) || !catId) return asT([]);
    const u = extra && /^[a-z0-9_.-]+=[^/?#\r\n]{1,200}$/i.test(extra)
      ? `${addon}/catalog/${tp}/${encodeURIComponent(catId)}/${extra}.json`
      : `${addon}/catalog/${tp}/${encodeURIComponent(catId)}.json`;
    const txt = await fetchExternalText(u, { timeoutMs: 8000, ttlMs: 300_000 });
    const mapped = txt ? parseCinemetaList(txt, tp === 'movie' ? 'movie' : 'series').slice(0, 40) : [];
    return asT(tp === 'anime' ? mapped.map((x) => ({ ...x, anime: true })) : mapped);
  }

  // ---- Sources & Indexes ----
  if (pathname === '/api/sources') {
    if (m === 'GET') { await ensureBootstrapped(); return asT(readJson<SiteSource[]>(K.sources, [])); }
    if (m === 'POST') {
      const list = readJson<SiteSource[]>(K.sources, []);
      const s: SiteSource = {
        id: uid('src'), name: String(b.name ?? hostOf(String(b.url ?? ''), String(b.url ?? ''))),
        url: String(b.url ?? ''), category: String(b.category ?? 'other'),
        language: b.language ? String(b.language) : undefined, search: b.search ? String(b.search) : undefined,
        type: b.type ? String(b.type) : undefined, enabled: b.enabled !== false, addedAt: new Date().toISOString()
      };
      list.push(s); writeJson(K.sources, list); syncPlaylistSource(s, 'add');
      return asT(s);
    }
  }
  if (pathname.startsWith('/api/sources/') && m === 'DELETE') {
    const id = decodeURIComponent(pathname.slice('/api/sources/'.length));
    const list = readJson<SiteSource[]>(K.sources, []);
    const target = list.find((s) => s.id === id);
    writeJson(K.sources, list.filter((s) => s.id !== id));
    if (target) syncPlaylistSource(target, 'remove');
    return asT(undefined);
  }
  if (pathname === '/api/sources/import' && m === 'POST') {
    const url = String(b.url ?? '').trim();
    if (!url) return asT({ imported: 0 });
    const text = await fetchExternalText(url, { timeoutMs: 20_000, force: true });
    if (!text) throw new Error('Could not fetch sources list');
    const list = readJson<SiteSource[]>(K.sources, []);
    let imported = 0;
    for (const s of normalizeCatalog(JSON.parse(text))) {
      if (!list.some((x) => x.url === s.url)) { list.push(s); imported += 1; }
    }
    writeJson(K.sources, list);
    return asT({ imported });
  }
  if (pathname === '/api/sources/sites') {
    await ensureBootstrapped();
    const sitesSource = readJson<SiteSource[]>(K.sources, []).find((s) => s.type === 'sites' && s.enabled !== false);
    if (!sitesSource) return asT({ rows: {}, languages: {} });
    const rawText = await fetchExternalText(sitesSource.url, { ttlMs: 600_000, force: query.get('refresh') === '1' || query.get('refresh') === 'true' });
    if (!rawText) return asT({ rows: {}, languages: {} });
    try { return JSON.parse(rawText) as T; } catch { return asT({ rows: {}, languages: {} }); }
  }
  if (pathname === '/api/sources/import-index' && m === 'POST') {
    const res = await addIndexInternal(b.url ? String(b.url) : (IS_BYO_SOURCES ? '' : EASYPLAY_INDEX_URL), true);
    return asT({ imported: res.enabledCount ?? 0, sources: readJson<SiteSource[]>(K.sources, []) });
  }
  if (pathname === '/api/sources/import-bundle' && m === 'POST') {
    const target = String(b.url ?? '').trim().replace(/^(?:stremio|nuvio):\/\//i, 'https://');
    if (!/^https?:\/\//i.test(target)) throw new Error('Enter a valid http(s)://, stremio://, or nuvio:// URL');
    const text = (await fetchExternalText(target, { timeoutMs: 20_000, force: true }))?.trim() ?? '';
    if (!text) throw new Error('Could not reach that URL (check the link or CORS)');
    const added = { streamAddons: 0, catalogAddons: 0, subtitleAddons: 0, nuvioPlugins: 0, aio: false, subtitleAddon: false, playlists: 0, indexes: 0 };
    const notes: string[] = [];

    const addStreamAddon = (u: string): void => {
      const root = cleanAddonUrl(u);
      if (!/^https?:\/\//i.test(root)) return;
      const cur = Array.isArray(getSettings().streamAddons) ? [...(getSettings().streamAddons as string[])] : [];
      if (!cur.includes(root) && cur.length < 24) { setSettings({ streamAddons: [...cur, root] }); added.streamAddons += 1; }
    };
    const addCatalogAddon = (u: string, name: string): void => {
      const root = cleanAddonUrl(u);
      if (!/^https?:\/\//i.test(root)) return;
      const cur = Array.isArray(getSettings().catalogAddons) ? [...(getSettings().catalogAddons as Array<{ url: string; name: string; enabled: boolean }>)] : [];
      if (!cur.some((a) => cleanAddonUrl(a.url) === root) && cur.length < 16) {
        setSettings({ catalogAddons: [...cur, { url: root, name: name || hostOf(root, 'Catalog Addon'), enabled: true }] });
        added.catalogAddons += 1;
      }
    };
    const addSubtitleAddon = (u: string): void => {
      const root = cleanAddonUrl(u);
      if (!/^https?:\/\//i.test(root)) return;
      const manifestUrl = `${root}/manifest.json`;
      const cur = Array.isArray(getSettings().subtitleAddons) ? [...(getSettings().subtitleAddons as string[])] : [];
      const legacy = typeof getSettings().subtitleAddon === 'string' ? (getSettings().subtitleAddon as string).trim() : '';
      if (legacy && !cur.some((x) => cleanAddonUrl(x) === cleanAddonUrl(legacy))) cur.unshift(legacy);
      if (!cur.some((x) => cleanAddonUrl(x) === root) && cur.length < 8) {
        cur.push(manifestUrl);
        setSettings({ subtitleAddons: cur, ...(!legacy ? { subtitleAddon: manifestUrl } : {}) });
        added.subtitleAddons += 1;
        added.subtitleAddon = true;
      }
    };
    const addM3uPlaylist = async (name: string, plUrl: string, epgUrl?: string): Promise<void> => {
      if (!/^https?:\/\//i.test(plUrl)) return;
      const pls = readJson<IptvPlaylist[]>(K.playlists, []);
      if (pls.some((p) => p.url === plUrl)) return;
      const pl: IptvPlaylist = { id: uid('pl'), name: name || hostOf(plUrl, 'IPTV Playlist'), kind: 'm3u', url: plUrl, epgUrl, enabled: true };
      writeJson(K.playlists, [...pls, pl]);
      added.playlists += 1;
      await refreshPlaylistById(pl).catch(() => undefined);
    };

    if (/^#EXTM3U/i.test(text) || /\.m3u8?(\?|$)/i.test(target)) {
      await addM3uPlaylist(hostOf(target, 'IPTV Playlist'), target);
      return asT({ ok: true, summary: added.playlists ? 'Added IPTV playlist' : 'IPTV playlist already added', added });
    }

    let obj: Record<string, unknown>;
    try {
      const parsed = JSON.parse(text);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('bad');
      obj = parsed as Record<string, unknown>;
    } catch {
      throw new Error('URL did not return valid JSON or an M3U playlist');
    }

    if (Array.isArray(obj.scrapers) || Array.isArray(obj.providers)) {
      throw new Error('Nuvio JS scraper plugins require a paired easyPLAY PC/Docker server (Settings → Connection)');
    }
    if (Array.isArray(obj.resources)) {
      const addonName = typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim() : hostOf(target, 'Addon');
      const root = cleanAddonUrl(target);
      if (hasManifestResource(obj.resources, 'stream')) { addStreamAddon(root); notes.push(`Stream addon: ${addonName}`); }
      if (hasManifestResource(obj.resources, 'meta') && (!getAioBase() || !hasManifestResource(obj.resources, 'stream'))) {
        const cleanAio = cleanAioUrl(target);
        if (cleanAio) { setSettings({ aioUrl: cleanAio }); added.aio = true; notes.push(`AIOMetadata: ${addonName}`); }
      }
      if (hasManifestResource(obj.resources, 'catalog') && (!hasManifestResource(obj.resources, 'meta') || hasManifestResource(obj.resources, 'stream'))) {
        addCatalogAddon(root, addonName);
        notes.push(`Catalog addon: ${addonName}`);
      }
      if (hasManifestResource(obj.resources, 'subtitles')) {
        addSubtitleAddon(root);
        notes.push(`Subtitle addon: ${addonName}`);
      }
      if (!notes.length) throw new Error(`${addonName} does not advertise stream, catalog, meta, or subtitle resources`);
      return asT({ ok: true, summary: notes.join(' · '), added });
    }

    if (['streamAddons', 'aioUrl', 'subtitleAddon', 'subtitleAddons', 'catalogAddons', 'playlists', 'indexes'].some((k) => k in obj)) {
      if (Array.isArray(obj.streamAddons)) for (const u of obj.streamAddons) if (typeof u === 'string') addStreamAddon(u);
      if (typeof obj.aioUrl === 'string' && obj.aioUrl.trim()) {
        const cleanAio = cleanAioUrl(obj.aioUrl);
        if (cleanAio && (await fetchAioManifest(cleanAio, true))) { setSettings({ aioUrl: cleanAio }); added.aio = true; }
      }
      if (typeof obj.subtitleAddon === 'string' && /^(?:https?|stremio|nuvio):\/\//i.test(obj.subtitleAddon.trim())) {
        addSubtitleAddon(obj.subtitleAddon);
      }
      if (Array.isArray(obj.subtitleAddons)) {
        for (const u of obj.subtitleAddons) if (typeof u === 'string') addSubtitleAddon(u);
      }
      if (Array.isArray(obj.catalogAddons)) {
        for (const c of obj.catalogAddons) {
          const u = typeof c === 'string' ? c : (c && typeof c === 'object' ? String((c as { url?: unknown }).url ?? '') : '');
          const n = c && typeof c === 'object' ? String((c as { name?: unknown }).name ?? '') : '';
          if (u) addCatalogAddon(u, n);
        }
      }
      if (Array.isArray(obj.playlists)) {
        for (const p of obj.playlists as Array<Record<string, unknown>>) {
          if (p && typeof p.url === 'string') await addM3uPlaylist(String(p.name ?? ''), p.url, typeof p.epgUrl === 'string' ? p.epgUrl : undefined);
        }
      }
      if (Array.isArray(obj.indexes)) {
        for (const u of obj.indexes) {
          if (typeof u === 'string' && /^https?:\/\//i.test(u.trim())) {
            try { await addIndexInternal(u.trim(), true); added.indexes += 1; } catch { /* skip bad index */ }
          }
        }
      }
      if (added.streamAddons) notes.push(`${added.streamAddons} stream addon${added.streamAddons === 1 ? '' : 's'}`);
      if (added.catalogAddons) notes.push(`${added.catalogAddons} catalog addon${added.catalogAddons === 1 ? '' : 's'}`);
      if (added.aio) notes.push('AIOMetadata');
      if (added.subtitleAddons) notes.push(`${added.subtitleAddons} subtitle addon${added.subtitleAddons === 1 ? '' : 's'}`);
      if (added.playlists) notes.push(`${added.playlists} IPTV playlist${added.playlists === 1 ? '' : 's'}`);
      if (added.indexes) notes.push(`${added.indexes} source index${added.indexes === 1 ? '' : 'es'}`);
      return asT({ ok: true, summary: notes.length ? `Imported ${notes.join(', ')}` : 'Everything in this bundle was already configured', added });
    }

    if (Array.isArray(obj.sources)) {
      const idx = await addIndexInternal(target, true);
      added.indexes = 1;
      return asT({ ok: true, summary: `${idx.name}: ${idx.enabledCount ?? idx.sources.length} sources added`, added });
    }

    throw new Error('Unrecognized JSON format — expected a Stremio manifest, easyPLAY bundle, or source index');
  }
  if (pathname === '/api/indexes') {
    if (m === 'GET') { await ensureBootstrapped(); return asT(readJson<SourceIndex[]>(K.indexes, [])); }
    if (m === 'POST') return asT(await addIndexInternal(b.url ? String(b.url) : undefined, Boolean(b.enableDefaults)));
  }
  if (pathname.startsWith('/api/indexes/')) {
    const rest = pathname.slice('/api/indexes/'.length);
    if (m === 'DELETE') { writeJson(K.indexes, readJson<SourceIndex[]>(K.indexes, []).filter((i) => i.id !== decodeURIComponent(rest))); return asT(undefined); }
    if (rest.endsWith('/refresh') && m === 'POST') {
      const id = decodeURIComponent(rest.slice(0, -'/refresh'.length));
      const indexes = readJson<SourceIndex[]>(K.indexes, []);
      const idx = indexes.find((i) => i.id === id);
      if (!idx) throw new Error('Index not found');
      const text = await fetchExternalText(idx.url, { timeoutMs: 20_000, force: true });
      if (text) {
        const parsed = parseSourceIndex(text);
        if (parsed.validJson && parsed.sources.length) {
          idx.sources = parsed.sources; idx.fetchedAt = new Date().toISOString(); idx.error = undefined;
          if (parsed.name) idx.name = parsed.name;
        }
      }
      idx.lastTriedAt = new Date().toISOString();
      writeJson(K.indexes, indexes);
      return asT(idx);
    }
    if ((rest.endsWith('/add') || rest.endsWith('/remove')) && m === 'POST') {
      const isAdd = rest.endsWith('/add');
      const id = decodeURIComponent(rest.slice(0, -(isAdd ? '/add'.length : '/remove'.length)));
      const entry = readJson<SourceIndex[]>(K.indexes, []).find((i) => i.id === id)?.sources.find((s) => s.id === String(b.sourceId ?? ''));
      if (!entry) return asT(isAdd ? { added: false } : { removed: true });
      const list = readJson<SiteSource[]>(K.sources, []);
      if (isAdd) {
        if (!list.some((s) => s.url === entry.url)) {
          const added: SiteSource = { id: `${id}:${entry.id}`, name: entry.name, url: entry.url, category: entry.type, type: entry.type, adult: entry.adult, enabled: true, addedAt: new Date().toISOString() };
          writeJson(K.sources, [...list, added]);
          syncPlaylistSource(added, 'add');
        }
        return asT({ added: true });
      }
      const target = list.find((s) => s.url === entry.url);
      writeJson(K.sources, list.filter((s) => s.url !== entry.url));
      if (target) syncPlaylistSource(target, 'remove');
      return asT({ removed: true });
    }
  }

  // ---- Catalog ----
  if (pathname === '/api/catalog/platforms') return asT(platformsForCountry(query.get('country') ?? ''));
  if (pathname.startsWith('/api/catalog/brands/')) {
    if (IS_BYO_SOURCES) return asT([]);
    const platform = decodeURIComponent(pathname.slice('/api/catalog/brands/'.length));
    const text = await firstMirrorText(COLLECTION_MIRRORS, { ttlMs: 3600_000 });
    if (!text) return asT([]);
    try {
      const root = JSON.parse(text) as { platforms?: Record<string, { brands?: Array<Record<string, unknown>> }> };
      const out: Brand[] = [];
      for (const o of root.platforms?.[platform === 'jhs' ? 'dnp' : platform]?.brands ?? []) {
        const groups = ((o.groups ?? []) as Array<Record<string, unknown>>).map((g) => ({ id: String(g.id ?? ''), name: String(g.name ?? '') })).filter((g) => g.id && g.name);
        const titles = ((o.titles ?? []) as Array<Record<string, unknown>>).map(parseBrandTitle).filter((t): t is CatalogTitle => t !== null);
        if (o.id && o.name && titles.length) out.push({ id: String(o.id), name: String(o.name), color: String(o.color ?? '#FFFFFF'), groups, titles });
      }
      return asT(out);
    } catch { return asT([]); }
  }
  if (pathname.startsWith('/api/catalog/platform/') && pathname.endsWith('/list')) {
    const pid = pathname.slice('/api/catalog/platform/'.length, -'/list'.length);
    const type = query.get('type') === 'series' ? 'series' : 'movie';
    const skip = Number(query.get('skip') ?? 0) || 0;
    const genre = (query.get('genre') ?? '').trim();
    const aioBase = getAioBase();
    if (aioBase && pid !== 'kids' && pid !== 'studios') {
      const sid = `streaming.${pid === 'jhs' ? 'hst' : pid}`;
      const extraParts = [genre ? `genre=${encodeURIComponent(genre)}` : '', skip > 0 ? `skip=${skip}` : ''].filter(Boolean).join('&');
      const aList = parseAioListText(await fetchExternalText(`${aioBase}/catalog/${type}/${sid}${extraParts ? '/' + extraParts : ''}.json`, { ttlMs: 1800_000 }), type);
      if (aList.length) return asT(aList);
    }
    if (IS_BYO_SOURCES || !PLATFORMS || skip > 0 || pid === 'kids' || pid === 'studios') return asT([]);
    const cfg = btoa(`${pid}::US:0:0:0:`).replace(/=/g, '%3D').replace(/\+/g, '%2B').replace(/\//g, '%2F');
    return asT(parseCinemetaList(await fetchExternalText(`${PLATFORMS}/${cfg}/catalog/${type}/${pid}.json`, { ttlMs: 1800_000 }), type));
  }
  if (pathname === '/api/catalog/search') {
    const q = (query.get('q') ?? '').trim();
    if (!q) return asT([]);
    const enc = encodeURIComponent(q);
    const aioBase = getAioBase();
    const aioManifest = aioBase ? await fetchAioManifest(aioBase) : null;
    const aioSearchUrl = (tp: 'movie' | 'series'): string | null => {
      const cat = aioManifest?.catalogs?.find((c) => c?.type === tp && c.id.startsWith('search.'));
      return aioBase && cat ? `${aioBase}/catalog/${tp}/${cat.id}/search=${enc}.json` : null;
    };
    const [amTxt, asTxt, mTxt, sTxt, aTxt] = await Promise.all([
      aioSearchUrl('movie') ? fetchExternalText(aioSearchUrl('movie')!, { ttlMs: 600_000 }) : Promise.resolve(null),
      aioSearchUrl('series') ? fetchExternalText(aioSearchUrl('series')!, { ttlMs: 600_000 }) : Promise.resolve(null),
      fetchExternalText(`${CINEMETA}/catalog/movie/top/search=${enc}.json`, { ttlMs: 600_000 }),
      fetchExternalText(`${CINEMETA}/catalog/series/top/search=${enc}.json`, { ttlMs: 600_000 }),
      fetchExternalText(`${KITSU}/catalog/anime/kitsu-anime-popular/search=${enc}.json`, { ttlMs: 600_000 })
    ]);
    const merged: CatalogTitle[] = [];
    const seenIds = new Set<string>();
    for (const item of [...parseAioListText(amTxt, 'movie'), ...parseAioListText(asTxt, 'series'), ...parseCinemetaList(mTxt, 'movie'), ...parseCinemetaList(sTxt, 'series')]) {
      if (!seenIds.has(item.id)) { seenIds.add(item.id); merged.push(item); }
    }
    if (aTxt) {
      try {
        for (const o of (JSON.parse(aTxt).metas ?? []) as Array<Record<string, unknown>>) {
          const imdb = String(o.imdb_id ?? '');
          if (imdb.startsWith('tt') && !seenIds.has(imdb)) {
            const t = parseCinemetaMeta(o, String(o.type) === 'movie' ? 'movie' : 'series');
            t.id = imdb; t.anime = true; seenIds.add(imdb); merged.push(t);
          }
        }
      } catch { /* ignore */ }
    }
    const enabledCatAddons = (getSettings().catalogAddons ?? []).filter((a) => a.enabled && a.url).slice(0, 6);
    if (enabledCatAddons.length) {
      const addonHits = await Promise.all(
        enabledCatAddons.map(async (a) => {
          const root = cleanAddonUrl(a.url);
          if (!/^https?:\/\//i.test(root)) return [] as CatalogTitle[];
          const mTxt2 = await fetchExternalText(`${root}/manifest.json`, { timeoutMs: 4000, ttlMs: 900_000 });
          if (!mTxt2) return [] as CatalogTitle[];
          try {
            const man = JSON.parse(mTxt2) as { catalogs?: Array<{ type?: string; id?: string; extra?: Array<{ name?: string }> }> };
            const searchCats = (Array.isArray(man.catalogs) ? man.catalogs : [])
              .filter((c) => c?.id && (c.type === 'movie' || c.type === 'series' || c.type === 'anime') && Array.isArray(c.extra) && c.extra.some((e) => e?.name === 'search'))
              .slice(0, 2);
            const parts = await Promise.all(
              searchCats.map(async (c) => {
                const raw = await fetchExternalText(`${root}/catalog/${c.type}/${encodeURIComponent(c.id!)}/search=${enc}.json`, { timeoutMs: 4500, ttlMs: 300_000 });
                const list = parseCinemetaList(raw, c.type === 'movie' ? 'movie' : 'series').slice(0, 12);
                return c.type === 'anime' ? list.map((x) => ({ ...x, anime: true })) : list;
              })
            );
            return ([] as CatalogTitle[]).concat(...parts);
          } catch { return [] as CatalogTitle[]; }
        })
      );
      for (const list of addonHits) {
        for (const item of list) {
          if (item.id && !seenIds.has(item.id)) { seenIds.add(item.id); merged.push(item); }
        }
      }
    }
    return asT(merged);
  }
  const catM = /^\/api\/catalog\/([^/]+)\/(rows|list|meta|similar|recs)(?:\/([^/]+))?$/.exec(pathname);
  if (catM) {
    const [, rawType, action, rawId] = catM;
    const type = rawType === 'series' ? 'series' : 'movie';
    if (action === 'rows') {
      if (rawType === 'anime') return asT([{ key: 'new', label: 'New', extra: 'new', anime: true }, { key: 'popular', label: 'Popular', extra: 'popular', anime: true }]);
      const cc = (query.get('country') ?? '').toUpperCase();
      return asT([
        { key: 'top', label: 'Popular', extra: '' },
        { key: 'new', label: 'New', extra: 'new' },
        ...languagesForCountry(cc).slice(0, 3).map((l) => ({ key: `lang:${l}`, label: l, extra: `lang:${l}` })),
        ...(type === 'series' ? TV_GENRES : MOVIE_GENRES).map((g) => ({ key: `genre:${g}`, label: g, extra: `genre=${g}` }))
      ]);
    }
    if (action === 'list') {
      const listType = rawType === 'anime' ? 'anime' : type;
      const extra = query.get('extra') ?? '', skip = query.get('skip');
      return asT(await catalogList(listType, skip && !/(?:^|&)skip=/.test(extra) ? `${extra}${extra ? '&' : ''}skip=${skip}` : extra, query.get('country') ?? ''));
    }
    const id = decodeURIComponent(rawId ?? '');
    const meta = await catalogMeta(type, id);
    if (action === 'meta') { if (!meta) throw new Error('Title metadata not found'); return asT(meta); }
    const genre = meta?.genres.split(' · ').filter(Boolean)[0] ?? '';
    if (action === 'similar') {
      return asT((await catalogList(type, genre ? `genre=${genre}` : '', query.get('country') ?? '')).filter((x) => x.id !== id && x.poster).slice(0, 24));
    }
    if (!genre) return asT([]);
    const items = (await catalogList(type, `genre=${genre}`, query.get('country') ?? '')).filter((x) => x.id !== id && x.poster).slice(0, 20);
    return asT(items.length ? [{ key: `genre-${genre}`, title: `More ${genre}`, subtitle: 'Because you liked this', extra: `genre=${genre}`, items }] : []);
  }
  if (pathname === '/api/deeplinks') {
    return asT(await resolveDeeplinks(query.get('tmdb') ?? '', query.get('type') === 'series' ? 'series' : 'movie', Number(query.get('season') ?? 1), Number(query.get('episode') ?? 1), query.get('anime') === '1' || query.get('anime') === 'true'));
  }
  if (pathname === '/api/deeplinks/hosts') {
    if (IS_BYO_SOURCES) return asT([]);
    const txt = await firstMirrorText(DEEPLINK_MIRRORS, { ttlMs: 3600_000 });
    try { return asT(Object.keys((txt ? JSON.parse(txt) : BUNDLED_FALLBACK_DEEPLINKS) as Record<string, unknown>).filter((k) => !k.startsWith('@'))); }
    catch { return asT([]); }
  }
  if (pathname === '/api/skip-times') {
    return asT(await skipTimes(query.get('tmdb') ?? undefined, query.get('imdb') ?? undefined, Number(query.get('season') ?? 1), Number(query.get('episode') ?? 1), query.get('anime') === '1'));
  }

  // ---- Sports ----
  if (pathname === '/api/sports/events') {
    await ensureBootstrapped();
    const sources = readJson<SiteSource[]>(K.sources, []).filter((s) => s.enabled !== false && s.type === 'events');
    const cc = query.get('country') ?? lsGet('easyplay.country');
    const nowSec = Math.floor(Date.now() / 1000);
    const byKey = new Map<string, { event: SportEvent; score: number }>();
    const forceEv = query.get('refresh') === '1';
    const evTexts = await Promise.all(sources.map((src) => fetchExternalText(src.url, { ttlMs: 300_000, timeoutMs: 4000, force: forceEv }).catch(() => null)));
    for (let i = 0; i < evTexts.length; i++) {
      const txt = evTexts[i];
      if (!txt) continue;
      for (const entry of parseScoredEvents(txt, cc, nowSec)) {
        const k = `${entry.event.title.toLowerCase()}|${entry.event.start}`;
        if ((byKey.get(k)?.score ?? -Infinity) < entry.score) byKey.set(k, entry);
      }
    }
    const all = [...byKey.values()].sort((a, b2) =>
      a.event.live !== b2.event.live ? (a.event.live ? -1 : 1)
        : a.event.live ? (b2.score - a.score || a.event.start - b2.event.start)
        : (a.event.start - b2.event.start || b2.score - a.score)
    );
    return asT({ events: all.map((x) => x.event), updatedAt: new Date().toISOString() });
  }
  if (pathname === '/api/sports/channels') {
    await loadChannelStore();
    return asT({ channels: getChannels().filter((c) => /sport/i.test(c.group ?? '') || /sport|espn|fox|sky|dazn|bein|ten|star/i.test(c.name)).slice(0, 60) });
  }

  // ---- Personal Collections ----
  if (pathname === '/api/continue') return asT(continueStore.list());
  if (pathname.startsWith('/api/continue/')) {
    const key = decodeURIComponent(pathname.slice('/api/continue/'.length));
    if (m === 'DELETE') { continueStore.remove(key); return asT(undefined); }
    const existing = continueStore.list().find((x) => x.key === key);
    const entry = { ...(existing ?? {}), ...b, key, updatedAt: new Date().toISOString() } as ContinueEntry & Record<string, unknown>;
    continueStore.upsert(entry);
    dispatchSaEvent('easyplay:continue', entry);
    return asT(entry);
  }
  if (pathname === '/api/mylist') {
    const list = readJson<MyListItem[]>(K.mylist, []);
    if (m === 'GET') return asT(list);
    if (m === 'POST') {
      const id = String(b.id ?? ''), type = b.type === 'series' ? 'series' : 'movie';
      const idx = list.findIndex((x) => x.key === id || x.id === id || x.key === `${type}:${id}`);
      const added = idx < 0;
      if (idx >= 0) list.splice(idx, 1);
      else list.unshift({ key: id, id, type, name: String(b.name ?? id), poster: b.poster ? String(b.poster) : undefined, year: b.year ? String(b.year) : undefined, addedAt: new Date().toISOString() });
      writeJson(K.mylist, list);
      dispatchSaEvent('easyplay:mylist', list);
      return asT({ added, list });
    }
  }
  if (pathname.startsWith('/api/mylist/') && m === 'DELETE') {
    const next = readJson<MyListItem[]>(K.mylist, []).filter((x) => x.key !== decodeURIComponent(pathname.slice('/api/mylist/'.length)));
    writeJson(K.mylist, next);
    dispatchSaEvent('easyplay:mylist', next);
    return asT(undefined);
  }
  if (pathname === '/api/favorites') {
    if (m === 'GET') return asT(favStore.list());
    if (m === 'POST') {
      const url = String(b.url ?? '');
      favStore.upsert({
        key: `${b.kind ?? 'site'}:${url}`, url, title: String(b.title ?? hostOf(url, url)),
        kind: (b.kind as FavoriteEntry['kind']) ?? 'site', site: b.site ? String(b.site) : undefined, addedAt: new Date().toISOString()
      } as FavoriteEntry & Record<string, unknown>);
      return asT(undefined);
    }
  }
  if (pathname.startsWith('/api/favorites/') && m === 'DELETE') { favStore.remove(decodeURIComponent(pathname.slice('/api/favorites/'.length))); return asT(undefined); }
  if (pathname === '/api/resume') return asT(readJson<Record<string, ResumeEntry>>(K.resume, {}));
  if (pathname.startsWith('/api/resume/')) {
    const key = decodeURIComponent(pathname.slice('/api/resume/'.length));
    const map = readJson<Record<string, ResumeEntry>>(K.resume, {});
    if (m === 'DELETE') delete map[key];
    else map[key] = { ...(map[key] ?? {}), ...(b as Partial<ResumeEntry>), key, updatedAt: new Date().toISOString() } as ResumeEntry;
    writeJson(K.resume, map);
    return asT(undefined);
  }
  if (pathname === '/api/history') {
    return asT(Object.values(readJson<Record<string, ResumeEntry>>(K.resume, {})).sort((a, b2) => Date.parse(b2.updatedAt) - Date.parse(a.updatedAt)).slice(0, 100));
  }
  if (pathname === '/api/intros') {
    const map = readJson<Record<string, { start: number; end: number }>>(K.intros, {});
    if (m === 'GET') return asT(map);
    map[String(b.key ?? '')] = { start: Number(b.start ?? 0), end: Number(b.end ?? 0) };
    writeJson(K.intros, map);
    return asT(undefined);
  }
  if (pathname.startsWith('/api/intros/') && m === 'DELETE') {
    const map = readJson<Record<string, { start: number; end: number }>>(K.intros, {});
    delete map[decodeURIComponent(pathname.slice('/api/intros/'.length))];
    writeJson(K.intros, map);
    return asT(undefined);
  }
  if (pathname === '/api/title-sources') {
    const map = readJson<Record<string, TitleSourcePref>>(K.titleSources, {});
    if (m === 'GET') return asT(map);
    const key = String(b.key ?? b.imdb ?? b.tmdb ?? '');
    if (key && b.host) {
      map[key] = {
        host: String(b.host), siteUrl: b.siteUrl ? String(b.siteUrl) : undefined, pageUrl: b.pageUrl ? String(b.pageUrl) : undefined,
        qualityHeight: typeof b.qualityHeight === 'number' ? b.qualityHeight : undefined, qualityLabel: b.qualityLabel ? String(b.qualityLabel) : undefined,
        updatedAt: new Date().toISOString()
      };
      writeJson(K.titleSources, map);
    }
    return asT(map);
  }

  // ---- Site Rules & Prefs ----
  if (pathname === '/api/site-rules') {
    const rules = getSettings().siteRules ?? {};
    if (m === 'GET') return asT(rules);
    const host = String(b.host ?? '').replace(/^www\./i, '').toLowerCase();
    if (!host) return asT(rules);
    const next = { ...rules };
    if (b.adblock === undefined && b.nativePlayer === undefined && b.warp === undefined) delete next[host];
    else next[host] = { ...(next[host] ?? {}), ...(b as Record<string, unknown>) };
    setSettings({ siteRules: next });
    return asT(next);
  }
  if (pathname === '/api/site-rules/outcome' && m === 'POST') {
    const host = String(b.host ?? '').replace(/^www\./i, '').toLowerCase();
    const rules = { ...(getSettings().siteRules ?? {}) };
    if (host) {
      const prev = rules[host] ?? {};
      rules[host] = { ...prev, wins: (prev.wins ?? 0) + (b.ok ? 1 : 0), fails: (prev.fails ?? 0) + (b.ok ? 0 : 1), lastOutcomeAt: Date.now() };
      setSettings({ siteRules: rules });
    }
    return asT(rules);
  }
  if (pathname === '/api/sites/prefs') {
    const s = getSettings(), plays: Record<string, number> = {};
    for (const [k, v] of Object.entries(s.sitePlays ?? {})) plays[k] = Array.isArray(v) ? v.length : 0;
    return asT({ plays, order: s.siteOrder ?? {} });
  }
  if (pathname === '/api/sites/played' && m === 'POST') {
    const stem = siteStem(String(b.host ?? hostOf(String(b.siteUrl ?? '')))), title = String(b.title ?? '').trim().toLowerCase();
    const nextPlays = { ...(getSettings().sitePlays ?? {}) };
    if (stem && title) {
      const arr = nextPlays[stem] ?? [];
      if (!arr.includes(title)) nextPlays[stem] = [...arr, title].slice(-200);
      setSettings({ sitePlays: nextPlays });
    }
    const plays: Record<string, number> = {};
    for (const [k, v] of Object.entries(nextPlays)) plays[k] = v.length;
    return asT({ plays });
  }
  if (pathname === '/api/sites/order' && m === 'PUT') {
    const nextOrder = { ...(getSettings().siteOrder ?? {}), [String(b.kind ?? 'movie')]: Array.isArray(b.order) ? b.order.map(String) : [] };
    setSettings({ siteOrder: nextOrder });
    return asT({ order: nextOrder });
  }

  // ---- Site Engine, Racer & Extraction ----
  if (pathname === '/api/site/status') {
    return asT({ available: Boolean(nat?.raceSites || nat?.hasSiteEngine?.()), why: nat ? '' : 'On-device Chromium racing requires Android APK or Desktop PC host', open: 0 });
  }
  if (pathname === '/api/site/reset') return asT({ ok: true });
  if (pathname === '/api/site/race' && m === 'POST') return asT(await runStandaloneRace(b));
  if (pathname === '/api/site/race/warm') {
    if (m === 'POST') {
      const ck = String(b.cacheKey ?? '');
      const hasWarmTargets = Boolean(
        nat?.raceSites ||
        (Array.isArray(b.streamAddons) && b.streamAddons.length > 0) ||
        (Array.isArray(getSettings().streamAddons) && (getSettings().streamAddons as string[]).length > 0) ||
        (Array.isArray(b.sites) && b.sites.length > 0)
      );
      if (!ck || !hasWarmTargets) return asT({ started: false, cached: false });
      if (raceCache.has(ck)) return asT({ started: true, cached: true });
      if (!warmPromises.has(ck)) {
        const raceId = uid('sa-race');
        warmRaceId = raceId;
        const doneWarm = (): void => { warmPromises.delete(ck); if (warmRaceId === raceId) warmRaceId = ''; };
        warmPromises.set(ck, runStandaloneRace(b, raceId).then((r) => { doneWarm(); return r; }, (err) => { doneWarm(); throw err; }));
        return asT({ started: true, cached: false, raceId });
      }
      return asT({ started: true, cached: false, raceId: warmRaceId || ck });
    }
    if (m === 'DELETE') { if (warmRaceId) cancelPendingNativeRace(warmRaceId); warmRaceId = ''; return asT(undefined); }
  }
  if (pathname === '/api/site/race/progress') return asT(currentProgress);
  if (pathname === '/api/site/race/stats') {
    if (m === 'DELETE') { lsDel(K.raceStats); return asT(undefined); }
    return asT(getRaceStats());
  }
  if (pathname.startsWith('/api/site/race/') && m === 'DELETE') {
    cancelPendingNativeRace(decodeURIComponent(pathname.slice('/api/site/race/'.length)));
    return asT(undefined);
  }
  if (pathname === '/api/stream-addons/probe' && m === 'POST') {
    const raw = cleanAddonUrl(String(b.url ?? ''));
    if (!/^https?:\/\//i.test(raw)) return asT({ ok: false, error: 'Addon URL must start with http://, https://, or stremio://' });
    const txt = await fetchExternalText(`${raw}/manifest.json`, { timeoutMs: 8000, force: true });
    if (!txt) return asT({ ok: false, error: 'Could not reach addon manifest.json' });
    try {
      const manifest = JSON.parse(txt) as { name?: unknown; resources?: unknown };
      const resources = Array.isArray(manifest.resources) ? manifest.resources : [];
      return asT({
        ok: true, root: raw,
        name: typeof manifest.name === 'string' && manifest.name.trim() ? manifest.name.trim() : hostOf(raw, 'addon'),
        hasStream: resources.some((r) => r === 'stream' || (r && typeof r === 'object' && (r as { name?: unknown }).name === 'stream'))
      });
    } catch { return asT({ ok: false, error: 'Invalid addon manifest JSON' }); }
  }
  if (pathname === '/api/extract' && m === 'POST') {
    const pageUrl = String(b.pageUrl ?? '');
    const { streams, referer } = await tier1HttpExtract(pageUrl);
    return asT({ ok: streams.length > 0, pageUrl, streams: streams.map((s) => ({ ...s, headers: { referer } })) });
  }
  if (pathname === '/api/extract/resolve' && m === 'POST') {
    const streamUrl = String(b.streamUrl ?? '');
    const txt = await fetchExternalText(streamUrl, { timeoutMs: 6000 });
    const qualities = (txt ? parseHlsMaster(txt, streamUrl) : [])
      .sort((a, b2) => b2.bandwidth - a.bandwidth)
      .map((v) => ({ url: v.url, label: v.name || v.resolution || `${Math.round(v.bandwidth / 1000)}k` }));
    return asT({ type: detectStreamType(streamUrl), qualities });
  }
  if (pathname === '/api/subtitles/search') {
    const imdb = query.get('imdb') ?? '', season = Number(query.get('season') ?? 0), episode = Number(query.get('episode') ?? 0);
    if (imdb.startsWith('tt')) {
      const s = getSettings();
      const configured = [
        ...(Array.isArray(s.subtitleAddons) ? (s.subtitleAddons as string[]) : []),
        ...(typeof s.subtitleAddon === 'string' && s.subtitleAddon.trim() ? [s.subtitleAddon] : [])
      ];
      const bases = [...new Set(configured.map(cleanAddonUrl).filter((u) => /^https?:\/\//i.test(u)))].slice(0, 8);
      if (!bases.length && DEFAULT_SUBTITLE_ADDON) bases.push(cleanAddonUrl(DEFAULT_SUBTITLE_ADDON));
      if (!bases.length) return asT([]);
      const isSeries = season > 0 && episode > 0;
      const subPath = `/subtitles/${isSeries ? 'series' : 'movie'}/${encodeURIComponent(isSeries ? `${imdb}:${season}:${episode}` : imdb)}.json`;
      const lists = await Promise.all(bases.map(async (base) => {
        const txt = await fetchExternalText(`${base}${subPath}`, { timeoutMs: 8000, ttlMs: 300_000 });
        if (!txt) return [] as Array<{ id: string; title: string; language: string; url: string; provider: string }>;
        try {
          const host = hostOf(base, 'addon');
          return ((JSON.parse(txt).subtitles ?? []) as Array<{ url?: string; lang?: string }>)
            .filter((x) => typeof x?.url === 'string' && /^https?:\/\//i.test(x.url))
            .slice(0, 20)
            .map((x, idx) => ({
              id: `ext:${x.url}`,
              title: `${String(x.lang ?? 'EN').toUpperCase()} · ${host} #${idx + 1}`,
              language: String(x.lang ?? 'en').slice(0, 3),
              url: x.url!,
              provider: `addon:${host}`
            }));
        } catch { return [] as Array<{ id: string; title: string; language: string; url: string; provider: string }>; }
      }));
      const seenUrls = new Set<string>();
      const out: Array<{ id: string; title: string; language: string; url: string; provider: string }> = [];
      for (const list of lists) {
        for (const item of list) {
          if (seenUrls.has(item.url)) continue;
          seenUrls.add(item.url);
          out.push(item);
          if (out.length >= 40) break;
        }
        if (out.length >= 40) break;
      }
      return asT(out);
    }
    return asT([]);
  }
  if (pathname === '/api/auth/verify') return asT({ ok: true });
  if (pathname === '/api/warp/status') return asT({ running: false, paired: false, socksUrl: '' });
  if (pathname === '/api/warp/stop') return asT({ running: false, paired: false, socksUrl: '', stopped: true });
  if (pathname === '/api/warp/start') throw new Error('Cloudflare WARP requires a desktop or PC host server');
  if (pathname === '/api/warp/log') return asT({ log: 'WARP requires a desktop or PC host server.' });

  // ---- IPTV ----
  if (pathname === '/api/iptv/playlists') {
    await ensureBootstrapped();
    const list = readJson<IptvPlaylist[]>(K.playlists, []);
    if (m === 'GET') return asT(list);
    if (m === 'POST') {
      const p: IptvPlaylist = { id: uid('pl'), name: String(b.name ?? 'Playlist'), kind: (b.kind as IptvPlaylist['kind']) ?? 'm3u', url: b.url ? String(b.url) : undefined, epgUrl: b.epgUrl ? String(b.epgUrl) : undefined, enabled: true };
      writeJson(K.playlists, [...list, p]);
      if (p.url) await refreshPlaylistById(p).catch(() => undefined);
      return asT(readJson<IptvPlaylist[]>(K.playlists, []).find((x) => x.id === p.id) ?? p);
    }
  }
  if (pathname.startsWith('/api/iptv/playlists/')) {
    const rest = pathname.slice('/api/iptv/playlists/'.length);
    if (m === 'DELETE') {
      const id = decodeURIComponent(rest);
      writeJson(K.playlists, readJson<IptvPlaylist[]>(K.playlists, []).filter((p) => p.id !== id));
      await loadChannelStore();
      setChannels(getChannels().filter((c) => c.playlistId !== id));
      return asT(undefined);
    }
    if (rest.endsWith('/refresh') && m === 'POST') {
      const pl = readJson<IptvPlaylist[]>(K.playlists, []).find((p) => p.id === decodeURIComponent(rest.slice(0, -'/refresh'.length)));
      if (!pl) throw new Error('Playlist not found');
      return asT({ channelCount: (await refreshPlaylistById(pl)).length });
    }
  }
  if (pathname === '/api/iptv/refresh-all' && m === 'POST') {
    const allPls = readJson<IptvPlaylist[]>(K.playlists, []);
    const counts = await Promise.all(allPls.map((p) => refreshPlaylistById(p).then(() => 1, () => 0)));
    let refreshed = 0;
    for (let i = 0; i < counts.length; i++) refreshed += counts[i];
    return asT({ refreshed, channels: getChannels().length, playlists: readJson<IptvPlaylist[]>(K.playlists, []) });
  }
  if (pathname === '/api/iptv/channels') {
    const plId = query.get('playlistId') ?? '';
    let list = await loadChannelStore();
    const plsAll = readJson<IptvPlaylist[]>(K.playlists, []);
    // Self-heal: a playlist that reports channels but has none stored (old quota failure) is re-downloaded
    const target = plId && plId !== 'all' ? plsAll.find((p) => p.id === plId) : plsAll[0];
    if (target?.url && !list.some((c) => c.playlistId === target.id)) {
      await refreshPlaylistById(target).catch(() => undefined);
      list = getChannels();
    }
    const scoped = plId && plId !== 'all' ? list.filter((c) => c.playlistId === plId) : list;
    const rawCats = new Set<string>();
    for (const c of scoped) for (const part of mergeIptvCategories(c.group).split(';')) { const clean = part.trim(); if (clean) rawCats.add(clean); }
    const q = (query.get('q') ?? '').trim().toLowerCase(), grp = query.get('group') ?? '', lang = query.get('language') ?? '';
    const ctry = (query.get('country') ?? '').trim().toUpperCase();
    const limit = Math.max(1, Math.min(20000, Number(query.get('limit') ?? 20000) || 20000));
    const filtered = scoped.filter((c) => {
      if (q && !c.name.toLowerCase().includes(q) && !(c.group ?? '').toLowerCase().includes(q)) return false;
      if (grp && c.group !== grp && !mergeIptvCategories(c.group).split(';').map((x) => x.trim()).includes(grp)) return false;
      if (ctry && (c.country ?? '').toUpperCase().split(';').map((x) => x.trim()).indexOf(ctry) < 0) return false;
      return !lang || c.language === lang;
    });
    const countries = new Set<string>();
    for (const c of scoped) for (const part of (c.country ?? '').split(';')) { const cc = part.trim().toUpperCase(); if (cc) countries.add(cc); }
    return asT({
      groups: sortIptvCategories([...rawCats]),
      languages: [...new Set(scoped.map((c) => c.language).filter((l): l is string => Boolean(l)))].sort(),
      countries: [...countries].sort(),
      channels: filtered.slice(0, limit), total: filtered.length, hidden: 0, workingCount: 0,
      check: { running: false, tested: 0, total: scoped.length, offline: 0 }
    });
  }
  if (pathname === '/api/iptv/history') {
    if (m === 'GET') return asT(iptvHistStore.list());
    const entry = { channelId: String(b.channelId ?? ''), playlistId: String(b.playlistId ?? ''), name: String(b.name ?? ''), logo: b.logo ? String(b.logo) : undefined, group: b.group ? String(b.group) : undefined, at: new Date().toISOString() } as IptvHistoryEntry & Record<string, unknown>;
    iptvHistStore.upsert(entry);
    return asT(entry);
  }
  if (pathname === '/api/iptv/pins') {
    const list = readJson<IptvPin[]>(K.iptvPins, []);
    if (m === 'GET') return asT(list);
    const pin: IptvPin = { id: uid('pin'), name: String(b.name ?? 'Pin'), playlistId: b.playlistId ? String(b.playlistId) : undefined, group: b.group ? String(b.group) : undefined, language: b.language ? String(b.language) : undefined, createdAt: new Date().toISOString() };
    writeJson(K.iptvPins, [...list, pin]);
    return asT({ pin });
  }
  if (pathname.startsWith('/api/iptv/pins/') && m === 'DELETE') {
    writeJson(K.iptvPins, readJson<IptvPin[]>(K.iptvPins, []).filter((p) => p.id !== decodeURIComponent(pathname.slice('/api/iptv/pins/'.length))));
    return asT(undefined);
  }
  if (pathname === '/api/iptv/working') {
    const set = new Set(readJson<string[]>(K.workingChannels, []));
    if (b.id) set.add(String(b.id));
    writeJson(K.workingChannels, [...set]);
    return asT({ ok: true });
  }
  if (pathname === '/api/iptv/check') return asT({ started: false, running: false, tested: 0, total: 0, offline: 0 });
  if (pathname === '/api/iptv/offline') return asT({ total: 0, channels: [] });
  if (pathname === '/api/iptv/restore') return asT({ restored: 0 });
  if (pathname === '/api/iptv/epg') return asT({});
  if (pathname === '/api/iptv/stalker-link') {
    throw new Error('Stalker portals require a connected easyPLAY host server (Settings → Connection).');
  }
  if (pathname.startsWith('/api/iptv/xtream/')) {
    return asT(pathname.endsWith('/series') ? [] : { seasons: {} });
  }
  const epgGridM = /^\/api\/iptv\/([^/]+)\/epg\/grid$/.exec(pathname);
  if (epgGridM) {
    const start = Number(query.get('start') ?? Date.now());
    const end = Number(query.get('end') ?? start + 24 * 3600_000);
    return asT({ playlistId: decodeURIComponent(epgGridM[1]), start, end, grid: {} });
  }
  if (/^\/api\/iptv\/[^/]+\/epg\/search$/.test(pathname)) return asT([]);
  if (pathname === '/api/iptv/prewarm') {
    let warmed = 0;
    if (!IS_TV_CLASSIC) {
      const ios = iosNativeBridge();
      const chs = Array.isArray(b.channels) ? (b.channels as Array<{ url?: string; headers?: Record<string, string> }>) : [];
      if (ios?.avPrewarm) {
        for (let i = 0; i < Math.min(3, chs.length); i++) {
          const item = chs[i];
          if (item?.url && /\.m3u8(\?|#|$)/i.test(item.url)) {
            ios.avPrewarm(JSON.stringify({ url: item.url, headers: item.headers ?? {} }));
            warmed += 1;
          }
        }
      }
    }
    return asT({ warmed });
  }
  if (pathname === '/api/prefetch/title') return asT({ ok: true });
  if (pathname === '/api/party/create' && m === 'POST') {
    const { relayCreate } = await loadPartyEngine();
    return asT(await relayCreate({
      title: b.title ? String(b.title) : undefined,
      url: String(b.url ?? ''),
      type: b.type ? String(b.type) : undefined,
      headers: b.headers && typeof b.headers === 'object' ? (b.headers as Record<string, string>) : undefined,
      allowGuestControl: b.allowGuestControl === true
    }));
  }
  const partyStateM = /^\/api\/party\/([A-Za-z0-9]{4,12})\/state$/.exec(pathname);
  if (partyStateM && m === 'POST') {
    const { relaySetState } = await loadPartyEngine();
    return asT(await relaySetState(partyStateM[1], { hostToken: b.hostToken ? String(b.hostToken) : undefined, playing: Boolean(b.playing), time: Number(b.time ?? 0), rate: b.rate !== undefined ? Number(b.rate) : undefined }));
  }
  const partyGetM = /^\/api\/party\/([A-Za-z0-9]{4,12})$/.exec(pathname);
  if (partyGetM && m === 'GET') {
    const { relayGet } = await loadPartyEngine();
    return asT(await relayGet(partyGetM[1]));
  }
  if (pathname.startsWith('/api/party/')) {
    if (pathname.endsWith('/state') && m === 'POST') {
      return asT({
        ok: false,
        standalone: true,
        state: {
          playing: Boolean(b.playing),
          time: Number(b.time ?? 0) || 0,
          rate: Number(b.rate ?? 1) || 1,
          updatedAt: Date.now()
        },
        serverTimeMs: Date.now()
      });
    }
    throw new Error('Watch Party requires a connected easyPLAY host server — pair one in Settings → Connection.');
  }
  if (pathname === '/api/local/folders') {
    if (m === 'GET') {
      return asT({ folders: [], standalone: true, message: 'Standalone mode: use "Open local file…" or drag & drop, or connect a host server.' });
    }
    if (m === 'POST') {
      throw new Error('Server folder indexing requires a connected easyPLAY host server. Use "Open local file…" or drag & drop instead.');
    }
    return asT({ ok: true, folders: [], itemCount: 0, standalone: true });
  }
  if (pathname === '/api/local/items') return asT({ items: [], standalone: true });
  if (pathname.startsWith('/api/local/')) {
    return asT({ ok: false, folders: [], items: [], standalone: true, message: 'Local library folders require a connected easyPLAY host server.' });
  }
  if (pathname.startsWith('/api/addons/nuvio/')) {
    throw new Error('Nuvio JS scraper plugins require a paired easyPLAY PC/Docker server (Settings → Connection).');
  }
  if (pathname === '/api/debrid/status') {
    return asT({ ok: true, providers: sanitizeDebridSettings(getSettings().debrid) });
  }
  if (pathname === '/api/debrid/cloud') {
    return asT({ ok: true, items: [], providers: sanitizeDebridSettings(getSettings().debrid) });
  }
  if (pathname === '/api/debrid/match') {
    return asT({ ok: true, items: [] });
  }
  if (pathname === '/api/debrid/test' && m === 'POST') {
    const provider = String(b.provider ?? 'realdebrid');
    return asT({
      ok: false,
      provider,
      error: 'Testing Debrid credentials requires a connected easyPLAY host server (Settings → Connection).'
    });
  }
  if (pathname === '/api/debrid/unrestrict' && m === 'POST') {
    throw new Error('Debrid link unrestriction requires a connected easyPLAY host server (Settings → Connection).');
  }
  if (pathname === '/api/perf') {
    const iptvChannels = getChannels().length;
    const blocklistSize = nat?.getAdblockDomains ? nat.getAdblockDomains() : (nat ? 80 : 0);
    let heapUsed = 0;
    let rss = 0;
    try {
      const perfMem = (typeof performance !== 'undefined'
        ? (performance as Performance & { memory?: { usedJSHeapSize?: number; totalJSHeapSize?: number } }).memory
        : undefined);
      if (perfMem?.usedJSHeapSize) heapUsed = Number((perfMem.usedJSHeapSize / 1048576).toFixed(1));
      if (perfMem?.totalJSHeapSize) rss = Number((perfMem.totalJSHeapSize / 1048576).toFixed(1));
    } catch { /* ignore */ }
    return asT({
      standalone: true,
      nativeLoaded: false,
      nativeOps: [],
      proxy: { hits: 0, misses: 0, hitRate: 0, segCacheBytes: 0, rangeCacheBytes: 0, rangeHits: 0, rangeCoalesced: 0, prewarmHits: 0 },
      prewarmHits: 0,
      homeCache: { cachedKeys: memTextCache.size, compressedBytes: 0 },
      epgPrograms: 0,
      iptvChannels,
      watchPartyRooms: 0,
      watchPartyMembers: 0,
      localMediaItems: 0,
      blocklistSize,
      uptimeSec: Math.max(0, Math.floor((Date.now() - SA_STARTED_AT) / 1000)),
      memoryMB: { rss, heapUsed }
    });
  }
  return asT({});
}
