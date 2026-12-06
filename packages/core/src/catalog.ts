import type {
  AppSettings, CatalogEpisode, CatalogSourceEntry, CatalogTitle,
  DeeplinkSite, PlatformService, SiteSource, SkipPart, SportEvent, SportLink
} from './types';
import { siteStem } from './library';
import { cleanHost, hostOf } from './parsers';

const VALID_CATEGORIES = new Set(['movies', 'tv', 'anime', 'iptv', 'other']);
const IMDB_LINK_RE = /imdb\.com\/title\/(tt\d+)/;
const TWELVE_HOURS_SEC = 12 * 3600;
let idCounter = 0;

const isObj = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === 'object');
const slug = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'src';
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
    if (!name || !url || !/^https?:\/\//i.test(url)) continue;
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

export const MOVIE_GENRES = [
  'Action', 'Comedy', 'Drama', 'Thriller', 'Sci-Fi', 'Horror', 'Romance',
  'Adventure', 'Crime', 'Animation', 'Fantasy', 'Mystery', 'Documentary', 'Family'
];

export const TV_GENRES = [
  'Drama', 'Comedy', 'Action & Adventure', 'Sci-Fi & Fantasy', 'Crime',
  'Mystery', 'Thriller', 'Animation', 'Documentary', 'Reality', 'Kids', 'Family'
];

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

export const languagesForCountry = (country: string): string[] => LOCAL_LANGS[(country ?? '').toUpperCase()] ?? [];

const PLATFORM_SERVICES: Array<[string, string, string, string]> = [
  ['nfx', 'Netflix', '#E50914', ''], ['amp', 'Prime Video', '#1A98FF', ''], ['dnp', 'Disney+', '#4E8DFF', '!IN'],
  ['jhs', 'Hotstar+', '#E6399B', 'IN'], ['hbm', 'HBO Max', '#9B6BFF', ''], ['atp', 'Apple TV+', '#FFFFFF', ''],
  ['zee', 'Zee5', '#B36BFF', 'IN'], ['hlu', 'Hulu', '#1CE783', 'US'], ['pcp', 'Peacock', '#FFD21F', 'US'],
  ['pmp', 'Paramount+', '#3D8BFF', ''], ['cru', 'Crunchyroll', '#F47521', '']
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

export function parseCinemetaMeta(o: Record<string, unknown>, type: 'movie' | 'series'): CatalogTitle {
  const src = isObj(o) ? o : {};
  const rawGenres = src.genres ?? src.genre;
  const genres = Array.isArray(rawGenres) ? rawGenres : typeof rawGenres === 'string' && rawGenres.trim() ? [rawGenres.trim()] : [];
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
    genres: [...new Set(genres.map(String))].join(' · '), trailer: firstTrailer ? String(firstTrailer.source ?? '') : '',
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
    t.tmdb = String(o.id ?? '').replace(/^tmdb:/, '');
    t.id = imdb;
    t.poster = t.poster.replace('/t/p/w342/', '/t/p/w500/');
    out.push(t);
  }
  return out;
}

export function parseBrandTitle(x: Record<string, unknown>): CatalogTitle | null {
  if (!isObj(x)) return null;
  const id = String(x.id ?? ''), name = String(x.name ?? '');
  if (!id.startsWith('tt') || !name) return null;
  return {
    id, tmdb: String(x.tmdb ?? ''), type: String(x.type ?? 'movie') === 'series' ? 'series' : 'movie',
    name, year: String(x.year ?? ''), released: '', rating: String(x.rating ?? ''), poster: String(x.poster ?? ''),
    background: '', overview: '', runtime: '', genres: '', trailer: '', anime: false, episodes: [],
    tags: Array.isArray(x.tags) ? x.tags.map(String) : undefined
  };
}

export function parseIntroDb(json: string | null): SkipPart[] {
  const parsed = parseJsonObj(json);
  if (!parsed) return [];
  const out: SkipPart[] = [];
  for (const kind of ['recap', 'intro', 'credits', 'preview'] as const) {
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

export function rankDeeplinks(
  sites: DeeplinkSite[],
  rules: NonNullable<AppSettings['siteRules']> = {},
  opts?: { sitePlays?: Record<string, string[]>; siteOrder?: string[]; favorites?: string[] }
): DeeplinkSite[] {
  type RuleVal = NonNullable<AppSettings['siteRules']>[string];
  const byStem = new Map<string, RuleVal>();
  for (const [k, v] of Object.entries(rules)) { const stem = siteStem(k); if (stem && !byStem.has(stem)) byStem.set(stem, v); }
  const favSet = new Set((opts?.favorites ?? []).map(siteStem).filter(Boolean));
  const orderMap = new Map<string, number>();
  (opts?.siteOrder ?? []).forEach((s, i) => { const stem = siteStem(s); if (stem && !orderMap.has(stem)) orderMap.set(stem, i); });
  const playsMap = new Map<string, number>();
  if (opts?.sitePlays) for (const [k, t] of Object.entries(opts.sitePlays)) { const stem = siteStem(k); if (stem) playsMap.set(stem, Array.isArray(t) ? t.length : 0); }
  return sites
    .map((s) => {
      const clean = cleanHost(s.host), stem = siteStem(clean), rule = rules[clean] ?? byStem.get(stem), challenged = Boolean(rule?.challenged || s.challenged);
      const score = rule?.challenged
        ? 10_000
        : s.challenged
          ? 5_000
          : orderMap.has(stem)
            ? -5000 + orderMap.get(stem)!
            : -((favSet.has(stem) ? 1000 : 0) + Math.min(50, playsMap.get(stem) ?? 0) * 10 + (s.stable ? 32 : 0) + (s.support ?? 0) * 2 + (s.has4k ? 1 : 0) + Math.min(10, Number(rule?.wins ?? 0) || 0) * 3) + Math.min(10, Number(rule?.fails ?? 0) || 0) * 6;
      return { site: { ...s, ...(challenged ? { challenged: true } : {}) }, score };
    })
    .sort((a, b) => a.score - b.score || a.site.host.localeCompare(b.site.host))
    .map((d) => d.site);
}

function normaliseIndexType(t: string): string {
  const lower = t.toLowerCase();
  if (/playlist|channel|iptv|m3u/.test(lower)) return 'playlist';
  if (/deeplink|title|link/.test(lower)) return 'deeplinks';
  if (/event|sport|match/.test(lower)) return 'events';
  return /site|scraper/.test(lower) ? 'sites' : lower || 'sites';
}

export function parseSourceIndex(text: string): { validJson: boolean; name?: string; sources: CatalogSourceEntry[] } {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return { validJson: false, sources: [] }; }
  if (!isObj(raw)) return { validJson: true, sources: [] };
  const named = !Array.isArray(raw) && typeof raw.name === 'string' ? raw.name : undefined;
  const list = Array.isArray(raw) ? raw : Array.isArray(raw.sources) ? raw.sources : null;
  if (!list) return { validJson: true, name: named, sources: [] };
  const out: CatalogSourceEntry[] = [];
  for (let i = 0; i < list.length; i++) {
    const o = list[i];
    if (!isObj(o)) continue;
    const url = String(o.url ?? o.link ?? '');
    if (!/^https?:\/\//i.test(url)) continue;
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
  return { validJson: true, name: named, sources: out };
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
  const favList = cc && Array.isArray(favMap[cc]) ? (favMap[cc] as unknown[]).map(trimStr).filter(Boolean) : [];
  const rawList = Array.isArray(docObj.events) ? docObj.events : Array.isArray(docObj.matches) ? docObj.matches : [];
  const scored: Array<{ event: SportEvent; score: number }> = [];
  for (let i = 0; i < rawList.length; i++) {
    const o = rawList[i];
    if (!isObj(o)) continue;
    const title = trimStr(o.title ?? o.name), start = toEpochSec(o.start ?? o.timestamp ?? o.time), end = toEpochSec(o.end) || (start ? start + 7200 : 0);
    const links: SportLink[] = [];
    if (Array.isArray(o.links)) {
      for (const l of o.links) {
        if (typeof l === 'string') { const url = l.trim(); if (/^https?:\/\//i.test(url)) links.push({ name: cleanHost(url) || url, url }); }
        else if (isObj(l)) { const url = trimStr(l.url ?? l.href ?? l.link); if (/^https?:\/\//i.test(url)) links.push({ name: trimStr(l.name ?? l.label) || cleanHost(url) || url, url }); }
      }
    }
    if (!title || start <= 0 || end <= nowSec || !links.length || start > nowSec + TWELVE_HOURS_SEC) continue;
    const event: SportEvent = {
      id: trimStr(o.id) || `ev-${start}-${i}-${title.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 32)}`,
      title, league: trimStr(o.league ?? o.competition), sport: trimStr(o.sport ?? o.category), start, end,
      popularity: Number(o.popularity) || 0, countries: trimStrArr(o.countries).map((c) => c.toUpperCase()),
      logos: trimStrArr(o.logos).filter((u) => /^https?:\/\//i.test(u)).slice(0, 2), links, live: start <= nowSec && nowSec < end
    };
    scored.push({ event, score: scoreEvent(event, cc, favList) });
  }
  scored.sort((a, b) => (a.event.live !== b.event.live ? (a.event.live ? -1 : 1) : a.event.live ? b.score - a.score || a.event.start - b.event.start : a.event.start - b.event.start || b.score - a.score));
  return scored;
}

export const parseEventsJson = (jsonText: string, region: string, nowSec = Math.floor(Date.now() / 1000)): SportEvent[] =>
  parseScoredEvents(jsonText, region, nowSec).map((x) => x.event);
