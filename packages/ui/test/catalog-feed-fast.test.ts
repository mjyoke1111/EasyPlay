import test from 'node:test';
import assert from 'node:assert/strict';
import { createCatalogFeed } from '../src/screens/catalog-feed';

type Item = { id: string };
const keyOf = (x: Item): string => x.id;
const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));
async function settle(): Promise<void> {
  await tick();
  await tick();
}

function items(from: number, count: number): Item[] {
  return Array.from({ length: count }, (_, i) => ({ id: `i${from + i}` }));
}

test('prefetch: upcoming pages load after the first page and demand consumes them without refetching', async () => {
  const calls: Array<{ skip: number; priority: string | undefined }> = [];
  const feed = createCatalogFeed<Item>({
    scope: 's',
    keyOf,
    want: 20,
    prefetchPages: 2,
    fetchPage: async (skip, opts) => {
      calls.push({ skip, priority: opts?.priority });
      if (skip >= 100) return [];
      return items(skip, 20);
    }
  });

  feed.request();
  await settle();
  assert.deepEqual(calls.map((c) => c.skip), [0, 20, 40], 'first page plus two look-ahead pages');
  assert.deepEqual(calls.map((c) => c.priority), [undefined, 'low', 'low'], 'look-ahead runs at low priority');
  assert.equal(feed.state.items.length, 20);
  assert.equal(feed.inflight, false);

  feed.request();
  await settle();
  assert.equal(calls.filter((c) => c.skip === 20).length, 1, 'prefetched page 20 was consumed, not fetched again');
  assert.equal(feed.state.items.length, 40);
  assert.equal(feed.state.items[20].id, 'i20');
  assert.equal(calls.filter((c) => c.skip === 40).length, 1, 'ready page 40 stayed in the look-ahead buffer');
  assert.ok(calls.some((c) => c.skip === 60 && c.priority === 'low'), 'look-ahead refilled after consumption');
});

test('prefetch: look-ahead is bounded and stops while idle', async () => {
  const calls: number[] = [];
  const feed = createCatalogFeed<Item>({
    scope: 's',
    keyOf,
    want: 20,
    prefetchPages: 1,
    fetchPage: async (skip) => {
      calls.push(skip);
      return skip >= 200 ? [] : items(skip, 20);
    }
  });

  feed.request();
  await settle();
  await settle();
  assert.deepEqual(calls, [0, 20], 'one demand page plus one prefetched page');
  await new Promise((r) => setTimeout(r, 15));
  await settle();
  assert.deepEqual(calls, [0, 20], 'no endless background loop without demand');
});

test('prefetch: reset ignores ready prefetched pages from the old scope at the same raw offset', async () => {
  let scope = 'old';
  const calls: Array<{ skip: number; scope: string }> = [];
  const feed = createCatalogFeed<Item>({
    scope: 'old',
    keyOf,
    want: 20,
    prefetchPages: 2,
    fetchPage: async (skip) => {
      calls.push({ skip, scope });
      if (scope === 'old') {
        if (skip === 0) return items(0, 20);
        return items(200 + skip, 20);
      }
      if (skip === 20) return [{ id: 'new20' }];
      return [];
    }
  });

  feed.request();
  await settle();
  assert.ok(calls.some((c) => c.skip === 20 && c.scope === 'old'), 'old scope prefetched skip 20');

  scope = 'new';
  feed.reset(Array.from({ length: 20 }, (_, i) => ({ id: `seed${i}` })));
  feed.request();
  await settle();
  assert.equal(calls.filter((c) => c.skip === 20 && c.scope === 'new').length, 1, 'new scope refetches skip 20');
  assert.deepEqual(feed.state.items.slice(20).map((x) => x.id), ['new20']);
  assert.ok(!feed.state.items.some((x) => x.id.startsWith('i')), 'stale prefetched rows never merged');
});

test('prefetch: failure does not spin or poison; demand retries once and only a real failure stalls', async () => {
  const calls: number[] = [];
  let failAt20 = true;
  const feed = createCatalogFeed<Item>({
    scope: 's',
    keyOf,
    want: 20,
    fetchPage: async (skip) => {
      calls.push(skip);
      if (skip === 20 && failAt20) throw new Error('down');
      if (skip >= 40) return [];
      return items(skip, 20);
    }
  });

  feed.request();
  await settle();
  assert.deepEqual(calls, [0, 20], 'single failed background attempt, no spin');
  assert.equal(feed.state.stalled, false, 'prefetch failure does not stall the feed');
  assert.equal(feed.state.loading, false);
  assert.equal(feed.state.items.length, 20);
  await settle();
  assert.deepEqual(calls, [0, 20], 'failed prefetch does not auto-retry while idle');

  feed.request();
  await settle();
  assert.deepEqual(calls, [0, 20, 20], 'demand retried the failed cursor exactly once');
  assert.equal(feed.state.stalled, true, 'stalled only after a real failed demand');
  assert.equal(feed.state.items.length, 20);

  feed.request();
  await settle();
  assert.deepEqual(calls, [0, 20, 20], 'auto loadMore is a no-op while stalled');

  failAt20 = false;
  feed.request(true);
  await settle();
  assert.equal(feed.state.stalled, false);
  assert.equal(feed.state.items.length, 40);
  assert.equal(calls.filter((c) => c === 20).length, 3, 'prefetch fail + demand fail + demand retry success');
});

test('prefetch: done shares a pending prefetched page, terminates, and stops further prefetch', async () => {
  let releaseEmpty = (): void => undefined;
  const gate = new Promise<void>((r) => { releaseEmpty = r; });
  const calls: Array<{ skip: number; priority: string | undefined }> = [];
  const feed = createCatalogFeed<Item>({
    scope: 's',
    keyOf,
    want: 20,
    fetchPage: async (skip, opts) => {
      calls.push({ skip, priority: opts?.priority });
      if (skip === 0) return items(0, 20);
      if (skip === 20) { await gate; return []; }
      return items(skip, 20);
    }
  });

  feed.request();
  await settle();
  assert.deepEqual(calls.map((c) => c.skip), [0, 20], 'page 20 prefetched in flight');

  feed.request();
  await settle();
  assert.equal(calls.filter((c) => c.skip === 20).length, 1, 'demand shared the in-flight prefetch instead of duplicating it');
  assert.equal(feed.state.loading, true);
  assert.equal(feed.state.done, false);

  releaseEmpty();
  await settle();
  assert.equal(feed.state.done, true);
  assert.equal(feed.state.loading, false);
  assert.equal(feed.state.items.length, 20);
  assert.deepEqual(calls.map((c) => c.skip), [0, 20], 'done did not trigger more look-ahead');

  feed.request();
  feed.request(true);
  await settle();
  assert.deepEqual(calls.map((c) => c.skip), [0, 20], 'done means no further fetches');
});

test('prefetch: a rejecting in-flight look-ahead is retried once by the demand pass', async () => {
  let releaseGate = (): void => undefined;
  const gate = new Promise<void>((r) => { releaseGate = r; });
  let skip20Calls = 0;
  const feed = createCatalogFeed<Item>({
    scope: 's',
    keyOf,
    want: 20,
    prefetchPages: 1,
    fetchPage: async (skip) => {
      if (skip === 0) return items(0, 20);
      if (skip === 20) {
        skip20Calls += 1;
        if (skip20Calls === 1) {
          await gate;
          throw new Error('prefetch failed');
        }
        return items(20, 20);
      }
      return [];
    }
  });

  feed.request();
  await settle();
  assert.equal(skip20Calls, 1, 'prefetch is in flight at skip 20');

  feed.request();
  await settle();
  assert.equal(feed.state.loading, true, 'demand waits on the shared in-flight prefetch');
  releaseGate();
  await settle();

  assert.equal(skip20Calls, 2, 'demand retried the failed prefetch once');
  assert.equal(feed.state.stalled, false, 'the fresh retry satisfied demand');
  assert.equal(feed.state.loading, false);
  assert.deepEqual(feed.state.items.slice(20).map((x) => x.id), items(20, 20).map((x) => x.id));
});
