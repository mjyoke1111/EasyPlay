import type { CatalogTitle } from '@easyplay/core';
import { fetchBuffer, withTimeoutFallback, type Dispatcher } from './util';

const WIKI_UA = 'easyPLAY (https://github.com/mjyoke1111/EasyPlay)';
const SERIES_QIDS = new Set(['Q5398426', 'Q581714', 'Q15416', 'Q1107', 'Q21191270', 'Q63952888', 'Q1259759']);
const STRICT_SERIES_QIDS = new Set(['Q5398426', 'Q581714', 'Q15416', 'Q63952888', 'Q1259759']);
const FILM_QIDS = new Set(['Q11424', 'Q24869', 'Q202866', 'Q24862', 'Q506240']);
const EPISODE_QID = 'Q1983062';
export { rankPersonFallbackTitles } from '@easyplay/core';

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
    ? wikidataPersonQid(dispatcher, name).then((qid) => (qid ? wikidataRawCredits(dispatcher, qid) : []))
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
