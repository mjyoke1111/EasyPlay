import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CatalogService } from '../src/catalog';
import type { Logger } from '../src/util';

const noopLog = { info: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined } as unknown as Logger;
const fakeDispatcher = {} as unknown as ConstructorParameters<typeof CatalogService>[1];

type RawRow = { id: string; name: string; year: string; released: string; type: string; genres?: string[] };

function brandWindow(rows: RawRow[]): string {
  return JSON.stringify({ titles: rows });
}

function brandRows(base: number, count: number, type: 'movie' | 'series'): RawRow[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `tt${base + i}`,
    name: `Brand ${type} ${i}`,
    year: '2010',
    released: '2010-01-01',
    type
  }));
}

function familyRows(base: number, count: number, type: 'movie' | 'series', overlap?: { at: number; id: string }): RawRow[] {
  return Array.from({ length: count }, (_, i) => ({
    id: overlap && overlap.at === i ? overlap.id : `tt${base + i}`,
    name: `Family ${type} ${i}`,
    year: '2020',
    released: '2020-06-01',
    type
  }));
}

function makeCat(): { cat: CatalogService; tmp: string } {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ep-kids-'));
  const cat = new CatalogService(tmp, fakeDispatcher, noopLog);
  return { cat, tmp };
}

function installKidsMocks(
  cat: CatalogService,
  opts: {
    type: 'movie' | 'series';
    brandWindows: Record<number, RawRow[] | null>;
    family: RawRow[];
    requested?: string[];
    failFamily?: () => boolean;
  }
): void {
  (cat as unknown as { getMirror: (urls: string[]) => Promise<string | null> }).getMirror = async (urls: string[]) => {
    const n = Number(/-(\d+)\.json$/.exec(urls[0])?.[1] ?? 0);
    const rows = opts.brandWindows[n];
    return rows ? brandWindow(rows) : null;
  };
  (cat as unknown as { get: (u: string, keep?: boolean) => Promise<string | null> }).get = async (fullUrl: string) => {
    opts.requested?.push(fullUrl);
    if (!fullUrl.includes(`/catalog/${opts.type}/top/genre=Family`)) return null;
    if (opts.failFamily?.()) return null;
    const m = /[?&]skip=(\d+)/.exec(fullUrl);
    const skip = m ? Number(m[1]) : 0;
    return JSON.stringify({
      metas: opts.family.slice(skip, skip + 50).map((r) => ({
        id: r.id, name: r.name, releaseInfo: r.year, released: r.released, type: r.type, genres: r.genres ?? ['Family']
      }))
    });
  };
}

test('server Kids stream pages past the 200-title brand prefix into Family with no duplicates and a true end', async () => {
  for (const type of ['movie', 'series'] as const) {
    const { cat, tmp } = makeCat();
    try {
      const base = type === 'movie' ? 700000 : 750000;
      const familyBase = type === 'movie' ? 800000 : 850000;
      const w1 = brandRows(base, 100, type);
      const w2 = brandRows(base + 100, 100, type);
      const family = familyRows(familyBase, 130, type, { at: 7, id: w1[30].id });
      const requested: string[] = [];
      installKidsMocks(cat, { type, brandWindows: { 1: w1, 2: w2 }, family, requested });

      const extra = `kids=${type}`;
      const p0 = (await cat.list(type, extra))!;
      const p1 = (await cat.list(type, `${extra}&skip=100`))!;
      const p2 = (await cat.list(type, `${extra}&skip=200`))!;
      const p3 = (await cat.list(type, `${extra}&skip=300`))!;
      const p4 = (await cat.list(type, `${extra}&skip=329`))!;

      assert.equal(p0.length, 100, `${type}: first brand window`);
      assert.equal(p1.length, 100, `${type}: second brand window`);
      assert.deepEqual([...p0, ...p1].map((t) => t.id), [...w1, ...w2].map((r) => r.id), `${type}: curated prefix order`);
      assert.equal(p2.length, 100, `${type}: stream continues past the 200-title brand prefix`);
      assert.equal(p2[0].id, family[0].id, `${type}: Family catalog begins at the prefix seam`);
      assert.equal(p3.length, 29, `${type}: final Family tail`);
      assert.deepEqual(p4, [], `${type}: true end after all unique rows`);

      const pages = [p0, p1, p2, p3];
      const all = pages.reduce((n, p) => n + p.length, 0);
      const ids = pages.reduce<string[]>((out, p) => out.concat(p.map((t) => t.id)), []);
      assert.equal(all, 329, `${type}: 200 brand + 130 Family - 1 overlap`);
      assert.equal(new Set(ids).size, all, `${type}: pages never overlap or repeat`);
      assert.equal(ids[ids.length - 1], family[family.length - 1].id, `${type}: final Family row is reachable`);
      assert.ok(requested.some((u) => u.includes('/top/genre=Family.json')), `${type}: Family source starts at its first page`);
      assert.ok(requested.some((u) => /top\/genre=Family&skip=50\.json$/.test(u)), `${type}: Family source honors skip`);
      assert.ok(requested.some((u) => /top\/genre=Family&skip=100\.json$/.test(u)), `${type}: Family paging advances by its own cursor`);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
});

test('server Kids stream treats a missing later brand window as end-of-prefix, not a terminal failure', async () => {
  const { cat, tmp } = makeCat();
  try {
    const w1 = brandRows(710000, 100, 'movie');
    const family = familyRows(810000, 60, 'movie');
    installKidsMocks(cat, { type: 'movie', brandWindows: { 1: w1, 2: null }, family });

    const p0 = (await cat.list('movie', 'kids=movie'))!;
    assert.equal(p0.length, 100);
    const p1 = (await cat.list('movie', 'kids=movie&skip=100'))!;
    assert.equal(p1.length, 60, 'missing brand window hands off to the Family catalog');
    assert.equal(p1[0].id, family[0].id);
    assert.deepEqual(await cat.list('movie', 'kids=movie&skip=160'), [], 'true end after Family tail');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('server Kids stream transient first pages are retryable and recover without a poisoned cache', async () => {
  const { cat, tmp } = makeCat();
  try {
    const w1 = brandRows(720000, 100, 'movie');
    const family = familyRows(820000, 120, 'movie');
    let brandUp = false;
    let familyUp = true;
    (cat as unknown as { getMirror: (urls: string[]) => Promise<string | null> }).getMirror = async (urls: string[]) => {
      const n = Number(/-(\d+)\.json$/.exec(urls[0])?.[1] ?? 0);
      return n === 1 && brandUp ? brandWindow(w1) : null;
    };
    (cat as unknown as { get: (u: string, keep?: boolean) => Promise<string | null> }).get = async (fullUrl: string) => {
      if (!fullUrl.includes('/catalog/movie/top/genre=Family')) return null;
      if (!familyUp) return null;
      const m = /[?&]skip=(\d+)/.exec(fullUrl);
      const skip = m ? Number(m[1]) : 0;
      return JSON.stringify({
        metas: family.slice(skip, skip + 50).map((r) => ({
          id: r.id, name: r.name, releaseInfo: r.year, released: r.released, type: r.type, genres: ['Family']
        }))
      });
    };

    await assert.rejects(cat.list('movie', 'kids=movie'), /temporarily/i, 'missing first brand window is retryable');
    await assert.rejects(cat.list('movie', 'kids=movie'), /temporarily/i, 'the retry does not resolve itself into a false end');
    brandUp = true;
    const p0 = (await cat.list('movie', 'kids=movie'))!;
    assert.equal(p0.length, 100, 'the same first-page request recovers after the transient failure');

    familyUp = false;
    await assert.rejects(cat.list('movie', 'kids=movie&skip=100'), /temporarily/i, 'transient Family seam page is retryable');
    familyUp = true;
    const p1 = (await cat.list('movie', 'kids=movie&skip=100'))!;
    assert.equal(p1.length, 100, 'Family seam page recovers on retry');
    assert.equal(p1[0].id, family[0].id);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('server plain genre Cinemeta fallback honors skip and keeps filtered pages contiguous', async () => {
  const { cat, tmp } = makeCat();
  try {
    const all: RawRow[] = Array.from({ length: 120 }, (_, i) => ({
      id: `tt${730000 + i}`,
      name: `Genre ${i}`,
      year: i % 20 === 5 ? '2999' : '2020',
      released: i % 20 === 5 ? '2999-01-01' : '2020-06-01',
      type: 'movie'
    }));
    const requested: string[] = [];
    (cat as unknown as { get: (u: string, keep?: boolean) => Promise<string | null> }).get = async (fullUrl: string) => {
      requested.push(fullUrl);
      if (!fullUrl.includes('/catalog/movie/top/genre=Family')) return null;
      const m = /[?&]skip=(\d+)/.exec(fullUrl);
      const skip = m ? Number(m[1]) : 0;
      return JSON.stringify({ metas: all.slice(skip, skip + 50).map((r) => ({
        id: r.id, name: r.name, releaseInfo: r.year, released: r.released, type: r.type, genres: ['Family']
      })) });
    };

    const p0 = (await cat.list('movie', 'genre=Family'))!;
    const p50 = (await cat.list('movie', 'genre=Family&skip=50'))!;
    const p100 = (await cat.list('movie', 'genre=Family&skip=100'))!;
    assert.equal(p0.length, 50);
    assert.equal(p50.length, 50);
    assert.equal(p100.length, 14, 'future rows are filtered before slicing the filtered stream');
    const expected = all.filter((r) => !r.released.startsWith('2999')).map((r) => r.id);
    assert.deepEqual([...p0, ...p50, ...p100].map((t) => t.id), expected);
    assert.equal(new Set(expected).size, expected.length);
    assert.deepEqual(await cat.list('movie', 'genre=Family&skip=200'), [], 'plain genre reports a true end');
    assert.ok(requested.some((u) => /top\/genre=Family&skip=50\.json$/.test(u)), 'raw skip reaches the Cinemeta fallback URL');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('server Kids stream trusts the curated prefix and safety-filters the Family suffix', async () => {
  const { cat, tmp } = makeCat();
  try {
    const w1 = brandRows(740000, 100, 'movie'); // no age rating/genres: trusted prefix must survive
    const family = familyRows(840000, 2, 'movie');
    family[0].genres = ['Horror', 'Family'];
    family[1].genres = ['Family'];
    installKidsMocks(cat, { type: 'movie', brandWindows: { 1: w1, 2: null }, family });

    const p0 = (await cat.list('movie', 'kids=movie'))!;
    assert.deepEqual(p0.map((t) => t.id), w1.map((r) => r.id), 'curated prefix rows are not dropped by the tail safety gate');
    const p1 = (await cat.list('movie', 'kids=movie&skip=100'))!;
    assert.deepEqual(p1.map((t) => t.id), [family[1].id], 'horror-tagged Family rows are excluded from the suffix');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('server plain genre deep skip is bounded per pass and stays retryable', async () => {
  const { cat, tmp } = makeCat();
  try {
    let calls = 0;
    (cat as unknown as { get: (u: string) => Promise<string | null> }).get = async (fullUrl: string) => {
      if (!fullUrl.includes('/catalog/movie/top/genre=Family')) return null;
      calls += 1;
      const skip = Number(/[?&]skip=(\d+)/.exec(fullUrl)?.[1] ?? 0);
      return JSON.stringify({ metas: Array.from({ length: 50 }, (_, i) => ({
        id: `tt${850000 + skip + i}`, name: `F ${skip + i}`, released: '2020-06-01', type: 'movie', genres: ['Family']
      })) });
    };
    await assert.rejects(cat.list('movie', 'genre=Family&skip=5000'), /temporarily/i);
    assert.ok(calls <= 40, `deep skip must not walk unbounded upstream windows (called ${calls})`);
    const before = calls;
    await assert.rejects(cat.list('movie', 'genre=Family&skip=5000'), /temporarily/i);
    assert.ok(calls > before, 'the retry continues from the cached raw offset');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('server Kids stream reports a clean finite end at the 20k safety cap', async () => {
  const { cat, tmp } = makeCat();
  try {
    assert.deepEqual(await cat.list('movie', 'kids=movie&skip=20000'), []);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
