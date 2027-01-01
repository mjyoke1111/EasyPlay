import test from 'node:test';
import assert from 'node:assert/strict';
import { memTextCache } from '../src/standalone/store';

type Entry = { id: string; name: string; released: string; type: string };

function metaPage<T>(list: T[]): string {
  return JSON.stringify({ metas: list });
}

function installHarness(fetchImpl: (url: string) => Response | Promise<Response>) {
  const prevWinDesc = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const prevFetchDesc = Object.getOwnPropertyDescriptor(globalThis, 'fetch');
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { setTimeout, clearTimeout }
  });
  Object.defineProperty(globalThis, 'fetch', {
    configurable: true,
    value: async (input: RequestInfo | URL) => fetchImpl(String(input))
  });
  memTextCache.clear();
  return () => {
    if (prevFetchDesc) Object.defineProperty(globalThis, 'fetch', prevFetchDesc);
    else delete (globalThis as Record<string, unknown>).fetch;
    if (prevWinDesc) Object.defineProperty(globalThis, 'window', prevWinDesc);
    else delete (globalThis as Record<string, unknown>).window;
  };
}

const deps = { getSportsChannelsList: async () => ({ channels: [] }) };

test('standalone New catalog answers every raw skip from one finite list (no empty page after the seed)', async () => {
  const now = Date.now();
  const day = (offset: number): string => new Date(now - offset * 86_400_000).toISOString().slice(0, 10);
  const yr = new Date().getFullYear();
  const yearData: Record<string, Entry[]> = {};
  for (const y of [yr, yr - 1]) {
    yearData[`${y}|0`] = Array.from({ length: 50 }, (_, i) => ({ id: `tt1${y % 100}${String(i).padStart(3, '0')}`, name: `Fresh ${y} A${i}`, released: day((y === yr ? 0 : 40) + i), type: 'movie' }));
    yearData[`${y}|50`] = Array.from({ length: 30 }, (_, i) => ({ id: `tt2${y % 100}${String(i).padStart(3, '0')}`, name: `Fresh ${y} B${i}`, released: day((y === yr ? 0 : 40) + 50 + i), type: 'movie' }));
  }
  let fetches = 0;
  const restore = installHarness((url) => {
    const m = /year\/genre=(\d{4})(?:&skip=(\d+))?/.exec(url);
    if (m) {
      fetches += 1;
      const key = `${m[1]}|${m[2] ? Number(m[2]) : 0}`;
      return new Response(metaPage(yearData[key] ?? []), { status: 200 });
    }
    return new Response('', { status: 404 });
  });
  try {
    const { handleCatalogRoutes } = await import('../src/standalone/catalog');
    const p0 = await handleCatalogRoutes('/api/catalog/movie/list', 'GET', new URLSearchParams('extra=new'), {}, deps) as Array<{ id: string }>;
    assert.equal(p0.length, 50, 'first page is 50');
    const fetchesAfterWarm = fetches;

    // The UI seeded 24 rows and resumes at raw offset 24.
    const p1 = await handleCatalogRoutes('/api/catalog/movie/list', 'GET', new URLSearchParams('extra=new&skip=24'), {}, deps) as Array<{ id: string }>;
    assert.equal(p1.length, 50, 'skip=24 is not treated as the end');
    assert.equal(p1[0].id, p0[24].id, 'resume is contiguous with the 24-row seed');
    assert.equal(fetches, fetchesAfterWarm, 'resumed pages reuse the cached finite list');

    const tail = await handleCatalogRoutes('/api/catalog/movie/list', 'GET', new URLSearchParams('extra=new&skip=130'), {}, deps) as Array<{ id: string }>;
    assert.ok(tail.length > 0, 'tail page present (list longer than 150 rows)');

    const beyond = await handleCatalogRoutes('/api/catalog/movie/list', 'GET', new URLSearchParams('extra=new&skip=9999'), {}, deps) as Array<{ id: string }>;
    assert.deepEqual(beyond, [], 'finite end after the list is exhausted');
  } finally {
    restore();
  }
});

test('standalone rated catalog: skip pages never overlap or gap', async () => {
  const all: Entry[] = Array.from({ length: 120 }, (_, i) => ({
    id: `tt55${String(i).padStart(4, '0')}`,
    name: `Rated ${i}`,
    released: '2020-01-01',
    type: 'movie'
  }));
  const ratings: Record<string, number> = {};
  all.forEach((entry, i) => { ratings[entry.id] = 9 - (i % 10) * 0.1; });
  const score = (id: string): number => ratings[id] ?? 0;
  const json = (list: Entry[]): Response => new Response(JSON.stringify({
    metas: list.map((e) => ({ ...e, imdbRating: String(score(e.id)) }))
  }), { status: 200 });

  const restore = installHarness((url) => {
    if (url.includes('/catalog/movie/imdbRating/skip=50.json')) return json(all.slice(50, 100));
    if (url.includes('/catalog/movie/imdbRating.json')) return json(all.slice(0, 50));
    if (url.includes('/catalog/movie/top.json')) return json([]);
    return new Response('', { status: 404 });
  });
  try {
    const { handleCatalogRoutes } = await import('../src/standalone/catalog');
    const page = async (skip: number): Promise<Array<{ id: string }>> =>
      await handleCatalogRoutes('/api/catalog/movie/list', 'GET', new URLSearchParams(`extra=rated&skip=${skip}`), {}, deps) as Array<{ id: string }>;
    const p0 = await page(0);
    const p50 = await page(50);
    const p100 = await page(100);
    assert.equal(p0.length, 50);
    const allIds = new Set([...p0, ...p50, ...p100].map((x) => x.id));
    const total = p0.length + p50.length + p100.length;
    assert.equal(allIds.size, total, 'pages are disjoint (no overlap)');
    assert.equal(total, 100, 'the fixture exposes 100 rated rows from two upstream pages');
    // No duplicate at the page boundary
    assert.notEqual(p50[0].id, p0[49].id);
    // Resume at 24 must line up with page 0
    const resumed = await page(24);
    assert.equal(resumed[0].id, p0[24].id, 'raw skip 24 resumes the same merged sorted list');
  } finally {
    restore();
  }
});

test('standalone Kitsu paging: a failed window is retryable, not a cached empty end', async () => {
  let failSecond = true;
  const window = (skip: number): Response => new Response(JSON.stringify({
    metas: Array.from({ length: 20 }, (_, i) => ({
      id: `k${skip + i}`,
      imdb_id: `tt${10 + skip + i}`,
      name: `Anime ${skip + i}`,
      releaseInfo: '2015',
      type: 'series'
    }))
  }), { status: 200 });

  const restore = installHarness((url) => {
    if (!url.includes('anime-kitsu.strem.fun/catalog/anime/kitsu-anime-trending')) return new Response('', { status: 404 });
    const m = /skip=(\d+)/.exec(url);
    if (!m) return window(0);
    if (failSecond) return new Response('', { status: 503 });
    return window(Number(m[1]));
  });
  try {
    const { handleCatalogRoutes } = await import('../src/standalone/catalog');
    const first = await handleCatalogRoutes('/api/catalog/anime/list', 'GET', new URLSearchParams('extra=trending'), {}, deps) as Array<{ id: string }>;
    assert.equal(first.length, 20, 'first window delivered');
    let threw = false;
    try {
      await handleCatalogRoutes('/api/catalog/anime/list', 'GET', new URLSearchParams('extra=trending&skip=20'), {}, deps);
    } catch {
      threw = true;
    }
    assert.equal(threw, true, 'a failed second window throws so the caller can retry');
    failSecond = false;
    const recovered = await handleCatalogRoutes('/api/catalog/anime/list', 'GET', new URLSearchParams('extra=trending&skip=20'), {}, deps) as Array<{ id: string }>;
    // want = skip + 50 = 70 rows, so the recovered call pumps on to that target.
    assert.ok(recovered.length >= 20, 'after recovery the next window is delivered');
    assert.equal(recovered[0].id, 'tt30', 'cursor continued at raw 20 (imdb 10+20)');
    assert.equal(recovered[1].id, 'tt31', 'second row continues contiguously');
  } finally {
    restore();
  }
});

test('standalone combined search returns the full deduplicated list (no 500 cap)', async () => {
  const movies = Array.from({ length: 600 }, (_, i) => ({
    id: `tt${String(i).padStart(7, '0')}`,
    name: `Result ${i}`,
    releaseInfo: '2020',
    type: 'movie'
  }));
  // Duplicates must be removed from the merged list.
  const withDupes = [...movies, ...movies.slice(0, 5)];
  const restore = installHarness((url) => {
    if (url.includes('/catalog/movie/top/search=')) return new Response(metaPage(withDupes), { status: 200 });
    if (url.includes('/catalog/series/top/search=')) return new Response(metaPage([]), { status: 200 });
    if (url.includes('anime-kitsu.strem.fun/catalog/anime/')) return new Response(metaPage([]), { status: 200 });
    return new Response('', { status: 404 });
  });
  try {
    const { handleCatalogRoutes } = await import('../src/standalone/catalog');
    const search = async (skip?: number): Promise<Array<{ id: string }>> =>
      await handleCatalogRoutes(
        '/api/catalog/search',
        'GET',
        new URLSearchParams(`q=result${skip === undefined ? '' : `&skip=${skip}`}`),
        {},
        deps
      ) as Array<{ id: string }>;
    const full = await search();
    assert.equal(full.length, 600, 'full merged list is returned without a 500 cap');
    assert.equal(new Set(full.map((x) => x.id)).size, 600, 'merged list is deduplicated');
    const explicitZero = await search(0);
    assert.equal(explicitZero.length, 600, 'skip=0 also returns the full list');
    const sliced = await search(550);
    assert.equal(sliced.length, 50, 'skip>0 keeps the legacy 50-row slice');
    assert.equal(sliced[0].id, full[550].id, 'slice starts at the requested offset');
  } finally {
    restore();
  }
});

test('standalone Kitsu sparse budget: empty pass throws, next call resumes the raw cursor', async () => {
  const yr = new Date().getFullYear();
  const window = (skip: number, year: string): Response => new Response(metaPage(Array.from({ length: 20 }, (_, i) => {
    const id = skip + i;
    return {
      id: `tt${id}`,
      imdb_id: `tt${id}`,
      name: `Anime ${id}`,
      releaseInfo: year,
      type: 'series'
    };
  })), { status: 200 });
  let fetches = 0;
  const restore = installHarness((url) => {
    if (!url.includes('anime-kitsu.strem.fun/catalog/anime/kitsu-anime-airing')) return new Response('', { status: 404 });
    fetches += 1;
    const m = /skip=(\d+)/.exec(url);
    const skip = m ? Number(m[1]) : 0;
    // The first 40 windows (0..780) are sparse: every row is filtered out by fromYear.
    return skip < 800 ? window(skip, '2000') : window(skip, String(yr));
  });
  try {
    const { handleCatalogRoutes } = await import('../src/standalone/catalog');
    const page = async (): Promise<Array<{ id: string }>> =>
      await handleCatalogRoutes('/api/catalog/anime/list', 'GET', new URLSearchParams('extra=new'), {}, deps) as Array<{ id: string }>;
    let threw = false;
    try {
      await page();
    } catch {
      threw = true;
    }
    assert.equal(threw, true, 'budget-limited empty pass throws a retryable error instead of EOF');
    assert.equal(fetches, 40, 'one pass stops at the 40-window budget');

    const recovered = await page();
    assert.equal(recovered.length, 50, 'retry resumes from raw offset 800 and fills the page');
    assert.equal(recovered[0].id, 'tt800', 'the raw cursor was preserved, not restarted');
    assert.equal(recovered[1].id, 'tt801', 'rows continue contiguously');
    assert.equal(fetches, 43, 'retry fetched the next windows from skip=800');
  } finally {
    restore();
  }
});

test('standalone language pages, Top rated and genre filters keep their pages distinct', async () => {
  const TOTAL = 200;
  const make = (i: number): Record<string, unknown> => ({
    id: `tmdb:${9000 + i}`,
    name: `Language ${i}`,
    releaseInfo: `${2000 + (i % 20)}`,
    imdbRating: (10 - i / 100).toFixed(2),
    genres: i % 2 === 0 ? ['Action'] : ['Comedy'],
    poster: 'https://img.example/p.jpg',
    links: [{ url: `https://www.imdb.com/title/tt${700000 + i}` }]
  });
  const all = Array.from({ length: TOTAL }, (_, i) => make(i));
  const restore = installHarness((url) => {
    const clean = decodeURIComponent(url);
    if (!clean.includes('/catalog/movie/tmdb.language/')) return new Response('', { status: 404 });
    const skipMatch = /(?:^|&)skip=(\d+)/.exec(clean);
    const skip = Number(skipMatch?.[1] ?? 0);
    const page = all.slice(skip, skip + 20);
    return new Response(JSON.stringify({ metas: page }), { status: 200 });
  });
  try {
    const { handleCatalogRoutes } = await import('../src/standalone/catalog');
    const list = async (extra: string, skip = 0): Promise<Array<{ id: string; genres?: string }>> =>
      await handleCatalogRoutes('/api/catalog/movie/list', 'GET', new URLSearchParams({ extra, skip: String(skip) }), {}, deps) as Array<{ id: string; genres?: string }>;

    const p0 = await list('lang:TestLangAll');
    const p20 = await list('lang:TestLangAll', 20);
    assert.equal(p0.length, 20);
    assert.equal(p20.length, 20);
    assert.notEqual(p20[0].id, p0[0].id, 'language All advances by the served page cursor');

    const rated0 = await list('lang:TestLangRated&sort=rated');
    const rated50 = await list('lang:TestLangRated&sort=rated', 50);
    assert.equal(rated0.length, 50);
    assert.equal(rated50.length, 50);
    assert.equal(rated0[0].id, 'tt700000', 'Top rated sorts the language pool by rating');
    assert.equal(rated50[0].id, 'tt700050', 'Top rated cursor does not repeat page one');
    assert.equal(new Set([...rated0, ...rated50].map((x) => x.id)).size, 100, 'Top rated pages are disjoint');

    const action0 = await list('lang:TestLangAction&genre=Action');
    assert.equal(action0.length, 50);
    assert.ok(action0.every((x) => String(x.genres).includes('Action')), 'language genre filter keeps only that genre');
  } finally {
    restore();
  }
});

test('standalone language+genre+sort pages compose globally and survive empty filtered leading pages', async () => {
  const TOTAL = 200;
  const make = (i: number): Record<string, unknown> => {
    const year = 1985 + (i % 35);
    const y = String(year);
    return {
      id: `tmdb:${12000 + i}`,
      name: `Compose ${i}`,
      releaseInfo: y,
      imdbRating: (10 - (i % 97) / 10).toFixed(2),
      // No Action title in the first 60 rows: page 1-3 of the raw source are filtered out.
      genres: i >= 60 && i % 2 === 0 ? ['Action'] : ['Comedy'],
      poster: 'https://img.example/p.jpg',
      links: [{ url: `https://www.imdb.com/title/tt${800000 + i}` }]
    };
  };
  const all = Array.from({ length: TOTAL }, (_, i) => make(i));
  const restore = installHarness((url) => {
    const clean = decodeURIComponent(url);
    if (!clean.includes('/catalog/movie/tmdb.language/')) return new Response('', { status: 404 });
    const m = /(?:^|&)skip=(\d+)/.exec(clean);
    const skip = Number(m?.[1] ?? 0);
    return new Response(JSON.stringify({ metas: all.slice(skip, skip + 20) }), { status: 200 });
  });
  try {
    const { handleCatalogRoutes } = await import('../src/standalone/catalog');
    const list = async (extra: string, skip = 0): Promise<Array<{ id: string; genres?: string; rating?: string; released?: string; year?: string }>> =>
      await handleCatalogRoutes('/api/catalog/movie/list', 'GET', new URLSearchParams({ extra, skip: String(skip) }), {}, deps) as Array<{ id: string; genres?: string; rating?: string; released?: string; year?: string }>;

    const rated0 = await list('lang:ComposeLang&genre=Action&sort=rated');
    const rated50 = await list('lang:ComposeLang&genre=Action&sort=rated', 50);
    const rated24 = await list('lang:ComposeLang&genre=Action&sort=rated', 24);
    assert.equal(rated0.length, 50, 'genre filter skips filtered leading pages instead of ending');
    assert.equal(rated50.length, 20, '70 Action titles in the 200-row pool');
    assert.ok(rated0.every((x) => String(x.genres).includes('Action')), 'only Action rows survive');
    assert.ok(rated50.every((x) => String(x.genres).includes('Action')));
    const ratedNums = [...rated0, ...rated50].map((x) => Number(x.rating));
    for (let i = 1; i < ratedNums.length; i += 1) assert.ok(ratedNums[i - 1] >= ratedNums[i], 'rated sort is global across pages');
    assert.equal(new Set([...rated0, ...rated50].map((x) => x.id)).size, 70, 'rated pages are disjoint');
    assert.equal(rated24[0].id, rated0[24].id, 'skip 24 resumes the same filtered+sorted list');
    assert.notEqual(rated50[0].id, rated0[49].id, 'no overlap at the page boundary');

    const new0 = await list('lang:ComposeLang&genre=Action&sort=new');
    const new50 = await list('lang:ComposeLang&genre=Action&sort=new', 50);
    assert.equal(new0.length, 50);
    assert.equal(new50.length, 20);
    assert.ok(new0.every((x) => String(x.genres).includes('Action')));
    const released = [...new0, ...new50].map((x) => String(x.released));
    for (let i = 1; i < released.length; i += 1) assert.ok(released[i - 1] >= released[i], 'new sort is global across pages');
    assert.equal(new Set([...new0, ...new50].map((x) => x.id)).size, 70, 'new pages are disjoint');

    const classics0 = await list('lang:ComposeLang&genre=Action&sort=classics');
    assert.ok(classics0.length > 0, 'classics+genre list is not empty');
    assert.ok(classics0.every((x) => String(x.genres).includes('Action')), 'classics keeps the genre filter');
    assert.ok(classics0.every((x) => Number(String(x.released).slice(0, 4)) <= 2000), 'classics filters years past 2000');
    const classicsNums = classics0.map((x) => Number(x.rating));
    for (let i = 1; i < classicsNums.length; i += 1) assert.ok(classicsNums[i - 1] >= classicsNums[i], 'classics sort is rating-sorted');
    const classicsEnd = await list('lang:ComposeLang&genre=Action&sort=classics', 500);
    assert.deepEqual(classicsEnd, [], 'finite classics+genre pool reports a true end');

    const plainNew0 = await list('lang:ComposeNewOnly&sort=new');
    const plainNew50 = await list('lang:ComposeNewOnly&sort=new', 50);
    assert.equal(plainNew0.length, 50, 'language sort=new is globally pooled, not a 20-row single page');
    assert.equal(new Set([...plainNew0, ...plainNew50].map((x) => x.id)).size, 100);
  } finally {
    restore();
  }
});

test('standalone genre-only pages advance by raw skip without overlap or gap', async () => {
  const all: Entry[] = Array.from({ length: 120 }, (_, i) => ({
    id: `tt77${String(i).padStart(4, '0')}`,
    name: `Genre ${i}`,
    released: '2020-01-01',
    type: 'movie'
  }));
  const requested: string[] = [];
  const restore = installHarness((url) => {
    const clean = decodeURIComponent(url);
    if (!clean.includes('/catalog/movie/top/genre=Action')) return new Response('', { status: 404 });
    requested.push(clean);
    const m = /(?:^|&)skip=(\d+)/.exec(clean);
    const skip = Number(m?.[1] ?? 0);
    return new Response(metaPage(all.slice(skip, skip + 50)), { status: 200 });
  });
  try {
    const { handleCatalogRoutes } = await import('../src/standalone/catalog');
    const list = async (skip = 0): Promise<Array<{ id: string }>> =>
      await handleCatalogRoutes('/api/catalog/movie/list', 'GET', new URLSearchParams(`extra=genre=Action&skip=${skip}`), {}, deps) as Array<{ id: string }>;
    const p0 = await list(0);
    const p24 = await list(24);
    const p50 = await list(50);
    assert.equal(p0.length, 50);
    assert.equal(p24[0].id, p0[24].id, 'resume at raw 24 lines up with page 1');
    assert.equal(p50[0].id, all[50].id, 'page two starts at raw 50');
    assert.equal(new Set([...p0, ...p50].map((x) => x.id)).size, 100, 'pages are disjoint');
    assert.ok(requested.some((u) => /genre=Action&skip=50/.test(u)), 'the raw skip is passed to the genre source');
    const beyond = await list(999);
    assert.deepEqual(beyond, [], 'finite genre source returns a true end');
  } finally {
    restore();
  }
});

test('standalone brand=kidstitles/movie serves windows beyond 100 and ends cleanly', async () => {
  const page = (n: number, size: number): Array<Record<string, unknown>> => Array.from({ length: size }, (_, i) => ({
    id: `tt${n}${String(i).padStart(4, '0')}`,
    name: `Brand ${n}-${i}`,
    type: 'movie',
    year: '2010'
  }));
  const pages: Record<number, Array<Record<string, unknown>>> = { 1: page(1, 100), 2: page(2, 100), 3: page(3, 30) };
  const restore = installHarness((url) => {
    const m = /\/brands\/kidstitles\/movie-(\d+)\.json/.exec(url);
    if (!m) return new Response('', { status: 404 });
    const n = Number(m[1]);
    if (!pages[n]) return new Response('', { status: 404 });
    return new Response(JSON.stringify(pages[n]), { status: 200 });
  });
  try {
    const { handleCatalogRoutes } = await import('../src/standalone/catalog');
    const list = async (skip: number): Promise<Array<{ id: string }>> =>
      await handleCatalogRoutes('/api/catalog/movie/list', 'GET', new URLSearchParams(`extra=brand=kidstitles/movie&skip=${skip}`), {}, deps) as Array<{ id: string }>;
    const p0 = await list(0);
    const p100 = await list(100);
    const p150 = await list(150);
    const p200 = await list(200);
    assert.equal(p0.length, 100, 'window 1');
    assert.equal(p100.length, 100, 'window 2 beyond the 100-row boundary');
    assert.equal(p150.length, 50, 'intra-window raw cursor slices window 2');
    assert.equal(p150[0].id, p100[50].id, 'skip 150 resumes within window 2');
    assert.equal(p200.length, 30, 'short final window is the true end');
    assert.equal(new Set([...p0, ...p100, ...p200].map((x) => x.id)).size, 230, 'keys never overlap across windows');
    const beyond = await list(999);
    assert.deepEqual(beyond, [], 'missing later window ends the feed');
  } finally {
    restore();
  }
});

test('standalone animegenre+sort pages by raw cursor and skip filtered leading windows', async () => {
  const yr = new Date().getFullYear();
  const makeWindow = (base: number, year: string, count = 20): Array<Record<string, unknown>> => Array.from({ length: count }, (_, i) => ({
    id: `k${base + i}`,
    imdb_id: `tt${base + i}`,
    name: `Anime ${base + i}`,
    releaseInfo: year,
    type: 'series'
  }));
  const rated: Record<number, Array<Record<string, unknown>>> = {
    0: makeWindow(1000, '2010'), 20: makeWindow(1020, '2011'), 40: makeWindow(1040, '2012'),
    60: makeWindow(1060, '2013'), 80: makeWindow(1080, '2014'), 100: makeWindow(1100, '2015')
  };
  const airing: Record<number, Array<Record<string, unknown>>> = {
    0: makeWindow(2000, '2001'), 20: makeWindow(2020, '2002'),
    40: makeWindow(2040, String(yr)), 60: makeWindow(2060, String(yr)), 80: makeWindow(2080, String(yr)), 100: makeWindow(2100, String(yr))
  };
  const popular: Record<number, Array<Record<string, unknown>>> = {
    0: makeWindow(3000, '1995'), 20: makeWindow(3020, '1998'), 40: makeWindow(3040, '1999'), 60: makeWindow(3060, '1996')
  };
  const restore = installHarness((url) => {
    const clean = decodeURIComponent(url);
    const m = /anime-kitsu\.strem\.fun\/catalog\/anime\/(kitsu-anime-(?:rating|airing|popular))\/genre=Action(?:&skip=(\d+))?\.json/.exec(clean);
    if (!m) return new Response('', { status: 404 });
    const skip = Number(m[2] ?? 0);
    const table = m[1] === 'kitsu-anime-rating' ? rated : m[1] === 'kitsu-anime-airing' ? airing : popular;
    return new Response(metaPage(table[skip] ?? []), { status: 200 });
  });
  try {
    const { handleCatalogRoutes } = await import('../src/standalone/catalog');
    const list = async (extra: string, skip = 0): Promise<Array<{ id: string }>> =>
      await handleCatalogRoutes('/api/catalog/anime/list', 'GET', new URLSearchParams({ extra, skip: String(skip) }), {}, deps) as Array<{ id: string }>;

    const r0 = await list('animegenre=Action&sort=rated');
    const r50 = await list('animegenre=Action&sort=rated', 50);
    const r24 = await list('animegenre=Action&sort=rated', 24);
    const r100 = await list('animegenre=Action&sort=rated', 100);
    assert.equal(r0.length, 50);
    assert.equal(r50.length, 50);
    assert.equal(r100.length, 20, 'final window tail');
    assert.equal(r24[0].id, r0[24].id, 'raw resume matches');
    assert.equal(new Set([...r0, ...r50, ...r100].map((x) => x.id)).size, 120, 'no overlap or gap across pages');
    assert.deepEqual(await list('animegenre=Action&sort=rated', 200), [], 'finite genre source reports true end');

    // First two Airing windows are filtered out by fromYear; the list must not end empty.
    const n0 = await list('animegenre=Action&sort=new');
    assert.equal(n0.length, 50, 'filtered leading windows advance instead of returning an empty end');
    assert.equal(n0[0].id, 'tt2040', 'first visible row comes from the first window inside fromYear');
    const n50 = await list('animegenre=Action&sort=new', 50);
    assert.equal(n50.length, 30);
    assert.equal(n50[0].id, 'tt2090');
    assert.equal(new Set([...n0, ...n50].map((x) => x.id)).size, 80);
    assert.deepEqual(await list('animegenre=Action&sort=new', 100), [], 'seven-window filtered source reports true end');

    const c0 = await list('animegenre=Action&sort=classics');
    const c50 = await list('animegenre=Action&sort=classics', 50);
    assert.equal(c0.length, 50);
    assert.equal(c50.length, 30);
    assert.equal(new Set([...c0, ...c50].map((x) => x.id)).size, 80);
    assert.ok([...c0, ...c50].every((x) => Number(String((x as { released?: string; year?: string }).released ?? (x as { year?: string }).year ?? '').slice(0, 4)) <= 2005));
  } finally {
    restore();
  }
});

test('standalone catalog upstream failures throw instead of caching an empty end', async () => {
  let tmdbUp = false;
  const rows = Array.from({ length: 60 }, (_, i) => ({
    id: `tmdb:${15000 + i}`,
    name: `Recover ${i}`,
    releaseInfo: '2015',
    imdbRating: '8.0',
    genres: ['Action'],
    poster: 'https://img.example/p.jpg',
    links: [{ url: `https://www.imdb.com/title/tt${900000 + i}` }]
  }));
  const restore = installHarness((url) => {
    const clean = decodeURIComponent(url);
    if (clean.includes('/catalog/movie/tmdb.language/')) {
      if (!tmdbUp) return new Response('', { status: 503 });
      const m = /(?:^|&)skip=(\d+)/.exec(clean);
      const skip = Number(m?.[1] ?? 0);
      return new Response(JSON.stringify({ metas: rows.slice(skip, skip + 20) }), { status: 200 });
    }
    if (clean.includes('v3-cinemeta.strem.io/catalog/series/year/') || clean.endsWith('/catalog/series/top.json')) {
      return new Response('', { status: 503 });
    }
    if (clean.includes('v3-cinemeta.strem.io/catalog/series/imdbRating')) {
      return new Response('', { status: 503 });
    }
    if (clean.includes('/catalog/movie/top/genre=Broken')) {
      return new Response('', { status: 503 });
    }
    if (clean.includes('/brands/failbrand/movie-1.json')) return new Response('', { status: 503 });
    return new Response('', { status: 404 });
  });
  try {
    const { handleCatalogRoutes } = await import('../src/standalone/catalog');
    const list = async (type: string, extra: string, skip = 0): Promise<Array<{ id: string }>> =>
      await handleCatalogRoutes(`/api/catalog/${type}/list`, 'GET', new URLSearchParams({ extra, skip: String(skip) }), {}, deps) as Array<{ id: string }>;

    const expectThrow = async (label: string, run: () => Promise<unknown>): Promise<void> => {
      let threw = false;
      try { await run(); } catch { threw = true; }
      assert.equal(threw, true, label);
    };

    await expectThrow('language+genre failure throws', () => list('movie', 'lang:ErrorLang&genre=Action'));
    await expectThrow('language+genre failure stays retryable (not cached empty)', () => list('movie', 'lang:ErrorLang&genre=Action', 50));
    tmdbUp = true;
    const recovered = await list('movie', 'lang:ErrorLang&genre=Action');
    assert.equal(recovered.length, 50, 'retry after error returns the first page');

    await expectThrow('new failure throws', () => list('series', 'new'));
    await expectThrow('rated failure throws', () => list('series', 'rated'));
    await expectThrow('genre-only failure throws', () => list('movie', 'genre=Broken'));
    await expectThrow('brand first-window failure throws', () => list('movie', 'brand=failbrand/movie'));
  } finally {
    restore();
  }
});

test('standalone percent-encoded language+genre filter matches and composes with sort', async () => {
  const make = (i: number): Record<string, unknown> => ({
    id: `tmdb:${18000 + i}`,
    name: `SciFi ${i}`,
    releaseInfo: String(1990 + (i % 20)),
    imdbRating: (10 - (i % 50) / 10).toFixed(2),
    genres: i % 2 === 0 ? ['Sci-Fi & Fantasy'] : ['Action'],
    poster: 'https://img.example/p.jpg',
    links: [{ url: `https://www.imdb.com/title/tt${950000 + i}` }]
  });
  const all = Array.from({ length: 100 }, (_, i) => make(i));
  const restore = installHarness((url) => {
    const clean = decodeURIComponent(url);
    if (!clean.includes('/catalog/movie/tmdb.language/')) return new Response('', { status: 404 });
    const m = /(?:^|&)skip=(\d+)/.exec(clean);
    const skip = Number(m?.[1] ?? 0);
    return new Response(JSON.stringify({ metas: all.slice(skip, skip + 20) }), { status: 200 });
  });
  try {
    const { handleCatalogRoutes } = await import('../src/standalone/catalog');
    const list = async (extra: string, skip = 0): Promise<Array<{ id: string; genres?: string; rating?: string; released?: string }>> =>
      await handleCatalogRoutes('/api/catalog/movie/list', 'GET', new URLSearchParams({ extra, skip: String(skip) }), {}, deps) as Array<{ id: string; genres?: string; rating?: string; released?: string }>;

    const p0 = await list('lang:EncodedLang&genre=Sci-Fi%20%26%20Fantasy&sort=classics');
    const p50 = await list('lang:EncodedLang&genre=Sci-Fi%20%26%20Fantasy&sort=classics', 50);
    assert.equal(p0.length, 30, 'decoded genre filter finds Sci-Fi & Fantasy classics titles');
    assert.ok(p0.every((x) => x.genres === 'Sci-Fi & Fantasy'), 'only the decoded genre survives');
    assert.ok(p0.every((x) => Number(String(x.released ?? '').slice(0, 4)) <= 2000), 'classics filter still composes');
    assert.equal(p50.length, 0, 'classics pool ends after its finite rows');
    const nums = p0.map((x) => Number(x.rating));
    for (let i = 1; i < nums.length; i += 1) assert.ok(nums[i - 1] >= nums[i], 'rating sort across the filtered pool');
  } finally {
    restore();
  }
});

test('standalone genre-only extra reaches Cinemeta intact with percent-encoded spaces and &', async () => {
  const all: Entry[] = Array.from({ length: 70 }, (_, i) => ({
    id: `tt88${String(i).padStart(4, '0')}`,
    name: `SciFi genre ${i}`,
    released: '2021-01-01',
    type: 'movie'
  }));
  const requested: string[] = [];
  const restore = installHarness((url) => {
    const raw = String(url);
    if (!raw.includes('v3-cinemeta.strem.io/catalog/movie/top/genre=Sci-Fi%20%26%20Fantasy')) return new Response('', { status: 404 });
    requested.push(raw);
    const clean = decodeURIComponent(raw);
    const m = /(?:^|&)skip=(\d+)/.exec(clean);
    const skip = Number(m?.[1] ?? 0);
    return new Response(metaPage(all.slice(skip, skip + 50)), { status: 200 });
  });
  try {
    const { handleCatalogRoutes } = await import('../src/standalone/catalog');
    const list = async (skip = 0): Promise<Array<{ id: string }>> =>
      await handleCatalogRoutes('/api/catalog/movie/list', 'GET', new URLSearchParams({ extra: 'genre=Sci-Fi%20%26%20Fantasy', skip: String(skip) }), {}, deps) as Array<{ id: string }>;
    const p0 = await list(0);
    const p50 = await list(50);
    assert.equal(p0.length, 50);
    assert.equal(p50.length, 20);
    assert.equal(p50[0].id, all[50].id, 'raw skip continues intact');
    assert.ok(requested.some((u) => /top\/genre=Sci-Fi%20%26%20Fantasy\.json$/.test(u)), 'genre-only extra is passed intact (not double encoded)');
    assert.ok(requested.some((u) => /top\/genre=Sci-Fi%20%26%20Fantasy&skip=50\.json$/.test(u)), 'skip tail is preserved after the encoded genre');
  } finally {
    restore();
  }
});


test('standalone genre-only sort pages order globally with bounded pool and intact encoded genre', async () => {
  const all: Array<Record<string, unknown>> = Array.from({ length: 220 }, (_, i) => {
    const year = 1980 + (i % 50);
    return {
      id: `tt96${String(i).padStart(4, '0')}`,
      name: `Genred ${i}`,
      releaseInfo: String(year),
      released: `${year}-01-${String((i % 28) + 1).padStart(2, '0')}`,
      imdbRating: (10 - (i % 37) / 10).toFixed(2),
      type: 'movie'
    };
  });
  const requested: string[] = [];
  const restore = installHarness((url) => {
    const raw = String(url);
    if (!raw.includes('v3-cinemeta.strem.io/catalog/movie/top/genre=Sci-Fi%20%26%20Fantasy')) return new Response('', { status: 404 });
    requested.push(raw);
    const clean = decodeURIComponent(raw);
    const m = /(?:^|&)skip=(\d+)/.exec(clean);
    const skip = Number(m?.[1] ?? 0);
    return new Response(metaPage(all.slice(skip, skip + 50)), { status: 200 });
  });
  try {
    const { handleCatalogRoutes } = await import('../src/standalone/catalog');
    const list = async (extra: string, skip = 0): Promise<Array<{ id: string; released?: string; rating?: string }>> =>
      await handleCatalogRoutes('/api/catalog/movie/list', 'GET', new URLSearchParams({ extra, skip: String(skip) }), {}, deps) as Array<{ id: string; released?: string; rating?: string }>;
    const base = 'genre=Sci-Fi%20%26%20Fantasy';

    const n0 = await list(`${base}&sort=new`);
    const n50 = await list(`${base}&sort=new`, 50);
    const n24 = await list(`${base}&sort=new`, 24);
    assert.equal(n0.length, 50);
    assert.equal(n50.length, 50);
    const nRel = [...n0, ...n50].map((x) => String(x.released));
    for (let i = 1; i < nRel.length; i += 1) assert.ok(nRel[i - 1] >= nRel[i], 'new sort is global across pages');
    assert.equal(new Set([...n0, ...n50].map((x) => x.id)).size, 100, 'new pages are disjoint');
    assert.equal(n24[0].id, n0[24].id, 'raw skip resumes the sorted list');
    assert.ok(requested.some((u) => /top\/genre=Sci-Fi%20%26%20Fantasy&skip=50\.json$/.test(u)), 'encoded & and skip are intact');
    assert.ok(requested.every((u) => !/sort=/.test(u)), 'sort is applied locally, not forwarded as a raw sort param');

    const r0 = await list(`${base}&sort=rated`);
    const r50 = await list(`${base}&sort=rated`, 50);
    const rNums = [...r0, ...r50].map((x) => Number(x.rating));
    for (let i = 1; i < rNums.length; i += 1) assert.ok(rNums[i - 1] >= rNums[i], 'rated sort is global across pages');
    assert.equal(new Set([...r0, ...r50].map((x) => x.id)).size, 100, 'rated pages are disjoint');

    const c0 = await list(`${base}&sort=classics`);
    const c50 = await list(`${base}&sort=classics`, 50);
    assert.ok(c0.length > 0, 'classics genre list is not empty');
    assert.ok(c0.every((x) => Number(String(x.released).slice(0, 4)) <= 2000), 'classics filters years <= 2000');
    assert.ok(c50.every((x) => Number(String(x.released).slice(0, 4)) <= 2000));
    assert.equal(new Set([...c0, ...c50].map((x) => x.id)).size, c0.length + c50.length, 'classics pages are disjoint');
    const cNums = [...c0, ...c50].map((x) => Number(x.rating));
    for (let i = 1; i < cNums.length; i += 1) assert.ok(cNums[i - 1] >= cNums[i], 'classics sort is rating-ordered');
    assert.deepEqual(await list(`${base}&sort=classics`, 5000), [], 'bounded sorted genre pool reports a true end');
  } finally {
    restore();
  }
});
