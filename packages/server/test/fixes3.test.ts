import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import express from 'express';
import { Agent } from 'undici';
import { scoreStreamForProfile, type CatalogTitle } from '@easyplay/core';
import { Blocklist, parseBlocklistLine } from '../src/hagezi';
import { mapNativeStremioBatchRows } from '../src/streamaddon';
import { CatalogService, scoreTitleMatchJs } from '../src/catalog';
import { rewriteAndExtractM3u8Js, rewriteM3u8Js } from '../src/proxy';
import { stremioRoutes } from '../src/stremio';
import type { ServerCtx } from '../src/api';
import type { Logger } from '../src/util';

const noopLog = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  debug: () => undefined
} as unknown as Logger;

function makeTmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('hagezi parseBlocklistLine requires whitespace after hosts prefix and strips inline comments', () => {
  assert.equal(parseBlocklistLine('0.0.0.0.sub.example.com'), '0.0.0.0.sub.example.com');
  assert.equal(parseBlocklistLine('127.0.0.1.nip.io'), '127.0.0.1.nip.io');
  assert.equal(parseBlocklistLine('0.0.0.0 ad.example.com # inline comment'), 'ad.example.com');
  assert.equal(parseBlocklistLine('127.0.0.1\ttracker.example.com. # trailing dot'), 'tracker.example.com');
  assert.equal(parseBlocklistLine('ads.example.com # block me'), 'ads.example.com');
  assert.equal(parseBlocklistLine('0.0.0.0'), '');
  assert.equal(parseBlocklistLine('127.0.0.1'), '');
  assert.equal(parseBlocklistLine('0.0.0.0 # just a comment'), '');
  assert.equal(parseBlocklistLine('# full comment'), '');
});

test('hagezi refresh < MIN_REFRESH_DOMAINS preserves existing native and JS blocklists', async () => {
  // Serve 12,000 duplicate lines so line-count passes MIN_REFRESH_DOMAINS (10,000)
  // while unique domain count is far below 10,000.
  const duplicateFeed = 'dup.example.com\n'.repeat(12_000);
  const srv = http.createServer((_req, res) => {
    res.setHeader('content-type', 'text/plain');
    res.end(duplicateFeed);
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const feedUrl = `http://127.0.0.1:${(srv.address() as { port: number }).port}/list.txt`;
  const dispatcher = new Agent();
  const dir1 = makeTmpDir('ep-hagezi-native-');
  const dir2 = makeTmpDir('ep-hagezi-fallback-');
  const dir3 = makeTmpDir('ep-hagezi-js-');

  try {
    // 1. Native path: modLoad returns 0 (below threshold) -> MUST NOT fall through to native.loadBlocklistNative!
    let liveNativeCount = 174_000;
    const liveNativeHosts = new Set<string>(['existing-tracker.example.com']);
    let rawAddonLoadCalls = 0;
    let modLoadCalls = 0;
    const mockAddon = {
      loadBlocklistNative: () => {
        rawAddonLoadCalls += 1;
        liveNativeCount = 1;
        liveNativeHosts.clear();
        return 1;
      },
      isHostBlockedNative: (h: string) => liveNativeHosts.has(h.toLowerCase()),
      blocklistSizeNative: () => liveNativeCount
    };
    const mockModLoad = (_text: string, minDomains = 0): number => {
      modLoadCalls += 1;
      return minDomains > 0 ? 0 : liveNativeCount;
    };
    // Pre-write recent blocklist.txt so constructor does not trigger background refresh
    fs.writeFileSync(path.join(dir1, 'blocklist.txt'), 'existing-tracker.example.com\n');
    const blNative = new Blocklist(dir1, dispatcher, noopLog, {
      sources: [feedUrl],
      allowLoopback: true,
      nativeHooks: {
        getAddon: () => mockAddon as never,
        modLoad: mockModLoad
      }
    });
    const okNative = await blNative.refresh();
    assert.equal(okNative, false);
    assert.equal(modLoadCalls, 2, 'constructor + refresh should invoke modLoad');
    assert.equal(rawAddonLoadCalls, 0, 'MUST NOT fall through to native.loadBlocklistNative when modLoad returns 0');
    assert.equal(blNative.size(), 174_000, 'live native blocklist size must be preserved');
    assert.equal(blNative.blocked('existing-tracker.example.com'), true, 'live native host must stay blocked');

    // 2. Direct addon fallback path: when modLoad is unavailable, native.loadBlocklistNative MUST receive MIN_REFRESH_DOMAINS
    let receivedMinDomains: number | undefined;
    let fallbackCount = 174_000;
    const mockAddonOnly = {
      loadBlocklistNative: (_text: string, _seeds?: string[], minDomains?: number) => {
        receivedMinDomains = minDomains;
        if (minDomains && minDomains > 100) return 0;
        return fallbackCount;
      },
      isHostBlockedNative: (h: string) => h.toLowerCase() === 'kept-direct.example.com',
      blocklistSizeNative: () => fallbackCount
    };
    fs.writeFileSync(path.join(dir2, 'blocklist.txt'), 'kept-direct.example.com\n');
    const blDirect = new Blocklist(dir2, dispatcher, noopLog, {
      sources: [feedUrl],
      allowLoopback: true,
      nativeHooks: {
        getAddon: () => mockAddonOnly as never,
        modLoad: undefined
      }
    });
    const okDirect = await blDirect.refresh();
    assert.equal(okDirect, false);
    assert.equal(receivedMinDomains, 10_000, 'fallback direct loadBlocklistNative must enforce MIN_REFRESH_DOMAINS');
    assert.equal(blDirect.size(), 174_000);
    assert.equal(blDirect.blocked('kept-direct.example.com'), true);

    // 3. Pure JS path: pre-loaded 10,500 unique domains preserved when refresh has 12,000 duplicate lines
    const initialLines: string[] = ['keep-me.example.com'];
    for (let i = 0; i < 10_500; i++) initialLines.push(`d${i}.block.test`);
    fs.writeFileSync(path.join(dir3, 'blocklist.txt'), initialLines.join('\n'));
    const blJs = new Blocklist(dir3, dispatcher, noopLog, {
      sources: [feedUrl],
      allowLoopback: true,
      nativeHooks: { getAddon: () => null, modLoad: undefined }
    });
    const prevSize = blJs.size();
    assert.ok(prevSize >= 10_500);
    const okJs = await blJs.refresh();
    assert.equal(okJs, false);
    assert.equal(blJs.size(), prevSize);
    assert.equal(blJs.blocked('keep-me.example.com'), true);
    assert.equal(blJs.blocked('dup.example.com'), false);
  } finally {
    await dispatcher.close().catch(() => undefined);
    await new Promise<void>((r) => srv.close(() => r()));
    fs.rmSync(dir1, { recursive: true, force: true });
    fs.rmSync(dir2, { recursive: true, force: true });
    fs.rmSync(dir3, { recursive: true, force: true });
  }
});

test('Op #28 mapNativeStremioBatchRows splits multi-language "EN, HI" into ["EN", "HI"] for profile scoring', () => {
  const items = mapNativeStremioBatchRows(
    [
      {
        url: 'https://download.real-debrid.com/d/abc/movie-4k.mkv',
        name: '[RD+] Torrentio 4K',
        title: 'Movie.2160p.WEB-DL.HEVC.Atmos',
        quality: '4K',
        qualityRank: 2160,
        codec: 'HEVC',
        hdr: 'HDR',
        audio: 'Atmos',
        source: 'WEB-DL',
        language: 'EN, HI',
        isCached: true
      },
      {
        url: 'https://download.real-debrid.com/d/def/movie-fr.mkv',
        name: '[RD+] Torrentio 4K',
        title: 'Movie.2160p.WEB-DL.HEVC.Atmos',
        quality: '4K',
        qualityRank: 2160,
        codec: 'HEVC',
        hdr: 'HDR',
        audio: 'Atmos',
        source: 'WEB-DL',
        language: 'FR',
        isCached: true
      }
    ],
    'torrentio.strem.fun'
  );

  assert.equal(items.length, 2);
  assert.deepEqual(items[0].meta?.languages, ['EN', 'HI']);
  assert.deepEqual(items[1].meta?.languages, ['FR']);

  const hiMulti = scoreStreamForProfile(items[0], { preferredAudio: 'HI', maxResolution: 2160 });
  const hiFr = scoreStreamForProfile(items[1], { preferredAudio: 'HI', maxResolution: 2160 });
  assert.equal(hiMulti - hiFr, 160, 'multi-language "EN, HI" stream must earn +160 preferred audio bonus for HI');

  const enMulti = scoreStreamForProfile(items[0], { preferredAudio: 'EN', maxResolution: 2160 });
  const enFr = scoreStreamForProfile(items[1], { preferredAudio: 'EN', maxResolution: 2160 });
  assert.equal(enMulti - enFr, 160, 'multi-language "EN, HI" stream must earn +160 preferred audio bonus for EN');
});

test('stremio.ts enriches tmdb: IDs, returns JSON 404 on /stremio/catalog/*, uses LAN origin on /configure, and scopes /stremio/qr.svg', async () => {
  const prevLanIp = process.env.EASYPLAY_LAN_IP;
  const prevTrustProxy = process.env.TRUST_PROXY;
  process.env.EASYPLAY_LAN_IP = '192.168.42.77';
  delete process.env.TRUST_PROXY;

  const metaCalls: Array<{ type: string; id: string }> = [];
  const raceCalls: Array<Record<string, unknown>> = [];
  const deeplinkCalls: Array<{ tmdb: string; type: string; season: number; episode: number; anime: boolean; imdb?: string }> = [];

  const mockCtx = {
    port: 0,
    log: noopLog,
    dispatcher: new Agent(),
    settings: {
      get: () => ({ port: 8085, siteRules: {}, maxQuality: 0 })
    },
    catalog: {
      meta: async (type: 'movie' | 'series', id: string): Promise<CatalogTitle | null> => {
        metaCalls.push({ type, id });
        if (id === 'tmdb:550') {
          return {
            id: 'tt0137523',
            tmdb: '550',
            type: 'movie',
            name: 'Fight Club',
            year: '1999',
            released: '1999-10-15',
            rating: '8.8',
            poster: '',
            background: '',
            overview: '',
            runtime: '139 min',
            genres: 'Drama',
            trailer: '',
            anime: false,
            episodes: []
          };
        }
        if (id === 'tmdb:1399') {
          return {
            id: 'tt0944947',
            tmdb: '1399',
            type: 'series',
            name: 'Game of Thrones',
            year: '2011–2019',
            released: '2011-04-17',
            rating: '9.2',
            poster: '',
            background: '',
            overview: '',
            runtime: '57 min',
            genres: 'Drama',
            trailer: '',
            anime: true,
            episodes: []
          };
        }
        return null;
      },
      resolveDeeplinks: async (
        tmdb: string,
        type: 'movie' | 'series',
        season = 1,
        episode = 1,
        anime = false,
        imdb = ''
      ) => {
        deeplinkCalls.push({ tmdb, type, season, episode, anime, imdb });
        return [];
      }
    },
    racer: {
      hostPriority: () => 0,
      race: async (req: Record<string, unknown>) => {
        raceCalls.push(req);
        return {
          ok: true,
          elapsedMs: 12,
          attempts: 1,
          winner: {
            url: 'https://cdn.example.test/stream.m3u8',
            type: 'hls',
            host: 'cdn.example.test',
            siteUrl: 'https://cdn.example.test',
            pageUrl: 'https://cdn.example.test',
            via: 'addon',
            elapsedMs: 12,
            ttfbMs: 12,
            qualityHeight: 1080,
            qualityLabel: '1080p',
            score: 900
          },
          backups: []
        };
      }
    },
    site: { close: async () => undefined }
  } as unknown as ServerCtx;

  const app = express();
  app.use(stremioRoutes(mockCtx));
  // Simulate production SPA catch-all to verify /stremio/catalog/* never falls through to index.html
  app.get('*', (_req, res) => {
    res.status(200).type('html').send('<html><body>SPA INDEX</body></html>');
  });

  const srv = http.createServer(app);
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const port = (srv.address() as { port: number }).port;
  mockCtx.port = port;
  const base = `http://127.0.0.1:${port}`;

  try {
    // 1. tmdb: movie enrichment
    const rMovie = await fetch(`${base}/stremio/stream/movie/tmdb%3A550.json`);
    assert.equal(rMovie.status, 200);
    const jMovie = (await rMovie.json()) as { streams: unknown[] };
    assert.equal(jMovie.streams.length, 1);
    assert.deepEqual(metaCalls[0], { type: 'movie', id: 'tmdb:550' });
    assert.equal(raceCalls[0].title, 'Fight Club');
    assert.equal(raceCalls[0].year, '1999');
    assert.equal(raceCalls[0].imdb, 'tt0137523');
    assert.equal(raceCalls[0].tmdb, '550');
    assert.equal(deeplinkCalls[0].imdb, 'tt0137523');

    // 2. tmdb: series enrichment (tmdb:1399:1:2)
    const rSeries = await fetch(`${base}/stremio/stream/series/tmdb%3A1399%3A1%3A2.json`);
    assert.equal(rSeries.status, 200);
    assert.deepEqual(metaCalls[1], { type: 'series', id: 'tmdb:1399' });
    assert.equal(raceCalls[1].title, 'Game of Thrones');
    assert.equal(raceCalls[1].year, '2011');
    assert.equal(raceCalls[1].imdb, 'tt0944947');
    assert.equal(raceCalls[1].tmdb, '1399');
    assert.equal(raceCalls[1].season, 1);
    assert.equal(raceCalls[1].episode, 2);
    assert.equal(deeplinkCalls[1].anime, true);

    // 3. /stremio/catalog/* returns JSON 404, NOT SPA HTML 200
    for (const p of ['/stremio/catalog/movie/top.json', '/stremio/eyJtb2RlIjoicHJveHkifQ/catalog/series/top.json', '/stremio/meta/movie/tt0137523.json']) {
      const r404 = await fetch(`${base}${p}`);
      assert.equal(r404.status, 404, `${p} must return 404`);
      assert.ok((r404.headers.get('content-type') ?? '').includes('application/json'), `${p} must be JSON`);
      const body = (await r404.json()) as { err?: string };
      assert.equal(body.err, 'not found');
    }

    // 4. /stremio/configure resolves LAN IP origin when accessed on localhost / 127.0.0.1
    const rCfgLocal = await fetch(`${base}/stremio/configure`);
    assert.equal(rCfgLocal.status, 200);
    const htmlLocal = await rCfgLocal.text();
    assert.ok(
      htmlLocal.includes(`http://192.168.42.77:${port}/stremio/manifest.json`),
      'configure page on 127.0.0.1 must advertise LAN IP manifest URL'
    );
    assert.ok(
      htmlLocal.includes(`origin="http://192.168.42.77:${port}"`),
      'inline script must preserve LAN origin instead of overwriting with location.origin'
    );

    // 4b. /stremio/configure preserves forwarded HTTPS host when TRUST_PROXY=1
    process.env.TRUST_PROXY = '1';
    const rCfgProxy = await fetch(`${base}/stremio/configure`, {
      headers: {
        'x-forwarded-proto': 'https',
        'x-forwarded-host': 'cinema.example.com'
      }
    });
    assert.equal(rCfgProxy.status, 200);
    const htmlProxy = await rCfgProxy.text();
    assert.ok(htmlProxy.includes('https://cinema.example.com/stremio/manifest.json'));
    delete process.env.TRUST_PROXY;

    // 5. /stremio/qr.svg scoping
    const allowedUrls = [
      `http://192.168.42.77:${port}/stremio/manifest.json`,
      `http://192.168.42.77:${port}/stremio/eyJwaW4iOiIxMjM0In0/manifest.json`,
      `stremio://127.0.0.1:${port}/stremio/manifest.json`,
      `http://127.0.0.1:${port}/stremio/configure`
    ];
    for (const u of allowedUrls) {
      const rOk = await fetch(`${base}/stremio/qr.svg?u=${encodeURIComponent(u)}`);
      assert.equal(rOk.status, 200, `expected allowed QR URL: ${u}`);
      assert.ok((rOk.headers.get('content-type') ?? '').includes('image/svg+xml'));
    }

    const blockedUrls = [
      'https://evil.phishing.example/login',
      'https://evil.phishing.example/stremio/manifest.json',
      `http://127.0.0.1:${port}/api/proxy?url=https://evil.example`,
      `http://192.168.42.77:${port}/stremio/manifest.json?redirect=https://evil.example`,
      'http://192.168.42.77@evil.example/stremio/manifest.json',
      'javascript:alert(1)'
    ];
    for (const u of blockedUrls) {
      const rBad = await fetch(`${base}/stremio/qr.svg?u=${encodeURIComponent(u)}`);
      assert.equal(rBad.status, 400, `expected blocked QR URL: ${u}`);
    }
  } finally {
    if (prevLanIp === undefined) delete process.env.EASYPLAY_LAN_IP;
    else process.env.EASYPLAY_LAN_IP = prevLanIp;
    if (prevTrustProxy === undefined) delete process.env.TRUST_PROXY;
    else process.env.TRUST_PROXY = prevTrustProxy;
    await (mockCtx.dispatcher as unknown as Agent).close().catch(() => undefined);
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

test('catalog.ts resolveDeeplinks replaces {imdb} and drops unresolved {anilist}/{mal}/{audio}/{imdb} templates', async () => {
  const dir = makeTmpDir('ep-deeplink-');
  const dispatcher = new Agent();
  const cat = new CatalogService(dir, dispatcher, noopLog, () => undefined, () => undefined, () => [], () => [], { allowLoopback: true });

  // Inject deterministic deeplinks table to test template substitution offline
  (cat as unknown as {
    deeplinks: Record<string, { movie?: string; tv?: string; episode?: string; anime?: string; stable?: boolean }>;
    deeplinksAt: number;
    sitesMetaAt: number;
  }).deeplinks = {
    'imdb-only.example': { movie: '/embed/{imdb}' },
    'tmdb-only.example': { movie: '/movie/{tmdb}', episode: '/tv/{tmdb}/{season}/{episode}' },
    'anilist-broken.example': { movie: '/watch/{anilist}', anime: '/watch/{anilist}/{episode}?audio={audio}' },
    'mal-broken.example': { anime: '/anime/{mal}/{episode}' },
    'anime-fallback.example': {
      anime: '/anime/{anilist}/{episode}',
      episode: '/tv/{tmdb}/{season}/{episode}'
    }
  };
  (cat as unknown as { deeplinksAt: number }).deeplinksAt = Date.now();
  (cat as unknown as { sitesMetaAt: number }).sitesMetaAt = Date.now();

  try {
    // Movie WITH imdb: resolves {imdb} and {tmdb}, skips {anilist}
    const withImdb = await cat.resolveDeeplinks('550', 'movie', 1, 1, false, 'tt0137523');
    const byHostWith = new Map(withImdb.map((d) => [d.host, d.url]));
    assert.equal(byHostWith.get('imdb-only.example'), 'https://imdb-only.example/embed/tt0137523');
    assert.equal(byHostWith.get('tmdb-only.example'), 'https://tmdb-only.example/movie/550');
    assert.equal(byHostWith.has('anilist-broken.example'), false, 'unresolved {anilist} template must be skipped');

    // Movie WITHOUT imdb: skips unresolved {imdb} template too
    const withoutImdb = await cat.resolveDeeplinks('550', 'movie', 1, 1, false, '');
    const byHostWithout = new Map(withoutImdb.map((d) => [d.host, d.url]));
    assert.equal(byHostWithout.has('imdb-only.example'), false, 'unresolved {imdb} template must be skipped when imdb is absent');
    assert.equal(byHostWithout.get('tmdb-only.example'), 'https://tmdb-only.example/movie/550');

    // Anime series: skips unresolved {anilist}/{audio}/{mal}, falls back to resolvable episode template
    const animeRes = await cat.resolveDeeplinks('37854', 'series', 1, 5, true, 'tt0388629');
    const byHostAnime = new Map(animeRes.map((d) => [d.host, d.url]));
    assert.equal(byHostAnime.has('anilist-broken.example'), false);
    assert.equal(byHostAnime.has('mal-broken.example'), false);
    assert.equal(byHostAnime.get('anime-fallback.example'), 'https://anime-fallback.example/tv/37854/1/5');
    for (const d of animeRes) {
      assert.equal(/\{[^}]+\}/.test(d.url), false, `emitted URL must never contain raw placeholder: ${d.url}`);
    }
  } finally {
    await dispatcher.close().catch(() => undefined);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('catalog.ts scoreTitleMatchJs supports out-of-order multi-word matching with Rust search.rs parity', () => {
  const outOfOrder = scoreTitleMatchJs('knight dark', 'The Dark Knight');
  const inOrder = scoreTitleMatchJs('dark knight', 'The Dark Knight');
  const exact = scoreTitleMatchJs('the dark knight', 'The Dark Knight');
  const miss = scoreTitleMatchJs('knight matrix', 'The Dark Knight');

  assert.ok(outOfOrder > 0, `expected out-of-order match > 0, got ${outOfOrder}`);
  assert.ok(inOrder > outOfOrder, `in-order (${inOrder}) should outrank out-of-order (${outOfOrder})`);
  assert.ok(exact > inOrder, `exact (${exact}) should outrank partial (${inOrder})`);
  assert.equal(miss, 0, 'unmatched query token must score 0');
});

test('proxy.ts JS HLS parser handles case-insensitive uri="..." and #EXT-X-PLAYLIST-TYPE:VOD', () => {
  const vodByType = [
    '#EXTM3U',
    '#EXT-X-VERSION:7',
    '#EXT-X-PLAYLIST-TYPE:VOD',
    '#EXT-X-MAP:uri="init/head.mp4"',
    '#EXT-X-KEY:METHOD=AES-128,Uri="keys/k.bin"',
    '#EXTINF:6.0,',
    'seg1.m4s'
  ].join('\n');
  const baseUrl = 'https://cdn.example.com/hls/index.m3u8';
  const rewritten = rewriteM3u8Js(vodByType, baseUrl, 'UA', 'https://ref.test/', '', '', 'sid=1');
  assert.ok(
    rewritten.includes('URI="/api/proxy?url=https%3A%2F%2Fcdn.example.com%2Fhls%2Finit%2Fhead.mp4'),
    'lowercase uri="..." must be rewritten'
  );
  assert.ok(
    rewritten.includes('URI="/api/proxy?url=https%3A%2F%2Fcdn.example.com%2Fhls%2Fkeys%2Fk.bin'),
    'mixed-case Uri="..." must be rewritten'
  );

  const extracted = rewriteAndExtractM3u8Js(vodByType, baseUrl, 'UA', 'https://ref.test/', '', '', 'sid=1', 10);
  assert.equal(extracted.isVod, true, '#EXT-X-PLAYLIST-TYPE:VOD must mark playlist as VOD even without #EXT-X-ENDLIST');
  assert.equal(extracted.isMaster, false);
  assert.equal(extracted.initUrl, 'https://cdn.example.com/hls/init/head.mp4');
  assert.deepEqual(extracted.segUrls, ['https://cdn.example.com/hls/seg1.m4s']);

  const liveEvent = '#EXTM3U\n#EXT-X-PLAYLIST-TYPE:EVENT\n#EXTINF:4.0,\nseg1.ts\n';
  assert.equal(rewriteAndExtractM3u8Js(liveEvent, baseUrl, 'UA', '', '', '', '', 10).isVod, false);
});
