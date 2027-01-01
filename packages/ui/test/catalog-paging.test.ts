import test from 'node:test';
import assert from 'node:assert/strict';
import { loadCatalogPage, mergeCatalogItems } from '../src/screens/catalog-paging';

const title = (id: string, extra: Record<string, unknown> = {}) => ({ id, ...extra });
const key = (x: { id: string }) => x.id;

test('loadCatalogPage advances raw cursor and pages to page two, keeping the whole last batch', async () => {
  const pages = [['1','2','3'], ['4','5','6']];
  const calls: number[] = [];
  const res = await loadCatalogPage({ cursor: 0, existing: [], fetchPage: async (s) => { calls.push(s); return (pages[s / 3] ?? []).map((id) => title(id)); }, keyOf: key, want: 4 });
  assert.deepEqual(calls, [0, 3]);
  assert.deepEqual(res.items.map((x) => x.id), ['1','2','3','4','5','6']);
  assert.equal(res.cursor, 6);
  assert.equal(res.done, false);
  assert.equal(res.stoppedEarly, false);
});

test('loadCatalogPage keeps advancing when a page is fully filtered out', async () => {
  const pages = [['adult1','adult2'], ['adult3'], ['kid1','adult4'], ['kid2']];
  const calls: number[] = [];
  const res = await loadCatalogPage({
    cursor: 0, existing: [], keyOf: key, want: 2,
    accept: (x) => x.id.startsWith('kid'),
    fetchPage: async (s) => {
      calls.push(s);
      let at = 0;
      for (const p of pages) { if (s === at) return p.map((id) => title(id)); at += p.length; }
      return [];
    }
  });
  assert.deepEqual(res.items.map((x) => x.id), ['kid1','kid2']);
  assert.deepEqual(calls, [0, 2, 3, 5]);
  assert.equal(res.cursor, 6);
});

test('loadCatalogPage stops on repeated page, does not loop forever', async () => {
  let calls = 0;
  const res = await loadCatalogPage({
    cursor: 0, existing: [title('a'), title('b')], keyOf: key, want: 2,
    fetchPage: async () => { calls += 1; return [title('a'), title('b')]; },
    maxEmptyPages: 3
  });
  // The second identical response means the source ignores skip: stop there,
  // report the end, and never re-fetch it in later passes.
  assert.equal(calls, 2);
  assert.deepEqual(res.items, []);
  assert.equal(res.done, true);
});

test('loadCatalogPage stops on alternating repeated pages too', async () => {
  let calls = 0;
  const pages = [[title('a'), title('b')], [title('c'), title('d')]];
  const res = await loadCatalogPage({
    cursor: 0, existing: [], keyOf: key, want: 20,
    fetchPage: async () => { calls += 1; return pages[(calls - 1) % 2]; }
  });
  assert.equal(calls, 3);
  assert.equal(res.done, true);
  assert.deepEqual(res.items.map((x) => x.id), ['a', 'b', 'c', 'd']);
});

test('loadCatalogPage reports exhausted source', async () => {
  let calls = 0;
  const res = await loadCatalogPage({
    cursor: 0, existing: [], keyOf: key, want: 10,
    fetchPage: async () => { calls += 1; return calls === 1 ? [title('1')] : []; }
  });
  assert.equal(calls, 2);
  assert.equal(res.done, true);
  assert.deepEqual(res.items.map((x) => x.id), ['1']);
});

test('loadCatalogPage stops a sparse filtered run with stoppedEarly, not a fake end', async () => {
  let calls = 0;
  const res = await loadCatalogPage({
    cursor: 0, existing: [], keyOf: key, want: 5, maxEmptyPages: 3,
    accept: (x) => x.id.startsWith('kid'),
    fetchPage: async () => { calls += 1; return [title(`adult${calls}`)]; }
  });
  // One sparse pass is bounded by the empty-page budget, and the caller can
  // ask for more later (the cursor advanced) instead of looping forever.
  assert.equal(calls, 3);
  assert.deepEqual(res.items, []);
  assert.equal(res.cursor, 3);
  assert.equal(res.done, false);
  assert.equal(res.stoppedEarly, true);
});

test('loadCatalogPage yields a sparse run at a finite default budget with the cursor advanced', async () => {
  let calls = 0;
  const res = await loadCatalogPage({
    cursor: 0, existing: [], keyOf: key, want: 2,
    accept: (x) => x.id.startsWith('kid'),
    fetchPage: async (s) => {
      calls += 1;
      if (s >= 60) return s === 60 ? [title('kid1'), title('kid2')] : [];
      return [title(`adult${s}`)];
    }
  });
  // One pass stays bounded on TV, but it must not pose as an end: the caller
  // resumes from the advanced cursor (and auto-continues in the feed).
  assert.equal(calls, 8);
  assert.deepEqual(res.items, []);
  assert.equal(res.cursor, 8);
  assert.equal(res.done, false);
  assert.equal(res.stoppedEarly, true);
});

test('loadCatalogPage bounds one pass by maxPages without declaring the source exhausted', async () => {
  let calls = 0;
  const res = await loadCatalogPage({
    cursor: 0, existing: [], keyOf: key, want: 100, maxPages: 4,
    fetchPage: async (s) => { calls += 1; return [title(`${s}`)]; }
  });
  assert.equal(calls, 4);
  assert.deepEqual(res.items.map((x) => x.id), ['0','1','2','3']);
  assert.equal(res.cursor, 4);
  assert.equal(res.done, false);
  assert.equal(res.stoppedEarly, true);
});

test('loadCatalogPage has no arbitrary cursor cap', async () => {
  const res = await loadCatalogPage({
    cursor: 20000, existing: [], keyOf: key, want: 1,
    fetchPage: async (s) => [title(`at${s}`)]
  });
  assert.deepEqual(res.items.map((x) => x.id), ['at20000']);
  assert.equal(res.cursor, 20001);
});

test('loadCatalogPage leaves cursor and throws when fetch fails so retry works', async () => {
  let fail = true;
  const fetchPage = async (skip: number) => {
    if (fail) throw new Error('offline');
    return skip === 0 ? [title('ok1')] : [];
  };
  const first = await loadCatalogPage({ cursor: 0, existing: [], keyOf: key, fetchPage }).catch((e: Error) => e.message);
  assert.equal(first, 'offline');
  fail = false;
  const retry = await loadCatalogPage({ cursor: 0, existing: [], keyOf: key, fetchPage });
  assert.deepEqual(retry.items.map((x) => x.id), ['ok1']);
});

test('loadCatalogPage cancels stale loads without committing', async () => {
  let cancelled = false;
  const res = await loadCatalogPage({
    cursor: 0, existing: [], keyOf: key,
    isCancelled: () => cancelled,
    fetchPage: async () => { cancelled = true; return [title('stale')]; }
  });
  assert.deepEqual(res.items, []);
  assert.equal(res.cursor, 0);
});

test('mergeCatalogItems dedupes existing and incoming preserving order', () => {
  const out = mergeCatalogItems([title('a'), title('b'), title('a')], [title('b'), title('c'), title('c')], key);
  assert.deepEqual(out.map((x) => x.id), ['a','b','c']);
});
