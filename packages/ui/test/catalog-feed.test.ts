import test from 'node:test';
import assert from 'node:assert/strict';
import { createCatalogFeed, hasLoadableCatalogFeed, loadMoreCatalogFeeds } from '../src/screens/catalog-feed';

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
    prefetchPages: 0,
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

test('feed: scans more than 8 sparse filtered pages to matches without stalling', async () => {
  const seenSkips: number[] = [];
  const feed = make(async (skip) => {
    seenSkips.push(skip);
    if (skip >= 50) return [];
    return items(skip, 5);
  }, { want: 1, accept: (x) => x.id === 'i45' });
  feed.request();
  await flush();
  assert.equal(feed.state.stalled, false, 'sparse pages are scanned, not stalled');
  assert.equal(feed.state.done, false);
  assert.deepEqual(feed.state.items.map((x) => x.id), ['i45']);
  assert.ok(seenSkips.length > 8, 'scanned more than 8 sparse pages in one pass');
  assert.deepEqual(seenSkips.slice(0, 2), [0, 5]);

  // Cursor stayed advanced: the next pass starts past the matched page.
  feed.request();
  await flush();
  assert.equal(seenSkips[seenSkips.length - 1], 50);
  assert.equal(feed.state.done, true);
});

test('feed: an all-filtered first page is skipped and paging continues to later matches', async () => {
  const seenSkips: number[] = [];
  const feed = make(async (skip) => {
    seenSkips.push(skip);
    if (skip === 0) return Array.from({ length: 10 }, (_, i) => ({ id: `adult${i}` })); // all rejected
    if (skip === 10) return Array.from({ length: 10 }, (_, i) => ({ id: `kid${i}` })); // matches
    return [];
  }, { want: 2, accept: (x) => x.id.startsWith('kid') });
  feed.request();
  await flush();
  assert.deepEqual(seenSkips.slice(0, 2), [0, 10]);
  assert.deepEqual(feed.state.items.slice(0, 2).map((x) => x.id), ['kid0', 'kid1']);
  assert.equal(feed.state.stalled, false);
  assert.equal(feed.state.done, false);

  feed.request();
  await flush();
  assert.equal(seenSkips[seenSkips.length - 1], 20, 'cursor advanced past both pages');
  assert.equal(feed.state.done, true);
});

test('feed: one sibling feed error does not block the other sibling', async () => {
  let failA = true;
  const a = make(async (skip) => {
    if (failA) throw new Error('down');
    return items(skip, 5);
  }, { want: 5 });
  const b = make(async (skip) => items(skip, 5), { want: 5 });
  const pager = (f: typeof a): { done: boolean; stalled: boolean; loadMore: () => void } => ({
    get done() { return f.state.done; },
    get stalled() { return f.state.stalled; },
    loadMore: () => f.request()
  });
  const pa = pager(a);
  const pb = pager(b);

  a.request();
  await flush();
  assert.equal(a.state.stalled, true);
  assert.equal(hasLoadableCatalogFeed([pa, pb]), true, 'healthy sibling keeps auto-paging');

  loadMoreCatalogFeeds([pa, pb]);
  await flush();
  assert.equal(b.state.items.length, 5);
  assert.equal(b.state.stalled, false);
  assert.equal(a.state.items.length, 0);

  loadMoreCatalogFeeds([pa, pb]);
  await flush();
  assert.equal(b.state.items.length, 10, 'sibling advances while the failed feed stays stalled');
  assert.equal(a.state.items.length, 0);

  failA = false;
  a.request(true);
  await flush();
  assert.equal(a.state.stalled, false);
  assert.equal(a.state.items.length, 5);
  loadMoreCatalogFeeds([pa, pb]);
  await flush();
  assert.equal(a.state.items.length, 10, 'retry re-armed the failed feed');
  assert.equal(b.state.items.length, 15);
});

test('feed: retry resumes from the advanced cursor and re-arms auto-paging', async () => {
  const seenSkips: number[] = [];
  let fail = false;
  const feed = make(async (skip) => {
    seenSkips.push(skip);
    if (skip === 10 && fail) throw new Error('down');
    return skip >= 30 ? [] : items(skip, 10);
  }, { want: 10 });

  feed.request();
  await flush();
  assert.equal(feed.state.items.length, 10);
  assert.deepEqual(seenSkips, [0]);

  fail = true;
  feed.request();
  await flush();
  assert.equal(feed.state.stalled, true);
  assert.equal(feed.state.done, false, 'an error is not an end');
  assert.deepEqual(seenSkips, [0, 10]);

  feed.request();
  await flush();
  assert.deepEqual(seenSkips, [0, 10], 'auto path does not loop while stalled');

  fail = false;
  feed.request(true);
  await flush();
  assert.equal(feed.state.stalled, false);
  assert.equal(feed.state.items.length, 20);
  assert.deepEqual(seenSkips, [0, 10, 10], 'retry resumed from the advanced cursor');

  feed.request();
  await flush();
  assert.equal(seenSkips[seenSkips.length - 1], 20, 'auto-paging re-armed after retry');
  assert.equal(feed.state.items.length, 30);
});
