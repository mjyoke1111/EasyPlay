import type { CatalogTitle } from '@easyplay/core';
import { fetchBuffer, type Dispatcher } from './util';

const WIKI_UA = 'easyPLAY (https://github.com/mjyoke1111/EasyPlay)';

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

async function wikiJson(dispatcher: Dispatcher, url: string): Promise<Record<string, unknown> | null> {
  try {
    const res = await fetchBuffer(url, { dispatcher, timeoutMs: 9000, headers: { 'user-agent': WIKI_UA } }, 4 * 1024 * 1024);
    return res.status === 200 ? (JSON.parse(res.body.toString('utf8')) as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

async function wikidataPersonQid(dispatcher: Dispatcher, name: string): Promise<string> {
  const url = `https://www.wikidata.org/w/api.php?action=wbsearchentities&search=${encodeURIComponent(name)}&language=en&uselang=en&format=json&limit=6&type=item`;
  const data = await wikiJson(dispatcher, url);
  if (!data || !Array.isArray(data.search)) return '';
  const list = (data.search as Array<{ id?: string; description?: string }>).filter((x) => /^Q\d+$/.test(String(x.id ?? '')));
  if (!list.length) return '';
  const personRe = /actor|actress|film|movie|director|screenwriter|producer|comedian|entertainer|voice|performer|television/i;
  const hit = list.find((x) => personRe.test(String(x.description ?? '')) && !/filmography/i.test(String(x.description ?? ''))) ?? list[0];
  return String(hit?.id ?? '');
}

async function wikidataCredits(
  dispatcher: Dispatcher,
  fetchMetaText: (type: 'movie' | 'series', imdb: string) => Promise<string | null>,
  type: 'movie' | 'series',
  qid: string
): Promise<CatalogTitle[]> {
  const sparql = `SELECT ?film ?filmLabel ?imdb ?date ?instance ?instanceLabel WHERE {
  ?film wdt:P161 wd:${qid} .
  OPTIONAL { ?film wdt:P345 ?imdb. }
  OPTIONAL { ?film wdt:P577 ?date. }
  OPTIONAL { ?film wdt:P31 ?instance. }
  SERVICE wikibase:label { bd:serviceParam wikibase:language "en". }
} LIMIT 500`;
  const data = await wikiJson(dispatcher, `https://query.wikidata.org/sparql?format=json&query=${encodeURIComponent(sparql)}`);
  type Row = { filmLabel?: { value?: string }; imdb?: { value?: string }; date?: { value?: string }; instanceLabel?: { value?: string } };
  const bindings = (data as { results?: { bindings?: Row[] } } | null)?.results?.bindings ?? [];
  if (!bindings.length) return [];

  const map = new Map<string, { imdb: string; label: string; released: string; series: boolean }>();
  for (const r of bindings) {
    const imdb = String(r.imdb?.value ?? '').trim();
    if (!/^tt\d+$/.test(imdb)) continue;
    const instLabel = String(r.instanceLabel?.value ?? '');
    if (/\bepisode\b/i.test(instLabel)) continue;
    const label = String(r.filmLabel?.value ?? '').trim();
    const date = String(r.date?.value ?? '').slice(0, 10);
    let e = map.get(imdb);
    if (!e) { e = { imdb, label: '', released: '', series: false }; map.set(imdb, e); }
    if (label && !/^Q\d+$/.test(label) && !e.label) e.label = label;
    if (date && (!e.released || date < e.released)) e.released = date;
    if (/series|program|soap opera/i.test(instLabel) && !/film/i.test(instLabel)) e.series = true;
  }
  const filtered = [...map.values()].filter((e) => (type === 'series' ? e.series : !e.series));
  const picked = (filtered.length ? filtered : type === 'series' ? [] : [...map.values()])
    .sort((a, b) => (b.released || '').localeCompare(a.released || ''));
  const unlabeled = picked.filter((e) => !e.label).slice(0, 12);
  if (unlabeled.length) {
    await Promise.allSettled(unlabeled.map(async (e) => {
      const txt = await fetchMetaText(e.imdb.startsWith('tt') ? type : 'movie', e.imdb);
      if (!txt) return;
      try {
        const meta = (JSON.parse(txt) as { meta?: Record<string, unknown> }).meta;
        if (meta && typeof meta.name === 'string' && meta.name) e.label = meta.name;
      } catch { /* ignore */ }
    }));
  }
  return picked.filter((e) => e.label).map((e) => ({
    id: e.imdb, tmdb: '', type, name: e.label, year: e.released.slice(0, 4), released: e.released,
    rating: '', poster: '', background: '', overview: '', runtime: '', genres: '', trailer: '', anime: false, episodes: []
  }));
}

async function tvmazePersonCredits(dispatcher: Dispatcher, name: string): Promise<CatalogTitle[]> {
  const sData = await wikiJson(dispatcher, `https://api.tvmaze.com/search/people?q=${encodeURIComponent(name)}`);
  if (!Array.isArray(sData)) return [];
  const pid = (sData as Array<{ person?: { id?: number } }>).find((x) => Number(x.person?.id) > 0)?.person?.id;
  if (!pid) return [];
  const cData = await wikiJson(dispatcher, `https://api.tvmaze.com/people/${pid}/castcredits?embed=show`);
  if (!Array.isArray(cData)) return [];
  const out = new Map<string, CatalogTitle>();
  for (const c of cData as Array<{ _embedded?: { show?: { name?: string; premiered?: string; externals?: { imdb?: string } } } }>) {
    const show = c._embedded?.show;
    const imdb = String(show?.externals?.imdb ?? '');
    if (!show?.name || !/^tt\d+$/.test(imdb) || out.has(imdb)) continue;
    out.set(imdb, {
      id: imdb, tmdb: '', type: 'series', name: show.name,
      year: String(show.premiered ?? '').slice(0, 4), released: String(show.premiered ?? '').slice(0, 10),
      rating: '', poster: '', background: '', overview: '', runtime: '', genres: '', trailer: '', anime: false, episodes: []
    });
  }
  return [...out.values()];
}

export async function fetchPersonCredits(
  dispatcher: Dispatcher,
  fetchMetaText: (type: 'movie' | 'series', imdb: string) => Promise<string | null>,
  type: 'movie' | 'series',
  name: string
): Promise<CatalogTitle[]> {
  const qid = await wikidataPersonQid(dispatcher, name);
  if (qid) {
    const credits = await wikidataCredits(dispatcher, fetchMetaText, type, qid);
    if (credits.length) return credits;
  }
  return type === 'series' ? tvmazePersonCredits(dispatcher, name) : [];
}
