/**
 * Ultra-lightweight ES2017 IndexedDB persistent cache with an in-memory LRU front-cache.
 * Lifts easyPLAY past localStorage's 5 MB blocking JSON limit while gracefully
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
const PRUNE_INTERVAL_MS = 10 * 60 * 1000;
const OPEN_TIMEOUT_MS = 4000;

const memCache = new Map<string, CacheEnvelope>();
let dbPromise: Promise<IDBDatabase | null> | null = null;
let idbDisabled = false;
let quotaFailures = 0;
let lastPruneAt = 0;
let hits = 0;
let misses = 0;
let writes = 0;
let pruneScheduled = false;
let pruneAggressivePending = false;

function recordMaxAgeMs(rec: { ttl?: number; staleMs?: number }): number {
  const ttl = typeof rec.ttl === 'number' && isFinite(rec.ttl) && rec.ttl > 0 ? rec.ttl : 0;
  const stale = typeof rec.staleMs === 'number' && isFinite(rec.staleMs) && rec.staleMs > 0 ? rec.staleMs : 0;
  const effective = Math.max(ttl, stale);
  return effective > 0 ? Math.min(effective, MAX_RECORD_AGE_MS) : MAX_RECORD_AGE_MS;
}

function isExpiredRecord(rec: { at?: number; ttl?: number; staleMs?: number } | null | undefined, now: number): boolean {
  if (!rec || typeof rec.at !== 'number' || !isFinite(rec.at)) return true;
  return now - rec.at > recordMaxAgeMs(rec);
}

function errorName(err: unknown): string {
  if (!err || typeof err !== 'object') return '';
  return String((err as { name?: unknown }).name || '');
}

function handleIdbError(err: unknown): void {
  const name = errorName(err);
  if (name === 'SecurityError' || name === 'NotAllowedError' || name === 'VersionError') {
    idbDisabled = true;
    dbPromise = null;
    return;
  }
  if (name === 'QuotaExceededError' || name === 'NS_ERROR_DOM_QUOTA_REACHED') {
    quotaFailures += 1;
    if (quotaFailures >= 3) {
      idbDisabled = true;
      dbPromise = null;
    } else {
      schedulePrune(true);
    }
    return;
  }
  if (name === 'InvalidStateError' || name === 'TransactionInactiveError' || name === 'UnknownError') {
    dbPromise = null;
  }
}

function hasIndexedDb(): boolean {
  if (idbDisabled || typeof window === 'undefined') return false;
  try {
    return typeof window.indexedDB !== 'undefined' && window.indexedDB !== null;
  } catch (err) {
    handleIdbError(err);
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

function pruneMem(now = Date.now()): void {
  memCache.forEach((entry, k) => {
    if (isExpiredRecord(entry, now)) memCache.delete(k);
  });
}

function openDb(): Promise<IDBDatabase | null> {
  if (!hasIndexedDb()) return Promise.resolve(null);
  if (dbPromise) return dbPromise;
  dbPromise = new Promise<IDBDatabase | null>((resolve) => {
    let settled = false;
    let timer = 0;
    const finish = (db: IDBDatabase | null): void => {
      if (settled) return;
      settled = true;
      if (timer) window.clearTimeout(timer);
      resolve(db);
    };
    try {
      timer = window.setTimeout(() => {
        dbPromise = null;
        finish(null);
      }, OPEN_TIMEOUT_MS);
      const req = window.indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        try {
          const db = req.result;
          if (!db.objectStoreNames.contains(STORE_NAME)) {
            const store = db.createObjectStore(STORE_NAME, { keyPath: 'key' });
            store.createIndex('touched', 'touched', { unique: false });
          }
        } catch (err) {
          handleIdbError(err);
          idbDisabled = true;
        }
      };
      req.onsuccess = () => {
        try {
          const db = req.result;
          db.onversionchange = () => {
            try { db.close(); } catch { /* ignore */ }
            dbPromise = null;
          };
          db.onclose = () => {
            dbPromise = null;
          };
          db.onerror = (ev) => {
            try { (ev as Event).preventDefault?.(); } catch { /* ignore */ }
            handleIdbError((ev.target as { error?: unknown } | null)?.error);
          };
          finish(db);
        } catch (err) {
          handleIdbError(err);
          dbPromise = null;
          finish(null);
        }
      };
      req.onerror = (ev) => {
        try { (ev as Event).preventDefault?.(); } catch { /* ignore */ }
        handleIdbError(req.error);
        dbPromise = null;
        finish(null);
      };
      req.onblocked = () => {
        dbPromise = null;
        finish(null);
      };
    } catch (err) {
      handleIdbError(err);
      idbDisabled = true;
      dbPromise = null;
      finish(null);
    }
  });
  return dbPromise;
}

function schedulePrune(aggressive = false): void {
  if (idbDisabled || typeof window === 'undefined') return;
  if (aggressive) pruneAggressivePending = true;
  if (pruneScheduled) return;
  pruneScheduled = true;
  window.setTimeout(() => {
    pruneScheduled = false;
    const isAggr = pruneAggressivePending;
    pruneAggressivePending = false;
    void pruneIdb(isAggr);
  }, aggressive ? 300 : 4000);
}

async function pruneIdb(aggressive = false): Promise<void> {
  const now = Date.now();
  lastPruneAt = now;
  pruneMem(now);
  const db = await openDb();
  if (!db) return;
  return new Promise<void>((resolve) => {
    let settled = false;
    const done = (): void => {
      if (!settled) { settled = true; resolve(); }
    };
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.oncomplete = () => {
        if (aggressive) quotaFailures = 0;
        done();
      };
      tx.onerror = (ev) => {
        try { (ev as Event).preventDefault?.(); } catch { /* ignore */ }
        handleIdbError(tx.error);
        done();
      };
      tx.onabort = (ev) => {
        try { (ev as Event).preventDefault?.(); } catch { /* ignore */ }
        handleIdbError(tx.error);
        done();
      };
      const store = tx.objectStore(STORE_NAME);
      const countReq = store.count();
      countReq.onerror = (ev) => {
        try { (ev as Event).preventDefault?.(); } catch { /* ignore */ }
        handleIdbError(countReq.error);
      };
      countReq.onsuccess = () => {
        try {
          const total = countReq.result || 0;
          const cap = aggressive ? Math.floor(MAX_IDB_ENTRIES / 2) : MAX_IDB_ENTRIES;
          let remainingToDrop = Math.max(0, total - cap);
          const idx = store.index('touched');
          const curReq = idx.openCursor();
          curReq.onerror = (ev) => {
            try { (ev as Event).preventDefault?.(); } catch { /* ignore */ }
            handleIdbError(curReq.error);
          };
          curReq.onsuccess = () => {
            const cursor = curReq.result;
            if (!cursor) return;
            const rec = cursor.value as StoredRecord | undefined;
            const expired = isExpiredRecord(rec, now);
            if (expired || remainingToDrop > 0) {
              try { cursor.delete(); } catch { /* ignore */ }
              if (rec?.key && expired) memCache.delete(rec.key);
              if (remainingToDrop > 0) remainingToDrop -= 1;
            }
            try { cursor.continue(); } catch { /* ignore */ }
          };
        } catch (err) {
          handleIdbError(err);
        }
      };
    } catch (err) {
      handleIdbError(err);
      done();
    }
  });
}

export function idbPrune(aggressive = false): Promise<void> {
  return pruneIdb(aggressive);
}

/** Synchronous front-cache lookup (O(1)). */
export function idbGetSync<T = unknown>(key: string): CacheEnvelope<T> | null {
  const hit = memCache.get(key);
  if (!hit) {
    misses += 1;
    return null;
  }
  if (isExpiredRecord(hit, Date.now())) {
    memCache.delete(key);
    misses += 1;
    return null;
  }
  hits += 1;
  touchMem(key, hit);
  return hit as CacheEnvelope<T>;
}

/** Async lookup: checks memory LRU first, then IndexedDB and promotes hit into memory. */
export async function idbGet<T = unknown>(key: string): Promise<CacheEnvelope<T> | null> {
  const now = Date.now();
  const mem = memCache.get(key);
  if (mem) {
    if (isExpiredRecord(mem, now)) {
      memCache.delete(key);
    } else {
      hits += 1;
      touchMem(key, mem);
      return mem as CacheEnvelope<T>;
    }
  }
  const db = await openDb();
  if (!db) {
    misses += 1;
    return null;
  }
  return new Promise<CacheEnvelope<T> | null>((resolve) => {
    let settled = false;
    const done = (val: CacheEnvelope<T> | null): void => {
      if (!settled) { settled = true; resolve(val); }
    };
    try {
      const tx = db.transaction(STORE_NAME, 'readonly');
      tx.onerror = (ev) => {
        try { (ev as Event).preventDefault?.(); } catch { /* ignore */ }
        handleIdbError(tx.error);
        misses += 1;
        done(null);
      };
      tx.onabort = (ev) => {
        try { (ev as Event).preventDefault?.(); } catch { /* ignore */ }
        handleIdbError(tx.error);
        misses += 1;
        done(null);
      };
      const req = tx.objectStore(STORE_NAME).get(key);
      req.onsuccess = () => {
        const rec = req.result as StoredRecord | undefined;
        if (rec && typeof rec.at === 'number' && rec.data !== undefined) {
          if (isExpiredRecord(rec, Date.now())) {
            misses += 1;
            schedulePrune(false);
            done(null);
            return;
          }
          const env: CacheEnvelope<T> = {
            at: rec.at,
            ttl: rec.ttl,
            staleMs: rec.staleMs,
            data: rec.data as T
          };
          hits += 1;
          touchMem(key, env);
          done(env);
        } else {
          misses += 1;
          done(null);
        }
      };
      req.onerror = (ev) => {
        try { (ev as Event).preventDefault?.(); } catch { /* ignore */ }
        handleIdbError(req.error);
        misses += 1;
        done(null);
      };
    } catch (err) {
      handleIdbError(err);
      misses += 1;
      done(null);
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
      tx.onerror = (ev) => {
        try { (ev as Event).preventDefault?.(); } catch { /* ignore */ }
        handleIdbError(tx.error);
      };
      tx.onabort = (ev) => {
        try { (ev as Event).preventDefault?.(); } catch { /* ignore */ }
        handleIdbError(tx.error);
      };
      const rec: StoredRecord = {
        key,
        at: entry.at,
        ttl: entry.ttl,
        staleMs: entry.staleMs,
        data: entry.data,
        touched: Date.now()
      };
      const putReq = tx.objectStore(STORE_NAME).put(rec);
      putReq.onerror = (ev) => {
        try { (ev as Event).preventDefault?.(); } catch { /* ignore */ }
        handleIdbError(putReq.error);
      };
      const now = Date.now();
      if (writes % 16 === 0 || now - lastPruneAt >= PRUNE_INTERVAL_MS) schedulePrune(false);
    } catch (err) {
      handleIdbError(err);
    }
  }).catch(() => undefined);
}

export function idbDelete(key: string): void {
  memCache.delete(key);
  if (!hasIndexedDb()) return;
  void openDb().then((db) => {
    if (!db) return;
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.onerror = (ev) => {
        try { (ev as Event).preventDefault?.(); } catch { /* ignore */ }
        handleIdbError(tx.error);
      };
      tx.onabort = (ev) => {
        try { (ev as Event).preventDefault?.(); } catch { /* ignore */ }
        handleIdbError(tx.error);
      };
      tx.objectStore(STORE_NAME).delete(key);
    } catch (err) {
      handleIdbError(err);
    }
  }).catch(() => undefined);
}

export function idbClear(): void {
  memCache.clear();
  if (!hasIndexedDb()) return;
  void openDb().then((db) => {
    if (!db) return;
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.onerror = (ev) => {
        try { (ev as Event).preventDefault?.(); } catch { /* ignore */ }
        handleIdbError(tx.error);
      };
      tx.onabort = (ev) => {
        try { (ev as Event).preventDefault?.(); } catch { /* ignore */ }
        handleIdbError(tx.error);
      };
      tx.objectStore(STORE_NAME).clear();
    } catch (err) {
      handleIdbError(err);
    }
  }).catch(() => undefined);
}

export function idbDeleteByPrefix(prefixes: string[]): void {
  if (!prefixes.length) return;
  const memKeys = Array.from(memCache.keys());
  for (let i = 0; i < memKeys.length; i++) {
    const k = memKeys[i];
    for (let j = 0; j < prefixes.length; j++) {
      if (k.startsWith(prefixes[j])) {
        memCache.delete(k);
        break;
      }
    }
  }
  if (!hasIndexedDb()) return;
  void openDb().then((db) => {
    if (!db) return;
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.onerror = (ev) => {
        try { (ev as Event).preventDefault?.(); } catch { /* ignore */ }
        handleIdbError(tx.error);
      };
      tx.onabort = (ev) => {
        try { (ev as Event).preventDefault?.(); } catch { /* ignore */ }
        handleIdbError(tx.error);
      };
      const req = tx.objectStore(STORE_NAME).openCursor();
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) return;
        const k = String(cursor.key ?? '');
        for (let j = 0; j < prefixes.length; j++) {
          if (k.startsWith(prefixes[j])) {
            try { cursor.delete(); } catch { /* ignore */ }
            break;
          }
        }
        try { cursor.continue(); } catch { /* ignore */ }
      };
      req.onerror = (ev) => {
        try { (ev as Event).preventDefault?.(); } catch { /* ignore */ }
        handleIdbError(req.error);
      };
    } catch (err) {
      handleIdbError(err);
    }
  }).catch(() => undefined);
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
      let sawExpired = false;
      let settled = false;
      const done = (): void => {
        if (settled) return;
        settled = true;
        if (sawExpired || Date.now() - lastPruneAt >= PRUNE_INTERVAL_MS) {
          schedulePrune(false);
        }
        resolve(loaded);
      };
      try {
        const tx = db.transaction(STORE_NAME, 'readonly');
        tx.onerror = (ev) => {
          try { (ev as Event).preventDefault?.(); } catch { /* ignore */ }
          handleIdbError(tx.error);
          done();
        };
        tx.onabort = (ev) => {
          try { (ev as Event).preventDefault?.(); } catch { /* ignore */ }
          handleIdbError(tx.error);
          done();
        };
        const idx = tx.objectStore(STORE_NAME).index('touched');
        const req = idx.openCursor(null, 'prev');
        const now = Date.now();
        req.onsuccess = () => {
          const cursor = req.result;
          if (!cursor || loaded >= limit) {
            done();
            return;
          }
          const rec = cursor.value as StoredRecord | undefined;
          if (rec && typeof rec.at === 'number' && rec.data !== undefined && !isExpiredRecord(rec, now)) {
            if (!memCache.has(rec.key)) {
              touchMem(rec.key, { at: rec.at, ttl: rec.ttl, staleMs: rec.staleMs, data: rec.data });
            }
            loaded += 1;
          } else {
            sawExpired = true;
          }
          try { cursor.continue(); } catch { done(); }
        };
        req.onerror = (ev) => {
          try { (ev as Event).preventDefault?.(); } catch { /* ignore */ }
          handleIdbError(req.error);
          done();
        };
      } catch (err) {
        handleIdbError(err);
        done();
      }
    });
  }).catch(() => 0);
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
