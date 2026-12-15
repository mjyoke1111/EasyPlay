import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as http from 'node:http';
import express from 'express';
import { Agent } from 'undici';
import { DEFAULT_SETTINGS, type AppSettings } from '@easyplay/core';
import { DebridService } from '../src/debrid.js';
import { Blocklist } from '../src/hagezi.js';
import { pickDefaultHlsAudioUrl, proxyHandler, sortHlsMasterHighestFirst } from '../src/proxy.js';
import { StreamRacer } from '../src/engine/racer.js';
import { ClientRegistry, type CastStream } from '../src/clients.js';
import { createLogger } from '../src/util.js';

let fixture: http.Server;
let fixtureBase = '';
let proxySrv: http.Server;
let proxyBase = '';
let proxy: ReturnType<typeof proxyHandler>;
let dispatcher: Agent;

let unrestrictHits = 0;
let masterMultiVariantHits = 0;
let top4kVariantHits = 0;
let defaultAudioHits = 0;

function makeSettings(): AppSettings {
  return {
    ...DEFAULT_SETTINGS,
    debrid: {
      ...DEFAULT_SETTINGS.debrid,
      realdebrid: { apiKey: 'rd_wave1_test_key_9999', enabled: true }
    }
  };
}

before(async () => {
  dispatcher = new Agent({ connect: { rejectUnauthorized: false } });
  const log = createLogger('wave1-test');

  fixture = http.createServer((req, res) => {
    const u = req.url ?? '/';
    if (u === '/hls/master.m3u8') {
      res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
      res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=4500000,RESOLUTION=1920x1080\n/hls/slow-variant.m3u8\n');
      return;
    }
    if (u === '/hls/slow-variant.m3u8') {
      setTimeout(() => {
        if (res.writableEnded || res.destroyed) return;
        res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
        res.end('#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4.0,\n/hls/seg0.ts\n#EXT-X-ENDLIST\n');
      }, 900);
      return;
    }
    if (u === '/hls/seg0.ts') {
      const ts = Buffer.alloc(188 * 2, 0x11);
      ts[0] = 0x47;
      ts[188] = 0x47;
      res.writeHead(200, { 'content-type': 'video/mp2t' });
      res.end(ts);
      return;
    }
    if (u === '/addon-fast/stream/movie/tt0133093.json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          streams: [
            {
              name: 'FastAddon 1080p',
              title: 'The Matrix 1080p WEB-DL',
              url: `${fixtureBase}/hls/fast-1080.m3u8`
            }
          ]
        })
      );
      return;
    }
    if (u === '/addon-slow/stream/movie/tt0133093.json') {
      setTimeout(() => {
        if (res.writableEnded || res.destroyed) return;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ streams: [] }));
      }, 1800);
      return;
    }
    if (u === '/hls/fast-1080.m3u8') {
      res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
      res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080\n/hls/fast-media.m3u8\n');
      return;
    }
    if (u === '/hls/fast-media.m3u8') {
      res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
      res.end('#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4.0,\n/hls/seg0.ts\n#EXT-X-ENDLIST\n');
      return;
    }
    if (u === '/hls/multi-master.m3u8') {
      masterMultiVariantHits += 1;
      res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
      res.end(
        '#EXTM3U\n' +
        '#EXT-X-VERSION:6\n' +
        '#EXT-X-INDEPENDENT-SEGMENTS\n' +
        '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Spanish",LANGUAGE="es",URI="/hls/audio-es.m3u8"\n' +
        '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",LANGUAGE="en",DEFAULT=YES,AUTOSELECT=YES,URI="/hls/audio-en.m3u8"\n' +
        '#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360,AUDIO="aud"\n' +
        '/hls/360p.m3u8\n' +
        '#EXT-X-STREAM-INF:BANDWIDTH=5500000,RESOLUTION=1920x1080,AUDIO="aud"\n' +
        '/hls/1080p.m3u8\n' +
        '#EXT-X-STREAM-INF:BANDWIDTH=18000000,RESOLUTION=3840x1600,AUDIO="aud"\n' +
        '/hls/4k.m3u8\n'
      );
      return;
    }
    if (u === '/hls/4k.m3u8') {
      top4kVariantHits += 1;
      res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
      res.end('#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4.0,\n/hls/seg0.ts\n#EXT-X-ENDLIST\n');
      return;
    }
    if (u === '/hls/audio-en.m3u8') {
      defaultAudioHits += 1;
      res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
      res.end('#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4.0,\n/hls/seg0.ts\n#EXT-X-ENDLIST\n');
      return;
    }
    if (u === '/rd/unrestrict/link' && req.method === 'POST') {
      unrestrictHits += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          download: `${fixtureBase}/hls/seg0.ts`,
          filename: 'Movie.2026.2160p.mkv',
          filesize: 4_000_000_000
        })
      );
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });

  await new Promise<void>((resolve) => fixture.listen(0, '127.0.0.1', resolve));
  const fAddr = fixture.address() as { port: number };
  fixtureBase = `http://127.0.0.1:${fAddr.port}`;

  proxy = proxyHandler(log, () => dispatcher);
  const app = express();
  app.use('/api/proxy', proxy);
  proxySrv = http.createServer(app);
  await new Promise<void>((resolve) => proxySrv.listen(0, '127.0.0.1', resolve));
  const pAddr = proxySrv.address() as { port: number };
  proxyBase = `http://127.0.0.1:${pAddr.port}`;
});

after(async () => {
  await new Promise<void>((resolve) => proxySrv.close(() => resolve()));
  await new Promise<void>((resolve) => fixture.close(() => resolve()));
  await dispatcher.close();
});

test('proxy serves prewarmed master manifest immediately without blocking on slow variant/segment prewarm', async () => {
  const masterUrl = `${fixtureBase}/hls/master.m3u8`;
  const warmPromise = proxy.prewarmStream(masterUrl, {}, '', { allowLoopback: true });
  // Give master fetch a brief moment to land in flight, while 900ms child variant is still downloading
  await new Promise((r) => setTimeout(r, 40));

  const t0 = Date.now();
  const res = await fetch(`${proxyBase}/api/proxy?url=${encodeURIComponent(masterUrl)}`, {
    headers: { 'x-easyplay-allow-loopback': '1' }
  });
  const body = await res.text();
  const elapsed = Date.now() - t0;

  assert.equal(res.status, 200);
  assert.match(body, /#EXTM3U/);
  assert.ok(elapsed < 350, `Expected manifest response <350ms while child variant takes 900ms, got ${elapsed}ms`);

  const warmed = await warmPromise;
  assert.equal(warmed, true);
});

test('StreamRacer streaming addon fan-in wins on fast addon without waiting on dead/slow sibling addon', async () => {
  const log = createLogger('wave1-racer');
  const fakeSite = {
    available: () => false,
    open: async () => { throw new Error('unused'); },
    get: () => undefined,
    close: async () => undefined
  } as unknown as ConstructorParameters<typeof StreamRacer>[0];

  const fakeBlocklist = { isBlocked: () => false } as unknown as Blocklist;
  const racer = new StreamRacer(
    fakeSite,
    dispatcher,
    fakeBlocklist,
    log,
    () => undefined,
    () => ({}),
    () => true,
    undefined,
    () => []
  );

  const t0 = Date.now();
  const result = await racer.race({
    imdb: 'tt0133093',
    mediaType: 'movie',
    sites: [],
    streamAddons: [`${fixtureBase}/addon-fast`, `${fixtureBase}/addon-slow`],
    allowLoopback: true
  });
  const elapsed = Date.now() - t0;

  assert.equal(result.ok, true);
  assert.equal(result.winner?.url, `${fixtureBase}/hls/fast-1080.m3u8`);
  assert.ok(elapsed < 600, `Expected fast addon win <600ms despite 1800ms slow sibling addon, got ${elapsed}ms`);
});

test('DebridService.unrestrictUrl caches repeated links, coalesces concurrent calls, and clears on invalidateCache', async () => {
  unrestrictHits = 0;
  const log = createLogger('wave1-debrid');
  const svc = new DebridService(() => makeSettings(), log, {
    baseUrls: { realdebrid: `${fixtureBase}/rd` },
    allowLoopback: true,
    dispatcher
  });

  const [a, b] = await Promise.all([
    svc.unrestrictUrl('realdebrid', 'https://real-debrid.com/d/CACHE_TEST_1'),
    svc.unrestrictUrl('realdebrid', 'https://real-debrid.com/d/CACHE_TEST_1')
  ]);
  assert.equal(a.url, `${fixtureBase}/hls/seg0.ts`);
  assert.equal(b.url, a.url);
  assert.equal(unrestrictHits, 1, 'concurrent unrestrict calls for same link should coalesce');

  const c = await svc.unrestrictUrl('realdebrid', 'https://real-debrid.com/d/CACHE_TEST_1');
  assert.equal(c.url, a.url);
  assert.equal(unrestrictHits, 1, 'repeat unrestrict call within TTL should hit cache');

  svc.invalidateCache('realdebrid');
  const d = await svc.unrestrictUrl('realdebrid', 'https://real-debrid.com/d/CACHE_TEST_1');
  assert.equal(d.url, a.url);
  assert.equal(unrestrictHits, 2, 'invalidateCache should clear cached unrestrict entry');
});

test('ClientRegistry.offer preserves continuity metadata (startSec, imdb/tmdb, episode, subtitles)', () => {
  const reg = new ClientRegistry();
  const sent: string[] = [];
  const fakeWs = {
    readyState: 1,
    send: (msg: string) => { sent.push(msg); }
  } as unknown as import('ws').WebSocket;

  assert.equal(reg.add(fakeWs, 'living-room-tv', 'Living Room TV', 'tizen'), true);

  const stream: CastStream = {
    url: 'https://cdn.example.com/master.m3u8',
    title: 'Severance S2E5',
    type: 'hls',
    startSec: 1842,
    imdb: 'tt11280740',
    tmdb: '95396',
    mediaType: 'series',
    season: 2,
    episode: 5,
    poster: 'https://img.example.com/poster.jpg',
    backdrop: 'https://img.example.com/backdrop.jpg',
    live: false,
    subtitles: [{ url: 'https://cdn.example.com/en.vtt', lang: 'en', label: 'English' }]
  };

  assert.equal(reg.offer('living-room-tv', { id: 'phone-1', name: 'Phone' }, stream), true);
  assert.equal(sent.length, 1);
  const parsed = JSON.parse(sent[0]) as { type: string; data: { stream: CastStream } };
  assert.equal(parsed.type, 'cast:offer');
  assert.equal(parsed.data.stream.startSec, 1842);
  assert.equal(parsed.data.stream.imdb, 'tt11280740');
  assert.equal(parsed.data.stream.season, 2);
  assert.equal(parsed.data.stream.episode, 5);
  assert.equal(parsed.data.stream.subtitles?.length, 1);
});

test('sortHlsMasterHighestFirst & pickDefaultHlsAudioUrl put 4K/peak variant first and prewarm video + default audio on cold miss', async () => {
  const sample =
    '#EXTM3U\n' +
    '#EXT-X-INDEPENDENT-SEGMENTS\n' +
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="ES",URI="es.m3u8"\n' +
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="EN",DEFAULT=YES,URI="en.m3u8"\n' +
    '#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=640x360\n' +
    'low.m3u8\n' +
    '#EXT-X-STREAM-INF:BANDWIDTH=4500000,RESOLUTION=1920x1080\n' +
    'hd.m3u8\n' +
    '#EXT-X-STREAM-INF:BANDWIDTH=18000000,RESOLUTION=3840x1600\n' +
    'uhd.m3u8\n';

  const sorted = sortHlsMasterHighestFirst(sample);
  const idx4k = sorted.indexOf('uhd.m3u8');
  const idx1080 = sorted.indexOf('hd.m3u8');
  const idx360 = sorted.indexOf('low.m3u8');
  assert.ok(idx4k > 0 && idx4k < idx1080 && idx1080 < idx360, 'Master variants must be ordered 4K -> 1080p -> 360p');
  assert.equal(sorted.indexOf('#EXT-X-INDEPENDENT-SEGMENTS') < idx4k, true, 'Header tags stay before variants');
  assert.equal(
    pickDefaultHlsAudioUrl(sample, 'https://cdn.example.com/hls/master.m3u8'),
    'https://cdn.example.com/hls/en.m3u8'
  );

  // Cold GET miss on a master playlist must return variants sorted highest-first AND trigger background prewarm of top 4K + default EN audio
  masterMultiVariantHits = 0;
  top4kVariantHits = 0;
  defaultAudioHits = 0;
  const masterUrl = `${fixtureBase}/hls/multi-master.m3u8`;
  const res = await fetch(`${proxyBase}/api/proxy?url=${encodeURIComponent(masterUrl)}`, {
    headers: { 'x-easyplay-allow-loopback': '1' }
  });
  const body = await res.text();
  assert.equal(res.status, 200);
  const p4k = body.indexOf(encodeURIComponent(`${fixtureBase}/hls/4k.m3u8`));
  const p1080 = body.indexOf(encodeURIComponent(`${fixtureBase}/hls/1080p.m3u8`));
  const p360 = body.indexOf(encodeURIComponent(`${fixtureBase}/hls/360p.m3u8`));
  assert.ok(p4k > 0 && p4k < p1080 && p1080 < p360, 'Proxied master playlist must deliver 4K variant first');

  // Allow background child prewarm to settle, then verify both top 4K video + default EN audio were prewarmed
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(masterMultiVariantHits, 1);
  assert.ok(top4kVariantHits >= 1, 'Cold master miss must prewarm highest-quality 4K variant');
  assert.ok(defaultAudioHits >= 1, 'Cold master miss must prewarm DEFAULT=YES audio rendition');
});
