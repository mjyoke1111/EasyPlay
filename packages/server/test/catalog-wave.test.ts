import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CatalogService } from '../src/catalog';
import { AioService } from '../src/aio';
import { scoreTitleMatchJs } from '../src/catalog-search';
import type { Logger } from '../src/util';

const noopLog = { info: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined } as unknown as Logger;
const fakeDispatcher = {} as unknown as ConstructorParameters<typeof CatalogService>[1];

function makeCat(): { cat: CatalogService; tmp: string } {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ep-cat-wave-'));
  return { cat: new CatalogService(tmp, fakeDispatcher, noopLog), tmp };
}

function brandWindow(from: number, count: number, futureEvery = 0): string {
  return JSON.stringify({
    titles: Array.from({ length: count }, (_, i) => {
      const n = from + i;
      const future = futureEvery > 0 && n % futureEvery === 0;
      return {
        id: `tt${500000 + n}`,
        name: `Wave ${n}`,
        year: future ? '2999' : '2020',
        released: future ? '2999-01-01' : '2020-06-01',
        type: 'movie'
      };
    })
  });
}

test('concurrent brandPage callers share one filtered pump and never refetch a window', async () => {
  const { cat, tmp } = makeCat();
  try {
    const fetches: Record<number, number> = {};
    (cat as unknown as { getMirror: (urls: string[]) => Promise<string | null> }).getMirror = async (urls) => {
      const n = Number(/-(\d+)\.json$/.exec(urls[0])?.[1] ?? 0);
      fetches[n] = (fetches[n] ?? 0) + 1;
      await new Promise((resolve) => setTimeout(resolve, 5));
      return n <= 3 ? brandWindow((n - 1) * 100, 100) : null;
    };
    const [p0, p1] = await Promise.all([
      cat.brandPage('brand=wave&skip=0'),
      cat.brandPage('brand=wave&skip=100')
    ]);
    assert.equal(p0!.length, 100);
    assert.equal(p1!.length, 100);
    assert.equal(p1![0].id, 'tt500100');
    assert.deepEqual(fetches, { 1: 1, 2: 1 });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('brandPage keeps dedupe/filter semantics and transient failures stay retryable', async () => {
  const { cat, tmp } = makeCat();
  try {
    let failSecond = true;
    (cat as unknown as { getMirror: (urls: string[]) => Promise<string | null> }).getMirror = async (urls) => {
      const n = Number(/-(\d+)\.json$/.exec(urls[0])?.[1] ?? 0);
      if (n === 1) return brandWindow(0, 100, 10);
      if (n === 2) return failSecond ? null : brandWindow(100, 100, 10);
      return null;
    };
    const p0 = (await cat.brandPage('brand=tr&skip=0'))!;
    assert.equal(p0.length, 90);
    await assert.rejects(cat.brandPage('brand=tr&skip=90'), /temporarily/i);
    failSecond = false;
    const p1 = (await cat.brandPage('brand=tr&skip=90'))!;
    assert.equal(p1.length, 90);
    assert.equal(p1[0].id, 'tt500101');
    const ids = [...p0, ...p1].map((t) => t.id);
    assert.equal(new Set(ids).size, 180);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('local() reuses the merged language list across skip pages', async () => {
  const { cat, tmp } = makeCat();
  try {
    const rows = Array.from({ length: 120 }, (_, i) => ({
      id: `tt${600000 + i}`, tmdb: '', type: 'movie' as const, name: `L ${i}`,
      year: '2020', released: '2020-06-01', rating: '', poster: '', background: '',
      overview: '', runtime: '', genres: '', trailer: '', anime: false, episodes: []
    }));
    let rankCalls = 0;
    cat.rank = async () => {
      rankCalls += 1;
      return rows;
    };
    const first = await cat.local('movie', 'US', 0);
    assert.equal(first!.length, 50);
    const callsAfterFirst = rankCalls;
    assert.ok(callsAfterFirst > 0);
    const second = await cat.local('movie', 'US', 50);
    assert.equal(rankCalls, callsAfterFirst, 'second page must not re-merge rank lists');
    assert.equal(second!.length, 50);
    assert.equal(second![0].id, rows[50].id);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('get() serves a memo hit without hashing the URL or touching disk', async () => {
  const { cat, tmp } = makeCat();
  try {
    const url = 'https://v3-cinemeta.strem.io/catalog/movie/top/genre=Memo.json';
    const text = '{"metas":[]}';
    (cat as unknown as { memo: { set(k: string, v: string, bytes: number): void } }).memo.set('text:' + url, text, Buffer.byteLength(text));
    (cat as unknown as { cachePath: (u: string) => string }).cachePath = () => {
      throw new Error('cache path must not be computed on a memo hit');
    };
    assert.equal(await cat.fetchCached(url, true, false), text);
    await assert.rejects(cat.fetchCached(url, true, true), /cache path must not be computed/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('AIO page reader parses each body once and keeps malformed-entry behavior', async () => {
  const text = JSON.stringify({
    metas: [{ id: 'tt1234567', name: 'AIO One', type: 'movie', releaseInfo: '2020', released: '2020-06-01' }]
  });
  const aio = new AioService(
    () => 'https://aio.example',
    async () => text
  );
  const origParse = JSON.parse;
  let bodyParses = 0;
  JSON.parse = function (this: unknown, value: string, reviver?: (key: string, val: unknown) => unknown): unknown {
    if (value === text) bodyParses += 1;
    return origParse.call(JSON, value, reviver);
  } as typeof JSON.parse;
  try {
    const page = await aio.readUrlPage('https://aio.example/catalog/movie/tmdb.top.json', 'movie', 'US');
    assert.ok(page);
    assert.equal(page!.items.length, 1);
    assert.equal(page!.items[0].id, 'tt1234567');
    assert.equal(page!.rawCount, 1);
    assert.equal(page!.rawSignature, 'tt1234567');
    assert.equal(bodyParses, 1, 'body must not be JSON.parsed twice');
  } finally {
    JSON.parse = origParse;
  }

  const bad = new AioService(() => 'https://aio.example', async () => '{"metas":[null]}');
  const badPage = await bad.readUrlPage('https://aio.example/catalog/movie/tmdb.top.json', 'movie', 'US');
  assert.ok(badPage);
  assert.deepEqual(badPage!.items, []);
  assert.equal(badPage!.rawCount, 1);
});

test('AIO spec URLs preserve skip placement and formatting', async () => {
  const urls: string[] = [];
  const aio = new AioService(
    () => 'https://aio.example',
    async (url) => {
      urls.push(url);
      return JSON.stringify({ metas: [] });
    }
  );
  await aio.listSpec('movie/tmdb.top/genre=Action&skip=40', 'US');
  await aio.listSpec('movie/tmdb.top/skip=0', 'US');
  await aio.listSpecPage('movie/tmdb.top/genre=Action', 40, 'US');
  await aio.listSpecPage('movie/tmdb.top', 0, 'US');
  assert.equal(urls[0], 'https://aio.example/catalog/movie/tmdb.top/genre=Action&skip=40.json');
  assert.equal(urls[1], 'https://aio.example/catalog/movie/tmdb.top/skip=0.json');
  assert.equal(urls[2], 'https://aio.example/catalog/movie/tmdb.top/genre=Action&skip=40.json');
  assert.equal(urls[3], 'https://aio.example/catalog/movie/tmdb.top.json');
});

test('multi-token title scoring keeps whole-title and word-boundary bonuses', () => {
  assert.ok(scoreTitleMatchJs('The Matrix', 'the matrix') > scoreTitleMatchJs('The Matrix', 'matrix reloaded'));
  assert.ok(scoreTitleMatchJs('dark knight', 'the dark knight') > scoreTitleMatchJs('dark knight', 'darkness knightly'));
  assert.equal(scoreTitleMatchJs('   ', 'anything'), 0);
  assert.ok(scoreTitleMatchJs('  Dune  ', 'dune') > scoreTitleMatchJs('Dune', 'dune part two'));
});
