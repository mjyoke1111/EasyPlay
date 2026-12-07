/**
 * Ultra-lightweight ES2017 IndexedDB persistent cache with an in-memory LRU front-cache.
 * Lifts Easy Play past localStorage's 5 MB blocking JSON limit while gracefully
 * falling back to memory-only (no-op IDB) in private browsing or constrained TV WebViews.
 */

export interface CacheEnvelope<T = unknown> {
  at: number;
  ttl: number;
  staleMs: number;
  data: T;
}

interface StoredRecord {
  key: string;
  at: number;
  ttl: number;
  staleMs: number;
  data: unknown;
  touched: number;
}

const DB_NAME = 'easyplay_cache_v3';
const DB_VERSION = 1;
const STORE_NAME = 'kv';
const MAX_MEM_ENTRIES = 160;
const MAX_IDB_ENTRIES = 420;
const MAX_RECORD_AGE_MS = 7 * 24 * 3600 * 1000;

const memCache = new Map<string, CacheEnvelope>();
let dbPromise: Promise<IDBDatabase | null> | null = null;
let idbDisabled = false;
let hits = 0;
let misses = 0;
let writes = 0;
let pruneScheduled = false;

function hasIndexedDb(): boolean {
  if (idbDisabled || typeof window === 'undefined') return false;
  try {
    return typeof window.indexedDB !== 'undefined' && window.indexedDB !== null;
  } catch {
    idbDisabled = true;
    return false;
  }
}

function touchMem(key: string, entry: CacheEnvelope): void {
  if (memCache.has(key)) memCache.delete(key);
  memCache.set(key, entry);
  while (memCache.size > MAX_MEM_ENTRIES) {
    const oldest = memCache.keys().next().value as string | undefined;
    if (!oldest) break;
    memCache.delete(oldest);
  }
}

function openDb(): Promise<IDBDatabase | null> {
  if (!hasIndexedDb()) return Promise.resolve(null);
  if (dbPromise) return dbPromise;
  dbPromise = new Promise<IDBDatabase | null>((resolve) => {
    try {
      const req = window.indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        try {
          const db = req.result;
          if (!db.objectStoreNames.contains(STORE_NAME)) {
            const store = db.createObjectStore(STORE_NAME, { keyPath: 'key' });
            store.createIndex('touched', 'touched', { unique: false });
          }
        } catch {
          idbDisabled = true;
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => {
          try { db.close(); } catch { /* ignore */ }
          dbPromise = null;
        };
        resolve(db);
      };
      req.onerror = () => {
        idbDisabled = true;
        dbPromise = null;
        resolve(null);
      };
      req.onblocked = () => {
        resolve(null);
      };
    } catch {
      idbDisabled = true;
      dbPromise = null;
      resolve(null);
    }
  });
  return dbPromise;
}

function schedulePrune(): void {
  if (pruneScheduled || idbDisabled) return;
  pruneScheduled = true;
  window.setTimeout(() => {
    pruneScheduled = false;
    void pruneIdb();
  }, 5000);
}

async function pruneIdb(): Promise<void> {
  const db = await openDb();
  if (!db) return;
  try {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    const countReq = store.count();
    countReq.onsuccess = () => {
      const total = countReq.result || 0;
      const now = Date.now();
      const idx = store.index('touched');
      const toDrop = Math.max(0, total - MAX_IDB_ENTRIES);
      let dropped = 0;
      const curReq = idx.openCursor();
      curReq.onsuccess = () => {
        const cursor = curReq.result;
        if (!cursor) return;
        const rec = cursor.value as StoredRecord;
        const expired = now - (rec.at || 0) > Math.max(rec.staleMs || 0, MAX_RECORD_AGE_MS);
        if (dropped < toDrop || expired) {
          try { cursor.delete(); } catch { /* ignore */ }
          dropped += 1;
          cursor.continue();
        }
      };
    };
  } catch {
    /* ignore */
  }
}

/** Synchronous front-cache lookup (O(1)). */
export function idbGetSync<T = unknown>(key: string): CacheEnvelope<T> | null {
  const hit = memCache.get(key);
  if (!hit) {
    misses += 1;
    return null;
  }
  hits += 1;
  touchMem(key, hit);
  return hit as CacheEnvelope<T>;
}

/** Async lookup: checks memory LRU first, then IndexedDB and promotes hit into memory. */
export async function idbGet<T = unknown>(key: string): Promise<CacheEnvelope<T> | null> {
  const mem = memCache.get(key);
  if (mem) {
    hits += 1;
    touchMem(key, mem);
    return mem as CacheEnvelope<T>;
  }
  const db = await openDb();
  if (!db) {
    misses += 1;
    return null;
  }
  return new Promise<CacheEnvelope<T> | null>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(key);
      req.onsuccess = () => {
        const rec = req.result as StoredRecord | undefined;
        if (rec && typeof rec.at === 'number' && rec.data !== undefined) {
          const env: CacheEnvelope<T> = {
            at: rec.at,
            ttl: rec.ttl,
            staleMs: rec.staleMs,
            data: rec.data as T
          };
          hits += 1;
          touchMem(key, env);
          resolve(env);
        } else {
          misses += 1;
          resolve(null);
        }
      };
      req.onerror = () => {
        misses += 1;
        resolve(null);
      };
    } catch {
      misses += 1;
      resolve(null);
    }
  });
}

/** Stores in memory LRU synchronously and persists asynchronously to IndexedDB. */
export function idbSet(key: string, entry: CacheEnvelope): void {
  touchMem(key, entry);
  writes += 1;
  if (!hasIndexedDb()) return;
  void openDb().then((db) => {
    if (!db) return;
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const rec: StoredRecord = {
        key,
        at: entry.at,
        ttl: entry.ttl,
        staleMs: entry.staleMs,
        data: entry.data,
        touched: Date.now()
      };
      tx.objectStore(STORE_NAME).put(rec);
      if (writes % 24 === 0) schedulePrune();
    } catch {
      /* quota or structured-clone unavailable */
    }
  });
}

export function idbDelete(key: string): void {
  memCache.delete(key);
  if (!hasIndexedDb()) return;
  void openDb().then((db) => {
    if (!db) return;
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).delete(key);
    } catch {
      /* ignore */
    }
  });
}

export function idbClear(): void {
  memCache.clear();
  if (!hasIndexedDb()) return;
  void openDb().then((db) => {
    if (!db) return;
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).clear();
    } catch {
      /* ignore */
    }
  });
}

/**
 * Warms the in-memory front-cache on app startup with the most recently touched
 * IndexedDB records so synchronous `peekCache()` calls return immediately.
 */
export function idbWarmFrontCache(limit = 64): Promise<number> {
  if (!hasIndexedDb()) return Promise.resolve(0);
  return openDb().then((db) => {
    if (!db) return 0;
    return new Promise<number>((resolve) => {
      let loaded = 0;
      try {
        const tx = db.transaction(STORE_NAME, 'readonly');
        const idx = tx.objectStore(STORE_NAME).index('touched');
        const req = idx.openCursor(null, 'prev');
        const now = Date.now();
        req.onsuccess = () => {
          const cursor = req.result;
          if (!cursor || loaded >= limit) {
            resolve(loaded);
            return;
          }
          const rec = cursor.value as StoredRecord;
          if (rec && typeof rec.at === 'number' && rec.data !== undefined && now - rec.at < (rec.staleMs || MAX_RECORD_AGE_MS)) {
            if (!memCache.has(rec.key)) {
              touchMem(rec.key, { at: rec.at, ttl: rec.ttl, staleMs: rec.staleMs, data: rec.data });
            }
            loaded += 1;
          }
          cursor.continue();
        };
        req.onerror = () => resolve(loaded);
      } catch {
        resolve(loaded);
      }
    });
  });
}

export function idbStats(): { available: boolean; memCount: number; hits: number; misses: number; writes: number } {
  return {
    available: hasIndexedDb(),
    memCount: memCache.size,
    hits,
    misses,
    writes
  };
}
