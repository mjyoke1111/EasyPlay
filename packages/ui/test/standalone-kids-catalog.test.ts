import test from 'node:test';
import assert from 'node:assert/strict';
import { memTextCache } from '../src/standalone/store';

type Row = { id: string; name: string; releaseInfo: string; released: string; type: string; genres?: string[] };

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

function brandRows(base: number, count: number, type: 'movie' | 'series'): Row[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `tt${base + i}`,
    name: `Brand ${type} ${i}`,
    releaseInfo: '2010',
    released: '2010-01-01',
    type
  }));
}

function familyRows(base: number, count: number, type: 'movie' | 'series', overlap?: { at: number; id: string }): Row[] {
  return Array.from({ length: count }, (_, i) => ({
    id: overlap && overlap.at === i ? overlap.id : `tt${base + i}`,
    name: `Family ${type} ${i}`,
    releaseInfo: '2020',
    released: '2020-06-01',
    type,
    genres: ['Family']
  }));
}

test('standalone Kids stream pages past the brand prefix into Family (skip supported, deduped, true end)', async () => {
  const type = 'movie';
  const w1 = brandRows(760000, 100, type);
  const w2 = brandRows(760100, 100, type);
  const family = familyRows(860000, 130, type, { at: 3, id: w1[40].id });
  const requested: string[] = [];
  const restore = installHarness((url) => {
    const brand = /\/brands\/kidstitles\/movie-(\d+)\.json/.exec(url);
    if (brand) {
      const n = Number(brand[1]);
      if (n === 1) return new Response(JSON.stringify(w1), { status: 200 });
      if (n === 2) return new Response(JSON.stringify(w2), { status: 200 });
      return new Response('', { status: 404 });
    }
    if (url.includes('/catalog/movie/top/genre=Family')) {
      requested.push(url);
      const m = /[?&]skip=(\d+)/.exec(url);
      const skip = m ? Number(m[1]) : 0;
      return new Response(JSON.stringify({ metas: family.slice(skip, skip + 50) }), { status: 200 });
    }
    return new Response('', { status: 404 });
  });
  try {
    const { handleCatalogRoutes } = await import('../src/standalone/catalog');
    const list = async (skip: number, country = 'ZZ'): Promise<Array<{ id: string }>> =>
      await handleCatalogRoutes(
        '/api/catalog/movie/list',
        'GET',
        new URLSearchParams({ extra: 'kids=movie', skip: String(skip), country }),
        {},
        deps
      ) as Array<{ id: string }>;
    const p0 = await list(0);
    const p100 = await list(100);
    const p200 = await list(200);
    const p300 = await list(300);
    const p329 = await list(329);
    assert.equal(p0.length, 100, 'first brand window');
    assert.equal(p100.length, 100, 'second brand window');
    assert.deepEqual([...p0, ...p100].map((x) => x.id), [...w1, ...w2].map((r) => r.id), 'curated order is the prefix');
    assert.equal(p200.length, 100, 'beyond-prefix page comes from Family');
    assert.equal(p200[0].id, family[0].id, 'seam starts at the first new Family row');
    assert.ok(!p200.some((x) => x.id === w1[40].id), 'a Family row overlapping the prefix is not repeated');
    assert.equal(p300.length, 29, 'Family tail');
    assert.deepEqual(p329, [], 'true end');
    const ids = [...p0, ...p100, ...p200, ...p300].map((x) => x.id);
    assert.equal(ids.length, 329, '200 brand + 130 Family - 1 overlap');
    assert.equal(new Set(ids).size, ids.length, 'pages never overlap or repeat');
    assert.ok(requested.some((u) => /top\/genre=Family&skip=50\.json$/.test(u)), 'standalone Family source honors skip');
  } finally {
    restore();
  }
});

test('standalone Kids TV stream treats a missing later brand window as prefix end', async () => {
  const w1 = brandRows(770000, 100, 'series');
  const family = familyRows(870000, 60, 'series');
  const restore = installHarness((url) => {
    const brand = /\/brands\/kidstitles\/series-(\d+)\.json/.exec(url);
    if (brand) {
      if (Number(brand[1]) === 1) return new Response(JSON.stringify(w1), { status: 200 });
      return new Response('', { status: 404 });
    }
    if (url.includes('/catalog/series/top/genre=Family')) {
      const m = /[?&]skip=(\d+)/.exec(url);
      const skip = m ? Number(m[1]) : 0;
      return new Response(JSON.stringify({ metas: family.slice(skip, skip + 50) }), { status: 200 });
    }
    return new Response('', { status: 404 });
  });
  try {
    const { handleCatalogRoutes } = await import('../src/standalone/catalog');
    const list = async (skip: number): Promise<Array<{ id: string }>> =>
      await handleCatalogRoutes(
        '/api/catalog/series/list',
        'GET',
        new URLSearchParams({ extra: 'kids=series', skip: String(skip), country: 'ZY' }),
        {},
        deps
      ) as Array<{ id: string }>;
    const p0 = await list(0);
    assert.equal(p0.length, 100);
    const p100 = await list(100);
    assert.equal(p100.length, 60, 'missing second brand window does not throw or stop the stream');
    assert.equal(p100[0].id, family[0].id);
    assert.deepEqual(await list(160), [], 'true end');
  } finally {
    restore();
  }
});

test('standalone genre=Family skip support pages raw Cinemeta pages directly', async () => {
  const all = familyRows(880000, 120, 'movie');
  const requested: string[] = [];
  const restore = installHarness((url) => {
    if (!url.includes('/catalog/movie/top/genre=Family')) return new Response('', { status: 404 });
    requested.push(url);
    const m = /[?&]skip=(\d+)/.exec(url);
    const skip = m ? Number(m[1]) : 0;
    return new Response(JSON.stringify({ metas: all.slice(skip, skip + 50) }), { status: 200 });
  });
  try {
    const { handleCatalogRoutes } = await import('../src/standalone/catalog');
    const list = async (skip: number): Promise<Array<{ id: string }>> =>
      await handleCatalogRoutes(
        '/api/catalog/movie/list',
        'GET',
        new URLSearchParams({ extra: 'genre=Family', skip: String(skip), country: 'ZX' }),
        {},
        deps
      ) as Array<{ id: string }>;
    const p0 = await list(0);
    const p50 = await list(50);
    assert.equal(p0.length, 50);
    assert.equal(p50.length, 50);
    assert.equal(p50[0].id, all[50].id, 'skip lands on the next raw page');
    assert.deepEqual([...p0, ...p50].map((x) => x.id), all.slice(0, 100).map((r) => r.id));
    assert.ok(requested.some((u) => /top\/genre=Family&skip=50\.json$/.test(u)), 'skip tail is forwarded to Cinemeta');
  } finally {
    restore();
  }
});

test('standalone Kids stream transient first page is retryable', async () => {
  const w1 = brandRows(780000, 100, 'movie');
  let up = false;
  const restore = installHarness((url) => {
    if (!/\/brands\/kidstitles\/movie-1\.json/.test(url)) return new Response('', { status: 404 });
    return up ? new Response(JSON.stringify(w1), { status: 200 }) : new Response('', { status: 503 });
  });
  try {
    const { handleCatalogRoutes } = await import('../src/standalone/catalog');
    const list = async (): Promise<Array<{ id: string }>> =>
      await handleCatalogRoutes(
        '/api/catalog/movie/list',
        'GET',
        new URLSearchParams({ extra: 'kids=movie', skip: '0', country: 'ZW' }),
        {},
        deps
      ) as Array<{ id: string }>;
    let threw = false;
    try { await list(); } catch { threw = true; }
    assert.equal(threw, true, 'first brand window failure throws instead of returning a false end');
    up = true;
    const p0 = await list();
    assert.equal(p0.length, 100, 'same request recovers on retry');
  } finally {
    restore();
  }
});

test('standalone Kids stream treats a malformed 200 Family page as retryable, not as the end', async () => {
  const w1 = brandRows(790000, 100, 'movie');
  const family = familyRows(890000, 30, 'movie');
  let malformed = true;
  const restore = installHarness((url) => {
    const brand = /\/brands\/kidstitles\/movie-(\d+)\.json/.exec(url);
    if (brand) {
      return Number(brand[1]) === 1
        ? new Response(JSON.stringify(w1), { status: 200 })
        : new Response('', { status: 404 });
    }
    if (url.includes('/catalog/movie/top/genre=Family')) {
      if (malformed) return new Response('<html>temporary gateway page</html>', { status: 200 });
      const m = /[?&]skip=(\d+)/.exec(url);
      const skip = m ? Number(m[1]) : 0;
      return new Response(JSON.stringify({ metas: family.slice(skip, skip + 50) }), { status: 200 });
    }
    return new Response('', { status: 404 });
  });
  try {
    const { handleCatalogRoutes } = await import('../src/standalone/catalog');
    const list = async (skip: number): Promise<Array<{ id: string }>> =>
      await handleCatalogRoutes(
        '/api/catalog/movie/list',
        'GET',
        new URLSearchParams({ extra: 'kids=movie', skip: String(skip), country: 'ZV' }),
        {},
        deps
      ) as Array<{ id: string }>;
    await assert.rejects(list(100), /temporarily|catalog/i);
    malformed = false;
    const retry = await list(100);
    assert.equal(retry.length, 30, 'the same seam page recovers after the bad body');
    assert.equal(retry[0].id, family[0].id);
  } finally {
    restore();
  }
});

test('standalone Kids stream reports a clean finite end at the 20k safety cap', async () => {
  const restore = installHarness(() => new Response('', { status: 500 }));
  try {
    const { handleCatalogRoutes } = await import('../src/standalone/catalog');
    const rows = await handleCatalogRoutes(
      '/api/catalog/movie/list',
      'GET',
      new URLSearchParams({ extra: 'kids=movie', skip: '20000', country: 'ZQ' }),
      {},
      deps
    );
    assert.deepEqual(rows, []);
  } finally {
    restore();
  }
});
