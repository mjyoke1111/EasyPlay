import { cleanAioUrl, type CatalogEpisode, type CatalogTitle } from '@easyplay/core';
import { extractPeopleFromAppExtras } from './catalog-people';
import { isBlockedUrlTarget } from './ssrf';

export { cleanAioUrl } from '@easyplay/core';

/** AIOMetadata client (opt-in user URL; falls back cleanly to Cinemeta/TMDB when unset, 6h cached manifest). */
export const DEFAULT_AIO_URL = '';
export const AIO_ROW_PREFIX = 'aio=';

export const OWN_CATALOGS = new Set([
  'tmdb.top', 'tmdb.trending', 'tmdb.year', 'tmdb.language',
  'mal.airing', 'mal.season_top', 'mal.most_popular', 'mal.top_anime'
]);

const PREFIX_RE =
  /^(TMDB|TVDB|MAL|MyAnimeList|AniList|Trakt|MDBList|Simkl|Letterboxd|IMDb|Kitsu|TVmaze|LumiereDB|Lumiere|StremThru|FlixPatrol|PublicMetaDB|MovieLens|AIOMetadata|AIOM)\b\s*[:\-\u2013\u00b7|]?\s*/i;

const LANGUAGE_ALIASES: Record<string, string[]> = {
  Mandarin: ['Chinese', 'Mandarin'],
  Chinese: ['Mandarin', 'Chinese'],
  Sinhalese: ['Sinhala', 'Sinhalese'],
  Persian: ['Persian', 'Farsi'],
  Sport: ['Sports', 'Sport'],
  'Sci-Fi': ['Science Fiction', 'Sci-Fi']
};

const MANIFEST_TTL_MS = 6 * 3600_000;

export interface AioCatalogDef {
  type: string;
  id: string;
  name?: string;
  showInHome?: boolean;
  extraRequired?: unknown[];
  extra?: Array<{ name?: string; isRequired?: boolean; options?: unknown[] }>;
}

type AioManifest = { catalogs?: AioCatalogDef[]; resources?: unknown[] };
type CachedManifest = { text: string; parsed: AioManifest };

export function hasMeta(manifestJson: string): boolean {
  try {
    const parsed = JSON.parse(manifestJson) as { resources?: unknown[] };
    return Array.isArray(parsed.resources) && parsed.resources.some(
      (r) => r === 'meta' || Boolean(r && typeof r === 'object' && (r as { name?: unknown }).name === 'meta')
    );
  } catch {
    return false;
  }
}

export function plainCatalogName(name: string): string {
  return String(name ?? '').replace(PREFIX_RE, '').trim() || String(name ?? '');
}

function isExtraRequired(cat: AioCatalogDef, name: string | null): boolean {
  if (Array.isArray(cat.extra) && cat.extra.some((e) => e?.isRequired && (name === null || e.name === name))) {
    return true;
  }
  return name === null && Array.isArray(cat.extraRequired) && cat.extraRequired.length > 0;
}

function homeCatalogsFromParsed(parsed: AioManifest | null | undefined): Array<{ type: string; id: string; name: string }> {
  const cats = parsed?.catalogs;
  if (!Array.isArray(cats)) return [];
  const out: Array<{ type: string; id: string; name: string }> = [];
  for (const c of cats) {
    if (!c?.id || !c.type || c.showInHome === false || isExtraRequired(c, null)) continue;
    if (OWN_CATALOGS.has(c.id) || c.id.startsWith('streaming.')) continue;
    out.push({ type: c.type, id: c.id, name: plainCatalogName(c.name || c.id) });
  }
  return out;
}

export function homeCatalogs(manifestJson: string): Array<{ type: string; id: string; name: string }> {
  try {
    return homeCatalogsFromParsed(JSON.parse(manifestJson) as AioManifest);
  } catch {
    return [];
  }
}

const cleanField = (obj: Record<string, unknown> | undefined, key: string): string =>
  obj && obj[key] != null ? String(obj[key]).trim() : '';

export function extractAgeRating(metaObj: Record<string, unknown>, country?: string): string {
  const x = metaObj.app_extras as Record<string, unknown> | undefined;
  if (!x || typeof x !== 'object') return '';
  const all = x.certifications as Record<string, unknown> | undefined;
  const cc = (country ?? '').trim().toUpperCase();
  const raw =
    (cc ? cleanField(all, cc) : '') ||
    cleanField(all, 'US') ||
    cleanField(x, 'certificationLocal') ||
    cleanField(x, 'certification');
  const v = raw.replace(/\s+-\s.*$/, '').trim();
  return /^(?:nr|not rated|unrated|none)$/i.test(v) ? '' : v;
}

function joinText(value: unknown): string | undefined {
  if (value == null || value === '') return undefined;
  if (Array.isArray(value)) {
    const list = value.map(String).filter(Boolean);
    return list.length ? list.join(', ') : undefined;
  }
  return String(value).trim() || undefined;
}

export function parseAioTitle(
  o: Record<string, unknown>,
  catalogType: string,
  country?: string
): CatalogTitle | null {
  const rawId = String(o.id ?? '');
  let imdb = rawId.startsWith('tt') ? rawId : String(o.imdb_id ?? o._imdbId ?? '');
  if (!imdb.startsWith('tt') && Array.isArray(o.links)) {
    for (const l of o.links as Array<{ url?: string }>) {
      const m = /imdb\.com\/title\/(tt\d+)/.exec(String(l?.url ?? ''));
      if (m) { imdb = m[1]; break; }
    }
  }
  imdb = imdb.replace(/:.*$/, '');
  const name = String(o.name ?? '').trim();
  if (!imdb.startsWith('tt') || !name) return null;

  const rawType = String(o.type ?? '');
  const type: 'movie' | 'series' =
    rawType === 'movie' || rawType === 'series' ? rawType : catalogType.endsWith('movie') ? 'movie' : 'series';
  const tmdbNum = Number(o.moviedb_id ?? o._tmdbId ?? 0);
  const tmdb = tmdbNum > 0 ? String(tmdbNum) : rawId.startsWith('tmdb:') ? rawId.slice(5) : '';
  const rawRating = String(o.imdbRating ?? '').trim();
  const rating = /^\d+(?:\.\d+)?$/.test(rawRating) ? rawRating : '';

  const episodes: CatalogEpisode[] = [];
  if (Array.isArray(o.videos)) {
    for (const v of o.videos as Array<Record<string, unknown>>) {
      const season = Number(v.season ?? 0);
      const number = Number(v.episode ?? v.number ?? 0);
      if (season < 1 || number < 1) continue;
      const rawRel = v.released ?? v.firstAired ?? v.air_date;
      episodes.push({
        season,
        number,
        title: String(v.name ?? v.title ?? `S${season}E${number}`),
        overview: String(v.overview ?? v.description ?? ''),
        thumb: v.thumbnail ? String(v.thumbnail) : undefined,
        ...(typeof rawRel === 'string' && rawRel.trim() ? { released: rawRel.trim() } : {})
      });
    }
  }

  const genres = (o.genres ?? o.genre ?? []) as unknown[];
  const trailers = (o.trailers ?? []) as Array<Record<string, unknown>>;
  const people = extractPeopleFromAppExtras(o, true);
  const ageRating = extractAgeRating(o, country) || (typeof o.ageRating === 'string' ? o.ageRating.trim() : '');
  const logo = typeof o.logo === 'string' && o.logo.trim() ? o.logo.trim() : undefined;

  return {
    id: imdb, tmdb, type, name,
    year: String(o.releaseInfo ?? o.year ?? ''),
    released: String(o.released ?? ''),
    rating,
    poster: String(o.poster ?? '').replace('/poster/small/', '/poster/medium/'),
    background: String(o.background ?? ''),
    overview: String(o.description ?? ''),
    runtime: String(o.runtime ?? ''),
    genres: [...new Set((Array.isArray(genres) ? genres : []).map(String).filter(Boolean))].join(' · '),
    trailer: trailers.length ? String(trailers[0].source ?? '') : '',
    anime: catalogType.startsWith('anime') || Number(o._malId ?? o.mal_id ?? 0) > 0,
    episodes,
    ...(ageRating ? { ageRating } : {}),
    ...(logo ? { logo } : {}),
    director: joinText(o.director),
    writer: joinText(o.writer),
    country: joinText(o.country),
    awards: joinText(o.awards),
    cast: Array.isArray(o.cast) ? o.cast.map(String).slice(0, 20) : people?.length ? people.map((p) => p.name) : undefined,
    ...(people?.length ? { people } : {})
  };
}

function parseAioMetas(metas: unknown, catalogType: string, country?: string): CatalogTitle[] {
  if (!Array.isArray(metas)) return [];
  const out: CatalogTitle[] = [];
  try {
    for (const m of metas) {
      const t = parseAioTitle(m as Record<string, unknown>, catalogType, country);
      if (t) out.push(t);
    }
  } catch {
    return [];
  }
  return out;
}

export function parseAioList(json: string, catalogType: string, country?: string): CatalogTitle[] {
  try {
    return parseAioMetas((JSON.parse(json) as { metas?: unknown }).metas, catalogType, country);
  } catch {
    return [];
  }
}

export class AioService {
  private cachedManifest: { url: string; data: CachedManifest; at: number } | null = null;
  private manifestInflight: { url: string; promise: Promise<CachedManifest | null> } | null = null;
  private ownCache: { raw: string; clean: string } | null = null;

  constructor(
    private readonly getOwnUrl: () => string | undefined,
    private readonly fetchText: (url: string, keep?: boolean, opts?: { allowLoopback?: boolean }) => Promise<string | null>
  ) {}

  own(): string {
    const raw = this.getOwnUrl() ?? '';
    if (this.ownCache?.raw !== raw) this.ownCache = { raw, clean: cleanAioUrl(raw) };
    return this.ownCache.clean;
  }

  base(): string {
    return this.own() || DEFAULT_AIO_URL;
  }

  hostLabel(): string {
    const u = this.own();
    return u ? u.replace(/^https?:\/\//i, '').replace(/\/.*$/, '') : 'Built-in';
  }

  async manifest(forceRefresh = false): Promise<CachedManifest | null> {
    const base = this.base();
    if (!base) return null;
    if (!forceRefresh && this.cachedManifest?.url === base && Date.now() - this.cachedManifest.at < MANIFEST_TTL_MS) {
      return this.cachedManifest.data;
    }
    if (!forceRefresh && this.manifestInflight?.url === base) return this.manifestInflight.promise;

    const promise = (async (): Promise<CachedManifest | null> => {
      const text = await this.fetchText(`${base}/manifest.json`, !forceRefresh);
      if (!text) return null;
      try {
        const data: CachedManifest = { text, parsed: JSON.parse(text) as AioManifest };
        this.cachedManifest = { url: base, data, at: Date.now() };
        return data;
      } catch {
        return null;
      }
    })();
    if (!forceRefresh) {
      this.manifestInflight = { url: base, promise };
      void promise.finally(() => {
        if (this.manifestInflight?.promise === promise) this.manifestInflight = null;
      });
    }
    return promise;
  }

  async catalog(type: string, id: string): Promise<AioCatalogDef | null> {
    const cats = (await this.manifest())?.parsed.catalogs;
    return Array.isArray(cats) ? (cats.find((c) => c?.type === type && c.id === id) ?? null) : null;
  }

  option(cat: AioCatalogDef, want: string): string | null {
    const genreExtra = Array.isArray(cat.extra) ? cat.extra.find((e) => e?.name === 'genre') : undefined;
    const opts = Array.isArray(genreExtra?.options) ? genreExtra!.options.map(String) : [];
    if (!want) return !genreExtra?.isRequired ? '' : opts.includes('None') ? 'None' : null;
    let decoded = want;
    try { decoded = decodeURIComponent(want); } catch { /* keep raw */ }
    const candidates = (LANGUAGE_ALIASES[decoded] ?? [decoded]).map((c) => c.toLowerCase());
    for (const cand of candidates) {
      const exact = opts.find((o) => o.toLowerCase() === cand);
      if (exact) return exact;
    }
    for (const cand of candidates) {
      const hit = opts.find((o) => o.split(/\s*&\s*/).some((p) => p.toLowerCase() === cand));
      if (hit) return hit;
    }
    return null;
  }

  async catalogUrl(type: string, id: string, want: string, skip = 0): Promise<string | null> {
    const base = this.base();
    if (!base) return null;
    const cat = await this.catalog(type, id);
    if (!cat) return null;
    const genre = this.option(cat, want);
    if (genre === null) return null;
    const extra = (genre ? `genre=${encodeURIComponent(genre)}` : '') + (skip > 0 ? `${genre ? '&' : ''}skip=${skip}` : '');
    return `${base}/catalog/${type}/${id}${extra ? '/' + extra : ''}.json`;
  }

  private async firstAnimeUrl(ids: string[], skip = 0): Promise<string | null> {
    for (const id of ids) {
      const u = await this.catalogUrl('anime', id, '', skip);
      if (u) return u;
    }
    return null;
  }

  async forList(type: string, extra: string): Promise<string | null> {
    const skip = Number(/(?:^|&)skip=(\d+)$/.exec(extra)?.[1] ?? 0);
    const rest = extra.replace(/(?:^|&)skip=\d+$/, '');
    const genre = rest.startsWith('genre=') ? rest.slice(6) : '';

    if (extra === 'new' && type === 'anime') return this.catalogUrl('anime', 'mal.airing', '', skip);
    if (type === 'anime' && (extra === '' || extra.startsWith('skip=') || extra === 'trending')) {
      return this.firstAnimeUrl(['mal.season_top', 'mal.most_popular', 'mal.top_anime'], skip);
    }
    if (type === 'anime' && (extra === 'popular' || genre === 'popular')) {
      return this.firstAnimeUrl(['mal.most_popular', 'mal.top_anime'], skip);
    }
    if (genre.startsWith('platform:')) {
      const [rawId, rawGenre = ''] = genre.slice(9).split(':', 2);
      return this.catalogUrl(type, `streaming.${rawId === 'jhs' ? 'hst' : rawId}`, rawGenre, skip);
    }
    if (
      rest.startsWith('search=') || rest.startsWith('lang:') || genre.startsWith('lang:') ||
      rest === 'new' || genre === 'New' || rest.startsWith('local=') ||
      rest.startsWith('rank=') || rest.startsWith(AIO_ROW_PREFIX)
    ) return null;
    if (!genre) {
      const trending = await this.catalogUrl(type, 'tmdb.trending', 'Week', skip);
      if (trending) return trending;
    }
    return this.catalogUrl(type, 'tmdb.top', genre, skip);
  }

  async forLanguage(type: string, lang: string, skip = 0): Promise<string | null> {
    return lang ? this.catalogUrl(type, 'tmdb.language', lang, skip) : null;
  }

  async forYear(type: string, year: number, skip = 0): Promise<string | null> {
    return this.catalogUrl(type, 'tmdb.year', String(year), skip);
  }

  async personExtra(type: 'movie' | 'series', name: string): Promise<string | null> {
    const cats = (await this.manifest())?.parsed.catalogs;
    const cat = Array.isArray(cats) ? cats.find((c) => c?.type === type && c.id.startsWith('people_search.')) : undefined;
    return cat ? `${AIO_ROW_PREFIX}${type}/${cat.id}/search=${encodeURIComponent(name)}` : null;
  }

  async similarExtra(type: 'movie' | 'series', imdb: string): Promise<string | null> {
    if (!imdb.startsWith('tt') || !(await this.catalog(type, 'aiom.similar'))) return null;
    return `${AIO_ROW_PREFIX}${type}/aiom.similar/similar=${encodeURIComponent(imdb)}`;
  }

  async readList(type: string, extra: string, country?: string): Promise<CatalogTitle[] | null> {
    const url = await this.forList(type, extra);
    const text = url ? await this.fetchText(url, true) : null;
    return text ? parseAioList(text, type, country) : null;
  }

  private specTarget(spec: string, skipOverride?: number): { url: string; type: string } | null {
    const base = this.base();
    if (!base) return null;
    const [head, skipVal] = spec.split('&skip=', 2);
    const parts = head.split('/', 3);
    if (parts.length < 2) return null;
    const [rawType, rawId, rawRest] = parts;
    const skipStr = skipOverride !== undefined
      ? (skipOverride > 0 ? String(skipOverride) : '')
      : (skipVal && /^\d+$/.test(skipVal) && skipVal !== '0' ? skipVal : '');
    const extraPath = rawRest ? `/${rawRest}${skipStr ? `&skip=${skipStr}` : ''}` : skipStr ? `/skip=${skipStr}` : '';
    return { url: `${base}/catalog/${encodeURIComponent(rawType)}/${encodeURIComponent(rawId)}${extraPath}.json`, type: rawType };
  }

  async listSpec(spec: string, country?: string): Promise<CatalogTitle[] | null> {
    const target = this.specTarget(spec);
    if (!target) return null;
    const text = await this.fetchText(target.url, true);
    return text ? parseAioList(text, target.type, country) : null;
  }

  /** One upstream AIO catalog page plus raw entry count (for filtered paging). */
  async readUrlPage(url: string, type: string, country?: string): Promise<{ items: CatalogTitle[]; rawCount: number; rawSignature: string } | null> {
    if (!url) return null;
    const text = await this.fetchText(url, true);
    if (!text) return null;
    try {
      const parsed = JSON.parse(text) as { metas?: unknown } | null;
      if (!parsed || !Array.isArray(parsed.metas)) return null;
      const arr = parsed.metas as Array<Record<string, unknown>>;
      return {
        items: parseAioMetas(arr, type, country),
        rawCount: arr.length,
        rawSignature: arr.map((m) => String(m?.id ?? m?.imdb_id ?? '')).join('\u0001')
      };
    } catch {
      return null;
    }
  }

  async listSpecPage(spec: string, rawSkip: number, country?: string): Promise<{ items: CatalogTitle[]; rawCount: number; rawSignature: string } | null> {
    const target = this.specTarget(spec, rawSkip);
    return target ? this.readUrlPage(target.url, target.type, country) : null;
  }

  async meta(type: 'movie' | 'series', id: string, country?: string): Promise<CatalogTitle | null> {
    const base = this.base();
    if (!base) return null;
    const text = await this.fetchText(`${base}/meta/${type}/${encodeURIComponent(id)}.json`, true);
    if (!text) return null;
    try {
      const meta = (JSON.parse(text) as { meta?: Record<string, unknown> }).meta;
      return meta ? parseAioTitle(meta, type, country) : null;
    } catch {
      return null;
    }
  }

  async search(type: 'movie' | 'series', query: string, country?: string): Promise<CatalogTitle[] | null> {
    const base = this.base();
    if (!base) return null;
    const cats = (await this.manifest())?.parsed.catalogs;
    const searchCat = Array.isArray(cats)
      ? cats.find((c) => c?.type === type && c.id.startsWith('search.') && isExtraRequired(c, 'search'))
      : undefined;
    if (!searchCat) return null;
    const text = await this.fetchText(
      `${base}/catalog/${type}/${searchCat.id}/search=${encodeURIComponent(query)}.json`,
      false
    );
    const list = text ? parseAioList(text, type, country) : [];
    return list.length ? list : null;
  }

  async homeRows(): Promise<Array<{ type: string; id: string; name: string; extra: string }>> {
    if (!this.own()) return [];
    const m = await this.manifest();
    return m ? homeCatalogsFromParsed(m.parsed).map((c) => ({ ...c, extra: `${AIO_ROW_PREFIX}${c.type}/${c.id}` })) : [];
  }

  async validate(
    rawUrl: string,
    opts?: { allowLoopback?: boolean }
  ): Promise<{ ok: boolean; cleanUrl: string; host: string; homeCount: number; error?: string }> {
    const cleanUrl = cleanAioUrl(rawUrl);
    if (!cleanUrl) return { ok: false, cleanUrl: '', host: '', homeCount: 0, error: 'Enter a valid http(s) AIOMetadata link' };
    const blocked = isBlockedUrlTarget(cleanUrl, { allowLoopback: opts?.allowLoopback });
    if (blocked) return { ok: false, cleanUrl: '', host: '', homeCount: 0, error: blocked };
    const host = cleanUrl.replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
    const text = await this.fetchText(`${cleanUrl}/manifest.json`, false, opts);
    if (!text) return { ok: false, cleanUrl, host, homeCount: 0, error: 'Could not reach manifest.json at that URL' };
    if (!hasMeta(text)) {
      return { ok: false, cleanUrl, host, homeCount: 0, error: 'Manifest does not serve title metadata (missing meta resource)' };
    }
    return { ok: true, cleanUrl, host, homeCount: homeCatalogs(text).length };
  }
}
