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
  return !rec || typeof rec.at !== 'number' || !isFinite(rec.at) || now - rec.at > recordMaxAgeMs(rec);
}

function handleIdbError(err: unknown): void {
  const name = err && typeof err === 'object' ? String((err as { name?: unknown }).name || '') : '';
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
  if (name === 'InvalidStateError' || name === 'TransactionInactiveError' || name === 'UnknownError') dbPromise = null;
}

function preventAndReport(ev: Event, err: unknown): void {
  try { ev.preventDefault?.(); } catch { /* ignore */ }
  handleIdbError(err);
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
      timer = window.setTimeout(() => { dbPromise = null; finish(null); }, OPEN_TIMEOUT_MS);
      const req = window.indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        try {
          const db = req.result;
          if (!db.objectStoreNames.contains(STORE_NAME)) {
            db.createObjectStore(STORE_NAME, { keyPath: 'key' }).createIndex('touched', 'touched', { unique: false });
          }
        } catch (err) {
          handleIdbError(err);
          idbDisabled = true;
        }
      };
      req.onsuccess = () => {
        try {
          const db = req.result;
          db.onversionchange = () => { try { db.close(); } catch { /* ignore */ } dbPromise = null; };
          db.onclose = () => { dbPromise = null; };
          db.onerror = (ev) => preventAndReport(ev, (ev.target as { error?: unknown } | null)?.error);
          finish(db);
        } catch (err) {
          handleIdbError(err);
          dbPromise = null;
          finish(null);
        }
      };
      req.onerror = (ev) => { preventAndReport(ev, req.error); dbPromise = null; finish(null); };
      req.onblocked = () => { dbPromise = null; finish(null); };
    } catch (err) {
      handleIdbError(err);
      idbDisabled = true;
      dbPromise = null;
      finish(null);
    }
  });
  return dbPromise;
}

function openTx(db: IDBDatabase, mode: IDBTransactionMode, onFail?: () => void): { tx: IDBTransaction; store: IDBObjectStore } {
  const tx = db.transaction(STORE_NAME, mode);
  const fail = (ev: Event): void => { preventAndReport(ev, tx.error); onFail?.(); };
  tx.onerror = fail;
  tx.onabort = fail;
  return { tx, store: tx.objectStore(STORE_NAME) };
}

function fireAndForgetTx(fn: (store: IDBObjectStore) => void): void {
  if (!hasIndexedDb()) return;
  void openDb().then((db) => {
    if (!db) return;
    try {
      const { store } = openTx(db, 'readwrite');
      fn(store);
    } catch (err) {
      handleIdbError(err);
    }
  }).catch(() => undefined);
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
    const done = (): void => { if (!settled) { settled = true; resolve(); } };
    try {
      const { tx, store } = openTx(db, 'readwrite', done);
      tx.oncomplete = () => { if (aggressive) quotaFailures = 0; done(); };
      const countReq = store.count();
      countReq.onerror = (ev) => preventAndReport(ev, countReq.error);
      countReq.onsuccess = () => {
        try {
          const cap = aggressive ? Math.floor(MAX_IDB_ENTRIES / 2) : MAX_IDB_ENTRIES;
          let remainingToDrop = Math.max(0, (countReq.result || 0) - cap);
          const curReq = store.index('touched').openCursor();
          curReq.onerror = (ev) => preventAndReport(ev, curReq.error);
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
        } catch (err) { handleIdbError(err); }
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

export function idbGetSync<T = unknown>(key: string): CacheEnvelope<T> | null {
  const hit = memCache.get(key);
  if (!hit || isExpiredRecord(hit, Date.now())) {
    if (hit) memCache.delete(key);
    misses += 1;
    return null;
  }
  hits += 1;
  touchMem(key, hit);
  return hit as CacheEnvelope<T>;
}

export async function idbGet<T = unknown>(key: string): Promise<CacheEnvelope<T> | null> {
  const now = Date.now();
  const mem = memCache.get(key);
  if (mem) {
    if (!isExpiredRecord(mem, now)) { hits += 1; touchMem(key, mem); return mem as CacheEnvelope<T>; }
    memCache.delete(key);
  }
  const db = await openDb();
  if (!db) { misses += 1; return null; }
  return new Promise<CacheEnvelope<T> | null>((resolve) => {
    let settled = false;
    const done = (val: CacheEnvelope<T> | null): void => {
      if (!settled) { settled = true; if (!val) misses += 1; resolve(val); }
    };
    try {
      const { store } = openTx(db, 'readonly', () => done(null));
      const req = store.get(key);
      req.onsuccess = () => {
        const rec = req.result as StoredRecord | undefined;
        if (!rec || typeof rec.at !== 'number' || rec.data === undefined) return done(null);
        if (isExpiredRecord(rec, Date.now())) { schedulePrune(false); return done(null); }
        const env: CacheEnvelope<T> = { at: rec.at, ttl: rec.ttl, staleMs: rec.staleMs, data: rec.data as T };
        hits += 1;
        touchMem(key, env);
        done(env);
      };
      req.onerror = (ev) => { preventAndReport(ev, req.error); done(null); };
    } catch (err) {
      handleIdbError(err);
      done(null);
    }
  });
}

export function idbSet(key: string, entry: CacheEnvelope): void {
  touchMem(key, entry);
  writes += 1;
  fireAndForgetTx((store) => {
    const rec: StoredRecord = { key, at: entry.at, ttl: entry.ttl, staleMs: entry.staleMs, data: entry.data, touched: Date.now() };
    const putReq = store.put(rec);
    putReq.onerror = (ev) => preventAndReport(ev, putReq.error);
    if (writes % 16 === 0 || Date.now() - lastPruneAt >= PRUNE_INTERVAL_MS) schedulePrune(false);
  });
}

export function idbDelete(key: string): void {
  memCache.delete(key);
  fireAndForgetTx((store) => { store.delete(key); });
}

export function idbClear(): void {
  memCache.clear();
  fireAndForgetTx((store) => { store.clear(); });
}

export function idbDeleteByPrefix(prefixes: string[]): void {
  if (!prefixes.length) return;
  memCache.forEach((_v, k) => {
    if (prefixes.some((p) => k.startsWith(p))) memCache.delete(k);
  });
  fireAndForgetTx((store) => {
    const req = store.openCursor();
    req.onsuccess = () => {
      const cursor = req.result;
      if (!cursor) return;
      const k = String(cursor.key ?? '');
      if (prefixes.some((p) => k.startsWith(p))) try { cursor.delete(); } catch { /* ignore */ }
      try { cursor.continue(); } catch { /* ignore */ }
    };
    req.onerror = (ev) => preventAndReport(ev, req.error);
  });
}

export function idbWarmFrontCache(limit = 64): Promise<number> {
  if (!hasIndexedDb()) return Promise.resolve(0);
  return openDb().then((db) => {
    if (!db) return 0;
    return new Promise<number>((resolve) => {
      let loaded = 0, sawExpired = false, settled = false;
      const done = (): void => {
        if (settled) return;
        settled = true;
        if (sawExpired || Date.now() - lastPruneAt >= PRUNE_INTERVAL_MS) schedulePrune(false);
        resolve(loaded);
      };
      try {
        const { store } = openTx(db, 'readonly', done);
        const req = store.index('touched').openCursor(null, 'prev');
        const now = Date.now();
        req.onsuccess = () => {
          const cursor = req.result;
          if (!cursor || loaded >= limit) return done();
          const rec = cursor.value as StoredRecord | undefined;
          if (rec && typeof rec.at === 'number' && rec.data !== undefined && !isExpiredRecord(rec, now)) {
            if (!memCache.has(rec.key)) touchMem(rec.key, { at: rec.at, ttl: rec.ttl, staleMs: rec.staleMs, data: rec.data });
            loaded += 1;
          } else {
            sawExpired = true;
          }
          try { cursor.continue(); } catch { done(); }
        };
        req.onerror = (ev) => { preventAndReport(ev, req.error); done(); };
      } catch (err) {
        handleIdbError(err);
        done();
      }
    });
  }).catch(() => 0);
}

export function idbStats(): { available: boolean; memCount: number; hits: number; misses: number; writes: number } {
  return { available: hasIndexedDb(), memCount: memCache.size, hits, misses, writes };
}
