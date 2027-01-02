import { APP_VERSION, parseMdbBatchResponse, parseMdbRatings, type AppSettings, type CatalogTitle, type MdbBatchEntry, type MdbRatings } from '@easyplay/core';
import { fetchBuffer, setBoundedMap, type Dispatcher, type Logger } from './util';
import type { JsonStore } from './storage';

export { parseMdbBatchResponse, parseMdbRatings };

const API = 'https://api.mdblist.com';
const RATINGS_TTL_MS = 7 * 24 * 3600 * 1000;
const LIST_TTL_MS = 30 * 60 * 1000;
const QUIET_MS = 3600 * 1000;
const MAX_BATCH_IDS = 200;
const MAX_BATCH_CACHE = 4000;
const IMDB_ID_RE = /^tt\d{5,10}$/i;

interface CacheEntry<T> {
  at: number;
  data: T;
}

export interface MdbUserList {
  id: string;
  name: string;
  slug?: string;
  items: number;
}

/** MDBList integration: multi-source ratings (IMDb/RT/Metacritic/Trakt/Letterboxd/MAL), batch poster ratings, and custom lists. */
export class MdbListService {
  private readonly ratingsCache = new Map<string, CacheEntry<MdbRatings | null>>();
  private readonly batchCache = new Map<string, CacheEntry<MdbBatchEntry>>();
  private readonly listsCache = new Map<string, CacheEntry<CatalogTitle[]>>();
  private quietUntil = 0;

  constructor(
    private readonly settings: JsonStore<AppSettings>,
    private readonly dispatcher: Dispatcher,
    private readonly log: Logger
  ) {}

  private key(): string {
    return (this.settings.get().mdblistKey ?? '').trim();
  }

  status(): { configured: boolean } {
    return { configured: Boolean(this.key()) };
  }

  clearCache(): void {
    this.ratingsCache.clear();
    this.batchCache.clear();
    this.listsCache.clear();
    this.quietUntil = 0;
  }

  async batchRatings(rawIds: string[]): Promise<{ configured: boolean; ratings: Record<string, MdbBatchEntry> }> {
    const apiKey = this.key();
    if (!apiKey) return { configured: false, ratings: {} };
    const now = Date.now();
    const out: Record<string, MdbBatchEntry> = {};
    const missing: string[] = [];
    const seen = new Set<string>();
    for (const raw of rawIds) {
      const id = String(raw ?? '').trim();
      if (!IMDB_ID_RE.test(id) || seen.has(id)) continue;
      seen.add(id);
      const hit = this.batchCache.get(id);
      if (hit && now - hit.at < RATINGS_TTL_MS) {
        if (hit.data.imdb || hit.data.rt || hit.data.rtUrl) out[id] = hit.data;
      } else {
        missing.push(id);
      }
      if (seen.size >= MAX_BATCH_IDS) break;
    }
    if (!missing.length || now < this.quietUntil) return { configured: true, ratings: out };
    try {
      const res = await fetchBuffer(`${API}/imdb/any/?apikey=${encodeURIComponent(apiKey)}`, {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json', 'user-agent': `EasyPlay/${APP_VERSION}` },
        body: JSON.stringify({ ids: missing }),
        dispatcher: this.dispatcher,
        timeoutMs: 10000
      });
      if (res.status === 401 || res.status === 403 || res.status === 429) {
        this.quietUntil = Date.now() + QUIET_MS;
        return { configured: true, ratings: out };
      }
      if (res.status !== 200) return { configured: true, ratings: out };
      const parsed = parseMdbBatchResponse(JSON.parse(res.body.toString('utf8')) as unknown);
      if (this.batchCache.size + missing.length > MAX_BATCH_CACHE) this.batchCache.clear();
      const stamp = Date.now();
      for (const id of missing) {
        const entry = parsed[id] ?? {};
        this.batchCache.set(id, { at: stamp, data: entry });
        if (entry.imdb || entry.rt || entry.rtUrl) out[id] = entry;
      }
    } catch {
      this.log.debug({ count: missing.length }, 'mdblist batch ratings fetch failed');
    }
    return { configured: true, ratings: out };
  }

  async ratings(imdb?: string, type: 'movie' | 'series' = 'movie', tmdb?: string): Promise<MdbRatings | null> {
    const apiKey = this.key();
    if (!apiKey) return null;
    const cleanImdb = (imdb ?? '').trim();
    const cleanTmdb = (tmdb ?? '').trim();
    const cacheKey = cleanImdb.startsWith('tt') ? `imdb:${cleanImdb}` : cleanTmdb ? `tmdb:${type}:${cleanTmdb}` : '';
    if (!cacheKey) return null;

    const hit = this.ratingsCache.get(cacheKey);
    if (hit && Date.now() - hit.at < RATINGS_TTL_MS) return hit.data;

    const path = cleanImdb.startsWith('tt')
      ? `/imdb/${encodeURIComponent(cleanImdb)}`
      : `/tmdb/${type === 'series' ? 'show' : 'movie'}/${encodeURIComponent(cleanTmdb)}`;
    try {
      const res = await fetchBuffer(`${API}${path}?apikey=${encodeURIComponent(apiKey)}`, {
        headers: { accept: 'application/json', 'user-agent': `EasyPlay/${APP_VERSION}` },
        dispatcher: this.dispatcher,
        timeoutMs: 8000
      });
      if (res.status !== 200) return null;
      const parsed = parseMdbRatings(JSON.parse(res.body.toString('utf8')) as Record<string, unknown>);
      if (this.ratingsCache.size >= 300) {
        const oldest = this.ratingsCache.keys().next().value;
        if (oldest) this.ratingsCache.delete(oldest);
      }
      this.ratingsCache.set(cacheKey, { at: Date.now(), data: parsed });
      return parsed;
    } catch {
      this.log.debug({ cacheKey }, 'mdblist ratings fetch failed');
      return null;
    }
  }

  async userLists(): Promise<MdbUserList[]> {
    const apiKey = this.key();
    if (!apiKey) return [];
    try {
      const res = await fetchBuffer(`${API}/lists/user?apikey=${encodeURIComponent(apiKey)}`, {
        headers: { accept: 'application/json', 'user-agent': `EasyPlay/${APP_VERSION}` },
        dispatcher: this.dispatcher,
        timeoutMs: 10000
      });
      if (res.status !== 200) return [];
      const raw = JSON.parse(res.body.toString('utf8')) as unknown;
      if (!Array.isArray(raw)) return [];
      return raw
        .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
        .map((x) => ({
          id: String(x.id ?? ''),
          name: String(x.name ?? 'MDBList'),
          slug: x.slug ? String(x.slug) : undefined,
          items: Number(x.items ?? 0) || 0
        }))
        .filter((x) => Boolean(x.id))
        .slice(0, 40);
    } catch {
      return [];
    }
  }

  async listItems(listId: string): Promise<CatalogTitle[]> {
    const apiKey = this.key();
    const id = listId.trim();
    if (!apiKey || !id) return [];
    const hit = this.listsCache.get(id);
    if (hit && Date.now() - hit.at < LIST_TTL_MS) return hit.data;
    try {
      const res = await fetchBuffer(`${API}/lists/${encodeURIComponent(id)}/items?apikey=${encodeURIComponent(apiKey)}`, {
        headers: { accept: 'application/json', 'user-agent': `EasyPlay/${APP_VERSION}` },
        dispatcher: this.dispatcher,
        timeoutMs: 12000
      });
      if (res.status !== 200) return [];
      const raw = JSON.parse(res.body.toString('utf8')) as unknown;
      const items = parseMdbListItems(raw);
      setBoundedMap(this.listsCache, id, { at: Date.now(), data: items }, 64);
      return items;
    } catch {
      return [];
    }
  }
}

export function parseMdbListItems(raw: unknown): CatalogTitle[] {
  const arr: unknown[] = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object'
      ? [
          ...(Array.isArray((raw as { movies?: unknown[] }).movies)
            ? (raw as { movies: unknown[] }).movies.map((m) => (m && typeof m === 'object' ? { mediatype: 'movie', ...(m as object) } : m))
            : []),
          ...(Array.isArray((raw as { shows?: unknown[] }).shows)
            ? (raw as { shows: unknown[] }).shows.map((s) => (s && typeof s === 'object' ? { mediatype: 'show', ...(s as object) } : s))
            : [])
        ]
      : [];
  const out: CatalogTitle[] = [];
  const seen = new Set<string>();
  for (const entry of arr) {
    if (!entry || typeof entry !== 'object') continue;
    const x = entry as Record<string, unknown>;
    const imdb = String(x.imdb_id ?? x.imdb ?? '').trim();
    const tmdb = String(x.tmdb_id ?? x.id ?? '').trim();
    const id = imdb.startsWith('tt') ? imdb : tmdb ? `tmdb:${tmdb}` : '';
    const name = String(x.title ?? x.name ?? '').trim();
    if (!id || !name || seen.has(id)) continue;
    seen.add(id);
    const mt = String(x.mediatype ?? x.type ?? 'movie').toLowerCase();
    const type: 'movie' | 'series' = mt === 'show' || mt === 'series' || mt === 'tv' ? 'series' : 'movie';
    const posterRaw = String(x.poster ?? '').trim();
    const poster = posterRaw.startsWith('http')
      ? posterRaw
      : imdb.startsWith('tt')
        ? `https://images.metahub.space/poster/medium/${imdb}/img`
        : '';
    out.push({
      id,
      tmdb: /^\d+$/.test(tmdb) ? tmdb : '',
      type,
      name,
      year: String(x.release_year ?? x.year ?? ''),
      released: String(x.released ?? ''),
      rating: x.imdb_rating ? String(x.imdb_rating) : '',
      poster,
      background: imdb.startsWith('tt') ? `https://images.metahub.space/background/medium/${imdb}/img` : '',
      overview: '',
      runtime: '',
      genres: '',
      trailer: '',
      anime: false,
      episodes: []
    });
    if (out.length >= 100) break;
  }
  return out;
}
