import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import express from 'express';
import { CatalogService } from '../src/catalog';
import { mountCatalogRoutes } from '../src/routes/catalog';
import { PrecompressedCache } from '../src/compress';
import type { Logger } from '../src/util';

const noopLog = { info: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined } as unknown as Logger;
const fakeDispatcher = {} as unknown as ConstructorParameters<typeof CatalogService>[1];

function metaList(type: 'movie' | 'series', count: number, from = 0, futureIndexes: number[] = []): string {
  const future = new Set(futureIndexes);
  return JSON.stringify({
    metas: Array.from({ length: count }, (_, i) => {
      const n = from + i;
      const rel = future.has(i) ? '2999-01-01' : '2020-06-01';
      return { id: `tt${String(100000 + n)}`, name: `Title ${n}`, releaseInfo: rel.slice(0, 4), released: rel, type, imdbRating: '7.5', genres: ['Drama'] };
    })
  });
}

function tmdbList(count: number, from = 0, opts?: { futureEvery?: number; badGenreEvery?: number }): string {
  return JSON.stringify({
    metas: Array.from({ length: count }, (_, i) => {
      const n = from + i;
      const future = opts?.futureEvery ? n % opts.futureEvery === 0 : false;
      const bad = opts?.badGenreEvery ? n % opts.badGenreEvery === 0 : false;
      const rel = future ? '2999-01-01' : '2020-06-01';
      return {
        id: `tmdb:${n}`,
        name: `T ${n}`,
        releaseInfo: rel.slice(0, 4),
        released: rel,
        imdbRating: String(9 - (n % 5) * 0.5),
        genres: [bad ? 'Comedy' : 'Drama'],
        links: [{ url: `https://www.imdb.com/title/tt${String(200000 + n)}/` }]
      };
    })
  });
}

function metaId(type: 'movie' | 'series' | 'anime', id: string): { id: string; tmdb: string; type: 'movie' | 'series'; name: string; year: string; released: string; rating: string; poster: string; background: string; overview: string; runtime: string; genres: string; trailer: string; anime: boolean; episodes: never[] } {
  return { id, tmdb: '', type: type === 'series' ? 'series' : 'movie', name: `N-${id}`, year: '2020', released: '2020-06-01', rating: '', poster: '', background: '', overview: '', runtime: '', genres: '', trailer: '', anime: false, episodes: [] };
}

function makeCat(): { cat: CatalogService; tmp: string } {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ep-cat-fix-'));
  const cat = new CatalogService(tmp, fakeDispatcher, noopLog);
  return { cat, tmp };
}

test('brandPage concatenates filtered windows and slices filtered skip without gaps or duplicates', async () => {
  const { cat, tmp } = makeCat();
  try {
    // w1: 100 raw, first 30 unreleased -> 70 released; w2: 100 raw, every 5th unreleased -> 80 released; w3: 50 raw short tail, 10 unreleased -> 40 released.
    const released: string[] = [];
    const windows: Record<number, string> = {};
    for (let p = 1; p <= 3; p++) {
      const count = p === 3 ? 50 : 100;
      const start = (p - 1) * 100;
      const titles = Array.from({ length: count }, (_, i) => {
        const n = start + i;
        const future = p === 1 ? i < 30 : p === 2 ? i % 5 === 0 : i < 10;
        const id = `tt${900000 + n}`;
        if (!future) released.push(id);
        return { id, name: `B ${n}`, year: future ? '2999' : '2020', released: future ? '2999-01-01' : '2020-06-01', type: 'movie' };
      });
      windows[p] = JSON.stringify({ titles });
    }
    (cat as unknown as { getMirror: (urls: string[]) => Promise<string | null> }).getMirror = async (urls: string[]) => {
      const n = Number(/-(\d+)\.json$/.exec(urls[0])?.[1] ?? 0);
      return windows[n] ?? null;
    };
    const p0 = (await cat.brandPage('brand=movies&skip=0'))!;
    assert.equal(p0.length, 100, 'first filtered page reaches 100 by concatenating the next window');
    const p1 = (await cat.brandPage('brand=movies&skip=100'))!;
    assert.equal(p1.length, 90, 'tail page holds the remaining 90 filtered rows');
    const all = [...p0, ...p1];
    assert.equal(all.length, 190);
    assert.equal(new Set(all.map((t) => t.id)).size, 190, 'pages never overlap');
    assert.deepEqual(all.map((t) => t.id), released, 'filtered order is contiguous across windows');
    assert.deepEqual(await cat.brandPage('brand=movies&skip=190'), [], 'true end only after exhaustion');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('brandPage transient window failure throws instead of reporting EOF and recovers on retry', async () => {
  const { cat, tmp } = makeCat();
  try {
    const w1 = JSON.stringify({ titles: Array.from({ length: 100 }, (_, i) => ({
      id: `tt${910000 + i}`, name: `B ${i}`, year: i < 30 ? '2999' : '2020', released: i < 30 ? '2999-01-01' : '2020-06-01', type: 'movie'
    })) });
    const w2 = JSON.stringify({ titles: Array.from({ length: 100 }, (_, i) => ({
      id: `tt${920000 + i}`, name: `C ${i}`, year: '2020', released: '2020-06-01', type: 'movie'
    })) });
    let failW2 = true;
    (cat as unknown as { getMirror: (urls: string[]) => Promise<string | null> }).getMirror = async (urls: string[]) => {
      const n = Number(/-(\d+)\.json$/.exec(urls[0])?.[1] ?? 0);
      if (n === 1) return w1;
      if (n === 2) return failW2 ? null : w2;
      return null;
    };
    const p0 = (await cat.brandPage('brand=x&skip=0'))!;
    assert.equal(p0.length, 70);
    await assert.rejects(cat.brandPage('brand=x&skip=70'), /temporarily/i);
    failW2 = false;
    const p1 = (await cat.brandPage('brand=x&skip=70'))!;
    assert.equal(p1.length, 100);
    assert.equal(p1[0].id, 'tt920000');
    assert.equal(new Set([...p0, ...p1].map((t) => t.id)).size, 170);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('animePaged deep skip after cache expiry rebuilds enough windows in one request', async () => {
  const { cat, tmp } = makeCat();
  try {
    let calls = 0;
    (cat as unknown as { get: (u: string, keep?: boolean) => Promise<string | null> }).get = async (fullUrl: string) => {
      if (!fullUrl.includes('anime-kitsu.strem.fun/catalog/anime/kitsu-anime-trending')) return null;
      calls += 1;
      const skip = Number(/\/skip=(\d+)/.exec(fullUrl)?.[1] ?? 0);
      return JSON.stringify({ metas: Array.from({ length: 20 }, (_, i) => ({
        imdb_id: `tt${100000 + skip + i}`, name: `A ${skip + i}`, releaseInfo: '2024-06-01', type: 'series'
      })) });
    };
    const first = await cat.animeTrending();
    assert.equal(first.length, 50);
    const cache = (cat as unknown as { animePagedCache: Map<string, { at: number }> }).animePagedCache;
    const entry = [...cache.values()][0];
    assert.ok(entry);
    entry.at = Date.now() - 700_000;
    const before = calls;
    const deep = await cat.animeTrending('skip=900');
    assert.equal(deep.length, 50, 'deep page rebuilds instead of stopping after 40 windows');
    assert.equal(deep[0].id, 'tt100900');
    assert.ok(calls - before >= 48, 'rebuilt through raw window 940');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('lang+genre paging reaches past 200 rows with distinct pages and stable sorted pages', async () => {
  const { cat, tmp } = makeCat();
  try {
    const totalRaw = 360;
    (cat as unknown as { get: (u: string, keep?: boolean) => Promise<string | null> }).get = async (fullUrl: string) => {
      if (!fullUrl.includes('/catalog/movie/tmdb.language/genre=Hindi')) return null;
      const skip = Number(/[?&]skip=(\d+)/.exec(fullUrl)?.[1] ?? 0);
      const count = Math.max(0, Math.min(20, totalRaw - skip));
      return tmdbList(count, skip, { badGenreEvery: 10, futureEvery: 17 });
    };
    const first = await cat.list('movie', 'lang:Hindi&genre=Drama');
    assert.equal(first?.length, 50);
    const seen: string[] = [];
    let skip = 0;
    for (;;) {
      const page = (await cat.list('movie', `lang:Hindi&genre=Drama${skip ? `&skip=${skip}` : ''}`)) ?? [];
      if (!page.length) break;
      seen.push(...page.map((t) => t.id));
      skip += page.length;
      assert.ok(skip <= 400, 'paging terminates');
    }
    assert.ok(skip > 200, 'language+genre reaches beyond the old 200-row cap');
    assert.equal(new Set(seen).size, seen.length, 'no duplicate ids across pages');
    assert.equal(seen.length, skip);
    // Matching, released rows from the raw fixture in upstream order.
    const expected = Array.from({ length: totalRaw }, (_, n) => n)
      .filter((n) => n % 10 !== 0 && n % 17 !== 0)
      .map((n) => `tt${200000 + n}`);
    assert.deepEqual(seen, expected);
    const sorted: string[] = [];
    skip = 0;
    for (;;) {
      const page = (await cat.list('movie', `lang:Hindi&genre=Drama&sort=rated${skip ? `&skip=${skip}` : ''}`)) ?? [];
      if (!page.length) break;
      sorted.push(...page.map((t) => t.id));
      skip += page.length;
      assert.ok(skip <= 400);
    }
    assert.equal(sorted.length, expected.length);
    assert.equal(new Set(sorted).size, sorted.length);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('platformList static fallback filters before slicing for every skip', async () => {
  const { cat, tmp } = makeCat();
  try {
    (cat as unknown as { aio: { base: () => string } }).aio.base = () => '';
    (cat as unknown as { get: (u: string, keep?: boolean) => Promise<string | null> }).get = async () =>
      metaList('movie', 70, 0, [0, 1, 2, 3, 4]);
    const p0 = await cat.platformList('movie', 'nfx', 0);
    assert.equal(p0.length, 50);
    assert.ok(p0.every((t) => t.released !== '2999-01-01'), 'unreleased titles filtered before slicing');
    const p1 = await cat.platformList('movie', 'nfx', 50);
    assert.equal(p1.length, 15, 'skip > 0 slices the same static list');
    const all = [...p0, ...p1];
    assert.equal(new Set(all.map((t) => t.id)).size, 65);
    assert.deepEqual(await cat.platformList('movie', 'nfx', 65), []);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('local fallback slices for skip and works for an unknown country', async () => {
  const { cat, tmp } = makeCat();
  try {
    (cat as unknown as { aio: { base: () => string } }).aio.base = () => '';
    (cat as unknown as { get: (u: string, keep?: boolean) => Promise<string | null> }).get = async (fullUrl: string) => {
      if (!fullUrl.includes('tmdb.language/genre=English')) return null;
      const skip = Number(/[?&]skip=(\d+)/.exec(fullUrl)?.[1] ?? 0);
      const count = Math.max(0, Math.min(20, 60 - skip));
      return tmdbList(count, skip, { futureEvery: 12 });
    };
    const p0 = await cat.local('movie', 'ZZ', 0);
    assert.ok(p0 && p0.length === 50, 'unknown country uses the fallback source');
    const p1 = await cat.local('movie', 'ZZ', 50);
    assert.ok(p1 && p1.length > 0, 'fallback honors skip instead of returning empty');
    const all = [...p0, ...p1];
    assert.equal(new Set(all.map((t) => t.id)).size, all.length);
    assert.ok(all.every((t) => t.released !== '2999-01-01'));
    assert.deepEqual(await cat.local('movie', 'ZZ', 1000), []);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('generic list keeps AIO source deterministic and surfaces page failures, Cinemeta fallback slices filtered pages', async () => {
  const { cat, tmp } = makeCat();
  try {
    const aio = (cat as unknown as { aio: Record<string, unknown> }).aio;
    aio.base = () => 'http://aio.test';
    let page = 0;
    aio.forList = async () => ((aio.base as () => string)() ? 'http://aio.test/catalog/page' : null);
    aio.readUrlPage = async (_url: string, type: 'movie' | 'series') => {
      page += 1;
      if (page === 1) {
        return {
          items: Array.from({ length: 20 }, (_, i) => metaId(type, `tt${300000 + i}`)),
          rawCount: 20,
          rawSignature: 'p1'
        };
      }
      return null;
    };
    let cinemetaCalls = 0;
    (cat as unknown as { get: (u: string, keep?: boolean) => Promise<string | null> }).get = async () => {
      cinemetaCalls += 1;
      return metaList('movie', 60, 0, [0, 1, 2]);
    };
    const p0 = await cat.list('movie', '');
    assert.equal(p0?.length, 20);
    await assert.rejects(cat.list('movie', 'skip=20'), /temporarily/i, 'AIO page failure is not an EOF or a source flip');
    assert.equal(cinemetaCalls, 0, 'Cinemeta is not consulted when an AIO catalog URL exists');

    // Now no AIO catalog: Cinemeta is the deterministic source and its pages are filtered+split.
    aio.base = () => '';
    cinemetaCalls = 0;
    const c0 = (await cat.list('movie', ''))!;
    assert.equal(c0.length, 50);
    const c1 = (await cat.list('movie', 'skip=50'))!;
    assert.equal(c1.length, 7);
    const all = [...c0, ...c1];
    assert.equal(new Set(all.map((t) => t.id)).size, 57);
    assert.ok(all.every((t) => t.released !== '2999-01-01'));
    assert.deepEqual(await cat.list('movie', 'skip=57'), []);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('search route caches one corpus per query and slices it consistently across skips', async () => {
  const catalogResponseCache = new PrecompressedCache(16, 1024 * 1024, 60_000);
  const calls: string[] = [];
  const movie = Array.from({ length: 70 }, (_, i) => metaId('movie', `tt${400000 + i}`));
  const series = Array.from({ length: 10 }, (_, i) => metaId('series', `tt${500000 + i}`));
  const fakeCtx = {
    settings: { get: () => ({ catalogAddons: [] }) },
    dispatcher: fakeDispatcher,
    catalog: {
      aio: { homeRows: async () => [], validate: async () => ({ ok: false }) },
      rows: () => [],
      list: async (type: 'movie' | 'series') => {
        calls.push(type);
        return type === 'movie' ? movie : series;
      },
      animeTrending: async () => []
    }
  };
  const app = express();
  mountCatalogRoutes(app as never, {
    ctx: fakeCtx as never,
    catalogResponseCache,
    getCatalogRev: () => 'rev1',
    probedCatalogAddons: new Set<string>()
  } as never);
  const srv = app.listen(0, '127.0.0.1');
  await new Promise<void>((r) => srv.once('listening', r));
  const base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
  try {
    const r0 = await fetch(`${base}/api/catalog/search?q=Star`);
    const full = await r0.json() as Array<{ id: string }>;
    assert.equal(full.length, 80);
    const callsAfterFirst = calls.length;
    assert.equal(callsAfterFirst, 2);
    const r1 = await fetch(`${base}/api/catalog/search?q=Star&skip=50`);
    const page = await r1.json() as Array<{ id: string }>;
    assert.equal(calls.length, callsAfterFirst, 'skip request reuses the cached corpus instead of refetching sources');
    assert.deepEqual(page.map((x) => x.id), full.slice(50, 100).map((x) => x.id));
    assert.equal(new Set([...full, ...page].map((x) => x.id)).size, 80);
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

test('catalog list route does not cache an empty page at skip > 0', async () => {
  const catalogResponseCache = new PrecompressedCache(16, 1024 * 1024, 60_000);
  let calls = 0;
  const fakeCtx = {
    catalog: {
      aio: { homeRows: async () => [], validate: async () => ({ ok: false }) },
      rows: () => [],
      list: async () => {
        calls += 1;
        return calls === 1 ? [] : [metaId('movie', 'tt600001')];
      }
    }
  };
  const app = express();
  mountCatalogRoutes(app as never, {
    ctx: fakeCtx as never,
    catalogResponseCache,
    getCatalogRev: () => 'rev1',
    probedCatalogAddons: new Set<string>()
  } as never);
  const srv = app.listen(0, '127.0.0.1');
  await new Promise<void>((r) => srv.once('listening', r));
  const base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
  try {
    const r1 = await fetch(`${base}/api/catalog/movie/list?extra=new&skip=50`);
    assert.equal(r1.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await r1.json(), []);
    const r2 = await fetch(`${base}/api/catalog/movie/list?extra=new&skip=50`);
    const data = await r2.json() as Array<{ id: string }>;
    assert.equal(data.length, 1, 'empty skip>0 page was not cached; retry sees recovered data');
    assert.equal(calls, 2);
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

test('encoded language+genre extras decode and classics paging reaches the true end', async () => {
  const { cat, tmp } = makeCat();
  try {
    const totalRaw = 260;
    (cat as unknown as { get: (u: string, keep?: boolean) => Promise<string | null> }).get = async (fullUrl: string) => {
      if (!fullUrl.includes('/catalog/movie/tmdb.language/genre=English')) return null;
      const skip = Number(/[?&]skip=(\d+)/.exec(fullUrl)?.[1] ?? 0);
      const count = Math.max(0, Math.min(20, totalRaw - skip));
      const metas = Array.from({ length: count }, (_, i) => {
        const n = skip + i;
        const scifi = n % 3 !== 0;
        const future = n % 13 === 0;
        const year = future ? '2999' : scifi && n % 5 === 0 ? '2010' : '1999';
        return {
          id: `tmdb:${n}`,
          name: `G ${n}`,
          releaseInfo: year,
          released: `${year}-05-01`,
          imdbRating: String(9 - (n % 5) * 0.5),
          genres: [scifi ? 'Sci-Fi & Fantasy' : 'Drama'],
          links: [{ url: `https://www.imdb.com/title/tt${String(300000 + n)}/` }]
        };
      });
      return JSON.stringify({ metas });
    };
    const expectedN = Array.from({ length: totalRaw }, (_, n) => n)
      .filter((n) => n % 3 !== 0 && n % 13 !== 0 && n % 5 !== 0);
    const expected = [...expectedN].sort((a, b) => (9 - (b % 5) * 0.5) - (9 - (a % 5) * 0.5)).map((n) => `tt${300000 + n}`);
    assert.ok(expected.length > 50, 'fixture spans multiple pages');
    const seen: string[] = [];
    let skip = 0;
    for (;;) {
      const extra = `lang:English&genre=Sci-Fi%20%26%20Fantasy&sort=classics${skip ? `&skip=${skip}` : ''}`;
      const page = (await cat.list('movie', extra)) ?? [];
      if (!page.length) break;
      assert.ok(page.every((t) => t.released.startsWith('1999')), 'classics filter and decoded genre apply before paging');
      seen.push(...page.map((t) => t.id));
      skip += page.length;
      assert.ok(skip <= 400);
    }
    assert.deepEqual(seen, expected);
    assert.equal(new Set(seen).size, seen.length);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Movies/TV genre-only extras with spaces and ampersands decode and route through Cinemeta', async () => {
  const { cat, tmp } = makeCat();
  try {
    const urls: string[] = [];
    (cat as unknown as { get: (u: string, keep?: boolean) => Promise<string | null> }).get = async (fullUrl: string) => {
      urls.push(fullUrl);
      return metaList(fullUrl.includes('/catalog/series/') ? 'series' : 'movie', 60);
    };
    const movie = await cat.list('movie', 'genre=Sci-Fi & Fantasy');
    assert.equal(movie?.length, 50);
    const series = await cat.list('series', 'genre=Sci-Fi & Fantasy');
    assert.equal(series?.length, 50);
    assert.ok(urls.some((u) => u.endsWith('/catalog/movie/top/genre=Sci-Fi%20%26%20Fantasy.json')), 'movie genre keeps the encoded ampersand inside one path segment');
    assert.ok(urls.some((u) => u.endsWith('/catalog/series/top/genre=Sci-Fi.json')), 'TV genre maps Sci-Fi & Fantasy to Cinemeta Sci-Fi');
    const before = urls.length;
    const encoded = await cat.list('movie', 'genre=Sci-Fi%20%26%20Fantasy');
    assert.equal(encoded?.length, 50);
    assert.equal(urls.length, before + 1);
    assert.ok(urls[urls.length - 1].endsWith('/catalog/movie/top/genre=Sci-Fi%20%26%20Fantasy.json'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});


test('genre-only listings accept sort=new|rated|classics and classics filters year<=2000', async () => {
  const { cat, tmp } = makeCat();
  try {
    const fixtures = Array.from({ length: 80 }, (_, n) => {
      const year = n % 5 === 0 ? '2010' : '1995';
      const month = String((n % 12) + 1).padStart(2, '0');
      return {
        id: `tt${700000 + n}`,
        name: `S ${n}`,
        releaseInfo: year,
        released: `${year}-${month}-01`,
        imdbRating: String(5 + (n % 40) * 0.1),
        genres: ['Sci-Fi & Fantasy'],
        type: 'movie'
      };
    });
    (cat as unknown as { get: (u: string, keep?: boolean) => Promise<string | null> }).get = async (fullUrl: string) => {
      if (!fullUrl.includes('v3-cinemeta.strem.io/catalog/movie/top/')) return null;
      return JSON.stringify({ metas: fixtures });
    };
    const plain = (await cat.list('movie', 'genre=Sci-Fi & Fantasy'))!;
    assert.equal(plain.length, 50);
    const p0 = (await cat.list('movie', 'genre=Sci-Fi & Fantasy&sort=classics'))!;
    const p1 = (await cat.list('movie', 'genre=Sci-Fi & Fantasy&sort=classics&skip=50'))!;
    const classics = [...p0, ...p1];
    assert.equal(classics.length, 64);
    assert.ok(classics.every((t) => Number(t.year) <= 2000), 'classics excludes post-2000 rows');
    assert.equal(new Set(classics.map((t) => t.id)).size, 64);
    const rated = [...((await cat.list('movie', 'genre=Sci-Fi & Fantasy&sort=rated'))!), ...((await cat.list('movie', 'genre=Sci-Fi & Fantasy&sort=rated&skip=50'))!)];
    assert.equal(rated.length, 80);
    for (let i = 1; i < rated.length; i++) assert.ok(Number(rated[i - 1].rating) >= Number(rated[i].rating), 'rated page order is descending');
    const latest = [...((await cat.list('movie', 'genre=Sci-Fi & Fantasy&sort=new'))!), ...((await cat.list('movie', 'genre=Sci-Fi & Fantasy&sort=new&skip=50'))!)];
    assert.equal(latest.length, 80);
    for (let i = 1; i < latest.length; i++) assert.ok(latest[i - 1].released >= latest[i].released, 'new page order is descending');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('sorted language+genre paging uses a bounded snapshot, stays stable and does not scan the whole catalog per request', async () => {
  const { cat, tmp } = makeCat();
  try {
    const totalRaw = 1200;
    let windowsFetched = 0;
    (cat as unknown as { get: (u: string, keep?: boolean) => Promise<string | null> }).get = async (fullUrl: string) => {
      if (!fullUrl.includes('/catalog/movie/tmdb.language/genre=English')) return null;
      const skip = Number(/[?&]skip=(\d+)/.exec(fullUrl)?.[1] ?? 0);
      if (skip >= totalRaw) return JSON.stringify({ metas: [] });
      windowsFetched += 1;
      return tmdbList(Math.min(20, totalRaw - skip), skip);
    };
    const extra = (skip: number): string => `lang:English&genre=Drama&sort=rated${skip ? `&skip=${skip}` : ''}`;
    const first = (await cat.list('movie', extra(0)))!;
    assert.equal(first.length, 50);
    assert.equal(windowsFetched, 20, 'page 0 fetches one bounded 20-window snapshot, not the whole 60-window catalog');
    for (let i = 1; i < first.length; i++) assert.ok(Number(first[i - 1].rating) >= Number(first[i].rating));
    const seen = [...first];
    const second = (await cat.list('movie', extra(50)))!;
    assert.equal(second.length, 50);
    assert.equal(windowsFetched, 20, 'pages inside the snapshot do not refetch upstream');
    for (let i = 1; i < second.length; i++) assert.ok(Number(second[i - 1].rating) >= Number(second[i].rating));
    seen.push(...second);
    for (let skip = 100; skip <= 350; skip += 50) {
      const page = (await cat.list('movie', extra(skip)))!;
      assert.equal(page.length, 50);
      assert.equal(windowsFetched, 20, 'first snapshot remains stable across its pages');
      seen.push(...page);
    }
    assert.equal(new Set(seen.map((t) => t.id)).size, 400);
    const next = (await cat.list('movie', extra(400)))!;
    assert.equal(next.length, 50);
    assert.equal(windowsFetched, 40, 'crossing the snapshot fetches one more bounded batch');
    assert.equal(new Set([...seen, ...next].map((t) => t.id)).size, 450, 'new batch does not overlap served pages');
    assert.ok(windowsFetched < 60, 'sorted listing never scans the entire catalog in one request');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('sorted paging does not publish a partial snapshot after a transient failure and recovers without duplicates', async () => {
  const { cat, tmp } = makeCat();
  try {
    let failSecond = true;
    const totalRaw = 60;
    (cat as unknown as { get: (u: string, keep?: boolean) => Promise<string | null> }).get = async (fullUrl: string) => {
      if (!fullUrl.includes('/catalog/movie/tmdb.language/genre=English')) return null;
      const skip = Number(/[?&]skip=(\d+)/.exec(fullUrl)?.[1] ?? 0);
      if (skip >= totalRaw) return JSON.stringify({ metas: [] });
      if (skip === 20 && failSecond) return null;
      return tmdbList(Math.min(20, totalRaw - skip), skip);
    };
    const extra = (skip: number): string => `lang:English&genre=Drama&sort=rated${skip ? `&skip=${skip}` : ''}`;
    await assert.rejects(cat.list('movie', extra(0)), /temporarily/i, 'partial sorted snapshot is not published');
    failSecond = false;
    const p0 = (await cat.list('movie', extra(0)))!;
    const p1 = (await cat.list('movie', extra(50)))!;
    const all = [...p0, ...p1];
    assert.equal(all.length, 60);
    assert.equal(new Set(all.map((t) => t.id)).size, 60);
    for (let i = 1; i < all.length; i++) assert.ok(Number(all[i - 1].rating) >= Number(all[i].rating));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('malformed upstream body is retryable and is not cached as an empty end', async () => {
  const { cat, tmp } = makeCat();
  try {
    let good = false;
    (cat as unknown as { get: (u: string, keep?: boolean) => Promise<string | null> }).get = async (fullUrl: string) => {
      if (!fullUrl.includes('/catalog/movie/tmdb.language/genre=English')) return null;
      if (!good) return '<html>not json</html>';
      const skip = Number(/[?&]skip=(\d+)/.exec(fullUrl)?.[1] ?? 0);
      return tmdbList(Math.max(0, 20 - skip), skip);
    };
    await assert.rejects(cat.list('movie', 'lang:English&genre=Drama'), /temporarily/i);
    good = true;
    const recovered = (await cat.list('movie', 'lang:English&genre=Drama'))!;
    assert.equal(recovered.length, 20);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('brand and generic first-page transient failures throw rather than EOF', async () => {
  const { cat, tmp } = makeCat();
  try {
    (cat as unknown as { getMirror: (urls: string[]) => Promise<string | null> }).getMirror = async () => null;
    await assert.rejects(cat.brandPage('brand=x&skip=0'), /temporarily/i);
    const aio = (cat as unknown as { aio: Record<string, unknown> }).aio;
    aio.base = () => 'http://aio.test';
    aio.forList = async () => 'http://aio.test/page';
    aio.readUrlPage = async () => null;
    await assert.rejects(cat.list('movie', ''), /temporarily/i);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('catalog list route throws on a null catalog result instead of replying []', async () => {
  const catalogResponseCache = new PrecompressedCache(16, 1024 * 1024, 60_000);
  const fakeCtx = {
    catalog: {
      aio: { homeRows: async () => [], validate: async () => ({ ok: false }) },
      rows: () => [],
      list: async () => null
    }
  };
  const app = express();
  mountCatalogRoutes(app as never, {
    ctx: fakeCtx as never,
    catalogResponseCache,
    getCatalogRev: () => 'rev1',
    probedCatalogAddons: new Set<string>()
  } as never);
  const srv = app.listen(0, '127.0.0.1');
  await new Promise<void>((r) => srv.once('listening', r));
  const base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
  try {
    const res = await fetch(`${base}/api/catalog/movie/list?extra=new&skip=50`);
    assert.ok(res.status >= 400, 'null result is an error, not a cached empty EOF');
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

test('anime deep skip beyond the bounded catch-up budget is retryable and never fetches unbounded windows', async () => {
  const { cat, tmp } = makeCat();
  try {
    let calls = 0;
    (cat as unknown as { get: (u: string, keep?: boolean) => Promise<string | null> }).get = async (fullUrl: string) => {
      if (!fullUrl.includes('anime-kitsu.strem.fun/catalog/anime/kitsu-anime-trending')) return null;
      calls += 1;
      const skip = Number(/\/skip=(\d+)/.exec(fullUrl)?.[1] ?? 0);
      return JSON.stringify({ metas: Array.from({ length: 20 }, (_, i) => ({
        imdb_id: `tt${100000 + skip + i}`, name: `A ${skip + i}`, releaseInfo: '2024-06-01', type: 'series'
      })) });
    };
    await assert.rejects(cat.animeTrending('skip=20000'), /retry|temporarily/i);
    assert.ok(calls <= 200 && calls > 40, 'one bounded deep pass');
    const before = calls;
    await assert.rejects(cat.animeTrending('skip=20000'), /retry|temporarily/i);
    assert.ok(calls - before <= 200 && calls > before, 'state advances but each pass stays bounded');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('clearMemo clears the filtered pager cache', async () => {
  const { cat, tmp } = makeCat();
  try {
    (cat as unknown as { get: (u: string, keep?: boolean) => Promise<string | null> }).get = async (fullUrl: string) => {
      if (!fullUrl.includes('/catalog/movie/tmdb.language/genre=English')) return null;
      const skip = Number(/[?&]skip=(\d+)/.exec(fullUrl)?.[1] ?? 0);
      return skip === 0 ? tmdbList(20, 0) : JSON.stringify({ metas: [] });
    };
    await cat.list('movie', 'lang:English&genre=Drama');
    const cache = (cat as unknown as { pagedFilteredCache: Map<string, unknown> }).pagedFilteredCache;
    assert.ok(cache.size > 0);
    cat.clearMemo();
    assert.equal(cache.size, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('personCredits filters unreleased raw credits before applying skip', async () => {
  const { cat, tmp } = makeCat();
  try {
    (cat as unknown as { putParsed: (k: string, v: unknown) => void }).putParsed('personRaw:future star', {
      wikidataDone: true,
      tvmazeDone: true,
      items: [
        { imdb: 'tt1111111', label: 'Future', released: '2999-01-01', series: false },
        { imdb: 'tt2222222', label: 'Older', released: '2020-01-01', series: false },
        { imdb: 'tt3333333', label: 'Newer', released: '2024-01-01', series: false }
      ]
    });
    const page = await cat.personCredits('movie', 'Future Star', 1);
    assert.ok(page.length >= 1);
    assert.equal(page[0].id, 'tt2222222', 'skip=1 lands on the second released credit, not past a future title');
    assert.ok(!page.some((t) => t.id === 'tt1111111'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
