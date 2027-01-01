import test from 'node:test';
import assert from 'node:assert/strict';
import { K, getSettings, memTextCache, setSettings, fetchExternalText } from '../src/standalone/store';
import { getRaceStats } from '../src/standalone/racer';

const lsMap = new Map<string, string>();
const ls = {
  get length() { return lsMap.size; },
  key(i: number) { return Array.from(lsMap.keys())[i] ?? null; },
  getItem(k: string) { return lsMap.has(k) ? lsMap.get(k)! : null; },
  setItem(k: string, v: string) { lsMap.set(k, v); },
  removeItem(k: string) { lsMap.delete(k); },
  clear() { lsMap.clear(); }
};

function installHarness(fetchImpl?: (url: string) => Response | Promise<Response>) {
  const prevWinDesc = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const prevFetchDesc = Object.getOwnPropertyDescriptor(globalThis, 'fetch');
  const prevLsDesc = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { setTimeout, clearTimeout, localStorage: ls }
  });
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: ls });
  if (fetchImpl) {
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      value: async (input: RequestInfo | URL) => fetchImpl(String(input))
    });
  }
  memTextCache.clear();
  lsMap.clear();
  return () => {
    if (prevFetchDesc) Object.defineProperty(globalThis, 'fetch', prevFetchDesc);
    else delete (globalThis as Record<string, unknown>).fetch;
    if (prevLsDesc) Object.defineProperty(globalThis, 'localStorage', prevLsDesc);
    else delete (globalThis as Record<string, unknown>).localStorage;
    if (prevWinDesc) Object.defineProperty(globalThis, 'window', prevWinDesc);
    else delete (globalThis as Record<string, unknown>).window;
  };
}

const deps = { getSportsChannelsList: async () => ({ channels: [] }) };

test('getSettings reuses parsed settings until storage text changes', () => {
  const restore = installHarness();
  try {
    ls.setItem(K.settings, JSON.stringify({ theme: 'dark' }));
    const a = getSettings();
    const b = getSettings();
    assert.equal(a.theme, 'dark');
    assert.equal(a.smartAutoPlay, true);
    assert.strictEqual(a, b, 'unchanged storage returns the memoized object');

    const saved = setSettings({ theme: 'light' });
    assert.equal(saved.theme, 'light');
    const c = getSettings();
    assert.equal(c.theme, 'light');
    assert.notStrictEqual(a, c);

    // External storage edits (another tab / direct write) invalidate the memo.
    ls.setItem(K.settings, JSON.stringify({ theme: 'sepia' }));
    assert.equal(getSettings().theme, 'sepia');
  } finally {
    restore();
  }
});

test('standalone SWR writes honor the key cap and evict the oldest entry', async () => {
  const restore = installHarness(async () => new Response('fresh-body', { status: 200 }));
  try {
    const prefix = 'easyplay.sa.swr.v1:';
    const now = Date.now();
    for (let i = 0; i < 60; i++) {
      ls.setItem(prefix + 'https://old.test/' + i, JSON.stringify({ at: now - 60_000 + i, text: 'old-' + i }));
    }
    const text = await fetchExternalText('https://new.test/page', { force: true });
    assert.equal(text, 'fresh-body');
    const keys = Array.from(lsMap.keys()).filter((k) => k.startsWith(prefix));
    assert.equal(keys.length, 48, 'never exceeds the 48-entry SWR cap');
    assert.equal(lsMap.has(prefix + 'https://old.test/0'), false, 'oldest entry evicted first');
    assert.equal(lsMap.has(prefix + 'https://new.test/page'), true, 'new entry retained');
  } finally {
    restore();
  }
});

test('getRaceStats reflects updated raceStats storage after memoization', () => {
  const restore = installHarness();
  try {
    const now = 1_000_000;
    ls.setItem(K.raceStats, JSON.stringify({ 'www.Alpha.test': { wins: 3, fails: 1, avgMs: 800 } }));
    const a = getRaceStats(now);
    assert.equal(a['alpha.test']?.wins, 3);
    assert.equal(a['alpha.test']?.avgMs, 800);

    ls.setItem(K.raceStats, JSON.stringify({ 'beta.test': { wins: 5, fails: 0, avgMs: 400 } }));
    const b = getRaceStats(now);
    assert.equal(b['alpha.test'], undefined);
    assert.equal(b['beta.test']?.wins, 5);
  } finally {
    restore();
  }
});

test('catalog list refetches once when the cached body is malformed JSON', async () => {
  let calls = 0;
  const restore = installHarness(async () => {
    calls += 1;
    if (calls === 1) return new Response('<html>gateway</html>', { status: 200 });
    return new Response(JSON.stringify({ metas: [{ id: 'tt1234567', name: 'Good Title', releaseInfo: '2024' }] }), { status: 200 });
  });
  try {
    const { handleCatalogRoutes } = await import('../src/standalone/catalog');
    const rows = await handleCatalogRoutes('/api/catalog/movie/list', 'GET', new URLSearchParams('extra='), {}, deps) as Array<{ id: string; name: string }>;
    assert.equal(calls, 2, 'malformed body triggers one forced refetch');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].id, 'tt1234567');
  } finally {
    restore();
  }
});

test('addon manifest probe extracts catalogs and skips required-search catalogs', async () => {
  const manifest = {
    name: 'Demo Addon',
    catalogs: [
      { type: 'movie', id: 'top', name: 'Top Movies', extra: [{ name: 'genre', isRequired: true, options: ['Action', 'Drama'] }] },
      { type: 'series', id: 'search', name: 'Search', extra: [{ name: 'search', isRequired: true }] },
      { type: 'anime', id: 'airing', name: 'Airing' }
    ]
  };
  const restore = installHarness(async () => new Response(JSON.stringify(manifest), { status: 200 }));
  try {
    const { handleCatalogRoutes } = await import('../src/standalone/catalog');
    const res = await handleCatalogRoutes('/api/addons/catalog/probe', 'POST', new URLSearchParams(), { url: 'https://addon.test/manifest.json' }, deps) as {
      ok: boolean; name: string; catalogs: Array<{ id: string; name: string; defaultExtra?: string; type: string }>;
    };
    assert.equal(res.ok, true);
    assert.equal(res.name, 'Demo Addon');
    assert.equal(res.catalogs.length, 2);
    assert.equal(res.catalogs[0].id, 'top');
    assert.equal(res.catalogs[0].defaultExtra, 'genre=Action');
    assert.equal(res.catalogs[1].type, 'anime');
  } finally {
    restore();
  }
});
