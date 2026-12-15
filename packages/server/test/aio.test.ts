import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as http from 'node:http';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Agent } from 'undici';
import {
  cleanAioUrl,
  hasMeta,
  plainCatalogName,
  homeCatalogs,
  extractAgeRating,
  parseAioTitle,
  AioService
} from '../src/aio.js';
import { CatalogService } from '../src/catalog.js';
import { RecsService, scoreCandidates } from '../src/recs.js';
import { createLogger } from '../src/util.js';

let server: http.Server;
let baseUrl = '';
let tmpDir = '';
let metaHits = 0;

before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'easyplay-aio-'));
  server = http.createServer((req, res) => {
    const u = req.url ?? '';
    res.setHeader('content-type', 'application/json');
    if (u === '/manifest.json') {
      res.end(
        JSON.stringify({
          id: 'aiometadata.test',
          name: 'AIOMetadata Test',
          resources: ['catalog', { name: 'meta', types: ['movie', 'series'], idPrefixes: ['tt'] }],
          catalogs: [
            {
              type: 'movie',
              id: 'tmdb.trending',
              name: 'TMDB Trending',
              extra: [{ name: 'genre', isRequired: true, options: ['Day', 'Week'] }]
            },
            { type: 'movie', id: 'tmdb.top', name: 'TMDB Popular', extra: [{ name: 'genre', options: ['Action', 'Science Fiction'] }] },
            { type: 'movie', id: 'tmdb.language', name: 'TMDB Language', extra: [{ name: 'genre', options: ['Hindi', 'Tamil'] }] },
            { type: 'movie', id: 'streaming.hst', name: 'Hotstar', extra: [{ name: 'genre', isRequired: true, options: ['None', 'Action'] }] },
            { type: 'movie', id: 'streaming.nfx', name: 'Netflix', extra: [{ name: 'genre', options: ['None', 'Action'] }] },
            { type: 'movie', id: 'people_search.movie', name: 'People', extra: [{ name: 'search', isRequired: true }] },
            { type: 'movie', id: 'aiom.similar', name: 'Similar', extra: [{ name: 'similar', isRequired: true }] },
            { type: 'movie', id: 'mdblist.top100', name: 'MDBList Top 100', showInHome: true },
            { type: 'movie', id: 'hidden.list', name: 'Hidden', showInHome: false }
          ]
        })
      );
      return;
    }
    if (u.startsWith('/catalog/movie/tmdb.trending/genre=Week')) {
      res.end(
        JSON.stringify({
          metas: [
            {
              id: 'tt1111111',
              type: 'movie',
              name: 'Weekly Hit',
              releaseInfo: '2026',
              imdbRating: '8.1',
              logo: 'https://img.example/logo.png',
              app_extras: {
                certifications: { IN: 'U/A 16+', US: 'R' },
                cast: [{ name: 'Lead Star', character: 'Hero', photo: 'https://img.example/p1.jpg' }]
              }
            }
          ]
        })
      );
      return;
    }
    if (u.startsWith('/catalog/movie/streaming.hst/genre=None')) {
      res.end(JSON.stringify({ metas: [{ id: 'tt2222222', type: 'movie', name: 'Hotstar Title', releaseInfo: '2025' }] }));
      return;
    }
    if (u === '/catalog/movie/streaming.nfx.json' || u.startsWith('/catalog/movie/streaming.nfx/genre=None')) {
      res.end(JSON.stringify({ metas: [{ id: 'tt2222223', type: 'movie', name: 'Netflix Title', releaseInfo: '2025' }] }));
      return;
    }
    if (u.startsWith('/catalog/movie/people_search.movie/search=Lead%20Star')) {
      res.end(JSON.stringify({ metas: [{ id: 'tt3333333', type: 'movie', name: 'Lead Movie', releaseInfo: '2024', genres: ['Action'] }] }));
      return;
    }
    if (u.startsWith('/catalog/movie/aiom.similar/similar=tt1111111')) {
      res.end(JSON.stringify({ metas: [{ id: 'tt4444444', type: 'movie', name: 'Alike Movie', poster: 'https://img.example/alike.jpg', releaseInfo: '2025' }] }));
      return;
    }
    if (u === '/meta/movie/tt000000099.json') {
      metaHits += 1;
      setTimeout(() => {
        res.end(JSON.stringify({
          meta: {
            id: 'tt000000099',
            type: 'movie',
            name: 'Fast Meta Film',
            releaseInfo: '2026',
            imdbRating: '8.7',
            poster: 'https://img.example/fast.jpg',
            description: 'Coalesced and cached metadata.',
            app_extras: {
              certifications: { IN: 'U/A 13+' },
              cast: [{ name: 'Lead Star', character: 'Hero', photo: 'https://img.example/p1.jpg' }]
            }
          }
        }));
      }, 20);
      return;
    }
    res.writeHead(404);
    res.end('{}');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('Aio helpers clean links, inspect manifests, and extract country age ratings', () => {
  assert.equal(cleanAioUrl('stremio://aio.example.com/stremio/abc/manifest.json'), 'https://aio.example.com/stremio/abc');
  assert.equal(cleanAioUrl('https://aio.example.com/stremio/abc/configure/'), 'https://aio.example.com/stremio/abc');
  assert.equal(cleanAioUrl('https://aio.example.com/?bad=1'), '');
  assert.equal(cleanAioUrl('not a url'), '');

  const manifest = JSON.stringify({
    resources: ['catalog', { name: 'meta', types: ['movie'] }],
    catalogs: [
      { type: 'movie', id: 'tmdb.top', name: 'TMDB Popular', showInHome: true },
      { type: 'movie', id: 'trakt.trending', name: 'Trakt: Trending Movies', showInHome: true },
      { type: 'movie', id: 'search.movie', name: 'Search', extra: [{ name: 'search', isRequired: true }] }
    ]
  });
  assert.equal(hasMeta(manifest), true);
  assert.equal(hasMeta('{"resources":["catalog"]}'), false);
  assert.equal(plainCatalogName('MAL Airing Now'), 'Airing Now');
  assert.deepEqual(homeCatalogs(manifest), [{ type: 'movie', id: 'trakt.trending', name: 'Trending Movies' }]);

  const meta = {
    id: 'tt1234567',
    name: 'Test Film',
    app_extras: {
      certifications: { IN: 'U/A 13+', US: 'PG-13 - Parents Strongly Cautioned' },
      cast: [{ name: 'Actor A', character: 'Role A', photo: 'https://x/a.jpg' }]
    },
    logo: 'https://x/logo.png'
  };
  assert.equal(extractAgeRating(meta, 'IN'), 'U/A 13+');
  assert.equal(extractAgeRating({ app_extras: { certifications: { US: 'PG-13 - Teens 13+' } } }, 'FR'), 'PG-13');
  assert.equal(extractAgeRating({ app_extras: { certifications: { US: 'Not Rated' } } }, 'US'), '');

  const parsed = parseAioTitle(meta, 'movie', 'IN');
  assert.ok(parsed);
  assert.equal(parsed.ageRating, 'U/A 13+');
  assert.equal(parsed.logo, 'https://x/logo.png');
  assert.equal(parsed.people?.[0].photo, 'https://x/a.jpg');
});

test('AioService resolves tmdb.trending Week for Popular, Hotstar->hst, person search, and validates manifests', async () => {
  const catalog = new CatalogService(
    tmpDir,
    new Agent(),
    createLogger('aio-test'),
    () => undefined,
    () => baseUrl,
    () => [],
    () => [],
    { allowLoopback: true }
  );
  const aio: AioService = catalog.aio;

  const v = await aio.validate(`${baseUrl}/manifest.json`, { allowLoopback: true });
  assert.equal(v.ok, true);
  assert.equal(v.cleanUrl, baseUrl);
  assert.equal(v.homeCount, 1);

  const bad = await aio.validate(`${baseUrl}/missing/manifest.json`, { allowLoopback: true });
  assert.equal(bad.ok, false);

  const popular = await catalog.list('movie', '', 'IN');
  assert.ok(popular && popular.length === 1);
  assert.equal(popular[0].name, 'Weekly Hit');
  assert.equal(popular[0].ageRating, 'U/A 16+');
  assert.equal(popular[0].logo, 'https://img.example/logo.png');

  const hotstar = await catalog.platformList('movie', 'jhs', 0, '', 'IN');
  assert.equal(hotstar[0]?.name, 'Hotstar Title');

  const netflix = await catalog.platformList('movie', 'nfx', 0, '', 'IN');
  assert.equal(netflix[0]?.name, 'Netflix Title');

  const byPerson = await catalog.list('movie', 'person=Lead%20Star', 'IN');
  assert.equal(byPerson?.[0]?.name, 'Lead Movie');

  const home = await aio.homeRows();
  assert.deepEqual(home, [{ type: 'movie', id: 'mdblist.top100', name: 'Top 100', extra: 'aio=movie/mdblist.top100' }]);

  const recs = new RecsService(catalog, aio, tmpDir, new Agent(), createLogger('recs-test'));
  const sim = await recs.like('movie', 'tt1111111', 'IN');
  assert.equal(sim[0]?.id, 'tt4444444');

  // Verify CatalogService.meta() in-flight coalescing + TTL cache
  metaHits = 0;
  const [m1, m2] = await Promise.all([
    catalog.meta('movie', 'tt000000099', 'IN'),
    catalog.meta('movie', 'tt000000099', 'IN')
  ]);
  assert.equal(m1?.name, 'Fast Meta Film');
  assert.equal(m2?.name, 'Fast Meta Film');
  assert.equal(metaHits, 1, 'concurrent meta() calls must coalesce to 1 upstream fetch');
  const m3 = await catalog.meta('movie', 'tt000000099', 'IN');
  assert.equal(m3?.name, 'Fast Meta Film');
  assert.equal(metaHits, 1, 'subsequent meta() call within TTL must hit RAM cache');
});

test('scoreCandidates weights list rank, multi-list overlap, and +-5 year proximity', () => {
  const mk = (id: string, year: string) => ({
    id,
    tmdb: '',
    type: 'movie' as const,
    name: id,
    year,
    released: '',
    rating: '7.5',
    poster: 'https://x/p.jpg',
    background: '',
    overview: '',
    runtime: '',
    genres: 'Action',
    trailer: '',
    anime: false,
    episodes: []
  });
  const base = mk('tt0000001', '2024');
  const ranked = scoreCandidates(base, [
    { weight: 2.0, items: [mk('tt0000001', '2024'), mk('tt0000002', '2022'), mk('tt0000003', '1999')] },
    { weight: 1.5, items: [mk('tt0000002', '2022'), mk('tt0000004', '2023')] }
  ]);
  assert.ok(!ranked.some((t) => t.id === 'tt0000001'));
  assert.equal(ranked[0].id, 'tt0000002');
});
