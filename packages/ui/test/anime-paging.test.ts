import test from 'node:test';
import assert from 'node:assert/strict';
import { memTextCache } from '../src/standalone/store';

test('standalone anime paging advances raw Kitsu windows without gaps or overlaps', async () => {
  const prevWinDesc = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const prevFetchDesc = Object.getOwnPropertyDescriptor(globalThis, 'fetch');

  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { setTimeout, clearTimeout, EasyPlayNative: { getProxyBaseUrl: () => 'http://127.0.0.1:45555' } }
  });

  const seenSkips: number[] = [];
  // Three 20-entry windows: the first window contains only 8 titles with IMDb
  // ids (the rest are dropped by the filter), so positional slicing on the
  // filtered list would misalign. Windows must be requested by raw offset.
  const windows: Record<number, Array<Record<string, unknown>>> = {
    0: [
      ...Array.from({ length: 8 }, (_, i) => ({ id: 'k' + i, imdb_id: `tt10${i}`, name: `Window0 Title ${i}`, releaseInfo: '2010', type: 'series' })),
      ...Array.from({ length: 12 }, (_, i) => ({ id: 'noimdb0-' + i, name: 'No IMDb ' + i, releaseInfo: '2010', type: 'series' }))
    ],
    20: Array.from({ length: 20 }, (_, i) => ({ id: 'k' + (20 + i), imdb_id: `tt20${i}`, name: `Window20 Title ${i}`, releaseInfo: '2011', type: 'series' })),
    40: Array.from({ length: 20 }, (_, i) => ({ id: 'k' + (40 + i), imdb_id: `tt40${i}`, name: `Window40 Title ${i}`, releaseInfo: '2012', type: 'series' })),
    60: Array.from({ length: 20 }, (_, i) => ({ id: 'k' + (60 + i), imdb_id: `tt60${i}`, name: `Window60 Title ${i}`, releaseInfo: '2013', type: 'series' }))
  };
  Object.defineProperty(globalThis, 'fetch', {
    configurable: true,
    value: async (input: RequestInfo | URL) => {
      let url = String(input);
      try { url = decodeURIComponent(url); } catch { /* ignore */ }
      if (url.includes('anime-kitsu.strem.fun/catalog/anime/kitsu-anime-popular')) {
        const m = /skip=(\d+)/.exec(url);
        const skip = m ? Number(m[1]) : 0;
        seenSkips.push(skip);
        return new Response(JSON.stringify({ metas: windows[skip] ?? [] }), { status: 200 });
      }
      return new Response('', { status: 404 });
    }
  });

  memTextCache.clear();
  try {
    const { handleCatalogRoutes } = await import('../src/standalone/catalog');
    const deps = { getSportsChannelsList: async () => ({ channels: [] }) };
    const p1 = await handleCatalogRoutes('/api/catalog/anime/list', 'GET', new URLSearchParams('extra=popular'), {}, deps) as Array<{ id: string }>;
    assert.equal(p1.length, 50);
    assert.equal(p1[0]?.id, 'tt100');
    assert.equal(p1[7]?.id, 'tt107');
    // After the 8 real titles of window 0, window 20 fills positions 8..27.
    assert.equal(p1[8]?.id, 'tt200');
    assert.equal(p1[27]?.id, 'tt2019');
    assert.equal(p1[28]?.id, 'tt400');
    assert.equal(p1[47]?.id, 'tt4019');
    assert.equal(p1[48]?.id, 'tt600');
    assert.equal(p1[49]?.id, 'tt601');
    assert.deepEqual(seenSkips.slice(0, 4), [0, 20, 40, 60]);

    const p2 = await handleCatalogRoutes('/api/catalog/anime/list', 'GET', new URLSearchParams('extra=popular&skip=50'), {}, deps) as Array<{ id: string }>;
    // Page two continues seamlessly from the next filtered item: no overlap, no gap.
    assert.equal(p2.length, 18);
    assert.equal(p2[0]?.id, 'tt602');
    assert.equal(p2[17]?.id, 'tt6019');
    const ids1 = new Set(p1.map((t) => t.id));
    assert.ok(p2.every((t) => !ids1.has(t.id)));

    const p3 = await handleCatalogRoutes('/api/catalog/anime/list', 'GET', new URLSearchParams('extra=popular&skip=100'), {}, deps) as Array<{ id: string }>;
    assert.equal(p3.length, 0, 'exhausted list returns empty rather than repeating');
  } finally {
    if (prevFetchDesc) Object.defineProperty(globalThis, 'fetch', prevFetchDesc);
    else delete (globalThis as Record<string, unknown>).fetch;
    if (prevWinDesc) Object.defineProperty(globalThis, 'window', prevWinDesc);
    else delete (globalThis as Record<string, unknown>).window;
  }
});
