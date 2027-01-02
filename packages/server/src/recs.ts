import * as fs from 'node:fs';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import type { CatalogTitle } from '@easyplay/core';
import { fetchBuffer, type Dispatcher, type Logger } from './util';
import type { AioService } from './aio';
import { GENRES, languagesForCountry, type CatalogService } from './catalog';

const ARM_IMDB = 'https://arm.haglund.dev/api/v2/imdb?id=';
const ARM_IDS = 'https://arm.haglund.dev/api/v2/ids';
const ANILIST_GRAPHQL = 'https://graphql.anilist.co';
const MAX_RECS = 40;
const POST_TTL_MS = 24 * 3600 * 1000;
let recsTmpSeq = 0;

/** [ISO-2 code, display name, ...lowercase aliases] */
const COUNTRIES: ReadonlyArray<readonly string[]> = [
  ['IN', 'India'], ['US', 'United States', 'usa'], ['GB', 'United Kingdom', 'uk'], ['JP', 'Japan'],
  ['KR', 'South Korea', 'korea'], ['CN', 'China'], ['TW', 'Taiwan'], ['HK', 'Hong Kong'],
  ['FR', 'France'], ['DE', 'Germany'], ['ES', 'Spain'], ['IT', 'Italy'], ['TR', 'Turkey'],
  ['BR', 'Brazil'], ['MX', 'Mexico'], ['AR', 'Argentina'], ['AU', 'Australia'], ['CA', 'Canada'],
  ['ID', 'Indonesia'], ['TH', 'Thailand'], ['VN', 'Vietnam'], ['PH', 'Philippines'], ['PK', 'Pakistan'],
  ['BD', 'Bangladesh'], ['LK', 'Sri Lanka'], ['RU', 'Russia'], ['UA', 'Ukraine'], ['PL', 'Poland'],
  ['NL', 'Netherlands'], ['SE', 'Sweden'], ['NO', 'Norway'], ['DK', 'Denmark'], ['FI', 'Finland'],
  ['EG', 'Egypt'], ['SA', 'Saudi Arabia'], ['AE', 'UAE', 'united arab emirates'], ['IR', 'Iran'],
  ['IL', 'Israel'], ['IE', 'Ireland'], ['NZ', 'New Zealand'], ['MY', 'Malaysia'], ['SG', 'Singapore'],
  ['NP', 'Nepal'], ['CO', 'Colombia'], ['CL', 'Chile'], ['PE', 'Peru'], ['PT', 'Portugal'],
  ['AT', 'Austria'], ['CH', 'Switzerland'], ['BE', 'Belgium'], ['GR', 'Greece'], ['RO', 'Romania'],
  ['HU', 'Hungary'], ['CZ', 'Czechia', 'czech republic'], ['SK', 'Slovakia'], ['BG', 'Bulgaria'],
  ['RS', 'Serbia'], ['HR', 'Croatia']
];

const COUNTRY_NAME_TO_CODE: Record<string, string> = {};
const CODE_TO_COUNTRY_NAME: Record<string, string> = {};
for (const [code, label, ...aliases] of COUNTRIES) {
  CODE_TO_COUNTRY_NAME[code] = label;
  COUNTRY_NAME_TO_CODE[label.toLowerCase()] = code;
  for (const a of aliases) COUNTRY_NAME_TO_CODE[a] = code;
}

export function countryCodeForName(name?: string): string {
  if (!name) return '';
  for (const part of name.split(',')) {
    const clean = part.trim().toLowerCase();
    if (!clean) continue;
    if (/^[a-z]{2}$/.test(clean)) return clean.toUpperCase();
    if (COUNTRY_NAME_TO_CODE[clean]) return COUNTRY_NAME_TO_CODE[clean];
  }
  return '';
}

const yearNum = (y?: string): number => Number(/\d{4}/.exec(String(y ?? ''))?.[0] ?? 0);

/** Weighted multi-list recommendation scorer. */
export function scoreCandidates(
  base: Pick<CatalogTitle, 'id' | 'year'>,
  lists: Array<{ weight: number; items: CatalogTitle[] }>,
  limit = MAX_RECS
): CatalogTitle[] {
  const scores = new Map<string, number>();
  const byId = new Map<string, CatalogTitle>();
  for (const { weight, items } of lists) {
    if (!items.length || weight <= 0) continue;
    for (let i = 0; i < items.length; i++) {
      const t = items[i];
      if (!t.id.startsWith('tt') || t.id === base.id) continue;
      scores.set(t.id, (scores.get(t.id) ?? 0) + weight * (1 - (0.5 * i) / items.length));
      if (!byId.has(t.id)) byId.set(t.id, t);
    }
  }
  const baseYear = yearNum(base.year);
  return [...scores.entries()]
    .map(([id, score]) => {
      const item = byId.get(id)!;
      const itemYear = yearNum(item.year);
      const bonus = baseYear > 0 && itemYear > 0 && Math.abs(itemYear - baseYear) <= 5 ? 0.3 : 0;
      return { item, score: score + bonus };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((r) => r.item);
}

export interface RecRow {
  key: string;
  title: string;
  subtitle: string;
  extra?: string;
  items: CatalogTitle[];
}

export class RecsService {
  private readonly cacheDir: string;

  constructor(
    private readonly catalog: CatalogService,
    private readonly aio: AioService,
    dataDir: string,
    private readonly dispatcher: Dispatcher,
    private readonly log: Logger
  ) {
    this.cacheDir = path.join(dataDir, 'catalog');
    fs.mkdirSync(this.cacheDir, { recursive: true });
  }

  private async postJson(url: string, body: string): Promise<string | null> {
    const file = path.join(
      this.cacheDir,
      'recs-' + crypto.createHash('sha1').update(`${url}#${body}`).digest('hex')
    );
    const readCached = async (): Promise<string | null> => {
      try { return await fs.promises.readFile(file, 'utf8'); }
      catch { return null; }
    };
    try {
      try {
        const st = await fs.promises.stat(file);
        if (Date.now() - st.mtimeMs < POST_TTL_MS) {
          return await fs.promises.readFile(file, 'utf8');
        }
      } catch { /* cache miss */ }
      const res = await fetchBuffer(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body,
        dispatcher: this.dispatcher,
        timeoutMs: 15000
      });
      if (res.status >= 400) return await readCached();
      const text = res.body.toString('utf8');
      const tmp = `${file}.${process.pid}.${++recsTmpSeq}.tmp`;
      try {
        await fs.promises.writeFile(tmp, text);
        await fs.promises.rename(tmp, file);
      } catch {
        await fs.promises.unlink(tmp).catch(() => undefined);
      }
      return text;
    } catch (err) {
      this.log.debug({ err, url }, 'recs POST failed');
      return await readCached();
    }
  }

  async anime(imdb: string): Promise<CatalogTitle[]> {
    if (!imdb.startsWith('tt')) return [];
    try {
      let armText = await this.catalog.fetchCached(`${ARM_IMDB}${encodeURIComponent(imdb)}`, true);
      if (!armText || !armText.trim().startsWith('[{')) {
        armText = await this.catalog.fetchCached(`${ARM_IMDB}${encodeURIComponent(imdb)}&again=${Math.floor(Date.now() / 86_400_000)}`, true);
      }
      if (!armText) return [];
      const entries = JSON.parse(armText) as Array<Record<string, unknown>>;
      const anilistId = Number(entries.find((e) => Number(e.anilist ?? -1) > 0)?.anilist ?? -1);
      if (anilistId <= 0) return [];

      const q = JSON.stringify({
        query: `{Media(id:${anilistId}){recommendations(sort:RATING_DESC,perPage:30){nodes{mediaRecommendation{id format title{english romaji} coverImage{large} startDate{year}}}}}}`
      });
      const gqlText = await this.postJson(ANILIST_GRAPHQL, q);
      if (!gqlText) return [];
      const nodes = (JSON.parse(gqlText)?.data?.Media?.recommendations?.nodes ?? []) as Array<{
        mediaRecommendation?: {
          id?: number;
          format?: string;
          title?: { english?: string | null; romaji?: string | null };
          coverImage?: { large?: string | null };
          startDate?: { year?: number | null };
        };
      }>;
      const media = nodes.map((n) => n.mediaRecommendation).filter((m): m is NonNullable<typeof m> => Boolean(m?.id));
      if (!media.length) return [];

      const idsText = await this.postJson(ARM_IDS, JSON.stringify(media.map((m) => ({ anilist: m.id }))));
      if (!idsText) return [];
      const ids = JSON.parse(idsText) as Array<{ imdb?: string | null } | null>;

      const seen = new Set<string>();
      const out: CatalogTitle[] = [];
      for (let i = 0; i < media.length && i < ids.length && out.length < MAX_RECS; i++) {
        const m = media[i];
        const tt = String(ids[i]?.imdb ?? '');
        const name = String(m.title?.english || m.title?.romaji || '').trim();
        if (!tt.startsWith('tt') || tt === imdb || seen.has(tt) || !name) continue;
        seen.add(tt);
        out.push({
          id: tt, tmdb: '', type: m.format === 'MOVIE' ? 'movie' : 'series', name,
          year: m.startDate?.year ? String(m.startDate.year) : '', released: '', rating: '',
          poster: String(m.coverImage?.large ?? ''), background: '', overview: '', runtime: '',
          genres: '', trailer: '', anime: true, episodes: []
        });
      }
      return out;
    } catch {
      return [];
    }
  }

  async like(type: 'movie' | 'series', imdb: string, country = '', limit = 24): Promise<CatalogTitle[]> {
    if (!imdb.startsWith('tt')) return [];

    const simExtra = await this.aio.similarExtra(type, imdb);
    if (simExtra) {
      const filtered = ((await this.catalog.list(type, simExtra, country)) ?? []).filter((t) => t.id !== imdb && t.poster);
      if (filtered.length) return filtered.slice(0, limit);
    }
    if (await this.catalog.isAnime(imdb)) {
      const a = await this.anime(imdb);
      if (a.length) return a.slice(0, limit);
    }

    const meta = await this.catalog.meta(type, imdb, country);
    if (!meta) return [];

    const langs: string[] = [];
    for (const part of String(meta.country ?? '').split(',')) {
      const cc = countryCodeForName(part);
      if (!cc) continue;
      for (const l of languagesForCountry(cc)) if (!langs.includes(l)) langs.push(l);
    }
    const titleGenres = meta.genres
      .split(' · ')
      .map((g) => GENRES.find((k) => k.toLowerCase() === g.trim().toLowerCase()))
      .filter((g): g is string => Boolean(g))
      .slice(0, 3);

    const [langResults, genreResults] = await Promise.all([
      Promise.allSettled(
        langs.map(async (lang) => {
          const [pop, fresh] = await Promise.all([
            this.catalog.rank(type, `popular:${lang}`),
            this.catalog.rank(type, `new:${lang}`)
          ]);
          return { pop, fresh };
        })
      ),
      Promise.allSettled(titleGenres.map((g) => this.catalog.list(type, `genre=${g}`, country)))
    ]);

    const weighted: Array<{ weight: number; items: CatalogTitle[] }> = [];
    const pairs = langResults.map((r) => (r.status === 'fulfilled' ? r.value : { pop: null, fresh: null }));
    const hit = pairs.find((p) => p.pop?.some((t) => t.id === imdb) || p.fresh?.some((t) => t.id === imdb));
    if (hit) {
      if (hit.pop?.length) weighted.push({ weight: 2.0, items: hit.pop });
      if (hit.fresh?.length) weighted.push({ weight: 1.2, items: hit.fresh });
    } else {
      for (const p of pairs.slice(0, 2)) {
        if (p.pop?.length) weighted.push({ weight: 0.8, items: p.pop });
      }
    }
    const genreWeight = 1.5 / Math.max(1, titleGenres.length);
    for (const r of genreResults) {
      if (r.status === 'fulfilled' && r.value?.length) weighted.push({ weight: genreWeight, items: r.value });
    }
    return scoreCandidates(meta, weighted, limit);
  }

  /** Structured rows for Title page: More like this, primary genre, lead actor, country New. */
  async rows(meta: CatalogTitle, country = ''): Promise<RecRow[]> {
    const type = meta.type;
    const kindLabel = type === 'series' ? 'TV Shows' : 'Movies';
    const primaryGenre = meta.genres
      .split(' · ')
      .map((g) => g.trim())
      .find((g) => GENRES.some((k) => k.toLowerCase() === g.toLowerCase()));
    const leadActor = meta.people?.[0]?.name || meta.cast?.[0] || '';
    const cc = countryCodeForName(meta.country) || (country ? country.toUpperCase() : '');
    const ccLangs = cc ? languagesForCountry(cc) : [];

    const [simSpec, personSpec] = await Promise.all([
      this.aio.similarExtra(type, meta.id),
      leadActor ? this.aio.personExtra('movie', leadActor) : Promise.resolve(null)
    ]);

    const settled = await Promise.allSettled<RecRow | null>([
      this.like(type, meta.id, country, 24).then((items) =>
        items.length
          ? { key: 'similar', title: 'More like this', subtitle: simSpec ? 'Recommended' : kindLabel, ...(simSpec ? { extra: simSpec } : {}), items }
          : null
      ),
      primaryGenre
        ? this.catalog.list(type, `genre=${primaryGenre}`, country).then((list) => {
            const items = (list ?? []).filter((x) => x.id !== meta.id).slice(0, 24);
            return items.length
              ? { key: `genre:${primaryGenre}`, title: primaryGenre, subtitle: kindLabel, extra: `genre=${primaryGenre}`, items }
              : null;
          })
        : Promise.resolve(null),
      leadActor && personSpec
        ? this.catalog.list('movie', personSpec, country).then((list) => {
            const items = (list ?? []).filter((x) => x.id !== meta.id && !/\b(Talk|News)\b/i.test(x.genres)).slice(0, 24);
            return items.length
              ? { key: `person:${leadActor}`, title: leadActor, subtitle: 'Movies', extra: personSpec, items }
              : null;
          })
        : Promise.resolve(null),
      cc && ccLangs.length > 0
        ? this.catalog.list(type, `local=${cc}`, country).then((list) => {
            const items = (list ?? []).filter((x) => x.id !== meta.id).slice(0, 24);
            return items.length
              ? { key: `local:${cc}`, title: kindLabel, subtitle: `New from ${CODE_TO_COUNTRY_NAME[cc] ?? cc}`, extra: `local=${cc}`, items }
              : null;
          })
        : Promise.resolve(null)
    ]);

    return settled
      .map((r) => (r.status === 'fulfilled' ? r.value : null))
      .filter((r): r is RecRow => r !== null);
  }
}
