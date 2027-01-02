import * as fs from 'node:fs';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import type { CatalogTitle, SkipPart, DeeplinkSite, Brand } from '@easyplay/core';
import {
  siteStem, cleanHost, MOVIE_GENRES, TV_GENRES, ANIME_GENRES, cinemetaExtra,
  languagesForCountry, platformsForCountry, parseCinemetaMeta, parseCinemetaList,
  parseTmdbAddonList, parseBrandTitle, parseIntroDb, parseAniSkip, rankDeeplinks, rankPersonFallbackTitles,
  isKidSafeTitle, parseWorkingSites, siteWorkingStatus,
  BUNDLED_FALLBACK_DEEPLINKS, DEEPLINK_MIRRORS, COLLECTION_MIRRORS, FILM_SERIES_MIRRORS,
  LANGUAGE_BASE_MIRRORS, BRAND_BASE_MIRRORS, isSiteVerified4k
} from '@easyplay/core';
import { ByteLruCache } from './cache';
import { fetchBuffer, setBoundedMap, withTimeoutFallback, type Dispatcher, type Logger } from './util';
import { AioService, AIO_ROW_PREFIX, parseAioList } from './aio';
import { clearCatalogSearchCorpora, scoreTitleMatchJs, searchCatalogTitles } from './catalog-search';
import {
  buildPersonCatalogTitles, extractPeopleFromAppExtras, fetchRawPersonCredits,
  initPersonDiskCache, mergePersonCreditsLists, readDiskPersonRaw, resolvePersonPhotos,
  writeDiskPersonRaw, type RawPersonCreditsResult
} from './catalog-people';

export { languagesForCountry, platformsForCountry, rankDeeplinks, clearCatalogSearchCorpora, scoreTitleMatchJs, searchCatalogTitles };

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
const MAX_FAILED = 256;
const MAX_PARSED_CACHE = 256;
const BRAND_PLATFORMS = new Set(['kids', 'studios']);
const UNRESOLVED_PLACEHOLDER_RE = /\{[^}]+\}/;
const VALID_HOST_PART_RE = /^[a-z0-9-]+$/i;
const YEAR_4_RE = /(\d{4})/;
const TMPL_SEASON_RE = /\{season\}/g;
const TMPL_EPISODE_RE = /\{episode\}/g;
const TMPL_TMDB_RE = /\{tmdb\}/g;
const TMPL_IMDB_RE = /\{imdb\}/g;
let catalogTmpSeq = 0;

type FilteredPageOpts = { windowSize?: number; pageSize?: number; accept?: (t: CatalogTitle) => boolean; sort?: (a: CatalogTitle, b: CatalogTitle) => number };

export const GENRES = [
  'Action', 'Adventure', 'Animation', 'Biography', 'Comedy', 'Crime', 'Documentary', 'Drama', 'Family',
  'Fantasy', 'History', 'Horror', 'Mystery', 'Romance', 'Sci-Fi', 'Sport', 'Thriller', 'War', 'Western'
];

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

function animeSkipOf(extra: string): number {
  return Number(/skip=(\d+)/.exec(extra)?.[1] ?? 0);
}

function splitGenreExtra(extra: string): { genreExtra: string; sort: '' | 'new' | 'rated' | 'classics' } {
  if (!extra.startsWith('genre=')) return { genreExtra: extra, sort: '' };
  const tailIdx = extra.search(/&(?=[a-z][a-z0-9_-]*=)/i);
  const raw = tailIdx >= 0 ? extra.slice(6, tailIdx) : extra.slice(6);
  const tail = tailIdx >= 0 ? extra.slice(tailIdx) : '';
  let decoded = raw;
  try { decoded = decodeURIComponent(raw); } catch { /* keep raw */ }
  const sort = /(?:^|&)sort=(new|rated|classics)(?:&|$)/.exec(tail)?.[1] as '' | 'new' | 'rated' | 'classics' | undefined;
  return { genreExtra: `genre=${encodeURIComponent(decoded)}`, sort: sort ?? '' };
}

function itemYear(t: CatalogTitle): number {
  return Number((YEAR_4_RE.exec(t.year || t.released || '') ?? [])[1] ?? 0);
}

/** Parse one fixed-size brand window (array or `{titles}`) with its raw entry count. */
function parseBrandWindow(text: string | null): { items: CatalogTitle[]; rawCount: number } | null {
  if (!text) return null;
  try {
    const parsed = JSON.parse(text) as unknown;
    const arr = Array.isArray(parsed) ? parsed
      : parsed && typeof parsed === 'object' && Array.isArray((parsed as { titles?: unknown }).titles)
        ? (parsed as { titles: unknown[] }).titles
        : null;
    if (!arr) return null;
    return {
      items: arr.map((x) => parseBrandTitle(x as Record<string, unknown>)).filter((t): t is CatalogTitle => t !== null),
      rawCount: arr.length
    };
  } catch {
    return null;
  }
}

let yearCacheMs = -1, yearCacheValue = 0;
/** Hot per-item release checks reuse the UTC year for the same timestamp. */
function utcYearOf(nowMs: number): number {
  if (nowMs !== yearCacheMs) { yearCacheMs = nowMs; yearCacheValue = new Date(nowMs).getUTCFullYear(); }
  return yearCacheValue;
}

function tmdbPageFromText(text: string | null, type: 'movie' | 'series'): { items: CatalogTitle[]; rawCount: number } | null {
  if (!text) return null;
  try {
    const parsed = JSON.parse(text) as { metas?: unknown } | null;
    if (!parsed || !Array.isArray(parsed.metas)) return null;
    return { items: parseTmdbAddonList(text, type), rawCount: parsed.metas.length };
  } catch {
    return null;
  }
}

function filterClassics(list: CatalogTitle[], maxYear = 2000): CatalogTitle[] {
  return list.filter((t) => {
    const y = itemYear(t);
    return y > 0 && y <= maxYear;
  });
}

export class CatalogService {
  private readonly cacheDir: string;
  private memo = new ByteLruCache<string>({
    maxItems: 256,
    maxBytes: 32 * 1024 * 1024,
    ttlMs: MEMO_MS,
    maxSingleBytes: 4 * 1024 * 1024
  });
  private parsedCache = new Map<string, { at: number; value: unknown }>();
  private metaCache = new Map<string, { at: number; value: CatalogTitle }>();
  private metaInflight = new Map<string, Promise<CatalogTitle | null>>();
  private tmdbMetaInflight = new Map<string, Promise<string | null>>();
  private freshCache = new Map<string, { at: number; value: CatalogTitle[] }>();
  private freshInflight = new Map<string, Promise<CatalogTitle[]>>();
  private searchCache = new Map<string, { at: number; value: CatalogTitle[] }>();
  private searchInflight = new Map<string, Promise<CatalogTitle[] | null>>();
  private inflight = new Map<string, Promise<string | null>>();
  private refreshing = new Set<string>();
  private failedAt = new Map<string, number>();
  private deeplinks: Record<string, { movie?: string; tv?: string; episode?: string; anime?: string; stable?: boolean; cloudflare?: boolean; directExtract?: boolean; score?: number; avgMs?: number; maxHeight?: number; catalogCoverage?: number; dead?: boolean }> | null = null;
  private deeplinksAt = 0;
  private deeplinksInflight: Promise<Record<string, { movie?: string; tv?: string; episode?: string; anime?: string; stable?: boolean; cloudflare?: boolean; directExtract?: boolean; score?: number; avgMs?: number; maxHeight?: number; catalogCoverage?: number; dead?: boolean }>> | null = null;
  private lateHostsList: string[] = [];
  private liveHostsCache = new Set<string>();
  private sitesMetaCache = new Map<string, { stable?: boolean; has4k?: boolean; directExtract?: boolean; score?: number; avgMs?: number; maxHeight?: number; dead?: boolean }>();
  private sitesMetaAt = 0;
  private sitesMetaInflight: Promise<void> | null = null;
  private workingSites: Record<string, Record<string, number>> = {};
  private workingSitesAt = 0;
  private workingSitesInflight: Promise<Record<string, Record<string, number>>> | null = null;
  private eventEmitter: ((event: string, data: unknown) => void) | null = null;
  public readonly aio: AioService;

  constructor(
    dataDir: string,
    private readonly dispatcher: Dispatcher,
    private readonly log: Logger,
    private readonly omdbKey: () => string | undefined = () => undefined,
    private readonly aioUrl: () => string | undefined = () => undefined,
    private readonly deeplinkUrls: () => string[] = () => [],
    private readonly siteListUrls: () => string[] = () => [],
    private readonly serviceOpts?: {
      allowLoopback?: boolean;
      workingUrls?: () => string[];
      hostStats?: () => Record<string, { wins?: number; fails?: number; lastSeenAt?: number }>;
      siteRules?: () => Record<string, { challenged?: boolean; wins?: number; fails?: number }> | undefined;
    }
  ) {
    this.cacheDir = path.join(dataDir, 'catalog');
    fs.mkdirSync(this.cacheDir, { recursive: true });
    initPersonDiskCache(this.cacheDir);
    this.aio = new AioService(this.aioUrl, (url, keep, opts) => this.get(url, keep, false, opts));
  }

  setEventEmitter(fn: ((event: string, data: unknown) => void) | null): void {
    this.eventEmitter = fn;
  }

  setSitesCatalog(rows: Record<string, Array<{ url?: string; pick?: boolean; stable?: boolean; directExtract?: boolean; score?: number; avgMs?: number; maxHeight?: number; catalogCoverage?: number; health?: string; tags?: string[] }>>): void {
    const liveOnly = new Set<string>();
    const general = new Set<string>();
    const meta = new Map<string, { stable?: boolean; has4k?: boolean; directExtract?: boolean; score?: number; avgMs?: number; maxHeight?: number; dead?: boolean }>();
    for (const [key, list] of Object.entries(rows)) {
      const isLiveRow = key === 'sports' || key === 'live';
      for (const item of list ?? []) {
        if (!item?.url) continue;
        try {
          const host = new URL(item.url).hostname.replace(/^www\./i, '').toLowerCase();
          const stem = siteStem(host);
          const tags = Array.isArray(item.tags) ? item.tags.map((t) => String(t).toLowerCase()) : [];
          const stable = Boolean(item.pick || item.stable || tags.some((t) => /stable|fast|pick/.test(t)));
          const has4k = isSiteVerified4k({
            maxHeight: item.maxHeight,
            tags,
            directExtract: item.directExtract,
            catalogCoverage: item.catalogCoverage
          });
          const directExtract = Boolean(item.directExtract);
          const dead = item.health === 'dead';
          const score = typeof item.score === 'number' ? item.score : undefined;
          const avgMs = typeof item.avgMs === 'number' ? item.avgMs : undefined;
          const maxHeight = typeof item.maxHeight === 'number' ? item.maxHeight : undefined;
          for (const k of [host, stem].filter(Boolean)) {
            const prev = meta.get(k);
            meta.set(k, {
              stable: Boolean(prev?.stable || stable),
              has4k: Boolean(prev?.has4k || has4k),
              directExtract: Boolean(prev?.directExtract || directExtract),
              score: Math.max(prev?.score ?? 0, score ?? 0) || undefined,
              avgMs: avgMs && (!prev?.avgMs || avgMs < prev.avgMs) ? avgMs : prev?.avgMs,
              maxHeight: Math.max(prev?.maxHeight ?? 0, maxHeight ?? 0) || undefined,
              dead: prev ? (prev.dead === true && dead) : dead
            });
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
  clearMemo(): void { this.memo.clear(); this.parsedCache.clear(); this.searchCache.clear(); this.freshCache.clear(); this.pagedFilteredCache.clear(); this.kidsPagedCache.clear(); }
  clearFailedCache(): void { this.failedAt.clear(); }
  clearDeeplinks(): void { this.deeplinks = null; this.deeplinksAt = 0; this.workingSitesAt = 0; }
  searchTitles(titles: CatalogTitle[], query: string, limit = 50): CatalogTitle[] { return searchCatalogTitles(titles, query, limit); }

  /** Evict expired entries from in-memory memo, parsed cache, and failure cooldown caches. */
  pruneStaleCaches(now = Date.now()): number {
    let removed = this.memo.pruneExpired(now);
    for (const [k, v] of this.parsedCache) {
      if (now - v.at >= MEMO_MS) { this.parsedCache.delete(k); removed += 1; }
    }
    for (const [k, v] of this.searchCache) {
      if (now - v.at >= 90_000) { this.searchCache.delete(k); removed += 1; }
    }
    for (const [k, v] of this.freshCache) {
      if (now - v.at >= 90_000) { this.freshCache.delete(k); removed += 1; }
    }
    for (const [k, at] of this.failedAt) {
      if (now - at >= FAILURE_COOLDOWN_MS) { this.failedAt.delete(k); removed += 1; }
    }
    for (const [k, v] of this.kidsPagedCache) {
      if (now - v.createdAt >= MEMO_MS) { this.kidsPagedCache.delete(k); removed += 1; }
    }
    return removed;
  }

  private async omdb(imdb: string): Promise<{ rt?: string; metascore?: string; rated?: string }> {
    const key = this.omdbKey();
    if (!key) return {};
    return parseOmdb(await this.get(`${OMDB}?apikey=${encodeURIComponent(key)}&i=${encodeURIComponent(imdb)}&plot=short`, false));
  }

  private getParsed<T>(key: string): T | undefined {
    const hit = this.parsedCache.get(key);
    if (!hit) return undefined;
    if (Date.now() - hit.at >= MEMO_MS) { this.parsedCache.delete(key); return undefined; }
    this.parsedCache.delete(key);
    this.parsedCache.set(key, hit);
    return hit.value as T;
  }

  private putParsed(key: string, value: unknown): void {
    setBoundedMap(this.parsedCache, key, { at: Date.now(), value }, MAX_PARSED_CACHE);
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
      const res = await fetchBuffer(fullUrl, { dispatcher: this.dispatcher, timeoutMs: 15000, allowLoopback });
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
      if (!emptyCatalog) this.memo.set(memoKey, text, Buffer.byteLength(text, 'utf8'));
      if (keep && !emptyCatalog) {
        const tmp = `${f}.${process.pid}.${++catalogTmpSeq}.tmp`;
        try {
          await fs.promises.writeFile(tmp, text);
          await fs.promises.rename(tmp, f);
        } catch {
          await fs.promises.unlink(tmp).catch(() => undefined);
        }
      }
      return text;
    } catch (err) {
      setBoundedMap(this.failedAt, fullUrl, Date.now(), MAX_FAILED);
      try {
        const text = await fs.promises.readFile(f, 'utf8');
        this.memo.set(memoKey, text, Buffer.byteLength(text, 'utf8'));
        return text;
      } catch { /* no cached file on disk */ }
      this.log.debug({ err, fullUrl }, 'catalog fetch failed');
      return null;
    }
  }

  private cachePath(fullUrl: string): string {
    return path.join(this.cacheDir, crypto.createHash('sha1').update(fullUrl).digest('hex'));
  }

  private async get(
    fullUrl: string,
    keep = true,
    force = false,
    opts?: { allowLoopback?: boolean }
  ): Promise<string | null> {
    const memoKey = 'text:' + fullUrl;
    if (!force) {
      const hit = this.memo.get(memoKey);
      if (hit !== undefined) return hit;
    }
    const failed = !force ? this.failedAt.get(fullUrl) : undefined;
    if (failed !== undefined) {
      if (Date.now() - failed < FAILURE_COOLDOWN_MS) {
        try {
          const f = this.cachePath(fullUrl);
          const text = await fs.promises.readFile(f, 'utf8');
          this.memo.set(memoKey, text, Buffer.byteLength(text, 'utf8'));
          return text;
        } catch {
          return null;
        }
      }
      this.failedAt.delete(fullUrl);
    }
    const f = this.cachePath(fullUrl);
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
            this.memo.set(memoKey, text, Buffer.byteLength(text, 'utf8'));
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
    const primaryP = this.get(urls[0], keep);
    const primaryFast = await withTimeoutFallback<{ settled: boolean; v: string | null }>(
      primaryP.then((v) => ({ settled: true, v })),
      450,
      { settled: false, v: null }
    );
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
        ? raw.map((x) => parseBrandTitle(x as Record<string, unknown>)).filter((t): t is CatalogTitle => t !== null && this.isReleased(t))
        : [];
      this.putParsed(pKey, parsed);
      return parsed;
    } catch {
      return null;
    }
  }

  async local(type: 'movie' | 'series', country: string, skip = 0): Promise<CatalogTitle[] | null> {
    const langs = languagesForCountry(country);
    if (langs.length) {
      const mKey = `local:merged:${type}:${country}`;
      let pool = this.getParsed<CatalogTitle[]>(mKey);
      if (!pool) {
        const lists = await Promise.all(langs.slice(0, 5).map((l) => this.rank(type, `new:${l}`)));
        const complete = lists.every((l) => l !== null);
        const merged = new Map<string, CatalogTitle>();
        const maxLen = Math.max(0, ...lists.map((l) => l?.length ?? 0));
        for (let i = 0; i < maxLen; i++) {
          for (const l of lists) {
            const item = l?.[i];
            if (item && !merged.has(item.id)) merged.set(item.id, item);
          }
        }
        pool = [...merged.values()];
        if (complete && pool.length) this.putParsed(mKey, pool);
      }
      const released = this.filterReleased(pool);
      if (released.length > 0) return released.slice(skip, skip + 50);
    }
    const fallbackLang = langs[0] || 'English';
    const byNewest = (a: CatalogTitle, b: CatalogTitle): number => b.released.localeCompare(a.released);
    if (await this.aio.forLanguage(type, fallbackLang, 0)) {
      return this.pagedOrThrow(
        `local:aio:${type}:${country}:${fallbackLang}:${this.aio.base()}`,
        skip,
        async (rawSkip) => {
          const url = await this.aio.catalogUrl(type, 'tmdb.language', fallbackLang, rawSkip);
          return url ? this.aio.readUrlPage(url, type, country) : null;
        },
        { sort: byNewest }
      );
    }
    return this.pagedOrThrow(
      `local:tmdb:${type}:${country}:${fallbackLang}`,
      skip,
      async (rawSkip) => {
        const url = `${TMDB_ADDON}/catalog/${type}/tmdb.language/genre=${encodeURIComponent(fallbackLang)}&sort=new${rawSkip ? `&skip=${rawSkip}` : ''}.json`;
        return tmdbPageFromText(await this.get(url), type);
      },
      { sort: byNewest }
    );
  }

  async brandPage(extra: string): Promise<CatalogTitle[] | null> {
    const [brandPath, skipStr] = (extra.startsWith('brand=') ? extra.slice(6) : extra).split('&skip=', 2);
    const skip = skipStr && /^\d+$/.test(skipStr) ? Number(skipStr) : 0;
    if (!brandPath) return [];
    // Brand feeds are fixed 100-title window files (`brand-<kind>-N.json`).
    // Windows are filtered first, concatenated, then sliced by `skip` so an
    // unreleased drop never shifts the client cursor or overlaps pages.
    return this.pagedOrThrow(
      `brand:${brandPath}`,
      skip,
      async (rawSkip) => {
        const pageNum = Math.floor(rawSkip / 100) + 1;
        const text = await this.getMirror(BRAND_BASE_MIRRORS.map((base) => `${base}${brandPath}-${pageNum}.json`), true);
        return parseBrandWindow(text);
      },
      { windowSize: 100, pageSize: 100 },
      'Brand catalog temporarily unavailable'
    );
  }

  private kidsPagedCache = new Map<string, {
    createdAt: number; at: number; items: CatalogTitle[]; seen: Set<string>; prefixPage: number; prefixDone: boolean;
    suffixSkip: number; suffixDone: boolean; inflight: Promise<void> | null; transientFailed: boolean;
  }>();

  /** One fixed-size `kidstitles/<type>` brand window (100 raw titles), or null when unavailable. */
  private async fetchKidsBrandWindow(type: 'movie' | 'series', pageNum: number, force = false): Promise<{ items: CatalogTitle[]; rawCount: number } | null> {
    const brandPath = `kidstitles/${type}`;
    const urls = BRAND_BASE_MIRRORS.map((base) => `${base}${brandPath}-${pageNum}.json`);
    const text = force && urls.length
      ? await this.get(urls[0], true, true) // bypass memo + failure cooldown for the one retry
      : await this.getMirror(urls, true);
    return parseBrandWindow(text);
  }

  /**
   * Unbounded Kids stream: curated `kidstitles/<type>` brand windows first,
   * then the large Family catalog. Pages are slices of one append-only,
   * deduplicated list so the raw `skip` cursor is stable across the seam.
   * A missing later brand window simply ends the prefix; a missing first
   * window is retryable instead of becoming a false end.
   */
  private async kidsPage(type: 'movie' | 'series', skip: number, country: string): Promise<CatalogTitle[]> {
    const key = `kids:${type}:${country}:${this.aio.base()}`;
    const now = Date.now();
    let entry = this.kidsPagedCache.get(key);
    if (!entry || now - entry.createdAt > MEMO_MS) {
      entry = {
        createdAt: now, at: now, items: [], seen: new Set(), prefixPage: 1, prefixDone: false,
        suffixSkip: 0, suffixDone: false, inflight: null, transientFailed: false
      };
      this.kidsPagedCache.set(key, entry);
      if (this.kidsPagedCache.size > 32) this.kidsPagedCache.delete(this.kidsPagedCache.keys().next().value as string);
    }
    const state = entry;
    const PAGE_SIZE = 100;
    const MAX_KIDS_ITEMS = 20_000;
    if (skip >= MAX_KIDS_ITEMS) return []; // safety cap is a finite end, not retryable
    const MAX_WINDOWS_PER_PASS = 40;
    const want = skip + PAGE_SIZE;
    const append = (list: CatalogTitle[], safeTail: boolean): void => {
      const nowMs = Date.now();
      for (const t of list) {
        if (!t.id) continue;
        const k = `${t.type}:${t.id}`;
        if (state.seen.has(k) || !this.isReleased(t, nowMs)) continue;
        if (safeTail && !isKidSafeTitle(t, type === 'series')) continue;
        state.seen.add(k);
        state.items.push(t);
      }
    };
    let budgetStopped = false;
    const pump = async (): Promise<void> => {
      state.transientFailed = false;
      budgetStopped = false;
      let windows = 0;
      while (state.items.length < want && !(state.prefixDone && state.suffixDone) && windows < MAX_WINDOWS_PER_PASS) {
        if (!state.prefixDone) {
          windows += 1;
          let win = await this.fetchKidsBrandWindow(type, state.prefixPage);
          if (!win && state.prefixPage > 1) {
            // One immediate retry separates a one-off mirror blip from the
            // confirmed end of the finite curated window set.
            win = await this.fetchKidsBrandWindow(type, state.prefixPage, true);
          }
          if (!win) {
            if (state.prefixPage === 1) {
              state.transientFailed = true;
              break;
            }
            state.prefixDone = true;
            continue;
          }
          append(win.items, false);
          if (win.rawCount < 100) state.prefixDone = true;
          state.prefixPage += 1;
          continue;
        }
        windows += 1;
        const suffixExtra = state.suffixSkip > 0 ? `genre=Family&skip=${state.suffixSkip}` : 'genre=Family';
        let page: CatalogTitle[] | null = null;
        try {
          page = await this.list(type, suffixExtra, country);
        } catch {
          state.transientFailed = true;
          break;
        }
        if (!page) {
          state.transientFailed = true;
          break;
        }
        if (page.length === 0) {
          state.suffixDone = true;
          break;
        }
        state.suffixSkip += page.length;
        append(page, true);
      }
      if (windows >= MAX_WINDOWS_PER_PASS && state.items.length < want && !(state.prefixDone && state.suffixDone)) {
        budgetStopped = true;
      }
      state.at = Date.now();
    };
    while (state.inflight) {
      try { await state.inflight; } catch { /* retried below */ }
    }
    if (state.items.length < want && !(state.prefixDone && state.suffixDone)) {
      const run = pump();
      state.inflight = run;
      try { await run; } finally { state.inflight = null; }
    }
    state.at = Date.now();
    const page = state.items.slice(skip, skip + PAGE_SIZE);
    if ((state.transientFailed || budgetStopped) && page.length === 0) {
      throw new Error('Kids catalog temporarily unavailable');
    }
    return page;
  }

  async list(type: 'movie' | 'series', extra: string, country = '', opts?: { fastOnly?: boolean }): Promise<CatalogTitle[] | null> {
    const skip = Number(/(?:^|&)skip=(\d+)$/.exec(extra)?.[1] ?? 0);
    const rest = extra.replace(/(?:^|&)skip=\d+$/, '');
    const cacheable = !rest.startsWith('search=');
    const fastTag = opts?.fastOnly && rest.startsWith('person=') ? ':fast' : '';
    const parsedKey = cacheable ? `list:${type}:${extra}:${country}:${this.aio.base()}${fastTag}` : '';
    if (parsedKey) {
      const hit = this.getParsed<CatalogTitle[]>(parsedKey);
      if (hit !== undefined) return hit;
    }
    const rawRes = await this.listUncached(type, extra, country, skip, rest, opts);
    const res = rawRes ? this.filterReleased(rawRes) : rawRes;
    if (parsedKey && res && res.length > 0) this.putParsed(parsedKey, res);
    return res;
  }

  private async listUncached(
    type: 'movie' | 'series',
    extra: string,
    country: string,
    skip: number,
    rest: string,
    opts?: { fastOnly?: boolean }
  ): Promise<CatalogTitle[] | null> {
    if (extra.startsWith(AIO_ROW_PREFIX)) {
      const spec = extra.slice(AIO_ROW_PREFIX.length).split('&skip=')[0];
      if (!this.aio.base()) return [];
      return this.pagedOrThrow(
        `aio:row:${type}:${spec}:${country}:${this.aio.base()}`,
        skip,
        (rawSkip) => this.aio.listSpecPage(spec, rawSkip, country)
      );
    }
    if (rest === 'kids' || rest.startsWith('kids=')) {
      const spec = rest.startsWith('kids=') ? rest.slice(5).split('&')[0] : '';
      const kidsType: 'movie' | 'series' = spec === 'series' ? 'series' : spec === 'movie' ? 'movie' : type;
      return this.kidsPage(kidsType, skip, country);
    }
    if (rest.startsWith('brand=')) {
      const brandRows = await this.brandPage(extra);
      if (brandRows === null) throw new Error('Brand catalog temporarily unavailable');
      return brandRows;
    }
    if (rest.startsWith('local=')) return this.local(type, rest.slice(6), skip);
    if (rest.startsWith('rank=')) {
      const ranked = await this.rank(type, rest.slice(5));
      return ranked ? ranked.slice(skip, skip + 50) : null;
    }
    if (rest.startsWith('person=')) {
      const person = decodeURIComponent(rest.slice(7));
      const spec = await this.aio.personExtra(type, person);
      if (spec && this.aio.base()) {
        const specPath = spec.slice(AIO_ROW_PREFIX.length).split('&skip=')[0];
        const page = await this.filteredPaged(
          `aio:person:${type}:${specPath}:${country}:${this.aio.base()}`,
          skip,
          (rawSkip) => this.aio.listSpecPage(specPath, rawSkip, country)
        );
        if (page && (page.length > 0 || skip > 0)) return page;
      }
      return this.personCredits(type, person, skip, opts);
    }
    if (rest.startsWith('search=')) {
      const sKey = `${type}:${rest}:${country}:${this.aio.base()}`;
      const hit = this.searchCache.get(sKey);
      if (hit && Date.now() - hit.at < 90_000) return skip > 0 ? hit.value.slice(skip, skip + 50) : hit.value;
      const pending = this.searchInflight.get(sKey);
      if (pending) {
        const full = await pending;
        return full && skip > 0 ? full.slice(skip, skip + 50) : full;
      }
      const run = (async (): Promise<CatalogTitle[] | null> => {
        const cinemetaP = this.get(`${CINEMETA}/catalog/${type}/top/${rest}.json`, false)
          .then((text) => (text ? parseCinemetaList(text, type) : null))
          .catch(() => null);
        let result: CatalogTitle[] | null = null;
        if (this.aio.base()) {
          const aioP = this.aio.search(type, decodeURIComponent(rest.slice(7)), country).catch(() => null);
          const timedAio = await withTimeoutFallback(aioP, 2500, null);
          if (timedAio?.length) result = timedAio;
          else {
            result = await cinemetaP;
            if (!result?.length) result = await aioP;
          }
        } else {
          result = await cinemetaP;
        }
        if (result) result = this.filterReleased(result);
        if (result && result.length > 0) setBoundedMap(this.searchCache, sKey, { at: Date.now(), value: result }, 128);
        return result;
      })().finally(() => {
        this.searchInflight.delete(sKey);
      });
      this.searchInflight.set(sKey, run);
      const full = await run;
      return full && skip > 0 ? full.slice(skip, skip + 50) : full;
    }
    if (rest.startsWith('lang:')) {
      const [lang, ...flags] = rest.slice(5).split('&');
      const rawGenreFlag = flags.find((f) => f.startsWith('genre='))?.slice(6) ?? '';
      let genreFlag = rawGenreFlag;
      try { genreFlag = decodeURIComponent(rawGenreFlag); } catch { /* keep raw */ }
      const sortNew = flags.includes('sort=new');
      const sortRated = flags.includes('sort=rated') || flags.includes('sort=classics');
      if (genreFlag) {
        const sortMode = sortNew ? 'new' : flags.includes('sort=classics') ? 'classics' : sortRated ? 'rated' : 'popular';
        const gKey = `lang:${type}:genre:${genreFlag}:${lang}:${sortMode}`;
        const wantGenre = genreFlag.toLowerCase();
        const classicsOnly = flags.includes('sort=classics');
        const sort = sortNew
          ? (a: CatalogTitle, b: CatalogTitle): number => (b.released || b.year || '').localeCompare(a.released || a.year || '')
          : sortRated
            ? (a: CatalogTitle, b: CatalogTitle): number => (parseFloat(b.rating || '0') || 0) - (parseFloat(a.rating || '0') || 0)
            : undefined;
        return this.pagedOrThrow(
          gKey,
          skip,
          async (rawSkip) => {
            const url = `${TMDB_ADDON}/catalog/${type}/tmdb.language/genre=${encodeURIComponent(lang)}${rawSkip ? `&skip=${rawSkip}` : ''}.json`;
            return tmdbPageFromText(await this.get(url, true), type);
          },
          {
            windowSize: 20,
            sort,
            accept: (t) => {
              if (!(t.genres ?? '').toLowerCase().split(/\s*·\s*/).some((g) => g === wantGenre)) return false;
              if (!classicsOnly) return true;
              const y = itemYear(t);
              return y > 0 && y <= 2000;
            }
          }
        );
      }
      if (sortRated) {
        const langKey = `lang:${type}:${flags.includes('sort=classics') ? 'classics' : 'rated'}:${lang}`;
        const cachedPool = this.getParsed<CatalogTitle[]>(langKey);
        if (cachedPool) return this.filterReleased(cachedPool).slice(skip, skip + 50);
        const ranked = await this.rank(type, `popular:${lang}`);
        if (ranked) {
          let pool = [...ranked];
          if (flags.includes('sort=classics')) pool = filterClassics(pool);
          pool = this.filterReleased(pool);
          pool.sort((a, b) => (parseFloat(b.rating || '0') || 0) - (parseFloat(a.rating || '0') || 0));
          if (pool.length) this.putParsed(langKey, pool);
          return pool.slice(skip, skip + 50);
        }
      }
      if (sortNew) {
        const ranked = await this.rank(type, `new:${lang}`);
        if (ranked) return ranked.slice(skip, skip + 50);
      } else if (await this.aio.forLanguage(type, lang, 0)) {
        return this.pagedOrThrow(
          `aio:lang:${type}:${lang}:${country}:${this.aio.base()}`,
          skip,
          async (rawSkip) => {
            const url = await this.aio.catalogUrl(type, 'tmdb.language', lang, rawSkip);
            return url ? this.aio.readUrlPage(url, type, country) : null;
          }
        );
      }
      return this.pagedOrThrow(
        `tmdb:lang:${type}:${lang}:${sortNew ? 'new' : ''}`,
        skip,
        async (rawSkip) => {
          const url = `${TMDB_ADDON}/catalog/${type}/tmdb.language/genre=${encodeURIComponent(lang)}${sortNew ? '&sort=new' : ''}${rawSkip ? `&skip=${rawSkip}` : ''}.json`;
          return tmdbPageFromText(await this.get(url), type);
        },
        sortNew ? { sort: (a: CatalogTitle, b: CatalogTitle): number => b.released.localeCompare(a.released) } : undefined
      );
    }
    if (rest === 'rated' || rest === 'classics') return this.curated(type, rest, country, skip);
    if (rest === 'new' || rest === 'genre=New') {
      const fKey = `fresh:${type}:${country}`;
      const hit = this.freshCache.get(fKey);
      let all = hit && Date.now() - hit.at < 90_000 ? hit.value : null;
      if (!all) {
        const pending = this.freshInflight.get(fKey);
        const run = pending ?? this.fresh(type, country).then((rows) => {
          setBoundedMap(this.freshCache, fKey, { at: Date.now(), value: rows }, 64);
          return rows;
        }).finally(() => { this.freshInflight.delete(fKey); });
        if (!pending) this.freshInflight.set(fKey, run);
        all = await run;
      }
      return this.filterReleased(all).slice(skip, skip + 50);
    }

    // Source selection is deterministic per request: a real AIO catalog URL
    // means AIO for every skip; only a missing AIO catalog falls back to Cinemeta.
    const { genreExtra, sort } = splitGenreExtra(rest);
    const classicsOnly = sort === 'classics';
    const sortFn = sort === 'new'
      ? (a: CatalogTitle, b: CatalogTitle): number => (b.released || b.year || '').localeCompare(a.released || a.year || '')
      : sort === 'rated' || classicsOnly
        ? (a: CatalogTitle, b: CatalogTitle): number => (parseFloat(b.rating || '0') || 0) - (parseFloat(a.rating || '0') || 0)
        : undefined;
    if (await this.aio.forList(type, genreExtra)) {
      return this.pagedOrThrow(
        `aio:list:${type}:${genreExtra}:${sort}:${country}:${this.aio.base()}`,
        skip,
        async (rawSkip) => {
          const ex = genreExtra ? `${genreExtra}${rawSkip ? `&skip=${rawSkip}` : ''}` : rawSkip ? `skip=${rawSkip}` : '';
          const url = await this.aio.forList(type, ex);
          return url ? this.aio.readUrlPage(url, type, country) : null;
        },
        sortFn ? {
          sort: sortFn,
          accept: classicsOnly ? (t) => { const y = itemYear(t); return y > 0 && y <= 2000; } : undefined
        } : undefined
      );
    }
    const mapped = cinemetaExtra(type, genreExtra);
    if (!sortFn) {
      return this.pagedOrThrow(
        `cinemeta:genre:${type}:${rest}:${country}`,
        skip,
        async (rawSkip) => {
          const pageExtra = `${mapped}${rawSkip ? `${mapped ? '&' : ''}skip=${rawSkip}` : ''}`;
          const url = `${CINEMETA}/catalog/${type}/top${pageExtra ? '/' + pageExtra : ''}.json`;
          const read = (text: string | null): { items: CatalogTitle[]; rawCount: number } | null => {
            if (!text) return null;
            try {
              const parsed = JSON.parse(text) as { metas?: unknown } | null;
              if (!parsed || !Array.isArray(parsed.metas)) return null;
              return { items: parseCinemetaList(text, type), rawCount: parsed.metas.length };
            } catch {
              return null;
            }
          };
          let text = await this.get(url, true);
          if (!text) return null;
          const out = read(text);
          if (out) return out;
          // A CDN/gateway HTML 200 may have been cached as a "successful"
          // response. Refetch once with force instead of pinning the bad body.
          return read(await this.get(url, true, true));
        }
      );
    }
    const text = await this.get(`${CINEMETA}/catalog/${type}/top${mapped ? '/' + mapped : ''}.json`, true);
    if (!text) throw new Error('Catalog temporarily unavailable');
    let parsedRows: CatalogTitle[] | null = null;
    try {
      const parsed = JSON.parse(text) as { metas?: unknown } | null;
      if (parsed && Array.isArray(parsed.metas)) parsedRows = parseCinemetaList(text, type);
    } catch { /* malformed upstream body is retryable */ }
    if (!parsedRows) throw new Error('Catalog temporarily unavailable');
    let rows = this.filterReleased(parsedRows);
    if (classicsOnly) rows = rows.filter((t) => { const y = itemYear(t); return y > 0 && y <= 2000; });
    if (sortFn) rows = [...rows].sort(sortFn);
    return rows.slice(skip, skip + 50);
  }

  /** An actor's filmography: fast-first parallel Cinemeta + TMDB + Wikidata/TVMaze credits with instant background upgrade. */
  async personCredits(type: 'movie' | 'series', name: string, skip = 0, opts?: { fastOnly?: boolean }): Promise<CatalogTitle[]> {
    const clean = name.trim();
    if (!clean) return [];
    const fastOnly = Boolean(opts?.fastOnly);
    const pKey = `person:${type}:${clean.toLowerCase()}:${skip}`;
    const pFastKey = `personFast:${type}:${clean.toLowerCase()}:${skip}`;
    const hit = this.getParsed<CatalogTitle[]>(pKey);
    if (hit && hit.length > 0) return hit;
    if (fastOnly) {
      const fastHit = this.getParsed<CatalogTitle[]>(pFastKey);
      if (fastHit && fastHit.length > 0) return fastHit;
    }

    const cleanFastFallback = (rawItems: CatalogTitle[]): CatalogTitle[] => {
      const ranked = rankPersonFallbackTitles(rawItems, clean);
      const titled = ranked.filter((t) => !/^untitled\b/i.test(t.name.trim()));
      return titled.length > 0 ? titled : ranked;
    };

    const rawKey = `personRaw:${clean.toLowerCase()}`;
    let raw = this.getParsed<RawPersonCreditsResult>(rawKey);
    if (!raw) {
      const diskRaw = readDiskPersonRaw(clean);
      if (diskRaw) {
        raw = diskRaw;
        this.putParsed(rawKey, diskRaw);
      }
    }
    const needRaw = !raw || !raw.wikidataDone || (type === 'series' && !raw.tvmazeDone);
    const enc = encodeURIComponent(clean);

    const buildFromRaw = async (sourceRaw: RawPersonCreditsResult, fastItems: CatalogTitle[]): Promise<CatalogTitle[]> => {
      if (!sourceRaw.items.length) return [];
      const nowMs = Date.now();
      const releasedItems = sourceRaw.items.filter((e) => this.isReleased(e as unknown as CatalogTitle, nowMs));
      const page = buildPersonCatalogTitles(type, releasedItems, skip);
      if (!page.length) return [];
      const enriched = await this.enrichPersonTitles(type, page);
      return fastItems.length ? mergePersonCreditsLists(enriched, fastItems) : enriched;
    };

    if (raw && !needRaw && raw.items.length > 0) {
      const built = await buildFromRaw(raw, []);
      if (built.length) {
        this.putParsed(pKey, built);
        return built;
      }
    }

    const fastCinemetaP: Promise<CatalogTitle[]> = skip === 0
      ? withTimeoutFallback(
          this.get(`${CINEMETA}/catalog/${type}/top/search=${enc}.json`, true)
            .then((txt) => (txt ? cleanFastFallback(parseCinemetaList(txt, type)) : []))
            .catch(() => [] as CatalogTitle[]),
          1200,
          [] as CatalogTitle[]
        )
      : Promise.resolve([] as CatalogTitle[]);

    const fastTmdbP: Promise<CatalogTitle[]> = skip === 0
      ? withTimeoutFallback(
          this.get(`${TMDB_ADDON}/catalog/${type}/tmdb.top/search=${enc}.json`, true)
            .then((txt) => (txt ? cleanFastFallback(parseTmdbAddonList(txt, type)) : []))
            .catch(() => [] as CatalogTitle[]),
          1000,
          [] as CatalogTitle[]
        )
      : Promise.resolve([] as CatalogTitle[]);

    // Race Cinemeta + TMDB search: return first non-empty + 80ms coalesce grace to merge both cleanly.
    const fastItemsP: Promise<CatalogTitle[]> = skip === 0
      ? new Promise<CatalogTitle[]>((resolve) => {
          let cDone = false;
          let tDone = false;
          let cItems: CatalogTitle[] = [];
          let tItems: CatalogTitle[] = [];
          let settled = false;
          let grace: ReturnType<typeof setTimeout> | null = null;
          const finish = (): void => {
            if (settled) return;
            settled = true;
            if (grace) clearTimeout(grace);
            const merged = cItems.length && tItems.length
              ? mergePersonCreditsLists(cItems, tItems)
              : cItems.length ? cItems : tItems;
            resolve(merged);
          };
          const armGrace = (): void => {
            if (cDone && tDone) finish();
            else if (!grace) {
              grace = setTimeout(finish, 80);
              grace.unref?.();
            }
          };
          void fastCinemetaP.then((arr) => {
            cDone = true;
            cItems = arr;
            if (arr.length) armGrace();
            else if (tDone) finish();
          });
          void fastTmdbP.then((arr) => {
            tDone = true;
            tItems = arr;
            if (arr.length) armGrace();
            else if (cDone) finish();
          });
        })
      : Promise.resolve([] as CatalogTitle[]);

    if (fastOnly) {
      const fastItems = await fastItemsP;
      if (fastItems.length) this.putParsed(pFastKey, fastItems);
      return fastItems;
    }

    const rawJobP: Promise<RawPersonCreditsResult> = needRaw
      ? fetchRawPersonCredits(this.dispatcher, type, clean, raw)
          .then((nextRaw) => {
            if (nextRaw.items.length > 0) {
              this.putParsed(rawKey, nextRaw);
              writeDiskPersonRaw(clean, nextRaw);
            }
            return nextRaw;
          })
          .catch(() => raw ?? { wikidataDone: false, tvmazeDone: false, items: [] })
      : Promise.resolve(raw!);

    let list: CatalogTitle[] = [];
    if (skip === 0) {
      const fastItems = await fastItemsP;
      if (fastItems.length >= 1) {
        const racedRaw = await withTimeoutFallback<RawPersonCreditsResult | null>(rawJobP, 120, null);
        if (racedRaw) {
          const built = await buildFromRaw(racedRaw, fastItems);
          list = built.length ? built : fastItems;
        } else {
          list = fastItems;
          const prevSig = fastItems.map((x) => x.id).join(',');
          void rawJobP.then(async (doneRaw) => {
            const upgraded = await buildFromRaw(doneRaw, fastItems);
            if (!upgraded.length) return;
            this.putParsed(pKey, upgraded);
            const nextSig = upgraded.map((x) => x.id).join(',');
            if (nextSig !== prevSig) {
              this.eventEmitter?.('person:enriched', { type, name: clean, skip, count: upgraded.length, items: upgraded.slice(0, 60) });
            }
          }).catch(() => undefined);
        }
      } else {
        const doneRaw = await rawJobP;
        const built = await buildFromRaw(doneRaw, fastItems);
        list = built.length ? built : fastItems;
      }
    } else {
      const doneRaw = await rawJobP;
      list = await buildFromRaw(doneRaw, []);
    }

    if (!list.length && skip === 0) {
      const tmdbFallback = await fastTmdbP;
      list = tmdbFallback;
    }
    if (list.length) this.putParsed(pKey, list);
    return list;
  }

  private async enrichPersonTitles(type: 'movie' | 'series', list: CatalogTitle[]): Promise<CatalogTitle[]> {
    const out = list.map((t) => ({ ...t }));
    const unlabeled = out.filter((t) => !t.name).slice(0, 6);
    if (unlabeled.length) {
      await Promise.allSettled(unlabeled.map(async (t) => {
        const txt = await withTimeoutFallback(this.get(`${CINEMETA}/meta/${type}/${t.id}.json`, true), 850, null);
        if (!txt) return;
        try {
          const raw = (JSON.parse(txt) as { meta?: Record<string, unknown> }).meta;
          if (!raw) return;
          const meta = parseCinemetaMeta(raw, type);
          if (meta.name) t.name = meta.name;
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
      }));
    }
    return out.filter((t) => t.name);
  }

  async curated(type: 'movie' | 'series', kind: 'rated' | 'classics', country = '', skip = 0): Promise<CatalogTitle[]> {
    const cKey = `curated:${type}:${kind}:${country}`;
    let all = this.getParsed<CatalogTitle[]>(cKey);
    if (!all) {
      const langs = (country ? languagesForCountry(country) : []).slice(0, 3);
      const buckets: CatalogTitle[][] = [];
      const [ratedText, topText, yearText, ranked] = await Promise.all([
        this.get(`${CINEMETA}/catalog/${type}/imdbRating.json`, true),
        this.get(`${CINEMETA}/catalog/${type}/top.json`, true),
        this.get(`${CINEMETA}/catalog/${type}/year/genre=2000.json`, true),
        Promise.all(langs.map((l) => withTimeoutFallback(this.rank(type, `popular:${l}`).catch(() => null), 1200, null)))
      ]);
      for (const pop of ranked) if (pop?.length) buckets.push(pop);
      if (!buckets.length) {
        const aioUrl = await withTimeoutFallback(this.aio.forList(type, '').catch(() => null), 1000, null);
        const txt = aioUrl ? await withTimeoutFallback(this.get(aioUrl, true), 1200, null) : null;
        const parsed = txt ? parseAioList(txt, type, country) : null;
        if (parsed?.length) buckets.push(parsed);
      }
      if (ratedText) buckets.push(parseCinemetaList(ratedText, type));
      if (topText) buckets.push(parseCinemetaList(topText, type));
      if (yearText) buckets.push(parseCinemetaList(yearText, type));
      const merged = new Map<string, CatalogTitle>();
      for (const b of buckets) for (const t of b) if (t.id && !merged.has(t.id)) merged.set(t.id, t);
      all = this.filterReleased([...merged.values()]);
      if (kind === 'classics') all = filterClassics(all);
      all.sort((a, b) => (parseFloat(b.rating || '0') || 0) - (parseFloat(a.rating || '0') || 0));
      if (all.length) this.putParsed(cKey, all);
    }
    return this.filterReleased(all).slice(skip, skip + 50);
  }

  async fresh(type: 'movie' | 'series', country = ''): Promise<CatalogTitle[]> {
    const nowMs = Date.now();
    const yr = new Date(nowMs).getFullYear();
    const years = [yr, yr - 1];
    const found = new Map<string, CatalogTitle>();

    if (await this.aio.forYear(type, yr, 0)) {
      const urls = (await Promise.all(years.flatMap((y) => [0, 20, 40, 60, 80].map((s) => this.aio.forYear(type, y, s)))))
        .filter((u): u is string => Boolean(u));
      const pages = await Promise.allSettled(urls.map((u) => this.get(u, true)));
      for (const r of pages) {
        if (r.status === 'fulfilled' && r.value) {
          for (const t of parseAioList(r.value, type, country)) if (this.isNew(t, nowMs) && !found.has(t.id)) found.set(t.id, t);
        }
      }
      if (found.size > 0) {
        return this.filterReleased([...found.values()], nowMs).sort((a, b) => b.released.localeCompare(a.released));
      }
    }

    const urls = years.flatMap((y) => [0, 50].map((s) => `${CINEMETA}/catalog/${type}/year/genre=${y}${s ? '&skip=' + s : ''}.json`));
    const pages = await Promise.allSettled(urls.map((u) => this.get(u)));
    for (const r of pages) {
      if (r.status === 'fulfilled' && r.value) {
        for (const t of parseCinemetaList(r.value, type)) if (this.isNew(t, nowMs)) found.set(t.id, t);
      }
    }
    return this.filterReleased([...found.values()], nowMs).sort((a, b) => b.released.localeCompare(a.released));
  }

  private isNew(t: CatalogTitle, nowMs = Date.now()): boolean {
    if (t.released.length < 10) return false;
    const age = (nowMs - Date.parse(t.released.slice(0, 10))) / 86400000;
    return age >= 0 && age <= 200;
  }

  private isReleased(t: CatalogTitle, nowMs = Date.now()): boolean {
    const y = Number(YEAR_4_RE.exec(t.released || t.year || '')?.[1] ?? 0);
    if (!y) return true;
    const cur = utcYearOf(nowMs);
    if (y < cur) return true;
    if (y > cur) return false;
    const full = /^(\d{4})-(\d{2})-(\d{2})/.exec(t.released || '');
    return !full || Date.UTC(Number(full[1]), Number(full[2]) - 1, Number(full[3])) <= nowMs;
  }

  private filterReleased(list: CatalogTitle[], nowMs = Date.now()): CatalogTitle[] {
    return list.filter((t) => this.isReleased(t, nowMs));
  }

  private fetchTmdbMetaRaw(type: 'movie' | 'series', cleanId: string): Promise<string | null> {
    const tmdbKey = `${type}:${cleanId}`;
    const existing = this.tmdbMetaInflight.get(tmdbKey);
    if (existing) return existing;
    const p = this.get(`${TMDB_ADDON}/meta/${type}/${encodeURIComponent(cleanId)}.json`, true)
      .catch(() => null)
      .finally(() => {
        if (this.tmdbMetaInflight.get(tmdbKey) === p) this.tmdbMetaInflight.delete(tmdbKey);
      });
    this.tmdbMetaInflight.set(tmdbKey, p);
    return p;
  }

  /** Ensure every cast member for a title gets character/portrait metadata (TMDB -> Wikipedia/TVMaze). */
  async castMeta(
    type: 'movie' | 'series',
    id: string,
    fallbackNames: string[] = []
  ): Promise<NonNullable<CatalogTitle['people']>> {
    const cleanId = id.trim();
    if (!cleanId) return [];
    let cachedKey: string | null = null;
    let cachedVal: CatalogTitle | null = null;
    const prefix = `${type}:${cleanId}:`;
    for (const [k, v] of this.metaCache) {
      if (k.startsWith(prefix)) {
        cachedKey = k;
        cachedVal = v.value;
        break;
      }
    }
    let people: NonNullable<CatalogTitle['people']> = cachedVal?.people
      ? cachedVal.people.map((p) => ({ ...p }))
      : [];

    const hasTopPhotos = people.length > 0 && people.slice(0, 10).every((p) => Boolean(p.photo));
    if (!hasTopPhotos && !cleanId.startsWith('kitsu:')) {
      const tmdbText = await withTimeoutFallback(this.fetchTmdbMetaRaw(type, cleanId), 4000, null);
      if (tmdbText) {
        try {
          const raw = (JSON.parse(tmdbText) as { meta?: Record<string, unknown> }).meta;
          if (raw) {
            const parsed = extractPeopleFromAppExtras(raw, true);
            if (parsed?.length) {
              if (!people.length) {
                people = parsed;
              } else {
                const byName = new Map(parsed.map((p) => [p.name.toLowerCase(), p]));
                people = people.map((p) => {
                  const hit = byName.get(p.name.toLowerCase());
                  return hit ? { name: p.name, character: p.character || hit.character, photo: p.photo || hit.photo } : p;
                });
              }
            }
          }
        } catch { /* ignore bad tmdb json */ }
      }
    }

    if (!people.length) {
      const seen = new Set<string>();
      const seedNames = [...(cachedVal?.cast ?? []), ...fallbackNames];
      for (const rawName of seedNames) {
        const cleanName = String(rawName ?? '').trim();
        const k = cleanName.toLowerCase();
        if (!cleanName || seen.has(k)) continue;
        seen.add(k);
        people.push({ name: cleanName });
        if (people.length >= 16) break;
      }
    }
    if (!people.length) return [];

    const missing = people.slice(0, 12).filter((p) => !p.photo).map((p) => p.name);
    if (missing.length) {
      const photos = await resolvePersonPhotos(this.dispatcher, missing);
      people = people.map((p) => (p.photo || !photos[p.name] ? p : { ...p, photo: photos[p.name] }));
    }

    if (cachedKey && cachedVal) {
      this.metaCache.set(cachedKey, {
        at: Date.now(),
        value: {
          ...cachedVal,
          people,
          cast: cachedVal.cast?.length ? cachedVal.cast : people.map((p) => p.name)
        }
      });
    }
    return people;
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

      const cleanId = id.trim();
      const encId = encodeURIComponent(cleanId);
      const skipCinemeta = cleanId.startsWith('tmdb:') || cleanId.startsWith('kitsu:');
      const safeParseMeta = (rawTxt: string | null): Record<string, unknown> | null => {
        if (!rawTxt) return null;
        try {
          const parsed = JSON.parse(rawTxt) as { meta?: unknown } | null;
          const m = parsed && typeof parsed === 'object' ? parsed.meta : null;
          return m && typeof m === 'object' && !Array.isArray(m) ? (m as Record<string, unknown>) : null;
        } catch {
          return null;
        }
      };

      let tmdbRawP: Promise<string | null> | null = hasCustomAio
        ? null
        : this.fetchTmdbMetaRaw(type, cleanId);
      const [cinemetaText, aioMeta, omdbRatings] = await Promise.all([
        skipCinemeta ? Promise.resolve(null) : this.get(`${CINEMETA}/meta/${type}/${encId}.json`),
        hasCustomAio ? this.aio.meta(type, cleanId, country) : Promise.resolve(null),
        wantOmdb ? this.omdb(cleanId).catch(() => emptyOmdb) : Promise.resolve(emptyOmdb)
      ]);
      const base = safeParseMeta(cinemetaText);
      const hasBaseName = Boolean(base && typeof base.name === 'string' && base.name.trim());
      if (!tmdbRawP && (!aioMeta || !aioMeta.ageRating || !aioMeta.people?.length)) {
        tmdbRawP = this.fetchTmdbMetaRaw(type, cleanId);
      }
      const hasPrimary = Boolean(hasBaseName || aioMeta);
      let tmdbSettled = false;
      const tmdbTrackedP = tmdbRawP ? tmdbRawP.then((val) => { tmdbSettled = true; return val; }) : null;
      const tmdbText: string | null = tmdbTrackedP ? await withTimeoutFallback(tmdbTrackedP, hasPrimary ? 120 : 5000, null) : null;

      const extra = safeParseMeta(tmdbText);
      if (!base && !aioMeta && !extra) return null;
      try {
        const merged: Record<string, unknown> = { ...(extra ?? {}), ...(base ?? {}) };
        if (!String(merged.name ?? '').trim() && extra?.name) merged.name = extra.name;
        if (extra?.ageRating !== undefined) merged.ageRating = extra.ageRating;
        if (extra?.app_extras !== undefined) merged.app_extras = extra.app_extras;
        if (!merged.moviedb_id && extra?.id) merged.moviedb_id = String(extra.id).replace(/^tmdb:/, '');
        const rawImdb = String(merged.imdb_id ?? extra?.imdb_id ?? '').trim();
        if (/^tt\d+$/i.test(rawImdb) && !/^tt\d+$/i.test(String(merged.id ?? ''))) merged.id = rawImdb;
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
          const people = extractPeopleFromAppExtras(merged);
          if (people) {
            out.people = people;
            if (!out.cast?.length) out.cast = people.map((p) => p.name);
          }
        }
        if (type === 'movie' && out.genres.includes('Animation') && !out.anime) {
          const animeP = this.isAnime(out.id).catch(() => false);
          if (await withTimeoutFallback(animeP, 80, false)) {
            out.anime = true;
          } else {
            void animeP.then((isAn) => {
              if (!isAn) return;
              const cur = this.metaCache.get(cacheKey)?.value;
              if (cur && !cur.anime) {
                const nextAnime: CatalogTitle = { ...cur, anime: true };
                this.metaCache.set(cacheKey, { at: Date.now(), value: nextAnime });
                this.eventEmitter?.('meta:enriched', { type, id: cleanId, country, meta: nextAnime });
              }
            });
          }
        }
        setBoundedMap(this.metaCache, cacheKey, { at: Date.now(), value: out }, 500);
        if (tmdbTrackedP && !tmdbSettled && !tmdbText) {
          void tmdbTrackedP.then((lateText) => {
            if (!lateText) return;
            try {
              const late = JSON.parse(lateText).meta as Record<string, unknown> | undefined;
              const cur = late && this.metaCache.get(cacheKey)?.value;
              if (!cur || !late) return;
              const upgraded: CatalogTitle = { ...cur };
              if (!upgraded.tmdb && late.id) upgraded.tmdb = String(late.id).replace(/^tmdb:/, '');
              if (!upgraded.ageRating && late.ageRating) upgraded.ageRating = String(late.ageRating);
              if (!upgraded.people?.length) {
                const people = extractPeopleFromAppExtras(late);
                if (people) {
                  upgraded.people = people;
                  if (!upgraded.cast?.length) upgraded.cast = people.map((p) => p.name);
                }
              }
              this.metaCache.set(cacheKey, { at: Date.now(), value: upgraded });
              this.eventEmitter?.('meta:enriched', { type, id: cleanId, country, meta: upgraded });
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
      skips.map((skip) => this.get(`${KITSU}/catalog/anime/${catalog}${skip ? (catalog.includes('/') ? '&skip=' : '/skip=') + skip : ''}.json`))
    );
    const out = new Map<string, CatalogTitle>();
    const nowMs = Date.now();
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
          if (this.isReleased(t, nowMs)) out.set(t.id, t);
        }
      } catch { /* bad page */ }
    }
    return [...out.values()];
  }

  private pagedFilteredCache = new Map<string, {
    at: number; items: CatalogTitle[]; seen: Set<string>; rawOffset: number; exhausted: boolean;
    inflight: Promise<void> | null; transientFailed: boolean; frozen: number; lastSignature: string;
  }>();

  /**
   * Paged upstream source whose pages are filtered (released/optional accept)
   * before slicing. `skip` indexes the filtered sequence, so every page is
   * contiguous even when the source drops or rejects entries.
   * Sorted listings fetch a bounded snapshot (20 windows per pass) and merge
   * only the unserved tail, so pages are stable and a request never scans the
   * entire upstream catalog synchronously.
   */
  private async pagedOrThrow(
    key: string,
    skip: number,
    fetchWindow: (rawSkip: number) => Promise<{ items: CatalogTitle[]; rawCount: number; rawSignature?: string } | null>,
    opts?: FilteredPageOpts,
    message = 'Catalog temporarily unavailable'
  ): Promise<CatalogTitle[]> {
    const page = await this.filteredPaged(key, skip, fetchWindow, opts);
    if (page === null) throw new Error(message);
    return page;
  }

  private async filteredPaged(
    key: string,
    skip: number,
    fetchWindow: (rawSkip: number) => Promise<{ items: CatalogTitle[]; rawCount: number; rawSignature?: string } | null>,
    opts?: FilteredPageOpts
  ): Promise<CatalogTitle[] | null> {
    const now = Date.now();
    let entry = this.pagedFilteredCache.get(key);
    if (!entry || now - entry.at > MEMO_MS) {
      entry = { at: now, items: [], seen: new Set(), rawOffset: 0, exhausted: false, inflight: null, transientFailed: false, frozen: 0, lastSignature: '' };
      this.pagedFilteredCache.set(key, entry);
      if (this.pagedFilteredCache.size > 64) this.pagedFilteredCache.delete(this.pagedFilteredCache.keys().next().value as string);
    }
    const state = entry;
    const pageSize = opts?.pageSize ?? 50;
    const want = skip + pageSize;
    const PLAIN_WINDOWS_PER_PASS = 40;
    const SORT_WINDOWS_PER_PASS = 20;
    let stoppedEarly = false;
    const takePage = (res: { items: CatalogTitle[]; rawCount: number; rawSignature?: string }, into: CatalogTitle[]): boolean => {
      const rawCount = res.rawCount;
      if (rawCount <= 0) { state.exhausted = true; return false; }
      const signature = res.rawSignature || res.items.map((t) => t.id).join('\u0001') || `raw:${rawCount}`;
      if (signature && signature === state.lastSignature) { state.exhausted = true; return false; }
      state.lastSignature = signature;
      state.rawOffset += rawCount;
      if (opts?.windowSize && rawCount < opts.windowSize) state.exhausted = true;
      const nowMs = Date.now();
      const accept = opts?.accept;
      for (const t of res.items) {
        if (!t.id || state.seen.has(t.id) || !this.isReleased(t, nowMs)) continue;
        if (accept && !accept(t)) continue;
        state.seen.add(t.id);
        into.push(t);
      }
      return true;
    };
    const pumpPlain = async (): Promise<void> => {
      state.transientFailed = false;
      let used = 0;
      // A deep skip must not walk an unbounded number of upstream windows in
      // one request. Stop at the same bounded-pass scale as sorted sources;
      // the next retry continues from the cached raw offset.
      while (!state.exhausted && state.items.length < want && used < PLAIN_WINDOWS_PER_PASS) {
        used += 1;
        const res = await fetchWindow(state.rawOffset);
        if (!res) { state.transientFailed = true; break; }
        takePage(res, state.items);
      }
      state.at = Date.now();
    };
    const pumpSorted = async (): Promise<void> => {
      state.transientFailed = false;
      let used = 0;
      while (!state.exhausted && state.items.length < want && used < SORT_WINDOWS_PER_PASS) {
        const batch: CatalogTitle[] = [];
        const budget = SORT_WINDOWS_PER_PASS - used;
        let fetched = 0;
        while (!state.exhausted && fetched < budget) {
          const res = await fetchWindow(state.rawOffset);
          if (!res) { state.transientFailed = true; break; }
          fetched += 1;
          used += 1;
          takePage(res, batch);
        }
        if (batch.length) {
          const prefixLen = Math.min(state.frozen, state.items.length);
          const prefix = state.items.slice(0, prefixLen);
          const tail = state.items.slice(prefixLen).concat(batch).sort(opts!.sort!);
          state.items = prefix.concat(tail);
        }
        if (state.transientFailed || state.exhausted) break;
      }
      state.at = Date.now();
    };
    while (state.inflight) await state.inflight;
    if (!state.exhausted && state.items.length < want) {
      const pump = opts?.sort ? pumpSorted : pumpPlain;
      state.inflight = pump();
      try { await state.inflight; } finally { state.inflight = null; }
    }
    state.at = Date.now();
    const page = state.items.slice(skip, skip + pageSize);
    if (state.transientFailed && (opts?.sort || page.length === 0)) return null;
    stoppedEarly = !state.exhausted && !state.transientFailed && state.items.length < want;
    if (stoppedEarly && page.length === 0) return null;
    if (opts?.sort) state.frozen = Math.max(state.frozen, skip + page.length);
    return page;
  }

  private animePagedCache = new Map<string, {
    at: number; items: CatalogTitle[]; seen: Set<string>; rawOffset: number; exhausted: boolean; inflight: Promise<void> | null;
    transientFailed: boolean;
  }>();

  /** Fixed-size Classics result set (rating+trending+popular up to 2005), paged by index. */
  private animeClassicsCache = new Map<string, { at: number; items: CatalogTitle[] }>();

  /** One upstream Kitsu page (20 entries) starting at a RAW offset. */
  private async kitsuPage(catalog: string, skip: number): Promise<{ ok: boolean; metas: Array<Record<string, unknown>> }> {
    try {
      const text = await this.get(`${KITSU}/catalog/anime/${catalog}${skip ? (catalog.includes('/') ? '&skip=' : '/skip=') + skip : ''}.json`);
      if (!text) return { ok: false, metas: [] };
      return { ok: true, metas: (JSON.parse(text).metas ?? []) as Array<Record<string, unknown>> };
    } catch {
      return { ok: false, metas: [] };
    }
  }

  /**
   * Paged Kitsu catalog. Kitsu pages are fixed 20-entry raw windows; `skip` is
   * an index into the filtered, deduplicated list we assemble from those raw
   * windows. The state remembers how many raw entries were consumed, so
   * successive calls (even concurrent ones) never re-read or overlap a window.
   *
   * Honest end detection: a short/empty upstream window is the end; a repeated
   * identical window (source ignoring skip) is also the end. A fetch error is
   * NOT the end: the offset stays put and the caller's next request retries.
   * Sparse filtered pages keep advancing within one bounded pass, without a
   * fixed raw-offset ceiling: windows are bounded by the source, not by us.
   */
  private async animePaged(catalog: string, skip: number, fromYear = 0, maxYear = 0): Promise<CatalogTitle[]> {
    const key = `${catalog}|${fromYear}|${maxYear}`;
    const now = Date.now();
    let entry = this.animePagedCache.get(key);
    if (!entry || now - entry.at > 600_000) {
      entry = { at: now, items: [], seen: new Set(), rawOffset: 0, exhausted: false, inflight: null, transientFailed: false };
      this.animePagedCache.set(key, entry);
      if (this.animePagedCache.size > 64) this.animePagedCache.delete(this.animePagedCache.keys().next().value as string);
    }
    const state = entry;
    const want = skip + 50;
    // Safety budget for ONE call: enough windows to get past a sparse stretch
    // without holding the request forever. State is kept, so the UI's next
    // incremental request resumes exactly where this one stopped.
    const MAX_WINDOWS_PER_PASS = 40;
    // A deep cursor (or a cache rebuilt after expiry) must be allowed to catch
    // up in one call, but still under a finite window budget; larger cursors
    // save state and remain retryable instead of fetching unbounded windows.
    const deepCatchUp = skip > state.items.length;
    const windowBudget = deepCatchUp ? 200 : MAX_WINDOWS_PER_PASS;
    let stoppedEarly = false;
    const pump = async (): Promise<void> => {
      let pages = 0;
      let lastSignature = '';
      state.transientFailed = false;
      while (state.items.length < want && !state.exhausted && pages < windowBudget) {
        const windowStart = state.rawOffset;
        const { ok, metas } = await this.kitsuPage(catalog, windowStart);
        // A transient upstream failure is NOT an end: leave the cursor and
        // exhausted flag untouched and surface it so the caller retries.
        if (!ok) { state.transientFailed = true; break; }
        pages += 1;
        if (metas.length === 0) { state.exhausted = true; break; }
        if (metas.length < 20) state.exhausted = true;
        const signature = metas.map((o) => String(o.imdb_id ?? o.id ?? '')).join('\u0001');
        state.rawOffset += metas.length;
        if (signature === lastSignature) { state.exhausted = true; break; }
        lastSignature = signature;
        const nowMs = Date.now();
        for (const o of metas) {
          const imdb = String(o.imdb_id ?? '');
          if (!imdb.startsWith('tt')) continue;
          const year = Number(/(\d{4})/.exec(String(o.releaseInfo ?? ''))?.[1] ?? 0);
          if (fromYear && year < fromYear) continue;
          if (maxYear && !(year > 0 && year <= maxYear)) continue;
          if (state.seen.has(imdb)) continue;
          const t = parseCinemetaMeta(o, String(o.type) === 'movie' ? 'movie' : 'series');
          t.id = imdb;
          t.anime = true;
          if (!this.isReleased(t, nowMs)) continue;
          state.seen.add(imdb);
          state.items.push(t);
        }
      }
      // Budget cap reached with rows still missing: not an end. The cursor is
      // saved, so the next request resumes here instead of returning [].
      stoppedEarly = !state.exhausted && !state.transientFailed && state.items.length < want;
      state.at = Date.now();
    };
    // Serialize pumps per cache entry so concurrent callers share work and never
    // fetch the same raw window twice.
    while (state.inflight) await state.inflight;
    if (state.items.length < want && !state.exhausted) {
      state.inflight = pump();
      try { await state.inflight; } finally { state.inflight = null; }
    }
    const page = state.items.slice(skip, skip + 50);
    // Nothing to show and the upstream call failed: throw so the response is an
    // error the client can retry instead of a cached empty "finished" list.
    if (state.transientFailed && page.length === 0) throw new Error('Anime catalog temporarily unavailable');
    if (stoppedEarly && page.length === 0 && !state.exhausted) throw new Error('Anime catalog page not ready; retry');
    return page;
  }

  animeGenre(genre: string, sort = 'popular', extra = ''): Promise<CatalogTitle[]> {
    const clean = ANIME_GENRES.find((g) => g.toLowerCase() === genre.trim().toLowerCase());
    if (!clean) return Promise.resolve([]);
    const g = clean.replace(/ /g, '-');
    const skip = Number(/skip=(\d+)/.exec(extra)?.[1] ?? 0);
    if (sort === 'new') return this.animePaged(`kitsu-anime-airing/genre=${g}`, skip, new Date().getFullYear() - 1);
    if (sort === 'rated') return this.animePaged(`kitsu-anime-rating/genre=${g}`, skip);
    if (sort === 'classics') return this.animePaged(`kitsu-anime-popular/genre=${g}`, skip, 0, 2005);
    return this.animePaged(`kitsu-anime-popular/genre=${g}`, skip);
  }

  animeTrending(extra = ''): Promise<CatalogTitle[]> { return this.animePaged('kitsu-anime-trending', animeSkipOf(extra)); }
  async animeNew(extra = ''): Promise<CatalogTitle[]> {
    const skip = animeSkipOf(extra);
    const curYear = new Date().getFullYear();
    const list = await this.animePaged('kitsu-anime-airing', skip, curYear - 1);
    if (skip === 0 && list.length < 20) {
      // Early in a new anime season (or right after an update), backfill with recent airing season entries.
      const backYear = new Date(Date.now() - 120 * 86_400_000).getUTCFullYear();
      try {
        const more = await this.kitsu('kitsu-anime-airing', [0, 40, 60, 80, 100], backYear);
        const seen = new Set<string>(list.map((t) => t.id));
        const merged = list.slice();
        for (const t of more) {
          if (t.id && !seen.has(t.id)) { seen.add(t.id); merged.push(t); }
        }
        return merged;
      } catch {
        return list;
      }
    }
    return list;
  }
  animePopular(extra = ''): Promise<CatalogTitle[]> { return this.animePaged('kitsu-anime-popular', animeSkipOf(extra)); }
  animeRated(extra = ''): Promise<CatalogTitle[]> { return this.animePaged('kitsu-anime-rating', animeSkipOf(extra)); }
  async animeClassics(extra = ''): Promise<CatalogTitle[]> {
    const skip = animeSkipOf(extra);
    const key = 'animeClassics';
    const at = Date.now();
    let entry = this.animeClassicsCache.get(key);
    if (!entry || at - entry.at > 600_000) {
      const pages = await Promise.allSettled([
        this.kitsu('kitsu-anime-rating', [0, 20, 40, 60]),
        this.kitsu('kitsu-anime-trending', [0, 50, 100]),
        this.kitsu('kitsu-anime-popular', [0, 20, 40])
      ]);
      const seen = new Map<string, CatalogTitle>();
      for (const r of pages) {
        if (r.status === 'fulfilled') {
          for (const t of filterClassics(r.value, 2005)) if (t.id && !seen.has(t.id)) seen.set(t.id, t);
        }
      }
      entry = {
        at,
        items: [...seen.values()].sort((a, b) => (parseFloat(b.rating || '0') || 0) - (parseFloat(a.rating || '0') || 0))
      };
      this.animeClassicsCache.set(key, entry);
    }
    return entry.items.slice(skip, skip + 50);
  }

  /** Fetch ARM IMDb->anime id mapping, retrying once with a daily cache-busting param if ARM cached an error/empty response. */
  private async armLookup(imdb: string): Promise<string | null> {
    if (!imdb || !imdb.startsWith('tt')) return null;
    const base = `${ARM}${encodeURIComponent(imdb)}`;
    const first = await this.get(base, true);
    if (first && first.trim().startsWith('[{')) return first;
    const day = Math.floor(Date.now() / 86_400_000);
    const retry = await this.get(`${base}&again=${day}`, true);
    return retry ?? first;
  }

  async isAnime(imdb: string): Promise<boolean> {
    const text = await this.armLookup(imdb);
    return text !== null && text.trim().startsWith('[{');
  }

  async animeIds(imdb: string, season: number, episode: number, totalEpisodesBefore = 0): Promise<{ mal?: string; anilist?: string; episode: number }> {
    const out: { mal?: string; anilist?: string; episode: number } = { episode };
    const text = await this.armLookup(imdb);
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
    if (process.env.EASYPLAY_NO_WARMUP === '1') return;
    const tmr = setTimeout(() => {
      void Promise.all([
        this.list('movie', ''),
        this.list('movie', 'new'),
        this.list('movie', 'rated'),
        this.list('series', ''),
        this.list('series', 'new'),
        this.list('series', 'rated')
      ]).catch(() => undefined);
    }, 400);
    tmr.unref?.();
  }

  private async ensureDeeplinks(): Promise<Record<string, { movie?: string; tv?: string; episode?: string; anime?: string; stable?: boolean; cloudflare?: boolean; directExtract?: boolean; score?: number; avgMs?: number; maxHeight?: number; catalogCoverage?: number; dead?: boolean }>> {
    if (this.deeplinks && Date.now() - this.deeplinksAt < 3600_000) return this.deeplinks;
    if (this.deeplinksInflight) return this.deeplinksInflight;
    const job = (async () => {
      type DlEntry = { movie?: string; tv?: string; episode?: string; anime?: string; stable?: boolean; cloudflare?: boolean; directExtract?: boolean; score?: number; avgMs?: number; maxHeight?: number; catalogCoverage?: number; dead?: boolean };
      const lateSet = new Set<string>();
      const table: Record<string, DlEntry> = {};
      const applyRaw = (raw: Record<string, unknown>): void => {
        if (Array.isArray(raw['@late'])) {
          for (const h of raw['@late']) if (VALID_HOST_PART_RE.test(String(h))) lateSet.add(String(h));
        }
        for (const [k, v] of Object.entries(raw)) {
          if (k.startsWith('@') || !v || typeof v !== 'object' || Array.isArray(v)) continue;
          table[k] = { ...(table[k] ?? {}), ...(v as DlEntry) };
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
        const parsed = JSON.parse(text) as { rows?: Record<string, Array<{ url?: string; pick?: boolean; stable?: boolean; directExtract?: boolean; score?: number; avgMs?: number; maxHeight?: number; catalogCoverage?: number; health?: string; tags?: string[] }>> };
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

  async ensureWorkingSites(): Promise<Record<string, Record<string, number>>> {
    if (this.workingSitesAt > 0 && Date.now() - this.workingSitesAt < 6 * 3600_000) return this.workingSites;
    if (this.workingSitesInflight) return this.workingSitesInflight;
    const urls = (this.serviceOpts?.workingUrls?.() ?? []).filter((u) => /^https:\/\//i.test(u));
    if (!urls.length) { this.workingSitesAt = Date.now(); return this.workingSites; }
    const job = (async () => {
      const merged: Record<string, Record<string, number>> = {};
      const results = await Promise.allSettled(urls.map((u) => this.get(u, true)));
      for (const r of results) {
        if (r.status !== 'fulfilled' || !r.value) continue;
        const parsed = parseWorkingSites(r.value);
        for (const [stem, rec] of Object.entries(parsed)) {
          merged[stem] = { ...(merged[stem] ?? {}), ...rec };
        }
      }
      this.workingSites = merged;
      this.workingSitesAt = Date.now();
      return merged;
    })().finally(() => {
      if (this.workingSitesInflight === job) this.workingSitesInflight = null;
    });
    this.workingSitesInflight = job;
    return job;
  }

  computeWorkingStatus(hostOrUrl: string, kind: 'movie' | 'episode' | 'anime'): 1 | 0 | -1 {
    const fromDaily = siteWorkingStatus(this.workingSites, hostOrUrl, kind);
    if (fromDaily !== 0) return fromDaily;
    const ch = cleanHost(hostOrUrl);
    const stem = siteStem(ch);
    const rules = this.serviceOpts?.siteRules?.() ?? {};
    const rule = rules[ch] ?? (stem ? rules[stem] : undefined);
    if (rule?.challenged) return -1;
    const statsMap = this.serviceOpts?.hostStats?.() ?? {};
    const st = statsMap[ch] ?? (stem ? statsMap[stem] : undefined);
    if (st) {
      const w = Number(st.wins ?? 0) || 0;
      const f = Number(st.fails ?? 0) || 0;
      if (w >= 1 && f === 0) return 1;
      if (w === 0 && f >= 2) return -1;
      if (w > 0 && w / (w + f) >= 0.7) return 1;
    }
    const meta = this.sitesMetaCache.get(ch) ?? (stem ? this.sitesMetaCache.get(stem) : undefined);
    if (meta?.dead) return -1;
    if (meta?.stable || (typeof meta?.score === 'number' && meta.score >= 600)) return 1;
    return 0;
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
    const safeSeason = Number.isFinite(season) && season > 0 ? Math.floor(season) : 1;
    const safeEpisode = Number.isFinite(episode) && episode > 0 ? Math.floor(episode) : 1;
    const [table] = await Promise.all([this.ensureDeeplinks(), this.ensureSitesMeta(), this.ensureWorkingSites()]);
    const workingKind: 'movie' | 'episode' | 'anime' = anime ? 'anime' : type === 'series' ? 'episode' : 'movie';
    const kinds: Array<'movie' | 'tv' | 'episode' | 'anime'> =
      type === 'series' ? (anime ? ['anime', 'episode', 'tv'] : ['episode', 'tv']) : ['movie'];
    const out: DeeplinkSite[] = [];
    for (const [host, tpl] of Object.entries(table)) {
      let support = 0;
      for (let i = 0; i < kinds.length; i++) if (tpl[kinds[i]]) support |= 1 << (kinds.length - 1 - i);
      const candidates = type === 'movie'
        ? [tpl.movie]
        : anime
          ? [tpl.anime, tpl.episode, tpl.tv]
          : [tpl.episode, tpl.tv];
      let resolvedPath = '';
      for (const tmpl of candidates) {
        if (!tmpl) continue;
        let candidate = tmpl.replace(TMPL_SEASON_RE, String(safeSeason)).replace(TMPL_EPISODE_RE, String(safeEpisode));
        if (cleanTmdb) candidate = candidate.replace(TMPL_TMDB_RE, cleanTmdb);
        if (cleanImdb) candidate = candidate.replace(TMPL_IMDB_RE, cleanImdb);
        if (!UNRESOLVED_PLACEHOLDER_RE.test(candidate)) { resolvedPath = candidate; break; }
      }
      if (!resolvedPath) continue;
      const ch = cleanHost(host);
      const meta = this.sitesMetaCache.get(ch) ?? this.sitesMetaCache.get(siteStem(ch));
      const stable = Boolean(tpl.stable || meta?.stable);
      const directExtract = Boolean(tpl.directExtract || meta?.directExtract);
      const maxHeight = Math.max(tpl.maxHeight ?? 0, meta?.maxHeight ?? 0) || undefined;
      const has4k = isSiteVerified4k({
        maxHeight,
        has4k: meta?.has4k,
        directExtract,
        catalogCoverage: tpl.catalogCoverage
      });
      const score = typeof tpl.score === 'number' ? tpl.score : meta?.score;
      const avgMs = typeof tpl.avgMs === 'number' ? tpl.avgMs : meta?.avgMs;
      const dead = Boolean(tpl.dead ?? meta?.dead);
      const working = dead ? -1 : this.computeWorkingStatus(host, workingKind);
      out.push({
        host,
        url: 'https://' + host + resolvedPath,
        support,
        working,
        ...(stable ? { stable: true } : {}),
        ...(has4k ? { has4k: true } : {}),
        ...(typeof maxHeight === 'number' ? { maxHeight } : {}),
        ...(tpl.cloudflare ? { challenged: true } : {}),
        ...(directExtract ? { directExtract: true } : {}),
        ...(typeof score === 'number' ? { score } : {}),
        ...(typeof avgMs === 'number' ? { avgMs } : {}),
        ...(typeof tpl.catalogCoverage === 'number' ? { catalogCoverage: tpl.catalogCoverage } : {}),
        ...(dead ? { dead: true } : {})
      });
    }
    return out;
  }

  async platformList(type: 'movie' | 'series', id: string, skip = 0, genre = '', country = ''): Promise<CatalogTitle[]> {
    if (BRAND_PLATFORMS.has(id)) return [];
    const restExtra = `genre=platform:${id}${genre ? ':' + genre : ''}`;
    if (await this.aio.forList(type, restExtra)) {
      return this.pagedOrThrow(
        `aio:platform:${type}:${restExtra}:${country}:${this.aio.base()}`,
        skip,
        async (rawSkip) => {
          const url = await this.aio.forList(type, rawSkip ? `${restExtra}&skip=${rawSkip}` : restExtra);
          return url ? this.aio.readUrlPage(url, type, country) : null;
        },
        undefined,
        'Platform catalog temporarily unavailable'
      );
    }
    const pKey = `platform:${type}:${id}`;
    let list = this.getParsed<CatalogTitle[]>(pKey);
    if (!list) {
      const text = await this.get(platformPath(type, id));
      let parsed: CatalogTitle[] | null = null;
      if (text) {
        try {
          const body = JSON.parse(text) as { metas?: unknown } | null;
          if (body && Array.isArray(body.metas)) parsed = parseCinemetaList(text, type);
        } catch { /* malformed body is retryable */ }
      }
      if (!parsed) throw new Error('Platform catalog temporarily unavailable');
      list = this.filterReleased(parsed);
      if (list.length) this.putParsed(pKey, list);
    }
    return list.slice(skip, skip + 50);
  }

  async brands(platform: string): Promise<Brand[]> {
    const id = platform === 'jhs' ? 'dnp' : platform;
    const pKey = `brands:${id}`;
    const cached = this.getParsed<Brand[]>(pKey);
    if (cached) return cached;
    const seriesList = id === 'filmseries' || id === 'kidseries' || id === 'matureseries' || id === 'mature' || id === 'genres';
    const text = await this.getMirror(seriesList ? FILM_SERIES_MIRRORS : COLLECTION_MIRRORS, true);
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
          id: String(o.id ?? ''), name: String(o.name ?? ''), color: String(o.color ?? '#FFFFFF'),
          ...(o.genre ? { genre: String(o.genre) } : {}), ...(o.image ? { image: String(o.image) } : {}),
          groups, titles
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
