import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { CatalogTitle } from '@easyplay/core';
import { fetchBuffer, withTimeoutFallback, type Dispatcher } from './util';

const WIKI_UA = 'easyPLAY (https://github.com/mjyoke1111/EasyPlay)';
const PERSON_DESC_RE = /actor|actress|film|movie|director|screenwriter|writer|producer|comedian|singer|musician|entertainer|performer|television|voice|celebrity|model|presenter|playwright|filmmaker|animator/i;
const SERIES_QIDS = new Set(['Q5398426', 'Q581714', 'Q15416', 'Q1107', 'Q21191270', 'Q63952888', 'Q1259759']);
const STRICT_SERIES_QIDS = new Set(['Q5398426', 'Q581714', 'Q15416', 'Q63952888', 'Q1259759']);
const FILM_QIDS = new Set(['Q11424', 'Q24869', 'Q202866', 'Q24862', 'Q506240']);
const EPISODE_QID = 'Q1983062';
export { rankPersonFallbackTitles } from '@easyplay/core';

const PHOTO_CACHE_TTL_MS = 7 * 24 * 3600_000;
const PHOTO_MISS_TTL_MS = 10 * 60_000;
const MAX_PHOTO_CACHE = 2048;
const personPhotoCache = new Map<string, { at: number; url: string }>();
const personPhotoInflight = new Map<string, Promise<string>>();
let personDiskDir = '';
let photoWriteTimer: ReturnType<typeof setTimeout> | null = null;
let personTmpSeq = 0;

let activeWikidata = 0;
const wikidataWaiters: Array<() => void> = [];
function withWikidataSlot<T>(fn: () => Promise<T>): Promise<T> {
  const run = (): Promise<T> => {
    activeWikidata += 1;
    return fn().finally(() => {
      activeWikidata = Math.max(0, activeWikidata - 1);
      const next = wikidataWaiters.shift();
      if (next) next();
    });
  };
  if (activeWikidata < 2) return run();
  return new Promise<T>((resolve, reject) => {
    wikidataWaiters.push(() => {
      run().then(resolve, reject);
    });
  });
}

function schedulePhotoDiskWrite(): void {
  if (!personDiskDir || photoWriteTimer) return;
  photoWriteTimer = setTimeout(() => {
    photoWriteTimer = null;
    if (!personDiskDir) return;
    try {
      const now = Date.now();
      const entries: Record<string, { at: number; url: string }> = {};
      for (const [k, v] of personPhotoCache) {
        if (v.url && now - v.at < PHOTO_CACHE_TTL_MS) entries[k] = v;
      }
      const target = path.join(personDiskDir, 'person-photos.json');
      const tmp = `${target}.tmp.${process.pid}.${++personTmpSeq}`;
      fs.writeFileSync(tmp, JSON.stringify(entries), 'utf8');
      fs.renameSync(tmp, target);
    } catch { /* ignore disk persistence errors */ }
  }, 1500);
  photoWriteTimer.unref?.();
}

/** Initialize disk-backed caches for person portraits and raw Wikidata/TVMaze credits. */
export function initPersonDiskCache(cacheDir: string): void {
  if (!cacheDir) return;
  personDiskDir = cacheDir;
  try {
    const file = path.join(cacheDir, 'person-photos.json');
    if (!fs.existsSync(file)) return;
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, { at?: number; url?: string }>;
    const now = Date.now();
    for (const [k, v] of Object.entries(raw ?? {})) {
      if (!v || typeof v.url !== 'string' || !v.url || typeof v.at !== 'number') continue;
      if (now - v.at >= PHOTO_CACHE_TTL_MS) continue;
      const existing = personPhotoCache.get(k);
      if (existing && existing.url && existing.at >= v.at) continue;
      setCachedPhoto(k, v.url, v.at, false);
    }
  } catch { /* ignore corrupt photo cache */ }
}

function personRawFile(name: string): string {
  const hash = crypto.createHash('sha1').update(name.trim().toLowerCase()).digest('hex');
  return path.join(personDiskDir, `person-raw-${hash}.json`);
}

export function readDiskPersonRaw(name: string): RawPersonCreditsResult | undefined {
  if (!personDiskDir || !name.trim()) return undefined;
  try {
    const file = personRawFile(name);
    if (!fs.existsSync(file)) return undefined;
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as { at?: number; raw?: RawPersonCreditsResult };
    if (!parsed || typeof parsed.at !== 'number' || !parsed.raw || !Array.isArray(parsed.raw.items)) return undefined;
    if (Date.now() - parsed.at >= PHOTO_CACHE_TTL_MS) return undefined;
    return parsed.raw;
  } catch {
    return undefined;
  }
}

export function writeDiskPersonRaw(name: string, raw: RawPersonCreditsResult): void {
  if (!personDiskDir || !name.trim() || !raw.items.length) return;
  try {
    const file = personRawFile(name);
    const tmp = `${file}.tmp.${process.pid}.${++personTmpSeq}`;
    fs.writeFileSync(tmp, JSON.stringify({ at: Date.now(), raw }), 'utf8');
    fs.renameSync(tmp, file);
  } catch { /* ignore disk persistence errors */ }
}

function getCachedPhoto(key: string): string | undefined {
  const hit = personPhotoCache.get(key);
  if (!hit) return undefined;
  const maxAge = hit.url ? PHOTO_CACHE_TTL_MS : PHOTO_MISS_TTL_MS;
  if (Date.now() - hit.at >= maxAge) {
    personPhotoCache.delete(key);
    return undefined;
  }
  personPhotoCache.delete(key);
  personPhotoCache.set(key, hit);
  return hit.url;
}

function setCachedPhoto(key: string, url: string, at = Date.now(), persist = true): void {
  if (personPhotoCache.has(key)) personPhotoCache.delete(key);
  while (personPhotoCache.size >= MAX_PHOTO_CACHE) {
    const oldest = personPhotoCache.keys().next().value;
    if (oldest === undefined) break;
    personPhotoCache.delete(oldest);
  }
  personPhotoCache.set(key, { at, url });
  if (persist && url) schedulePhotoDiskWrite();
}

async function fetchOnePersonPhoto(dispatcher: Dispatcher, rawName: string, timeoutMs = 2000): Promise<string> {
  const clean = rawName.trim();
  if (!clean) return '';
  const key = clean.toLowerCase();
  const cached = getCachedPhoto(key);
  if (cached !== undefined) return cached;
  const pending = personPhotoInflight.get(key);
  if (pending) return pending;

  const job = (async (): Promise<string> => {
    const tryWikiSummary = async (titleSlug: string): Promise<{ url: string; disambig: boolean }> => {
      const data = await wikiJson(dispatcher, `https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(titleSlug)}`, timeoutMs);
      if (!data) return { url: '', disambig: false };
      const type = String(data.type ?? '').toLowerCase();
      if (type === 'disambiguation') return { url: '', disambig: true };
      const desc = String(data.description ?? '');
      if (desc && !PERSON_DESC_RE.test(desc)) return { url: '', disambig: false };
      const src = String((data.thumbnail as { source?: unknown } | undefined)?.source ?? '').trim();
      return { url: /^https:\/\//i.test(src) ? src : '', disambig: false };
    };

    const tryTvMaze = async (): Promise<string> => {
      const tvData = await wikiJson(dispatcher, `https://api.tvmaze.com/search/people?q=${encodeURIComponent(clean)}`, timeoutMs);
      if (!Array.isArray(tvData)) return '';
      const people = tvData as Array<{ person?: { name?: string; image?: { medium?: string; original?: string } } }>;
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
    };

    const slug = clean.replace(/\s+/g, '_');
    const wikiP = tryWikiSummary(slug).then(async (wiki) => {
      if (!wiki.url && wiki.disambig) {
        return (await tryWikiSummary(`${slug}_(actor)`)).url;
      }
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
      let graceTimer: ReturnType<typeof setTimeout> | null = null;
      const finish = (val: string): void => {
        if (settled) return;
        settled = true;
        if (graceTimer) clearTimeout(graceTimer);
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
        if (wikiDone) {
          finish(wikiUrl || tvUrl);
        } else if (u && !graceTimer) {
          graceTimer = setTimeout(() => finish(wikiUrl || tvUrl), 120);
          graceTimer.unref?.();
        }
      });
    });

    setCachedPhoto(key, url);
    return url;
  })().finally(() => {
    if (personPhotoInflight.get(key) === job) personPhotoInflight.delete(key);
  });
  personPhotoInflight.set(key, job);
  return job;
}

/** Resolve missing portrait URLs for cast members via keyless Wikipedia & TVMaze lookups. */
export async function resolvePersonPhotos(
  dispatcher: Dispatcher,
  names: string[],
  timeoutMs = 2000
): Promise<Record<string, string>> {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const raw of names) {
    const clean = String(raw ?? '').trim();
    const key = clean.toLowerCase();
    if (!clean || seen.has(key)) continue;
    seen.add(key);
    unique.push(clean);
    if (unique.length >= 12) break;
  }
  const out: Record<string, string> = {};
  if (!unique.length) return out;
  let cursor = 0;
  const workerCount = Math.min(8, unique.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < unique.length) {
        const name = unique[cursor++];
        const url = await withTimeoutFallback(fetchOnePersonPhoto(dispatcher, name, timeoutMs), timeoutMs + 400, '');
        if (url) out[name] = url;
      }
    })
  );
  return out;
}

/** Merge two filmography lists preserving order and rich metadata fields across both. */
export function mergePersonCreditsLists(primary: CatalogTitle[], secondary: CatalogTitle[], limit = 60): CatalogTitle[] {
  const byId = new Map<string, CatalogTitle>();
  const order: string[] = [];
  const ingest = (item: CatalogTitle): void => {
    if (!item?.id || !item.name) return;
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
  for (const item of primary) ingest(item);
  for (const item of secondary) ingest(item);
  return order.slice(0, limit).map((id) => byId.get(id)!);
}

export interface RawPersonCredit {
  imdb: string;
  label: string;
  released: string;
  series: boolean;
}

export interface RawPersonCreditsResult {
  wikidataDone: boolean;
  tvmazeDone: boolean;
  items: RawPersonCredit[];
}

export function extractPeopleFromAppExtras(metaObj: Record<string, unknown>, trimFields = false): CatalogTitle['people'] {
  const extras = (metaObj.app_extras ?? {}) as { cast?: Array<Record<string, unknown>> };
  if (!Array.isArray(extras.cast) || !extras.cast.length) return undefined;
  const norm = (v: unknown): string => {
    const s = String(v ?? '');
    return trimFields ? s.trim() : s;
  };
  const out = extras.cast
    .slice(0, 20)
    .map((p) => ({
      name: norm(p.name),
      character: p.character ? norm(p.character) : undefined,
      photo: p.photo ? norm(p.photo) : undefined
    }))
    .filter((p) => p.name);
  return out.length ? out : undefined;
}

async function wikiJson(dispatcher: Dispatcher, url: string, timeoutMs = 9500): Promise<Record<string, unknown> | null> {
  try {
    const res = await fetchBuffer(
      url,
      { dispatcher, timeoutMs, headers: { 'user-agent': WIKI_UA, accept: 'application/sparql-results+json, application/json' } },
      4 * 1024 * 1024
    );
    return res.status === 200 ? (JSON.parse(res.body.toString('utf8')) as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

async function wikidataPersonQid(dispatcher: Dispatcher, name: string): Promise<string> {
  const url = `https://www.wikidata.org/w/api.php?action=wbsearchentities&search=${encodeURIComponent(name)}&language=en&uselang=en&format=json&limit=6&type=item`;
  const data = await wikiJson(dispatcher, url, 7500);
  if (!data || !Array.isArray(data.search)) return '';
  const list = (data.search as Array<{ id?: string; description?: string }>).filter((x) => /^Q\d+$/.test(String(x.id ?? '')));
  if (!list.length) return '';
  const personRe = /actor|actress|film|movie|director|screenwriter|producer|comedian|entertainer|voice|performer|television/i;
  const hit = list.find((x) => personRe.test(String(x.description ?? '')) && !/filmography/i.test(String(x.description ?? ''))) ?? list[0];
  return String(hit?.id ?? '');
}

async function wikidataRawCredits(dispatcher: Dispatcher, qid: string): Promise<RawPersonCredit[]> {
  const sparql = `SELECT ?film ?label ?imdb ?date ?inst WHERE {
  { ?film wdt:P161 wd:${qid} . } UNION { ?film wdt:P725 wd:${qid} . }
  ?film wdt:P345 ?imdb .
  OPTIONAL { ?film rdfs:label ?label . FILTER(LANG(?label) = "en") }
  OPTIONAL { ?film wdt:P577 ?date . }
  OPTIONAL { ?film wdt:P31 ?inst . }
} LIMIT 300`;
  const data = await wikiJson(dispatcher, `https://query.wikidata.org/sparql?format=json&query=${encodeURIComponent(sparql)}`, 9500);
  type Row = { label?: { value?: string }; imdb?: { value?: string }; date?: { value?: string }; inst?: { value?: string } };
  const bindings = (data as { results?: { bindings?: Row[] } } | null)?.results?.bindings ?? [];
  if (!bindings.length) return [];

  const map = new Map<string, { imdb: string; label: string; released: string; series: boolean; strictSeries: boolean; film: boolean; episode: boolean }>();
  for (const r of bindings) {
    const imdb = String(r.imdb?.value ?? '').trim();
    if (!/^tt\d+$/.test(imdb)) continue;
    const instUri = String(r.inst?.value ?? '');
    const instQid = instUri.slice(instUri.lastIndexOf('/') + 1);
    const label = String(r.label?.value ?? '').trim();
    const date = String(r.date?.value ?? '').slice(0, 10);
    let e = map.get(imdb);
    if (!e) {
      e = { imdb, label: '', released: '', series: false, strictSeries: false, film: false, episode: false };
      map.set(imdb, e);
    }
    if (label && !/^Q\d+$/.test(label) && !e.label) e.label = label;
    if (date && (!e.released || date < e.released)) e.released = date;
    if (instQid === EPISODE_QID) e.episode = true;
    if (SERIES_QIDS.has(instQid)) e.series = true;
    if (STRICT_SERIES_QIDS.has(instQid)) e.strictSeries = true;
    if (FILM_QIDS.has(instQid)) e.film = true;
  }

  const out: RawPersonCredit[] = [];
  for (const e of map.values()) {
    if (e.episode && !e.strictSeries && !e.film) continue;
    out.push({
      imdb: e.imdb,
      label: e.label,
      released: e.released,
      series: e.strictSeries || (e.series && !e.film)
    });
  }
  return out;
}

async function tvmazePersonCredits(dispatcher: Dispatcher, name: string): Promise<RawPersonCredit[]> {
  return withTimeoutFallback((async (): Promise<RawPersonCredit[]> => {
    const sData = await wikiJson(dispatcher, `https://api.tvmaze.com/search/people?q=${encodeURIComponent(name)}`, 3500);
    if (!Array.isArray(sData)) return [];
    const norm = name.trim().toLowerCase();
    const people = sData as Array<{ person?: { id?: number; name?: string } }>;
    const pid = (people.find((x) => x.person?.name?.trim().toLowerCase() === norm && Number(x.person?.id) > 0)
      ?? people.find((x) => Number(x.person?.id) > 0))?.person?.id;
    if (!pid) return [];
    const cData = await wikiJson(dispatcher, `https://api.tvmaze.com/people/${pid}/castcredits?embed=show`, 3500);
    if (!Array.isArray(cData)) return [];
    const out = new Map<string, RawPersonCredit>();
    for (const c of cData as Array<{ _embedded?: { show?: { name?: string; premiered?: string; externals?: { imdb?: string } } } }>) {
      const show = c._embedded?.show;
      const imdb = String(show?.externals?.imdb ?? '').trim();
      if (!show?.name || !/^tt\d+$/.test(imdb) || out.has(imdb)) continue;
      out.set(imdb, {
        imdb,
        label: show.name,
        released: String(show.premiered ?? '').slice(0, 10),
        series: true
      });
    }
    return [...out.values()];
  })(), 5500, []);
}

export async function fetchRawPersonCredits(
  dispatcher: Dispatcher,
  type: 'movie' | 'series',
  name: string,
  prev?: RawPersonCreditsResult
): Promise<RawPersonCreditsResult> {
  const needWikidata = !prev?.wikidataDone;
  const needTvMaze = type === 'series' && !prev?.tvmazeDone;
  if (!needWikidata && !needTvMaze && prev) return prev;

  const wikiPromise = needWikidata
    ? withWikidataSlot(() => wikidataPersonQid(dispatcher, name).then((qid) => (qid ? wikidataRawCredits(dispatcher, qid) : [])))
    : Promise.resolve<RawPersonCredit[]>([]);
  const tvPromise = needTvMaze
    ? tvmazePersonCredits(dispatcher, name)
    : Promise.resolve<RawPersonCredit[]>([]);

  const [wikiRes, tvRes] = await Promise.allSettled([wikiPromise, tvPromise]);
  const merged = new Map<string, RawPersonCredit>();
  for (const item of prev?.items ?? []) merged.set(item.imdb, { ...item });

  const mergeList = (items: RawPersonCredit[], forceSeries = false): void => {
    for (const item of items) {
      const cur = merged.get(item.imdb);
      if (!cur) {
        merged.set(item.imdb, { ...item, series: forceSeries || item.series });
      } else {
        if (!cur.label && item.label) cur.label = item.label;
        if (item.released && (!cur.released || item.released < cur.released)) cur.released = item.released;
        if (forceSeries || item.series) cur.series = true;
      }
    }
  };

  if (wikiRes.status === 'fulfilled') mergeList(wikiRes.value);
  if (tvRes.status === 'fulfilled') mergeList(tvRes.value, true);

  return {
    wikidataDone: Boolean(prev?.wikidataDone || (wikiRes.status === 'fulfilled' && wikiRes.value.length > 0)),
    tvmazeDone: Boolean(prev?.tvmazeDone || (needTvMaze && tvRes.status === 'fulfilled' && tvRes.value.length > 0)),
    items: [...merged.values()]
  };
}

export function buildPersonCatalogTitles(type: 'movie' | 'series', raw: RawPersonCredit[], skip = 0): CatalogTitle[] {
  const filtered = raw
    .filter((e) => (type === 'series' ? e.series : !e.series))
    .sort((a, b) => (b.released || '').localeCompare(a.released || ''));
  return filtered.slice(skip, skip + 60).map((e) => ({
    id: e.imdb,
    tmdb: '',
    type,
    name: e.label,
    year: e.released.slice(0, 4),
    released: e.released,
    rating: '',
    poster: `https://images.metahub.space/poster/medium/${e.imdb}/img`,
    background: `https://images.metahub.space/background/medium/${e.imdb}/img`,
    overview: '',
    runtime: '',
    genres: '',
    trailer: '',
    anime: false,
    episodes: []
  }));
}

export async function fetchPersonCredits(
  dispatcher: Dispatcher,
  fetchMetaText: (type: 'movie' | 'series', imdb: string) => Promise<string | null>,
  type: 'movie' | 'series',
  name: string,
  skip = 0
): Promise<CatalogTitle[]> {
  const raw = await fetchRawPersonCredits(dispatcher, type, name);
  const page = buildPersonCatalogTitles(type, raw.items, skip);
  const unlabeled = page.filter((t) => !t.name).slice(0, 6);
  if (unlabeled.length) {
    await Promise.allSettled(unlabeled.map(async (item) => {
      const txt = await withTimeoutFallback(fetchMetaText(type, item.id), 1800, null);
      if (!txt) return;
      try {
        const meta = (JSON.parse(txt) as { meta?: Record<string, unknown> }).meta;
        if (meta && typeof meta.name === 'string' && meta.name) item.name = meta.name;
      } catch { /* ignore */ }
    }));
  }
  return page.filter((t) => t.name);
}
