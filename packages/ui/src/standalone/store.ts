import {
  APP_NAME, APP_VERSION, DEFAULT_SETTINGS, hostOf, normalizeNavTabs, normalizeStartTab
} from '@easyplay/core';
import type { AppSettings, UserProfile, WatchedEntry } from '@easyplay/core';
import type { NativeAndroidBridge } from '../api';
import { lsDel, lsGet, lsSet, readJsonLs, writeJsonLs } from '../storage';
import { iosNativeBridge } from '../tv-native';

export const SA_UNHANDLED = Symbol('sa_unhandled');
export const IS_TV_CLASSIC = typeof __TV_CLASSIC__ !== 'undefined' && __TV_CLASSIC__;

export const K = {
  settings: 'easyplay.sa.settings', indexes: 'easyplay.sa.indexes', sources: 'easyplay.sa.sources',
  favorites: 'easyplay.sa.favorites', mylist: 'easyplay.sa.mylist', continueList: 'easyplay.sa.continue',
  resume: 'easyplay.sa.resume', intros: 'easyplay.sa.intros', titleSources: 'easyplay.sa.titleSources',
  raceStats: 'easyplay.sa.raceStats', playlists: 'easyplay.sa.iptv.playlists', channels: 'easyplay.sa.iptv.channels',
  iptvHistory: 'easyplay.sa.iptv.history', iptvPins: 'easyplay.sa.iptv.pins', workingChannels: 'easyplay.sa.iptv.working',
  offlineChannels: 'easyplay.sa.iptv.offline', bootstrapped: 'easyplay.sa.bootstrapped',
  watched: 'easyplay.sa.watched', profileVault: 'easyplay.sa.profileVault', updateCache: 'easyplay.sa.updateCache'
};

export const SA_STARTED_AT = Date.now();
export const SA_DEFAULT_PROFILE: UserProfile = {
  id: 'default', name: 'Main', avatar: '🎬', color: '#FF2E5B', kids: false, createdAt: '2026-01-01T00:00:00.000Z'
};

export { lsDel, lsGet, lsSet, readJsonLs as readJson, writeJsonLs as writeJson };

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
export const isSafeKey = (k: unknown): k is string => typeof k === 'string' && k.length > 0 && !UNSAFE_KEYS.has(k);
export const uid = (prefix: string): string => `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

export function dispatchSaEvent(name: string, detail: unknown): void {
  try {
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
      window.dispatchEvent(new CustomEvent(name, { detail }));
    }
  } catch { /* ignore */ }
}

export const saWatchedKey = (imdb: string, season?: number, episode?: number): string =>
  season && episode ? `${imdb.trim()}:s${season}:e${episode}` : imdb.trim();

export const saReadWatched = (): Record<string, WatchedEntry> => readJsonLs<Record<string, WatchedEntry>>(K.watched, {});
export const saListWatched = (): WatchedEntry[] =>
  Object.values(saReadWatched()).sort((a, b) => b.watchedAt.localeCompare(a.watchedAt));

const SETTINGS_BASE = {
  ...DEFAULT_SETTINGS,
  smartAutoPlay: true,
  adblock: true,
  ...(import.meta.env.VITE_BYO_SOURCES === '1' ? { streamAddons: [] } : {})
} as AppSettings;
let settingsRawMemo: string | null = null;
let settingsMemo: AppSettings | null = null;
export const getSettings = (): AppSettings => {
  const raw = lsGet(K.settings);
  if (settingsMemo && raw === settingsRawMemo) return settingsMemo;
  let stored: Partial<AppSettings> = {};
  if (raw) { try { stored = JSON.parse(raw) as Partial<AppSettings>; } catch { stored = {}; } }
  settingsMemo = { ...SETTINGS_BASE, ...stored } as AppSettings;
  settingsRawMemo = raw;
  return settingsMemo;
};

export const setSettings = (patch: Partial<AppSettings>): AppSettings => {
  const next = { ...getSettings(), ...patch } as AppSettings;
  if (patch.navTabs !== undefined) next.navTabs = normalizeNavTabs(patch.navTabs);
  if (patch.startTab !== undefined || patch.navTabs !== undefined) next.startTab = normalizeStartTab(next.startTab, next.navTabs);
  writeJsonLs(K.settings, next);
  return next;
};

export function saProfilesState(): { activeId: string; active: UserProfile; profiles: UserProfile[] } {
  const s = getSettings();
  const profiles = Array.isArray(s.profiles) && s.profiles.length ? s.profiles : [SA_DEFAULT_PROFILE];
  const activeId = s.activeProfileId || profiles[0].id;
  const active = profiles.find((p) => p.id === activeId) ?? profiles[0];
  return { activeId: active.id, active, profiles };
}

export const nativeAndroidBridge = (): NativeAndroidBridge | null =>
  IS_TV_CLASSIC || typeof window === 'undefined'
    ? null
    : ((window as unknown as { EasyPlayNative?: NativeAndroidBridge }).EasyPlayNative ?? null);

export const proxyBase = (): string => IS_TV_CLASSIC ? '' : (() => {
  try { return (nativeAndroidBridge()?.getProxyBaseUrl?.() || iosNativeBridge()?.getProxyBaseUrl?.() || '').replace(/\/+$/, ''); }
  catch { return ''; }
})();

export const cleanAddonUrl = (raw: string): string =>
  String(raw ?? '').trim().replace(/^(?:stremio|nuvio):\/\//i, 'https://').replace(/\/+$/, '').replace(/\/manifest\.json$/i, '');

export const localCrud = <T extends Record<string, unknown>>(storageKey: string, idField: keyof T, max = 0) => ({
  list: (): T[] => readJsonLs<T[]>(storageKey, []),
  upsert: (item: T): T[] => {
    const next = [item, ...readJsonLs<T[]>(storageKey, []).filter((x) => x[idField] !== item[idField])];
    const trimmed = max > 0 ? next.slice(0, max) : next;
    writeJsonLs(storageKey, trimmed);
    return trimmed;
  },
  remove: (id: unknown): T[] => {
    const next = readJsonLs<T[]>(storageKey, []).filter((x) => x[idField] !== id);
    writeJsonLs(storageKey, next);
    return next;
  }
});

const SA_SWR_PREFIX = 'easyplay.sa.swr.v1:';
const SA_SWR_MAX_KEYS = IS_TV_CLASSIC ? 24 : 48;
const SA_SWR_MAX_BYTES = IS_TV_CLASSIC ? 512 * 1024 : 2048 * 1024;
const SA_SWR_STALE_MS = 24 * 3600_000;
const MEM_TEXT_MAX_BYTES = IS_TV_CLASSIC ? 2 * 1024 * 1024 : 8 * 1024 * 1024;
export const memTextCache = new Map<string, { at: number; text: string }>();
let memTextBytes = 0;
const inflightText = new Map<string, Promise<string | null>>();

function setMemTextCache(url: string, at: number, text: string): void {
  const prev = memTextCache.get(url);
  if (prev) {
    memTextBytes = Math.max(0, memTextBytes - prev.text.length);
    memTextCache.delete(url);
  }
  while (memTextCache.size > 0 && (memTextCache.size >= 512 || memTextBytes + text.length > MEM_TEXT_MAX_BYTES)) {
    const oldestKey = memTextCache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = memTextCache.get(oldestKey);
    memTextCache.delete(oldestKey);
    if (oldest) memTextBytes = Math.max(0, memTextBytes - oldest.text.length);
  }
  memTextCache.set(url, { at, text });
  memTextBytes += text.length;
}

// ponytail: in-memory SWR index; keys added by other tabs after the first scan only enter eviction on next boot.
const saSwrIndex = new Map<string, { at: number; len: number }>();
let saSwrIndexReady = false;
function ensureSaSwrIndex(): void {
  if (saSwrIndexReady) return;
  saSwrIndexReady = true;
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key || !key.startsWith(SA_SWR_PREFIX) || saSwrIndex.has(key)) continue;
      const val = localStorage.getItem(key) ?? '';
      let at = 0;
      try { at = Number((JSON.parse(val) as { at?: number })?.at) || 0; } catch { /* ignore */ }
      saSwrIndex.set(key, { at, len: val.length });
    }
  } catch { saSwrIndexReady = false; }
}

function readSaSwr(url: string): { at: number; text: string } | null {
  try {
    const key = SA_SWR_PREFIX + url;
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const p = JSON.parse(raw) as { at?: number; text?: string };
    if (typeof p?.at !== 'number' || typeof p.text !== 'string') return null;
    saSwrIndex.set(key, { at: p.at, len: raw.length });
    return { at: p.at, text: p.text };
  } catch { return null; }
}

function writeSaSwr(url: string, text: string): void {
  const perEntryMax = IS_TV_CLASSIC ? 140_000 : 450_000;
  if (!text || text.length > perEntryMax) return;
  try {
    ensureSaSwrIndex();
    const k = SA_SWR_PREFIX + url;
    const at = Date.now();
    const payload = JSON.stringify({ at, text });
    const entries: Array<{ key: string; len: number; at: number }> = [];
    let totalBytes = 0;
    saSwrIndex.forEach((meta, key) => {
      if (key !== k) { entries.push({ key, len: meta.len, at: meta.at }); totalBytes += meta.len; }
    });
    entries.sort((a, b) => a.at - b.at);
    while (entries.length > 0 && (entries.length >= SA_SWR_MAX_KEYS || totalBytes + payload.length > SA_SWR_MAX_BYTES)) {
      const rm = entries.shift()!;
      localStorage.removeItem(rm.key);
      saSwrIndex.delete(rm.key);
      totalBytes = Math.max(0, totalBytes - rm.len);
    }
    localStorage.setItem(k, payload);
    saSwrIndex.set(k, { at, len: payload.length });
  } catch { saSwrIndexReady = false; /* quota or scan failure: rescan next write */ }
}

export async function fetchExternalText(
  url: string,
  opts?: { timeoutMs?: number; ttlMs?: number; force?: boolean; ref?: string; ua?: string; skipSwr?: boolean; singleAttempt?: boolean; priority?: 'low' | 'high' }
): Promise<string | null> {
  const ttlMs = opts?.ttlMs ?? 900_000;
  const reqKey = opts?.ref ? `${url}|${opts.ref}` : url;
  const doFetch = (): Promise<string | null> => {
    const active = inflightText.get(reqKey);
    if (active) return active;
    const job = (async (): Promise<string | null> => {
      const pb = proxyBase();
      const targetUrl = pb
        ? `${pb}/api/fetch?url=${encodeURIComponent(url)}${opts?.ref ? `&ref=${encodeURIComponent(opts.ref)}` : ''}${opts?.ua ? `&ua=${encodeURIComponent(opts.ua)}` : ''}${opts?.singleAttempt ? '&single=1' : ''}`
        : url;
      const canDirectFallback = Boolean(pb) && url.startsWith('https://') && !opts?.ref && !opts?.ua;
      const timeoutMs = opts?.timeoutMs ?? 15_000;
      const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
      let tmr = 0;
      let timedOut = false;
      try {
        const timeout = new Promise<never>((_, reject) => {
          tmr = window.setTimeout(() => { timedOut = true; try { ctrl?.abort(); } catch { /* ignore */ } reject(new Error('timeout')); }, timeoutMs);
        });
        const reqInitObj: RequestInit & { priority?: 'low' | 'high' } = {};
        if (ctrl) reqInitObj.signal = ctrl.signal;
        if (opts?.priority) reqInitObj.priority = opts.priority;
        const sigInit = Object.keys(reqInitObj).length > 0 ? reqInitObj : undefined;
        let res: Response | null = null;
        let proxyErr: unknown = null;
        try {
          const fetchPromise = fetch(targetUrl, sigInit);
          void fetchPromise.catch(() => undefined);
          res = await Promise.race([fetchPromise, timeout]);
        } catch (err) {
          proxyErr = err;
        }
        if ((!res && !timedOut && canDirectFallback) || (res && res.status === 503 && canDirectFallback)) {
          const directPromise = fetch(url, sigInit);
          void directPromise.catch(() => undefined);
          res = await Promise.race([directPromise, timeout]);
        } else if (proxyErr) {
          throw proxyErr;
        }
        if (!res || !res.ok) return null;
        const text = await Promise.race([res.text(), timeout]);
        if (text) {
          setMemTextCache(url, Date.now(), text);
          if (!opts?.skipSwr) writeSaSwr(url, text);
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
    if (!hit && !opts?.skipSwr) {
      const disk = readSaSwr(url);
      if (disk) { setMemTextCache(url, disk.at, disk.text); hit = disk; }
    }
    if (hit) {
      const age = Date.now() - hit.at;
      if (age < ttlMs) return hit.text;
      if (age < SA_SWR_STALE_MS && !opts?.skipSwr && !opts?.singleAttempt) {
        void doFetch();
        return hit.text;
      }
    }
  }
  return doFetch();
}

let fastMirrorOrigin = '';
const originOfUrl = (u: string): string => { try { return new URL(u).origin; } catch { return ''; } };

export async function firstMirrorText(
  urls: readonly string[],
  opts?: { timeoutMs?: number; ttlMs?: number; force?: boolean }
): Promise<string | null> {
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
  return new Promise<string | null>((resolve) => {
    let settled = false, restLaunched = false, remaining = ordered.length, hedgeTimer = 0;
    const finish = (val: string | null, winUrl?: string): void => {
      if (settled) return;
      settled = true;
      if (hedgeTimer) { window.clearTimeout(hedgeTimer); hedgeTimer = 0; }
      if (winUrl) fastMirrorOrigin = originOfUrl(winUrl);
      resolve(val);
    };
    const launch = (u: string): void => {
      void fetchExternalText(u, opts)
        .then((txt) => {
          if (txt) { finish(txt, u); return; }
          launchRest();
          if (--remaining <= 0) finish(null);
        })
        .catch(() => {
          launchRest();
          if (--remaining <= 0) finish(null);
        });
    };
    const launchRest = (): void => {
      if (restLaunched || settled) return;
      restLaunched = true;
      if (hedgeTimer) { window.clearTimeout(hedgeTimer); hedgeTimer = 0; }
      for (let i = 1; i < ordered.length; i++) launch(ordered[i]);
    };
    launch(ordered[0]);
    hedgeTimer = window.setTimeout(() => {
      hedgeTimer = 0;
      launchRest();
    }, 350);
  });
}

export function mergeTimestampedList<T extends { key: string; addedAt?: string }>(
  key: string,
  incoming: unknown
): { next: T[]; merged: number } {
  const map = new Map<string, T>(readJsonLs<T[]>(key, []).map((x) => [x.key, x]));
  let merged = 0;
  for (const item of Array.isArray(incoming) ? (incoming as T[]) : []) {
    if (!item || !isSafeKey(item.key)) continue;
    const ex = map.get(item.key);
    if (!ex || (Date.parse(item.addedAt || '') || 0) > (Date.parse(ex.addedAt || '') || 0)) { map.set(item.key, item); merged += 1; }
  }
  const next = [...map.values()];
  writeJsonLs(key, next);
  return { next, merged };
}

export const healthPayload = (nat: ReturnType<typeof nativeAndroidBridge>) => ({
  ok: true, app: APP_NAME, version: APP_VERSION,
  platform: nat || (typeof navigator !== 'undefined' && /Android/i.test(navigator.userAgent)) ? 'android-standalone' : 'standalone',
  standalone: true, siteEngine: Boolean(nat?.hasSiteEngine?.() ?? nat?.raceSites),
  ips: [], port: 0, adblock: Boolean(nat), ffmpeg: false, pinRequired: false, authenticated: true
});
