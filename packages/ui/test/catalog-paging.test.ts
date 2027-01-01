import test from 'node:test';
import assert from 'node:assert/strict';
import { loadCatalogPage, mergeCatalogItems } from '../src/screens/catalog-paging';

const title = (id: string, extra: Record<string, unknown> = {}) => ({ id, ...extra });
const key = (x: { id: string }) => x.id;

test('loadCatalogPage advances raw cursor and pages to page two', async () => {
  const pages = [['1','2','3'], ['4','5','6']];
  const calls: number[] = [];
  const res = await loadCatalogPage({ cursor: 0, existing: [], fetchPage: async (s) => { calls.push(s); return (pages[s / 3] ?? []).map((id) => title(id)); }, keyOf: key, want: 4 });
  assert.deepEqual(calls, [0, 3]);
  // The whole last batch is kept: nothing is silently dropped.
  assert.deepEqual(res.items.map((x) => x.id), ['1','2','3','4','5','6']);
  assert.equal(res.cursor, 6);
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
  // A page identical to the previous one means the source is ignoring skip:
  // stop after the first repeat instead of burning a dozen requests.
  assert.equal(calls, 2);
  assert.deepEqual(res.items, []);
  assert.equal(res.done, true);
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
