import type { MdbBatchEntry } from '@easyplay/core';
import { api } from './api';
import { lsGet, lsSet } from './storage';

const CACHE_KEY = 'easyplay.mdbBatch.v1';
const CACHE_TTL_MS = 7 * 24 * 3600_000;
const CACHE_MAX = 4000;
const FLUSH_DELAY_MS = 120;
const CHUNK_SIZE = 200;

interface CachedEntry {
  at: number;
  v: MdbBatchEntry;
}

const HAS_OWN = Object.prototype.hasOwnProperty;
const listeners = new Map<string, Array<(entry: MdbBatchEntry) => void>>();
const pendingIds = new Set<string>();
const inflightIds = new Set<string>();
let memCache: Record<string, CachedEntry> | null = null;
let configuredState: boolean | null = null;
let checkingConfigured: Promise<boolean> | null = null;
let flushTimer: number | undefined;
let settingsBound = false;

function readCache(): Record<string, CachedEntry> {
  if (memCache) return memCache;
  let parsed: Record<string, CachedEntry> = {};
  try {
    const raw = lsGet(CACHE_KEY);
    if (raw) {
      const obj = JSON.parse(raw) as unknown;
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        parsed = obj as Record<string, CachedEntry>;
      }
    }
  } catch {
    parsed = {};
  }
  memCache = parsed;
  return parsed;
}

function writeCache(cache: Record<string, CachedEntry>): void {
  const keys = Object.keys(cache);
  if (keys.length > CACHE_MAX) {
    keys.sort((a, b) => (cache[a]?.at || 0) - (cache[b]?.at || 0));
    const drop = keys.length - CACHE_MAX;
    for (let i = 0; i < drop; i++) delete cache[keys[i]];
  }
  try {
    lsSet(CACHE_KEY, JSON.stringify(cache));
  } catch {
    // Ignore storage quota errors cleanly
  }
}

function bindSettingsListener(): void {
  if (settingsBound || typeof window === 'undefined') return;
  settingsBound = true;
  window.addEventListener('easyplay:settings', () => {
    configuredState = null;
    checkingConfigured = null;
  });
}

function ensureConfigured(): Promise<boolean> {
  bindSettingsListener();
  if (configuredState !== null) return Promise.resolve(configuredState);
  if (checkingConfigured) return checkingConfigured;
  checkingConfigured = api.mdblist.status()
    .then((res) => {
      configuredState = Boolean(res && res.configured);
      checkingConfigured = null;
      return configuredState;
    })
    .catch(() => {
      configuredState = false;
      checkingConfigured = null;
      return false;
    });
  return checkingConfigured;
}

function notifyId(id: string, entry: MdbBatchEntry): void {
  const list = listeners.get(id);
  if (!list || !list.length) return;
  const copy = list.slice();
  for (let i = 0; i < copy.length; i++) {
    try { copy[i](entry); } catch { /* ignore subscriber error */ }
  }
}

function flushPending(): void {
  flushTimer = undefined;
  if (pendingIds.size === 0) return;
  const batch: string[] = [];
  pendingIds.forEach((id) => batch.push(id));
  pendingIds.clear();
  void ensureConfigured().then((ok) => {
    if (!ok) return;
    const now = Date.now();
    const cache = readCache();
    const toFetch: string[] = [];
    for (let i = 0; i < batch.length; i++) {
      const id = batch[i];
      if (inflightIds.has(id)) continue;
      const hit = HAS_OWN.call(cache, id) ? cache[id] : undefined;
      if (hit && now - hit.at < CACHE_TTL_MS) {
        notifyId(id, hit.v);
        continue;
      }
      inflightIds.add(id);
      toFetch.push(id);
    }
    for (let offset = 0; offset < toFetch.length; offset += CHUNK_SIZE) {
      const chunk = toFetch.slice(offset, offset + CHUNK_SIZE);
      void api.mdblist.batch(chunk)
        .then((res) => {
          const ts = Date.now();
          const cur = readCache();
          let dirty = false;
          if (res && typeof res === 'object') {
            for (let i = 0; i < chunk.length; i++) {
              const id = chunk[i];
              if (HAS_OWN.call(res, id) && res[id] && typeof res[id] === 'object') {
                const entry: MdbBatchEntry = {
                  ...(res[id].imdb ? { imdb: String(res[id].imdb) } : {}),
                  ...(res[id].rt ? { rt: String(res[id].rt) } : {}),
                  ...(res[id].rtUrl ? { rtUrl: String(res[id].rtUrl) } : {})
                };
                cur[id] = { at: ts, v: entry };
                dirty = true;
                notifyId(id, entry);
              } else {
                cur[id] = { at: ts, v: {} };
                dirty = true;
              }
            }
          }
          if (dirty) writeCache(cur);
        })
        .catch(() => undefined)
        .then(() => {
          for (let i = 0; i < chunk.length; i++) inflightIds.delete(chunk[i]);
        });
    }
  });
}

function scheduleFetch(id: string): void {
  if (configuredState === false || inflightIds.has(id)) return;
  pendingIds.add(id);
  if (flushTimer === undefined && typeof window !== 'undefined') {
    flushTimer = window.setTimeout(flushPending, FLUSH_DELAY_MS);
  }
}

export function peekMdbRating(imdbId: string): MdbBatchEntry | undefined {
  if (!imdbId || !/^tt\d+$/i.test(imdbId)) return undefined;
  const cache = readCache();
  if (!HAS_OWN.call(cache, imdbId)) return undefined;
  const hit = cache[imdbId];
  if (!hit || Date.now() - hit.at >= CACHE_TTL_MS) return undefined;
  return hit.v;
}

export function subscribeMdbRating(imdbId: string, cb: (entry: MdbBatchEntry) => void): () => void {
  if (!imdbId || !/^tt\d+$/i.test(imdbId)) return () => undefined;
  bindSettingsListener();
  const cached = peekMdbRating(imdbId);
  if (cached && (cached.imdb || cached.rt || cached.rtUrl)) {
    cb(cached);
    return () => undefined;
  }
  let list = listeners.get(imdbId);
  if (!list) {
    list = [];
    listeners.set(imdbId, list);
  }
  list.push(cb);
  if (!cached) scheduleFetch(imdbId);
  return () => {
    const cur = listeners.get(imdbId);
    if (!cur) return;
    const idx = cur.indexOf(cb);
    if (idx >= 0) cur.splice(idx, 1);
    if (cur.length === 0) listeners.delete(imdbId);
  };
}
