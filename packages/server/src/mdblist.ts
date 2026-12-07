import { APP_VERSION, type AppSettings, type CatalogTitle, type MdbRatingItem, type MdbRatings } from '@easyplay/core';
import { fetchBuffer, type Dispatcher, type Logger } from './util';
import type { JsonStore } from './storage';

const API = 'https://api.mdblist.com';
const RATINGS_TTL_MS = 12 * 3600 * 1000;
const LIST_TTL_MS = 30 * 60 * 1000;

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

/** MDBList integration: multi-source ratings (IMDb/RT/Metacritic/Trakt/Letterboxd/MAL) and custom lists. */
export class MdbListService {
  private readonly ratingsCache = new Map<string, CacheEntry<MdbRatings | null>>();
  private readonly listsCache = new Map<string, CacheEntry<CatalogTitle[]>>();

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
    this.listsCache.clear();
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
      if (this.listsCache.size >= 64) {
        const oldest = this.listsCache.keys().next().value;
        if (oldest) this.listsCache.delete(oldest);
      }
      this.listsCache.set(id, { at: Date.now(), data: items });
      return items;
    } catch {
      return [];
    }
  }
}

export function parseMdbRatings(raw: Record<string, unknown>): MdbRatings | null {
  if (!raw || typeof raw !== 'object') return null;
  const list = Array.isArray(raw.ratings) ? raw.ratings : [];
  const items: MdbRatingItem[] = [];
  const out: MdbRatings = { items };
  const labelMap: Record<string, { label: string; field: keyof Omit<MdbRatings, 'items'>; pct?: boolean }> = {
    imdb: { label: 'IMDb', field: 'imdb' },
    tmdb: { label: 'TMDB', field: 'tmdb', pct: true },
    tomatoes: { label: 'RT', field: 'rt', pct: true },
    tomatoesaudience: { label: 'Popcorn', field: 'popcorn', pct: true },
    popcorn: { label: 'Popcorn', field: 'popcorn', pct: true },
    metacritic: { label: 'Metacritic', field: 'metacritic' },
    trakt: { label: 'Trakt', field: 'trakt', pct: true },
    letterboxd: { label: 'Letterboxd', field: 'letterboxd' },
    myanimelist: { label: 'MAL', field: 'mal' },
    mal: { label: 'MAL', field: 'mal' }
  };
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    const r = entry as Record<string, unknown>;
    const src = String(r.source ?? '').toLowerCase();
    const val = r.value;
    const score = Number(r.score ?? 0) || 0;
    if (!src || ((val === null || val === undefined || val === 0) && score <= 0)) continue;
    const spec = labelMap[src];
    const fmt = (v: unknown, suffix = ''): string => (v !== null && v !== undefined && v !== '' ? `${v}${suffix}` : '');
    let formatted = '';
    if (spec) {
      if (spec.pct) formatted = score > 0 ? `${score}%` : fmt(val, '%');
      else if (spec.field === 'metacritic') formatted = score > 0 ? `${score}` : fmt(val);
      else formatted = fmt(val) || (score > 0 ? String(score) : '');
      out[spec.field] = formatted;
      items.push({ source: spec.label, score, value: formatted });
    } else {
      items.push({ source: src, score, ...(val !== null && val !== undefined ? { value: String(val) } : {}) });
    }
  }
  return items.length ? out : null;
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
