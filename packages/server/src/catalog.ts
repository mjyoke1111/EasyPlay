import * as fs from 'node:fs';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import type { CatalogTitle, SkipPart, DeeplinkSite, Brand } from '@easyplay/core';
import {
  siteStem, cleanHost, MOVIE_GENRES, TV_GENRES, cinemetaExtra,
  languagesForCountry, platformsForCountry, parseCinemetaMeta, parseCinemetaList,
  parseTmdbAddonList, parseBrandTitle, parseIntroDb, parseAniSkip, rankDeeplinks,
  BUNDLED_FALLBACK_DEEPLINKS, DEEPLINK_MIRRORS, COLLECTION_MIRRORS,
  LANGUAGE_BASE_MIRRORS, BRAND_BASE_MIRRORS
} from '@easyplay/core';
import { fetchBuffer, type Dispatcher, type Logger } from './util';
import { AioService, AIO_ROW_PREFIX, parseAioList } from './aio';
import { getNativeAddon } from './native';

export { languagesForCountry, platformsForCountry, rankDeeplinks };

const CINEMETA = 'https://v3-cinemeta.strem.io';
const KITSU = 'https://anime-kitsu.strem.fun';
const TMDB_ADDON = 'https://tmdb.elfhosted.com';
const PLATFORMS = 'https://7a82163c306e-stremio-netflix-catalog-addon.baby-beamup.club';
const ARM = 'https://arm.haglund.dev/api/v2/imdb?id=';
const INTRO_DB = 'https://api.theintrodb.org/v2/media?tmdb_id=';
const ANISKIP = 'https://api.aniskip.com/v2/skip-times/';
const OMDB = 'https://www.omdbapi.com/';

const TTL = 6 * 3600 * 1000;
const STALE_TTL = 24 * 3600 * 1000;
const MEMO_MS = 15 * 60000;
const FAILURE_COOLDOWN_MS = 60 * 1000;
const MAX_MEMO = 256;
const MAX_MEMO_BYTES = 32 * 1024 * 1024;
const MAX_MEMO_SINGLE_BYTES = 4 * 1024 * 1024;
const MAX_FAILED = 256;
const MAX_PARSED_CACHE = 64;
const BRAND_PLATFORMS = new Set(['kids', 'studios']);
let catalogTmpSeq = 0;

// Zero-leak WeakMap of pre-normalized lowercase title keys for instant repeated title search
const normalizedTitleKeys = new WeakMap<CatalogTitle, string>();

// Bounded LRU of persistent off-V8-heap Rust search corpora (v3.2): load once per corpus fingerprint, query in <0.1 ms
const MAX_NATIVE_SEARCH_CORPORA = 16;
const loadedNativeCorpora = new Map<string, { corpusId: string; count: number }>();
const titleArrayFingerprintCache = new WeakMap<CatalogTitle[], { fp: string; len: number; sampleCheck: number }>();
let nativeCorpusSeq = 0;

function fnv1aMixStr(h: number, s: string): number {
  let out = h;
  for (let i = 0; i < s.length; i++) {
    out = Math.imul(out ^ s.charCodeAt(i), 16777619) >>> 0;
  }
  return out;
}

function quickSampleCheck(titles: CatalogTitle[]): number {
  const n = titles.length;
  let h = (2166136261 ^ n) >>> 0;
  const samples = 32;
  for (let s = 0; s < samples; s++) {
    const idx = s === samples - 1 ? n - 1 : Math.floor((s * n) / samples);
    const t = titles[idx];
    const name = t?.name ?? '';
    h = fnv1aMixStr(Math.imul(h ^ idx, 16777619) >>> 0, name);
  }
  return h;
}

function fingerprintCatalogTitles(titles: CatalogTitle[]): string {
  const n = titles.length;
  if (n > 512) {
    const sampleCheck = quickSampleCheck(titles);
    const cached = titleArrayFingerprintCache.get(titles);
    if (cached && cached.len === n && cached.sampleCheck === sampleCheck) {
      return cached.fp;
    }
    let h1 = (2166136261 ^ n) >>> 0;
    let h2 = (0x811c9dc5 ^ Math.imul(n, 2654435761)) >>> 0;
    for (let i = 0; i < n; i++) {
      const name = titles[i]?.name ?? '';
      const len = name.length;
      h1 = Math.imul(h1 ^ len, 16777619) >>> 0;
      h2 = Math.imul(h2 ^ (len + i), 2246822519) >>> 0;
      if (len <= 16) {
        for (let j = 0; j < len; j++) {
          const c = name.charCodeAt(j);
          h1 = Math.imul(h1 ^ c, 16777619) >>> 0;
          h2 = Math.imul(h2 ^ ((c << 3) ^ j), 2246822519) >>> 0;
        }
      } else {
        const step = Math.max(1, len >> 3);
        for (let j = 0; j < len; j += step) {
          const c = name.charCodeAt(j);
          h1 = Math.imul(h1 ^ c, 16777619) >>> 0;
          h2 = Math.imul(h2 ^ ((c << 3) ^ j), 2246822519) >>> 0;
        }
        const last = name.charCodeAt(len - 1);
        h1 = Math.imul(h1 ^ last, 16777619) >>> 0;
        h2 = Math.imul(h2 ^ last, 2246822519) >>> 0;
      }
    }
    const fp = `${n}:${h1.toString(36)}:${h2.toString(36)}`;
    titleArrayFingerprintCache.set(titles, { fp, len: n, sampleCheck });
    return fp;
  }

  let h1 = (2166136261 ^ n) >>> 0;
  let h2 = (0x811c9dc5 ^ Math.imul(n, 2654435761)) >>> 0;
  for (let i = 0; i < n; i++) {
    const name = titles[i]?.name ?? '';
    h1 = Math.imul(h1 ^ name.length, 16777619) >>> 0;
    h2 = Math.imul(h2 ^ (name.length + i), 2246822519) >>> 0;
    for (let j = 0; j < name.length; j++) {
      const c = name.charCodeAt(j);
      h1 = Math.imul(h1 ^ c, 16777619) >>> 0;
      h2 = Math.imul(h2 ^ ((c << 5) ^ j), 2246822519) >>> 0;
    }
  }
  return `${n}:${h1.toString(36)}:${h2.toString(36)}`;
}

/** Release all cached persistent off-heap catalog search corpora from the native addon. */
export function clearCatalogSearchCorpora(): void {
  const clearFn = getNativeAddon()?.clearSearchCorpusNative;
  if (typeof clearFn === 'function') {
    for (const entry of loadedNativeCorpora.values()) {
      try {
        clearFn(entry.corpusId);
      } catch { /* ignore native cleanup failure */ }
    }
  }
  loadedNativeCorpora.clear();
}

function normalizeTitleKey(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ');
}

function getNormalizedTitleKey(title: CatalogTitle): string {
  let key = normalizedTitleKeys.get(title);
  if (key === undefined) {
    key = normalizeTitleKey(title.name || '');
    normalizedTitleKeys.set(title, key);
  }
  return key;
}

const UNRESOLVED_PLACEHOLDER_RE = /\{[^}]+\}/;

function isTitleWordSep(code: number): boolean {
  return (
    code <= 47 ||
    (code >= 58 && code <= 64) ||
    (code >= 91 && code <= 96) ||
    (code >= 123 && code <= 126)
  );
}

function findWordBoundaryPos(hay: string, needle: string): number {
  if (!needle) return 0;
  let from = 0;
  while (from <= hay.length - needle.length) {
    const pos = hay.indexOf(needle, from);
    if (pos === -1) return -1;
    if (pos === 0 || isTitleWordSep(hay.charCodeAt(pos - 1))) return pos;
    from = pos + 1;
  }
  return -1;
}

function scoreTokenJs(key: string, tok: string): { score: number; pos: number } | null {
  const tlen = tok.length;
  if (!tlen) return { score: 0, pos: 0 };
  if (key.length < tlen) return null;
  if (key.startsWith(tok)) {
    const whole = key.length === tlen || isTitleWordSep(key.charCodeAt(tlen));
    return { score: whole ? 150 : 120, pos: 0 };
  }
  const wbPos = findWordBoundaryPos(key, tok);
  if (wbPos !== -1) {
    const whole = wbPos + tlen === key.length || isTitleWordSep(key.charCodeAt(wbPos + tlen));
    return { score: (whole ? 120 : 100) - Math.min(60, wbPos) * 0.25, pos: wbPos };
  }
  const subPos = key.indexOf(tok);
  if (subPos !== -1) {
    return { score: 70 - Math.min(60, subPos) * 0.25, pos: subPos };
  }
  // Subsequence fuzzy fallback (mirrors Rust search.rs score_subsequence_ascii)
  let firstPos = 0;
  let prevIdx = -1;
  let consecutive = 0;
  let boundaryHits = 0;
  let gaps = 0;
  let kStart = 0;
  for (let ti = 0; ti < tlen; ti++) {
    const tc = tok.charCodeAt(ti);
    let found = -1;
    for (let ki = kStart; ki < key.length; ki++) {
      if (key.charCodeAt(ki) === tc) {
        found = ki;
        break;
      }
    }
    if (found === -1) return null;
    if (ti === 0) firstPos = found;
    else if (found === prevIdx + 1) consecutive += 1;
    else gaps += found - prevIdx - 1;
    if (found === 0 || isTitleWordSep(key.charCodeAt(found - 1))) boundaryHits += 1;
    prevIdx = found;
    kStart = found + 1;
  }
  const raw = 20 + consecutive * 8 + boundaryHits * 10 - Math.min(40, gaps) * 0.5;
  return { score: Math.max(5, Math.min(55, raw)), pos: firstPos };
}

function scoreNormalizedTitleJs(qNorm: string, key: string): number {
  if (!key || !qNorm) return 0;
  const tokens = qNorm.indexOf(' ') === -1 ? [qNorm] : qNorm.split(' ').filter(Boolean);
  if (!tokens.length) return 0;

  let tokenSum = 0;
  let prevPos = -1;
  let inOrder = true;
  for (let i = 0; i < tokens.length; i++) {
    const hit = scoreTokenJs(key, tokens[i]);
    if (!hit) return 0;
    tokenSum += hit.score;
    if (prevPos !== -1 && hit.pos < prevPos) inOrder = false;
    prevPos = hit.pos;
  }

  let fullBonus = 0;
  if (key === qNorm) {
    fullBonus = 1000;
  } else if (key.startsWith(qNorm)) {
    fullBonus = 500;
  } else {
    const wbPos = findWordBoundaryPos(key, qNorm);
    if (wbPos !== -1) {
      fullBonus = 350 - Math.min(80, wbPos) * 0.5;
    } else {
      const subPos = key.indexOf(qNorm);
      if (subPos !== -1) fullBonus = 250 - Math.min(80, subPos) * 0.5;
    }
  }

  const orderBonus = tokens.length > 1 && inOrder ? 15 : 0;
  const conciseBonus = 20 / (1 + Math.max(0, key.length - qNorm.length) * 0.05);
  return fullBonus + tokenSum + orderBonus + conciseBonus;
}

export function scoreTitleMatchJs(qNorm: string, key: string): number {
  return scoreNormalizedTitleJs(normalizeTitleKey(qNorm), normalizeTitleKey(key));
}

/** Fast catalog title search & ranking using persistent v3.2 Rust off-heap search corpus (or v3.1 batch / pre-normalized JS fallback). */
export function searchCatalogTitles(titles: CatalogTitle[], query: string, limit = 50): CatalogTitle[] {
  const qNorm = normalizeTitleKey(query);
  const cap = Math.max(1, Math.min(500, Math.floor(limit) || 50));
  if (!qNorm || !titles.length) return titles.slice(0, cap);

  let keys: string[] | null = null;
  const ensureKeys = (): string[] => {
    if (!keys) {
      keys = new Array<string>(titles.length);
      for (let i = 0; i < titles.length; i++) keys[i] = getNormalizedTitleKey(titles[i]);
    }
    return keys;
  };

  const native = getNativeAddon();
  if (typeof native?.loadSearchCorpusNative === 'function' && typeof native?.querySearchCorpusNative === 'function') {
    try {
      const fp = fingerprintCatalogTitles(titles);
      let entry = loadedNativeCorpora.get(fp);
      if (entry && entry.count === titles.length) {
        loadedNativeCorpora.delete(fp);
        loadedNativeCorpora.set(fp, entry);
      } else {
        const list = ensureKeys();
        if (loadedNativeCorpora.size >= MAX_NATIVE_SEARCH_CORPORA) {
          const oldestKey = loadedNativeCorpora.keys().next().value;
          if (oldestKey !== undefined) {
            const oldest = loadedNativeCorpora.get(oldestKey);
            loadedNativeCorpora.delete(oldestKey);
            if (oldest) native.clearSearchCorpusNative?.(oldest.corpusId);
          }
        }
        const corpusId = `catalog:${++nativeCorpusSeq}`;
        const loaded = native.loadSearchCorpusNative(corpusId, JSON.stringify(list));
        if (loaded === list.length) {
          entry = { corpusId, count: loaded };
          loadedNativeCorpora.set(fp, entry);
        } else {
          native.clearSearchCorpusNative?.(corpusId);
          entry = undefined;
        }
      }
      if (entry) {
        const scored = native.querySearchCorpusNative(entry.corpusId, qNorm, cap);
        if (Array.isArray(scored)) {
          const out: CatalogTitle[] = [];
          for (const hit of scored) {
            if (hit && hit.score > 0 && hit.index >= 0 && hit.index < titles.length) {
              out.push(titles[hit.index]);
              if (out.length >= cap) break;
            }
          }
          return out;
        }
      }
    } catch { /* fall back to batch native or JS scorer */ }
  }

  const keyList = ensureKeys();
  if (typeof native?.fuzzyScoreBatchNative === 'function') {
    try {
      const scored = native.fuzzyScoreBatchNative(qNorm, keyList, cap);
      if (Array.isArray(scored)) {
        const out: CatalogTitle[] = [];
        for (const hit of scored) {
          if (hit && hit.score > 0 && hit.index >= 0 && hit.index < titles.length) {
            out.push(titles[hit.index]);
            if (out.length >= cap) break;
          }
        }
        return out;
      }
    } catch { /* fall back to JS scorer */ }
  }

  const hits: Array<{ idx: number; score: number }> = [];
  for (let i = 0; i < keyList.length; i++) {
    const score = scoreNormalizedTitleJs(qNorm, keyList[i]);
    if (score > 0) hits.push({ idx: i, score });
  }
  hits.sort((a, b) => b.score - a.score || a.idx - b.idx);
  const n = Math.min(cap, hits.length);
  const out = new Array<CatalogTitle>(n);
  for (let i = 0; i < n; i++) out[i] = titles[hits[i].idx];
  return out;
}

export const GENRES = [
  'Action', 'Adventure', 'Animation', 'Biography', 'Comedy', 'Crime', 'Documentary', 'Drama', 'Family',
  'Fantasy', 'History', 'Horror', 'Mystery', 'Romance', 'Sci-Fi', 'Sport', 'Thriller', 'War', 'Western'
];

function setBounded<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  if (map.has(key)) map.delete(key);
  else if (map.size >= max) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

function platformPath(type: string, id: string): string {
  const cfg = Buffer.from(`${id}::US:0:0:0:`, 'utf8').toString('base64');
  return `${PLATFORMS}/${cfg.replace(/=/g, '%3D').replace(/\+/g, '%2B').replace(/\//g, '%2F')}/catalog/${type}/${id}.json`;
}

export function parseOmdb(text: string | null): { rt?: string; metascore?: string; rated?: string } {
  if (!text) return {};
  try {
    const o = JSON.parse(text) as Record<string, unknown>;
    if (String(o.Response ?? '').toLowerCase() === 'false') return {};
    const ratings = Array.isArray(o.Ratings) ? (o.Ratings as Array<Record<string, unknown>>) : [];
    const rtRow = ratings.find((r) => /rotten\s*tomatoes/i.test(String(r.Source ?? '')));
    const clean = (v: unknown): string | undefined => {
      const s = String(v ?? '').trim();
      return !s || s === 'N/A' ? undefined : s;
    };
    return { rt: clean(rtRow?.Value), metascore: clean(o.Metascore), rated: clean(o.Rated) };
  } catch {
    return {};
  }
}

function animeOffsets(extra: string): number[] {
  const skip = Number(/skip=(\d+)/.exec(extra)?.[1] ?? 0);
  return [skip, skip + 20, skip + 40];
}

export class CatalogService {
  private readonly cacheDir: string;
  private memo = new Map<string, { at: number; value: string; bytes: number }>();
  private memoBytes = 0;
  private memoWrites = 0;
  private parsedCache = new Map<string, { at: number; value: unknown }>();
  private metaCache = new Map<string, { at: number; value: CatalogTitle }>();
  private metaInflight = new Map<string, Promise<CatalogTitle | null>>();
  private searchCache = new Map<string, { at: number; value: CatalogTitle[] }>();
  private searchInflight = new Map<string, Promise<CatalogTitle[] | null>>();
  private inflight = new Map<string, Promise<string | null>>();
  private refreshing = new Set<string>();
  private failedAt = new Map<string, number>();
  private deeplinks: Record<string, { movie?: string; tv?: string; episode?: string; anime?: string; stable?: boolean; cloudflare?: boolean }> | null = null;
  private deeplinksAt = 0;
  private deeplinksInflight: Promise<Record<string, { movie?: string; tv?: string; episode?: string; anime?: string; stable?: boolean; cloudflare?: boolean }>> | null = null;
  private lateHostsList: string[] = [];
  private liveHostsCache = new Set<string>();
  private sitesMetaCache = new Map<string, { stable?: boolean; has4k?: boolean }>();
  private sitesMetaAt = 0;
  private sitesMetaInflight: Promise<void> | null = null;
  public readonly aio: AioService;

  constructor(
    dataDir: string,
    private readonly dispatcher: Dispatcher,
    private readonly log: Logger,
    private readonly omdbKey: () => string | undefined = () => undefined,
    private readonly aioUrl: () => string | undefined = () => undefined,
    private readonly deeplinkUrls: () => string[] = () => [],
    private readonly siteListUrls: () => string[] = () => [],
    private readonly serviceOpts?: { allowLoopback?: boolean }
  ) {
    this.cacheDir = path.join(dataDir, 'catalog');
    fs.mkdirSync(this.cacheDir, { recursive: true });
    this.aio = new AioService(this.aioUrl, (url, keep, opts) => this.get(url, keep, false, opts));
  }

  setSitesCatalog(rows: Record<string, Array<{ url?: string; pick?: boolean; stable?: boolean; tags?: string[] }>>): void {
    const liveOnly = new Set<string>();
    const general = new Set<string>();
    const meta = new Map<string, { stable?: boolean; has4k?: boolean }>();
    for (const [key, list] of Object.entries(rows)) {
      const isLiveRow = key === 'sports' || key === 'live';
      for (const item of list ?? []) {
        if (!item?.url) continue;
        try {
          const host = new URL(item.url).hostname.replace(/^www\./i, '').toLowerCase();
          const stem = siteStem(host);
          const tags = Array.isArray(item.tags) ? item.tags.map((t) => String(t).toLowerCase()) : [];
          const stable = Boolean(item.pick || item.stable || tags.some((t) => /stable|fast|pick/.test(t)));
          const has4k = tags.some((t) => /\b4k\b/.test(t));
          for (const k of [host, stem].filter(Boolean)) {
            const prev = meta.get(k);
            meta.set(k, { stable: Boolean(prev?.stable || stable), has4k: Boolean(prev?.has4k || has4k) });
            (isLiveRow ? liveOnly : general).add(k);
          }
        } catch { /* ignore invalid site url */ }
      }
    }
    this.sitesMetaCache = meta;
    this.sitesMetaAt = Date.now();
    this.liveHostsCache = new Set([...liveOnly].filter((h) => !general.has(h)));
  }

  liveSiteHosts(): Set<string> { return this.liveHostsCache; }
  fetchCached(fullUrl: string, keep = true, force = false, opts?: { allowLoopback?: boolean }): Promise<string | null> {
    return this.get(fullUrl, keep, force, opts);
  }
  clearMemo(): void { this.memo.clear(); this.memoBytes = 0; this.parsedCache.clear(); this.searchCache.clear(); }
  clearFailedCache(): void { this.failedAt.clear(); }
  clearDeeplinks(): void { this.deeplinks = null; this.deeplinksAt = 0; }
  searchTitles(titles: CatalogTitle[], query: string, limit = 50): CatalogTitle[] { return searchCatalogTitles(titles, query, limit); }

  /** Evict expired entries from in-memory memo, parsed cache, and failure cooldown caches. */
  pruneStaleCaches(now = Date.now()): number {
    let removed = 0;
    for (const [k, v] of this.memo) {
      if (now - v.at >= MEMO_MS) {
        this.memo.delete(k);
        this.memoBytes = Math.max(0, this.memoBytes - v.bytes);
        removed += 1;
      }
    }
    for (const [k, v] of this.parsedCache) {
      if (now - v.at >= MEMO_MS) {
        this.parsedCache.delete(k);
        removed += 1;
      }
    }
    for (const [k, v] of this.searchCache) {
      if (now - v.at >= 90_000) {
        this.searchCache.delete(k);
        removed += 1;
      }
    }
    for (const [k, at] of this.failedAt) {
      if (now - at >= FAILURE_COOLDOWN_MS) {
        this.failedAt.delete(k);
        removed += 1;
      }
    }
    return removed;
  }

  private async omdb(imdb: string): Promise<{ rt?: string; metascore?: string; rated?: string }> {
    const key = this.omdbKey();
    if (!key) return {};
    return parseOmdb(await this.get(`${OMDB}?apikey=${encodeURIComponent(key)}&i=${encodeURIComponent(imdb)}&plot=short`, false));
  }

  private deleteMemoKey(key: string): void {
    const prev = this.memo.get(key);
    if (!prev) return;
    this.memo.delete(key);
    this.memoBytes = Math.max(0, this.memoBytes - prev.bytes);
  }

  private memoPut(key: string, value: string): void {
    const bytes = Buffer.byteLength(value, 'utf8');
    this.deleteMemoKey(key);
    if (bytes > MAX_MEMO_SINGLE_BYTES) return;
    const now = Date.now();
    if (++this.memoWrites >= 32 || this.memo.size >= MAX_MEMO || this.memoBytes + bytes > MAX_MEMO_BYTES) {
      this.memoWrites = 0;
      this.pruneStaleCaches(now);
    }
    while (this.memo.size >= MAX_MEMO || this.memoBytes + bytes > MAX_MEMO_BYTES) {
      const oldest = this.memo.keys().next().value;
      if (oldest === undefined) break;
      this.deleteMemoKey(oldest);
    }
    this.memo.set(key, { at: now, value, bytes });
    this.memoBytes += bytes;
  }

  private getParsed<T>(key: string): T | undefined {
    const hit = this.parsedCache.get(key);
    if (!hit) return undefined;
    if (Date.now() - hit.at >= MEMO_MS) {
      this.parsedCache.delete(key);
      return undefined;
    }
    this.parsedCache.delete(key);
    this.parsedCache.set(key, hit);
    return hit.value as T;
  }

  private putParsed(key: string, value: unknown): void {
    setBounded(this.parsedCache, key, { at: Date.now(), value }, MAX_PARSED_CACHE);
  }

  private async fetchAndStore(
    fullUrl: string,
    f: string,
    memoKey: string,
    keep: boolean,
    opts?: { allowLoopback?: boolean }
  ): Promise<string | null> {
    try {
      const allowLoopback = Boolean(opts?.allowLoopback ?? this.serviceOpts?.allowLoopback);
      const res = await fetchBuffer(fullUrl, {
        dispatcher: this.dispatcher,
        timeoutMs: 15000,
        allowLoopback
      });
      if (res.status >= 400) throw new Error(`HTTP ${res.status}`);
      const text = res.body.toString('utf8');
      this.failedAt.delete(fullUrl);
      let emptyCatalog = false;
      if (keep && text.trimStart().startsWith('{')) {
        try {
          const parsed = JSON.parse(text) as { metas?: unknown };
          if (Array.isArray(parsed.metas) && parsed.metas.length === 0) emptyCatalog = true;
        } catch { /* keep non-JSON */ }
      }
      if (!emptyCatalog) this.memoPut(memoKey, text);
      if (keep && !emptyCatalog) {
        const tmp = `${f}.${process.pid}.${++catalogTmpSeq}.tmp`;
        try {
          await fs.promises.writeFile(tmp, text);
          await fs.promises.rename(tmp, f);
        } catch {
          await fs.promises.unlink(tmp).catch(() => undefined);
          /* cache write failures are non-fatal */
        }
      }
      return text;
    } catch (err) {
      setBounded(this.failedAt, fullUrl, Date.now(), MAX_FAILED);
      try {
        const text = await fs.promises.readFile(f, 'utf8');
        this.memoPut(memoKey, text);
        return text;
      } catch { /* no cached file on disk */ }
      this.log.debug({ err, fullUrl }, 'catalog fetch failed');
      return null;
    }
  }

  private async get(
    fullUrl: string,
    keep = true,
    force = false,
    opts?: { allowLoopback?: boolean }
  ): Promise<string | null> {
    const f = path.join(this.cacheDir, crypto.createHash('sha1').update(fullUrl).digest('hex'));
    const memoKey = 'text:' + fullUrl;
    const hit = !force ? this.memo.get(memoKey) : undefined;
    if (hit) {
      if (Date.now() - hit.at < MEMO_MS) {
        this.memo.delete(memoKey);
        this.memo.set(memoKey, hit);
        return hit.value;
      }
      this.deleteMemoKey(memoKey);
    }
    const failed = !force ? this.failedAt.get(fullUrl) : undefined;
    if (failed !== undefined) {
      if (Date.now() - failed < FAILURE_COOLDOWN_MS) {
        try {
          const text = await fs.promises.readFile(f, 'utf8');
          this.memoPut(memoKey, text);
          return text;
        } catch {
          return null;
        }
      }
      this.failedAt.delete(fullUrl);
    }
    // Check inflight BEFORE disk stat/readFile so concurrent cold misses coalesce immediately
    const allowLoopback = Boolean(opts?.allowLoopback ?? this.serviceOpts?.allowLoopback);
    const inflightKey = `${fullUrl}|${keep ? 1 : 0}|${allowLoopback ? 1 : 0}`;
    if (!force) {
      const active = this.inflight.get(inflightKey);
      if (active) return active;
    }
    const load = (async (): Promise<string | null> => {
      if (!force) {
        try {
          const st = await fs.promises.stat(f);
          const age = Date.now() - st.mtimeMs;
          if (age < STALE_TTL) {
            const text = await fs.promises.readFile(f, 'utf8');
            this.memoPut(memoKey, text);
            if (age >= TTL && !this.refreshing.has(fullUrl)) {
              this.refreshing.add(fullUrl);
              void this.fetchAndStore(fullUrl, f, memoKey, keep, opts).finally(() => this.refreshing.delete(fullUrl));
            }
            return text;
          }
        } catch { /* stat/read failed; fall through to network fetch */ }
      }
      return this.fetchAndStore(fullUrl, f, memoKey, keep, opts);
    })().finally(() => {
      if (this.inflight.get(inflightKey) === load) this.inflight.delete(inflightKey);
    });
    if (!force) this.inflight.set(inflightKey, load);
    return load;
  }

  private async getMirror(urls: readonly string[], keep = true): Promise<string | null> {
    if (!urls.length) return null;
    if (urls.length === 1) return this.get(urls[0], keep);
    // Hedged mirror race: start primary immediately, hedge mirror #2+ after 450ms if primary hasn't answered.
    const primaryP = this.get(urls[0], keep);
    let hedgeTimer: ReturnType<typeof setTimeout> | null = null;
    const primaryFast = await Promise.race([
      primaryP.then((v) => ({ settled: true as const, v })),
      new Promise<{ settled: false }>((r) => {
        hedgeTimer = setTimeout(() => r({ settled: false }), 450);
        hedgeTimer.unref?.();
      })
    ]);
    if (hedgeTimer) clearTimeout(hedgeTimer);
    if (primaryFast.settled && primaryFast.v) return primaryFast.v;
    const rest = urls.slice(1).map((u) => this.get(u, keep));
    const pool = primaryFast.settled ? rest : [primaryP, ...rest];
    try {
      return await Promise.any(pool.map((p) => p.then((v) => (v ? v : Promise.reject(new Error('empty'))))));
    } catch {
      return null;
    }
  }

  async rank(type: 'movie' | 'series', spec: string): Promise<CatalogTitle[] | null> {
    const colon = spec.indexOf(':');
    const bucket = colon > 0 ? spec.slice(0, colon) : '';
    const lang = colon > 0 ? spec.slice(colon + 1) : '';
    if (!bucket || !lang) return null;
    const pKey = `rank:${type}:${bucket}:${lang}`;
    const cached = this.getParsed<CatalogTitle[]>(pKey);
    if (cached) return cached;
    const text = await this.getMirror(LANGUAGE_BASE_MIRRORS.map((base) => `${base}${encodeURIComponent(lang)}.json`), true);
    if (!text) return null;
    try {
      const raw = (JSON.parse(text) as Record<string, Record<string, unknown[]>>)[type]?.[bucket];
      const parsed = Array.isArray(raw)
        ? raw.map((x) => parseBrandTitle(x as Record<string, unknown>)).filter((t): t is CatalogTitle => t !== null)
        : [];
      this.putParsed(pKey, parsed);
      return parsed;
    } catch {
      return null;
    }
  }

  async local(type: 'movie' | 'series', country: string, skip = 0): Promise<CatalogTitle[] | null> {
    const langs = languagesForCountry(country);
    if (!langs.length) return null;
    const lists = await Promise.all(langs.slice(0, 5).map((l) => this.rank(type, `new:${l}`)));
    const merged = new Map<string, CatalogTitle>();
    const maxLen = Math.max(0, ...lists.map((l) => l?.length ?? 0));
    for (let i = 0; i < maxLen; i++) {
      for (const l of lists) {
        const item = l?.[i];
        if (item && !merged.has(item.id)) merged.set(item.id, item);
      }
    }
    if (merged.size > 0) return [...merged.values()].slice(skip, skip + 50);
    if (skip > 0) return [];
    const fallbackLang = langs[0];
    const aioUrl = await this.aio.forLanguage(type, fallbackLang, 0);
    if (aioUrl) {
      const aioText = await this.get(aioUrl, true);
      if (aioText) {
        const list = parseAioList(aioText, type, country);
        if (list.length) return [...list].sort((a, b) => b.released.localeCompare(a.released));
      }
    }
    const text = await this.get(`${TMDB_ADDON}/catalog/${type}/tmdb.language/genre=${encodeURIComponent(fallbackLang)}&sort=new.json`);
    return text ? [...parseTmdbAddonList(text, type)].sort((a, b) => b.released.localeCompare(a.released)) : null;
  }

  async brandPage(extra: string): Promise<CatalogTitle[] | null> {
    const [brandPath, skipStr] = (extra.startsWith('brand=') ? extra.slice(6) : extra).split('&skip=', 2);
    const skip = skipStr && /^\d+$/.test(skipStr) ? Number(skipStr) : 0;
    if (!brandPath || skip % 100 !== 0 || skip >= 1000) return [];
    const pageNum = Math.floor(skip / 100) + 1;
    const text = await this.getMirror(BRAND_BASE_MIRRORS.map((base) => `${base}${brandPath}-${pageNum}.json`), true);
    if (!text) return skip > 0 ? [] : null;
    try {
      const parsed = JSON.parse(text) as unknown[] | { titles?: unknown[] };
      const arr = Array.isArray(parsed) ? parsed : Array.isArray(parsed.titles) ? parsed.titles : [];
      return arr.map((x) => parseBrandTitle(x as Record<string, unknown>)).filter((t): t is CatalogTitle => t !== null);
    } catch {
      return skip > 0 ? [] : null;
    }
  }

  async list(type: 'movie' | 'series', extra: string, country = ''): Promise<CatalogTitle[] | null> {
    const skip = Number(/(?:^|&)skip=(\d+)$/.exec(extra)?.[1] ?? 0);
    const rest = extra.replace(/(?:^|&)skip=\d+$/, '');
    const cacheable = !rest.startsWith('search=');
    const parsedKey = cacheable ? `list:${type}:${extra}:${country}:${this.aio.base()}` : '';
    if (parsedKey) {
      const hit = this.getParsed<CatalogTitle[]>(parsedKey);
      if (hit !== undefined) return hit;
    }
    const rawRes = await this.listUncached(type, extra, country, skip, rest);
    const res = rawRes ? rawRes.filter((t) => this.isReleased(t)) : rawRes;
    if (parsedKey && res && res.length > 0) this.putParsed(parsedKey, res);
    return res;
  }

  private async listUncached(
    type: 'movie' | 'series',
    extra: string,
    country: string,
    skip: number,
    rest: string
  ): Promise<CatalogTitle[] | null> {

    if (extra.startsWith(AIO_ROW_PREFIX)) return (await this.aio.listSpec(extra.slice(AIO_ROW_PREFIX.length), country)) ?? [];
    if (rest.startsWith('brand=')) return (await this.brandPage(extra)) ?? [];
    if (rest.startsWith('local=')) return this.local(type, rest.slice(6), skip);
    if (rest.startsWith('rank=')) {
      const ranked = await this.rank(type, rest.slice(5));
      return ranked ? ranked.slice(skip, skip + 50) : null;
    }
    if (rest.startsWith('person=')) {
      const person = decodeURIComponent(rest.slice(7));
      const spec = await this.aio.personExtra(type, person);
      if (spec) {
        const list = await this.aio.listSpec(spec.slice(AIO_ROW_PREFIX.length) + (skip > 0 ? `&skip=${skip}` : ''), country);
        if (list && list.length) return list;
      }
      const credits = await this.personCredits(type, person);
      if (credits.length || skip > 0) return credits.slice(skip, skip + 200);
      // Last resort: a plain catalog search (may match titles, rarely people)
      const text = await this.get(`${CINEMETA}/catalog/${type}/top/search=${encodeURIComponent(person)}.json`, false);
      return text ? parseCinemetaList(text, type) : [];
    }
    if (rest.startsWith('search=')) {
      const sKey = `${type}:${rest}:${country}:${this.aio.base()}`;
      const hit = this.searchCache.get(sKey);
      if (hit && Date.now() - hit.at < 90_000) return hit.value;
      const pending = this.searchInflight.get(sKey);
      if (pending) return pending;
      const run = (async (): Promise<CatalogTitle[] | null> => {
        const cinemetaP = this.get(`${CINEMETA}/catalog/${type}/top/${rest}.json`, false)
          .then((text) => (text ? parseCinemetaList(text, type) : null))
          .catch(() => null);
        let result: CatalogTitle[] | null = null;
        if (this.aio.base()) {
          const aioP = this.aio.search(type, decodeURIComponent(rest.slice(7)), country).catch(() => null);
          const timedAio = await Promise.race<CatalogTitle[] | null>([
            aioP,
            new Promise<null>((r) => { const t = setTimeout(() => r(null), 2500); t.unref?.(); })
          ]);
          if (timedAio?.length) {
            result = timedAio;
          } else {
            result = await cinemetaP;
            if (!result?.length) result = await aioP;
          }
        } else {
          result = await cinemetaP;
        }
        if (result && result.length > 0) {
          setBounded(this.searchCache, sKey, { at: Date.now(), value: result }, 128);
        }
        return result;
      })().finally(() => {
        this.searchInflight.delete(sKey);
      });
      this.searchInflight.set(sKey, run);
      return run;
    }
    if (rest.startsWith('lang:')) {
      const [lang, ...flags] = rest.slice(5).split('&');
      const genreFlag = flags.find((f) => f.startsWith('genre='))?.slice(6) ?? '';
      const sortNew = flags.includes('sort=new');
      const sortRated = flags.includes('sort=rated') || flags.includes('sort=classics');
      if (genreFlag) {
        const gKey = `lang:${type}:genre:${genreFlag}:${lang}`;
        let gPool = this.getParsed<CatalogTitle[]>(gKey);
        if (!gPool) {
          // Fetch all TMDB pages in parallel (was up to 10 sequential round-trips).
          const skips = Array.from({ length: 10 }, (_, i) => i * 20);
          const settled = await Promise.all(
            skips.map((sk) => this.get(`${TMDB_ADDON}/catalog/${type}/tmdb.language/genre=${encodeURIComponent(lang)}${sk ? `&skip=${sk}` : ''}.json`, true))
          );
          const seen = new Map<string, CatalogTitle>();
          for (const txt of settled) {
            if (!txt) continue;
            const page = parseTmdbAddonList(txt, type);
            for (const t of page) if (t.id && !seen.has(t.id)) seen.set(t.id, t);
          }
          gPool = [...seen.values()];
          this.putParsed(gKey, gPool);
        }
        let filtered = gPool.filter((t) => (t.genres ?? '').toLowerCase().split(/\s*·\s*/).some((g) => g === genreFlag.toLowerCase()));
        if (flags.includes('sort=classics')) {
          filtered = filtered.filter((t) => {
            const y = Number((/(\d{4})/.exec(t.year || t.released || '') ?? [])[1] ?? 0);
            return y > 0 && y <= 2000;
          });
        }
        if (sortNew) filtered.sort((a, b) => (b.released || b.year || '').localeCompare(a.released || a.year || ''));
        else if (sortRated) filtered.sort((a, b) => (parseFloat(b.rating || '0') || 0) - (parseFloat(a.rating || '0') || 0));
        return filtered.slice(skip, skip + 50);
      }
      if (sortRated) {
        const langKey = `lang:${type}:${flags.includes('sort=classics') ? 'classics' : 'rated'}:${lang}`;
        let pool = this.getParsed<CatalogTitle[]>(langKey);
        if (!pool) {
          const pop = (await this.rank(type, `popular:${lang}`)) ?? [];
          pool = [...pop];
          if (flags.includes('sort=classics')) {
            pool = pool.filter((t) => {
              const y = Number((/(\d{4})/.exec(t.year || t.released || '') ?? [])[1] ?? 0);
              return y > 0 && y <= 2000;
            });
          }
          pool.sort((a, b) => (parseFloat(b.rating || '0') || 0) - (parseFloat(a.rating || '0') || 0));
          if (pool.length) this.putParsed(langKey, pool);
        }
        if (pool.length || skip > 0) return pool.slice(skip, skip + 50);
      }
      if (sortNew) {
        const ranked = await this.rank(type, `new:${lang}`);
        if (ranked?.length) return ranked.slice(skip, skip + 50);
      } else {
        const aioLangUrl = await this.aio.forLanguage(type, lang, skip);
        if (aioLangUrl) {
          const aioText = await this.get(aioLangUrl, true);
          if (aioText) {
            const parsed = parseAioList(aioText, type, country);
            if (parsed.length || skip > 0) return parsed;
          }
        }
        const ranked = await this.rank(type, `popular:${lang}`);
        if (ranked?.length) return ranked.slice(skip, skip + 50);
      }
      const url = `${TMDB_ADDON}/catalog/${type}/tmdb.language/genre=${encodeURIComponent(lang)}${sortNew ? '&sort=new' : ''}${skip ? `&skip=${skip}` : ''}.json`;
      const text = await this.get(url);
      if (!text) return null;
      const list = parseTmdbAddonList(text, type);
      return sortNew ? [...list].sort((a, b) => b.released.localeCompare(a.released)) : list;
    }
    if (rest === 'rated' || rest === 'classics') {
      return this.curated(type, rest === 'rated' ? 'rated' : 'classics', country, skip);
    }
    if (rest === 'new' || rest === 'genre=New') return skip > 0 ? [] : this.fresh(type, country);

    const aioGot = await this.aio.readList(type, extra, country);
    if (aioGot !== null && (aioGot.length > 0 || skip > 0)) return aioGot;
    const mapped = cinemetaExtra(type, extra);
    const text = await this.get(`${CINEMETA}/catalog/${type}/top${mapped ? '/' + mapped : ''}.json`, true);
    return text ? parseCinemetaList(text, type) : null;
  }

  /**
   * An actor's filmography (keyless): Wikidata cast-member credits with IMDb ids; falls back to
   * TVMaze for series. Cached in-memory via getParsed (15 min) so paging and re-opens are instant.
   */
  async personCredits(type: 'movie' | 'series', name: string): Promise<CatalogTitle[]> {
    const clean = name.trim();
    if (!clean) return [];
    const pKey = `person:${type}:${clean.toLowerCase()}`;
    const hit = this.getParsed<CatalogTitle[]>(pKey);
    if (hit) return hit;
    let list: CatalogTitle[] = [];
    try {
      const qid = await this.wikidataPersonQid(clean);
      if (qid) list = await this.wikidataCredits(type, qid);
      if (!list.length && type === 'series') list = await this.tvmazePersonCredits(clean);
    } catch { /* network/parse failure: return whatever we have */ }
    if (list.length) list = await this.enrichPersonTitles(type, list);
    if (list.length) this.putParsed(pKey, list);
    return list;
  }

  /** Fill IMDb ratings, posters and blurbs from Cinemeta so Rating/Newest sorts work on cast pages. */
  private async enrichPersonTitles(type: 'movie' | 'series', list: CatalogTitle[]): Promise<CatalogTitle[]> {
    const out = list.map((t) => ({ ...t }));
    const concurrency = Math.min(8, out.length);
    if (concurrency <= 0) return out;
    let cursor = 0;
    const worker = async (): Promise<void> => {
      while (cursor < out.length) {
        const i = cursor++;
        const t = out[i];
        const txt = await this.get(`${CINEMETA}/meta/${type}/${t.id}.json`, true);
        if (!txt) continue;
        try {
          const raw = (JSON.parse(txt) as { meta?: Record<string, unknown> }).meta;
          if (!raw) continue;
          const meta = parseCinemetaMeta(raw, type);
          if (meta.name) t.name = t.name || meta.name;
          if (meta.rating) t.rating = meta.rating;
          if (meta.poster) t.poster = meta.poster;
          if (meta.background) t.background = meta.background;
          if (meta.overview) t.overview = meta.overview;
          if (meta.runtime) t.runtime = meta.runtime;
          if (meta.genres) t.genres = meta.genres;
          if (meta.year) t.year = meta.year;
          if (meta.released) t.released = meta.released;
          if (meta.tmdb) t.tmdb = meta.tmdb;
        } catch { /* keep Wikidata data for this item */ }
      }
    };
    await Promise.all(Array.from({ length: concurrency }, () => worker()));
    return out.filter((t) => t.name);
  }

  private async wikipediaJson(url: string): Promise<Record<string, unknown> | null> {
    try {
      const res = await fetchBuffer(url, {
        dispatcher: this.dispatcher,
        timeoutMs: 9000,
        headers: { 'user-agent': 'easyPLAY (https://github.com/mjyoke1111/EasyPlay)' }
      }, 4 * 1024 * 1024);
      if (res.status !== 200) return null;
      return JSON.parse(res.body.toString('utf8')) as Record<string, unknown>;
    } catch { return null; }
  }

  private async wikidataPersonQid(name: string): Promise<string> {
    const url = `https://www.wikidata.org/w/api.php?action=wbsearchentities&search=${encodeURIComponent(name)}&language=en&uselang=en&format=json&limit=6&type=item`;
    const data = await this.wikipediaJson(url);
    if (!data || !Array.isArray(data.search)) return '';
    const list = (data.search as Array<{ id?: string; description?: string }>).filter((x) => /^Q\d+$/.test(String(x.id ?? '')));
    if (!list.length) return '';
    const personRe = /actor|actress|film|movie|director|screenwriter|producer|comedian|entertainer|voice|performer|television/i;
    const hit = list.find((x) => personRe.test(String(x.description ?? '')) && !/filmography/i.test(String(x.description ?? ''))) ?? list[0];
    return String(hit?.id ?? '');
  }

  private async wikidataCredits(type: 'movie' | 'series', qid: string): Promise<CatalogTitle[]> {
    const sparql = `SELECT ?film ?filmLabel ?imdb ?date ?instance ?instanceLabel WHERE {
  ?film wdt:P161 wd:${qid} .
  OPTIONAL { ?film wdt:P345 ?imdb. }
  OPTIONAL { ?film wdt:P577 ?date. }
  OPTIONAL { ?film wdt:P31 ?instance. }
  SERVICE wikibase:label { bd:serviceParam wikibase:language "en". }
} LIMIT 500`;
    const url = `https://query.wikidata.org/sparql?format=json&query=${encodeURIComponent(sparql)}`;
    const data = await this.wikipediaJson(url);
    type Row = { filmLabel?: { value?: string }; imdb?: { value?: string }; date?: { value?: string }; instanceLabel?: { value?: string } };
    const bindings = ((data as { results?: { bindings?: Row[] } } | null)?.results?.bindings ?? []);
    if (!bindings.length) return [];
    const map = new Map<string, { imdb: string; label: string; released: string; series: boolean }>();
    for (const r of bindings) {
      const imdb = String(r.imdb?.value ?? '').trim();
      if (!/^tt\d+$/.test(imdb)) continue;
      const instLabel = String(r.instanceLabel?.value ?? '');
      // A person has P161 credits on individual episodes too; those are not standalone titles.
      if (/\bepisode\b/i.test(instLabel)) continue;
      const label = String(r.filmLabel?.value ?? '').trim();
      const date = String(r.date?.value ?? '').slice(0, 10);
      let e = map.get(imdb);
      if (!e) { e = { imdb, label: '', released: '', series: false }; map.set(imdb, e); }
      if (label && !/^Q\d+$/.test(label) && !e.label) e.label = label;
      if (date && (!e.released || date < e.released)) e.released = date;
      // "television film" is a movie; only series/program/soap/miniseries count as series.
      if (/series|program|soap opera/i.test(instLabel) && !/film/i.test(instLabel)) e.series = true;
    }
    const filtered = [...map.values()].filter((e) => (type === 'series' ? e.series : !e.series));
    const picked = (filtered.length ? filtered : type === 'series' ? [] : [...map.values()])
      .sort((a, b) => (b.released || '').localeCompare(a.released || ''));
    // Resolve names for items whose Wikidata label is missing (label service returned the QID).
    const unlabeled = picked.filter((e) => !e.label).slice(0, 12);
    if (unlabeled.length) {
      await Promise.allSettled(unlabeled.map(async (e) => {
        const txt = await this.get(`${CINEMETA}/meta/${e.imdb.startsWith('tt') ? type : 'movie'}/${e.imdb}.json`, true);
        if (!txt) return;
        try {
          const meta = (JSON.parse(txt) as { meta?: Record<string, unknown> }).meta;
          if (meta && typeof meta.name === 'string' && meta.name) e.label = meta.name;
        } catch { /* ignore */ }
      }));
    }
    return picked.filter((e) => e.label).map((e) => ({
      id: e.imdb,
      tmdb: '',
      type,
      name: e.label,
      year: e.released.slice(0, 4),
      released: e.released,
      rating: '',
      poster: '',
      background: '',
      overview: '',
      runtime: '',
      genres: '',
      trailer: '',
      anime: false,
      episodes: []
    }));
  }

  /** TVMaze cast credits (series only) when Wikidata has nothing for the person. */
  private async tvmazePersonCredits(name: string): Promise<CatalogTitle[]> {
    const sData = await this.wikipediaJson(`https://api.tvmaze.com/search/people?q=${encodeURIComponent(name)}`);
    if (!Array.isArray(sData)) return [];
    const people = (sData as Array<{ person?: { id?: number } }>).filter((x) => Number(x.person?.id) > 0);
    const pid = people[0]?.person?.id;
    if (!pid) return [];
    const cData = await this.wikipediaJson(`https://api.tvmaze.com/people/${pid}/castcredits?embed=show`);
    if (!Array.isArray(cData)) return [];
    const out = new Map<string, CatalogTitle>();
    for (const c of cData as Array<{ _embedded?: { show?: { name?: string; premiered?: string; externals?: { imdb?: string } } } }>) {
      const show = c._embedded?.show;
      const imdb = String(show?.externals?.imdb ?? '');
      if (!show?.name || !/^tt\d+$/.test(imdb) || out.has(imdb)) continue;
      out.set(imdb, {
        id: imdb, tmdb: '', type: 'series', name: show.name,
        year: String(show.premiered ?? '').slice(0, 4), released: String(show.premiered ?? '').slice(0, 10),
        rating: '', poster: '', background: '', overview: '', runtime: '', genres: '', trailer: '',
        anime: false, episodes: []
      });
    }
    return [...out.values()];
  }

  /**
   * Top-rated (highest rating first) and Classics (released <= 2000, highest rated first) catalogs
   * assembled from the country's language pools and the popular TMDB feed. Memoized by getParsed.
   */
  async curated(type: 'movie' | 'series', kind: 'rated' | 'classics', country = '', skip = 0): Promise<CatalogTitle[]> {
    const cKey = `curated:${type}:${kind}:${country}`;
    let all = this.getParsed<CatalogTitle[]>(cKey);
    if (!all) {
      const langs = (country ? languagesForCountry(country) : []).slice(0, 3);
      const buckets: CatalogTitle[][] = [];
      const [ranked, topText, yearText] = await Promise.all([
        Promise.all(langs.map((l) => this.rank(type, `popular:${l}`).catch(() => null))),
        this.get(`${CINEMETA}/catalog/${type}/top.json`, true),
        this.get(`${CINEMETA}/catalog/${type}/year/genre=2000.json`, true)
      ]);
      for (const pop of ranked) if (pop?.length) buckets.push(pop);
      if (!buckets.length) {
        const aioUrl = await this.aio.forList(type, '');
        const txt = aioUrl ? await this.get(aioUrl, true) : null;
        const parsed = txt ? parseAioList(txt, type, country) : null;
        if (parsed?.length) buckets.push(parsed);
      }
      if (topText) buckets.push(parseCinemetaList(topText, type));
      if (yearText) buckets.push(parseCinemetaList(yearText, type));
      const merged = new Map<string, CatalogTitle>();
      for (const b of buckets) for (const t of b) if (t.id && !merged.has(t.id)) merged.set(t.id, t);
      all = [...merged.values()];
      if (kind === 'classics') {
        all = all.filter((t) => {
          const y = Number((/(\d{4})/.exec(t.year || t.released || '') ?? [])[1] ?? 0);
          return y > 0 && y <= 2000;
        });
      }
      all.sort((a, b) => (parseFloat(b.rating || '0') || 0) - (parseFloat(a.rating || '0') || 0));
      this.putParsed(cKey, all);
    }
    return all.slice(skip, skip + 50);
  }

  /** Newest releases (this year + 200-day window), fetched in parallel. */
  async fresh(type: 'movie' | 'series', country = ''): Promise<CatalogTitle[]> {
    const yr = new Date().getFullYear();
    const years = [yr, yr - 1];
    const found = new Map<string, CatalogTitle>();

    if (await this.aio.forYear(type, yr, 0)) {
      const urls = (
        await Promise.all(years.flatMap((y) => [0, 20, 40, 60, 80].map((s) => this.aio.forYear(type, y, s))))
      ).filter((u): u is string => Boolean(u));
      const pages = await Promise.allSettled(urls.map((u) => this.get(u, true)));
      for (const r of pages) {
        if (r.status !== 'fulfilled' || !r.value) continue;
        for (const t of parseAioList(r.value, type, country)) {
          if (this.isNew(t) && !found.has(t.id)) found.set(t.id, t);
        }
      }
      if (found.size > 0) return [...found.values()].sort((a, b) => b.released.localeCompare(a.released));
    }

    const urls = years.flatMap((y) =>
      [0, 50].map((s) => `${CINEMETA}/catalog/${type}/year/genre=${y}${s ? '&skip=' + s : ''}.json`)
    );
    const pages = await Promise.allSettled(urls.map((u) => this.get(u)));
    for (const r of pages) {
      if (r.status !== 'fulfilled' || !r.value) continue;
      for (const t of parseCinemetaList(r.value, type)) if (this.isNew(t)) found.set(t.id, t);
    }
    return [...found.values()].sort((a, b) => b.released.localeCompare(a.released));
  }

  private isNew(t: CatalogTitle): boolean {
    if (t.released.length < 10) return false;
    const age = (Date.now() - Date.parse(t.released.slice(0, 10))) / 86400000;
    return age >= 0 && age <= 200;
  }

  /** True when a title's release date (YYYY or YYYY-MM-DD) is not in the future. */
  private isReleased(t: CatalogTitle, now = new Date()): boolean {
    const y = Number((/(\d{4})/.exec(t.released || t.year || '') ?? [])[1] ?? 0);
    if (!y) return true; // unknown year stays visible rather than hiding a real title
    const cur = now.getUTCFullYear();
    if (y < cur) return true;
    if (y > cur) return false;
    const full = /^(\d{4})-(\d{2})-(\d{2})/.exec(t.released || '');
    if (!full) return true;
    return Date.UTC(Number(full[1]), Number(full[2]) - 1, Number(full[3])) <= now.getTime();
  }

  async meta(type: 'movie' | 'series', id: string, country = ''): Promise<CatalogTitle | null> {
    const cacheKey = `${type}:${id}:${country}`;
    const cached = this.metaCache.get(cacheKey);
    if (cached && Date.now() - cached.at < 10 * 60_000) return cached.value;
    const active = this.metaInflight.get(cacheKey);
    if (active) return active;

    const job = (async (): Promise<CatalogTitle | null> => {
      const wantOmdb = Boolean(this.omdbKey() && id.startsWith('tt'));
      const emptyOmdb: { rt?: string; metascore?: string; rated?: string } = {};
      const hasCustomAio = Boolean(this.aioUrl()?.trim());
      const raceSoft = <T>(p: Promise<T | null>, budgetMs: number): Promise<T | null> => {
        let timer: ReturnType<typeof setTimeout> | null = null;
        return Promise.race([
          p,
          new Promise<null>((resolve) => {
            timer = setTimeout(() => resolve(null), budgetMs);
            timer.unref?.();
          })
        ]).finally(() => {
          if (timer) clearTimeout(timer);
        });
      };

      // Fire TMDB in parallel from t=0 whenever custom AIO isn't configured, but anchor the
      // response budget to Cinemeta/AIO: if primary metadata is already back, wait at most 350 ms
      // for TMDB enrichment and upgrade the cache in the background if TMDB arrives later.
      let tmdbRawP: Promise<string | null> | null = hasCustomAio
        ? null
        : this.get(`${TMDB_ADDON}/meta/${type}/${id}.json`, false).catch(() => null);
      const [cinemetaText, aioMeta, omdbRatings] = await Promise.all([
        this.get(`${CINEMETA}/meta/${type}/${id}.json`),
        hasCustomAio ? this.aio.meta(type, id, country) : Promise.resolve(null),
        wantOmdb ? this.omdb(id).catch(() => emptyOmdb) : Promise.resolve(emptyOmdb)
      ]);
      if (!tmdbRawP && (!aioMeta || !aioMeta.ageRating || !aioMeta.people?.length)) {
        tmdbRawP = this.get(`${TMDB_ADDON}/meta/${type}/${id}.json`, false).catch(() => null);
      }
      const hasPrimary = Boolean(cinemetaText || aioMeta);
      let tmdbSettled = false;
      const tmdbTrackedP = tmdbRawP
        ? tmdbRawP.then((val) => { tmdbSettled = true; return val; })
        : null;
      const tmdbText: string | null = tmdbTrackedP
        ? await raceSoft(tmdbTrackedP, hasPrimary ? 350 : 2200)
        : null;

      if (!cinemetaText && !aioMeta && !tmdbText) return null;
      try {
        const base = cinemetaText ? (JSON.parse(cinemetaText).meta as Record<string, unknown>) : {};
        const extra = tmdbText ? (JSON.parse(tmdbText).meta as Record<string, unknown>) : {};
        const merged: Record<string, unknown> = { ...extra, ...base };
        if (extra.ageRating !== undefined) merged.ageRating = extra.ageRating;
        if (extra.app_extras !== undefined) merged.app_extras = extra.app_extras;
        if (!merged.moviedb_id && extra.id) merged.moviedb_id = String(extra.id).replace(/^tmdb:/, '');
        const rawImdb = String(merged.imdb_id ?? extra.imdb_id ?? '').trim();
        if (/^tt\d+$/i.test(rawImdb) && !/^tt\d+$/i.test(String(merged.id ?? ''))) {
          merged.id = rawImdb;
        }
        const t = Object.keys(merged).length ? parseCinemetaMeta(merged, type) : null;
        if ((!t || !t.name) && !aioMeta) return null;

        const out: CatalogTitle = t && t.name ? { ...t } : { ...aioMeta! };
        if (aioMeta) {
          if (!/^tt\d+$/i.test(out.id) && /^tt\d+$/i.test(aioMeta.id)) out.id = aioMeta.id;
          if (aioMeta.poster) out.poster = aioMeta.poster;
          if (aioMeta.background) out.background = aioMeta.background;
          if (aioMeta.logo) out.logo = aioMeta.logo;
          if (aioMeta.ageRating) out.ageRating = aioMeta.ageRating;
          if (aioMeta.people?.length) out.people = aioMeta.people;
          out.tmdb ||= aioMeta.tmdb;
          out.rating ||= aioMeta.rating;
          out.overview ||= aioMeta.overview;
          out.genres ||= aioMeta.genres;
          out.year ||= aioMeta.year;
          out.released ||= aioMeta.released;
          out.runtime ||= aioMeta.runtime;
          if (!out.episodes.length && aioMeta.episodes.length) out.episodes = aioMeta.episodes;
          if (!out.cast?.length && aioMeta.cast?.length) out.cast = aioMeta.cast;
        }
        if (wantOmdb) {
          if (omdbRatings.rt) out.rt = omdbRatings.rt;
          if (omdbRatings.metascore) out.metascore = omdbRatings.metascore;
          if (!out.ageRating && omdbRatings.rated) out.ageRating = omdbRatings.rated;
        }
        if (!out.people?.length) {
          const extras = (merged.app_extras ?? {}) as { cast?: Array<Record<string, unknown>> };
          if (Array.isArray(extras.cast) && extras.cast.length) {
            out.people = extras.cast
              .slice(0, 20)
              .map((p) => ({
                name: String(p.name ?? ''),
                character: p.character ? String(p.character) : undefined,
                photo: p.photo ? String(p.photo) : undefined
              }))
              .filter((p) => p.name);
            if (!out.cast?.length) out.cast = out.people.map((p) => p.name);
          }
        }
        if (type === 'movie' && out.genres.includes('Animation') && !out.anime) {
          const animeP = this.isAnime(out.id).catch(() => false);
          const fastAnime = await raceSoft(animeP, 450);
          if (fastAnime) {
            out.anime = true;
          } else {
            void animeP.then((isAn) => {
              if (!isAn) return;
              const cur = this.metaCache.get(cacheKey)?.value;
              if (cur && !cur.anime) this.metaCache.set(cacheKey, { at: Date.now(), value: { ...cur, anime: true } });
            });
          }
        }
        if (this.metaCache.size >= 200) {
          const oldest = this.metaCache.keys().next().value;
          if (oldest !== undefined) this.metaCache.delete(oldest);
        }
        this.metaCache.set(cacheKey, { at: Date.now(), value: out });
        // If TMDB missed the 350 ms grace window, enrich metaCache seamlessly when it finishes.
        if (tmdbTrackedP && !tmdbSettled && !tmdbText) {
          void tmdbTrackedP.then((lateText) => {
            if (!lateText) return;
            try {
              const late = JSON.parse(lateText).meta as Record<string, unknown> | undefined;
              if (!late) return;
              const cur = this.metaCache.get(cacheKey)?.value;
              if (!cur) return;
              const upgraded: CatalogTitle = { ...cur };
              if (!upgraded.tmdb && late.id) upgraded.tmdb = String(late.id).replace(/^tmdb:/, '');
              if (!upgraded.ageRating && late.ageRating) upgraded.ageRating = String(late.ageRating);
              if (!upgraded.people?.length) {
                const extras = (late.app_extras ?? {}) as { cast?: Array<Record<string, unknown>> };
                if (Array.isArray(extras.cast) && extras.cast.length) {
                  upgraded.people = extras.cast
                    .slice(0, 20)
                    .map((p) => ({
                      name: String(p.name ?? ''),
                      character: p.character ? String(p.character) : undefined,
                      photo: p.photo ? String(p.photo) : undefined
                    }))
                    .filter((p) => p.name);
                  if (!upgraded.cast?.length) upgraded.cast = upgraded.people.map((p) => p.name);
                }
              }
              this.metaCache.set(cacheKey, { at: Date.now(), value: upgraded });
            } catch { /* ignore late parse errors */ }
          }).catch(() => undefined);
        }
        return out;
      } catch {
        return aioMeta ?? null;
      }
    })().finally(() => {
      if (this.metaInflight.get(cacheKey) === job) this.metaInflight.delete(cacheKey);
    });
    this.metaInflight.set(cacheKey, job);
    return job;
  }

  private async kitsu(catalog: string, skips: number[], fromYear = 0): Promise<CatalogTitle[]> {
    const pages = await Promise.allSettled(
      skips.map((skip) => this.get(`${KITSU}/catalog/anime/${catalog}${skip ? '/skip=' + skip : ''}.json`))
    );
    const out = new Map<string, CatalogTitle>();
    for (const r of pages) {
      if (r.status !== 'fulfilled' || !r.value) continue;
      try {
        for (const o of (JSON.parse(r.value).metas ?? []) as Array<Record<string, unknown>>) {
          const imdb = String(o.imdb_id ?? '');
          if (!imdb.startsWith('tt')) continue;
          const year = Number(/(\d{4})/.exec(String(o.releaseInfo ?? ''))?.[1] ?? 0);
          if (fromYear && year < fromYear) continue;
          const t = parseCinemetaMeta(o, String(o.type) === 'movie' ? 'movie' : 'series');
          t.id = imdb;
          t.anime = true;
          if (!this.isReleased(t)) continue;
          out.set(t.id, t);
        }
      } catch { /* bad page */ }
    }
    return [...out.values()];
  }

  animeTrending(extra = ''): Promise<CatalogTitle[]> { return this.kitsu('kitsu-anime-trending', animeOffsets(extra)); }
  animeNew(extra = ''): Promise<CatalogTitle[]> { return this.kitsu('kitsu-anime-airing', animeOffsets(extra), new Date().getFullYear() - 1); }
  animePopular(extra = ''): Promise<CatalogTitle[]> { return this.kitsu('kitsu-anime-popular', animeOffsets(extra)); }
  animeRated(extra = ''): Promise<CatalogTitle[]> { return this.kitsu('kitsu-anime-rating', animeOffsets(extra)); }
  async animeClassics(extra = ''): Promise<CatalogTitle[]> {
    // Kitsu's highest-rated / trending / most-popular pages carry older titles; merge and keep <= 2005.
    const pages = await Promise.allSettled([
      this.kitsu('kitsu-anime-rating', [0, 20, 40, 60]),
      this.kitsu('kitsu-anime-trending', [0, 50, 100]),
      this.kitsu('kitsu-anime-popular', [0, 20, 40])
    ]);
    const seen = new Map<string, CatalogTitle>();
    for (const r of pages) {
      if (r.status !== 'fulfilled') continue;
      for (const t of r.value) {
        const y = Number((/(\d{4})/.exec(t.released || t.year || '') ?? [])[1] ?? 0);
        if (y > 0 && y <= 2005 && t.id && !seen.has(t.id)) seen.set(t.id, t);
      }
    }
    return [...seen.values()].sort((a, b) => (parseFloat(b.rating || '0') || 0) - (parseFloat(a.rating || '0') || 0));
  }

  async isAnime(imdb: string): Promise<boolean> {
    const text = await this.get(`${ARM}${imdb}`, true);
    return text !== null && text.trim().startsWith('[{');
  }

  async animeIds(imdb: string, season: number, episode: number, totalEpisodesBefore = 0): Promise<{ mal?: string; anilist?: string; episode: number }> {
    const out: { mal?: string; anilist?: string; episode: number } = { episode };
    const text = await this.get(`${ARM}${imdb}`);
    if (!text) return out;
    try {
      const tv = (JSON.parse(text) as Array<Record<string, unknown>>).filter((o) => o.media !== 'OVA' && o.media !== 'SPECIAL');
      let pick = tv.find((o) => Number(o['thetvdb-season'] ?? -1) === season) ?? null;
      const whole = !pick && tv.length === 1;
      if (whole) pick = tv[0];
      if (!pick) return out;
      if (pick.anilist != null) out.anilist = String(pick.anilist);
      if (pick.myanimelist != null) out.mal = String(pick.myanimelist);
      out.episode = whole ? Math.max(1, totalEpisodesBefore || episode) : episode;
      return out;
    } catch {
      return out;
    }
  }

  async skipTimes(opts: { tmdb?: string; imdb?: string; season?: number; episode?: number; anime?: boolean }): Promise<SkipPart[]> {
    const season = Math.max(1, opts.season ?? 1);
    const episode = Math.max(1, opts.episode ?? 1);
    if (opts.tmdb) {
      const parts = parseIntroDb(await this.get(`${INTRO_DB}${opts.tmdb}&season=${season}&episode=${episode}`, true));
      if (parts.length) return parts;
    }
    if (!opts.anime || !opts.imdb) return [];
    const meta = opts.imdb.startsWith('tt') ? await this.meta('series', opts.imdb) : null;
    let before = 0;
    if (meta) {
      for (const e of meta.episodes) if (e.season < season || (e.season === season && e.number <= episode)) before++;
    }
    const ids = await this.animeIds(opts.imdb, season, episode, before);
    if (!ids.mal) return [];
    return parseAniSkip(
      await this.get(`${ANISKIP}${ids.mal}/${ids.episode}?types=op&types=ed&types=mixed-op&types=mixed-ed&types=recap&episodeLength=0`)
    );
  }

  warmup(): void {
    void Promise.all([this.ensureDeeplinks(), this.ensureSitesMeta()]).catch(() => undefined);
  }

  private async ensureDeeplinks(): Promise<Record<string, { movie?: string; tv?: string; episode?: string; anime?: string; stable?: boolean; cloudflare?: boolean }>> {
    if (this.deeplinks && Date.now() - this.deeplinksAt < 3600_000) return this.deeplinks;
    if (this.deeplinksInflight) return this.deeplinksInflight;
    const job = (async () => {
      const lateSet = new Set<string>();
      const table: Record<string, { movie?: string; tv?: string; episode?: string; anime?: string; stable?: boolean; cloudflare?: boolean }> = {};
      const applyRaw = (raw: Record<string, unknown>): void => {
        if (Array.isArray(raw['@late'])) {
          for (const h of raw['@late']) if (/^[a-z0-9-]+$/i.test(String(h))) lateSet.add(String(h));
        }
        for (const [k, v] of Object.entries(raw)) {
          if (k.startsWith('@') || !v || typeof v !== 'object' || Array.isArray(v)) continue;
          table[k] = { ...(table[k] ?? {}), ...(v as { movie?: string; tv?: string; episode?: string; anime?: string; stable?: boolean; cloudflare?: boolean }) };
        }
      };
      applyRaw(BUNDLED_FALLBACK_DEEPLINKS);
      const urls = [...new Set([...DEEPLINK_MIRRORS, ...this.deeplinkUrls().filter((u) => /^https?:\/\//i.test(u))])];
      const results = await Promise.allSettled(urls.map((u) => this.get(u, true)));
      for (const r of results) {
        if (r.status !== 'fulfilled' || !r.value) continue;
        try { applyRaw(JSON.parse(r.value) as Record<string, unknown>); } catch { /* ignore bad deeplinks feed */ }
      }
      this.lateHostsList = [...lateSet];
      this.deeplinks = table;
      this.deeplinksAt = Date.now();
      return table;
    })().finally(() => {
      if (this.deeplinksInflight === job) this.deeplinksInflight = null;
    });
    this.deeplinksInflight = job;
    return job;
  }

  async ensureSitesMeta(): Promise<void> {
    if (this.sitesMetaCache.size > 0 && Date.now() - this.sitesMetaAt < 3600_000) return;
    if (this.sitesMetaInflight) return this.sitesMetaInflight;
    const job = (async () => {
      const url = this.siteListUrls().find((u) => /^https?:\/\//i.test(u));
      const text = url ? await this.get(url, true) : null;
      if (!text) return;
      try {
        const parsed = JSON.parse(text) as { rows?: Record<string, Array<{ url?: string; pick?: boolean; stable?: boolean; tags?: string[] }>> };
        if (parsed.rows) this.setSitesCatalog(parsed.rows);
      } catch { /* ignore invalid sites catalog */ }
    })().finally(() => {
      if (this.sitesMetaInflight === job) this.sitesMetaInflight = null;
    });
    this.sitesMetaInflight = job;
    return job;
  }

  async lateHosts(): Promise<string[]> {
    await this.ensureDeeplinks();
    return [...this.lateHostsList];
  }

  async deeplinkHosts(): Promise<string[]> {
    return Object.keys(await this.ensureDeeplinks());
  }

  async resolveDeeplinks(
    tmdb: string,
    type: 'movie' | 'series',
    season = 1,
    episode = 1,
    anime = false,
    imdb = ''
  ): Promise<DeeplinkSite[]> {
    const cleanTmdb = tmdb.trim();
    const cleanImdb = /^tt\d+$/i.test(imdb.trim()) ? imdb.trim() : '';
    if (!cleanTmdb && !cleanImdb) return [];
    const [table] = await Promise.all([this.ensureDeeplinks(), this.ensureSitesMeta()]);
    const kinds: Array<'movie' | 'tv' | 'episode' | 'anime'> =
      type === 'series' ? (anime ? ['anime', 'episode', 'tv'] : ['episode', 'tv']) : ['movie'];
    const out: DeeplinkSite[] = [];
    for (const [host, tpl] of Object.entries(table)) {
      let support = 0;
      for (let i = 0; i < kinds.length; i++) if (tpl[kinds[i]]) support |= 1 << (kinds.length - 1 - i);
      const candidates = type === 'movie'
        ? [tpl.movie]
        : anime
          ? [tpl.anime, ...(episode <= 1 ? [tpl.tv, tpl.episode] : [tpl.episode, tpl.tv])]
          : episode <= 1 ? [tpl.tv, tpl.episode] : [tpl.episode, tpl.tv];
      let resolvedPath = '';
      for (const tmpl of candidates) {
        if (!tmpl) continue;
        let candidate = tmpl
          .replace(/\{season\}/g, String(season))
          .replace(/\{episode\}/g, String(episode));
        if (cleanTmdb) candidate = candidate.replace(/\{tmdb\}/g, cleanTmdb);
        if (cleanImdb) candidate = candidate.replace(/\{imdb\}/g, cleanImdb);
        if (!UNRESOLVED_PLACEHOLDER_RE.test(candidate)) {
          resolvedPath = candidate;
          break;
        }
      }
      if (!resolvedPath) continue;
      const url = 'https://' + host + resolvedPath;
      const ch = cleanHost(host);
      const meta = this.sitesMetaCache.get(ch) ?? this.sitesMetaCache.get(siteStem(ch));
      const stable = Boolean(tpl.stable || meta?.stable);
      out.push({
        host,
        url,
        support,
        ...(stable ? { stable: true } : {}),
        ...(meta?.has4k ? { has4k: true } : {}),
        ...(tpl.cloudflare ? { challenged: true } : {})
      });
    }
    return out;
  }

  async platformList(type: 'movie' | 'series', id: string, skip = 0, genre = '', country = ''): Promise<CatalogTitle[]> {
    if (BRAND_PLATFORMS.has(id)) return [];
    const extra = `genre=platform:${id}${genre ? ':' + genre : ''}${skip > 0 ? '&skip=' + skip : ''}`;
    const aioGot = await this.aio.readList(type, extra, country);
    if (aioGot !== null && (aioGot.length > 0 || skip > 0)) return aioGot;
    if (skip > 0) return [];
    const text = await this.get(platformPath(type, id));
    return text ? parseCinemetaList(text, type) : [];
  }

  async brands(platform: string): Promise<Brand[]> {
    const id = platform === 'jhs' ? 'dnp' : platform;
    const pKey = `brands:${id}`;
    const cached = this.getParsed<Brand[]>(pKey);
    if (cached) return cached;
    const text = await this.getMirror(COLLECTION_MIRRORS, true);
    if (!text) return [];
    const out: Brand[] = [];
    try {
      const root = JSON.parse(text) as { platforms?: Record<string, { brands?: Array<Record<string, unknown>> }> };
      for (const o of root.platforms?.[id]?.brands ?? []) {
        const groups = ((o.groups ?? []) as Array<Record<string, unknown>>)
          .map((g) => ({ id: String(g.id ?? ''), name: String(g.name ?? '') }))
          .filter((g) => g.id && g.name);
        const titles = ((o.titles ?? []) as Array<Record<string, unknown>>)
          .map(parseBrandTitle)
          .filter((t): t is CatalogTitle => t !== null);
        const brand: Brand = {
          id: String(o.id ?? ''), name: String(o.name ?? ''), color: String(o.color ?? '#FFFFFF'), groups, titles
        };
        if (brand.id && brand.name && brand.titles.length) out.push(brand);
      }
      this.putParsed(pKey, out);
    } catch { /* bad file */ }
    return out;
  }

  rows(type: 'movie' | 'series' | 'anime', country?: string): Array<{ key: string; label: string; extra: string; anime?: boolean }> {
    if (type === 'anime') {
      return [
        { key: 'new', label: 'New', extra: 'new', anime: true },
        { key: 'rated', label: 'Top rated', extra: 'rated', anime: true },
        { key: 'classics', label: 'Classics', extra: 'classics', anime: true },
        { key: 'popular', label: 'Popular', extra: 'popular', anime: true }
      ];
    }
    const rows: Array<{ key: string; label: string; extra: string; anime?: boolean }> = [
      { key: 'top', label: 'Popular', extra: '' },
      { key: 'new', label: 'New', extra: 'new' },
      { key: 'rated', label: 'Top rated', extra: 'rated' },
      { key: 'classics', label: 'Classics', extra: 'classics' }
    ];
    for (const l of (country ? languagesForCountry(country) : []).slice(0, 3)) {
      rows.push({ key: 'lang:' + l, label: l, extra: 'lang:' + l });
    }
    for (const g of type === 'series' ? TV_GENRES : MOVIE_GENRES) {
      rows.push({ key: 'genre:' + g, label: g, extra: 'genre=' + g });
    }
    return rows;
  }
}
