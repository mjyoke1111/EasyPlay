import test from 'node:test';
import assert from 'node:assert/strict';
import { createCatalogFeed } from '../src/screens/catalog-feed';

type Item = { id: string };
const keyOf = (x: Item): string => x.id;
const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

function items(from: number, count: number): Item[] {
  return Array.from({ length: count }, (_, i) => ({ id: `i${from + i}` }));
}

function make(fetchImpl: (skip: number) => Promise<Item[]>, extra: Partial<Parameters<typeof createCatalogFeed<Item>>[0]> = {}) {
  const feed = createCatalogFeed<Item>({
    scope: 's',
    fetchPage: fetchImpl,
    keyOf,
    want: 20,
    ...extra
  });
  return feed;
}

test('feed starts from a 24-row seed and resumes at raw offset 24 (not 50), keeping the whole last batch', async () => {
  const seenSkips: number[] = [];
  const feed = make(async (skip) => {
    seenSkips.push(skip);
    if (skip >= 80) return [];
    return items(skip, 50);
  }, { initialItems: items(0, 24) });

  assert.equal(feed.state.items.length, 24);
  feed.request();
  await flush();
  assert.deepEqual(seenSkips, [24], 'first request uses raw skip equal to the seed length');
  assert.equal(feed.state.items.length, 74, 'all 50 rows of the batch are kept (24 + 50)');
  assert.equal(feed.state.done, false);
});

test('feed keeps the full terminal batch: done is set but the rows are not dropped', async () => {
  const feed = make(async (skip) => (skip === 0 ? items(0, 30) : []));
  feed.request();
  await flush();
  assert.equal(feed.state.items.length, 30);
  assert.equal(feed.state.done, false, '30 rows with want=20 ends the pass, not the source');

  feed.request();
  await flush();
  assert.equal(feed.state.done, true);
  assert.equal(feed.state.items.length, 30, 'terminal empty page keeps earlier rows');
});

test('feed: a fetch error sets stalled and does not advance the cursor or auto-retry', async () => {
  let calls = 0;
  let fail = true;
  const seenSkips: number[] = [];
  const feed = make(async (skip) => {
    calls += 1;
    seenSkips.push(skip);
    if (fail) throw new Error('down');
    return items(skip, 20);
  });
  feed.request();
  await flush();
  assert.equal(feed.state.stalled, true);
  assert.equal(feed.state.items.length, 0);
  assert.equal(feed.state.done, false, 'an error is not an end');
  const callsAfterError = calls;

  // Auto path must not loop while stalled.
  feed.request();
  await flush();
  assert.equal(calls, callsAfterError, 'auto loadMore is a no-op while stalled');

  // Explicit retry clears the guard and starts again at skip 0.
  fail = false;
  feed.request(true);
  await flush();
  assert.equal(feed.state.items.length, 20, 'retry delivers rows');
  assert.equal(seenSkips[seenSkips.length - 1], 0, 'cursor stayed at 0 through the failure');
});

test('feed: stale response after reset is discarded (no flash of old data)', async () => {
  let releaseOld = (): void => undefined;
  const oldGate = new Promise<void>((r) => { releaseOld = r; });
  const calls: string[] = [];
  let first = true;
  const feed = make(async (skip) => {
    calls.push(`call${calls.length + 1}:skip${skip}`);
    if (first) {
      first = false;
      await oldGate;
      return items(100, 5);
    }
    return items(0, 7);
  });
  feed.request();
  // Reset while the old request is in flight.
  feed.reset(items(0, 3));
  releaseOld();
  await flush();
  assert.equal(feed.state.items.length, 3, 'old response (5 stale rows) was ignored after reset');
  assert.deepEqual(feed.state.items.map((x) => x.id), ['i0', 'i1', 'i2']);
});

test('feed: adopting a late seed is refused once paging has produced rows', async () => {
  const feed = make(async (skip) => items(skip, 10));
  feed.request();
  await flush();
  assert.ok(feed.state.items.length >= 10, 'rows were fetched');
  const adopted = feed.adoptSeed(items(500, 24));
  assert.equal(adopted, false, 'late seed must not replace rows already fetched');
  assert.equal(feed.state.items[0].id, 'i0');
});

test('feed: late seed is adopted while the feed is untouched (bootstrap after mount)', async () => {
  const gate = new Promise<void>(() => undefined);
  const feed = make(async () => { await gate; return []; }, { want: 20 });
  const adopted = feed.adoptSeed(items(0, 24));
  assert.equal(adopted, true);
  assert.equal(feed.state.items.length, 24);
});

test('feed: sparse window sets stalled (retryable) and cursor advanced stays advanced', async () => {
  const seenSkips: number[] = [];
  // 8 pages where every 5th row is accepted, then a normal page.
  const feed = make(async (skip) => {
    seenSkips.push(skip);
    // 20-row raw pages; only one row per page passes accept: extremely sparse.
    return items(skip, 20);
  }, { accept: (x) => Number(x.id.slice(1)) % 25 === 0 });
  feed.request();
  await flush();
  assert.equal(feed.state.stalled, true, 'a sparse run stops with a retry instead of looping forever');
  assert.equal(feed.state.done, false, 'sparse stop is not a fake end');
  assert.ok(seenSkips.length <= 12, 'bounded per pass');
});
