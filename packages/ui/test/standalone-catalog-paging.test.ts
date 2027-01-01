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
