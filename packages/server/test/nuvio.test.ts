import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as http from 'node:http';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createEasyPlayServer, type EasyPlayHandle } from '../src/main.js';
import { parseMdbRatings, parseMdbListItems } from '../src/mdblist.js';
import { parseSimklAllItems } from '../src/simkl.js';
import { parseTraktSyncPayloads } from '../src/tracking.js';
import { buildEpisodeCalendar, WatchedManager, watchedKey } from '../src/nuvio-features.js';
import { IptvService } from '../src/iptv.js';
import { JsonStore } from '../src/storage.js';
import type { CatalogTitle, EpgProgram, WatchedEntry } from '@easyplay/core';

let handle: EasyPlayHandle;
let mockAddonServer: http.Server;
let mockAddonPort = 0;
let tmpData: string;

before(async () => {
  tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'easyplay-nuvio-test-'));
  mockAddonServer = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/manifest.json') {
      res.end(JSON.stringify({
        id: 'test.catalog.addon',
        name: 'Top Picks Catalog',
        version: '1.0.0',
        resources: ['catalog'],
        types: ['movie', 'series'],
        catalogs: [
          { type: 'movie', id: 'top-sci-fi', name: 'Top Sci-Fi' },
          { type: 'movie', id: 'search-only', name: 'Search Only', extra: [{ name: 'search', isRequired: true }] },
          { type: 'series', id: 'trending-tv', name: 'Trending TV' }
        ]
      }));
      return;
    }
    if (req.url === '/catalog/movie/top-sci-fi.json') {
      res.end(JSON.stringify({
        metas: [
          { id: 'tt0816692', type: 'movie', name: 'Interstellar', releaseInfo: '2014', poster: 'https://example.invalid/interstellar.jpg' },
          { id: 'tt1375666', type: 'movie', name: 'Inception', releaseInfo: '2010', poster: 'https://example.invalid/inception.jpg' }
        ]
      }));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise<void>((r) => mockAddonServer.listen(0, '127.0.0.1', () => {
    mockAddonPort = (mockAddonServer.address() as { port: number }).port;
    r();
  }));
  handle = await createEasyPlayServer({ port: 0, host: '127.0.0.1', dataDir: tmpData });
});

after(async () => {
  await handle?.close();
  await new Promise<void>((r) => mockAddonServer?.close(() => r()));
  fs.rmSync(tmpData, { recursive: true, force: true });
});

test('parseMdbRatings extracts IMDb, RT, Popcorn, Metacritic, Trakt, Letterboxd, MAL', () => {
  const res = parseMdbRatings({
    ratings: [
      { source: 'imdb', value: 8.8, score: 88 },
      { source: 'tomatoes', value: 87, score: 87 },
      { source: 'tomatoesaudience', value: 91, score: 91 },
      { source: 'metacritic', value: 74, score: 74 },
      { source: 'trakt', value: 85, score: 85 },
      { source: 'letterboxd', value: 4.2, score: 84 },
      { source: 'myanimelist', value: 9.1, score: 91 }
    ]
  });
  assert.ok(res);
  assert.equal(res.imdb, '8.8');
  assert.equal(res.rt, '87%');
  assert.equal(res.popcorn, '91%');
  assert.equal(res.metacritic, '74');
  assert.equal(res.trakt, '85%');
  assert.equal(res.letterboxd, '4.2');
  assert.equal(res.mal, '9.1');
  assert.equal(res.items.length, 7);
});

test('parseMdbListItems normalizes movies and shows into CatalogTitle cards', () => {
  const items = parseMdbListItems({
    movies: [{ id: 27205, imdb_id: 'tt1375666', title: 'Inception', release_year: 2010 }],
    shows: [{ id: 1396, imdb_id: 'tt0903747', title: 'Breaking Bad', release_year: 2008 }]
  });
  assert.equal(items.length, 2);
  assert.equal(items[0].id, 'tt1375666');
  assert.equal(items[0].type, 'movie');
  assert.equal(items[1].id, 'tt0903747');
  assert.equal(items[1].type, 'series');
});

test('parseSimklAllItems splits watched movies/episodes and plan-to-watch watchlist', () => {
  const out = parseSimklAllItems({
    movies: [
      { status: 'completed', last_watched_at: '2026-05-01T10:00:00Z', movie: { title: 'Dune', year: 2021, ids: { imdb: 'tt1160419' } } },
      { status: 'plantowatch', added_to_watchlist_at: '2026-05-02T10:00:00Z', movie: { title: 'Arrival', year: 2016, ids: { imdb: 'tt2543164' } } }
    ],
    shows: [
      {
        status: 'watching',
        show: { title: 'Severance', year: 2022, ids: { imdb: 'tt11280740' } },
        seasons: [{ number: 1, episodes: [{ number: 1, watched_at: '2026-05-01T12:00:00Z' }, { number: 2 }] }]
      },
      {
        status: 'plantowatch',
        show: { title: 'Andor', year: 2022, ids: { imdb: 'tt9253284' } }
      }
    ]
  });
  assert.equal(out.watched.length, 3);
  assert.ok(out.watched.some((w) => w.key === 'tt1160419' && w.source === 'simkl'));
  assert.ok(out.watched.some((w) => w.key === 'tt11280740:s1:e1' && w.season === 1 && w.episode === 1));
  assert.equal(out.watchlist.length, 2);
  assert.ok(out.watchlist.some((m) => m.id === 'tt2543164' && m.type === 'movie'));
  assert.ok(out.watchlist.some((m) => m.id === 'tt9253284' && m.type === 'series'));
});

test('parseTraktSyncPayloads parses watched movies/episodes and watchlist entries', () => {
  const out = parseTraktSyncPayloads(
    [{ last_watched_at: '2026-05-03T10:00:00Z', movie: { title: 'Interstellar', ids: { imdb: 'tt0816692' } } }],
    [{
      show: { title: 'The Bear', ids: { imdb: 'tt14452776' } },
      seasons: [{ number: 2, episodes: [{ number: 7, last_watched_at: '2026-05-03T12:00:00Z' }] }]
    }],
    [{ listed_at: '2026-05-04T00:00:00Z', movie: { title: 'Oppenheimer', year: 2023, ids: { imdb: 'tt15398776' } } }],
    [{ listed_at: '2026-05-04T00:00:00Z', show: { title: 'Shogun', year: 2024, ids: { imdb: 'tt2788316' } } }]
  );
  assert.equal(out.watched.length, 2);
  assert.ok(out.watched.some((w) => w.key === 'tt0816692' && w.source === 'trakt'));
  assert.ok(out.watched.some((w) => w.key === 'tt14452776:s2:e7' && w.season === 2 && w.episode === 7));
  assert.equal(out.watchlist.length, 2);
  assert.ok(out.watchlist.some((m) => m.id === 'tt15398776' && m.type === 'movie'));
  assert.ok(out.watchlist.some((m) => m.id === 'tt2788316' && m.type === 'series'));
});

test('buildEpisodeCalendar buckets today, week, upcoming, and recent episodes and flags watched', async () => {
  const nowMs = Date.parse('2026-06-15T12:00:00.000Z');
  const tmpStore = new JsonStore<Record<string, WatchedEntry>>(tmpData, 'cal-watched.json', {});
  const wm = new WatchedManager(tmpStore);
  wm.mark({ imdb: 'tt9990001', type: 'series', season: 1, episode: 1, source: 'local' });
  const fakeLibrary = {
    listContinue: () => [],
    listMyList: () => [{ key: 'tt9990001', id: 'tt9990001', type: 'series' as const, name: 'Test Show', addedAt: '2026-06-01T00:00:00Z' }]
  };
  const fakeCatalog = {
    meta: async (): Promise<CatalogTitle> => ({
      id: 'tt9990001', tmdb: '123', type: 'series', name: 'Test Show', year: '2026', released: '2026-01-01',
      rating: '8.5', poster: '', background: '', overview: '', runtime: '', genres: '', trailer: '', anime: false,
      episodes: [
        { season: 1, number: 1, title: 'Ep Recent', released: '2026-06-10T00:00:00.000Z' },
        { season: 1, number: 2, title: 'Ep Today', released: '2026-06-15T05:00:00.000Z' },
        { season: 1, number: 3, title: 'Ep Week', released: '2026-06-19T00:00:00.000Z' },
        { season: 1, number: 4, title: 'Ep Upcoming', released: '2026-06-28T00:00:00.000Z' },
        { season: 1, number: 5, title: 'Ep Too Far', released: '2026-10-01T00:00:00.000Z' }
      ]
    })
  };
  const items = await buildEpisodeCalendar(fakeLibrary as never, fakeCatalog as never, wm, nowMs);
  assert.equal(items.length, 4);
  assert.equal(items[0].bucket, 'recent');
  assert.equal(items[0].watched, true);
  assert.equal(items[1].bucket, 'today');
  assert.equal(items[1].watched, false);
  assert.equal(items[2].bucket, 'week');
  assert.equal(items[3].bucket, 'upcoming');
  assert.equal(watchedKey('tt9990001', 1, 1), 'tt9990001:s1:e1');
});

test('HTTP API: Watched toggle, Profiles isolation + Kids Mode, Stremio Catalog Addon, Sync watched, and /api/home SWR cache', async () => {
  const base = `http://127.0.0.1:${handle.port}`;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const reqJson = async (p: string, init?: RequestInit): Promise<{ status: number; body: any }> => {
    const r = await fetch(`${base}${p}`, {
      ...init,
      headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) }
    });
    return { status: r.status, body: await r.json().catch(() => null) };
  };

  // 1. Watched toggle
  const w1 = await reqJson('/api/watched/toggle', {
    method: 'POST',
    body: JSON.stringify({ imdb: 'tt0111161', type: 'movie', title: 'Shawshank' })
  });
  assert.equal(w1.status, 200);
  assert.equal(w1.body.watched, true);
  const wList = await reqJson('/api/watched');
  assert.ok(wList.body.some((x: WatchedEntry) => x.key === 'tt0111161'));

  // 2. Household profiles isolation + Kids Mode forces showAdult = false
  await reqJson('/api/settings', { method: 'POST', body: JSON.stringify({ showAdult: true }) });
  await reqJson('/api/mylist', { method: 'POST', body: JSON.stringify({ id: 'tt0111161', name: 'Shawshank', type: 'movie' }) });
  const created = await reqJson('/api/profiles', {
    method: 'POST',
    body: JSON.stringify({ name: 'Kids Room', avatar: '🧸', color: '#38BDF8', kids: true })
  });
  assert.equal(created.status, 201);
  const kidsId = created.body.created.id as string;

  const activated = await reqJson('/api/profiles/activate', { method: 'POST', body: JSON.stringify({ id: kidsId }) });
  assert.equal(activated.status, 200);
  assert.equal(activated.body.activeId, kidsId);

  // Kids profile starts with isolated empty My List & Watched, and forces showAdult = false
  const kidsMyList = await reqJson('/api/mylist');
  const kidsWatched = await reqJson('/api/watched');
  const kidsSettings = await reqJson('/api/settings');
  assert.equal(kidsMyList.body.length, 0);
  assert.equal(kidsWatched.body.length, 0);
  assert.equal(kidsSettings.body.showAdult, false);

  // Switch back to Main profile — original My List & Watched are restored!
  await reqJson('/api/profiles/activate', { method: 'POST', body: JSON.stringify({ id: 'default' }) });
  const mainMyList = await reqJson('/api/mylist');
  const mainWatched = await reqJson('/api/watched');
  assert.ok(mainMyList.body.some((x: { id: string }) => x.id === 'tt0111161'));
  assert.ok(mainWatched.body.some((x: WatchedEntry) => x.key === 'tt0111161'));

  // Deleting Main profile is rejected, deleting Kids profile succeeds
  const delMain = await reqJson('/api/profiles/default', { method: 'DELETE' });
  assert.equal(delMain.status, 400);
  const delKids = await reqJson(`/api/profiles/${encodeURIComponent(kidsId)}`, { method: 'DELETE' });
  assert.equal(delKids.status, 200);
  assert.equal(delKids.body.profiles.length, 1);

  // 3. Stremio Catalog Addon probe & item fetch
  const addonUrl = `http://127.0.0.1:${mockAddonPort}/manifest.json`;
  const probed = await reqJson('/api/addons/catalog/probe', { method: 'POST', body: JSON.stringify({ url: addonUrl }) });
  assert.equal(probed.status, 200);
  assert.equal(probed.body.ok, true);
  assert.equal(probed.body.name, 'Top Picks Catalog');
  assert.equal(probed.body.catalogs.length, 2); // excludes search-only catalog with isRequired: true
  const catItems = await reqJson(`/api/addons/catalog/items?addon=${encodeURIComponent(probed.body.root)}&type=movie&id=top-sci-fi`);
  assert.equal(catItems.status, 200);
  assert.equal(catItems.body.length, 2);
  assert.equal(catItems.body[0].name, 'Interstellar');

  // 4. Account-free LAN Sync snapshot + merge preserves watched
  const snap = await reqJson('/api/sync/snapshot');
  assert.equal(snap.status, 200);
  assert.ok(Array.isArray(snap.body.watched));
  assert.ok(snap.body.watched.some((x: WatchedEntry) => x.key === 'tt0111161'));
  const merged = await reqJson('/api/sync/merge', {
    method: 'POST',
    body: JSON.stringify({
      watched: [{ key: 'tt0816692', imdb: 'tt0816692', type: 'movie', title: 'Interstellar', watchedAt: '2026-06-15T00:00:00.000Z', source: 'local' }]
    })
  });
  assert.equal(merged.status, 200);
  assert.equal(merged.body.merged.watched, 1);

  // 5. /api/home SWR cache: warm response returns fast (<150ms) and trims catalog rails <= 24 cards
  await fetch(`${base}/api/home`);
  const t0 = performance.now();
  const warmRes = await fetch(`${base}/api/home`);
  const warmMs = performance.now() - t0;
  const homeBody = await warmRes.json() as {
    watched?: WatchedEntry[];
    profile?: { id: string };
    catalogs?: { movieNew: CatalogTitle[]; moviePopular: CatalogTitle[]; seriesNew: CatalogTitle[] };
  };
  assert.equal(warmRes.status, 200);
  assert.ok(warmMs < 150, `Expected warm /api/home < 150ms, got ${warmMs.toFixed(1)}ms`);
  assert.equal(homeBody.profile?.id, 'default');
  assert.ok(Array.isArray(homeBody.watched));
  assert.ok((homeBody.catalogs?.movieNew?.length ?? 0) <= 24);
  assert.ok((homeBody.catalogs?.moviePopular?.length ?? 0) <= 24);
  assert.ok((homeBody.catalogs?.seriesNew?.length ?? 0) <= 24);

  // 6. Mark Season Watched batch API + DELETE /api/data/watched
  const batchOn = await reqJson('/api/watched/batch', {
    method: 'POST',
    body: JSON.stringify({ imdb: 'tt0903747', season: 1, episodes: [1, 2, 3], title: 'Breaking Bad', watched: true })
  });
  assert.equal(batchOn.status, 200);
  assert.equal(batchOn.body.ok, true);
  assert.equal(batchOn.body.count, 3);
  assert.ok(batchOn.body.list.some((x: WatchedEntry) => x.key === 'tt0903747:s1:e2'));

  const batchOff = await reqJson('/api/watched/batch', {
    method: 'POST',
    body: JSON.stringify({ imdb: 'tt0903747', season: 1, episodes: [1, 2, 3], watched: false })
  });
  assert.equal(batchOff.status, 200);
  assert.equal(batchOff.body.list.some((x: WatchedEntry) => x.key === 'tt0903747:s1:e2'), false);

  const clearedW = await reqJson('/api/data/watched', { method: 'DELETE' });
  assert.equal(clearedW.status, 200);
  const afterClearW = await reqJson('/api/watched');
  assert.equal(afterClearW.body.length, 0);

  // 7. POST /api/settings allowlist rejects unknown keys and Kids Mode locks showAdult = false
  await reqJson('/api/settings', {
    method: 'POST',
    body: JSON.stringify({ unknownEvilField: 'pwned', maxQuality: '4k' })
  });
  const sAfter = await reqJson('/api/settings');
  assert.equal(sAfter.body.maxQuality, '4k');
  assert.equal(sAfter.body.unknownEvilField, undefined);

  const kids2 = await reqJson('/api/profiles', { method: 'POST', body: JSON.stringify({ name: 'Kids 2', kids: true }) });
  await reqJson('/api/profiles/activate', { method: 'POST', body: JSON.stringify({ id: kids2.body.created.id }) });
  await reqJson('/api/settings', { method: 'POST', body: JSON.stringify({ showAdult: true }) });
  const kidsSettingsLocked = await reqJson('/api/settings');
  assert.equal(kidsSettingsLocked.body.showAdult, false, 'Kids Mode must lock showAdult to false');
  await reqJson('/api/profiles/activate', { method: 'POST', body: JSON.stringify({ id: 'default' }) });
  await reqJson(`/api/profiles/${encodeURIComponent(kids2.body.created.id)}`, { method: 'DELETE' });

  // 8. /api/home includes profilesState & warp for single-round-trip boot
  const homeFull = await reqJson('/api/home');
  assert.ok(homeFull.body.profilesState?.activeId === 'default');
  assert.equal(typeof homeFull.body.warp?.running, 'boolean');
});

test('IptvService.nowNext uses indexed binary search over large EPG schedules', () => {
  const nowMs = Date.now();
  const programs: EpgProgram[] = [];
  for (let ch = 0; ch < 40; ch++) {
    for (let slot = -25; slot < 25; slot++) {
      const start = new Date(nowMs + slot * 3600_000 - 1800_000).toISOString();
      const stop = new Date(nowMs + slot * 3600_000 + 1800_000).toISOString();
      programs.push({ channelId: `CH-${ch}`, title: `Show ${ch}#${slot}`, start, stop });
    }
  }
  const noopLog = { info: () => undefined, debug: () => undefined, warn: () => undefined, error: () => undefined } as never;
  const svc = new IptvService({} as never, noopLog, { channels: {}, epg: { pl1: programs } });
  const t0 = performance.now();
  const res = svc.nowNext('pl1', { id: 'c1', playlistId: 'pl1', name: 'Channel 17', url: 'http://x', epgId: 'ch-17' });
  const elapsed = performance.now() - t0;
  assert.equal(res.now?.title, 'Show 17#0');
  assert.equal(res.next?.title, 'Show 17#1');
  assert.ok(elapsed < 50, `Expected indexed nowNext < 50ms, got ${elapsed.toFixed(2)}ms`);
});
