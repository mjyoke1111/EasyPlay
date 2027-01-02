import {
  BRAND_BASE_MIRRORS, BUNDLED_FALLBACK_DEEPLINKS, BUNDLED_FALLBACK_INDEX, COLLECTION_MIRRORS, DEEPLINK_MIRRORS, FILM_SERIES_MIRRORS,
  EASYPLAY_INDEX_URL, INDEX_MIRRORS, LANGUAGE_BASE_MIRRORS, MOVIE_GENRES, TV_GENRES, ANIME_GENRES,
  buildStremioSubUrl, buildSubdlSearchUrl, buildSubtitleDbSearchUrl, buildWyzieSearchUrl,
  cinemetaExtra, cleanAioUrl, cleanHost, defaultAutoPlayProfile, hostOf, isSiteVerified4k, languagesForCountry,
  isKidSafeTitle,
  normalizeCatalog, normalizeHomeRows, normalizeNavTabs, normalizeStartTab, normalizeSubLang, parseAniSkip, parseBrandTitle, parseCinemetaList,
  parseCinemetaMeta, parseIntroDb, parseM3U, parseMdbBatchResponse, parseMdbRatings, parseScoredEvents, parseSourceIndex,
  parseStremioSubResponse, parseSubdlResponse, parseSubtitleDbResponse, parseTmdbAddonList, parseWorkingSites, parseWyzieResponse,
  platformsForCountry, rankAndDedupeSubtitles, rankDeeplinks, rankPersonFallbackTitles, sanitizeDebridSettings, siteStem, siteWorkingStatus,
  type MdbBatchEntry, type SubtitleItem
} from '@easyplay/core';
import type {
  Brand, CalendarEpisode, CatalogTitle, ContinueEntry, DeeplinkSite, FavoriteEntry, IptvChannel,
  IptvPlaylist, MyListItem, ResumeEntry, SiteSource, SkipPart, SourceIndex, SportEvent
} from '@easyplay/core';
import { refreshPlaylistById, syncPlaylistSource } from './iptv';
import { getRaceStats, maybeScheduleBackgroundProbe } from './racer';
import {
  K, SA_UNHANDLED, cleanAddonUrl, dispatchSaEvent, fetchExternalText, firstMirrorText, getSettings,
  healthPayload, lsGet, lsSet, nativeAndroidBridge, proxyBase, readJson, saListWatched, saProfilesState,
  saReadWatched, saWatchedKey, setSettings, uid, writeJson
} from './store';

const IS_BYO_SOURCES = import.meta.env.VITE_BYO_SOURCES === '1';
const CINEMETA = 'https://v3-cinemeta.strem.io';
const CINEMETA_LIVE = 'https://cinemeta-live.strem.io';
const KITSU = 'https://anime-kitsu.strem.fun';
const TMDB_ADDON = import.meta.env.VITE_BYO_SOURCES === '1' ? '' : 'https://tmdb.elfhosted.com';
const PLATFORMS = import.meta.env.VITE_BYO_SOURCES === '1' ? '' : 'https://7a82163c306e-stremio-netflix-catalog-addon.baby-beamup.club';
const DEFAULT_SUBTITLE_ADDON = import.meta.env.VITE_BYO_SOURCES === '1' ? '' : 'https://opensubtitles-v3.strem.io';
const INTRO_DB = 'https://api.theintrodb.org/v2/media?tmdb_id=';
const ARM = 'https://arm.haglund.dev/api/v2/imdb?id=';
const ANISKIP = 'https://api.aniskip.com/v2/skip-times/';
const PERSON_UA = import.meta.env.VITE_BYO_SOURCES === '1'
  ? 'easyPLAY (https://github.com/mjyoke1111/EasyPlay-Tizen)'
  : 'easyPLAY (https://github.com/mjyoke1111/EasyPlay)';

const AIO_OWN_CATALOGS = new Set(['tmdb.top', 'tmdb.trending', 'tmdb.year', 'tmdb.language', 'mal.airing', 'mal.season_top', 'mal.most_popular', 'mal.top_anime']);
const AIO_PREFIX_RE = /^(TMDB|TVDB|MAL|MyAnimeList|AniList|Trakt|MDBList|Simkl|Letterboxd|IMDb|Kitsu|TVmaze|LumiereDB|Lumiere|StremThru|FlixPatrol|PublicMetaDB|MovieLens|AIOMetadata|AIOM)\b\s*[:\-\u2013\u00b7|]?\s*/i;

interface SaAioCatalogDef { type: string; id: string; name?: string; showInHome?: boolean; extraRequired?: unknown[]; extra?: Array<{ name?: string; isRequired?: boolean; options?: unknown[] }>; }
interface SaAioManifest { name?: string; catalogs?: SaAioCatalogDef[]; resources?: unknown[]; }

const getAioBase = (): string => cleanAioUrl(String(getSettings().aioUrl ?? ''));
const hasManifestResource = (resources: unknown, name: string): boolean =>
  Array.isArray(resources) && resources.some((r) => r === name || Boolean(r && typeof r === 'object' && (r as { name?: unknown }).name === name));

function aioHomeCatalogs(m: SaAioManifest): Array<{ type: string; id: string; name: string; extra: string }> {
  const out: Array<{ type: string; id: string; name: string; extra: string }> = [];
  for (const c of Array.isArray(m.catalogs) ? m.catalogs : []) {
    if (!c?.id || !c.type || c.showInHome === false) continue;
    const reqExtra = (Array.isArray(c.extra) && c.extra.some((e) => e?.isRequired)) || (Array.isArray(c.extraRequired) && c.extraRequired.length > 0);
    if (reqExtra || AIO_OWN_CATALOGS.has(c.id) || c.id.startsWith('streaming.')) continue;
    const label = String(c.name || c.id).replace(AIO_PREFIX_RE, '').trim() || String(c.name || c.id);
    out.push({ type: c.type, id: c.id, name: label, extra: `aio=${c.type}/${c.id}` });
  }
  return out;
}

async function fetchAioManifest(base: string, force = false): Promise<SaAioManifest | null> {
  if (!base) return null;
  const txt = await fetchExternalText(`${base}/manifest.json`, { ttlMs: 6 * 3600_000, force });
  if (!txt) return null;
  try { const p = JSON.parse(txt) as SaAioManifest; return p && typeof p === 'object' ? p : null; } catch { return null; }
}

function parseAioMetaObj(o: Record<string, unknown>, catalogType: string): CatalogTitle | null {
  if (!o || typeof o !== 'object') return null;
  const rawId = String(o.id ?? '');
  let imdb = rawId.startsWith('tt') ? rawId : String(o.imdb_id ?? o._imdbId ?? '');
  if (!imdb.startsWith('tt') && Array.isArray(o.links)) {
    for (const l of o.links as Array<{ url?: string }>) {
      const m = /imdb\.com\/title\/(tt\d+)/.exec(String(l?.url ?? ''));
      if (m) { imdb = m[1]; break; }
    }
  }
  imdb = imdb.replace(/:.*$/, '');
  if (!imdb.startsWith('tt')) return null;
  const rawType = String(o.type ?? '');
  const type: 'movie' | 'series' = rawType === 'movie' || rawType === 'series' ? rawType : catalogType.endsWith('movie') ? 'movie' : 'series';
  const merged: Record<string, unknown> = { ...o, id: imdb };
  if (!merged.moviedb_id) {
    const tmdbNum = Number(o._tmdbId ?? 0);
    if (tmdbNum > 0) merged.moviedb_id = String(tmdbNum);
    else if (rawId.startsWith('tmdb:')) merged.moviedb_id = rawId.slice(5);
  }
  const out = parseCinemetaMeta(merged, type);
  if (!out.name) return null;
  if (typeof o.logo === 'string' && o.logo.trim()) out.logo = o.logo.trim();
  const extras = (o.app_extras ?? {}) as { certifications?: Record<string, unknown>; certificationLocal?: unknown; certification?: unknown; cast?: Array<Record<string, unknown>> };
  const cert = String(extras.certifications?.US ?? extras.certificationLocal ?? extras.certification ?? o.ageRating ?? '').replace(/\s+-\s.*$/, '').trim();
  if (cert && !/^(?:nr|not rated|unrated|none)$/i.test(cert)) out.ageRating = cert;
  if (Array.isArray(extras.cast) && extras.cast.length) {
    out.people = extras.cast.slice(0, 20).map((p) => ({ name: String(p.name ?? '').trim(), character: p.character ? String(p.character).trim() : undefined, photo: p.photo ? String(p.photo).trim() : undefined })).filter((p) => p.name);
    if (!out.cast?.length) out.cast = out.people.map((p) => p.name);
  }
  if (catalogType.startsWith('anime') || Number(o._malId ?? o.mal_id ?? 0) > 0) out.anime = true;
  return out;
}

function parseAioListText(txt: string | null, catalogType: string): CatalogTitle[] {
  if (!txt) return [];
  try {
    const metas = (JSON.parse(txt) as { metas?: Array<Record<string, unknown>> }).metas;
    if (!Array.isArray(metas)) return [];
    const out: CatalogTitle[] = [];
    for (const m of metas) { const t = parseAioMetaObj(m, catalogType); if (t) out.push(t); }
    return out;
  } catch { return []; }
}

async function addIndexInternal(url?: string, enableDefaults = false): Promise<SourceIndex & { enabledCount?: number }> {
  const clean = String(url ?? '').trim();
  const target = IS_BYO_SOURCES ? clean : (clean || EASYPLAY_INDEX_URL);
  if (!/^https?:\/\//i.test(target)) throw new Error('Enter a valid http(s) index link');

  const indexes = readJson<SourceIndex[]>(K.indexes, []);
  let existing = indexes.find((i) => i.url === target);
  if (!existing) {
    const isDefault = !IS_BYO_SOURCES && (target === EASYPLAY_INDEX_URL || INDEX_MIRRORS.includes(target));
    const urlsToTry = !IS_BYO_SOURCES && isDefault ? [...new Set([target, ...INDEX_MIRRORS])] : [target];
    let text = await firstMirrorText(urlsToTry, { timeoutMs: 15_000, force: true });
    if (!IS_BYO_SOURCES && !text && isDefault) text = JSON.stringify(BUNDLED_FALLBACK_INDEX);
    if (!text) throw new Error('Could not read index');
    const parsed = parseSourceIndex(text);
    if (!parsed.validJson) throw new Error('This link does not point to a valid JSON source index');
    if (!parsed.sources.length) throw new Error('This index listed no valid sources');
    const now = new Date().toISOString();
    existing = {
      id: uid('idx'),
      name: parsed.name || (!IS_BYO_SOURCES && target === EASYPLAY_INDEX_URL ? 'easyPLAY index' : hostOf(target, target)),
      url: target,
      addedAt: now,
      fetchedAt: now,
      lastTriedAt: now,
      sources: parsed.sources,
      ...(parsed.workingUrl ? { workingUrl: parsed.workingUrl } : {})
    };
    indexes.push(existing);
    writeJson(K.indexes, indexes);
  }

  let enabledCount = 0;
  if (enableDefaults && existing.sources.length) {
    const adult = Boolean(getSettings().showAdult), sources = readJson<SiteSource[]>(K.sources, []);
    const allowed = existing.sources.filter((s) => !s.adult || adult);
    const defaults = allowed.filter((s) => s.isDefault ?? s.default);
    for (const s of defaults.length ? defaults : allowed) {
      if (sources.some((x) => x.url === s.url)) continue;
      const entry: SiteSource = { id: `${existing.id}:${s.id}`, name: s.name, url: s.url, category: s.type, type: s.type, adult: s.adult, enabled: true, addedAt: new Date().toISOString() };
      sources.push(entry); syncPlaylistSource(entry, 'add'); enabledCount += 1;
    }
    writeJson(K.sources, sources);
  }
  return { ...existing, enabledCount };
}

let bootstrapPromise: Promise<void> | null = null;
export async function ensureBootstrapped(): Promise<void> {
  if (IS_BYO_SOURCES || lsGet(K.bootstrapped) === '1') return;
  if (readJson<SiteSource[]>(K.sources, []).length > 0) { lsSet(K.bootstrapped, '1'); return; }
  const fb = parseSourceIndex(JSON.stringify(BUNDLED_FALLBACK_INDEX));
  if (fb.sources.length) {
    const now = new Date().toISOString(), idxId = uid('idx');
    writeJson(K.indexes, [{ id: idxId, name: fb.name || 'easyPLAY index', url: EASYPLAY_INDEX_URL, addedAt: now, fetchedAt: now, lastTriedAt: now, sources: fb.sources }]);
    const adult = Boolean(getSettings().showAdult);
    const allowed = fb.sources.filter((s) => !s.adult || adult);
    const defaults = allowed.filter((s) => s.isDefault ?? s.default);
    const seedSources: SiteSource[] = (defaults.length ? defaults : allowed).map((s) => ({
      id: `${idxId}:${s.id}`, name: s.name, url: s.url, category: s.type, type: s.type, adult: s.adult, enabled: true, addedAt: now
    }));
    writeJson(K.sources, seedSources);
    for (const s of seedSources) syncPlaylistSource(s, 'add');
    lsSet(K.bootstrapped, '1');
    if (!bootstrapPromise) bootstrapPromise = addIndexInternal(EASYPLAY_INDEX_URL, false).then(() => { bootstrapPromise = null; }, () => { bootstrapPromise = null; });
    return;
  }
  if (!bootstrapPromise) {
    bootstrapPromise = (async () => {
      try { await addIndexInternal(EASYPLAY_INDEX_URL, true); lsSet(K.bootstrapped, '1'); } catch { /* retry later */ } finally { bootstrapPromise = null; }
    })();
  }
  await bootstrapPromise;
}

/**
 * Paged Kitsu catalog (mirrors server CatalogService.animePaged).
 * Raw windows are 20 entries at fixed offsets; `skip` indexes the filtered,
 * deduplicated list. The state tracks rawOffset, so pages never overlap and
 * concurrent callers share the in-flight pump.
 */
const saAnimePageCache = new Map<string, {
  at: number; items: CatalogTitle[]; seen: Set<string>; rawOffset: number; exhausted: boolean; inflight: Promise<void> | null; transientFailed: boolean; budgetStopped: boolean;
}>();
const saAnimeClassicsCache = new Map<string, { at: number; items: CatalogTitle[] }>();
const saFreshCache = new Map<string, { at: number; items: CatalogTitle[] }>();
const saRatedCache = new Map<string, { at: number; items: CatalogTitle[] }>();
const saKidsCache = new Map<string, {
  createdAt: number; at: number; items: CatalogTitle[]; seen: Set<string>; brandPage: number; prefixDone: boolean;
  suffixSkip: number; suffixDone: boolean; lastSuffixSig: string; inflight: Promise<void> | null; transientFailed: boolean;
}>();
function saIsReleasedTitle(t: CatalogTitle, now = new Date()): boolean {
  const y = Number((/(\d{4})/.exec(t.released || t.year || '') ?? [])[1] ?? 0);
  if (!y) return true;
  const cur = now.getUTCFullYear();
  if (y < cur) return true;
  if (y > cur) return false;
  const full = /^(\d{4})-(\d{2})-(\d{2})/.exec(t.released || '');
  return !full || Date.UTC(Number(full[1]), Number(full[2]) - 1, Number(full[3])) <= now.getTime();
}
async function saKidsPage(type: 'movie' | 'series', skip: number, country: string): Promise<CatalogTitle[]> {
  const key = `kids:${type}:${country}`;
  const now = Date.now();
  let entry = saKidsCache.get(key);
  if (!entry || now - entry.createdAt > 600_000) {
    entry = {
      createdAt: now, at: now, items: [], seen: new Set(), brandPage: 1, prefixDone: IS_BYO_SOURCES,
      suffixSkip: 0, suffixDone: false, lastSuffixSig: '', inflight: null, transientFailed: false
    };
    saKidsCache.set(key, entry);
    if (saKidsCache.size > 16) saKidsCache.delete(saKidsCache.keys().next().value as string);
  }
  const state = entry;
  const PAGE_SIZE = 100;
  const MAX_KIDS_ITEMS = 20_000;
  if (skip >= MAX_KIDS_ITEMS) return []; // safety cap is a finite end, not retryable
  const MAX_WINDOWS_PER_PASS = 40;
  const want = skip + PAGE_SIZE;
  const append = (list: CatalogTitle[], safeTail: boolean): void => {
    for (const t of list) {
      if (!t.id) continue;
      const k = `${t.type}:${t.id}`;
      if (state.seen.has(k) || !saIsReleasedTitle(t)) continue;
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
        const pageNum = state.brandPage;
        const brandUrls = BRAND_BASE_MIRRORS.map((base) => `${base}kidstitles/${type}-${pageNum}.json`);
        let text = await firstMirrorText(
          brandUrls,
          { ttlMs: 1800_000 }
        );
        if (!text && pageNum > 1) {
          text = brandUrls.length
            ? await fetchExternalText(brandUrls[0], { ttlMs: 1800_000, force: true })
            : null;
        }
        if (!text) {
          if (pageNum === 1) { state.transientFailed = true; break; }
          state.prefixDone = true;
          continue;
        }
        let arr: unknown[] | null = null;
        try {
          const parsed = JSON.parse(text) as unknown[] | { titles?: unknown[] };
          arr = Array.isArray(parsed) ? parsed : Array.isArray(parsed.titles) ? parsed.titles : null;
        } catch {
          arr = null;
        }
        if (!arr) { state.transientFailed = true; break; }
        append(arr.map((x) => parseBrandTitle(x as Record<string, unknown>)).filter((t): t is CatalogTitle => t !== null), false);
        if (arr.length < 100) state.prefixDone = true;
        state.brandPage += 1;
        continue;
      }
      windows += 1;
      const suffixExtra = state.suffixSkip > 0 ? `genre=Family&skip=${state.suffixSkip}` : 'genre=Family';
      let page: CatalogTitle[] | null = null;
      try {
        page = await catalogList(type, suffixExtra, country, false);
      } catch {
        state.transientFailed = true;
        break;
      }
      if (!page) { state.transientFailed = true; break; }
      if (page.length === 0) { state.suffixDone = true; break; }
      const sig = page.map((t) => `${t.type}:${t.id}`).join('\u0001');
      if (sig && sig === state.lastSuffixSig) { state.suffixDone = true; break; }
      state.lastSuffixSig = sig;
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
async function saAnimePaged(catalog: string, skip: number, fromYear = 0, maxYear = 0): Promise<CatalogTitle[]> {
  const key = `${catalog}|${fromYear}|${maxYear}`;
  const now = Date.now();
  let entry = saAnimePageCache.get(key);
  if (!entry || now - entry.at > 600_000) {
    entry = { at: now, items: [], seen: new Set(), rawOffset: 0, exhausted: false, inflight: null, transientFailed: false, budgetStopped: false };
    saAnimePageCache.set(key, entry);
    if (saAnimePageCache.size > 64) saAnimePageCache.delete(saAnimePageCache.keys().next().value as string);
  }
  const state = entry;
  const want = skip + 50;
  // Safety budget for ONE call (see server animePaged): sparse filtered windows
  // advance within the pass; state persists so the next call resumes the cursor.
  const MAX_WINDOWS_PER_PASS = 40;
  const pump = async (): Promise<void> => {
    let pages = 0;
    let lastSignature = '';
    state.transientFailed = false;
    state.budgetStopped = false;
    while (state.items.length < want && !state.exhausted && pages < MAX_WINDOWS_PER_PASS) {
      const windowStart = state.rawOffset;
      const text = await fetchExternalText(
        `${KITSU}/catalog/anime/${catalog}${windowStart ? (catalog.includes('/') ? '&skip=' : '/skip=') + windowStart : ''}.json`,
        { ttlMs: 1800_000 }
      );
      // A transient failure is not the end of the catalog: keep the cursor and
      // let the caller see an error it can retry.
      if (!text) { state.transientFailed = true; break; }
      pages += 1;
      let metas: Array<Record<string, unknown>> = [];
      try { metas = (JSON.parse(text).metas ?? []) as Array<Record<string, unknown>>; } catch { state.transientFailed = true; break; }
      if (metas.length === 0) { state.exhausted = true; break; }
      if (metas.length < 20) state.exhausted = true;
      const signature = metas.map((o) => String(o.imdb_id ?? o.id ?? '')).join('\u0001');
      state.rawOffset += metas.length;
      if (signature === lastSignature) { state.exhausted = true; break; }
      lastSignature = signature;
      for (const o of metas) {
        const imdb = String(o.imdb_id ?? '');
        if (!imdb.startsWith('tt')) continue;
        const year = Number(/(\d{4})/.exec(String(o.releaseInfo ?? ''))?.[1] ?? 0);
        if (fromYear && year < fromYear) continue;
        if (maxYear && !(year > 0 && year <= maxYear)) continue;
        if (state.seen.has(imdb)) continue;
        const t = parseCinemetaMeta(o, String(o.type) === 'movie' ? 'movie' : 'series');
        t.id = imdb; t.anime = true;
        state.seen.add(imdb);
        state.items.push(t);
      }
    }
    // The budget cut this pass short before the requested offset had rows:
    // the cursor is preserved, so the caller can retry instead of seeing EOF.
    state.budgetStopped = pages >= MAX_WINDOWS_PER_PASS && state.items.length < want && !state.exhausted;
    state.at = Date.now();
  };
  while (state.inflight) await state.inflight;
  if (state.items.length < want && !state.exhausted) {
    state.inflight = pump();
    try { await state.inflight; } finally { state.inflight = null; }
  }
  const page = state.items.slice(skip, skip + 50);
  if (page.length === 0 && (state.transientFailed || state.budgetStopped)) throw new Error('Anime catalog temporarily unavailable');
  return page;
}

async function catalogKitsu(catalog: string, extra: string, fromYear = 0, maxYear = 0): Promise<CatalogTitle[]> {
  const skip = Number(/skip=(\d+)/.exec(extra)?.[1] ?? 0);
  return saAnimePaged(catalog, skip, fromYear, maxYear);
}

/** Fixed raw Kitsu windows for the curated Classics set (mirrors server CatalogService.animeClassics). */
async function kitsuClassics(catalog: string, skips: number[]): Promise<{ items: CatalogTitle[]; ok: boolean }> {
  const texts = await Promise.all(skips.map((skip) => fetchExternalText(
    `${KITSU}/catalog/anime/${catalog}${skip ? (catalog.includes('/') ? '&skip=' : '/skip=') + skip : ''}.json`,
    { ttlMs: 1800_000 }
  )));
  let ok = false;
  const seen = new Set<string>();
  const items: CatalogTitle[] = [];
  for (const text of texts) {
    if (text === null) continue;
    try {
      const metas = (JSON.parse(text) as { metas?: unknown[] }).metas ?? [];
      ok = true;
      for (const o of metas as Array<Record<string, unknown>>) {
        const imdb = String(o.imdb_id ?? '');
        if (!imdb.startsWith('tt') || seen.has(imdb)) continue;
        const year = Number(/(\d{4})/.exec(String(o.releaseInfo ?? ''))?.[1] ?? 0);
        if (!(year > 0 && year <= 2005)) continue;
        const t = parseCinemetaMeta(o, String(o.type) === 'movie' ? 'movie' : 'series');
        t.id = imdb; t.anime = true;
        seen.add(imdb);
        items.push(t);
      }
    } catch { /* bad page */ }
  }
  return { items, ok };
}

const PERSON_SERIES_QIDS = new Set(['Q5398426', 'Q581714', 'Q15416', 'Q1107', 'Q21191270', 'Q63952888', 'Q1259759']);
const PERSON_STRICT_SERIES_QIDS = new Set(['Q5398426', 'Q581714', 'Q15416', 'Q63952888', 'Q1259759']);
const PERSON_FILM_QIDS = new Set(['Q11424', 'Q24869', 'Q202866', 'Q24862', 'Q506240']);
const PERSON_EPISODE_QID = 'Q1983062';
const PERSON_RAW_LS_KEY = 'easyplay.sa.personRaw.v1';
const PERSON_PHOTO_LS_KEY = 'easyplay.sa.personPhotos.v1';
const PERSON_CACHE_TTL_MS = 1800_000;
const PERSON_DISK_TTL_MS = 24 * 3600_000;
const PERSON_PHOTO_TTL_MS = 7 * 24 * 3600_000;
const PERSON_PHOTO_MISS_MS = 10 * 60_000;
const PERSON_PHOTO_DESC_RE = /actor|actress|film|movie|director|screenwriter|writer|producer|comedian|singer|musician|entertainer|performer|television|voice|celebrity|model|presenter|playwright|filmmaker|animator/i;

interface SaRawPersonCredit {
  imdb: string;
  label: string;
  released: string;
  series: boolean;
}
interface SaRawPersonEntry {
  at: number;
  wikidataDone: boolean;
  tvmazeDone: boolean;
  items: SaRawPersonCredit[];
}
type SaPersistedPersonEntry = {
  at: number;
  w?: number;
  t?: number;
  items: Array<[string, string, string, 0 | 1]>;
};

const personRawCache = new Map<string, SaRawPersonEntry>();
const personParsedCache = new Map<string, { at: number; items: CatalogTitle[] }>();
const personInflight = new Map<string, Promise<SaRawPersonEntry>>();
const personPhotoCache = new Map<string, { at: number; url: string }>();
const personPhotoInflight = new Map<string, Promise<string>>();
const saTmdbMetaInflight = new Map<string, Promise<string | null>>();

function getSaPersonPhotoCached(key: string): string | undefined {
  const mem = personPhotoCache.get(key);
  if (mem) {
    const maxAge = mem.url ? PERSON_PHOTO_TTL_MS : PERSON_PHOTO_MISS_MS;
    if (Date.now() - mem.at < maxAge) return mem.url;
    personPhotoCache.delete(key);
  }
  const disk = readJson<Record<string, { at: number; url: string }>>(PERSON_PHOTO_LS_KEY, {});
  const hit = disk?.[key];
  if (hit && typeof hit.at === 'number' && typeof hit.url === 'string' && hit.url && Date.now() - hit.at < PERSON_PHOTO_TTL_MS) {
    setBoundedMapEntry(personPhotoCache, key, hit, 512);
    return hit.url;
  }
  return undefined;
}

function writeSaPersonPhotos(entries: Array<[string, string]>): void {
  const positive = entries.filter(([, url]) => Boolean(url));
  if (!positive.length) return;
  const prev = readJson<Record<string, { at: number; url: string }>>(PERSON_PHOTO_LS_KEY, {});
  const next: Record<string, { at: number; url: string }> = {};
  const now = Date.now();
  for (const [k, v] of Object.entries(prev)) {
    if (v && typeof v.at === 'number' && typeof v.url === 'string' && v.url && now - v.at < PERSON_PHOTO_TTL_MS) {
      next[k] = v;
    }
  }
  for (const [k, url] of positive) next[k] = { at: now, url };
  const keys = Object.keys(next);
  while (keys.length > 160) {
    const drop = keys.shift();
    if (drop) delete next[drop];
  }
  writeJson(PERSON_PHOTO_LS_KEY, next);
}

async function fetchOneSaPersonPhoto(rawName: string, timeoutMs = 2000): Promise<string> {
  const clean = rawName.trim();
  if (!clean) return '';
  const key = clean.toLowerCase();
  const cached = getSaPersonPhotoCached(key);
  if (cached !== undefined) return cached;
  const pending = personPhotoInflight.get(key);
  if (pending) return pending;

  const job = (async (): Promise<string> => {
    const tryWiki = async (slugName: string): Promise<{ url: string; disambig: boolean }> => {
      const txt = await fetchExternalText(
        `https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(slugName)}`,
        { ttlMs: PERSON_PHOTO_TTL_MS, timeoutMs, ua: PERSON_UA, skipSwr: true, singleAttempt: true, priority: 'low' }
      ).catch(() => null);
      if (!txt) return { url: '', disambig: false };
      try {
        const data = JSON.parse(txt) as { type?: string; description?: string; thumbnail?: { source?: string } };
        if (String(data.type ?? '').toLowerCase() === 'disambiguation') return { url: '', disambig: true };
        const desc = String(data.description ?? '');
        if (desc && !PERSON_PHOTO_DESC_RE.test(desc)) return { url: '', disambig: false };
        const src = String(data.thumbnail?.source ?? '').trim();
        return { url: /^https:\/\//i.test(src) ? src : '', disambig: false };
      } catch {
        return { url: '', disambig: false };
      }
    };

    const tryTvMaze = async (): Promise<string> => {
      const tvTxt = await fetchExternalText(
        `https://api.tvmaze.com/search/people?q=${encodeURIComponent(clean)}`,
        { ttlMs: PERSON_PHOTO_TTL_MS, timeoutMs, ua: PERSON_UA, skipSwr: true, singleAttempt: true, priority: 'low' }
      ).catch(() => null);
      if (!tvTxt) return '';
      try {
        const people = JSON.parse(tvTxt) as Array<{ person?: { name?: string; image?: { medium?: string; original?: string } } }>;
        const parts = key.split(/\s+/).filter(Boolean);
        const hit =
          people.find((x) => x.person?.name?.trim().toLowerCase() === key && (x.person?.image?.medium || x.person?.image?.original))
          ?? (parts.length >= 2
            ? people.find((x) => {
                const nm = String(x.person?.name ?? '').trim().toLowerCase();
                return nm.includes(parts[0]) && nm.includes(parts[parts.length - 1]) && (x.person?.image?.medium || x.person?.image?.original);
              })
            : undefined);
        const cand = String(hit?.person?.image?.medium || hit?.person?.image?.original || '').trim();
        return /^https:\/\//i.test(cand) ? cand : '';
      } catch {
        return '';
      }
    };

    const slug = clean.replace(/\s+/g, '_');
    const wikiP = tryWiki(slug).then(async (wiki) => {
      if (!wiki.url && wiki.disambig) return (await tryWiki(`${slug}_(actor)`)).url;
      return wiki.url;
    }).catch(() => '');
    const tvP = tryTvMaze().catch(() => '');

    // Race Wiki & TVMaze concurrently; prefer Wikipedia if it resolves within 120ms of TVMaze.
    const url = await new Promise<string>((resolve) => {
      let wikiDone = false;
      let tvDone = false;
      let wikiUrl = '';
      let tvUrl = '';
      let settled = false;
      let graceTimer = 0;
      const finish = (val: string): void => {
        if (settled) return;
        settled = true;
        if (graceTimer) window.clearTimeout(graceTimer);
        resolve(val);
      };
      void wikiP.then((u) => {
        wikiDone = true;
        wikiUrl = u;
        if (u) finish(u);
        else if (tvDone) finish(tvUrl);
      });
      void tvP.then((u) => {
        tvDone = true;
        tvUrl = u;
        if (wikiDone) finish(wikiUrl || tvUrl);
        else if (u && !graceTimer) graceTimer = window.setTimeout(() => finish(wikiUrl || tvUrl), 120);
      });
    });

    setBoundedMapEntry(personPhotoCache, key, { at: Date.now(), url }, 512);
    return url;
  })().finally(() => {
    if (personPhotoInflight.get(key) === job) personPhotoInflight.delete(key);
  });
  personPhotoInflight.set(key, job);
  return job;
}

export async function resolveStandalonePersonPhotos(names: string[], timeoutMs = 2000): Promise<Record<string, string>> {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < names.length; i++) {
    const clean = String(names[i] ?? '').trim();
    const k = clean.toLowerCase();
    if (!clean || seen.has(k)) continue;
    seen.add(k);
    unique.push(clean);
    if (unique.length >= 12) break;
  }
  const out: Record<string, string> = {};
  if (!unique.length) return out;
  let cursor = 0;
  const freshEntries: Array<[string, string]> = [];
  const workers = Array.from({ length: Math.min(8, unique.length) }, async () => {
    while (cursor < unique.length) {
      const name = unique[cursor++];
      const url = await fetchOneSaPersonPhoto(name, timeoutMs).catch(() => '');
      if (url) {
        out[name] = url;
        freshEntries.push([name.toLowerCase(), url]);
      }
    }
  });
  await Promise.all(workers);
  if (freshEntries.length) writeSaPersonPhotos(freshEntries);
  return out;
}

function setBoundedMapEntry<K, V>(map: Map<K, V>, key: K, val: V, max: number): void {
  if (map.has(key)) map.delete(key);
  while (map.size >= max) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
  map.set(key, val);
}

function readPersistedPersonRaw(key: string): SaRawPersonEntry | null {
  const store = readJson<Record<string, SaPersistedPersonEntry>>(PERSON_RAW_LS_KEY, {});
  const hit = store?.[key];
  if (!hit || typeof hit.at !== 'number' || !Array.isArray(hit.items) || Date.now() - hit.at >= PERSON_DISK_TTL_MS) return null;
  const items: SaRawPersonCredit[] = [];
  for (const row of hit.items) {
    if (!Array.isArray(row) || typeof row[0] !== 'string' || !/^tt\d+$/.test(row[0])) continue;
    items.push({ imdb: row[0], label: String(row[1] ?? ''), released: String(row[2] ?? ''), series: row[3] === 1 });
  }
  return { at: hit.at, wikidataDone: hit.w !== 0, tvmazeDone: hit.t === 1, items };
}

function writePersistedPersonRaw(key: string, entry: SaRawPersonEntry): void {
  if (!entry.items.length) return;
  const prev = readJson<Record<string, SaPersistedPersonEntry>>(PERSON_RAW_LS_KEY, {});
  const next: Record<string, SaPersistedPersonEntry> = {};
  const now = Date.now();
  for (const [k, v] of Object.entries(prev)) {
    if (k !== key && v && typeof v.at === 'number' && now - v.at < PERSON_DISK_TTL_MS) next[k] = v;
  }
  const keys = Object.keys(next);
  while (keys.length >= 48) {
    const drop = keys.shift();
    if (drop) delete next[drop];
  }
  next[key] = {
    at: entry.at,
    w: entry.wikidataDone ? 1 : 0,
    t: entry.tvmazeDone ? 1 : 0,
    items: entry.items.map((x) => [x.imdb, x.label, x.released, x.series ? 1 : 0])
  };
  writeJson(PERSON_RAW_LS_KEY, next);
}

async function wikidataPersonQid(name: string): Promise<string> {
  const txt = await fetchExternalText(
    `https://www.wikidata.org/w/api.php?action=wbsearchentities&search=${encodeURIComponent(name)}&language=en&uselang=en&format=json&limit=6&type=item&origin=*`,
    { ttlMs: PERSON_CACHE_TTL_MS, timeoutMs: 7500, ua: PERSON_UA, skipSwr: true }
  );
  if (!txt) return '';
  try {
    const list = ((JSON.parse(txt) as { search?: Array<{ id?: string; description?: string }> }).search ?? []).filter((x) => /^Q\d+$/.test(String(x.id ?? '')));
    const hit = list.find((x) => /actor|actress|film|movie|director|screenwriter|producer|comedian|entertainer|voice|performer|television/i.test(String(x.description ?? '')) && !/filmography/i.test(String(x.description ?? ''))) ?? list[0];
    return String(hit?.id ?? '');
  } catch { return ''; }
}

async function wikidataPersonCredits(name: string): Promise<SaRawPersonCredit[]> {
  const qid = await wikidataPersonQid(name);
  if (!qid) return [];
  const sparql = `SELECT ?film ?label ?imdb ?date ?inst WHERE {\n  { ?film wdt:P161 wd:${qid} . } UNION { ?film wdt:P725 wd:${qid} . }\n  ?film wdt:P345 ?imdb .\n  OPTIONAL { ?film rdfs:label ?label . FILTER(LANG(?label) = "en") }\n  OPTIONAL { ?film wdt:P577 ?date . }\n  OPTIONAL { ?film wdt:P31 ?inst . }\n} LIMIT 300`;
  const txt = await fetchExternalText(
    `https://query.wikidata.org/sparql?format=json&query=${encodeURIComponent(sparql)}`,
    { ttlMs: PERSON_CACHE_TTL_MS, timeoutMs: 9500, ua: PERSON_UA, skipSwr: true }
  );
  if (!txt) return [];
  try {
    type Row = { label?: { value?: string }; imdb?: { value?: string }; date?: { value?: string }; inst?: { value?: string } };
    const map = new Map<string, { imdb: string; label: string; released: string; series: boolean; strictSeries: boolean; film: boolean; episode: boolean }>();
    for (const r of ((JSON.parse(txt) as { results?: { bindings?: Row[] } }).results?.bindings ?? [])) {
      const imdb = String(r.imdb?.value ?? '').trim();
      if (!/^tt\d+$/.test(imdb)) continue;
      const instUri = String(r.inst?.value ?? '');
      const instQid = instUri.slice(instUri.lastIndexOf('/') + 1);
      const label = String(r.label?.value ?? '').trim();
      const date = String(r.date?.value ?? '').slice(0, 10);
      let e = map.get(imdb);
      if (!e) { e = { imdb, label: '', released: '', series: false, strictSeries: false, film: false, episode: false }; map.set(imdb, e); }
      if (label && !/^Q\d+$/.test(label) && !e.label) e.label = label;
      if (date && (!e.released || date < e.released)) e.released = date;
      if (instQid === PERSON_EPISODE_QID) e.episode = true;
      if (PERSON_SERIES_QIDS.has(instQid)) e.series = true;
      if (PERSON_STRICT_SERIES_QIDS.has(instQid)) e.strictSeries = true;
      if (PERSON_FILM_QIDS.has(instQid)) e.film = true;
    }
    const out: SaRawPersonCredit[] = [];
    for (const e of map.values()) {
      if (e.episode && !e.strictSeries && !e.film) continue;
      out.push({ imdb: e.imdb, label: e.label, released: e.released, series: e.strictSeries || (e.series && !e.film) });
    }
    return out;
  } catch { return []; }
}

async function tvmazePersonCredits(name: string): Promise<SaRawPersonCredit[]> {
  let timer = 0;
  const work = (async (): Promise<SaRawPersonCredit[]> => {
    const sTxt = await fetchExternalText(
      `https://api.tvmaze.com/search/people?q=${encodeURIComponent(name)}`,
      { ttlMs: PERSON_CACHE_TTL_MS, timeoutMs: 3500, ua: PERSON_UA, skipSwr: true }
    );
    if (!sTxt) return [];
    let pid = 0;
    const norm = name.trim().toLowerCase();
    try {
      const people = JSON.parse(sTxt) as Array<{ person?: { id?: number; name?: string } }>;
      const match = people.find((x) => x.person?.name?.trim().toLowerCase() === norm && Number(x.person?.id) > 0)
        ?? people.find((x) => Number(x.person?.id) > 0);
      pid = Number(match?.person?.id ?? 0);
    } catch { /* ignore */ }
    if (!pid) return [];
    const cTxt = await fetchExternalText(
      `https://api.tvmaze.com/people/${pid}/castcredits?embed=show`,
      { ttlMs: PERSON_CACHE_TTL_MS, timeoutMs: 3500, ua: PERSON_UA, skipSwr: true }
    );
    if (!cTxt) return [];
    const out = new Map<string, SaRawPersonCredit>();
    try {
      for (const c of JSON.parse(cTxt) as Array<{ _embedded?: { show?: { name?: string; premiered?: string; externals?: { imdb?: string } } } }>) {
        const show = c._embedded?.show, imdb = String(show?.externals?.imdb ?? '').trim();
        if (show?.name && /^tt\d+$/.test(imdb) && !out.has(imdb)) {
          out.set(imdb, { imdb, label: show.name, released: String(show.premiered ?? '').slice(0, 10), series: true });
        }
      }
    } catch { /* ignore */ }
    return [...out.values()];
  })();
  try {
    return await Promise.race([
      work,
      new Promise<SaRawPersonCredit[]>((resolve) => { timer = window.setTimeout(() => resolve([]), 5500); })
    ]);
  } finally {
    if (timer) window.clearTimeout(timer);
  }
}

async function enrichCinemeta(type: 'movie' | 'series', list: CatalogTitle[]): Promise<CatalogTitle[]> {
  const out = list.map((t) => ({ ...t }));
  const unlabeled = out.filter((t) => !t.name).slice(0, 6);
  if (unlabeled.length) {
    await Promise.all(unlabeled.map(async (t) => {
      const txt = await fetchExternalText(`${CINEMETA}/meta/${type}/${t.id}.json`, {
        ttlMs: PERSON_CACHE_TTL_MS, timeoutMs: 1800, ua: PERSON_UA, skipSwr: true, singleAttempt: true
      }).catch(() => null);
      if (!txt) return;
      try {
        const raw = (JSON.parse(txt) as { meta?: Record<string, unknown> }).meta;
        if (!raw) return;
        const m = parseCinemetaMeta(raw, type);
        for (const k of ['name', 'rating', 'poster', 'background', 'overview', 'runtime', 'genres', 'year', 'released', 'tmdb'] as const) {
          if (m[k] && (k !== 'name' || !t.name)) (t as unknown as Record<string, unknown>)[k] = m[k];
        }
      } catch { /* keep */ }
    }));
  }
  return out.filter((t) => t.name);
}

async function fetchStandaloneRawPerson(type: 'movie' | 'series', clean: string): Promise<SaRawPersonEntry> {
  const key = clean.toLowerCase();
  let hit = personRawCache.get(key);
  if (hit && Date.now() - hit.at >= PERSON_CACHE_TTL_MS) {
    personRawCache.delete(key);
    hit = undefined;
  }
  if (!hit) {
    const disk = readPersistedPersonRaw(key);
    if (disk) {
      setBoundedMapEntry(personRawCache, key, disk, 64);
      hit = disk;
    }
  }
  const hasProxy = Boolean(proxyBase());
  const needWikidata = hasProxy && !hit?.wikidataDone;
  const needTvMaze = type === 'series' && !hit?.tvmazeDone;
  if (!needWikidata && !needTvMaze && hit) return hit;

  const inflightKey = `${key}:${type === 'series' ? 1 : 0}`;
  const active = personInflight.get(inflightKey);
  if (active) return active;

  const job = (async (): Promise<SaRawPersonEntry> => {
    const settleSafe = <T,>(p: Promise<T>): Promise<{ status: 'fulfilled'; value: T } | { status: 'rejected'; reason: unknown }> =>
      p.then((value) => ({ status: 'fulfilled' as const, value }), (reason) => ({ status: 'rejected' as const, reason }));
    const [wikiRes, tvRes] = await Promise.all([
      settleSafe(needWikidata ? wikidataPersonCredits(clean) : Promise.resolve<SaRawPersonCredit[]>([])),
      settleSafe(needTvMaze ? tvmazePersonCredits(clean) : Promise.resolve<SaRawPersonCredit[]>([]))
    ]);
    const merged = new Map<string, SaRawPersonCredit>();
    for (const item of hit?.items ?? []) merged.set(item.imdb, { ...item });
    const mergeList = (items: SaRawPersonCredit[], forceSeries = false): void => {
      for (const item of items) {
        const cur = merged.get(item.imdb);
        if (!cur) merged.set(item.imdb, { ...item, series: forceSeries || item.series });
        else {
          if (!cur.label && item.label) cur.label = item.label;
          if (item.released && (!cur.released || item.released < cur.released)) cur.released = item.released;
          if (forceSeries || item.series) cur.series = true;
        }
      }
    };
    if (wikiRes.status === 'fulfilled') mergeList(wikiRes.value);
    if (tvRes.status === 'fulfilled') mergeList(tvRes.value, true);

    const entry: SaRawPersonEntry = {
      at: Date.now(),
      wikidataDone: Boolean(hit?.wikidataDone || (wikiRes.status === 'fulfilled' && wikiRes.value.length > 0)),
      tvmazeDone: Boolean(hit?.tvmazeDone || (needTvMaze && tvRes.status === 'fulfilled' && tvRes.value.length > 0)),
      items: [...merged.values()]
    };
    if (entry.items.length) {
      setBoundedMapEntry(personRawCache, key, entry, 64);
      writePersistedPersonRaw(key, entry);
    }
    return entry;
  })().finally(() => { personInflight.delete(inflightKey); });

  personInflight.set(inflightKey, job);
  return job;
}

function cleanPersonFastFallback(items: CatalogTitle[], clean: string): CatalogTitle[] {
  const ranked = rankPersonFallbackTitles(items, clean);
  const titled = ranked.filter((t) => !/^untitled\b/i.test(t.name.trim()));
  return titled.length > 0 ? titled : ranked;
}

function mergeSaPersonCredits(primary: CatalogTitle[], secondary: CatalogTitle[], limit = 60): CatalogTitle[] {
  const byId = new Map<string, CatalogTitle>();
  const order: string[] = [];
  const ingest = (item: CatalogTitle): void => {
    if (!item || !item.id || !item.name) return;
    const prev = byId.get(item.id);
    if (!prev) {
      byId.set(item.id, { ...item });
      order.push(item.id);
      return;
    }
    if (!prev.rating && item.rating) prev.rating = item.rating;
    if (!prev.poster && item.poster) prev.poster = item.poster;
    if (!prev.background && item.background) prev.background = item.background;
    if (!prev.overview && item.overview) prev.overview = item.overview;
    if (!prev.runtime && item.runtime) prev.runtime = item.runtime;
    if (!prev.genres && item.genres) prev.genres = item.genres;
    if (!prev.year && item.year) prev.year = item.year;
    if (!prev.released && item.released) prev.released = item.released;
    if (!prev.tmdb && item.tmdb) prev.tmdb = item.tmdb;
  };
  for (let i = 0; i < primary.length; i++) ingest(primary[i]);
  for (let i = 0; i < secondary.length; i++) ingest(secondary[i]);
  const out: CatalogTitle[] = [];
  for (let i = 0; i < order.length && i < limit; i++) {
    const entry = byId.get(order[i]);
    if (entry) out.push(entry);
  }
  return out;
}

export async function catalogPerson(type: 'movie' | 'series', name: string, skip: number, fastOnly = false): Promise<CatalogTitle[]> {
  const clean = name.trim();
  if (!clean) return [];
  const pKey = `${type}:${clean.toLowerCase()}:${skip}`;
  const pFastKey = `fast:${pKey}`;
  const pHit = personParsedCache.get(pKey);
  if (pHit && Date.now() - pHit.at < PERSON_CACHE_TTL_MS && pHit.items.length > 0) return pHit.items;
  if (fastOnly) {
    const fastHit = personParsedCache.get(pFastKey);
    if (fastHit && Date.now() - fastHit.at < PERSON_CACHE_TTL_MS && fastHit.items.length > 0) return fastHit.items;
  }

  const enc = encodeURIComponent(clean);
  const fastCinemetaP: Promise<CatalogTitle[]> = skip === 0
    ? fetchExternalText(
        `${CINEMETA}/catalog/${type}/top/search=${enc}.json`,
        { ttlMs: PERSON_CACHE_TTL_MS, timeoutMs: 2200, skipSwr: true }
      ).then((cinTxt) => (cinTxt ? cleanPersonFastFallback(parseCinemetaList(cinTxt, type), clean) : [])).catch(() => [])
    : Promise.resolve([]);

  const fastTmdbP: Promise<CatalogTitle[]> = skip === 0 && !IS_BYO_SOURCES && TMDB_ADDON
    ? fetchExternalText(
        `${TMDB_ADDON}/catalog/${type}/tmdb.top/search=${enc}.json`,
        { ttlMs: PERSON_CACHE_TTL_MS, timeoutMs: 1800, skipSwr: true }
      ).then((tmdbTxt) => (tmdbTxt ? cleanPersonFastFallback(parseTmdbAddonList(tmdbTxt, type), clean) : [])).catch(() => [])
    : Promise.resolve([]);

  const fastItemsP: Promise<CatalogTitle[]> = skip === 0
    ? new Promise<CatalogTitle[]>((resolve) => {
        let cDone = false;
        let tDone = false;
        let cItems: CatalogTitle[] = [];
        let tItems: CatalogTitle[] = [];
        let settled = false;
        let grace = 0;
        const finish = (): void => {
          if (settled) return;
          settled = true;
          if (grace) window.clearTimeout(grace);
          resolve(cItems.length && tItems.length ? mergeSaPersonCredits(cItems, tItems) : cItems.length ? cItems : tItems);
        };
        const armGrace = (): void => {
          if (cDone && tDone) finish();
          else if (!grace) grace = window.setTimeout(finish, 80);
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
    : Promise.resolve([]);

  if (fastOnly) {
    const fastItems = await fastItemsP;
    if (fastItems.length) setBoundedMapEntry(personParsedCache, pFastKey, { at: Date.now(), items: fastItems }, 128);
    return fastItems;
  }

  const rawP = fetchStandaloneRawPerson(type, clean);
  const buildRawCredits = async (raw: SaRawPersonEntry, fastItems: CatalogTitle[]): Promise<CatalogTitle[]> => {
    const picked = raw.items
      .filter((e) => (type === 'series' ? e.series : !e.series))
      .sort((a, b) => (b.released || '').localeCompare(a.released || ''))
      .slice(skip, skip + 60);
    if (!picked.length) return [];
    const out: CatalogTitle[] = picked.map((e) => ({
      id: e.imdb, tmdb: '', type, name: e.label, year: e.released.slice(0, 4), released: e.released,
      rating: '',
      poster: `https://images.metahub.space/poster/medium/${e.imdb}/img`,
      background: `https://images.metahub.space/background/medium/${e.imdb}/img`,
      overview: '', runtime: '', genres: '', trailer: '', anime: false, episodes: []
    }));
    const enrichedRaw = await enrichCinemeta(type, out);
    return fastItems.length ? mergeSaPersonCredits(enrichedRaw, fastItems) : enrichedRaw;
  };

  let enriched: CatalogTitle[] = [];
  if (skip === 0) {
    const fastItems = await fastItemsP;
    if (fastItems.length >= 1 && proxyBase()) {
      let rawTimer = 0;
      const race = await Promise.race([
        rawP.then((raw) => ({ settled: true as const, raw })),
        new Promise<{ settled: false; raw: null }>((resolve) => {
          rawTimer = window.setTimeout(() => resolve({ settled: false, raw: null }), 120);
        })
      ]);
      if (rawTimer) window.clearTimeout(rawTimer);
      if (race.settled && race.raw) {
        const built = await buildRawCredits(race.raw, fastItems);
        enriched = built.length ? built : fastItems;
      } else {
        enriched = fastItems;
        void rawP.then(async (doneRaw) => {
          const upgraded = await buildRawCredits(doneRaw, fastItems);
          if (upgraded.length) {
            setBoundedMapEntry(personParsedCache, pKey, { at: Date.now(), items: upgraded }, 128);
            dispatchSaEvent('easyplay:person-enriched', { type, name: clean, items: upgraded });
          }
        }).catch(() => undefined);
      }
    } else {
      const raw = await rawP;
      const built = await buildRawCredits(raw, fastItems);
      enriched = built.length ? built : fastItems;
    }
  } else {
    const raw = await rawP;
    enriched = await buildRawCredits(raw, []);
  }

  if (!enriched.length && skip === 0 && !IS_BYO_SOURCES && TMDB_ADDON) {
    enriched = await fastTmdbP;
  }
  if (enriched.length) setBoundedMapEntry(personParsedCache, pKey, { at: Date.now(), items: enriched }, 128);
  return enriched;
}

async function catalogList(type: 'movie' | 'series' | 'anime', extra: string, _country: string, fastOnly = false): Promise<CatalogTitle[]> {
  if (type === 'anime') {
    if (extra.startsWith('animegenre=')) {
      const [rawGenre, ...flags] = extra.slice('animegenre='.length).split('&');
      const clean = ANIME_GENRES.find((g) => g.toLowerCase() === decodeURIComponent(rawGenre).trim().toLowerCase());
      if (!clean) return [];
      const g = clean.replace(/ /g, '-');
      const sort = flags.find((x) => x.startsWith('sort='))?.slice(5) ?? 'popular';
      if (sort === 'new') return catalogKitsu(`kitsu-anime-airing/genre=${g}`, extra, new Date().getFullYear() - 1);
      if (sort === 'rated') return catalogKitsu(`kitsu-anime-rating/genre=${g}`, extra);
      if (sort === 'classics') return catalogKitsu(`kitsu-anime-popular/genre=${g}`, extra, 0, 2005);
      return catalogKitsu(`kitsu-anime-popular/genre=${g}`, extra);
    }
    if (extra === 'new' || extra.startsWith('new&')) {
      const skipNew = Number(/skip=(\d+)/.exec(extra)?.[1] ?? 0);
      const curItems = await catalogKitsu('kitsu-anime-airing', extra, new Date().getFullYear() - 1);
      if (skipNew === 0 && curItems.length < 20) {
        const back = await catalogKitsu('kitsu-anime-airing', extra, 0, 0).catch(() => [] as CatalogTitle[]);
        const seenIds = new Set(curItems.map((x) => x.id));
        const merged = curItems.slice();
        for (let i = 0; i < back.length && merged.length < 20; i++) {
          if (back[i]?.id && !seenIds.has(back[i].id)) { seenIds.add(back[i].id); merged.push(back[i]); }
        }
        return merged;
      }
      return curItems;
    }
    if (extra === 'rated' || extra.startsWith('rated&')) return catalogKitsu('kitsu-anime-rating', extra);
    if (extra === 'classics' || extra.startsWith('classics&')) {
      const skip = Number(/skip=(\d+)/.exec(extra)?.[1] ?? 0);
      const key = 'animeClassics';
      const now = Date.now();
      const cache = saAnimeClassicsCache;
      const entry = cache.get(key);
      if (entry && now - entry.at <= 600_000) return entry.items.slice(skip, skip + 50);
      const [rated, trending, popular] = await Promise.all([
        kitsuClassics('kitsu-anime-rating', [0, 20, 40, 60]),
        kitsuClassics('kitsu-anime-trending', [0, 50, 100]),
        kitsuClassics('kitsu-anime-popular', [0, 20, 40])
      ]);
      if (!rated.ok && !trending.ok && !popular.ok) throw new Error('Anime catalog temporarily unavailable');
      const seen = new Map<string, CatalogTitle>();
      for (const r of [rated, trending, popular]) for (const t of r.items) if (t.id && !seen.has(t.id)) seen.set(t.id, t);
      const items = [...seen.values()].sort((a, b) => (parseFloat(b.rating || '0') || 0) - (parseFloat(a.rating || '0') || 0));
      if (!items.length) return [];
      cache.set(key, { at: now, items });
      return items.slice(skip, skip + 50);
    }
    return catalogKitsu(extra === 'popular' || extra.startsWith('popular&') ? 'kitsu-anime-popular' : 'kitsu-anime-trending', extra);
  }
  const skip = Number(/(?:^|&)skip=(\d+)/.exec(extra)?.[1] ?? 0);
  const rest = extra.replace(/&?skip=\d+/g, '').replace(/^&/, '');
  const aioBase = getAioBase();
  if (rest === 'kids' || rest.startsWith('kids=')) {
    const spec = rest.startsWith('kids=') ? rest.slice(5).split('&')[0] : '';
    const kidsType: 'movie' | 'series' = spec === 'series' ? 'series' : spec === 'movie' ? 'movie' : type;
    return saKidsPage(kidsType, skip, _country);
  }
  if (rest.startsWith('brand=')) {
    // Brand feeds are fixed 100-title windows served from BRAND_BASE_MIRRORS.
    // BYO builds ship zero external feed URLs, so this returns nothing there.
    // Any skip is supported: derive the window and slice inside it; no cap.
    if (IS_BYO_SOURCES) return [];
    const brandPath = rest.slice(6);
    if (!brandPath) return [];
    const pageNum = Math.floor(skip / 100) + 1;
    const within = skip % 100;
    const text = await firstMirrorText(BRAND_BASE_MIRRORS.map((base) => `${base}${brandPath}-${pageNum}.json`), { ttlMs: 1800_000 });
    if (!text) {
      // A missing later window is the finite end of the brand feed; a failed
      // first window is an upstream error the caller can retry.
      if (skip > 0) return [];
      throw new Error('Brand catalog temporarily unavailable');
    }
    let arr: unknown[];
    try {
      const parsed = JSON.parse(text) as unknown[] | { titles?: unknown[] };
      arr = Array.isArray(parsed) ? parsed : Array.isArray(parsed.titles) ? parsed.titles : [];
    } catch {
      throw new Error('Brand catalog temporarily unavailable');
    }
    return arr
      .map((x) => parseBrandTitle(x as Record<string, unknown>))
      .filter((t): t is CatalogTitle => t !== null)
      .slice(within, within + 100);
  }
  if (rest.startsWith('aio=')) {
    if (!aioBase) return [];
    const parts = rest.slice(4).split('/');
    if (parts.length < 2) return [];
    const [rawType, rawId, ...tail] = parts;
    const rawRest = tail.join('/');
    const extraPath = rawRest ? `/${rawRest}${skip > 0 ? `&skip=${skip}` : ''}` : skip > 0 ? `/skip=${skip}` : '';
    return parseAioListText(await fetchExternalText(`${aioBase}/catalog/${encodeURIComponent(rawType)}/${encodeURIComponent(rawId)}${extraPath}.json`, { ttlMs: 1800_000 }), rawType);
  }
  if (rest.startsWith('person=')) return catalogPerson(type, decodeURIComponent(rest.slice(7)), skip, fastOnly);
  if (rest === 'rated' || rest === 'classics') {
    const rKey = `${type}|${rest}`;
    const hitRated = saRatedCache.get(rKey);
    let sorted = hitRated && Date.now() - hitRated.at < 90_000 ? hitRated.items : null;
    if (!sorted) {
      const urls = rest === 'rated'
        ? [
            `${CINEMETA}/catalog/${type}/imdbRating.json`,
            `${CINEMETA}/catalog/${type}/imdbRating/skip=50.json`,
            `${CINEMETA}/catalog/${type}/top.json`
          ]
        : [
            `${CINEMETA}/catalog/${type}/imdbRating.json`,
            `${CINEMETA}/catalog/${type}/year/genre=2000.json`,
            `${CINEMETA}/catalog/${type}/year/genre=1995.json`
          ];
      const texts = await Promise.all(urls.map((u) => fetchExternalText(u, { ttlMs: 1800_000 })));
      if (texts.every((t) => t === null)) throw new Error('Catalog temporarily unavailable');
      const merged = new Map<string, CatalogTitle>();
      for (const txt of texts) {
        for (const item of parseCinemetaList(txt, type)) {
          if (!item.id || merged.has(item.id)) continue;
          if (rest === 'classics') {
            const y = Number(/(\d{4})/.exec(item.year || item.released || '')?.[1] ?? 0);
            if (!(y > 0 && y <= 2000)) continue;
          }
          merged.set(item.id, item);
        }
      }
      sorted = [...merged.values()].sort((a, b) => (parseFloat(b.rating || '0') || 0) - (parseFloat(a.rating || '0') || 0));
      if (sorted.length) {
        saRatedCache.set(rKey, { at: Date.now(), items: sorted });
        if (saRatedCache.size > 16) saRatedCache.delete(saRatedCache.keys().next().value as string);
      }
    }
    return sorted.slice(skip, skip + 50);
  }
  if (rest.startsWith('lang:')) {
    const [lang, ...flags] = rest.slice(5).split('&');
    const rawGenreFlag = flags.find((f) => f.startsWith('genre='))?.slice(6) ?? '';
    let genreFlag = rawGenreFlag;
    try { genreFlag = decodeURIComponent(rawGenreFlag); } catch { /* keep raw */ }
    const sortNew = flags.includes('sort=new');
    const sortClassics = flags.includes('sort=classics');
    const sortRated = flags.includes('sort=rated') || sortClassics;
    // Language + genre and every sorted listing pull a bounded multi-page
    // TMDB pool once, then filter/sort it globally so cursor pages line up.
    if (genreFlag || sortRated || sortNew) {
      const key = `lang:${type}:${lang}:${genreFlag}`;
      const hit = saRatedCache.get(key);
      let pool = hit && Date.now() - hit.at < 90_000 ? hit.items : null;
      if (!pool) {
        if (IS_BYO_SOURCES || !TMDB_ADDON) return [];
        const skips = [0, 20, 40, 60, 80, 100, 120, 140, 160, 180];
        const texts = await Promise.all(skips.map((n) => fetchExternalText(
          `${TMDB_ADDON}/catalog/${type}/tmdb.language/genre=${encodeURIComponent(lang)}${n ? `&skip=${n}` : ''}.json`,
          { ttlMs: 1800_000 }
        )));
        let anyText = false;
        const seen = new Map<string, CatalogTitle>();
        for (const txt of texts) {
          if (txt === null) continue;
          anyText = true;
          for (const t of parseTmdbAddonList(txt, type)) if (t.id && !seen.has(t.id)) seen.set(t.id, t);
        }
        if (!anyText) throw new Error('Language catalog temporarily unavailable');
        pool = [...seen.values()];
        if (genreFlag) {
          const want = genreFlag.toLowerCase();
          pool = pool.filter((t) => String(t.genres || '').toLowerCase().split(/\s*·\s*/).some((g) => g === want));
        }
        if (pool.length) {
          saRatedCache.set(key, { at: Date.now(), items: pool });
          if (saRatedCache.size > 16) saRatedCache.delete(saRatedCache.keys().next().value as string);
        }
      }
      if (sortClassics) {
        pool = pool.filter((t) => {
          const y = Number(/(\d{4})/.exec(t.year || t.released || '')?.[1] ?? 0);
          return y > 0 && y <= 2000;
        });
      }
      if (sortRated) pool = [...pool].sort((a, b) => (parseFloat(b.rating || '0') || 0) - (parseFloat(a.rating || '0') || 0));
      if (sortNew) pool = [...pool].sort((a, b) => b.released.localeCompare(a.released));
      return pool.slice(skip, skip + 50);
    }
    let sawResponse = false;
    if (aioBase) {
      const aioText = await fetchExternalText(`${aioBase}/catalog/${type}/tmdb.language/genre=${encodeURIComponent(lang)}${skip ? `&skip=${skip}` : ''}.json`, { ttlMs: 1800_000 });
      if (aioText !== null) {
        sawResponse = true;
        const aList = parseAioListText(aioText, type);
        if (aList.length) return sortNew ? [...aList].sort((a, b) => b.released.localeCompare(a.released)) : aList;
      }
    }
    // AnantPlay pages a language from the TMDB addon (20 per page). The
    // scraper's one-page language snapshot is only a fallback when it is
    // unreachable; using it first made every language stop after 20 items.
    if (!IS_BYO_SOURCES && TMDB_ADDON) {
      const tmdbText = await fetchExternalText(`${TMDB_ADDON}/catalog/${type}/tmdb.language/genre=${encodeURIComponent(lang)}${sortNew ? '&sort=new' : ''}${skip ? `&skip=${skip}` : ''}.json`, { ttlMs: 1800_000 });
      if (tmdbText !== null) {
        sawResponse = true;
        const list = parseTmdbAddonList(tmdbText, type);
        return sortNew ? [...list].sort((a, b) => b.released.localeCompare(a.released)) : list;
      }
    }
    if (!IS_BYO_SOURCES && skip === 0) {
      const scraperText = await firstMirrorText(LANGUAGE_BASE_MIRRORS.map((b) => `${b}${encodeURIComponent(lang)}.json`), { ttlMs: 1800_000 });
      if (scraperText) {
        sawResponse = true;
        try {
          const raw = (JSON.parse(scraperText) as Record<string, Record<string, unknown[]>>)[type]?.['popular'];
          if (Array.isArray(raw) && raw.length) {
            const page = raw.map((x) => parseBrandTitle(x as Record<string, unknown>)).filter((t): t is CatalogTitle => t !== null).slice(skip, skip + 50);
            if (page.length) return page;
          }
        } catch { /* fallback */ }
      }
    }
    if (!sawResponse && ((aioBase || (TMDB_ADDON && !IS_BYO_SOURCES)) || (!IS_BYO_SOURCES && skip === 0))) {
      throw new Error('Language catalog temporarily unavailable');
    }
    return [];
  }
  if (rest === 'new' || rest === 'genre=New') {
    const fKey = `${type}|new`;
    const hitNew = saFreshCache.get(fKey);
    let sorted = hitNew && Date.now() - hitNew.at < 90_000 ? hitNew.items : null;
    if (!sorted) {
      const yr = new Date().getFullYear();
      const urls = [`${CINEMETA}/catalog/${type}/year/genre=${yr}.json`, `${CINEMETA}/catalog/${type}/year/genre=${yr}&skip=50.json`, `${CINEMETA}/catalog/${type}/year/genre=${yr - 1}.json`, `${CINEMETA}/catalog/${type}/year/genre=${yr - 1}&skip=50.json`];
      const texts = await Promise.all(urls.map((u) => fetchExternalText(u, { ttlMs: 1800_000 })));
      const anyYear = texts.some((t) => t !== null);
      const found = new Map<string, CatalogTitle>();
      for (const txt of texts) {
        for (const t of parseCinemetaList(txt, type)) {
          if (t.released.length >= 10) {
            const age = (Date.now() - Date.parse(t.released.slice(0, 10))) / 86_400_000;
            if (age >= 0 && age <= 200) found.set(t.id, t);
          }
        }
      }
      sorted = [...found.values()].sort((a, b) => b.released.localeCompare(a.released));
      if (!sorted.length) {
        const topText = await fetchExternalText(`${CINEMETA}/catalog/${type}/top.json`, { ttlMs: 1800_000 });
        if (topText === null && !anyYear) throw new Error('New catalog temporarily unavailable');
        sorted = parseCinemetaList(topText, type);
      }
      if (sorted.length) {
        saFreshCache.set(fKey, { at: Date.now(), items: sorted });
        if (saFreshCache.size > 16) saFreshCache.delete(saFreshCache.keys().next().value as string);
      }
    }
    return sorted.slice(skip, skip + 50);
  }
  const genreSort = rest.startsWith('genre=') && rest !== 'genre=New' ? /&sort=(new|rated|classics)$/.exec(rest) : null;
  if (genreSort) {
    const sort = genreSort[1];
    // Keep everything before the trailing sort flag so an encoded & in the
    // genre name (Sci-Fi%20%26%20Fantasy) is passed through untouched.
    const genreExtra = rest.slice(0, genreSort.index);
    const gKey = `genre:${type}:${genreExtra}`;
    const hitGenre = saRatedCache.get(gKey);
    let pool = hitGenre && Date.now() - hitGenre.at < 90_000 ? hitGenre.items : null;
    if (!pool) {
      const mapped = cinemetaExtra(type, genreExtra);
      const skips = [0, 50, 100, 150, 200, 250, 300, 350, 400, 450];
      const texts = await Promise.all(skips.map((n) => fetchExternalText(
        `${CINEMETA}/catalog/${type}/top/${mapped}${n ? `&skip=${n}` : ''}.json`,
        { ttlMs: 1800_000 }
      )));
      if (texts.every((t) => t === null)) throw new Error('Catalog temporarily unavailable');
      const seen = new Map<string, CatalogTitle>();
      for (const txt of texts) {
        for (const t of parseCinemetaList(txt, type)) if (t.id && !seen.has(t.id)) seen.set(t.id, t);
      }
      pool = [...seen.values()];
      if (pool.length) {
        saRatedCache.set(gKey, { at: Date.now(), items: pool });
        if (saRatedCache.size > 16) saRatedCache.delete(saRatedCache.keys().next().value as string);
      }
    }
    let ordered = pool;
    if (sort === 'classics') {
      ordered = ordered.filter((t) => {
        const y = Number(/(\d{4})/.exec(t.year || t.released || '')?.[1] ?? 0);
        return y > 0 && y <= 2000;
      });
    }
    ordered = sort === 'new'
      ? [...ordered].sort((a, b) => (b.released || b.year || '').localeCompare(a.released || a.year || ''))
      : [...ordered].sort((a, b) => (parseFloat(b.rating || '0') || 0) - (parseFloat(a.rating || '0') || 0));
    return ordered.slice(skip, skip + 50);
  }
  const mapped = cinemetaExtra(type, rest);
  const pageExtra = `${mapped}${skip > 0 ? `${mapped ? '&' : ''}skip=${skip}` : ''}`;
  const url = `${CINEMETA}/catalog/${type}/top${pageExtra ? '/' + pageExtra : ''}.json`;
  const read = (text: string | null): CatalogTitle[] | null => {
    if (text === null) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return null;
    }
    const metas = parsed && typeof parsed === 'object' ? (parsed as { metas?: unknown }).metas : null;
    if (!Array.isArray(metas)) return null;
    const out: CatalogTitle[] = [];
    for (let i = 0; i < metas.length; i++) {
      const m = metas[i];
      if (!m || typeof m !== 'object') continue;
      const t = parseCinemetaMeta(m as Record<string, unknown>, type);
      if (t.id && t.name) out.push(t);
    }
    return out;
  };
  let text = await fetchExternalText(url, { ttlMs: 1800_000 });
  if (text === null) throw new Error('Catalog temporarily unavailable');
  let rows = read(text);
  if (!rows) {
    // A malformed HTTP 200 body (gateway HTML, truncated JSON) is cached by
    // the text layer; force one refetch rather than serving a fake empty end.
    text = await fetchExternalText(url, { ttlMs: 1800_000, force: true });
    rows = read(text);
  }
  if (!rows) throw new Error('Catalog temporarily unavailable');
  return rows;
}

function safeParseMetaRecord(txt: string | null): Record<string, unknown> | null {
  if (!txt) return null;
  try {
    const parsed = JSON.parse(txt) as { meta?: unknown } | null;
    const m = parsed && typeof parsed === 'object' ? parsed.meta : null;
    return m && typeof m === 'object' && !Array.isArray(m) ? (m as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function fetchSaTmdbMetaText(type: 'movie' | 'series', encId: string, timeoutMs: number): Promise<string | null> {
  if (IS_BYO_SOURCES || !TMDB_ADDON) return Promise.resolve(null);
  const key = `${type}:${encId}`;
  const existing = saTmdbMetaInflight.get(key);
  if (existing) return existing;
  const p = fetchExternalText(`${TMDB_ADDON}/meta/${type}/${encId}.json`, { ttlMs: 1800_000, timeoutMs })
    .catch(() => null)
    .finally(() => {
      if (saTmdbMetaInflight.get(key) === p) saTmdbMetaInflight.delete(key);
    });
  saTmdbMetaInflight.set(key, p);
  return p;
}

export async function catalogCast(
  type: 'movie' | 'series',
  id: string,
  fallbackNames: string[] = []
): Promise<Array<{ name: string; character?: string; photo?: string }>> {
  const cleanId = id.trim();
  if (!cleanId) return [];
  const encId = encodeURIComponent(cleanId);
  let people: Array<{ name: string; character?: string; photo?: string }> = [];
  if (!cleanId.startsWith('kitsu:') && !IS_BYO_SOURCES && TMDB_ADDON) {
    const tText = await fetchSaTmdbMetaText(type, encId, 4000);
    const extra = safeParseMetaRecord(tText);
    const cast = ((extra?.app_extras ?? {}) as { cast?: Array<Record<string, unknown>> }).cast;
    if (Array.isArray(cast) && cast.length) {
      people = cast
        .slice(0, 20)
        .map((p) => ({
          name: String(p.name ?? '').trim(),
          character: p.character ? String(p.character).trim() : undefined,
          photo: p.photo ? String(p.photo).trim() : undefined
        }))
        .filter((p) => p.name);
    }
  }
  if (!people.length) {
    const seen = new Set<string>();
    for (let i = 0; i < fallbackNames.length; i++) {
      const cleanName = String(fallbackNames[i] ?? '').trim();
      const k = cleanName.toLowerCase();
      if (!cleanName || seen.has(k)) continue;
      seen.add(k);
      people.push({ name: cleanName });
      if (people.length >= 16) break;
    }
  }
  if (!people.length) return [];
  const missing: string[] = [];
  for (let i = 0; i < people.length && i < 12; i++) {
    if (!people[i].photo) missing.push(people[i].name);
  }
  if (missing.length) {
    const photos = await resolveStandalonePersonPhotos(missing);
    people = people.map((p) => (p.photo || !photos[p.name] ? p : { ...p, photo: photos[p.name] }));
  }
  return people;
}

export async function catalogMeta(type: 'movie' | 'series', id: string): Promise<CatalogTitle | null> {
  const cleanId = id.trim();
  if (!cleanId) return null;
  const encId = encodeURIComponent(cleanId);
  const isTmdbId = cleanId.startsWith('tmdb:');
  const isKitsuId = cleanId.startsWith('kitsu:');
  const skipCinemeta = isTmdbId || isKitsuId;
  const tmdbTimeoutMs = isTmdbId ? 6500 : 5000;
  const aioBase = getAioBase();
  const tmdbP = fetchSaTmdbMetaText(type, encId, tmdbTimeoutMs);
  const [aText, cText] = await Promise.all([
    aioBase ? fetchExternalText(`${aioBase}/meta/${type}/${encId}.json`, { ttlMs: 1800_000, timeoutMs: 4000 }) : Promise.resolve(null),
    skipCinemeta ? Promise.resolve(null) : fetchExternalText(`${CINEMETA}/meta/${type}/${encId}.json`, { ttlMs: 1800_000 })
  ]);
  if (aText) {
    const m = safeParseMetaRecord(aText);
    const parsed = m ? parseAioMetaObj(m, type) : null;
    if (parsed) return parsed;
  }
  let base = safeParseMetaRecord(cText);
  if (!base && !skipCinemeta && cleanId.startsWith('tt')) {
    const liveText = await fetchExternalText(`${CINEMETA_LIVE}/meta/${type}/${encId}.json`, { ttlMs: 1800_000, timeoutMs: 5000 });
    base = safeParseMetaRecord(liveText);
  }
  const hasAnyName = (rec: Record<string, unknown> | null): boolean =>
    Boolean(rec && typeof rec.name === 'string' && rec.name.trim());
  const hasBaseName = hasAnyName(base);

  let tText: string | null = null;
  let tmdbSettled = false;
  const trackedTmdbP = !IS_BYO_SOURCES && TMDB_ADDON
    ? tmdbP.then((v) => { tmdbSettled = true; return v; })
    : null;
  if (trackedTmdbP) {
    if (hasBaseName) {
      let timer = 0;
      try { tText = await Promise.race([trackedTmdbP, new Promise<null>((r) => { timer = window.setTimeout(() => r(null), 120); })]); }
      finally { if (timer) window.clearTimeout(timer); }
    } else {
      tText = await trackedTmdbP;
    }
  }
  const extra = safeParseMetaRecord(tText);

  let fallbackMeta: Record<string, unknown> | null = null;
  let fromKitsu = false;
  if (!hasBaseName && !hasAnyName(extra)) {
    if (isKitsuId) {
      const kTxt = await fetchExternalText(`${KITSU}/meta/anime/${encId}.json`, { ttlMs: 1800_000, timeoutMs: 5000 });
      fallbackMeta = safeParseMetaRecord(kTxt);
      if (hasAnyName(fallbackMeta)) fromKitsu = true;
    }
    if (!hasAnyName(fallbackMeta)) {
      const catAddons = (getSettings().catalogAddons ?? []).filter((a) => a.enabled && a.url).slice(0, 4);
      if (catAddons.length) {
        const addonTexts = await Promise.all(catAddons.map((a) => {
          const root = cleanAddonUrl(a.url);
          if (!/^https?:\/\//i.test(root)) return Promise.resolve<string | null>(null);
          return fetchExternalText(`${root}/meta/${type}/${encId}.json`, { ttlMs: 1800_000, timeoutMs: 4500 }).catch(() => null);
        }));
        for (let i = 0; i < addonTexts.length; i++) {
          const cand = safeParseMetaRecord(addonTexts[i]);
          if (hasAnyName(cand)) { fallbackMeta = cand; break; }
        }
      }
    }
  }

  if (!base && !extra && !fallbackMeta) return null;
  try {
    const merged: Record<string, unknown> = { ...(fallbackMeta ?? {}), ...(extra ?? {}), ...(base ?? {}) };
    if (!String(merged.name ?? '').trim()) {
      const altName = String(extra?.name ?? fallbackMeta?.name ?? '').trim();
      if (altName) merged.name = altName;
    }
    for (const k of ['ageRating', 'app_extras']) if (extra && extra[k] !== undefined) merged[k] = extra[k];
    if (!merged.moviedb_id && extra?.id) merged.moviedb_id = String(extra.id).replace(/^tmdb:/, '');
    if (!merged.id) merged.id = cleanId;
    const out = parseCinemetaMeta(merged, type);
    if (!out.name) return null;
    const cast = ((merged.app_extras ?? {}) as { cast?: Array<Record<string, unknown>> }).cast;
    if (Array.isArray(cast) && cast.length) {
      out.people = cast.slice(0, 20).map((p) => ({ name: String(p.name ?? ''), character: p.character ? String(p.character).trim() : undefined, photo: p.photo ? String(p.photo).trim() : undefined })).filter((p) => p.name);
      if (!out.cast?.length) out.cast = out.people.map((p) => p.name);
    }
    if (isKitsuId || fromKitsu) out.anime = true;
    if (type === 'movie' && out.genres.includes('Animation') && out.id.startsWith('tt')) {
      let armTimer = 0;
      let armSettled = false;
      const armDay = Math.floor(Date.now() / 86_400_000);
      const armP = fetchExternalText(`${ARM}${out.id}&again=${armDay}`, { ttlMs: 3600_000, timeoutMs: 2500 }).then((v) => {
        armSettled = true;
        return v;
      }).catch(() => {
        armSettled = true;
        return null;
      });
      try {
        const arm = await Promise.race([armP, new Promise<null>((r) => { armTimer = window.setTimeout(() => r(null), 80); })]);
        out.anime = Boolean(arm && arm.trim().startsWith('[{'));
      } finally { if (armTimer) window.clearTimeout(armTimer); }
      if (!armSettled && !out.anime) {
        void armP.then((lateArm) => {
          if (lateArm && lateArm.trim().startsWith('[{')) {
            dispatchSaEvent('easyplay:meta-enriched', { type, id: cleanId, meta: { ...out, anime: true } });
          }
        }).catch(() => undefined);
      }
    }
    if (trackedTmdbP && !tmdbSettled && !tText) {
      void trackedTmdbP.then((lateText) => {
        const late = safeParseMetaRecord(lateText);
        if (!late) return;
        const upgraded: CatalogTitle = { ...out };
        if (!upgraded.tmdb && late.id) upgraded.tmdb = String(late.id).replace(/^tmdb:/, '');
        if (!upgraded.ageRating && late.ageRating) upgraded.ageRating = String(late.ageRating);
        const lateCast = ((late.app_extras ?? {}) as { cast?: Array<Record<string, unknown>> }).cast;
        if (!upgraded.people?.length && Array.isArray(lateCast) && lateCast.length) {
          upgraded.people = lateCast
            .slice(0, 20)
            .map((p) => ({ name: String(p.name ?? '').trim(), character: p.character ? String(p.character).trim() : undefined, photo: p.photo ? String(p.photo).trim() : undefined }))
            .filter((p) => p.name);
          if (!upgraded.cast?.length) upgraded.cast = upgraded.people.map((p) => p.name);
        }
        dispatchSaEvent('easyplay:meta-enriched', { type, id: cleanId, meta: upgraded });
      }).catch(() => undefined);
    }
    return out;
  } catch { return null; }
}

async function getBrands(platform: string): Promise<Brand[]> {
  if (IS_BYO_SOURCES) return [];
  const seriesList = platform === 'filmseries' || platform === 'kidseries' || platform === 'matureseries' || platform === 'mature' || platform === 'genres';
  const text = await firstMirrorText(seriesList ? FILM_SERIES_MIRRORS : COLLECTION_MIRRORS, { ttlMs: 3600_000 });
  if (!text) return [];
  try {
    const root = JSON.parse(text) as { platforms?: Record<string, { brands?: Array<Record<string, unknown>> }> };
    const out: Brand[] = [];
    for (const o of root.platforms?.[platform === 'jhs' ? 'dnp' : platform]?.brands ?? []) {
      const groups = ((o.groups ?? []) as Array<Record<string, unknown>>).map((g) => ({ id: String(g.id ?? ''), name: String(g.name ?? '') })).filter((g) => g.id && g.name);
      const titles = ((o.titles ?? []) as Array<Record<string, unknown>>).map(parseBrandTitle).filter((t): t is CatalogTitle => t !== null);
      if (o.id && o.name && titles.length) out.push({
        id: String(o.id), name: String(o.name), color: String(o.color ?? '#FFFFFF'),
        ...(o.genre ? { genre: String(o.genre) } : {}), ...(o.image ? { image: String(o.image) } : {}),
        groups, titles
      });
    }
    return out;
  } catch { return []; }
}

let saWorkingAt = 0;
let saWorkingMap: Record<string, Record<string, number>> = {};
async function ensureSaWorkingSites(force = false): Promise<Record<string, Record<string, number>>> {
  const now = Date.now();
  if (!force && saWorkingAt > 0 && now - saWorkingAt < 6 * 3600_000) return saWorkingMap;
  const urls: string[] = [];
  for (const idx of readJson<SourceIndex[]>(K.indexes, [])) {
    if (idx.workingUrl && /^https:\/\//i.test(idx.workingUrl) && urls.indexOf(idx.workingUrl) < 0) urls.push(idx.workingUrl);
  }
  if (!urls.length) return saWorkingMap;
  const txt = await firstMirrorText(urls, { ttlMs: 6 * 3600_000, timeoutMs: 4000, force });
  if (txt) {
    saWorkingMap = parseWorkingSites(txt, Math.floor(now / 1000));
    saWorkingAt = now;
  }
  return saWorkingMap;
}

const SA_MDB_BATCH_KEY = 'easyplay.mdbBatchSa.v1';
const SA_MDB_BATCH_TTL = 7 * 24 * 3600_000;
let saMdbQuietUntil = 0;
async function saMdbBatch(rawIds: string[]): Promise<Record<string, MdbBatchEntry>> {
  const key = (getSettings().mdblistKey ?? '').trim();
  if (!key || Date.now() < saMdbQuietUntil) return {};
  const uniq: string[] = [];
  for (let i = 0; i < rawIds.length && uniq.length < 200; i++) {
    const id = String(rawIds[i] ?? '').trim();
    if (/^tt\d+$/i.test(id) && uniq.indexOf(id) < 0) uniq.push(id);
  }
  if (!uniq.length) return {};
  const cache = readJson<Record<string, { at: number; v: MdbBatchEntry }>>(SA_MDB_BATCH_KEY, {});
  const now = Date.now();
  const out: Record<string, MdbBatchEntry> = {};
  const need: string[] = [];
  for (let i = 0; i < uniq.length; i++) {
    const id = uniq[i];
    const hit = cache[id];
    if (hit && now - hit.at < SA_MDB_BATCH_TTL) {
      if (hit.v && (hit.v.imdb || hit.v.rt || hit.v.rtUrl)) out[id] = hit.v;
    } else {
      need.push(id);
    }
  }
  if (!need.length) return out;
  try {
    const resp = await fetch(`https://api.mdblist.com/imdb/any/?apikey=${encodeURIComponent(key)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ids: need })
    });
    if (resp.status === 401 || resp.status === 403 || resp.status === 429) {
      saMdbQuietUntil = Date.now() + 3600_000;
      return out;
    }
    if (!resp.ok) return out;
    const body = await resp.json() as unknown;
    const parsed = parseMdbBatchResponse(body);
    const ts = Date.now();
    for (let i = 0; i < need.length; i++) {
      const id = need[i];
      const val = parsed[id] ?? {};
      cache[id] = { at: ts, v: val };
      if (val.imdb || val.rt || val.rtUrl) out[id] = val;
    }
    const keys = Object.keys(cache);
    if (keys.length > 4000) {
      keys.sort((a, b) => (cache[a]?.at || 0) - (cache[b]?.at || 0));
      for (let i = 0; i < keys.length - 4000; i++) delete cache[keys[i]];
    }
    writeJson(SA_MDB_BATCH_KEY, cache);
  } catch { /* ignore transient network error */ }
  return out;
}

async function getSitesDirectory(force: boolean): Promise<{ rows: Record<string, unknown[]>; languages?: Record<string, unknown[]> }> {
  await ensureBootstrapped();
  const sitesSource = readJson<SiteSource[]>(K.sources, []).find((s) => s.type === 'sites' && s.enabled !== false);
  if (!sitesSource) return { rows: {}, languages: {} };
  const [rawText, working] = await Promise.all([
    fetchExternalText(sitesSource.url, { ttlMs: 600_000, force }),
    ensureSaWorkingSites(force)
  ]);
  if (!rawText) return { rows: {}, languages: {} };
  try {
    const dir = JSON.parse(rawText) as { rows?: Record<string, Array<Record<string, unknown>>>; languages?: Record<string, Array<Record<string, unknown>>> };
    const annotate = (rows?: Record<string, Array<Record<string, unknown>>>, isAnimeRow = false): Record<string, unknown[]> => {
      const res: Record<string, unknown[]> = {};
      for (const [k, list] of Object.entries(rows ?? {})) {
        const kind: 'movie' | 'episode' | 'anime' = isAnimeRow || k === 'anime' ? 'anime' : k === 'tv' ? 'episode' : 'movie';
        res[k] = (list ?? []).map((item) => {
          const u = String(item?.url ?? '');
          const w = u ? siteWorkingStatus(working, u, kind) : 0;
          return w !== 0 ? { ...item, working: w } : item;
        });
      }
      return res;
    };
    return { rows: annotate(dir.rows), languages: annotate(dir.languages) };
  } catch { return { rows: {}, languages: {} }; }
}

async function getSportsEvents(cc: string, forceEv: boolean): Promise<{ events: SportEvent[]; updatedAt: string }> {
  await ensureBootstrapped();
  const sources = readJson<SiteSource[]>(K.sources, []).filter((s) => s.enabled !== false && s.type === 'events');
  const nowSec = Math.floor(Date.now() / 1000);
  const byKey = new Map<string, { event: SportEvent; score: number }>();
  const evTexts = await Promise.all(sources.map((src) => fetchExternalText(src.url, { ttlMs: 300_000, timeoutMs: 4000, force: forceEv }).catch(() => null)));
  for (const txt of evTexts) {
    if (!txt) continue;
    for (const entry of parseScoredEvents(txt, cc, nowSec)) {
      const k = `${entry.event.title.toLowerCase()}|${entry.event.start}`;
      if ((byKey.get(k)?.score ?? -Infinity) < entry.score) byKey.set(k, entry);
    }
  }
  const all = [...byKey.values()].sort((a, b2) =>
    a.event.live !== b2.event.live ? (a.event.live ? -1 : 1)
      : a.event.live ? (b2.score - a.score || a.event.start - b2.event.start)
      : (a.event.start - b2.event.start || b2.score - a.score)
  );
  return { events: all.map((x) => x.event), updatedAt: new Date().toISOString() };
}

async function getAioHomeRows() {
  const base = getAioBase();
  if (!base) return [];
  const manifest = await fetchAioManifest(base);
  return manifest ? aioHomeCatalogs(manifest) : [];
}

export interface DeeplinkTemplateEntry {
  movie?: string; tv?: string; episode?: string; anime?: string; stable?: boolean; cloudflare?: boolean;
  directExtract?: boolean; score?: number; avgMs?: number; maxHeight?: number; catalogCoverage?: number; dead?: boolean;
}

interface SitesMetaEntry {
  stable?: boolean; has4k?: boolean; maxHeight?: number; directExtract?: boolean;
  score?: number; avgMs?: number; catalogCoverage?: number; dead?: boolean;
}
let memoSitesText: string | null = null;
let memoSitesMeta = new Map<string, SitesMetaEntry>();

function parseSitesMetaMemoized(sText: string | null): Map<string, SitesMetaEntry> {
  if (!sText) return new Map();
  if (sText === memoSitesText) return memoSitesMeta;
  const map = new Map<string, SitesMetaEntry>();
  try {
    const parsed = JSON.parse(sText) as { rows?: Record<string, Array<{ url?: string; pick?: boolean; stable?: boolean; directExtract?: boolean; score?: number; avgMs?: number; maxHeight?: number; catalogCoverage?: number; health?: string; tags?: string[] }>> };
    for (const list of Object.values(parsed.rows ?? {})) for (const item of list ?? []) {
      if (!item?.url) continue;
      const h = cleanHost(item.url);
      const tags = (item.tags ?? []).map((x) => String(x).toLowerCase());
      const stable = Boolean(item.pick || item.stable || tags.some((x) => /stable|fast|pick/.test(x)));
      const maxHeight = typeof item.maxHeight === 'number' && item.maxHeight > 0 ? item.maxHeight : undefined;
      const directExtract = Boolean(item.directExtract);
      const catalogCoverage = typeof item.catalogCoverage === 'number' ? item.catalogCoverage : undefined;
      const has4k = isSiteVerified4k({ maxHeight, tags, directExtract, catalogCoverage });
      const sc = typeof item.score === 'number' ? item.score : undefined;
      const am = typeof item.avgMs === 'number' ? item.avgMs : undefined;
      const dead = item.health === 'dead';
      for (const key of [h, siteStem(h)].filter(Boolean)) {
        const prev = map.get(key);
        const mergedMaxHeight = Math.max(prev?.maxHeight ?? 0, maxHeight ?? 0) || undefined;
        const mergedDirectExtract = Boolean(prev?.directExtract || directExtract);
        const mergedCoverage = prev?.catalogCoverage !== undefined && catalogCoverage !== undefined
          ? Math.max(prev.catalogCoverage, catalogCoverage)
          : (catalogCoverage !== undefined ? catalogCoverage : prev?.catalogCoverage);
        const mergedHas4k = mergedMaxHeight
          ? isSiteVerified4k({ maxHeight: mergedMaxHeight })
          : Boolean(prev?.has4k || has4k);
        map.set(key, {
          stable: Boolean(prev?.stable || stable),
          has4k: mergedHas4k,
          ...(typeof mergedMaxHeight === 'number' ? { maxHeight: mergedMaxHeight } : {}),
          directExtract: mergedDirectExtract,
          score: Math.max(prev?.score ?? 0, sc ?? 0) || undefined,
          avgMs: am && (!prev?.avgMs || am < prev.avgMs) ? am : prev?.avgMs,
          ...(typeof mergedCoverage === 'number' ? { catalogCoverage: mergedCoverage } : {}),
          dead: prev ? (prev.dead === true && dead) : dead
        });
      }
    }
  } catch { /* ignore */ }
  memoSitesText = sText;
  memoSitesMeta = map;
  return map;
}

export function buildStandaloneDeeplinks(
  table: Record<string, DeeplinkTemplateEntry>,
  opts: {
    tmdb: string;
    type: 'movie' | 'series';
    season?: number;
    episode?: number;
    anime?: boolean;
    imdb?: string;
    sitesMeta?: Map<string, SitesMetaEntry>;
  }
): DeeplinkSite[] {
  const cleanTmdb = opts.tmdb.trim();
  const cleanImdb = /^tt\d+$/i.test((opts.imdb ?? '').trim()) ? (opts.imdb ?? '').trim() : '';
  if (!cleanTmdb && !cleanImdb) return [];
  const safeSeason = Number.isFinite(opts.season) && (opts.season ?? 0) > 0 ? Math.floor(opts.season!) : 1;
  const safeEpisode = Number.isFinite(opts.episode) && (opts.episode ?? 0) > 0 ? Math.floor(opts.episode!) : 1;
  const anime = Boolean(opts.anime);
  const type = opts.type;
  const kinds: Array<'movie' | 'tv' | 'episode' | 'anime'> =
    type === 'series' ? (anime ? ['anime', 'episode', 'tv'] : ['episode', 'tv']) : ['movie'];
  const out: DeeplinkSite[] = [];
  for (const [host, tpl] of Object.entries(table)) {
    if (!tpl || typeof tpl !== 'object') continue;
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
      let candidate = tmpl.replace(/\{season\}/g, String(safeSeason)).replace(/\{episode\}/g, String(safeEpisode));
      if (cleanTmdb) candidate = candidate.replace(/\{tmdb\}/g, cleanTmdb);
      if (cleanImdb) candidate = candidate.replace(/\{imdb\}/g, cleanImdb);
      if (!/\{[^}]+\}/.test(candidate)) { resolvedPath = candidate; break; }
    }
    if (!resolvedPath) continue;
    const ch = cleanHost(host);
    const meta = opts.sitesMeta?.get(ch) ?? opts.sitesMeta?.get(siteStem(ch));
    const stable = Boolean(tpl.stable || meta?.stable);
    const directExtract = Boolean(tpl.directExtract || meta?.directExtract);
    const maxHeight = typeof tpl.maxHeight === 'number' && tpl.maxHeight > 0
      ? tpl.maxHeight
      : (typeof meta?.maxHeight === 'number' && meta.maxHeight > 0 ? meta.maxHeight : undefined);
    const catalogCoverage = typeof tpl.catalogCoverage === 'number' ? tpl.catalogCoverage : meta?.catalogCoverage;
    const has4k = isSiteVerified4k({
      maxHeight,
      has4k: Boolean(meta?.has4k),
      directExtract,
      catalogCoverage
    });
    const score = typeof tpl.score === 'number' ? tpl.score : meta?.score;
    const avgMs = typeof tpl.avgMs === 'number' ? tpl.avgMs : meta?.avgMs;
    const dead = Boolean(tpl.dead ?? meta?.dead);
    out.push({
      host,
      url: 'https://' + host + resolvedPath,
      support,
      ...(stable ? { stable: true } : {}),
      ...(has4k ? { has4k: true } : {}),
      ...(typeof maxHeight === 'number' ? { maxHeight } : {}),
      ...(tpl.cloudflare ? { challenged: true } : {}),
      ...(directExtract ? { directExtract: true } : {}),
      ...(typeof score === 'number' ? { score } : {}),
      ...(typeof avgMs === 'number' ? { avgMs } : {}),
      ...(typeof catalogCoverage === 'number' ? { catalogCoverage } : {}),
      ...(dead ? { dead: true } : {})
    });
  }
  return out;
}

let memoDeeplinkMirrorText = '';
let memoDeeplinkMirrorParsed: Record<string, unknown> = {};
function parseDeeplinkMirror(text: string): Record<string, unknown> {
  if (text === memoDeeplinkMirrorText && text) return memoDeeplinkMirrorParsed;
  let next: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(text) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) next = parsed as Record<string, unknown>;
  } catch { next = {}; }
  memoDeeplinkMirrorText = text;
  memoDeeplinkMirrorParsed = next;
  return next;
}
let memoDlBaseKey: string | null = null;
let memoDlBaseTable: Record<string, DeeplinkTemplateEntry> = {};
function deeplinkBaseTable(mirrorText: string | null): Record<string, DeeplinkTemplateEntry> {
  const key = IS_BYO_SOURCES ? '1' : (mirrorText ?? '');
  if (memoDlBaseKey !== null && key === memoDlBaseKey) return memoDlBaseTable;
  const table: Record<string, DeeplinkTemplateEntry> = {};
  const merge = (raw: Record<string, unknown>): void => {
    for (const [k, v] of Object.entries(raw)) if (!k.startsWith('@') && v && typeof v === 'object' && !Array.isArray(v)) table[k] = { ...(table[k] ?? {}), ...(v as Record<string, unknown>) };
  };
  if (!IS_BYO_SOURCES) merge(BUNDLED_FALLBACK_DEEPLINKS as Record<string, unknown>);
  if (!IS_BYO_SOURCES && mirrorText) merge(parseDeeplinkMirror(mirrorText));
  memoDlBaseKey = key;
  memoDlBaseTable = table;
  return table;
}

type SaAddonCatalogTp = 'movie' | 'series' | 'anime' | 'tv' | 'channel';
interface SaAddonManifest {
  name?: string;
  catalogs?: Array<{ type?: string; id?: string; name?: string; extra?: Array<{ name?: string; isRequired?: boolean; options?: unknown[] }> }>;
}
function addonCatalogs(
  manifest: SaAddonManifest,
  root: string,
  addonName: string,
  limit: number
): Array<{ addonUrl: string; addonName: string; type: SaAddonCatalogTp; id: string; name: string; defaultExtra?: string }> {
  const rows: Array<{ addonUrl: string; addonName: string; type: SaAddonCatalogTp; id: string; name: string; defaultExtra?: string }> = [];
  for (const c of Array.isArray(manifest.catalogs) ? manifest.catalogs : []) {
    const rawTp = String(c.type ?? '').toLowerCase();
    const tp: SaAddonCatalogTp | null = (rawTp === 'movie' || rawTp === 'series' || rawTp === 'anime' || rawTp === 'tv' || rawTp === 'channel') ? rawTp : null;
    if (!tp || !c.id) continue;
    const reqEx = Array.isArray(c.extra) ? c.extra.filter((e) => e?.isRequired) : [];
    if (reqEx.length > 1 || (reqEx.length === 1 && reqEx[0].name === 'search')) continue;
    let defaultExtra: string | undefined;
    if (reqEx.length === 1) {
      const opt = Array.isArray(reqEx[0].options) ? reqEx[0].options.find((o) => typeof o === 'string' && o.trim()) : undefined;
      if (typeof opt !== 'string' || !reqEx[0].name) continue;
      defaultExtra = `${encodeURIComponent(reqEx[0].name)}=${encodeURIComponent(opt.trim())}`;
    }
    rows.push({ addonUrl: root, addonName, type: tp, id: String(c.id), name: String(c.name || c.id), ...(defaultExtra ? { defaultExtra } : {}) });
    if (rows.length >= limit) break;
  }
  return rows;
}

export async function handleCatalogRoutes(
  pathname: string,
  m: string,
  query: URLSearchParams,
  b: Record<string, unknown>,
  deps: { getSportsChannelsList: () => Promise<{ channels: IptvChannel[] }> }
): Promise<unknown> {
  if (pathname === '/api/home') {
    await ensureBootstrapped();
    const cc = query.get('country') ?? '';
    const soft = <V,>(p: Promise<V>, ms: number, fb: V): Promise<V> =>
      new Promise<V>((resolve) => {
        let settled = false;
        const finish = (v: V): void => { if (!settled) { settled = true; window.clearTimeout(tmr); resolve(v); } };
        const tmr = window.setTimeout(() => finish(fb), ms);
        p.then(finish).catch(() => finish(fb));
      });
    const [movieNew, moviePopular, seriesNew, studiosBrands, kidsBrands, sitesData, sportEvRes, aioRows, sportChRes] = await Promise.all([
      soft(catalogList('movie', 'new', cc), 1800, [] as CatalogTitle[]),
      soft(catalogList('movie', '', cc), 1800, [] as CatalogTitle[]),
      soft(catalogList('series', 'new', cc), 1800, [] as CatalogTitle[]),
      soft(getBrands('studios'), 1200, [] as Brand[]),
      soft(getBrands('kids'), 1200, [] as Brand[]),
      soft(getSitesDirectory(false), 1200, { rows: {}, languages: {} }),
      soft(getSportsEvents(cc, false), 1200, { events: [] as SportEvent[], updatedAt: '' }),
      soft(getAioHomeRows(), 1200, [] as Array<{ type: string; id: string; name: string; extra: string }>),
      soft(deps.getSportsChannelsList(), 1200, { channels: [] as IptvChannel[] })
    ]);
    const history = Object.values(readJson<Record<string, ResumeEntry>>(K.resume, {})).sort((a, b2) => (b2.updatedAt || '').localeCompare(a.updatedAt || '')).slice(0, 100);
    const saSettings = getSettings();
    const streamAddonCount = Array.isArray(saSettings.streamAddons) ? (saSettings.streamAddons as string[]).length : 0;
    const profilesState = saProfilesState();
    return {
      health: healthPayload(nativeAndroidBridge()),
      sourceCount: readJson<SiteSource[]>(K.sources, []).length + streamAddonCount + readJson<IptvPlaylist[]>(K.playlists, []).length,
      history, favorites: readJson<FavoriteEntry[]>(K.favorites, []), continueList: readJson<ContinueEntry[]>(K.continueList, []),
      myList: readJson<MyListItem[]>(K.mylist, []), watched: saListWatched(), profile: profilesState.active, profilesState,
      debridStatus: sanitizeDebridSettings(saSettings.debrid), homeRows: normalizeHomeRows(saSettings.homeRows),
      navTabs: normalizeNavTabs(saSettings.navTabs), startTab: normalizeStartTab(saSettings.startTab, saSettings.navTabs),
      autoPlayProfile: saSettings.autoPlayProfile ?? defaultAutoPlayProfile(), platforms: platformsForCountry(cc),
      hero: movieNew.filter((t) => t.background).slice(0, 6),
      catalogs: { movieNew: movieNew.slice(0, 24), moviePopular: moviePopular.slice(0, 24), seriesNew: seriesNew.slice(0, 24) },
      aioRows, sportEvents: sportEvRes.events ?? [], sportChannels: sportChRes.channels ?? [],
      studioBrands: studiosBrands.slice(0, 12).map((br) => ({ id: br.id, name: br.name, color: br.color })),
      kidsBrands: kidsBrands.slice(0, 12).map((br) => ({ id: br.id, name: br.name, color: br.color })), sites: sitesData
    };
  }
  if (pathname === '/api/catalog/aio/rows') return getAioHomeRows();
  if (pathname === '/api/catalog/aio/validate' && m === 'POST') {
    const cleanUrl = cleanAioUrl(String(b.url ?? ''));
    if (!cleanUrl) return { ok: false, cleanUrl: '', host: '', homeCount: 0, error: 'Enter a valid http(s):// or stremio:// AIOMetadata link' };
    const host = hostOf(cleanUrl, cleanUrl);
    const manifest = await fetchAioManifest(cleanUrl, true);
    if (!manifest) return { ok: false, cleanUrl, host, homeCount: 0, error: 'Could not reach manifest.json at that URL' };
    if (!hasManifestResource(manifest.resources, 'meta') && !hasManifestResource(manifest.resources, 'catalog')) {
      return { ok: false, cleanUrl, host, homeCount: 0, error: 'Manifest does not advertise meta or catalog resources' };
    }
    return { ok: true, cleanUrl, host, homeCount: aioHomeCatalogs(manifest).length };
  }
  if (pathname === '/api/calendar') {
    const showMap = new Map<string, { id: string; name: string; poster?: string; tmdb?: string }>();
    for (const c of readJson<ContinueEntry[]>(K.continueList, [])) if (c.type === 'series' && c.id && !showMap.has(c.id)) showMap.set(c.id, { id: c.id, name: c.name, poster: c.poster, tmdb: c.tmdb });
    for (const ml of readJson<MyListItem[]>(K.mylist, [])) if (ml.type === 'series' && ml.id && !showMap.has(ml.id)) showMap.set(ml.id, { id: ml.id, name: ml.name, poster: ml.poster });
    const shows = [...showMap.values()].slice(0, 16);
    if (!shows.length) return [];
    const wMap = saReadWatched(), DAY = 86_400_000, today0 = new Date(); today0.setUTCHours(0, 0, 0, 0);
    const t0 = today0.getTime(), metas = await Promise.all(shows.map((s) => catalogMeta('series', s.id).catch(() => null)));
    const eps: CalendarEpisode[] = [];
    for (let i = 0; i < shows.length; i++) {
      const s = shows[i], meta = metas[i];
      if (!meta?.episodes?.length) continue;
      for (const ep of meta.episodes) {
        if (!ep.released) continue;
        const ms = Date.parse(ep.released);
        if (!Number.isFinite(ms) || ms < t0 - 14 * DAY || ms > t0 + 35 * DAY) continue;
        const bucket: CalendarEpisode['bucket'] = ms >= t0 && ms < t0 + DAY ? 'today' : ms >= t0 + DAY && ms < t0 + 7 * DAY ? 'week' : ms >= t0 + 7 * DAY ? 'upcoming' : 'recent';
        eps.push({
          imdb: meta.id || s.id, tmdb: meta.tmdb || s.tmdb, showName: meta.name || s.name, poster: meta.poster || s.poster,
          season: ep.season, episode: ep.number, episodeTitle: ep.title, overview: ep.overview, thumb: ep.thumb, released: ep.released,
          bucket, watched: Boolean(wMap[saWatchedKey(meta.id || s.id, ep.season, ep.number)])
        });
      }
    }
    return eps.sort((a, b2) => Date.parse(a.released) - Date.parse(b2.released));
  }
  if (pathname === '/api/mdblist/status') return { configured: Boolean((getSettings().mdblistKey ?? '').trim()) };
  if (pathname === '/api/mdblist/batch' && m === 'POST') return saMdbBatch(Array.isArray(b.ids) ? (b.ids as string[]) : []);
  if (pathname.startsWith('/api/mdblist/ratings/')) {
    const key = (getSettings().mdblistKey ?? '').trim();
    if (!key) return null;
    const rest = pathname.slice('/api/mdblist/ratings/'.length).split('/');
    const tp = rest[0] === 'series' ? 'show' : 'movie', id = decodeURIComponent(rest[1] ?? ''), tmdb = query.get('tmdb') ?? '';
    const url = id.startsWith('tt') ? `https://api.mdblist.com/imdb/${encodeURIComponent(id)}?apikey=${encodeURIComponent(key)}` : tmdb ? `https://api.mdblist.com/tmdb/${tp}/${encodeURIComponent(tmdb)}?apikey=${encodeURIComponent(key)}` : '';
    if (!url) return null;
    const txt = await fetchExternalText(url, { timeoutMs: 7000, ttlMs: 3600_000 });
    try { return txt ? parseMdbRatings(JSON.parse(txt)) : null; } catch { return null; }
  }
  if (pathname === '/api/mdblist/lists') {
    const key = (getSettings().mdblistKey ?? '').trim();
    if (!key) return [];
    const txt = await fetchExternalText(`https://api.mdblist.com/lists/user?apikey=${encodeURIComponent(key)}`, { timeoutMs: 8000, ttlMs: 600_000 });
    try {
      const arr = txt ? JSON.parse(txt) : [];
      return Array.isArray(arr) ? arr.slice(0, 30).map((x: Record<string, unknown>) => ({ id: String(x.id ?? ''), name: String(x.name ?? 'List'), items: Number(x.items ?? 0) || undefined, mediatype: x.mediatype ? String(x.mediatype) : undefined })).filter((x) => x.id) : [];
    } catch { return []; }
  }
  if (pathname.startsWith('/api/mdblist/lists/')) {
    const key = (getSettings().mdblistKey ?? '').trim(), listId = decodeURIComponent(pathname.slice('/api/mdblist/lists/'.length));
    if (!key || !listId) return [];
    const txt = await fetchExternalText(`https://api.mdblist.com/lists/${encodeURIComponent(listId)}/items?apikey=${encodeURIComponent(key)}`, { timeoutMs: 9000, ttlMs: 900_000 });
    try {
      const parsed = txt ? (JSON.parse(txt) as unknown) : {};
      const out: CatalogTitle[] = [];
      const addList = (arr: Array<Record<string, unknown>> | undefined, fallbackTp: 'movie' | 'series') => {
        if (!Array.isArray(arr)) return;
        for (const it of arr) {
          const imdb = String(it.imdb_id ?? it.imdb ?? '').trim(), tmdb = String(it.tmdb_id ?? it.id ?? '').trim(), title = String(it.title ?? it.name ?? '').trim();
          if (!title || (!imdb && !tmdb)) continue;
          const mt = String(it.mediatype ?? it.type ?? '').toLowerCase();
          const tp: 'movie' | 'series' = mt === 'show' || mt === 'series' || mt === 'tv' ? 'series' : mt === 'movie' ? 'movie' : fallbackTp;
          out.push({ id: imdb || `tmdb:${tmdb}`, tmdb, type: tp, name: title, year: it.release_year ? String(it.release_year) : '', released: '', rating: '', poster: imdb ? `https://images.metahub.space/poster/medium/${imdb}/img` : '', background: '', overview: '', runtime: '', genres: '', trailer: '', anime: false, episodes: [] });
        }
      };
      if (Array.isArray(parsed)) addList(parsed as Array<Record<string, unknown>>, 'movie');
      else if (parsed && typeof parsed === 'object') { const d = parsed as { movies?: Array<Record<string, unknown>>; shows?: Array<Record<string, unknown>> }; addList(d.movies, 'movie'); addList(d.shows, 'series'); }
      return out.slice(0, 40);
    } catch { return []; }
  }
  if (pathname === '/api/addons/catalog/probe' && m === 'POST') {
    const root = cleanAddonUrl(String(b.url ?? ''));
    if (!/^https?:\/\//i.test(root)) return { ok: false, error: 'Addon URL must start with http://, https://, stremio://, or nuvio://' };
    const txt = await fetchExternalText(`${root}/manifest.json`, { timeoutMs: 8000, force: true });
    if (!txt) return { ok: false, error: 'Could not reach addon manifest.json' };
    try {
      const manifest = JSON.parse(txt) as SaAddonManifest;
      const addonName = String(manifest.name ?? '').trim() || hostOf(root, 'Addon');
      return { ok: true, root, name: addonName, catalogs: addonCatalogs(manifest, root, addonName, 16) };
    } catch { return { ok: false, error: 'Invalid addon manifest JSON' }; }
  }
  if (pathname === '/api/addons/catalogs') {
    const list = (getSettings().catalogAddons ?? []).filter((a) => a.enabled && a.url).slice(0, 16);
    if (!list.length) return [];
    const out: Array<{ addonUrl: string; addonName: string; type: 'movie' | 'series' | 'anime' | 'tv' | 'channel'; id: string; name: string; defaultExtra?: string }> = [];
    const results = await Promise.all(list.map(async (a) => {
      const root = cleanAddonUrl(a.url), txt = await fetchExternalText(`${root}/manifest.json`, { timeoutMs: 7000, ttlMs: 900_000 });
      if (!txt) return [] as typeof out;
      try {
        const manifest = JSON.parse(txt) as SaAddonManifest;
        const addonName = String(manifest.name ?? '').trim() || a.name || hostOf(root, 'Addon');
        return addonCatalogs(manifest, root, addonName, 16);
      } catch { return [] as typeof out; }
    }));
    for (const r of results) for (const c of r) out.push(c);
    return out.slice(0, 48);
  }
  if (pathname === '/api/addons/catalog/items') {
    const addon = cleanAddonUrl(query.get('addon') ?? ''), rawTp = (query.get('type') ?? 'movie').toLowerCase();
    const tp = (rawTp === 'series' || rawTp === 'anime' || rawTp === 'tv' || rawTp === 'channel') ? rawTp : 'movie';
    const catId = query.get('id') ?? '', extra = (query.get('extra') ?? '').trim();
    if (!/^https?:\/\//i.test(addon) || !catId) return [];
    const u = extra && /^[a-z0-9_.-]+=[^/?#\r\n]{1,200}$/i.test(extra) ? `${addon}/catalog/${tp}/${encodeURIComponent(catId)}/${extra}.json` : `${addon}/catalog/${tp}/${encodeURIComponent(catId)}.json`;
    const mapped = parseCinemetaList(await fetchExternalText(u, { timeoutMs: 8000, ttlMs: 300_000 }), tp === 'movie' ? 'movie' : 'series').slice(0, 40);
    return tp === 'anime' ? mapped.map((x) => ({ ...x, anime: true })) : mapped;
  }
  if (pathname === '/api/sources') {
    if (m === 'GET') { await ensureBootstrapped(); return readJson<SiteSource[]>(K.sources, []); }
    if (m === 'POST') {
      const list = readJson<SiteSource[]>(K.sources, []);
      const s: SiteSource = {
        id: uid('src'), name: String(b.name ?? hostOf(String(b.url ?? ''), String(b.url ?? ''))),
        url: String(b.url ?? ''), category: String(b.category ?? 'other'),
        language: b.language ? String(b.language) : undefined, search: b.search ? String(b.search) : undefined,
        type: b.type ? String(b.type) : undefined, enabled: b.enabled !== false, addedAt: new Date().toISOString()
      };
      list.push(s); writeJson(K.sources, list); syncPlaylistSource(s, 'add');
      return s;
    }
  }
  if (pathname.startsWith('/api/sources/') && m === 'DELETE') {
    const id = decodeURIComponent(pathname.slice('/api/sources/'.length)), list = readJson<SiteSource[]>(K.sources, []);
    const target = list.find((s) => s.id === id);
    writeJson(K.sources, list.filter((s) => s.id !== id));
    if (target) syncPlaylistSource(target, 'remove');
    return undefined;
  }
  if (pathname === '/api/sources/import' && m === 'POST') {
    const url = String(b.url ?? '').trim();
    if (!url) return { imported: 0 };
    const text = await fetchExternalText(url, { timeoutMs: 20_000, force: true });
    if (!text) throw new Error('Could not fetch sources list');
    const list = readJson<SiteSource[]>(K.sources, []);
    let imported = 0;
    for (const s of normalizeCatalog(JSON.parse(text))) if (!list.some((x) => x.url === s.url)) { list.push(s); imported += 1; }
    writeJson(K.sources, list);
    return { imported };
  }
  if (pathname === '/api/sources/sites') return getSitesDirectory(query.get('refresh') === '1' || query.get('refresh') === 'true');
  if (pathname === '/api/sources/import-index' && m === 'POST') {
    const res = await addIndexInternal(b.url ? String(b.url) : (IS_BYO_SOURCES ? '' : EASYPLAY_INDEX_URL), true);
    return { imported: res.enabledCount ?? 0, sources: readJson<SiteSource[]>(K.sources, []) };
  }
  if (pathname === '/api/sources/import-bundle' && m === 'POST') {
    const target = String(b.url ?? '').trim().replace(/^(?:stremio|nuvio):\/\//i, 'https://');
    if (!/^https?:\/\//i.test(target)) throw new Error('Enter a valid http(s)://, stremio://, or nuvio:// URL');
    const text = (await fetchExternalText(target, { timeoutMs: 20_000, force: true }))?.trim() ?? '';
    if (!text) throw new Error('Could not reach that URL (check the link or CORS)');
    const added = { streamAddons: 0, catalogAddons: 0, subtitleAddons: 0, nuvioPlugins: 0, aio: false, subtitleAddon: false, playlists: 0, indexes: 0 };
    const notes: string[] = [];
    const addStreamAddon = (u: string): void => {
      const root = cleanAddonUrl(u);
      if (!/^https?:\/\//i.test(root)) return;
      const cur = Array.isArray(getSettings().streamAddons) ? [...(getSettings().streamAddons as string[])] : [];
      if (!cur.includes(root) && cur.length < 24) { setSettings({ streamAddons: [...cur, root] }); added.streamAddons += 1; }
    };
    const addCatalogAddon = (u: string, name: string): void => {
      const root = cleanAddonUrl(u);
      if (!/^https?:\/\//i.test(root)) return;
      const cur = Array.isArray(getSettings().catalogAddons) ? [...(getSettings().catalogAddons as Array<{ url: string; name: string; enabled: boolean }>)] : [];
      if (!cur.some((a) => cleanAddonUrl(a.url) === root) && cur.length < 16) { setSettings({ catalogAddons: [...cur, { url: root, name: name || hostOf(root, 'Catalog Addon'), enabled: true }] }); added.catalogAddons += 1; }
    };
    const addSubtitleAddon = (u: string): void => {
      const root = cleanAddonUrl(u);
      if (!/^https?:\/\//i.test(root)) return;
      const manifestUrl = `${root}/manifest.json`, cur = Array.isArray(getSettings().subtitleAddons) ? [...(getSettings().subtitleAddons as string[])] : [];
      const legacy = typeof getSettings().subtitleAddon === 'string' ? (getSettings().subtitleAddon as string).trim() : '';
      if (legacy && !cur.some((x) => cleanAddonUrl(x) === cleanAddonUrl(legacy))) cur.unshift(legacy);
      if (!cur.some((x) => cleanAddonUrl(x) === root) && cur.length < 8) { cur.push(manifestUrl); setSettings({ subtitleAddons: cur, ...(!legacy ? { subtitleAddon: manifestUrl } : {}) }); added.subtitleAddons += 1; added.subtitleAddon = true; }
    };
    const addM3uPlaylist = async (name: string, plUrl: string, epgUrl?: string): Promise<void> => {
      if (!/^https?:\/\//i.test(plUrl)) return;
      const pls = readJson<IptvPlaylist[]>(K.playlists, []);
      if (pls.some((p) => p.url === plUrl)) return;
      const pl: IptvPlaylist = { id: uid('pl'), name: name || hostOf(plUrl, 'IPTV Playlist'), kind: 'm3u', url: plUrl, epgUrl, enabled: true };
      writeJson(K.playlists, [...pls, pl]); added.playlists += 1;
      await refreshPlaylistById(pl).catch(() => undefined);
    };
    if (/^#EXTM3U/i.test(text) || /\.m3u8?(\?|$)/i.test(target)) {
      await addM3uPlaylist(hostOf(target, 'IPTV Playlist'), target);
      return { ok: true, summary: added.playlists ? 'Added IPTV playlist' : 'IPTV playlist already added', added };
    }
    let obj: Record<string, unknown>;
    try {
      const parsed = JSON.parse(text);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('bad');
      obj = parsed as Record<string, unknown>;
    } catch { throw new Error('URL did not return valid JSON or an M3U playlist'); }
    if (Array.isArray(obj.scrapers) || Array.isArray(obj.providers)) throw new Error('Nuvio JS scraper plugins require a paired easyPLAY PC/Docker server (Settings → Connection)');
    if (Array.isArray(obj.resources)) {
      const addonName = typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim() : hostOf(target, 'Addon'), root = cleanAddonUrl(target);
      if (hasManifestResource(obj.resources, 'stream')) { addStreamAddon(root); notes.push(`Stream addon: ${addonName}`); }
      if (hasManifestResource(obj.resources, 'meta') && (!getAioBase() || !hasManifestResource(obj.resources, 'stream'))) {
        const cleanAio = cleanAioUrl(target);
        if (cleanAio) { setSettings({ aioUrl: cleanAio }); added.aio = true; notes.push(`AIOMetadata: ${addonName}`); }
      }
      if (hasManifestResource(obj.resources, 'catalog') && (!hasManifestResource(obj.resources, 'meta') || hasManifestResource(obj.resources, 'stream'))) { addCatalogAddon(root, addonName); notes.push(`Catalog addon: ${addonName}`); }
      if (hasManifestResource(obj.resources, 'subtitles')) { addSubtitleAddon(root); notes.push(`Subtitle addon: ${addonName}`); }
      if (!notes.length) throw new Error(`${addonName} does not advertise stream, catalog, meta, or subtitle resources`);
      return { ok: true, summary: notes.join(' · '), added };
    }
    if (['streamAddons', 'aioUrl', 'subtitleAddon', 'subtitleAddons', 'catalogAddons', 'playlists', 'indexes'].some((k) => k in obj)) {
      if (Array.isArray(obj.streamAddons)) for (const u of obj.streamAddons) if (typeof u === 'string') addStreamAddon(u);
      if (typeof obj.aioUrl === 'string' && obj.aioUrl.trim()) {
        const cleanAio = cleanAioUrl(obj.aioUrl);
        if (cleanAio && (await fetchAioManifest(cleanAio, true))) { setSettings({ aioUrl: cleanAio }); added.aio = true; }
      }
      if (typeof obj.subtitleAddon === 'string' && /^(?:https?|stremio|nuvio):\/\//i.test(obj.subtitleAddon.trim())) addSubtitleAddon(obj.subtitleAddon);
      if (Array.isArray(obj.subtitleAddons)) for (const u of obj.subtitleAddons) if (typeof u === 'string') addSubtitleAddon(u);
      if (Array.isArray(obj.catalogAddons)) for (const c of obj.catalogAddons) {
        const u = typeof c === 'string' ? c : (c && typeof c === 'object' ? String((c as { url?: unknown }).url ?? '') : '');
        const n = c && typeof c === 'object' ? String((c as { name?: unknown }).name ?? '') : '';
        if (u) addCatalogAddon(u, n);
      }
      if (Array.isArray(obj.playlists)) for (const p of obj.playlists as Array<Record<string, unknown>>) if (p && typeof p.url === 'string') await addM3uPlaylist(String(p.name ?? ''), p.url, typeof p.epgUrl === 'string' ? p.epgUrl : undefined);
      if (Array.isArray(obj.indexes)) for (const u of obj.indexes) if (typeof u === 'string' && /^https?:\/\//i.test(u.trim())) try { await addIndexInternal(u.trim(), true); added.indexes += 1; } catch { /* skip */ }
      if (added.streamAddons) notes.push(`${added.streamAddons} stream addon${added.streamAddons === 1 ? '' : 's'}`);
      if (added.catalogAddons) notes.push(`${added.catalogAddons} catalog addon${added.catalogAddons === 1 ? '' : 's'}`);
      if (added.aio) notes.push('AIOMetadata');
      if (added.subtitleAddons) notes.push(`${added.subtitleAddons} subtitle addon${added.subtitleAddons === 1 ? '' : 's'}`);
      if (added.playlists) notes.push(`${added.playlists} IPTV playlist${added.playlists === 1 ? '' : 's'}`);
      if (added.indexes) notes.push(`${added.indexes} source index${added.indexes === 1 ? '' : 'es'}`);
      return { ok: true, summary: notes.length ? `Imported ${notes.join(', ')}` : 'Everything in this bundle was already configured', added };
    }
    if (Array.isArray(obj.sources)) {
      const idx = await addIndexInternal(target, true); added.indexes = 1;
      return { ok: true, summary: `${idx.name}: ${idx.enabledCount ?? idx.sources.length} sources added`, added };
    }
    throw new Error('Unrecognized JSON format — expected a Stremio manifest, easyPLAY bundle, or source index');
  }
  if (pathname === '/api/indexes') {
    if (m === 'GET') { await ensureBootstrapped(); return readJson<SourceIndex[]>(K.indexes, []); }
    if (m === 'POST') {
      const rawUrl = String(b.url ?? '').trim();
      const tryAddM3u = async (targetUrl: string): Promise<{ kind: 'playlist'; alreadyAdded: boolean; playlist: IptvPlaylist } | null> => {
        if (!/^https?:\/\//i.test(targetUrl)) return null;
        const playlists = readJson<IptvPlaylist[]>(K.playlists, []);
        const existing = playlists.find((p) => p.url === targetUrl);
        if (existing) return { kind: 'playlist', alreadyAdded: true, playlist: existing };
        const txt = (await fetchExternalText(targetUrl, { timeoutMs: 15_000, force: true }))?.replace(/^\uFEFF/, '').trim() ?? '';
        if (!txt || (!/^#EXTM3U\b/i.test(txt) && parseM3U(txt).length === 0)) return null;
        const pl: IptvPlaylist = { id: uid('iptv'), name: hostOf(targetUrl, 'IPTV Playlist'), kind: 'm3u', url: targetUrl, enabled: true, updatedAt: new Date().toISOString() };
        writeJson(K.playlists, [...playlists, pl]);
        void refreshPlaylistById(pl).catch(() => undefined);
        return { kind: 'playlist', alreadyAdded: false, playlist: pl };
      };
      if (rawUrl && /\.m3u8?(\?|$)/i.test(rawUrl)) {
        const m3u = await tryAddM3u(rawUrl).catch(() => null);
        if (m3u) return m3u;
      }
      try {
        return await addIndexInternal(rawUrl || undefined, Boolean(b.enableDefaults));
      } catch (err) {
        if (rawUrl) {
          const m3u = await tryAddM3u(rawUrl).catch(() => null);
          if (m3u) return m3u;
        }
        throw err;
      }
    }
  }
  if (pathname.startsWith('/api/indexes/')) {
    const rest = pathname.slice('/api/indexes/'.length);
    if (m === 'DELETE') { writeJson(K.indexes, readJson<SourceIndex[]>(K.indexes, []).filter((i) => i.id !== decodeURIComponent(rest))); return undefined; }
    if (rest.endsWith('/refresh') && m === 'POST') {
      const id = decodeURIComponent(rest.slice(0, -'/refresh'.length)), indexes = readJson<SourceIndex[]>(K.indexes, []), idx = indexes.find((i) => i.id === id);
      if (!idx) throw new Error('Index not found');
      const text = await fetchExternalText(idx.url, { timeoutMs: 20_000, force: true });
      if (text) {
        const parsed = parseSourceIndex(text);
        if (parsed.validJson && parsed.sources.length) {
          idx.sources = parsed.sources; idx.fetchedAt = new Date().toISOString(); idx.error = undefined;
          if (parsed.name) idx.name = parsed.name;
          if (parsed.workingUrl) idx.workingUrl = parsed.workingUrl;
        }
      }
      idx.lastTriedAt = new Date().toISOString(); writeJson(K.indexes, indexes);
      return idx;
    }
    if ((rest.endsWith('/add') || rest.endsWith('/remove')) && m === 'POST') {
      const isAdd = rest.endsWith('/add'), id = decodeURIComponent(rest.slice(0, -(isAdd ? '/add'.length : '/remove'.length)));
      const entry = readJson<SourceIndex[]>(K.indexes, []).find((i) => i.id === id)?.sources.find((s) => s.id === String(b.sourceId ?? ''));
      if (!entry) return isAdd ? { added: false } : { removed: true };
      const list = readJson<SiteSource[]>(K.sources, []);
      if (isAdd) {
        if (!list.some((s) => s.url === entry.url)) {
          const added: SiteSource = { id: `${id}:${entry.id}`, name: entry.name, url: entry.url, category: entry.type, type: entry.type, adult: entry.adult, enabled: true, addedAt: new Date().toISOString() };
          writeJson(K.sources, [...list, added]); syncPlaylistSource(added, 'add');
        }
        return { added: true };
      }
      const target = list.find((s) => s.url === entry.url);
      writeJson(K.sources, list.filter((s) => s.url !== entry.url));
      if (target) syncPlaylistSource(target, 'remove');
      return { removed: true };
    }
  }
  if (pathname === '/api/catalog/platforms') return platformsForCountry(query.get('country') ?? '');
  if (pathname.startsWith('/api/catalog/brands/')) return getBrands(decodeURIComponent(pathname.slice('/api/catalog/brands/'.length)));
  if (pathname.startsWith('/api/catalog/platform/') && pathname.endsWith('/list')) {
    const pid = pathname.slice('/api/catalog/platform/'.length, -'/list'.length), type = query.get('type') === 'series' ? 'series' : 'movie';
    const skip = Number(query.get('skip') ?? 0) || 0, genre = (query.get('genre') ?? '').trim(), aioBase = getAioBase();
    if (aioBase && pid !== 'kids' && pid !== 'studios') {
      const sid = `streaming.${pid === 'jhs' ? 'hst' : pid}`;
      const extraParts = [genre ? `genre=${encodeURIComponent(genre)}` : '', skip > 0 ? `skip=${skip}` : ''].filter(Boolean).join('&');
      const aList = parseAioListText(await fetchExternalText(`${aioBase}/catalog/${type}/${sid}${extraParts ? '/' + extraParts : ''}.json`, { ttlMs: 1800_000 }), type);
      if (aList.length) return aList;
    }
    if (IS_BYO_SOURCES || !PLATFORMS || skip > 0 || pid === 'kids' || pid === 'studios') return [];
    const cfg = btoa(`${pid}::US:0:0:0:`).replace(/=/g, '%3D').replace(/\+/g, '%2B').replace(/\//g, '%2F');
    return parseCinemetaList(await fetchExternalText(`${PLATFORMS}/${cfg}/catalog/${type}/${pid}.json`, { ttlMs: 1800_000 }), type);
  }
  if (pathname === '/api/catalog/search') {
    const q = (query.get('q') ?? '').trim();
    if (!q) return [];
    const skipSearch = Math.max(0, Math.min(1_000_000, Math.floor(Number(query.get('skip') ?? 0) || 0)));
    const enc = encodeURIComponent(q), aioBase = getAioBase(), aioManifest = aioBase ? await fetchAioManifest(aioBase) : null;
    const aioSearchUrl = (tp: 'movie' | 'series'): string | null => {
      const cat = aioManifest?.catalogs?.find((c) => c?.type === tp && c.id.startsWith('search.'));
      return aioBase && cat ? `${aioBase}/catalog/${tp}/${cat.id}/search=${enc}.json` : null;
    };
    const [amTxt, asTxt, mTxt, sTxt, aTxt] = await Promise.all([
      aioSearchUrl('movie') ? fetchExternalText(aioSearchUrl('movie')!, { ttlMs: 600_000 }) : Promise.resolve(null),
      aioSearchUrl('series') ? fetchExternalText(aioSearchUrl('series')!, { ttlMs: 600_000 }) : Promise.resolve(null),
      fetchExternalText(`${CINEMETA}/catalog/movie/top/search=${enc}.json`, { ttlMs: 600_000 }),
      fetchExternalText(`${CINEMETA}/catalog/series/top/search=${enc}.json`, { ttlMs: 600_000 }),
      fetchExternalText(`${KITSU}/catalog/anime/kitsu-anime-popular/search=${enc}.json`, { ttlMs: 600_000 })
    ]);
    const merged: CatalogTitle[] = [], seenIds = new Set<string>();
    for (const item of [...parseAioListText(amTxt, 'movie'), ...parseAioListText(asTxt, 'series'), ...parseCinemetaList(mTxt, 'movie'), ...parseCinemetaList(sTxt, 'series')]) {
      if (!seenIds.has(item.id)) { seenIds.add(item.id); merged.push(item); }
    }
    if (aTxt) {
      try {
        for (const o of (JSON.parse(aTxt).metas ?? []) as Array<Record<string, unknown>>) {
          const imdb = String(o.imdb_id ?? '');
          if (imdb.startsWith('tt') && !seenIds.has(imdb)) {
            const t = parseCinemetaMeta(o, String(o.type) === 'movie' ? 'movie' : 'series'); t.id = imdb; t.anime = true; seenIds.add(imdb); merged.push(t);
          }
        }
      } catch { /* ignore */ }
    }
    const enabledCatAddons = (getSettings().catalogAddons ?? []).filter((a) => a.enabled && a.url).slice(0, 6);
    if (enabledCatAddons.length) {
      const addonHits = await Promise.all(enabledCatAddons.map(async (a) => {
        const root = cleanAddonUrl(a.url);
        if (!/^https?:\/\//i.test(root)) return [] as CatalogTitle[];
        const mTxt2 = await fetchExternalText(`${root}/manifest.json`, { timeoutMs: 4000, ttlMs: 900_000 });
        if (!mTxt2) return [] as CatalogTitle[];
        try {
          const man = JSON.parse(mTxt2) as { catalogs?: Array<{ type?: string; id?: string; extra?: Array<{ name?: string }> }> };
          const searchCats = (Array.isArray(man.catalogs) ? man.catalogs : []).filter((c) => c?.id && (c.type === 'movie' || c.type === 'series' || c.type === 'anime') && Array.isArray(c.extra) && c.extra.some((e) => e?.name === 'search')).slice(0, 2);
          const parts = await Promise.all(searchCats.map(async (c) => {
            const list = parseCinemetaList(await fetchExternalText(`${root}/catalog/${c.type}/${encodeURIComponent(c.id!)}/search=${enc}.json`, { timeoutMs: 4500, ttlMs: 300_000 }), c.type === 'movie' ? 'movie' : 'series').slice(0, 12);
            return c.type === 'anime' ? list.map((x) => ({ ...x, anime: true })) : list;
          }));
          return ([] as CatalogTitle[]).concat(...parts);
        } catch { return [] as CatalogTitle[]; }
      }));
      for (const list of addonHits) for (const item of list) if (item.id && !seenIds.has(item.id)) { seenIds.add(item.id); merged.push(item); }
    }
    return skipSearch > 0 ? merged.slice(skipSearch, skipSearch + 50) : merged;
  }
  if (pathname === '/api/catalog/people/photos') {
    const rawNames = String(query.get('names') ?? '');
    const names = rawNames.split(/[|,]/).map((s) => s.trim()).filter(Boolean).slice(0, 12);
    return names.length ? resolveStandalonePersonPhotos(names) : {};
  }
  const catM = /^\/api\/catalog\/([^/]+)\/(rows|list|meta|cast|similar|recs)(?:\/([^/]+))?$/.exec(pathname);
  if (catM) {
    const [, rawType, action, rawId] = catM, type = rawType === 'series' ? 'series' : 'movie';
    if (action === 'rows') {
      if (rawType === 'anime') {
        return [
          { key: 'new', label: 'New', extra: 'new', anime: true },
          { key: 'rated', label: 'Top rated', extra: 'rated', anime: true },
          { key: 'classics', label: 'Classics', extra: 'classics', anime: true },
          { key: 'popular', label: 'Popular', extra: 'popular', anime: true }
        ];
      }
      const cc = (query.get('country') ?? '').toUpperCase();
      return [
        { key: 'top', label: 'Popular', extra: '' },
        { key: 'new', label: 'New', extra: 'new' },
        { key: 'rated', label: 'Top rated', extra: 'rated' },
        { key: 'classics', label: 'Classics', extra: 'classics' },
        ...languagesForCountry(cc).slice(0, 3).map((l) => ({ key: `lang:${l}`, label: l, extra: `lang:${l}` })),
        ...(type === 'series' ? TV_GENRES : MOVIE_GENRES).map((g) => ({ key: `genre:${g}`, label: g, extra: `genre=${g}` }))
      ];
    }
    if (action === 'list') {
      const listType = rawType === 'anime' ? 'anime' : type;
      const rawSkip = Math.max(0, Math.min(1_000_000, Math.floor(Number(query.get('skip') ?? 0) || 0)));
      const rawExtra = query.get('extra') ?? '';
      const extra = rawSkip > 0 && !/(?:^|&)skip=\d+/.test(rawExtra) ? `${rawExtra}${rawExtra ? '&' : ''}skip=${rawSkip}` : rawExtra;
      const fastOnly = query.get('fast') === '1' || query.get('fast') === 'true';
      return catalogList(listType, extra, query.get('country') ?? '', fastOnly);
    }
    const id = decodeURIComponent(rawId ?? '');
    if (action === 'cast') {
      const rawNames = String(query.get('names') ?? '');
      const names = rawNames.split(/[|,]/).map((s) => s.trim()).filter(Boolean).slice(0, 16);
      return catalogCast(type, id, names);
    }
    const meta = await catalogMeta(type, id);
    if (action === 'meta') { if (!meta) throw new Error('Title metadata not found'); return meta; }
    const genre = meta?.genres.split(' · ').filter(Boolean)[0] ?? '';
    if (action === 'similar') return (await catalogList(type, genre ? `genre=${genre}` : '', query.get('country') ?? '')).filter((x) => x.id !== id && x.poster).slice(0, 24);
    if (!genre) return [];
    const items = (await catalogList(type, `genre=${genre}`, query.get('country') ?? '')).filter((x) => x.id !== id && x.poster).slice(0, 20);
    return items.length ? [{ key: `genre-${genre}`, title: `More ${genre}`, subtitle: 'Because you liked this', extra: `genre=${genre}`, items }] : [];
  }
  if (pathname === '/api/deeplinks') {
    const tmdb = query.get('tmdb') ?? '', type = query.get('type') === 'series' ? 'series' : 'movie', season = Number(query.get('season') ?? 1), episode = Number(query.get('episode') ?? 1), anime = query.get('anime') === '1' || query.get('anime') === 'true', imdb = query.get('imdb') ?? '';
    if (!tmdb && !/^tt\d+$/i.test(imdb.trim())) return [];
    await ensureBootstrapped();
    const sources = readJson<SiteSource[]>(K.sources, []);
    const dlUrls = sources.filter((s) => s.enabled !== false && s.type === 'deeplinks' && /^https?:\/\//i.test(s.url)).map((s) => s.url);
    if (IS_BYO_SOURCES && dlUrls.length === 0) return [];
    const sitesSrc = sources.find((s) => s.type === 'sites' && s.enabled !== false);
    const customDlUrls = [...new Set(dlUrls.filter((u) => IS_BYO_SOURCES || !DEEPLINK_MIRRORS.includes(u)))];
    const [mirrorText, customTexts, sText, working] = await Promise.all([
      IS_BYO_SOURCES ? Promise.resolve(null) : firstMirrorText(DEEPLINK_MIRRORS, { ttlMs: 3600_000, timeoutMs: 4000 }),
      Promise.all(customDlUrls.map((u) => fetchExternalText(u, { ttlMs: 3600_000, timeoutMs: 4000 }).catch(() => null))),
      sitesSrc ? fetchExternalText(sitesSrc.url, { ttlMs: 1800_000, timeoutMs: 4000 }).catch(() => null) : Promise.resolve(null),
      ensureSaWorkingSites(false)
    ]);
    const table: Record<string, DeeplinkTemplateEntry> = { ...deeplinkBaseTable(mirrorText) };
    const mergeObj = (raw: Record<string, unknown>): void => { for (const [k, v] of Object.entries(raw)) if (!k.startsWith('@') && v && typeof v === 'object' && !Array.isArray(v)) table[k] = { ...(table[k] ?? {}), ...(v as Record<string, unknown>) }; };
    for (const text of customTexts) if (text) try { mergeObj(JSON.parse(text) as Record<string, unknown>); } catch { /* ignore */ }
    const sitesMeta = parseSitesMetaMemoized(sText);
    const kind: 'movie' | 'episode' | 'anime' = anime ? 'anime' : type === 'series' ? 'episode' : 'movie';
    const out = buildStandaloneDeeplinks(table, { tmdb, type, season, episode, anime, imdb, sitesMeta }).map((item) => {
      const w = siteWorkingStatus(working, item.host || item.url, kind);
      return w !== 0 ? { ...item, working: w } : item;
    });
    const settings = getSettings();
    const ranked = rankDeeplinks(out, settings.siteRules ?? {}, {
      sitePlays: settings.sitePlays,
      siteOrder: settings.siteOrder?.[anime ? 'anime' : type],
      favorites: readJson<FavoriteEntry[]>(K.favorites, []).map((f) => f.url),
      hostStats: getRaceStats()
    });
    maybeScheduleBackgroundProbe(ranked);
    return ranked;
  }
  if (pathname === '/api/deeplinks/hosts') {
    if (IS_BYO_SOURCES) return [];
    const txt = await firstMirrorText(DEEPLINK_MIRRORS, { ttlMs: 3600_000 });
    try { return Object.keys((txt ? JSON.parse(txt) : BUNDLED_FALLBACK_DEEPLINKS) as Record<string, unknown>).filter((k) => !k.startsWith('@')); } catch { return []; }
  }
  if (pathname === '/api/skip-times') {
    const tmdb = query.get('tmdb') ?? undefined, imdb = query.get('imdb') ?? undefined, season = Number(query.get('season') ?? 1), episode = Number(query.get('episode') ?? 1), anime = query.get('anime') === '1';
    if (tmdb) {
      const parts = parseIntroDb(await fetchExternalText(`${INTRO_DB}${encodeURIComponent(tmdb)}&season=${season}&episode=${episode}`, { ttlMs: 3600_000, timeoutMs: 4000 }));
      if (parts.length) return parts;
    }
    if (!anime || !imdb) return [] as SkipPart[];
    const armText = await fetchExternalText(`${ARM}${encodeURIComponent(imdb)}&again=${Math.floor(Date.now() / 86_400_000)}`, { ttlMs: 3600_000, timeoutMs: 4000 });
    if (!armText) return [] as SkipPart[];
    try {
      const tv = (JSON.parse(armText) as Array<Record<string, unknown>>).filter((o) => o.media !== 'OVA' && o.media !== 'SPECIAL');
      const pick = tv.find((o) => Number(o['thetvdb-season'] ?? -1) === season) ?? (tv.length === 1 ? tv[0] : null);
      const mal = pick?.myanimelist ? String(pick.myanimelist) : '';
      return mal ? parseAniSkip(await fetchExternalText(`${ANISKIP}${mal}/${episode}?types=op&types=ed&types=mixed-op&types=mixed-ed&types=recap&episodeLength=0`, { ttlMs: 3600_000, timeoutMs: 4000 })) : [];
    } catch { return []; }
  }
  if (pathname === '/api/sports/events') return getSportsEvents(query.get('country') ?? lsGet('easyplay.country'), query.get('refresh') === '1');
  if (pathname === '/api/subtitles/search') {
    const imdb = (query.get('imdb') ?? '').trim();
    const tmdb = (query.get('tmdb') ?? '').trim();
    const q = (query.get('query') ?? '').trim();
    const rawSeason = query.get('season');
    const rawEp = query.get('episode');
    const season = rawSeason !== null && rawSeason !== '' && Number.isFinite(Number(rawSeason)) ? Number(rawSeason) : undefined;
    const episode = rawEp !== null && rawEp !== '' && Number.isFinite(Number(rawEp)) ? Number(rawEp) : undefined;
    const isSeries = season !== undefined && season >= 0 && episode !== undefined && episode >= 0;
    const s = getSettings();
    const rawLangs = (query.get('languages') || (typeof s.preferredLanguage === 'string' ? s.preferredLanguage : '') || 'en')
      .split(',').map((l) => normalizeSubLang(l)).filter(Boolean);
    const languages = rawLangs.length ? Array.from(new Set(rawLangs)) : ['en'];
    if (!imdb && !tmdb && !q) return [];
    const subOpts = { imdbId: imdb, tmdbId: tmdb, type: (isSeries ? 'series' : 'movie') as 'movie' | 'series', season, episode, query: q, languages };
    const tasks: Array<Promise<SubtitleItem[]>> = [];

    if (/^tt\d{5,10}$/i.test(imdb)) {
      const configured = [...(Array.isArray(s.subtitleAddons) ? (s.subtitleAddons as string[]) : []), ...(typeof s.subtitleAddon === 'string' && s.subtitleAddon.trim() ? [s.subtitleAddon] : [])];
      const bases = [...new Set(configured.map(cleanAddonUrl).filter((u) => /^https?:\/\//i.test(u)))].slice(0, 8);
      if (!bases.length && DEFAULT_SUBTITLE_ADDON) bases.push(cleanAddonUrl(DEFAULT_SUBTITLE_ADDON));
      const subId = isSeries ? `${imdb}:${season}:${episode}` : imdb;
      for (const base of bases) {
        tasks.push((async () => {
          const txt = await fetchExternalText(buildStremioSubUrl(base, isSeries ? 'series' : 'movie', subId), { timeoutMs: 6000, ttlMs: 300_000 });
          if (!txt) return [];
          try { return parseStremioSubResponse(JSON.parse(txt), hostOf(base, 'addon'), languages, 40); } catch { return []; }
        })());
      }
      const sdbUrl = buildSubtitleDbSearchUrl(subOpts);
      if (sdbUrl) {
        tasks.push((async () => {
          const txt = await fetchExternalText(sdbUrl, { timeoutMs: 4500, ttlMs: 300_000 });
          if (!txt) return [];
          try { return parseSubtitleDbResponse(JSON.parse(txt), languages); } catch { return []; }
        })());
      }
    }
    const wyzieUrl = buildWyzieSearchUrl(subOpts);
    if (wyzieUrl && !IS_BYO_SOURCES) {
      tasks.push((async () => {
        const txt = await fetchExternalText(wyzieUrl, { timeoutMs: 4500, ttlMs: 300_000 });
        if (!txt) return [];
        try { return parseWyzieResponse(JSON.parse(txt), languages); } catch { return []; }
      })());
    }
    const subdlKey = typeof s.subdlKey === 'string' ? s.subdlKey.trim() : '';
    if (subdlKey) {
      tasks.push((async () => {
        const txt = await fetchExternalText(buildSubdlSearchUrl(subOpts, subdlKey), { timeoutMs: 5000, ttlMs: 300_000 });
        if (!txt) return [];
        try { return parseSubdlResponse(JSON.parse(txt), languages); } catch { return []; }
      })());
    }
    if (!tasks.length) return [];
    const lists = await Promise.all(tasks);
    const ranked = rankAndDedupeSubtitles(lists, { languages, season, episode, limit: 40 });
    return ranked.filter((it) => Boolean(it.url)).map((it) => ({
      id: `ext:${it.url}`,
      title: it.label,
      language: it.lang,
      url: it.url!,
      provider: it.provider
    }));
  }
  return SA_UNHANDLED;
}
