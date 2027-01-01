import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CatalogService } from '../src/catalog';
import type { Logger } from '../src/util';

const noopLog = { info: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined } as unknown as Logger;
const fakeDispatcher = {} as unknown as ConstructorParameters<typeof CatalogService>[1];

function metaList(type: 'movie' | 'series', count: number, from = 0, recent = false): string {
  const now = Date.now();
  const metas = Array.from({ length: count }, (_, i) => {
    const n = from + i;
    const day = new Date(now - (n % 60) * 86_400_000).toISOString().slice(0, 10);
    return {
      id: `tt${String(100000 + n)}`,
      name: `Title ${n}`,
      releaseInfo: `${2020 + (n % 5)}-06-01`,
      released: recent ? day : `${2020 + (n % 5)}-06-01`,
      type,
      imdbRating: String(8 - (n % 3) * 0.5),
      genres: ['Drama']
    };
  });
  return JSON.stringify({ metas });
}

function kitsuList(count: number, from = 0): string {
  return JSON.stringify({
    metas: Array.from({ length: count }, (_, i) => ({
      imdb_id: `tt${String(100000 + from + i)}`,
      name: `Anime ${from + i}`,
      releaseInfo: '2024-06-01',
      type: 'series'
    }))
  });
}

function makeCat(): { cat: CatalogService; tmp: string; calls: string[] } {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ep-cat-page-'));
  const cat = new CatalogService(tmp, fakeDispatcher, noopLog);
  const calls: string[] = [];
  (cat as unknown as { get: (u: string, keep?: boolean) => Promise<string | null> }).get = async (fullUrl: string) => {
    calls.push(fullUrl);
    return null;
  };
  return { cat, tmp, calls };
}

test('server New catalog resumes across raw skip pages (24-seed continuation is contiguous, finite end)', async () => {
  const { cat, tmp, calls } = makeCat();
  try {
    // Stub every upstream the fresh() path can ask: AIO forYear off, Cinemeta years pages.
    (cat as unknown as { get: (u: string, keep?: boolean) => Promise<string | null> }).get = async (fullUrl: string) => {
      calls.push(fullUrl);
      if (fullUrl.includes('year/genre=')) {
        const m = /genre=(\d{4})(?:&skip=(\d+))?/.exec(fullUrl);
        const yr = m ? Number(m[1]) : 0;
        const skip = m && m[2] ? Number(m[2]) : 0;
        // 2025: 50 entries at skip 0, 30 at skip 50; 2024: 50 at skip 0.
        if (yr === new Date().getFullYear()) return metaList('movie', skip === 0 ? 50 : 30, skip, true);
        if (yr === new Date().getFullYear() - 1) return metaList('movie', 40, skip, true);
        return JSON.stringify({ metas: [] });
      }
      return null;
    };

    const first = (await cat.list('movie', 'new', ''))!;
    assert.equal(first.length, 50, 'first page is 50');
    const ids = new Set(first.map((t) => t.id));
    assert.equal(ids.size, 50);

    // UI would have seen 24 in the seed and asks for skip=24.
    const resumed = (await cat.list('movie', 'new&skip=24', ''))!;
    assert.ok(resumed.length > 0, 'skip=24 returns rows');
    assert.equal(resumed[0].id, first[24].id, 'resumed page is contiguous with the seed');
    for (let i = 0; i < Math.min(resumed.length, 10); i++) assert.equal(resumed[i].id, first[24 + i].id);

    // skip=50 returns the tail of the cached list, not an empty "finished" page.
    const tail = (await cat.list('movie', 'new&skip=50', ''))!;
    // Fixture: current year (50 + 30) plus prior year (40, only 10 new ids) = 90 unique rows.
    assert.equal(tail.length, 40, 'tail holds the remaining 40 rows of the 90-item fresh list');
    const combined = [...first, ...tail];
    assert.equal(combined.length, 90, 'first page + tail cover the whole fresh list');
    assert.equal(new Set(combined.map((t) => t.id)).size, 90, 'tail rows continue the list without overlap');

    const callsAfterWarm = calls.length;
    await cat.list('movie', 'new&skip=30', '');
    assert.equal(calls.length, callsAfterWarm, 'resumed pages reuse the cached fresh list');

    const beyond = await cat.list('movie', 'new&skip=9999', '')!;
    assert.deepEqual(beyond, [], 'finite end after the list is exhausted');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('server search honors skip on uncached, pending and cached paths', async () => {
  const { cat, tmp } = makeCat();
  try {
    let searchGets = 0;
    (cat as unknown as { get: (u: string, keep?: boolean) => Promise<string | null> }).get = async (fullUrl: string) => {
      if (fullUrl.includes('/catalog/movie/top/search=Star.json')) {
        searchGets += 1;
        return metaList('movie', 70, 0);
      }
      return null;
    };
    (cat as unknown as { aio: { base: () => string } }).aio.base = () => '';

    const full = await cat.list('movie', 'search=Star');
    assert.equal(full?.length, 70, 'skip=0 keeps the full merged search list for the combined route');

    const page = await cat.list('movie', 'search=Star&skip=20');
    assert.equal(page?.length, 50, 'skip page is sliced to 50');
    assert.equal(page?.[0].id, full![20].id, 'skip page starts at raw offset 20');
    assert.equal(page?.[49].id, full![69].id);

    const cachedPage = await cat.list('movie', 'search=Star&skip=60');
    assert.equal(cachedPage?.length, 10, 'cached path slices the tail');

    const getsBefore = searchGets;
    await cat.list('movie', 'search=Star&skip=40');
    assert.equal(searchGets, getsBefore, 'cached pages do not re-fetch upstream');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('server search pending path applies the caller skip', async () => {
  const { cat, tmp } = makeCat();
  try {
    let release = (): void => undefined;
    const gate = new Promise<void>((r) => { release = r; });
    (cat as unknown as { aio: { base: () => string } }).aio.base = () => '';
    (cat as unknown as { get: (u: string, keep?: boolean) => Promise<string | null> }).get = async (fullUrl: string) => {
      if (fullUrl.includes('/catalog/movie/top/search=Galaxy.json')) {
        await gate;
        return metaList('movie', 70, 0);
      }
      return null;
    };
    const p0 = cat.list('movie', 'search=Galaxy');
    const p1 = cat.list('movie', 'search=Galaxy&skip=20');
    await new Promise((r) => setTimeout(r, 10));
    release();
    const [full, page] = await Promise.all([p0, p1]);
    assert.equal(full?.length, 70);
    assert.equal(page?.length, 50, 'the pending caller gets its own skip slice, not the whole list');
    assert.equal(page?.[0].id, full![20].id);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('server Kitsu anime paging surfaces a transient failure instead of caching an empty end and recovers on retry', async () => {
  const { cat, tmp } = makeCat();
  try {
    let pageOneCalls = 0;
    let failSecond = true;
    (cat as unknown as { get: (u: string, keep?: boolean) => Promise<string | null> }).get = async (fullUrl: string) => {
      if (!fullUrl.includes('anime-kitsu.strem.fun/catalog/anime/kitsu-anime-trending')) return null;
      const skip = /\/skip=(\d+)/.exec(fullUrl)?.[1];
      if (!skip) {
        pageOneCalls += 1;
        return kitsuList(20, 0);
      }
      if (failSecond) return null;
      return kitsuList(20, 20);
    };

    // First call: the second Kitsu window fails. With 20 items collected the
    // page itself is returned; a caller that needs more gets a retryable state.
    const first = await cat.animeTrending();
    assert.equal(first.length, 20, 'first window is delivered');
    // Ask for the second page while the upstream still fails: this must NOT look like a permanent empty end.
    let threw = false;
    try {
      await cat.animeTrending('skip=20');
    } catch {
      threw = true;
    }
    assert.equal(threw, true, 'transient failure with nothing new throws (caller retries) rather than returning []');
    assert.equal(pageOneCalls, 1, 'the failing window is not counted as a successful fetch');

    failSecond = false;
    const recovered = await cat.animeTrending('skip=20');
    assert.equal(recovered.length, 20, 'after recovery the next window is delivered from the saved cursor');
    assert.equal(recovered[0].id, 'tt100020');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('server Kitsu anime paging treats a 40-window budget stop as retryable and resumes at the saved raw offset', async () => {
  const { cat, tmp, calls } = makeCat();
  try {
    (cat as unknown as { get: (u: string, keep?: boolean) => Promise<string | null> }).get = async (fullUrl: string) => {
      if (!fullUrl.includes('anime-kitsu.strem.fun/catalog/anime/kitsu-anime-trending')) return null;
      const skip = Number(/\/skip=(\d+)/.exec(fullUrl)?.[1] ?? 0);
      calls.push(fullUrl);
      if (skip < 800) {
        // 40 full windows whose ids are not IMDb titles: every entry gets filtered out.
        return JSON.stringify({
          metas: Array.from({ length: 20 }, (_, i) => ({
            imdb_id: `bad-${skip + i}`,
            name: `Filtered ${skip + i}`,
            releaseInfo: '2024-06-01',
            type: 'series'
          }))
        });
      }
      return kitsuList(20, skip);
    };

    await assert.rejects(cat.animeTrending(), /retry/i, 'a budget stop with an empty page must throw, not return []');
    assert.equal(calls.length, 40, 'one pass stops at the 40-window budget');
    assert.ok(calls[39].includes('/skip=780'), 'the pass consumed raw windows 0..780');

    const resumed = await cat.animeTrending();
    assert.equal(resumed.length, 50, 'the next call resumes and returns accepted rows');
    assert.equal(resumed[0].id, 'tt100800');
    assert.ok(calls[40].includes('/skip=800'), 'the resume starts at the saved raw offset, not 0');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
