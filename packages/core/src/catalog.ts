import type {
  AppSettings, CatalogEpisode, CatalogSourceEntry, CatalogTitle,
  DeeplinkSite, HostSpeedTelemetry, PlatformService, PlayerBarControlId,
  SiteSource, SkipPart, SportEvent, SportLink
} from './types';
export type { HostSpeedTelemetry, PlayerBarControlId } from './types';
import { siteStem } from './library';
import { cleanHost, hostOf } from './parsers';

export const PLAYER_BAR_CONTROL_IDS: readonly PlayerBarControlId[] = [
  'episodes',
  'servers',
  'subtitles',
  'audio',
  'quality',
  'cast',
  'enhance',
  'speed',
  'zoom',
  'tools',
  'pip',
  'fullscreen'
];

export const DEFAULT_PLAYER_BAR_PINS: readonly PlayerBarControlId[] = [
  'subtitles',
  'audio',
  'quality',
  'cast',
  'pip',
  'fullscreen'
];

export function normalizePlayerBarPins(raw: unknown): PlayerBarControlId[] {
  if (!Array.isArray(raw)) return DEFAULT_PLAYER_BAR_PINS.slice();
  if (raw.length === 0) return [];
  const out: PlayerBarControlId[] = [];
  for (let i = 0; i < raw.length; i++) {
    const v = raw[i];
    if (typeof v !== 'string') continue;
    const id = v as PlayerBarControlId;
    if (PLAYER_BAR_CONTROL_IDS.indexOf(id) !== -1 && out.indexOf(id) === -1) {
      out.push(id);
    }
  }
  return out.length > 0 ? out : DEFAULT_PLAYER_BAR_PINS.slice();
}

const VALID_CATEGORIES = new Set(['movies', 'tv', 'anime', 'iptv', 'other']);
const IMDB_LINK_RE = /imdb\.com\/title\/(tt\d+)/;
const HTTP_URL_RE = /^https?:\/\//i;
const SLUG_BAD_RE = /[^a-z0-9]+/g;
const SLUG_TRIM_RE = /^-+|-+$/g;
const TMDB_PREFIX_RE = /^tmdb:/;
const INDEX_PLAYLIST_RE = /playlist|channel|iptv|m3u/;
const INDEX_DEEPLINK_RE = /deeplink|title|link/;
const INDEX_EVENT_RE = /event|sport|match/;
const INDEX_SITE_RE = /site|scraper/;
const SKIP_KINDS = ['recap', 'intro', 'credits', 'preview'] as const;
const TWELVE_HOURS_SEC = 12 * 3600;
const HAS_OWN = Object.prototype.hasOwnProperty;
let idCounter = 0;

const isObj = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === 'object');
const slug = (s: string): string => s.toLowerCase().replace(SLUG_BAD_RE, '-').replace(SLUG_TRIM_RE, '').slice(0, 40) || 'src';
const trimStr = (v: unknown): string => (typeof v === 'string' ? v.trim() : v == null ? '' : String(v).trim());
const trimStrArr = (v: unknown): string[] => (Array.isArray(v) ? v.map(trimStr).filter(Boolean) : []);
const parseJsonObj = (json: string | null): Record<string, unknown> | null => {
  if (!json) return null;
  try { const p = JSON.parse(json) as unknown; return isObj(p) ? p : null; } catch { return null; }
};

export function normalizeCatalog(raw: unknown): SiteSource[] {
  const list: unknown[] = Array.isArray(raw) ? raw : isObj(raw) && Array.isArray(raw.sources) ? raw.sources : isObj(raw) && Array.isArray(raw.sites) ? raw.sites : [];
  const out: SiteSource[] = [];
  for (const item of list) {
    if (!isObj(item)) continue;
    const name = typeof item.name === 'string' && item.name ? item.name : typeof item.title === 'string' ? item.title : undefined;
    const url = typeof item.url === 'string' && item.url ? item.url : typeof item.link === 'string' ? item.link : typeof item.site === 'string' ? item.site : undefined;
    if (!name || !url || !HTTP_URL_RE.test(url)) continue;
    const host = hostOf(url);
    if (!host) continue;
    const category = String(item.category ?? item.kind ?? item.type ?? 'other').toLowerCase();
    out.push({
      id: `${slug(name)}-${slug(host)}-${++idCounter}`, name, url,
      category: VALID_CATEGORIES.has(category) ? category : 'other',
      language: typeof item.language === 'string' ? item.language : undefined,
      search: typeof item.search === 'string' ? item.search : undefined,
      enabled: true, addedAt: new Date().toISOString()
    });
  }
  return out;
}

export function buildSearchUrl(source: SiteSource, query: string): string {
  try { return new URL((source.search ?? '?s={query}').replace('{query}', encodeURIComponent(query)), source.url).toString(); }
  catch { return source.url; }
}

export const ANIME_GENRES = [
  'Action', 'Adventure', 'Comedy', 'Drama', 'Fantasy', 'Romance', 'Slice of Life', 'Sports', 'School',
  'Sci-Fi', 'Supernatural', 'Super Power', 'Magic', 'Mystery', 'Psychological', 'Thriller', 'Horror',
  'Martial Arts', 'Mecha', 'Military', 'Historical', 'Samurai', 'Vampire', 'Harem', 'Ecchi', 'Music', 'Space'
];

export const MOVIE_GENRES = [
  'Action', 'Comedy', 'Drama', 'Thriller', 'Sci-Fi', 'Horror', 'Romance',
  'Adventure', 'Crime', 'Animation', 'Fantasy', 'Mystery', 'Documentary', 'Family'
];

export const TV_GENRES = [
  'Drama', 'Comedy', 'Action & Adventure', 'Sci-Fi & Fantasy', 'Crime',
  'Mystery', 'Thriller', 'Animation', 'Documentary', 'Reality', 'Kids', 'Family'
];

const KID_SAFE_RATINGS = new Set([
  'g', 'pg', 'tv-g', 'tv-pg', 'tv-y', 'tv-y7', 'tv-y7-fv', 'u',
  'all', 'all ages', 'general', 'kids', 'fsk 0', 'fsk 6', '0+', '6+', '7+'
]);
// Numeric-plus ratings ("18+", "MA15+", "R18+") have no trailing word boundary
// after "+", so they need their own branch instead of a trailing \b.
const KID_BLOCKED_RATINGS = /\b(?:r|nc-17|x|tv-ma|mature|adult|erotic)\b|\b(?:r18|ma15|18|16|15|17|21|13|14|12)\+|\bpg-13\b|\btv-14\b/i;
const KID_BLOCKED_GENRES = /\b(?:horror|thriller|crime|erotic|adult|mature|war)\b/i;

/**
 * True when a catalog title is safe for the dedicated Kids hub.
 * Ratings are authoritative; when a provider has no rating yet, only titles
 * explicitly tagged Family/Kids/Animation are admitted (adult genres still win).
 */
export function isKidSafeTitle(
  title: Pick<CatalogTitle, 'ageRating' | 'genres'> & { anime?: boolean },
  allowAnimation = false
): boolean {
  const rawRating = String(title.ageRating ?? '').trim().toLowerCase();
  const rating = rawRating.replace(/\s+/g, ' ');
  const genres = String(title.genres ?? '').toLowerCase();
  // Blocked genres win over a safe rating: a provider mapping an adult
  // horror/crime/erotic/anime title to "PG"/"TV-PG" must not leak into Kids.
  if (KID_BLOCKED_GENRES.test(genres)) return false;
  if (rating) {
    if (KID_BLOCKED_RATINGS.test(rating)) return false;
    if (KID_SAFE_RATINGS.has(rating)) return true;
  }
  if (/\b(?:kids?|family|children|preschool)\b/.test(genres)) return true;
  return allowAnimation && /\banimation\b/.test(genres) && !title.anime;
}

const CINEMETA_TV_GENRE_MAP: Record<string, string> = {
  'Action & Adventure': 'Action', 'Sci-Fi & Fantasy': 'Sci-Fi', Reality: 'Reality-TV',
  Kids: 'Family', 'War & Politics': 'War', Talk: 'Talk-Show'
};

export function cinemetaExtra(type: 'movie' | 'series', extra: string): string {
  if (!extra.startsWith('genre=')) return extra;
  const amp = extra.indexOf('&');
  const raw = amp >= 0 ? extra.slice(6, amp) : extra.slice(6);
  const tail = amp >= 0 ? extra.slice(amp) : '';
  let decoded = raw;
  try { decoded = decodeURIComponent(raw); } catch {}
  const mapped = type === 'series' && Object.prototype.hasOwnProperty.call(CINEMETA_TV_GENRE_MAP, decoded) ? CINEMETA_TV_GENRE_MAP[decoded] : decoded;
  return `genre=${encodeURIComponent(mapped)}${tail}`;
}

const LOCAL_LANGS: Record<string, string[]> = {
  IN: ['Hindi', 'Tamil', 'Telugu', 'Malayalam', 'Kannada', 'Bengali', 'Marathi', 'Punjabi', 'Gujarati'],
  PK: ['Urdu', 'Punjabi'], BD: ['Bengali'], LK: ['Sinhalese', 'Tamil'], NP: ['Nepali', 'Hindi'],
  JP: ['Japanese'], KR: ['Korean'], CN: ['Mandarin'], TW: ['Mandarin'], HK: ['Mandarin'],
  SG: ['Mandarin', 'Malay', 'Tamil'], TH: ['Thai'], VN: ['Vietnamese'], ID: ['Indonesian'],
  MY: ['Malay', 'Mandarin', 'Tamil'], PH: ['Tagalog'], TR: ['Turkish'], IR: ['Persian'],
  IL: ['Hebrew'], SA: ['Arabic'], AE: ['Arabic'], EG: ['Arabic'], MA: ['Arabic', 'French'],
  DZ: ['Arabic', 'French'], TN: ['Arabic', 'French'], IQ: ['Arabic', 'Kurdish'], JO: ['Arabic'],
  KW: ['Arabic'], QA: ['Arabic'], LB: ['Arabic'], SY: ['Arabic'], RU: ['Russian'], UA: ['Ukrainian'],
  BY: ['Belarusian', 'Russian'], KZ: ['Kazakh', 'Russian'], UZ: ['Uzbek'], GE: ['Georgian'],
  AM: ['Armenian'], PL: ['Polish'], CZ: ['Czech'], SK: ['Slovak'], HU: ['Hungarian'],
  RO: ['Romanian'], BG: ['Bulgarian'], GR: ['Greek'], RS: ['Serbian'], HR: ['Croatian'],
  SI: ['Slovenian'], AL: ['Albanian'], DE: ['German'], AT: ['German'], CH: ['German', 'French', 'Italian'],
  FR: ['French'], BE: ['French', 'Dutch'], NL: ['Dutch'], IT: ['Italian'], ES: ['Spanish', 'Catalan'],
  MX: ['Spanish'], AR: ['Spanish'], CO: ['Spanish'], CL: ['Spanish'], PE: ['Spanish'], VE: ['Spanish'],
  PT: ['Portuguese'], BR: ['Portuguese'], SE: ['Swedish'], NO: ['Norwegian'], DK: ['Danish'],
  FI: ['Finnish'], EE: ['Estonian'], LV: ['Latvian'], LT: ['Lithuanian'], ZA: ['Afrikaans', 'Zulu'],
  KE: ['Swahili'], TZ: ['Swahili'], SO: ['Somali'],
  GB: ['English'], US: ['English'], CA: ['English', 'French'], AU: ['English'], NZ: ['English'], IE: ['English', 'Irish']
};

export const languagesForCountry = (country: string): string[] => {
  const key = (country ?? '').toUpperCase();
  return HAS_OWN.call(LOCAL_LANGS, key) ? LOCAL_LANGS[key] : [];
};

const PLATFORM_SERVICES: Array<[string, string, string, string]> = [
  ['nfx', 'Netflix', '#E50914', ''], ['amp', 'Prime Video', '#1A98FF', ''], ['dnp', 'Disney+', '#4E8DFF', '!IN'],
  ['jhs', 'Hotstar+', '#E6399B', 'IN'], ['hbm', 'HBO Max', '#9B6BFF', ''], ['atp', 'Apple TV+', '#FFFFFF', ''],
  ['zee', 'Zee5', '#B36BFF', 'IN'], ['hlu', 'Hulu', '#1CE783', 'US'], ['pcp', 'Peacock', '#FFD21F', 'US'],
  ['pmp', 'Paramount+', '#3D8BFF', ''], ['cru', 'Crunchyroll', '#F47521', ''], ['mbi', 'MUBI', '#6F9BFF', '']
];

export function platformsForCountry(country: string): PlatformService[] {
  const c = (country ?? '').toUpperCase();
  const services = PLATFORM_SERVICES.filter(([, , , r]) => !r || (r.startsWith('!') ? c !== r.slice(1) : c === r)).map(([id, name, color]) => ({ id, name, color }));
  return [...services, { id: 'kids', name: 'Kids', color: '#FFB020' }, { id: 'studios', name: 'Studios', color: '#9B6BFF' }];
}

function textField(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  return Array.isArray(value) ? value.map(String).filter(Boolean).join(', ') || undefined : String(value);
}

function genreText(rawGenres: unknown): string {
  const genres: unknown[] = Array.isArray(rawGenres) ? rawGenres : typeof rawGenres === 'string' && rawGenres.trim() ? [rawGenres.trim()] : [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (let i = 0; i < genres.length; i++) {
    const g = String(genres[i]);
    if (!seen.has(g)) { seen.add(g); out.push(g); }
  }
  return out.join(' · ');
}

export function parseCinemetaMeta(o: Record<string, unknown>, type: 'movie' | 'series'): CatalogTitle {
  const src = isObj(o) ? o : {};
  const episodes: CatalogEpisode[] = [];
  if (Array.isArray(src.videos)) {
    for (const v of src.videos) {
      if (!isObj(v)) continue;
      const season = Number(v.season ?? 0), number = Number(v.episode ?? v.number ?? 0);
      if (!(season >= 1) || !(number >= 1)) continue;
      const relRaw = v.released ?? v.firstAired ?? v.air_date;
      episodes.push({
        season, number, title: String(v.name ?? v.title ?? `S${season}E${number}`),
        overview: String(v.overview ?? v.description ?? ''), thumb: v.thumbnail ? String(v.thumbnail) : undefined,
        ...(relRaw ? { released: String(relRaw) } : {})
      });
    }
  }
  const firstTrailer = Array.isArray(src.trailers) ? (src.trailers.find(isObj) as Record<string, unknown> | undefined) : undefined;
  const idStr = String(src.id ?? '');
  return {
    id: idStr,
    tmdb: Number(src.moviedb_id ?? 0) > 0 ? String(src.moviedb_id) : idStr.startsWith('tmdb:') ? idStr.slice(5) : '',
    type, name: String(src.name ?? ''), year: String(src.releaseInfo ?? src.year ?? ''),
    released: String(src.released ?? ''), rating: String(src.imdbRating ?? ''),
    poster: String(src.poster ?? '').replace('/poster/small/', '/poster/medium/'),
    background: String(src.background ?? ''), overview: String(src.description ?? ''), runtime: String(src.runtime ?? ''),
    genres: genreText(src.genres ?? src.genre), trailer: firstTrailer ? String(firstTrailer.source ?? '') : '',
    anime: false, episodes, ageRating: textField(src.ageRating), director: textField(src.director),
    writer: textField(src.writer), country: textField(src.country), awards: textField(src.awards),
    cast: Array.isArray(src.cast) ? src.cast.map(String).slice(0, 20) : undefined
  };
}

export function parseCinemetaList(json: string | null, type: 'movie' | 'series'): CatalogTitle[] {
  const parsed = parseJsonObj(json);
  if (!parsed || !Array.isArray(parsed.metas)) return [];
  const out: CatalogTitle[] = [];
  for (const m of parsed.metas) {
    if (!isObj(m)) continue;
    const t = parseCinemetaMeta(m, type);
    if (t.id && t.name) out.push(t);
  }
  return out;
}

export function parseTmdbAddonList(json: string | null, type: 'movie' | 'series'): CatalogTitle[] {
  const parsed = parseJsonObj(json);
  if (!parsed || !Array.isArray(parsed.metas)) return [];
  const out: CatalogTitle[] = [];
  for (const o of parsed.metas) {
    if (!isObj(o) || !o.name || !Array.isArray(o.links)) continue;
    let imdb = '';
    for (const l of o.links) {
      if (!isObj(l)) continue;
      const m = IMDB_LINK_RE.exec(String(l.url ?? ''));
      if (m) { imdb = m[1]; break; }
    }
    if (!imdb) continue;
    const t = parseCinemetaMeta(o, type);
    t.tmdb = String(o.id ?? '').replace(TMDB_PREFIX_RE, '');
    t.id = imdb;
    t.poster = t.poster.replace('/t/p/w342/', '/t/p/w500/');
    out.push(t);
  }
  return out;
}

export function rankPersonFallbackTitles(items: CatalogTitle[], personName: string): CatalogTitle[] {
  if (!items.length) return [];
  const seen = new Set<string>();
  const deduped: CatalogTitle[] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (!item || !item.id || !item.name || seen.has(item.id)) continue;
    seen.add(item.id);
    deduped.push(item);
  }
  const clean = personName.trim().toLowerCase();
  const words = clean.split(/\s+/).filter(Boolean);
  if (words.length < 2) return deduped;
  const primary: CatalogTitle[] = [];
  const bio: CatalogTitle[] = [];
  for (let i = 0; i < deduped.length; i++) {
    const item = deduped[i];
    if (item.name.toLowerCase().indexOf(clean) >= 0) bio.push(item);
    else primary.push(item);
  }
  return primary.length > 0 ? primary.concat(bio) : deduped;
}

export function parseBrandTitle(x: Record<string, unknown>): CatalogTitle | null {
  if (!isObj(x)) return null;
  const id = String(x.id ?? ''), name = String(x.name ?? '');
  if (!id.startsWith('tt') || !name) return null;
  const votes = Number(x.votes);
  const popularity = Number(x.pop);
  return {
    id, tmdb: String(x.tmdb ?? ''), type: String(x.type ?? 'movie') === 'series' ? 'series' : 'movie',
    name, year: String(x.year ?? ''), released: String(x.released ?? ''), rating: String(x.rating ?? ''), poster: String(x.poster ?? ''),
    background: '', overview: '', runtime: '', genres: genreText(x.genres ?? x.genre), trailer: '', anime: false, episodes: [],
    tags: Array.isArray(x.tags) ? x.tags.map(String) : undefined,
    ...(Number.isFinite(votes) && votes > 0 ? { votes } : {}),
    ...(Number.isFinite(popularity) && popularity > 0 ? { popularity } : {})
  };
}

export function parseIntroDb(json: string | null): SkipPart[] {
  const parsed = parseJsonObj(json);
  if (!parsed) return [];
  const out: SkipPart[] = [];
  for (const kind of SKIP_KINDS) {
    const list = parsed[kind];
    if (!Array.isArray(list)) continue;
    for (const p of list) {
      if (!isObj(p)) continue;
      const start = p.start_ms == null ? 0 : Number(p.start_ms), end = p.end_ms == null ? -1 : Number(p.end_ms);
      if (Number.isFinite(start) && Number.isFinite(end) && start >= 0 && (end < 0 || end > start)) out.push({ kind, start, end });
    }
  }
  return out;
}

export function parseAniSkip(json: string | null): SkipPart[] {
  const parsed = parseJsonObj(json);
  if (!parsed || !Array.isArray(parsed.results)) return [];
  const out: SkipPart[] = [];
  for (const r of parsed.results) {
    if (!isObj(r) || typeof r.skipType !== 'string' || !isObj(r.interval)) continue;
    const s = Number(r.interval.startTime), e = Number(r.interval.endTime);
    if (!Number.isFinite(s) || !Number.isFinite(e) || e <= s) continue;
    const kind = r.skipType.endsWith('op') ? 'intro' : r.skipType.endsWith('ed') ? 'credits' : r.skipType === 'recap' ? 'recap' : null;
    if (kind) out.push({ kind, start: Math.round(s * 1000), end: Math.round(e * 1000) });
  }
  return out;
}

function stemOfCleanHost(clean: string): string {
  const colon = clean.indexOf(':');
  const bare = colon !== -1 ? clean.slice(0, colon) : clean;
  const dot = bare.lastIndexOf('.');
  return dot > 0 ? bare.slice(0, dot) : bare;
}

const HOST_PROBE_NEG_TTL_MS = 30 * 60_000;

function finNonNeg(v: unknown, cap: number): number {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? (n > cap ? cap : n) : 0;
}

/**
 * Returns true when a site is verified 4K-capable: trusts benchmarked maxHeight (>=1600 covers
 * 16:9 2160p and cinemascope 3840x1600) and rejects unextractable 0-coverage sites tagged "4K".
 */
export function isSiteVerified4k(meta?: {
  maxHeight?: number;
  tags?: string[];
  has4k?: boolean;
  directExtract?: boolean;
  catalogCoverage?: number;
}): boolean {
  if (!meta) return false;
  if (typeof meta.maxHeight === 'number' && meta.maxHeight > 0) {
    return meta.maxHeight >= 1600;
  }
  if (meta.directExtract === false && meta.catalogCoverage === 0) {
    return false;
  }
  if (meta.has4k) return true;
  if (Array.isArray(meta.tags)) {
    for (let i = 0; i < meta.tags.length; i++) {
      if (/\b4k\b/i.test(String(meta.tags[i]))) return true;
    }
  }
  return false;
}

/**
 * Scores a streaming host by live speed, direct-play / HTTP fast-lane reliability, and probe RTT
 * so the fastest working mirror wins automatically instead of alphabetical order or empty SPA shells.
 */
export function scoreHostSpeedPriority(
  stat: HostSpeedTelemetry | undefined,
  meta?: {
    stable?: boolean;
    has4k?: boolean;
    maxHeight?: number;
    challenged?: boolean;
    dead?: boolean;
    directExtract?: boolean;
    feedScore?: number;
    catalogCoverage?: number;
    avgMs?: number;
  },
  now = Date.now()
): number {
  if (meta?.dead) return -15_000;
  if (meta?.challenged || finNonNeg(stat?.challengedUntil, 1e16) > now) return -10_000;
  if (finNonNeg(stat?.cooldownUntil, 1e16) > now) return -5_000;
  const probeAt = finNonNeg(stat?.probeAt, 1e16);
  if (stat?.probeOk === false && probeAt > 0 && now - probeAt < HOST_PROBE_NEG_TTL_MS) return -2_500;

  const wins = Math.floor(finNonNeg(stat?.wins, 100_000));
  const fails = Math.floor(finNonNeg(stat?.fails, 100_000));
  const avgH = finNonNeg(stat?.avgHeight, 4320);
  const peakH = Math.max(finNonNeg(stat?.maxHeight, 4320), finNonNeg(stat?.maxSeenHeight, 4320), avgH);
  const hasMeasuredMaxH = typeof meta?.maxHeight === 'number' && meta.maxHeight > 0;
  const rawVerified4k = isSiteVerified4k(meta);
  const verified4k = rawVerified4k && (hasMeasuredMaxH || !(wins >= 2 && peakH > 0 && peakH < 1600));

  const feedDirectBonus = meta?.directExtract ? 95 : 0;
  const feedScoreBonus = typeof meta?.feedScore === 'number' && meta.feedScore > 0
    ? Math.round(Math.min(1000, meta.feedScore) * 0.12)
    : 0;
  const feedCovBonus = typeof meta?.catalogCoverage === 'number' && meta.catalogCoverage > 0
    ? Math.round(Math.min(1, meta.catalogCoverage) * 35)
    : 0;
  const metaBonus = (meta?.stable ? 35 : 0) + (verified4k ? 320 : 0) + feedDirectBonus + feedScoreBonus + feedCovBonus;
  const directPlayBonus = stat?.directPlay ? 260 : 0;
  const httpBonus = finNonNeg(stat?.httpWins, 100_000) > 0 ? 110 : 0;
  const trials = wins + fails;
  const probeOk = stat?.probeOk === true;
  const probeMs = finNonNeg(stat?.probeMs, 60_000);

  if (trials === 0) {
    // Cap untried HTML-200 probe boost strictly <= 45 so fast empty SPA shells never outrank verified hosts.
    const probeBoost = probeOk && probeMs > 0
      ? Math.max(-40, Math.min(45, Math.round(45 - probeMs * 0.03)))
      : 0;
    const feedAvgMs = typeof meta?.avgMs === 'number' && meta.avgMs > 0 && !probeBoost
      ? Math.max(0, Math.min(30, Math.round(30 - Math.max(0, meta.avgMs - 500) * 0.0055)))
      : 0;
    return probeBoost + feedAvgMs + metaBonus + directPlayBonus + httpBonus;
  }

  if (wins === 0 && fails >= 1) {
    return metaBonus + directPlayBonus - 140 - fails * 45;
  }

  const winRate = (wins + 1) / (trials + 2);
  const winScore = Math.round((winRate - 0.5) * 240) + Math.min(80, wins * 16) + 80;
  const ewma = finNonNeg(stat?.ewmaTtfbMs, 60_000);
  const avg = finNonNeg(stat?.avgMs, 60_000);
  const speedMs = ewma || avg || (probeOk ? probeMs : 0);
  let speedScore = 0;
  if (speedMs > 0) {
    if (speedMs <= 1500) speedScore = Math.round(220 - speedMs * 0.06);
    else if (speedMs <= 4000) speedScore = Math.round(130 - (speedMs - 1500) * 0.044);
    else speedScore = Math.max(-40, Math.round(20 - (speedMs - 4000) * 0.012));
  }
  const qualBonus = peakH >= 2100 ? 480 : avgH >= 1050 ? 35 : avgH >= 700 ? 10 : 0;
  const seenAt = finNonNeg(stat?.lastSeenAt, 1e16);
  const staleDecay = fails > 0 && seenAt > 0 && now - seenAt > 3600_000 ? 0.5 : 1;
  const failPenalty = Math.min(600, Math.round(fails * 22 * staleDecay));
  return winScore + speedScore + httpBonus + directPlayBonus + qualBonus + metaBonus - failPenalty;
}

export function rankDeeplinks(
  sites: DeeplinkSite[],
  rules: NonNullable<AppSettings['siteRules']> = {},
  opts?: {
    sitePlays?: Record<string, string[]>;
    siteOrder?: string[];
    favorites?: string[];
    hostStats?: Record<string, HostSpeedTelemetry>;
  }
): DeeplinkSite[] {
  const n = sites.length;
  if (n === 0) return [];
  type RuleVal = NonNullable<AppSettings['siteRules']>[string];
  const byExact = new Map<string, RuleVal>();
  const byStem = new Map<string, RuleVal>();
  if (rules) {
    for (const k in rules) {
      if (!HAS_OWN.call(rules, k)) continue;
      const v = rules[k];
      byExact.set(k, v);
      const stem = siteStem(k);
      if (stem && !byStem.has(stem)) byStem.set(stem, v);
    }
  }
  const statExact = new Map<string, HostSpeedTelemetry>();
  const statStem = new Map<string, HostSpeedTelemetry>();
  const hostStats = opts?.hostStats;
  if (hostStats) {
    for (const k in hostStats) {
      if (!HAS_OWN.call(hostStats, k)) continue;
      const v = hostStats[k];
      if (!v || typeof v !== 'object') continue;
      const ck = cleanHost(k);
      if (ck && !statExact.has(ck)) statExact.set(ck, v);
      const stem = stemOfCleanHost(ck || k);
      if (stem && !statStem.has(stem)) statStem.set(stem, v);
    }
  }
  const favSet = new Set<string>();
  const favList = opts?.favorites;
  if (favList) {
    for (let i = 0; i < favList.length; i++) {
      const stem = siteStem(favList[i]);
      if (stem) favSet.add(stem);
    }
  }
  const orderMap = new Map<string, number>();
  const orderList = opts?.siteOrder;
  if (orderList) {
    for (let i = 0; i < orderList.length; i++) {
      const stem = siteStem(orderList[i]);
      if (stem && !orderMap.has(stem)) orderMap.set(stem, i);
    }
  }
  const playsMap = new Map<string, number>();
  const sitePlays = opts?.sitePlays;
  if (sitePlays) {
    for (const k in sitePlays) {
      if (!HAS_OWN.call(sitePlays, k)) continue;
      const stem = siteStem(k);
      if (stem) {
        const t = sitePlays[k];
        playsMap.set(stem, Array.isArray(t) ? t.length : 0);
      }
    }
  }

  const now = Date.now();
  const hasTelemetry = hostStats !== undefined;
  const scored = new Array<{ site: DeeplinkSite; score: number; origIdx: number }>(n);
  for (let i = 0; i < n; i++) {
    const s = sites[i];
    const clean = cleanHost(s.host);
    const stem = stemOfCleanHost(clean);
    const rule = byExact.get(clean) ?? byStem.get(stem);
    const stat = hasTelemetry ? (statExact.get(clean) ?? statStem.get(stem)) : undefined;
    const challenged = Boolean(rule?.challenged || s.challenged);
    let score: number;
    if (s.dead) score = 20_000;
    else if (rule?.challenged) score = 10_000;
    else if (s.challenged) score = 5_000;
    else {
      const orderIdx = orderMap.get(stem);
      if (orderIdx !== undefined) {
        score = -5000 + orderIdx;
      } else {
        const plays = playsMap.get(stem) ?? 0;
        const wins = Number(rule?.wins ?? 0) || 0;
        const fails = Number(rule?.fails ?? 0) || 0;
        const speedPrio = hasTelemetry
          ? scoreHostSpeedPriority(stat, {
              stable: s.stable,
              has4k: s.has4k,
              maxHeight: s.maxHeight,
              directExtract: s.directExtract,
              feedScore: s.score,
              catalogCoverage: s.catalogCoverage,
              avgMs: s.avgMs,
              dead: s.dead
            }, now)
          : ((s.directExtract ? 95 : 0) + Math.round(Math.min(1000, Math.max(0, s.score ?? 0)) * 0.12) + (s.stable ? 32 : 0) + (isSiteVerified4k(s) ? 320 : 0));
        score =
          -((favSet.has(stem) ? 1000 : 0) +
            Math.min(180, plays * 8) +
            speedPrio +
            (s.support ?? 0) * 2 +
            (wins > 10 ? 10 : wins) * 3) +
          (fails > 10 ? 10 : fails) * 6;
      }
    }
    scored[i] = {
      site: challenged ? { ...s, challenged: true } : { ...s },
      score,
      origIdx: i
    };
  }
  if (n > 1) {
    scored.sort((a, b) => a.score - b.score || a.origIdx - b.origIdx);
  }
  const out = new Array<DeeplinkSite>(n);
  for (let i = 0; i < n; i++) out[i] = scored[i].site;
  return out;
}

function normaliseIndexType(t: string): string {
  const lower = t.toLowerCase();
  if (INDEX_PLAYLIST_RE.test(lower)) return 'playlist';
  if (INDEX_DEEPLINK_RE.test(lower)) return 'deeplinks';
  if (INDEX_EVENT_RE.test(lower)) return 'events';
  return INDEX_SITE_RE.test(lower) ? 'sites' : lower || 'sites';
}

export function parseSourceIndex(text: string): { validJson: boolean; name?: string; sources: CatalogSourceEntry[]; workingUrl?: string } {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return { validJson: false, sources: [] }; }
  if (!isObj(raw)) return { validJson: true, sources: [] };
  const named = !Array.isArray(raw) && typeof raw.name === 'string' ? raw.name : undefined;
  const rawWorking = !Array.isArray(raw) && typeof raw.working === 'string' ? raw.working.trim() : '';
  const workingUrl = /^https:\/\//i.test(rawWorking) ? rawWorking : undefined;
  const list = Array.isArray(raw) ? raw : Array.isArray(raw.sources) ? raw.sources : null;
  if (!list) return { validJson: true, name: named, sources: [], ...(workingUrl ? { workingUrl } : {}) };
  const out: CatalogSourceEntry[] = [];
  for (let i = 0; i < list.length; i++) {
    const o = list[i];
    if (!isObj(o)) continue;
    const url = String(o.url ?? o.link ?? '');
    if (!HTTP_URL_RE.test(url)) continue;
    const host = hostOf(url, url);
    out.push({
      id: String(o.id ?? `src-${i}-${host}`), name: String(o.name ?? o.title ?? host),
      type: normaliseIndexType(String(o.type ?? o.kind ?? 'sites')), url,
      description: o.description ? String(o.description) : undefined,
      languages: o.languages ? String(o.languages) : undefined,
      adult: Boolean(o.adult), isDefault: Boolean(o.isDefault ?? o.default),
      ...(o.default === true || o.isDefault === true ? { default: true } : {})
    });
  }
  return { validJson: true, name: named, sources: out, ...(workingUrl ? { workingUrl } : {}) };
}

const SEVEN_DAYS_SEC = 7 * 86400;

/**
 * Parse daily site working check JSON (`{ at: epochSec, sites: { "<stem>": { movie: 0, episode: 2, anime: 0 } } }`).
 * Returns `{}` when stale (>= 7 days old) or malformed.
 */
export function parseWorkingSites(text: string, nowSec = Math.floor(Date.now() / 1000)): Record<string, Record<string, number>> {
  const parsed = parseJsonObj(text);
  if (!parsed) return {};
  const atRaw = Number(parsed.at ?? 0);
  const at = Number.isFinite(atRaw) ? (atRaw > 1e12 ? Math.floor(atRaw / 1000) : atRaw) : 0;
  if (!at || nowSec - at >= SEVEN_DAYS_SEC) return {};
  const sites = parsed.sites;
  if (!isObj(sites)) return {};
  const out: Record<string, Record<string, number>> = {};
  const keys = Object.keys(sites);
  for (let i = 0; i < keys.length; i++) {
    const rawKey = keys[i];
    if (!rawKey || rawKey === '__proto__' || rawKey === 'constructor' || rawKey === 'prototype') continue;
    const entry = sites[rawKey];
    if (!isObj(entry)) continue;
    const stem = siteStem(rawKey) || rawKey.toLowerCase();
    const rec: Record<string, number> = {};
    const kinds = ['movie', 'episode', 'anime'];
    for (let j = 0; j < kinds.length; j++) {
      const k = kinds[j];
      const n = Number(entry[k]);
      if (Number.isFinite(n) && n >= 0) rec[k] = Math.floor(n);
    }
    out[stem] = rec;
  }
  return out;
}

/** 1 = played on last daily check, -1 = failed >= 2 checks in a row, 0 = unknown. */
export function siteWorkingStatus(
  working: Record<string, Record<string, number>>,
  hostOrUrl: string,
  kind: 'movie' | 'episode' | 'anime'
): 1 | 0 | -1 {
  if (!working || !hostOrUrl) return 0;
  const h = cleanHost(hostOf(hostOrUrl, hostOrUrl));
  const stem = siteStem(h) || h.toLowerCase();
  const rec = (HAS_OWN.call(working, stem) ? working[stem] : undefined)
    ?? (HAS_OWN.call(working, h) ? working[h] : undefined);
  if (!rec) return 0;
  const missed = HAS_OWN.call(rec, kind) ? rec[kind] : 1;
  return missed === 0 ? 1 : missed >= 2 ? -1 : 0;
}

/**
 * Merge favorited sites ahead of catalog entries, deduplicating moved domains by site stem.
 * If a favorite matches a catalog entry by stem at a new address, keep the catalog's new address;
 * if it matches one of the catalog entry's mirrors, keep the user's saved mirror URL.
 */
export function mergeFavoriteSites<T extends { url: string; mirrors?: string[] }>(
  favs: readonly T[],
  catalog: readonly T[]
): T[] {
  const out: T[] = [];
  const rest: T[] = catalog.slice();
  const seen = new Set<string>();
  const keyOf = (url: string): string => {
    const h = cleanHost(hostOf(url, url));
    return siteStem(h) || h || url.toLowerCase();
  };
  for (let i = 0; i < favs.length; i++) {
    const f = favs[i];
    if (!f || !f.url) continue;
    const fKey = keyOf(f.url);
    let matchIdx = -1;
    let exact = false;
    let isMirror = false;
    for (let j = 0; j < rest.length; j++) {
      if (rest[j] && rest[j].url === f.url) { matchIdx = j; exact = true; break; }
    }
    if (matchIdx < 0) {
      for (let j = 0; j < rest.length; j++) {
        const mirrors = rest[j]?.mirrors;
        if (Array.isArray(mirrors) && mirrors.indexOf(f.url) >= 0) { matchIdx = j; isMirror = true; break; }
      }
    }
    if (matchIdx < 0) {
      for (let j = 0; j < rest.length; j++) {
        if (rest[j] && keyOf(rest[j].url) === fKey) { matchIdx = j; break; }
      }
    }
    if (seen.has(fKey) && !exact) continue;
    seen.add(fKey);
    let chosen = f;
    if (matchIdx >= 0) {
      const catEntry = rest[matchIdx];
      seen.add(keyOf(catEntry.url));
      rest.splice(matchIdx, 1);
      chosen = (exact || isMirror) ? f : catEntry;
    }
    out.push(chosen);
  }
  for (let i = 0; i < rest.length; i++) {
    const item = rest[i];
    if (item && item.url) out.push(item);
  }
  return out;
}

function toEpochSec(v: unknown): number {
  if (typeof v === 'number' && Number.isFinite(v)) return v > 1e12 ? Math.floor(v / 1000) : Math.floor(v);
  if (typeof v === 'string' && v.trim()) {
    const n = Number(v);
    if (Number.isFinite(n)) return n > 1e12 ? Math.floor(n / 1000) : Math.floor(n);
    const ms = Date.parse(v);
    if (Number.isFinite(ms)) return Math.floor(ms / 1000);
  }
  return 0;
}

export function scoreEvent(
  event: Pick<SportEvent, 'title' | 'league' | 'sport' | 'popularity' | 'countries'>,
  region: string,
  favs: string[]
): number {
  let score = 1 + (Number(event.popularity) || 0);
  const cc = String(region ?? '').trim().toUpperCase();
  if (cc && Array.isArray(event.countries)) for (const c of event.countries) if (typeof c === 'string' && c.toUpperCase() === cc) score *= 2;
  if (Array.isArray(favs) && favs.length > 0) {
    const hay = `${event.title ?? ''} ${event.league ?? ''} ${event.sport ?? ''}`.toLowerCase();
    for (let j = 0; j < favs.length; j++) {
      const needle = String(favs[j] ?? '').toLowerCase();
      if (needle && hay.includes(needle)) score += 1e9 * (10 - Math.min(j, 9));
    }
  }
  return score;
}

export function parseScoredEvents(jsonText: string, region: string, nowSec = Math.floor(Date.now() / 1000)): Array<{ event: SportEvent; score: number }> {
  const parsed = parseJsonObj(jsonText);
  if (!parsed) return [];
  const docObj = Array.isArray(parsed) ? { events: parsed } : parsed;
  const cc = String(region ?? '').trim().toUpperCase();
  const favMap = isObj(docObj.favorites) ? docObj.favorites : {};
  const rawFavs = cc && HAS_OWN.call(favMap, cc) && Array.isArray(favMap[cc]) ? (favMap[cc] as unknown[]) : [];
  const favList: string[] = [];
  for (let i = 0; i < rawFavs.length; i++) {
    const f = trimStr(rawFavs[i]).toLowerCase();
    if (f) favList.push(f);
  }
  const rawList = Array.isArray(docObj.events) ? docObj.events : Array.isArray(docObj.matches) ? docObj.matches : [];
  const scored: Array<{ event: SportEvent; score: number }> = [];
  for (let i = 0; i < rawList.length; i++) {
    const o = rawList[i];
    if (!isObj(o)) continue;
    const title = trimStr(o.title ?? o.name), start = toEpochSec(o.start ?? o.timestamp ?? o.time), end = toEpochSec(o.end) || (start ? start + 7200 : 0);
    const links: SportLink[] = [];
    if (Array.isArray(o.links)) {
      for (const l of o.links) {
        if (typeof l === 'string') { const url = l.trim(); if (HTTP_URL_RE.test(url)) links.push({ name: cleanHost(url) || url, url }); }
        else if (isObj(l)) { const url = trimStr(l.url ?? l.href ?? l.link); if (HTTP_URL_RE.test(url)) links.push({ name: trimStr(l.name ?? l.label) || cleanHost(url) || url, url }); }
      }
    }
    if (!title || start <= 0 || end <= nowSec || !links.length || start > nowSec + TWELVE_HOURS_SEC) continue;
    const event: SportEvent = {
      id: trimStr(o.id) || `ev-${start}-${i}-${title.toLowerCase().replace(SLUG_BAD_RE, '-').slice(0, 32)}`,
      title, league: trimStr(o.league ?? o.competition), sport: trimStr(o.sport ?? o.category), start, end,
      popularity: Number(o.popularity) || 0, countries: trimStrArr(o.countries).map((c) => c.toUpperCase()),
      logos: trimStrArr(o.logos).filter((u) => HTTP_URL_RE.test(u)).slice(0, 2), links, live: start <= nowSec && nowSec < end
    };
    scored.push({ event, score: scoreEvent(event, cc, favList) });
  }
  scored.sort((a, b) => (a.event.live !== b.event.live ? (a.event.live ? -1 : 1) : a.event.live ? b.score - a.score || a.event.start - b.event.start : a.event.start - b.event.start || b.score - a.score));
  return scored;
}

export const parseEventsJson = (jsonText: string, region: string, nowSec = Math.floor(Date.now() / 1000)): SportEvent[] =>
  parseScoredEvents(jsonText, region, nowSec).map((x) => x.event);

/** Promote up to `maxPromoted` (default 4) healthy 4K sites into the leading race slots without starving fast backups. */
export function interleave4kSites<T>(
  sites: T[],
  opts: { is4k: (s: T) => boolean; isHealthy?: (s: T) => boolean; maxPromoted?: number }
): T[] {
  const maxPromoted = Math.max(1, opts.maxPromoted ?? 4);
  if (sites.length <= 1) return sites.slice();
  const promoted: T[] = [];
  const rest: T[] = [];
  for (let i = 0; i < sites.length; i++) {
    const s = sites[i];
    const healthy = opts.isHealthy ? opts.isHealthy(s) : true;
    if (promoted.length < maxPromoted && opts.is4k(s) && healthy) {
      promoted.push(s);
    } else {
      rest.push(s);
    }
  }
  if (promoted.length === 0) return sites.slice();
  return promoted.concat(rest);
}

const UNRESOLVED_TPL_RE = /\{(?:tmdb|imdb|season|episode|ep|s|e)\}/i;
const TPL_TMDB_RE = /\{tmdb\}/gi;
const TPL_IMDB_RE = /\{imdb\}/gi;
const TPL_SEASON_RE = /\{(?:season|s)\}/gi;
const TPL_EPISODE_RE = /\{(?:episode|ep|e)\}/gi;

/** BYO-safe deeplink template resolver supporting `{tmdb}`, `{imdb}`, movie, series, and Season 0 specials. */
export function resolveDeeplinkTemplates(
  entries: Array<{
    name?: string;
    host?: string;
    base?: string;
    movie?: string;
    tv?: string;
    episode?: string;
    anime?: string;
    [k: string]: unknown;
  }>,
  opts: {
    tmdb?: number | string;
    imdb?: string;
    type: 'movie' | 'series';
    season?: number;
    episode?: number;
    anime?: boolean;
  }
): Array<Record<string, unknown> & { url: string }> {
  const tmdbStr = opts.tmdb != null ? String(opts.tmdb).trim() : '';
  const hasTmdb = Boolean(tmdbStr && tmdbStr !== '0' && tmdbStr !== 'NaN');
  const imdbRaw = String(opts.imdb || '').trim();
  const hasImdb = /^tt\d{5,10}$/i.test(imdbRaw);
  if (!hasTmdb && !hasImdb) return [];
  const hasSeason = typeof opts.season === 'number' && Number.isFinite(opts.season) && opts.season >= 0;
  const hasEp = typeof opts.episode === 'number' && Number.isFinite(opts.episode) && opts.episode >= 0;
  const s = hasSeason ? String(opts.season) : '';
  const e = hasEp ? String(opts.episode) : '';
  const tmdbEnc = hasTmdb ? encodeURIComponent(tmdbStr) : '';
  const imdbEnc = hasImdb ? encodeURIComponent(imdbRaw) : '';
  const seasonEnc = hasSeason ? encodeURIComponent(s) : '';
  const epEnc = hasEp ? encodeURIComponent(e) : '';
  const out: Array<Record<string, unknown> & { url: string }> = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (!entry) continue;
    let tpl = '';
    if (opts.type === 'movie') {
      tpl = (opts.anime && typeof entry.anime === 'string' && entry.anime) || (typeof entry.movie === 'string' ? entry.movie : '');
    } else {
      if (hasSeason && hasEp && typeof entry.episode === 'string' && entry.episode) tpl = entry.episode;
      else if (opts.anime && typeof entry.anime === 'string' && entry.anime) tpl = entry.anime;
      else if (typeof entry.tv === 'string' && entry.tv) tpl = entry.tv;
      else if (typeof entry.episode === 'string' && entry.episode) tpl = entry.episode;
    }
    if (!tpl) continue;
    let url = tpl;
    if (hasTmdb) url = url.replace(TPL_TMDB_RE, tmdbEnc);
    if (hasImdb) url = url.replace(TPL_IMDB_RE, imdbEnc);
    if (hasSeason) url = url.replace(TPL_SEASON_RE, seasonEnc);
    if (hasEp) url = url.replace(TPL_EPISODE_RE, epEnc);
    if (UNRESOLVED_TPL_RE.test(url)) continue;
    if (!HTTP_URL_RE.test(url) && typeof entry.base === 'string' && HTTP_URL_RE.test(entry.base)) {
      url = `${entry.base.replace(/\/+$/, '')}${url.startsWith('/') ? '' : '/'}${url}`;
    }
    if (!HTTP_URL_RE.test(url)) continue;
    out.push({ ...entry, url });
  }
  return out;
}
