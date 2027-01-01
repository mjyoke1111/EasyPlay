import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CatalogService } from '../src/catalog';
import type { CatalogTitle } from '@easyplay/core';
import type { Logger } from '../src/util';

const noopLog = { info: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined } as unknown as Logger;
const fakeDispatcher = {} as unknown as ConstructorParameters<typeof CatalogService>[1];

function makeCat(): { cat: CatalogService; tmp: string } {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ep-cat-review-'));
  const cat = new CatalogService(tmp, fakeDispatcher, noopLog);
  return { cat, tmp };
}

const row = (id: string, rating: number): CatalogTitle => ({
  id, tmdb: '', type: 'movie', name: id, year: '2020', released: '2020-01-01',
  rating: String(rating), poster: '', background: '', overview: '', runtime: '',
  genres: 'Drama', trailer: '', anime: false, episodes: []
});

test('sorted filtered paging keeps a frozen prefix stable when later windows add better rows', async () => {
  const { cat, tmp } = makeCat();
  try {
    const fetchWindow = async (rawSkip: number): Promise<{ items: CatalogTitle[]; rawCount: number } | null> => {
      if (rawSkip >= 800) return { items: [], rawCount: 0 };
      const high = rawSkip >= 400;
      const base = high ? rawSkip - 400 : rawSkip;
      const items = Array.from({ length: 20 }, (_, i) => row(`${high ? 'high' : 'low'}${base + i}`, high ? 9 : 2));
      return { items, rawCount: 20 };
    };
    const fp = (cat as unknown as {
      filteredPaged: (key: string, skip: number, fetch: typeof fetchWindow, opts?: {
        windowSize?: number; pageSize?: number; sort?: (a: CatalogTitle, b: CatalogTitle) => number;
      }) => Promise<CatalogTitle[] | null>;
    }).filteredPaged.bind(cat);
    const opts = {
      windowSize: 20,
      pageSize: 50,
      sort: (a: CatalogTitle, b: CatalogTitle): number => Number(b.rating) - Number(a.rating)
    };
    const p0 = (await fp('review-sorted', 0, fetchWindow, opts))!;
    assert.equal(p0.length, 50);
    const later = (await fp('review-sorted', 400, fetchWindow, opts))!;
    assert.equal(later.length, 50);
    const p0again = (await fp('review-sorted', 0, fetchWindow, opts))!;
    assert.deepEqual(p0again.map((t) => t.id), p0.map((t) => t.id), 'page 1 must not reorder after later windows are appended');
    assert.deepEqual(p0.map((t) => t.id), Array.from({ length: 50 }, (_, i) => `low${i}`));
    assert.ok(later.some((t) => t.id.startsWith('high')), 'new higher-rated rows appear after the frozen prefix');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('local merged-language cache is not poisoned by a partial rank failure', async () => {
  const { cat, tmp } = makeCat();
  try {
    let failedOnce = false;
    (cat as unknown as { rank: (type: string, spec: string) => Promise<CatalogTitle[] | null> }).rank = async (_type, spec) => {
      if (spec === 'new:Hindi' && !failedOnce) {
        failedOnce = true;
        return null;
      }
      if (spec === 'new:Hindi') return [row('hindi-new', 8)];
      return [row(`row-${spec}`, 2)];
    };
    const first = (await cat.local('movie', 'IN', 0))!;
    assert.ok(first.length > 0, 'partial lists still serve immediately');
    const second = (await cat.local('movie', 'IN', 0))!;
    assert.ok(second.some((t) => t.id === 'hindi-new'), 'the previously failed language is retried on the next request');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
