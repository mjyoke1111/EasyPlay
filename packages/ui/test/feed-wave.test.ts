import test from 'node:test';
import assert from 'node:assert/strict';
import {
  catalogTitleKey,
  loadCatalogPage,
  mergeCatalogItems
} from '../src/screens/catalog-paging';
import {
  createCatalogFeed,
  retryStalledCatalogFeeds
} from '../src/screens/catalog-feed';

type Item = { id: string; type?: string };
const keyOf = (x: Item): string => x.id;
const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));
const items = (from: number, count: number): Item[] =>
  Array.from({ length: count }, (_, i) => ({ id: `i${from + i}` }));

test('catalogTitleKey matches the shared card identity', () => {
  assert.equal(catalogTitleKey({ type: 'movie', id: 'tt1' }), 'movie:tt1');
  assert.equal(catalogTitleKey({ type: 'series', id: 'tt2' }), 'series:tt2');
});

test('seenKeys skips rescanning existing rows and calls keyOf once per raw row', async () => {
  const existing = items(0, 10_000);
  const incoming = items(10_000, 50);
  const seenKeys = new Set<string>(existing.map(keyOf));
  let keyCalls = 0;
  const countingKey = (x: Item): string => { keyCalls += 1; return keyOf(x); };
  const res = await loadCatalogPage({
    cursor: 10_000,
    existing,
    seenKeys,
    keyOf: countingKey,
    want: 50,
    fetchPage: async () => incoming
  });
  assert.deepEqual(res.items.map(keyOf), incoming.map(keyOf));
  assert.equal(keyCalls, 50, 'existing 10k rows were not rescanned');
  for (const it of incoming) assert.ok(seenKeys.has(keyOf(it)), 'accepted keys committed on success');
});

test('seenKeys is not mutated when a pass fails or is cancelled, so retry recovers the rows', async () => {
  const seenKeys = new Set<string>();
  let fail = true;
  let cancelled = false;
  await assert.rejects(() => loadCatalogPage({
    cursor: 0,
    existing: [],
    seenKeys,
    keyOf,
    want: 2,
    fetchPage: async () => {
      if (fail) throw new Error('offline');
      return [{ id: 'a' }, { id: 'b' }];
    }
  }));
  assert.equal(seenKeys.size, 0, 'failed pass did not commit keys');

  fail = false;
  const cancelledPage = await loadCatalogPage({
    cursor: 0,
    existing: [],
    seenKeys,
    keyOf,
    isCancelled: () => cancelled,
    fetchPage: async () => {
      cancelled = true;
      return [{ id: 'a' }, { id: 'b' }];
    }
  });
  assert.deepEqual(cancelledPage.items, []);
  assert.equal(seenKeys.size, 0, 'cancelled pass did not commit keys');

  cancelled = false;
  const retry = await loadCatalogPage({
    cursor: 0,
    existing: [],
    seenKeys,
    keyOf,
    want: 2,
    fetchPage: async () => [{ id: 'a' }, { id: 'b' }]
  });
  assert.deepEqual(retry.items.map(keyOf), ['a', 'b']);
  assert.deepEqual([...seenKeys].sort(), ['a', 'b']);
});

test('incremental feed dedupe matches mergeCatalogItems and normalizes duplicate seeds once', async () => {
  const seed: Item[] = [{ id: 'a' }, { id: 'b' }, { id: 'a' }, { id: '' }];
  const skips: number[] = [];
  const feed = createCatalogFeed<Item>({
    scope: 'w',
    keyOf,
    want: 2,
    prefetchPages: 0,
    initialItems: seed,
    fetchPage: async (skip) => {
      skips.push(skip);
      return skip === 4 ? [{ id: 'b' }, { id: 'c' }, { id: 'c' }, { id: 'd' }] : [];
    }
  });
  assert.deepEqual(feed.state.items.map(keyOf), ['a', 'b'], 'seed normalized before any fetch');
  feed.request();
  await flush();
  assert.deepEqual(skips, [4], 'raw cursor stays at the raw seed length, not the deduped length');
  assert.deepEqual(feed.state.items.map(keyOf), ['a', 'b', 'c', 'd']);
  const expected = mergeCatalogItems(
    [{ id: 'a' }, { id: 'b' }, { id: 'a' }, { id: '' }],
    [{ id: 'b' }, { id: 'c' }, { id: 'c' }, { id: 'd' }],
    keyOf
  );
  assert.deepEqual(feed.state.items.map(keyOf), expected.map(keyOf));
  assert.equal(feed.state.done, false);
  feed.request();
  await flush();
  assert.deepEqual(skips, [4, 8]);
  assert.equal(feed.state.done, true);
  assert.deepEqual(feed.state.items.map(keyOf), ['a', 'b', 'c', 'd']);
});

test('reset clears incremental keys so rows from the new scope are never dropped', async () => {
  let scopeRows: Item[] = [{ id: 'old0' }];
  const feed = createCatalogFeed<Item>({
    scope: 'a',
    keyOf,
    want: 10,
    prefetchPages: 0,
    fetchPage: async (skip) => (scopeRows[skip] ? [scopeRows[skip]] : [])
  });
  feed.request();
  await flush();
  assert.deepEqual(feed.state.items.map(keyOf), ['old0']);

  scopeRows = [{ id: 'old0' }, { id: 'new1' }];
  feed.reset([]);
  feed.request();
  await flush();
  assert.deepEqual(feed.state.items.map(keyOf), ['old0', 'new1'], 'same id from new scope is kept');
});

test('accept filters still guarantee the feed holds only accepted rows', async () => {
  const raw = [
    { id: 'm1', type: 'movie' },
    { id: 's1', type: 'series' },
    { id: 'm2', type: 'movie' }
  ];
  const feed = createCatalogFeed<Item>({
    scope: 'a',
    keyOf: (x) => `${x.type}:${x.id}`,
    want: 10,
    prefetchPages: 0,
    accept: (x) => x.type === 'movie',
    fetchPage: async (skip) => (skip === 0 ? raw : [])
  });
  feed.request();
  await flush();
  assert.deepEqual(feed.state.items.map((x) => x.id), ['m1', 'm2']);
});

test('retryStalledCatalogFeeds retries only stalled feeds that have not ended', () => {
  const calls: string[] = [];
  const feeds = [
    { done: false, stalled: true, retry: () => calls.push('stalled') },
    { done: false, stalled: false, retry: () => calls.push('healthy') },
    { done: true, stalled: true, retry: () => calls.push('done') }
  ];
  retryStalledCatalogFeeds(feeds);
  assert.deepEqual(calls, ['stalled']);
});
