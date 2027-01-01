import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as http from 'node:http';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { deflateSync } from 'node:zlib';
import { Agent } from 'undici';
import { createEasyPlayServer, type EasyPlayHandle } from '../src/main.js';
import { compressionMiddleware } from '../src/compress.js';
import { CatalogService, rankDeeplinks } from '../src/catalog.js';
import { extractFromPage, isChallengeHtml } from '../src/extract.js';
import { proxyHandler } from '../src/proxy.js';
import { probeStreamQuality, scoreRaceCandidate, StreamRacer, type HostStats } from '../src/engine/racer.js';
import { computeMinVodSec, parseManifestProbeJs } from '../src/engine/racer-probe.js';
import { parseStremioStreamListFast } from '../src/streamaddon.js';
import { createLogger } from '../src/util.js';

let handle: EasyPlayHandle;
let fixture: http.Server;
let base = '';
let tmpDir = '';
let hasBrowser = false;
let swrHits = 0;
let swrPayload = JSON.stringify({ version: 1 });
let masterHits = 0;
let vodHits = 0;
let flakyProxyHits = 0;
let mpdTemplateHits = 0;
const segHits: Record<string, number> = {};

function buildMiniPngTs(packets = 2): { png: Buffer; ts: Buffer } {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ts = Buffer.alloc(packets * 188, 0xff);
  for (let p = 0; p < packets; p++) {
    const off = p * 188;
    ts[off] = 0x47;
    ts[off + 1] = 0x40;
    ts[off + 2] = (p + 1) & 0xff;
    ts[off + 3] = 0x10 | (p & 0x0f);
  }
  const crc32 = (buf: Buffer): number => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
      c ^= buf[i];
      for (let b = 0; b < 8; b++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer): Buffer => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(data.length, 0);
    head.write(type, 4, 4, 'latin1');
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
    return Buffer.concat([head, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0);
  ihdr.writeUInt32BE(1, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const itxt = Buffer.concat([
    Buffer.from('ts'),
    Buffer.from([0, 0, 0, 0, 0]),
    Buffer.from(ts.toString('base64'))
  ]);
  const idat = deflateSync(Buffer.from([0, 10, 20, 30, 40]));
  return {
    ts,
    png: Buffer.concat([sig, chunk('IHDR', ihdr), chunk('iTXt', itxt), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))])
  };
}
const samplePngTs = buildMiniPngTs(2);

function hiddenFetchHtml(pathB64: string, delayMs: number, label: string): string {
  return `<!doctype html><html><head><title>${label}</title></head><body>
<h1>${label}</h1>
<video width="640" height="360"></video>
<script>
setTimeout(function () {
  fetch(atob('${pathB64}')).catch(function () {});
}, ${delayMs});
</script>
</body></html>`;
}

before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'easyplay-racer-'));
  fixture = http.createServer((req, res) => {
    const u = req.url ?? '/';
    if (u === '/hls/master-4k.m3u8') {
      res.setHeader('content-type', 'application/vnd.apple.mpegurl');
      res.end([
        '#EXTM3U',
        '#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=854x480',
        '480/index.m3u8',
        '#EXT-X-STREAM-INF:BANDWIDTH=5200000,RESOLUTION=1920x1080',
        '1080/index.m3u8',
        '#EXT-X-STREAM-INF:BANDWIDTH=12000000,RESOLUTION=3840x2160',
        '2160/index.m3u8'
      ].join('\n'));
      return;
    }
    if (u === '/hls/480.m3u8') {
      res.setHeader('content-type', 'application/vnd.apple.mpegurl');
      res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=854x480\n480/seg.m3u8\n');
      return;
    }
    if (u === '/hls/1080.m3u8') {
      res.setHeader('content-type', 'application/vnd.apple.mpegurl');
      res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=5200000,RESOLUTION=1920x1080\n1080/seg.m3u8\n');
      return;
    }
    if (u === '/dash/manifest.mpd') {
      res.setHeader('content-type', 'application/dash+xml');
      res.end('<?xml version="1.0"?><MPD><Period><AdaptationSet><Representation height="720" bandwidth="2500000"/><Representation height="1080" bandwidth="5000000"/></AdaptationSet></Period></MPD>');
      return;
    }
    if (u === '/video/movie-1080p.mp4') {
      res.statusCode = req.headers.range ? 206 : 200;
      res.setHeader('content-type', 'video/mp4');
      res.setHeader('content-length', '4');
      res.end(Buffer.from([0, 0, 0, 0]));
      return;
    }
    if (u === '/dead-html') {
      res.setHeader('content-type', 'text/html');
      res.end('<html><body>not a stream</body></html>');
      return;
    }
    if (u === '/site-dead') {
      res.statusCode = 500;
      res.end('fail');
      return;
    }
    if (u === '/site-sd') {
      res.setHeader('content-type', 'text/html');
      res.end(hiddenFetchHtml(Buffer.from('/hls/480.m3u8').toString('base64'), 40, 'Fast SD Site'));
      return;
    }
    if (u === '/site-fhd') {
      res.setHeader('content-type', 'text/html');
      res.end(hiddenFetchHtml(Buffer.from('/hls/1080.m3u8').toString('base64'), 350, 'HD 1080p Site'));
      return;
    }
    if (u === '/site-http') {
      res.setHeader('content-type', 'text/html');
      res.end(`<!doctype html><html><body><script>var stream = "${base}/hls/1080.m3u8";</script></body></html>`);
      return;
    }
    if (u === '/site-http-sd') {
      res.setHeader('content-type', 'text/html');
      res.end(`<!doctype html><html><body><video src="${base}/hls/480.m3u8"></video></body></html>`);
      return;
    }
    if (u === '/site-http-hd-slow') {
      setTimeout(() => {
        res.setHeader('content-type', 'text/html');
        res.end(`<!doctype html><html><body><video src="${base}/hls/1080.m3u8"></video></body></html>`);
      }, 1500);
      return;
    }
    if (u === '/sw-test.js') {
      res.setHeader('content-type', 'application/javascript');
      res.end(`self.addEventListener('install', function (e) { self.skipWaiting(); fetch('/sw-beacon.js').catch(function () {}); }); self.addEventListener('activate', function (e) { e.waitUntil(self.clients.claim()); });`);
      return;
    }
    if (u === '/sw-beacon.js') {
      res.setHeader('content-type', 'application/javascript');
      res.end('/* sw beacon */');
      return;
    }
    if (u === '/site-sw') {
      res.setHeader('content-type', 'text/html');
      res.end(`<!doctype html><html><head><title>SW Site</title></head><body><video width="640" height="360"></video><script>if (navigator.serviceWorker) { navigator.serviceWorker.register('/sw-test.js').catch(function(){}); } setTimeout(function () { fetch(atob('${Buffer.from('/hls/1080.m3u8').toString('base64')}')).catch(function(){}); }, 150);</script></body></html>`);
      return;
    }
    if (u === '/site-cdn-only') {
      res.setHeader('content-type', 'text/html');
      res.end('<!doctype html><html><body><script>var x = "https://cdn.jsdelivr.net/gh/example/pkg/manifest.webm"; var y = "https://unpkg.com/demo/video.mp4";</script></body></html>');
      return;
    }
    if (u === '/site-cdn-junk') {
      res.setHeader('content-type', 'text/html');
      res.end(`<!doctype html><html><body><script>var x = "https://cdn.jsdelivr.net/gh/example/pkg/manifest.webm"; var y = "${base}/hls/1080.m3u8";</script></body></html>`);
      return;
    }
    if (u === '/site-slow-hd') {
      res.setHeader('content-type', 'text/html');
      res.end(hiddenFetchHtml(Buffer.from('/hls/1080.m3u8').toString('base64'), 500, 'Slow HD Site'));
      return;
    }
    if (u === '/hls/master-cached.m3u8') {
      masterHits += 1;
      res.setHeader('content-type', 'application/vnd.apple.mpegurl');
      res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080\n1080.m3u8\n');
      return;
    }
    if (u === '/hls/vod-lookahead.m3u8') {
      vodHits += 1;
      res.setHeader('content-type', 'application/vnd.apple.mpegurl');
      res.end('#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:4\n#EXTINF:4.0,\nseg0.png\n#EXTINF:4.0,\nseg1.png\n#EXTINF:4.0,\nseg2.png\n#EXT-X-ENDLIST\n');
      return;
    }
    if (u === '/hls/seg0.png' || u === '/hls/seg1.png' || u === '/hls/seg2.png') {
      const name = path.basename(u);
      segHits[name] = (segHits[name] ?? 0) + 1;
      res.setHeader('content-type', 'image/png');
      res.setHeader('content-length', String(samplePngTs.png.length));
      res.end(samplePngTs.png);
      return;
    }
    if (u === '/proxy-flaky-502') {
      flakyProxyHits += 1;
      if (flakyProxyHits === 1) {
        res.statusCode = 502;
        res.end('bad gateway');
        return;
      }
      res.setHeader('content-type', 'text/plain');
      res.end('ok-after-retry');
      return;
    }
    if (u === '/dash/proxy-template.mpd') {
      mpdTemplateHits += 1;
      res.setHeader('content-type', 'application/dash+xml');
      res.end(
        [
          '<?xml version="1.0" encoding="utf-8"?>',
          '<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static">',
          '  <BaseURL>cdn/</BaseURL>',
          '  <Period>',
          '    <AdaptationSet mimeType="video/mp4">',
          '      <Representation id="1080" bandwidth="4000000">',
          '        <SegmentTemplate initialization="init_$RepresentationID$.mp4" media="chunk_$RepresentationID$_$Number$.m4s?sig=1&amp;x=2" startNumber="1" />',
          '      </Representation>',
          '    </AdaptationSet>',
          '  </Period>',
          '</MPD>'
        ].join('\n')
      );
      return;
    }
    if (u === '/swr.json') {
      swrHits += 1;
      res.setHeader('content-type', 'application/json');
      setTimeout(() => res.end(swrPayload), 40);
      return;
    }
    res.statusCode = 404;
    res.end('missing');
  });
  await new Promise<void>((resolve) => fixture.listen(0, '127.0.0.1', resolve));
  const fport = (fixture.address() as { port: number }).port;
  base = `http://127.0.0.1:${fport}`;

  handle = await createEasyPlayServer({ dataDir: tmpDir, port: 0, host: '127.0.0.1' });
  const statusRes = await fetch(`http://127.0.0.1:${handle.port}/api/site/status`);
  const status = (await statusRes.json()) as { available: boolean };
  hasBrowser = Boolean(status.available);
});

after(async () => {
  await handle?.close().catch(() => undefined);
  await new Promise<void>((resolve) => fixture?.close(() => resolve()));
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('scoreRaceCandidate ranks quality tier first, then speed, and respects maxQuality cap', () => {
  const fourK = scoreRaceCandidate({ qualityHeight: 2160, bandwidth: 12_000_000, ttfbMs: 300, elapsedMs: 900 });
  const fhdFast = scoreRaceCandidate({ qualityHeight: 1080, bandwidth: 5_000_000, ttfbMs: 40, elapsedMs: 250 });
  const fhdSlow = scoreRaceCandidate({ qualityHeight: 1080, bandwidth: 5_000_000, ttfbMs: 500, elapsedMs: 1200 });
  const sdUltraFast = scoreRaceCandidate({ qualityHeight: 480, bandwidth: 800_000, ttfbMs: 10, elapsedMs: 50 });

  assert.ok(fourK > fhdFast, '4K should outrank faster 1080p');
  assert.ok(fhdFast > sdUltraFast, '1080p should outrank faster 480p');
  assert.ok(fhdFast > fhdSlow, 'faster TTFB 1080p should outrank slower 1080p');

  const fourKCapped = scoreRaceCandidate(
    { qualityHeight: 2160, bandwidth: 12_000_000, ttfbMs: 400, elapsedMs: 1000 },
    { maxQuality: 1080 }
  );
  const fhdCappedWin = scoreRaceCandidate(
    { qualityHeight: 1080, bandwidth: 5_000_000, ttfbMs: 40, elapsedMs: 200 },
    { maxQuality: 1080 }
  );
  assert.ok(fhdCappedWin > fourKCapped, 'with maxQuality=1080, fast 1080p beats capped 4K');

  const reliable = scoreRaceCandidate({ qualityHeight: 1080, bandwidth: 4_000_000, ttfbMs: 120, elapsedMs: 400 }, { winRate: 0.95 });
  const flaky = scoreRaceCandidate({ qualityHeight: 1080, bandwidth: 4_000_000, ttfbMs: 120, elapsedMs: 400 }, { winRate: 0.1 });
  assert.ok(reliable > flaky, 'reliable host winRate boosts candidate score');
});

test('probeStreamQuality detects HLS 4K, honors maxQuality cap, detects DASH and MP4, rejects 404/HTML', async () => {
  const hls4k = await probeStreamQuality(`${base}/hls/master-4k.m3u8`, 'hls', {}, { allowLoopback: true });
  assert.equal(hls4k.ok, true);
  assert.equal(hls4k.height, 2160);
  assert.equal(hls4k.qualityLabel, '4K');
  assert.equal(hls4k.bandwidth, 12_000_000);

  const hlsCapped = await probeStreamQuality(`${base}/hls/master-4k.m3u8`, 'hls', {}, { maxQuality: 1080, allowLoopback: true });
  assert.equal(hlsCapped.ok, true);
  assert.equal(hlsCapped.height, 1080);
  assert.equal(hlsCapped.qualityLabel, '1080p');

  const dash = await probeStreamQuality(`${base}/dash/manifest.mpd`, 'dash', {}, { allowLoopback: true });
  assert.equal(dash.ok, true);
  assert.equal(dash.height, 1080);

  const mp4 = await probeStreamQuality(`${base}/video/movie-1080p.mp4`, 'mp4', {}, { allowLoopback: true });
  assert.equal(mp4.ok, true);
  assert.equal(mp4.height, 1080);

  const missing = await probeStreamQuality(`${base}/missing.m3u8`, 'hls', {}, { allowLoopback: true });
  assert.equal(missing.ok, false);

  const html = await probeStreamQuality(`${base}/dead-html`, 'hls', {}, { allowLoopback: true });
  assert.equal(html.ok, false);
});

test('StreamRacer Tier-1 HTTP extraction finds stream without launching Chromium', async () => {
  assert.ok(handle.ctx.racer);
  const res = await handle.ctx.racer.race({
    sites: [{ url: `${base}/site-http`, host: 'http-fast.example' }],
    cacheKey: 'test-http-only',
    allowLoopback: true
  });
  assert.equal(res.ok, true);
  assert.equal(res.winner?.via, 'http');
  assert.equal(res.winner?.qualityHeight, 1080);
  assert.equal(res.winner?.qualityLabel, '1080p');
});

test('StreamRacer default grace does not settle for fast 480p while a 1080p site is still responding', async (t) => {
  t.mock.method(handle.ctx.site, 'available', () => false);
  assert.ok(handle.ctx.racer);
  const res = await handle.ctx.racer.race({
    sites: [
      { url: `${base}/site-http-sd`, host: 'fast-sd-http.example' },
      { url: `${base}/site-http-hd-slow`, host: 'slow-hd-http.example' }
    ],
    cacheKey: 'test-fast-480-vs-slow-1080',
    allowLoopback: true
  });
  assert.equal(res.ok, true, res.error ?? 'race failed');
  assert.equal(res.winner?.qualityHeight, 1080, 'must wait for the 1080p candidate instead of settling on 480p');
  assert.equal(res.winner?.host, 'slow-hd-http.example');
});

test('StreamRacer does not return a cached 480p winner while a current 1080p source is pending', async (t) => {
  t.mock.method(handle.ctx.site, 'available', () => false);
  assert.ok(handle.ctx.racer);
  const sd = { url: `${base}/site-http-sd`, host: 'cached-sd-upgrade.example', maxHeight: 480 };
  const req = { cacheKey: 'test-cached-sd-upgrade', allowLoopback: true };
  const first = await handle.ctx.racer.race({ ...req, sites: [sd] });
  assert.equal(first.ok, true, first.error ?? 'race failed');
  assert.equal(first.winner?.qualityHeight, 480);

  const hd = { url: `${base}/site-http-hd-slow`, host: 'cached-hd-contender.example', maxHeight: 1080 };
  const upgrade = { ...req, sites: [sd, hd] };
  assert.equal(handle.ctx.racer.warmRace({ ...upgrade, maxQuality: 480 }).cached, true);
  assert.equal(handle.ctx.racer.warmRace({ ...upgrade, sites: [sd, { ...hd, maxHeight: 480 }] }).cached, true);
  const warm = handle.ctx.racer.warmRace(upgrade);
  assert.equal(warm.started, true);
  const second = await handle.ctx.racer.race(upgrade);
  assert.equal(second.raceId, warm.raceId);
  assert.equal(second.ok, true, second.error ?? 'race failed');
  assert.equal(second.winner?.qualityHeight, 1080, 'cached 480p must not short-circuit a reachable 1080p source');
  assert.equal(second.winner?.host, hd.host);
});

test('StreamRacer races multiple Chromium sites, picks highest quality, cleans up losers, caches, and honors sticky source', async (t) => {
  if (!hasBrowser) {
    t.skip('No Chromium-family binary found');
    return;
  }
  assert.ok(handle.ctx.racer);

  const res = await handle.ctx.racer.race({
    sites: [
      { url: `${base}/site-dead`, host: 'dead.example' },
      { url: `${base}/site-sd`, host: 'fastsd.example' },
      { url: `${base}/site-fhd`, host: 'hd1080.example' }
    ],
    cacheKey: 'race-multi-1',
    graceMs: 4000,
    hdSettleMs: 2000,
    perSiteTimeoutMs: 12000,
    allowLoopback: true
  });

  assert.equal(res.ok, true, res.error ?? 'race failed');
  assert.equal(res.winner?.host, 'hd1080.example');
  assert.equal(res.winner?.qualityHeight, 1080);
  assert.ok(res.backups.some((b) => b.host === 'fastsd.example' && b.qualityHeight === 480), '480p site saved as instant backup mirror');
  assert.ok(handle.ctx.site.list().length <= 1, `expected <= 1 remaining open session, got ${handle.ctx.site.list().length}`);

  // Close winner session before cache/sticky tests
  if (res.winner?.siteSession) await handle.ctx.site.close(res.winner.siteSession);

  const cached = await handle.ctx.racer.race({
    sites: [{ url: `${base}/site-fhd`, host: 'hd1080.example' }],
    cacheKey: 'race-multi-1',
    allowLoopback: true
  });
  assert.equal(cached.ok, true);
  assert.equal(cached.fromCache, true);
  assert.equal(cached.winner?.url, res.winner?.url);

  // Save sticky preference via HTTP API and race via /api/site/race
  const saveRes = await fetch(`http://127.0.0.1:${handle.port}/api/title-sources`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      key: 'tt9990001:s1:e1',
      imdb: 'tt9990001',
      host: 'hd1080.example',
      pageUrl: `${base}/site-http`,
      qualityHeight: 1080,
      qualityLabel: '1080p'
    })
  });
  assert.equal(saveRes.status, 200);

  const listRes = await fetch(`http://127.0.0.1:${handle.port}/api/title-sources`);
  const listJson = (await listRes.json()) as Record<string, { host: string }>;
  assert.equal(listJson['tt9990001:s1:e1']?.host, 'hd1080.example');

  const stickyRaceRes = await fetch(`http://127.0.0.1:${handle.port}/api/site/race`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      sites: [
        { url: `${base}/site-dead`, host: 'dead.example' },
        { url: `${base}/site-sd`, host: 'fastsd.example' }
      ],
      titleKey: 'tt9990001:s1:e1',
      imdb: 'tt9990001'
    })
  });
  assert.equal(stickyRaceRes.status, 200);
  const stickyJson = (await stickyRaceRes.json()) as { ok: boolean; stickyHit?: boolean; tried: number; winner?: { qualityHeight: number } };
  assert.equal(stickyJson.ok, true);
  assert.equal(stickyJson.stickyHit, true);
  assert.equal(stickyJson.tried, 1);
  assert.equal(stickyJson.winner?.qualityHeight, 1080);

  // Episode 2 should inherit sticky host ('hd1080.example') rather than reusing S1E1's pageUrl
  const ep2RaceRes = await fetch(`http://127.0.0.1:${handle.port}/api/site/race`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      sites: [{ url: `${base}/site-fhd`, host: 'hd1080.example' }],
      titleKey: 'tt9990001:s1:e2',
      imdb: 'tt9990001'
    })
  });
  const ep2Json = (await ep2RaceRes.json()) as { ok: boolean; stickyHit?: boolean; winner?: { pageUrl: string; siteSession?: string } };
  assert.equal(ep2Json.ok, true);
  assert.equal(ep2Json.stickyHit, true);
  assert.equal(ep2Json.winner?.pageUrl, `${base}/site-fhd`, 'Series E2 must use E2 site URL, not E1 pageUrl');
  assert.ok(handle.ctx.site.list().length <= 1);
  if (ep2Json.winner?.siteSession) await handle.ctx.site.close(ep2Json.winner.siteSession);
});

test('SiteManager handles Service Worker requests without crashing on request.frame()', async (t) => {
  if (!hasBrowser) {
    t.skip('No Chromium-family binary found');
    return;
  }
  assert.ok(handle.ctx.racer);
  const res = await handle.ctx.racer.race({
    sites: [{ url: `${base}/site-sw`, host: 'sw.example' }],
    cacheKey: 'race-sw-regression',
    perSiteTimeoutMs: 12000,
    allowLoopback: true
  });
  assert.equal(res.ok, true, res.error ?? 'SW site race failed');
  assert.equal(res.winner?.qualityHeight, 1080);
  if (res.winner?.siteSession) await handle.ctx.site.close(res.winner.siteSession);
  assert.equal(handle.ctx.site.list().length, 0);
});

test('CatalogService coalesces concurrent identical fetches and serves stale-while-revalidate immediately', async () => {
  const catDir = path.join(tmpDir, 'cat-swr');
  fs.mkdirSync(catDir, { recursive: true });
  const disp = new Agent();
  const cat = new CatalogService(catDir, disp, createLogger('silent'), () => undefined, () => undefined, () => [], () => [], { allowLoopback: true });
  try {
    swrHits = 0;
    swrPayload = JSON.stringify({ version: 1 });
    const url = `${base}/swr.json`;

    const concurrent = await Promise.all([
      cat.fetchCached(url, true),
      cat.fetchCached(url, true),
      cat.fetchCached(url, true)
    ]);
    assert.deepEqual(concurrent, [swrPayload, swrPayload, swrPayload]);
    assert.equal(swrHits, 1, 'concurrent callers must coalesce onto one origin fetch');

    // Age cache file to 6h old (between TTL=1h and STALE_TTL=24h)
    const files = fs.readdirSync(path.join(catDir, 'catalog'));
    assert.equal(files.length, 1);
    const cacheFile = path.join(catDir, 'catalog', files[0]);
    const sixHoursAgo = new Date(Date.now() - 6 * 3600 * 1000);
    fs.utimesSync(cacheFile, sixHoursAgo, sixHoursAgo);
    cat.clearMemo();

    swrPayload = JSON.stringify({ version: 2 });
    const tStart = Date.now();
    const staleImmediate = await cat.fetchCached(url, true);
    const dt = Date.now() - tStart;
    assert.equal(staleImmediate, JSON.stringify({ version: 1 }), 'stale cache returned immediately');
    assert.ok(dt < 300, `expected immediate SWR response, took ${dt}ms`);

    // Allow background refresh to finish (40ms server delay + disk write under parallel CI load)
    let refreshed: string | null = null;
    for (let i = 0; i < 60; i++) {
      await new Promise((r) => setTimeout(r, 25));
      refreshed = await cat.fetchCached(url, true);
      if (refreshed === JSON.stringify({ version: 2 })) break;
    }
    assert.equal(swrHits, 2, 'background SWR refresh should have fetched v2');
    assert.equal(refreshed, JSON.stringify({ version: 2 }), 'subsequent call sees background-refreshed v2');
  } finally {
    await disp.close().catch(() => undefined);
  }
});

test('extractFromPage filters static code CDN assets (jsdelivr, unpkg) while keeping real streams', async () => {
  const onlyCdn = await extractFromPage(`${base}/site-cdn-only`, {
    adblock: true,
    log: createLogger('silent'),
    allowLoopback: true
  });
  assert.equal(onlyCdn.ok, false);
  assert.equal(onlyCdn.streams.length, 0);
  assert.equal(onlyCdn.needsBrowser, true);

  const mixed = await extractFromPage(`${base}/site-cdn-junk`, {
    adblock: true,
    log: createLogger('silent'),
    allowLoopback: true
  });
  assert.equal(mixed.ok, true);
  assert.equal(mixed.streams.length, 1);
  assert.equal(mixed.streams[0].url, `${base}/hls/1080.m3u8`);
});

test('StreamRacer adaptive host telemetry tracks wins/fails, avoids penalizing winner-aborted peers, and ranks proven HD hosts', async () => {
  const statsBefore = await (await fetch(`http://127.0.0.1:${handle.port}/api/site/race/stats`)).json() as Record<
    string,
    { wins: number; fails: number; avgMs: number; avgHeight: number; cooldownUntil: number }
  >;
  assert.ok((statsBefore['http-fast.example']?.wins ?? 0) >= 1, 'HTTP winner recorded in host stats');
  assert.equal(statsBefore['http-fast.example']?.avgHeight, 1080);
  assert.ok((statsBefore['http-fast.example']?.avgMs ?? 0) > 0);
  if (hasBrowser) {
    assert.ok((statsBefore['hd1080.example']?.wins ?? 0) >= 1, 'Browser winner recorded in host stats');
    assert.equal(statsBefore['hd1080.example']?.avgHeight, 1080);
    // In race-multi-1, dead.example was aborted early by hd1080.example winning before timeout, so fails stay 0
    assert.equal(statsBefore['dead.example']?.fails ?? 0, 0, 'Winner-aborted peer must not be penalized');
  }

  // Race a fast HTTP winner alongside a slow competitor and verify aborted peers are not marked failed
  assert.ok(handle.ctx.racer);
  const fastWin = await handle.ctx.racer.race({
    sites: [
      { url: `${base}/site-http`, host: 'telemetry-winner.example' },
      { url: `${base}/site-slow-hd`, host: 'telemetry-peer.example' }
    ],
    cacheKey: 'v21-telemetry-win-peer',
    allowLoopback: true
  });
  assert.equal(fastWin.ok, true);
  assert.equal(fastWin.winner?.host, 'telemetry-winner.example');

  const statsMid = await (await fetch(`http://127.0.0.1:${handle.port}/api/site/race/stats`)).json() as Record<
    string,
    { wins: number; fails: number; avgHeight: number; cooldownUntil: number }
  >;
  assert.ok((statsMid['telemetry-winner.example']?.wins ?? 0) >= 1);
  assert.equal(statsMid['telemetry-peer.example']?.fails ?? 0, 0);

  if (hasBrowser) {
    const deadRace = await handle.ctx.racer.race({
      sites: [{ url: `${base}/site-dead`, host: 'broken-telemetry.example' }],
      cacheKey: 'v21-telemetry-dead',
      perSiteTimeoutMs: 1200,
      allowLoopback: true
    });
    assert.equal(deadRace.ok, false);
    const statsAfter = await (await fetch(`http://127.0.0.1:${handle.port}/api/site/race/stats`)).json() as Record<
      string,
      { wins: number; fails: number; cooldownUntil: number }
    >;
    assert.ok((statsAfter['broken-telemetry.example']?.fails ?? 0) >= 1);
    assert.ok((statsAfter['broken-telemetry.example']?.cooldownUntil ?? 0) > Date.now());

    // Even listed first, broken-telemetry.example is on cooldown while hd1080.example has proven HD wins,
    // so concurrency=1 tries hd1080.example first and wins without waiting on broken-telemetry.example.
    const ranked = await handle.ctx.racer.race({
      sites: [
        { url: `${base}/site-dead`, host: 'broken-telemetry.example' },
        { url: `${base}/site-fhd`, host: 'hd1080.example' }
      ],
      cacheKey: 'v21-telemetry-ranked',
      concurrency: 1,
      graceMs: 1000,
      hdSettleMs: 100,
      perSiteTimeoutMs: 12000,
      allowLoopback: true
    });
    assert.equal(ranked.ok, true);
    assert.equal(ranked.winner?.host, 'hd1080.example');
    if (ranked.winner?.siteSession) await handle.ctx.site.close(ranked.winner.siteSession);
    assert.equal(handle.ctx.site.list().length, 0);
  }
});

test('StreamRacer warmRace coalesces foreground race, serves HTTP race progress, and cancelWarm cleans up', async (t) => {
  if (!hasBrowser) {
    t.skip('No Chromium-family binary found');
    return;
  }
  const serverBase = `http://127.0.0.1:${handle.port}`;
  const warmRes = await fetch(`${serverBase}/api/site/race/warm`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      sites: [{ url: `${base}/site-slow-hd`, host: 'slowhd.example' }],
      cacheKey: 'v21-coalesce',
      perSiteTimeoutMs: 12000
    })
  });
  assert.equal(warmRes.status, 202);
  const warmJson = (await warmRes.json()) as { started: boolean; cached: boolean; raceId?: string };
  assert.equal(warmJson.started, true);
  assert.equal(warmJson.cached, false);
  assert.ok(warmJson.raceId);

  let progJson: { active: boolean; raceId?: string } = { active: false };
  for (let i = 0; i < 60; i++) {
    progJson = (await (await fetch(`${serverBase}/api/site/race/progress?cacheKey=v21-coalesce`)).json()) as {
      active: boolean;
      raceId?: string;
    };
    if (progJson.active) break;
    await new Promise((r) => setTimeout(r, 30));
  }
  assert.equal(progJson.active, true, 'activeProgress reports live race snapshot over HTTP');
  assert.equal(progJson.raceId, warmJson.raceId);

  const fgRes = await fetch(`${serverBase}/api/site/race`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      sites: [{ url: `${base}/site-slow-hd`, host: 'slowhd.example' }],
      cacheKey: 'v21-coalesce',
      perSiteTimeoutMs: 12000
    })
  });
  assert.equal(fgRes.status, 200);
  const fgJson = (await fgRes.json()) as {
    ok: boolean;
    raceId: string;
    winner?: { siteSession?: string; qualityHeight: number };
  };
  assert.equal(fgJson.ok, true);
  assert.equal(fgJson.raceId, warmJson.raceId, 'foreground race must coalesce onto matching inflight warm race');
  assert.equal(fgJson.winner?.qualityHeight, 1080);
  assert.ok(fgJson.winner?.siteSession, 'coalesced warm race promoted to keep winner session');
  if (fgJson.winner?.siteSession) await handle.ctx.site.close(fgJson.winner.siteSession);
  assert.equal(handle.ctx.site.list().length, 0);

  // Cancel warm pre-race cleanup check
  const cancelWarmRes = await fetch(`${serverBase}/api/site/race/warm`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      sites: [{ url: `${base}/site-slow-hd`, host: 'slowhd-cancel.example' }],
      cacheKey: 'v21-cancel-warm',
      perSiteTimeoutMs: 6000
    })
  });
  assert.equal(cancelWarmRes.status, 202);
  await new Promise((r) => setTimeout(r, 80));
  const delRes = await fetch(`${serverBase}/api/site/race/warm`, { method: 'DELETE' });
  assert.equal(delRes.status, 204);
  for (let i = 0; i < 80 && handle.ctx.site.list().length > 0; i++) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(handle.ctx.site.list().length, 0);
});

test('proxyHandler caches master/VOD playlists and lookahead-prefetches & pre-unpacks PNG-TS segments with Range 206', async () => {
  const serverBase = `http://127.0.0.1:${handle.port}`;
  masterHits = 0;
  vodHits = 0;
  for (const k of Object.keys(segHits)) delete segHits[k];

  const m1 = await fetch(`${serverBase}/api/proxy?url=${encodeURIComponent(`${base}/hls/master-cached.m3u8`)}`);
  assert.equal(m1.status, 200);
  await m1.text();
  const m2 = await fetch(`${serverBase}/api/proxy?url=${encodeURIComponent(`${base}/hls/master-cached.m3u8`)}`);
  assert.equal(m2.status, 200);
  await m2.text();
  assert.equal(masterHits, 1, 'master playlist served from 60s cache on second GET');

  const v1 = await fetch(`${serverBase}/api/proxy?url=${encodeURIComponent(`${base}/hls/vod-lookahead.m3u8`)}`);
  assert.equal(v1.status, 200);
  const rewritten = await v1.text();
  assert.ok(rewritten.includes('/api/proxy?url='), 'VOD playlist segment URLs rewritten through proxy');
  const v2 = await fetch(`${serverBase}/api/proxy?url=${encodeURIComponent(`${base}/hls/vod-lookahead.m3u8`)}`);
  assert.equal(v2.status, 200);
  await v2.text();
  assert.equal(vodHits, 1, 'VOD ENDLIST playlist cached for repeat GET');

  // Allow VOD prefetch of seg0 + seg1 to start/finish, then fetch seg0 full + Range 206 + seg1
  for (let i = 0; i < 80 && ((segHits['seg0.png'] ?? 0) < 1 || (segHits['seg1.png'] ?? 0) < 1); i++) {
    await new Promise((r) => setTimeout(r, 25));
  }
  const s0 = await fetch(`${serverBase}/api/proxy?url=${encodeURIComponent(`${base}/hls/seg0.png`)}`);
  assert.equal(s0.status, 200);
  assert.equal(s0.headers.get('content-type'), 'video/mp2t');
  const s0Buf = Buffer.from(await s0.arrayBuffer());
  assert.deepEqual(s0Buf, samplePngTs.ts);

  const s0Range = await fetch(`${serverBase}/api/proxy?url=${encodeURIComponent(`${base}/hls/seg0.png`)}`, {
    headers: { range: 'bytes=0-187' }
  });
  assert.equal(s0Range.status, 206);
  assert.equal(s0Range.headers.get('content-range'), `bytes 0-187/${samplePngTs.ts.length}`);
  const s0Part = Buffer.from(await s0Range.arrayBuffer());
  assert.deepEqual(s0Part, samplePngTs.ts.subarray(0, 188));

  const s1 = await fetch(`${serverBase}/api/proxy?url=${encodeURIComponent(`${base}/hls/seg1.png`)}`);
  assert.equal(s1.status, 200);
  const s1Buf = Buffer.from(await s1.arrayBuffer());
  assert.deepEqual(s1Buf, samplePngTs.ts);

  for (let i = 0; i < 80 && (segHits['seg2.png'] ?? 0) < 1; i++) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(segHits['seg0.png'], 1, 'seg0 fetched from origin once despite prefetch + 200 + 206 Range');
  assert.equal(segHits['seg1.png'], 1, 'seg1 prefetched once before client GET');
  assert.equal(segHits['seg2.png'], 1, 'seg2 pre-fetched via 2-hop lookahead when seg0/seg1 served');
});

test('StreamRacer exposes public telemetry controls and DELETE /api/site/race/stats clears host stats', async () => {
  const racer = handle.ctx.racer;
  assert.ok(racer);
  racer.resetHostStats();
  racer.recordHostOutcome('fast-hd.test', 'win', 220, 1080);
  racer.recordHostOutcome('challenged.test', 'challenged');
  assert.equal(racer.isChallenged('challenged.test'), true);
  assert.ok(racer.hostPriority('fast-hd.test') > racer.hostPriority('challenged.test'));

  const serverBase = `http://127.0.0.1:${handle.port}`;
  const before = (await (await fetch(`${serverBase}/api/site/race/stats`)).json()) as Record<string, unknown>;
  assert.ok(before['fast-hd.test']);
  assert.ok(before['challenged.test']);

  const delRes = await fetch(`${serverBase}/api/site/race/stats`, { method: 'DELETE' });
  assert.equal(delRes.status, 204);
  const after = (await (await fetch(`${serverBase}/api/site/race/stats`)).json()) as Record<string, unknown>;
  assert.deepEqual(after, {});
});

test('GET /api/health reports host platform and siteEngine availability', async () => {
  const serverBase = `http://127.0.0.1:${handle.port}`;
  const h = (await (await fetch(`${serverBase}/api/health`)).json()) as {
    ok: boolean;
    platform?: string;
    siteEngine?: boolean;
  };
  assert.equal(h.ok, true);
  assert.equal(typeof h.platform, 'string');
  assert.ok((h.platform ?? '').length > 0);
  assert.equal(typeof h.siteEngine, 'boolean');
});

test('proxyHandler retries transient 502 responses once on GET', async () => {
  flakyProxyHits = 0;
  const serverBase = `http://127.0.0.1:${handle.port}`;
  const res = await fetch(`${serverBase}/api/proxy?url=${encodeURIComponent(`${base}/proxy-flaky-502`)}`);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), 'ok-after-retry');
  assert.equal(flakyProxyHits, 2);
});

test('proxyHandler rewrites DASH .mpd BaseURL and SegmentTemplate preserving template variables and caches static MPD', async () => {
  mpdTemplateHits = 0;
  const serverBase = `http://127.0.0.1:${handle.port}`;
  const reqUrl = `${serverBase}/api/proxy?url=${encodeURIComponent(`${base}/dash/proxy-template.mpd`)}&ref=${encodeURIComponent('https://site.test/')}`;
  const res = await fetch(reqUrl);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') ?? '', /application\/dash\+xml/i);
  const xml = await res.text();
  assert.equal(xml.includes('<BaseURL>cdn/</BaseURL>'), false, 'directory BaseURL removed after resolving');
  assert.ok(xml.includes('$RepresentationID$'), 'DASH RepresentationID template preserved');
  assert.ok(xml.includes('$Number$'), 'DASH Number template preserved');
  assert.ok(xml.includes(encodeURIComponent(`${base}/dash/cdn/init_`)), 'init URL resolved through BaseURL and proxy');
  assert.ok(xml.includes(encodeURIComponent(`${base}/dash/cdn/chunk_`)), 'media URL resolved through BaseURL and proxy');
  assert.ok(xml.includes('&amp;ref='), 'proxy query separator XML-escaped');

  const res2 = await fetch(reqUrl);
  assert.equal(res2.status, 200);
  assert.equal(await res2.text(), xml);
  assert.equal(mpdTemplateHits, 1, 'static MPD manifest served from proxy manifest cache on repeat GET');
});

test('GET /api/home returns batched bootstrap payload and GET /api/health exposes hasApk', async () => {
  const serverBase = `http://127.0.0.1:${handle.port}`;
  const h = (await (await fetch(`${serverBase}/api/health`)).json()) as { hasApk?: boolean };
  assert.equal(typeof h.hasApk, 'boolean');

  const homeRes = await fetch(`${serverBase}/api/home`);
  assert.equal(homeRes.status, 200);
  const home = (await homeRes.json()) as {
    health?: { ok?: boolean; version?: string };
    platforms?: unknown[];
    catalogs?: { movieNew?: unknown[]; moviePopular?: unknown[]; seriesNew?: unknown[] };
    sites?: { rows?: Record<string, unknown> };
  };
  assert.equal(home.health?.ok, true);
  assert.equal(typeof home.health?.version, 'string');
  assert.ok(Array.isArray(home.platforms) && home.platforms.length > 0);
  assert.ok(home.catalogs && Array.isArray(home.catalogs.movieNew));
  assert.ok(home.sites && typeof home.sites.rows === 'object');
});

test('compressionMiddleware caches compressed immutable assets by ETag', async () => {
  const express = (await import('express')).default;
  const app = express();
  app.use(compressionMiddleware());
  const payload = JSON.stringify({ data: 'x'.repeat(4000) });
  app.get('/assets/app-test.js', (_req, res) => {
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    res.setHeader('ETag', '"abc123"');
    res.send(payload);
  });
  const srv = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => srv.once('listening', resolve));
  try {
    const port = (srv.address() as { port: number }).port;
    const r1 = await fetch(`http://127.0.0.1:${port}/assets/app-test.js`, {
      headers: { 'accept-encoding': 'gzip' }
    });
    assert.equal(r1.status, 200);
    assert.equal(await r1.text(), payload);
    const r2 = await fetch(`http://127.0.0.1:${port}/assets/app-test.js`, {
      headers: { 'accept-encoding': 'gzip' }
    });
    assert.equal(r2.status, 200);
    assert.equal(await r2.text(), payload);
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});

test('StreamRacer persists host telemetry to store, prunes expired cooldowns, and resets cleanly', async () => {
  let saved: Record<string, HostStats> = {
    'expired.test': { wins: 0, fails: 2, avgMs: 0, avgHeight: 0, cooldownUntil: Date.now() - 10_000, challengedUntil: 0 },
    'saved.test': { wins: 3, fails: 0, avgMs: 210, avgHeight: 1080, cooldownUntil: 0, challengedUntil: 0 }
  };
  const memStore = {
    get: () => saved,
    set: (v: Record<string, HostStats>) => {
      saved = v;
    }
  };
  const r1 = new StreamRacer(
    handle.ctx.site,
    handle.ctx.dispatcher,
    handle.ctx.blocklist,
    createLogger('silent'),
    () => undefined,
    () => ({}),
    () => true,
    memStore
  );
  assert.equal(r1.getHostStats()['expired.test']?.cooldownUntil, 0);
  assert.equal(r1.getHostStats()['saved.test']?.wins, 3);

  r1.recordHostOutcome('live.test', 'win', 150, 2160);
  await new Promise((r) => setTimeout(r, 1650));
  assert.equal(saved['live.test']?.avgHeight, 2160, 'debounced write persisted new winner');

  const r2 = new StreamRacer(
    handle.ctx.site,
    handle.ctx.dispatcher,
    handle.ctx.blocklist,
    createLogger('silent'),
    () => undefined,
    () => ({}),
    () => true,
    memStore
  );
  assert.equal(r2.getHostStats()['live.test']?.wins, 1);
  r2.resetHostStats();
  assert.deepEqual(saved, {});
});

test('extractFromPage follows 1-hop player iframe + atob() base64 URLs and flags Cloudflare challenges', async () => {
  let iframeSeenRef = '';
  const srv = http.createServer((req, res) => {
    const u = req.url ?? '/';
    if (u === '/outer') {
      res.setHeader('content-type', 'text/html');
      res.end('<!doctype html><html><body><iframe src="/embed/player"></iframe></body></html>');
      return;
    }
    if (u === '/embed/player') {
      iframeSeenRef = String(req.headers.referer ?? '');
      const b64 = Buffer.from(`${origin}/hls/1080.m3u8`).toString('base64');
      res.setHeader('content-type', 'text/html');
      res.end(`<!doctype html><html><body><script>const src = atob("${b64}");</script></body></html>`);
      return;
    }
    if (u === '/cf-challenge') {
      res.statusCode = 403;
      res.setHeader('content-type', 'text/html');
      res.end('<!doctype html><html><head><title>Just a moment...</title></head><body><div id="cf-challenge-running">Checking your browser</div></body></html>');
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
  try {
    const out = await extractFromPage(`${origin}/outer`, {
      adblock: true,
      dispatcher: handle.ctx.dispatcher,
      log: createLogger('silent'),
      timeoutMs: 3000,
      allowLoopback: true
    });
    assert.equal(out.ok, true, '1-hop iframe + atob extraction should succeed');
    assert.equal(out.streams[0]?.url, `${origin}/hls/1080.m3u8`);
    assert.ok(iframeSeenRef.startsWith(origin), 'iframe request carries parent Referer');

    const cf = await extractFromPage(`${origin}/cf-challenge`, {
      adblock: true,
      dispatcher: handle.ctx.dispatcher,
      log: createLogger('silent'),
      timeoutMs: 3000,
      allowLoopback: true
    });
    assert.equal(cf.ok, false);
    assert.equal(cf.challenged, true);
    assert.equal(cf.needsBrowser, false);
    assert.equal(isChallengeHtml('<title>Just a moment...</title>'), true);
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

test('StreamRacer zero-RTT manifest pass-through, hedged sticky, and cache backup promotion', async () => {
  let manifestHits = 0;
  let deadHits = 0;
  let backupHits = 0;
  const srv = http.createServer((req, res) => {
    const u = req.url ?? '/';
    if (u === '/zero-rtt.m3u8') {
      manifestHits++;
      res.setHeader('content-type', 'application/vnd.apple.mpegurl');
      res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080\n1080.m3u8\n');
      return;
    }
    if (u === '/hung-sticky') {
      setTimeout(() => {
        if (!res.writableEnded) {
          res.statusCode = 200;
          res.end('<html>no video</html>');
        }
      }, 3000);
      return;
    }
    if (u === '/fast-site') {
      res.setHeader('content-type', 'text/html');
      res.end(`<html><body><script>var u="${origin}/fast-1080.m3u8";</script></body></html>`);
      return;
    }
    if (u === '/fast-1080.m3u8') {
      res.setHeader('content-type', 'application/vnd.apple.mpegurl');
      res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=5200000,RESOLUTION=1920x1080\n1080.m3u8\n');
      return;
    }
    if (u === '/dead-cached.m3u8') {
      deadHits++;
      res.statusCode = 404;
      res.end('expired');
      return;
    }
    if (u === '/alive-backup.m3u8') {
      backupHits++;
      res.setHeader('content-type', 'application/vnd.apple.mpegurl');
      res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=4500000,RESOLUTION=1920x1080\n1080.m3u8\n');
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
  try {
    const racer = new StreamRacer(
      handle.ctx.site,
      handle.ctx.dispatcher,
      handle.ctx.blocklist,
      createLogger('silent'),
      () => undefined,
      () => ({}),
      () => true
    );
    // 1. Zero-RTT manifest pass-through skips redundant HTTP fetch
    const z = await racer.probeAndScore(
      { url: `${origin}/zero-rtt.m3u8`, type: 'hls', qualityHeight: 1080, bandwidth: 5_000_000, manifestVerified: true, ttfbMs: 90 },
      { host: 'fast.test', siteUrl: origin, pageUrl: origin, via: 'browser', startedAt: Date.now() }
    );
    assert.ok(z && z.qualityHeight === 1080 && z.qualityLabel === '1080p');
    assert.equal(manifestHits, 0, 'verified browser manifest must not trigger redundant HTTP probe');

    // 2. Hedged sticky: hung sticky host (3s) does not block fast backup site from winning rapidly
    const t0 = Date.now();
    const res = await racer.race({
      sites: [
        { url: `${origin}/hung-sticky`, host: 'sticky-hung.test' },
        { url: `${origin}/fast-site`, host: 'fast-hedge.test' }
      ],
      preferredHost: 'sticky-hung.test',
      preferredUrl: `${origin}/hung-sticky`,
      stickyHedgeMs: 200,
      cacheKey: 'hedge-test',
      allowLoopback: true
    });
    const elapsed = Date.now() - t0;
    assert.equal(res.ok, true);
    assert.equal(res.winner?.host, 'fast-hedge.test');
    assert.ok(elapsed < 1800, `hedged race should beat 3s hung sticky quickly (took ${elapsed}ms)`);

    // 3. Fresh cache hit (<45s) returns in Zero-RTT; aged expired winner promotes live backup
    const cacheHit = await racer.checkCache('hedge-test', 0, Date.now(), undefined, true);
    assert.equal(cacheHit?.winner.via, 'cache');
    assert.equal(cacheHit?.winner.host, 'fast-hedge.test');

    racer.putCache(
      'aged-key',
      { url: `${origin}/dead-cached.m3u8`, type: 'hls', host: 'dead.test', siteUrl: origin, pageUrl: origin, qualityHeight: 1080, qualityLabel: '1080p', bandwidth: 0, ttfbMs: 50, elapsedMs: 50, score: 900, via: 'http' },
      [{ url: `${origin}/alive-backup.m3u8`, type: 'hls', host: 'backup.test', siteUrl: origin, pageUrl: origin, qualityHeight: 1080, qualityLabel: '1080p', bandwidth: 0, ttfbMs: 60, elapsedMs: 60, score: 850, via: 'http' }]
    );
    // Backdate entry past 180s zero-RTT window to force live probe + backup promotion
    const mapRef = (racer as unknown as { cache: Map<string, { at: number }> }).cache;
    mapRef.get('aged-key')!.at = Date.now() - 190_000;
    const promoted = await racer.checkCache('aged-key', 0, Date.now(), undefined, true);
    assert.equal(deadHits, 1);
    assert.equal(backupHits, 1);
    assert.equal(promoted?.winner.host, 'backup.test', 'expired cached winner should seamlessly promote live backup');
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

test('proxyHandler prewarm caches HLS master + variant + first segment and retries 2x 503', async () => {
  let masterReqs = 0;
  let variantReqs = 0;
  let seg0Reqs = 0;
  let flaky503 = 0;
  const upstreamSrv = http.createServer((req, res) => {
    const u = req.url ?? '/';
    if (u === '/master.m3u8') {
      masterReqs++;
      res.setHeader('content-type', 'application/vnd.apple.mpegurl');
      res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080\n/v1080.m3u8\n');
      return;
    }
    if (u === '/v1080.m3u8') {
      variantReqs++;
      res.setHeader('content-type', 'application/vnd.apple.mpegurl');
      res.end('#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4.0,\n/seg0.ts\n#EXT-X-ENDLIST\n');
      return;
    }
    if (u === '/seg0.ts') {
      seg0Reqs++;
      res.setHeader('content-type', 'video/mp2t');
      res.end(Buffer.alloc(188, 0x47));
      return;
    }
    if (u === '/flaky-503') {
      flaky503++;
      if (flaky503 <= 2) {
        res.statusCode = 503;
        res.end('busy');
        return;
      }
      res.setHeader('content-type', 'text/plain');
      res.end('recovered-on-attempt-3');
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  await new Promise<void>((r) => upstreamSrv.listen(0, '127.0.0.1', r));
  const upOrigin = `http://127.0.0.1:${(upstreamSrv.address() as { port: number }).port}`;

  const express = (await import('express')).default;
  const app = express();
  const proxy = proxyHandler(createLogger('silent'), () => handle.ctx.dispatcher);
  app.get('/api/proxy', proxy);
  const pSrv = app.listen(0, '127.0.0.1');
  await new Promise<void>((r) => pSrv.once('listening', r));
  const pBase = `http://127.0.0.1:${(pSrv.address() as { port: number }).port}`;

  try {
    proxy.prewarm(`${upOrigin}/master.m3u8`, { referer: `${upOrigin}/` }, '', { allowLoopback: true });
    for (let i = 0; i < 40 && seg0Reqs === 0; i++) {
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.equal(masterReqs, 1, 'prewarm fetched master');
    assert.equal(variantReqs, 1, 'prewarm followed top variant');
    assert.equal(seg0Reqs, 1, 'prewarm prefetched seg0');

    // Player requests hit RAM cache with 0 additional upstream requests!
    const mRes = await fetch(`${pBase}/api/proxy?url=${encodeURIComponent(`${upOrigin}/master.m3u8`)}&ref=${encodeURIComponent(`${upOrigin}/`)}`);
    assert.equal(mRes.status, 200);
    const vRes = await fetch(`${pBase}/api/proxy?url=${encodeURIComponent(`${upOrigin}/v1080.m3u8`)}&ref=${encodeURIComponent(`${upOrigin}/`)}`);
    assert.equal(vRes.status, 200);
    const sRes = await fetch(`${pBase}/api/proxy?url=${encodeURIComponent(`${upOrigin}/seg0.ts`)}&ref=${encodeURIComponent(`${upOrigin}/`)}`);
    assert.equal(sRes.status, 200);
    assert.equal(masterReqs, 1, 'master served from prewarm RAM cache');
    assert.equal(variantReqs, 1, 'variant served from prewarm RAM cache');
    assert.equal(seg0Reqs, 1, 'seg0 served from prewarm RAM cache');

    // Transient 2x 503 retries cleanly on attempt 3
    const fRes = await fetch(`${pBase}/api/proxy?url=${encodeURIComponent(`${upOrigin}/flaky-503`)}`);
    assert.equal(fRes.status, 200);
    assert.equal(await fRes.text(), 'recovered-on-attempt-3');
    assert.equal(flaky503, 3);
  } finally {
    await new Promise<void>((r) => pSrv.close(() => r()));
    await new Promise<void>((r) => upstreamSrv.close(() => r()));
  }
});

test('extractFromPage 2-hop early-exit iframe + Dean Edwards unpacker ignores slow sibling iframe', async () => {
  const packed = `eval(function(p,a,c,k,e,d){e=function(c){return c};while(c--)if(k[c])p=p.replace(new RegExp('\\\\b'+e(c)+'\\\\b','g'),k[c]);return p}('0 1="2://3/4/5.6";',7,7,'var|u|http|PLACEHOLDER|hop2|master|m3u8'.split('|'),0,{}))`;
  const srv = http.createServer((req, res) => {
    const hostPort = req.headers.host ?? '127.0.0.1';
    const u = req.url ?? '/';
    if (u === '/outer') {
      res.setHeader('content-type', 'text/html');
      res.end(`<iframe src="/hop1-fast"></iframe><iframe src="/hop1-slow"></iframe>`);
      return;
    }
    if (u === '/hop1-slow') {
      setTimeout(() => {
        if (!res.writableEnded) {
          res.setHeader('content-type', 'text/html');
          res.end('<html><body>slow empty</body></html>');
        }
      }, 3000);
      return;
    }
    if (u === '/hop1-fast') {
      res.setHeader('content-type', 'text/html');
      res.end(`<iframe src="/hop2-packed"></iframe>`);
      return;
    }
    if (u === '/hop2-packed') {
      res.setHeader('content-type', 'text/html');
      res.end(`<script>${packed.replace('PLACEHOLDER', hostPort)}</script>`);
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
  try {
    const t0 = Date.now();
    const got = await extractFromPage(`${origin}/outer`, {
      adblock: true,
      log: createLogger('silent'),
      timeoutMs: 4000,
      allowLoopback: true
    });
    const elapsed = Date.now() - t0;
    assert.equal(got.ok, true);
    assert.equal(got.streams[0]?.url, `${origin}/hop2/master.m3u8`);
    assert.ok(elapsed < 1200, `expected early-exit <1200ms while slow sibling stalled, got ${elapsed}ms`);
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

test('StreamRacer Tier-0 Stremio stream addons, seedManifest 0-RTT, and adaptive SPA browser-only skip', async () => {
  let variantHits = 0;
  let seg0Hits = 0;
  let masterHits = 0;
  let spaHtmlHits = 0;

  const srv = http.createServer((req, res) => {
    const hostPort = req.headers.host ?? '127.0.0.1';
    const u = req.url ?? '/';
    if (u === '/manifest.json') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ id: 'test.addon', name: 'Test Addon', resources: ['stream'], types: ['movie', 'series'] }));
      return;
    }
    if (u.startsWith('/stream/movie/tt0111161.json')) {
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          streams: [
            {
              name: 'TestAddon 4K',
              title: '2160p HDR',
              url: `http://${hostPort}/addon-4k.m3u8`
            }
          ]
        })
      );
      return;
    }
    if (u === '/addon-4k.m3u8') {
      masterHits++;
      res.setHeader('content-type', 'application/vnd.apple.mpegurl');
      res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=12000000,RESOLUTION=3840x2160\n/v4k.m3u8\n');
      return;
    }
    if (u === '/v4k.m3u8') {
      variantHits++;
      res.setHeader('content-type', 'application/vnd.apple.mpegurl');
      res.end('#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4.0,\n/s0.ts\n#EXT-X-ENDLIST\n');
      return;
    }
    if (u === '/s0.ts') {
      seg0Hits++;
      res.setHeader('content-type', 'video/mp2t');
      res.end(Buffer.alloc(188, 0x47));
      return;
    }
    if (u === '/spa-only') {
      spaHtmlHits++;
      res.setHeader('content-type', 'text/html');
      res.end('<html><body><div id="root"></div><script>/* SPA */</script></body></html>');
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;

  const express = (await import('express')).default;
  const app = express();
  const proxy = proxyHandler(createLogger('silent'), () => handle.ctx.dispatcher);
  app.get('/api/proxy', proxy);
  const pSrv = app.listen(0, '127.0.0.1');
  await new Promise<void>((r) => pSrv.once('listening', r));
  const pBase = `http://127.0.0.1:${(pSrv.address() as { port: number }).port}`;

  try {
    // 1. Probe Stremio stream addon manifest via API
    const probeRes = await fetch(`http://127.0.0.1:${handle.port}/api/stream-addons/probe`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: `${origin}/manifest.json` })
    });
    const probeJson = (await probeRes.json()) as { ok: boolean; name?: string; hasStream?: boolean };
    assert.equal(probeJson.ok, true);
    assert.equal(probeJson.name, 'Test Addon');
    assert.equal(probeJson.hasStream, true);

    // 2. Tier-0 Stream Addon wins directly without launching Chromium
    const fakeSite = {
      available: () => false,
      open: async () => { throw new Error('browser should not be called'); },
      get: () => undefined,
      close: async () => true
    } as unknown as import('../src/engine/manager').SiteManager;
    const racer = new StreamRacer(
      fakeSite,
      handle.ctx.dispatcher,
      handle.ctx.blocklist,
      createLogger('silent'),
      () => undefined,
      () => ({}),
      () => true,
      undefined,
      () => [origin]
    );
    const addonWin = await racer.race({
      sites: [],
      imdb: 'tt0111161',
      mediaType: 'movie',
      cacheKey: 'addon-tier0-test',
      allowLoopback: true
    });
    assert.equal(addonWin.ok, true);
    assert.equal(addonWin.winner?.via, 'addon');
    assert.equal(addonWin.winner?.qualityHeight, 2160);

    // 3. Direct Chromium-to-proxy seedManifest serves master with 0 extra upstream requests + prefetches variant & seg0
    const masterBefore = masterHits;
    proxy.seedManifest(
      `${origin}/addon-4k.m3u8`,
      '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=12000000,RESOLUTION=3840x2160\n/v4k.m3u8\n',
      { referer: `${origin}/` },
      '',
      { allowLoopback: true }
    );
    for (let i = 0; i < 40 && seg0Hits === 0; i++) await new Promise((r) => setTimeout(r, 30));
    const seededRes = await fetch(`${pBase}/api/proxy?url=${encodeURIComponent(`${origin}/addon-4k.m3u8`)}`);
    assert.equal(seededRes.status, 200);
    assert.equal(masterHits, masterBefore, 'seedManifest must serve master from RAM with 0 upstream re-fetch');
    assert.ok(variantHits >= 1 && seg0Hits >= 1, 'seedManifest must prefetch best variant and seg0');

    // 4. Adaptive SPA detection: after 2 empty HTTP scrapes, host is marked browser-only and skipped on 3rd race
    await racer.race({ sites: [{ url: `${origin}/spa-only`, host: 'spa.learned.test' }], forceFresh: true, allowLoopback: true });
    await racer.race({ sites: [{ url: `${origin}/spa-only`, host: 'spa.learned.test' }], forceFresh: true, allowLoopback: true });
    assert.equal(racer.isKnownBrowserOnly('spa.learned.test'), true);
    const hitsBeforeThird = spaHtmlHits;
    await racer.race({ sites: [{ url: `${origin}/spa-only`, host: 'spa.learned.test' }], forceFresh: true, allowLoopback: true });
    assert.equal(spaHtmlHits, hitsBeforeThird, 'known browser-only SPA host must skip wasted Tier-1 HTTP fetch');
  } finally {
    await new Promise<void>((r) => pSrv.close(() => r()));
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

test('Stremio & Nuvio addon endpoints (/stremio/manifest.json, /configure, /stream)', async () => {
  const srv = http.createServer((req, res) => {
    const hostPort = req.headers.host ?? '127.0.0.1';
    const u = req.url ?? '/';
    if (u === '/manifest.json') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ id: 'mock.provider', name: 'MockProvider', resources: ['stream'], types: ['movie', 'series'] }));
      return;
    }
    if (u === '/stream/movie/tmdb%3A278.json' || u === '/stream/movie/tt0111161.json') {
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          streams: [
            {
              name: 'Mock 1080p',
              url: `http://${hostPort}/play/1080.m3u8`,
              behaviorHints: { proxyHeaders: { request: { Referer: `http://${hostPort}/` } } }
            }
          ]
        })
      );
      return;
    }
    if (u === '/play/1080.m3u8') {
      res.setHeader('content-type', 'application/vnd.apple.mpegurl');
      res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=4500000,RESOLUTION=1920x1080\n/v.m3u8\n');
      return;
    }
    if (u === '/nuvio-page') {
      res.setHeader('content-type', 'text/html');
      res.end(`<iframe src="http://${hostPort}/nuvio-inner"></iframe>`);
      return;
    }
    if (u === '/nuvio-inner') {
      res.setHeader('content-type', 'text/html');
      const packed = `eval(function(p,a,c,k,e,d){e=function(c){return c};while(c--)if(k[c])p=p.replace(new RegExp('\\\\b'+e(c)+'\\\\b','g'),k[c]);return p}('0 1="2://3/4/5.6";',7,7,'var|s|http|${hostPort}|play|1080|m3u8'.split('|'),0,{}))`;
      res.end(`<script>${packed}</script>`);
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const mockOrigin = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
  const serverBase = `http://127.0.0.1:${handle.port}`;
  const prevAddons = handle.ctx.settings.get().streamAddons;
  const origMeta = handle.ctx.catalog.meta.bind(handle.ctx.catalog);
  const origResolveDeeplinks = handle.ctx.catalog.resolveDeeplinks.bind(handle.ctx.catalog);
  handle.ctx.catalog.meta = async () => null;
  handle.ctx.catalog.resolveDeeplinks = async () => [];
  handle.ctx.settings.update((s) => {
    s.streamAddons = [mockOrigin];
  });

  try {
    // 1. Stremio manifest + CORS
    const manRes = await fetch(`${serverBase}/stremio/manifest.json`);
    assert.equal(manRes.status, 200);
    assert.equal(manRes.headers.get('access-control-allow-origin'), '*');
    const man = (await manRes.json()) as { id: string; resources: string[]; types: string[] };
    assert.equal(man.id, 'org.easyplay.addon');
    assert.ok(man.resources.includes('stream'));
    assert.ok(man.types.includes('movie') && man.types.includes('series'));

    // 2. Interactive configure page renders 1-click Stremio & Nuvio controls
    const cfgRes = await fetch(`${serverBase}/stremio/configure`);
    assert.equal(cfgRes.status, 200);
    const cfgHtml = await cfgRes.text();
    assert.ok(cfgHtml.includes('Install in Stremio') && cfgHtml.includes('Install in Nuvio'));
    assert.ok(cfgHtml.includes('Scan to install'), 'configure page offers a QR install card');
    assert.ok(cfgHtml.includes('/stremio/qr.svg') || cfgHtml.includes('qrImg'), 'configure page wires the QR image');

    // 3. Stremio /stream endpoint returns proxied playable stream with CORS *
    const stRes = await fetch(`${serverBase}/stremio/stream/movie/tmdb%3A278.json`);
    assert.equal(stRes.status, 200);
    assert.equal(stRes.headers.get('access-control-allow-origin'), '*');
    const stJson = (await stRes.json()) as { streams: Array<{ name: string; url: string; behaviorHints?: Record<string, unknown> }> };
    assert.ok(stJson.streams.length >= 1, 'expected at least 1 stream from /stremio/stream');
    assert.ok(stJson.streams[0].url.includes('/api/proxy?url='), 'default proxy mode wraps stream through /api/proxy');
    assert.ok(stJson.streams[0].name.includes('1080p'));

  } finally {
    handle.ctx.catalog.meta = origMeta;
    handle.ctx.catalog.resolveDeeplinks = origResolveDeeplinks;
    handle.ctx.settings.update((s) => {
      s.streamAddons = prevAddons;
    });
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

test('StreamRacer closes failed tabs immediately during race, enforces raceBudgetMs, and resolves stable deeplinks first', async () => {
  const serverBase = `http://127.0.0.1:${handle.port}`;
  const dlRes = await fetch(`${serverBase}/api/deeplinks?tmdb=27205&type=movie`);
  assert.equal(dlRes.status, 200);
  const dl = (await dlRes.json()) as Array<{ host: string; stable?: boolean; challenged?: boolean }>;
  assert.ok(Array.isArray(dl));
  if (dl.length > 0) {
    assert.ok(dl.length > 20, `expected >20 live deeplinks from EasyPlay-Feeds, got ${dl.length}`);
    assert.equal(dl[0].stable, true, `expected first ranked deeplink to be stable, got ${dl[0].host}`);
    assert.equal(dl[0].challenged, undefined, `expected first ranked deeplink not to be Cloudflare-challenged`);
  }

  // Verify failed browser sessions are closed promptly and raceBudgetMs caps runaway races
  const closedIds: string[] = [];
  let openedCount = 0;
  const fakeSite = {
    available: () => true,
    get: () => undefined,
    open: async (opts: { url: string }, listener?: (e: { kind: string; site?: Record<string, unknown> }) => void) => {
      const id = `fake-${++openedCount}`;
      const snap = {
        id, url: opts.url, title: opts.url, step: 'loading', message: '',
        streams: [], subtitles: [], servers: [], hasVideo: false, blocked: 0, challenged: false
      };
      setTimeout(() => {
        listener?.({ kind: 'state', site: { ...snap, step: 'failed', message: 'timeout' } });
      }, 40);
      return snap;
    },
    close: async (id: string) => {
      closedIds.push(id);
      return true;
    }
  };
  const { StreamRacer } = await import('../src/engine/racer.js');
  const racer = new StreamRacer(
    fakeSite as never,
    new Agent(),
    handle.ctx.blocklist,
    handle.ctx.log,
    () => undefined,
    () => ({}),
    () => true
  );
  const res = await racer.race({
    sites: [
      { host: 'dead1.invalid', url: 'http://127.0.0.1:1/a' },
      { host: 'dead2.invalid', url: 'http://127.0.0.1:1/b' },
      { host: 'dead3.invalid', url: 'http://127.0.0.1:1/c' }
    ],
    concurrency: 1,
    perSiteTimeoutMs: 500,
    raceBudgetMs: 6000,
    allowLoopback: true
  });
  assert.equal(res.ok, false);
  assert.equal(openedCount, 3);
  assert.equal(closedIds.length, 3, 'every failed tab must be closed');
});

test('StreamRacer enumerate mode collects multiple ranked addon streams without polluting cache', async () => {
  const { createServer } = await import('node:http');
  let aPort = 0;
  const addonSrv = createServer((req, res) => {
    if (req.url === '/manifest.json') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ id: 'test.enum', name: 'EnumAddon', version: '1.0.0', resources: ['stream'], types: ['movie'] }));
      return;
    }
    if (req.url?.startsWith('/stream/movie/')) {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({
        streams: [
          { name: '4K UHD', title: '2160p HDR', url: `http://127.0.0.1:${aPort}/u4k.m3u8` },
          { name: '1080p HD', title: '1080p BluRay', url: `http://127.0.0.1:${aPort}/u1080.m3u8` },
          { name: '720p', title: '720p WebDL', url: `http://127.0.0.1:${aPort}/u720.m3u8` }
        ]
      }));
      return;
    }
    if (req.url === '/u4k.m3u8') {
      res.setHeader('content-type', 'application/vnd.apple.mpegurl');
      res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=18000000,RESOLUTION=3840x2160\nseg.m3u8\n');
      return;
    }
    if (req.url === '/u1080.m3u8') {
      res.setHeader('content-type', 'application/vnd.apple.mpegurl');
      res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080\nseg.m3u8\n');
      return;
    }
    if (req.url === '/u720.m3u8') {
      res.setHeader('content-type', 'application/vnd.apple.mpegurl');
      res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720\nseg.m3u8\n');
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise<void>((r) => addonSrv.listen(0, '127.0.0.1', () => r()));
  aPort = (addonSrv.address() as { port: number }).port;
  try {
    const serverBase = `http://127.0.0.1:${handle.port}`;
    const r = await fetch(`${serverBase}/api/site/race`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sites: [],
        imdb: 'tt1375666',
        tmdb: '27205',
        mediaType: 'movie',
        cacheKey: 'enum-addon-only-test',
        streamAddons: [`http://127.0.0.1:${aPort}/manifest.json`],
        enumerate: true,
        maxResults: 10
      })
    });
    assert.equal(r.status, 200);
    const body = (await r.json()) as { ok: boolean; winner?: { qualityHeight: number; via: string }; backups: Array<{ qualityHeight: number }>; fromCache?: boolean };
    assert.equal(body.ok, true, 'addon-only enumerate race must succeed');
    assert.equal(body.winner?.via, 'addon');
    assert.equal(body.winner?.qualityHeight, 2160);
    assert.equal(body.backups.length, 2, `expected 2 backups alongside 4K winner, got ${body.backups.length}`);
    assert.equal(body.fromCache, undefined);
  } finally {
    await new Promise<void>((r) => addonSrv.close(() => r()));
  }
});

test('StreamRacer enumerate default per-site timeout allows real-world 6.1s browser embeds', async () => {
  let timer: NodeJS.Timeout | undefined;
  const fakeSite = {
    available: () => true,
    get: () => undefined,
    open: async (opts: { url: string }, listener?: (e: { kind: string; site?: Record<string, unknown>; stream?: Record<string, unknown> }) => void) => {
      const id = 'fake-slow-enum-1';
      const snap = {
        id, url: opts.url, title: opts.url, step: 'loading', message: '',
        streams: [], subtitles: [], servers: [], hasVideo: false, blocked: 0, challenged: false
      };
      timer = setTimeout(() => {
        listener?.({
          kind: 'state',
          site: {
            ...snap,
            step: 'ready',
            hasVideo: true,
            streams: [{ url: `${base}/hls/1080.m3u8`, type: 'hls', headers: {} }]
          }
        });
      }, 6100);
      return snap;
    },
    close: async () => {
      if (timer) clearTimeout(timer);
      return true;
    }
  };
  const { StreamRacer } = await import('../src/engine/racer.js');
  const racer = new StreamRacer(
    fakeSite as never,
    new Agent(),
    handle.ctx.blocklist,
    handle.ctx.log,
    () => undefined,
    () => ({}),
    () => true
  );
  const res = await racer.race({
    sites: [{ host: 'slow-embed.invalid', url: `${base}/site-dead` }],
    enumerate: true,
    maxResults: 6,
    allowLoopback: true
  });
  assert.equal(res.ok, true, 'default enumerate perSiteTimeoutMs must not cut off 6.1s browser embeds');
  assert.equal(res.winner?.qualityHeight, 1080);
});

test('proxyHandler emits Accept-Ranges: none when upstream ignores Range or omits length (prevents FFmpegDemuxer seek crash)', async () => {
  const payload = Buffer.alloc(4096, 0x41);
  const srv = http.createServer((req, res) => {
    if (req.url === '/no-range.mp4') {
      // Upstream ignores Range header and returns full 200 OK without Accept-Ranges
      res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': String(payload.length) });
      res.end(payload);
      return;
    }
    if (req.url === '/chunked.mp4') {
      // Upstream streams chunked 200 OK with unknown Content-Length
      res.writeHead(200, { 'content-type': 'video/mp4' });
      res.write(payload.subarray(0, 1024));
      res.end(payload.subarray(1024));
      return;
    }
    if (req.url === '/ranged.mp4') {
      res.writeHead(206, {
        'content-type': 'video/mp4',
        'accept-ranges': 'bytes',
        'content-range': `bytes 0-511/${payload.length}`,
        'content-length': '512'
      });
      res.end(payload.subarray(0, 512));
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;

  const express = (await import('express')).default;
  const app = express();
  const proxy = proxyHandler(createLogger('silent'), () => handle.ctx.dispatcher);
  app.get('/api/proxy', proxy);
  const pSrv = app.listen(0, '127.0.0.1');
  await new Promise<void>((r) => pSrv.once('listening', r));
  const pBase = `http://127.0.0.1:${(pSrv.address() as { port: number }).port}`;

  try {
    const r1 = await fetch(`${pBase}/api/proxy?url=${encodeURIComponent(`${origin}/no-range.mp4`)}`, {
      headers: { range: 'bytes=1024-2047' }
    });
    assert.equal(r1.status, 200);
    assert.equal(r1.headers.get('accept-ranges'), 'none', '200 response ignoring client Range must advertise Accept-Ranges: none');

    const r2 = await fetch(`${pBase}/api/proxy?url=${encodeURIComponent(`${origin}/chunked.mp4`)}`);
    assert.equal(r2.status, 200);
    assert.equal(r2.headers.get('accept-ranges'), 'none', 'chunked 200 without Content-Length or upstream Accept-Ranges must advertise Accept-Ranges: none');

    const r3 = await fetch(`${pBase}/api/proxy?url=${encodeURIComponent(`${origin}/ranged.mp4`)}`, {
      headers: { range: 'bytes=0-511' }
    });
    assert.equal(r3.status, 206);
    assert.equal(r3.headers.get('accept-ranges'), 'bytes', 'true 206 response must advertise Accept-Ranges: bytes');
  } finally {
    await new Promise<void>((r) => pSrv.close(() => r()));
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

test('StreamRacer probeHosts and POST /api/site/race/probe score fast, slow, failed, and challenged mirrors', async () => {
  const probeSrv = http.createServer((req, res) => {
    if (req.url?.startsWith('/fast')) {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<html><title>Fast</title><body><video src="https://cdn.example/v.m3u8"></video></body></html>');
      return;
    }
    if (req.url?.startsWith('/slow')) {
      setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200, { 'content-type': 'text/html' });
          res.end('<html><body>Slow OK</body></html>');
        }
      }, 160);
      return;
    }
    if (req.url?.startsWith('/cf')) {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<html><title>Just a moment...</title><body>Checking your browser before accessing</body></html>');
      return;
    }
    res.writeHead(503, { 'content-type': 'text/html' });
    res.end('Service Unavailable');
  });
  await new Promise<void>((r) => probeSrv.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${(probeSrv.address() as { port: number }).port}`;
  const agent = new Agent();
  try {
    const fakeSite = { available: () => false, why: () => '', list: () => [], get: () => undefined, close: async () => true };
    const racer = new StreamRacer(
      fakeSite as never,
      agent,
      handle.ctx.blocklist,
      createLogger('silent'),
      () => undefined,
      () => ({}),
      () => true
    );
    const out = await racer.probeHosts(
      [
        { url: `${origin}/slow`, host: 'slow-probe.test' },
        { url: `${origin}/fail`, host: 'fail-probe.test' },
        { url: `${origin}/cf`, host: 'cf-probe.test' },
        { url: `${origin}/fast`, host: 'fast-probe.test' }
      ],
      { allowLoopback: true, force: true }
    );
    assert.equal(out.ok, true);
    assert.equal(out.probed, 4);
    assert.equal(out.results['fast-probe.test']?.ok, true);
    assert.equal(out.results['slow-probe.test']?.ok, true);
    assert.equal(out.results['fail-probe.test']?.ok, false);
    assert.equal(out.results['cf-probe.test']?.challenged, true);
    assert.ok(
      racer.hostPriority('fast-probe.test') > racer.hostPriority('slow-probe.test'),
      'fast probed mirror must outrank slower probed mirror'
    );
    assert.ok(
      racer.hostPriority('slow-probe.test') > racer.hostPriority('fail-probe.test'),
      'healthy probed mirror must outrank failed mirror'
    );
    assert.equal(racer.hostPriority('cf-probe.test'), -1000, 'challenged host must enter immediate cooldown');

    const httpRes = await fetch(`http://127.0.0.1:${handle.port}/api/site/race/probe`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sites: [{ url: `${origin}/fast`, host: 'api-fast-probe.test' }],
        force: true
      })
    });
    assert.equal(httpRes.status, 200);
    const httpJson = (await httpRes.json()) as { ok: boolean; probed: number; results: Record<string, { ok: boolean }> };
    assert.equal(httpJson.ok, true);
    assert.equal(httpJson.results['api-fast-probe.test']?.ok, true);
  } finally {
    await agent.close();
    await new Promise<void>((r) => probeSrv.close(() => r()));
  }
});

test('hostPriority strongly prefers low-TTFB HTTP winners over slow mirrors', () => {
  assert.ok(handle.ctx.racer);
  handle.ctx.racer.resetHostStats();
  handle.ctx.racer.recordHostOutcome('a-slow-browser.example', 'win', 6500, 1080, 6200);
  handle.ctx.racer.recordHostOutcome('z-fast-http.example', 'win', 220, 1080, 180);
  handle.ctx.racer.recordHttpAttempt('z-fast-http.example', true);
  assert.ok(
    handle.ctx.racer.hostPriority('z-fast-http.example') > handle.ctx.racer.hostPriority('a-slow-browser.example') + 100,
    'fast HTTP host must strongly outrank slow mirror regardless of alphabetical order'
  );
});

test('StreamRacer race() automatically picks fast healthy mirror well under 3s despite dead/hung alphabetical mirrors', async () => {
  const srv = http.createServer((req, res) => {
    if (req.url === '/master.m3u8') {
      res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
      res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=4500000,RESOLUTION=1920x1080\n1080p.m3u8\n');
      return;
    }
    if (req.url === '/1080p.m3u8') {
      res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
      res.end('#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\nseg.ts\n#EXT-X-ENDLIST\n');
      return;
    }
    if (req.url === '/a-dead') {
      res.writeHead(503);
      res.end('down');
      return;
    }
    if (req.url === '/b-hung') {
      const t = setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200, { 'content-type': 'text/html' });
          res.end('<html><body>too late</body></html>');
        }
      }, 4500);
      t.unref?.();
      return;
    }
    if (req.url === '/z-fast') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<html><body><video src="http://127.0.0.1:${(srv.address() as { port: number }).port}/master.m3u8"></video></body></html>`);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
  const agent = new Agent();
  try {
    const fakeSite = { available: () => false, why: () => '', list: () => [], get: () => undefined, close: async () => true };
    const racer = new StreamRacer(
      fakeSite as never,
      agent,
      handle.ctx.blocklist,
      createLogger('silent'),
      () => undefined,
      () => ({}),
      () => true
    );
    const t0 = Date.now();
    const res = await racer.race({
      sites: [
        { url: `${origin}/a-dead`, host: 'a-dead.example' },
        { url: `${origin}/b-hung`, host: 'b-hung.example' },
        { url: `${origin}/z-fast`, host: 'z-fast.example' }
      ],
      cacheKey: `sub3s-race-${Date.now()}`,
      allowLoopback: true
    });
    const elapsed = Date.now() - t0;
    assert.equal(res.ok, true, res.error ?? 'expected fast mirror to succeed');
    assert.equal(res.winner?.host, 'z-fast.example');
    assert.equal(res.winner?.qualityHeight, 1080);
    assert.ok(elapsed < 2500, `expected sub-3s automatic source selection, took ${elapsed}ms`);
  } finally {
    await agent.close();
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

test('CatalogService.resolveDeeplinks prefers tpl.episode over tpl.tv for TV S1E1 and preserves non-alphabetical order', async () => {
  const catDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ep-s1e1-cat-'));
  const agent = new Agent();
  const cat = new CatalogService(catDir, agent, createLogger('silent'), () => undefined, () => undefined, () => [], () => [], { allowLoopback: true });
  (cat as unknown as {
    deeplinks: Record<string, { movie?: string; tv?: string; episode?: string; anime?: string; stable?: boolean }>;
    deeplinksAt: number;
    sitesMetaAt: number;
  }).deeplinks = {
    'z-episode-and-tv.example': { tv: '/show/{tmdb}', episode: '/watch/tv/{tmdb}/{season}/{episode}', stable: true },
    'a-tv-only.example': { tv: '/show/{tmdb}', stable: true },
    'm-anime-fallback.example': { anime: '/anime/{anilist}/{episode}', tv: '/show/{tmdb}', episode: '/ep/{tmdb}/{season}/{episode}' }
  };
  (cat as unknown as { deeplinksAt: number }).deeplinksAt = Date.now();
  (cat as unknown as { sitesMetaAt: number }).sitesMetaAt = Date.now();

  try {
    const s1e1 = await cat.resolveDeeplinks('1396', 'series', 1, 1, false);
    const ranked = rankDeeplinks(s1e1, {});
    assert.deepEqual(
      ranked.map((s) => s.host),
      ['z-episode-and-tv.example', 'a-tv-only.example', 'm-anime-fallback.example'],
      'equal-score hosts must keep non-alphabetical feed order'
    );
    const byHost = new Map(ranked.map((d) => [d.host, d.url]));
    assert.equal(byHost.get('z-episode-and-tv.example'), 'https://z-episode-and-tv.example/watch/tv/1396/1/1');
    assert.equal(byHost.get('a-tv-only.example'), 'https://a-tv-only.example/show/1396');

    const animeS1E1 = await cat.resolveDeeplinks('1396', 'series', 1, 1, true);
    const animeByHost = new Map(animeS1E1.map((d) => [d.host, d.url]));
    assert.equal(animeByHost.get('m-anime-fallback.example'), 'https://m-anime-fallback.example/ep/1396/1/1');
  } finally {
    await agent.close().catch(() => undefined);
    fs.rmSync(catDir, { recursive: true, force: true });
  }
});

test('StreamRacer prioritizes 4K-first quality over fast 1080p, settles fast without 4K peers, and probes widescreen 3840x1600 manifests as 4K', async () => {
  const srv = http.createServer((req, res) => {
    const hostPort = req.headers.host ?? '127.0.0.1';
    const u = req.url ?? '/';
    if (u === '/1080.m3u8') {
      res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
      res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080\n/v1080.m3u8\n');
      return;
    }
    if (u === '/720.m3u8') {
      res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
      res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720\n/v720.m3u8\n');
      return;
    }
    if (u === '/wide-4k.m3u8') {
      res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
      res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=14000000,RESOLUTION=3840x1600\n/v4k-wide.m3u8\n');
      return;
    }
    if (u === '/wide-4k.mpd') {
      res.writeHead(200, { 'content-type': 'application/dash+xml' });
      res.end('<?xml version="1.0"?><MPD><Period><AdaptationSet><Representation width="1920" height="800" bandwidth="5000000"/><Representation width="3840" height="1600" bandwidth="14000000"/></AdaptationSet></Period></MPD>');
      return;
    }
    if (u === '/fast-1080') {
      const t = setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200, { 'content-type': 'text/html' });
          res.end(`<html><body><video src="http://${hostPort}/1080.m3u8"></video></body></html>`);
        }
      }, 20);
      t.unref?.();
      return;
    }
    if (u === '/fast-720') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<html><body><video src="http://${hostPort}/720.m3u8"></video></body></html>`);
      return;
    }
    if (u === '/slow-4k') {
      const t = setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200, { 'content-type': 'text/html' });
          res.end(`<html><body><video src="http://${hostPort}/wide-4k.m3u8"></video></body></html>`);
        }
      }, 450);
      t.unref?.();
      return;
    }
    if (u === '/fail-4k') {
      const t = setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(404);
          res.end();
        }
      }, 120);
      t.unref?.();
      return;
    }
    if (u === '/hung-non4k' || u === '/hung-4k') {
      const t = setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200, { 'content-type': 'text/html' });
          res.end('<html><body>too late</body></html>');
        }
      }, 4500);
      t.unref?.();
      return;
    }
    if (u === '/manifest.json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'slow.4k.addon', name: 'Slow 4K Addon', resources: ['stream'], types: ['movie'] }));
      return;
    }
    if (u.startsWith('/stream/movie/tt1234567.json')) {
      const t = setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            streams: [{ name: 'Addon 4K', title: '2160p CinemaScope', url: `http://${hostPort}/wide-4k.m3u8` }]
          }));
        }
      }, 450);
      t.unref?.();
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
  const agent = new Agent();
  try {
    // 4. Widescreen 3840x1600 HLS and DASH manifests probe as 2160 (4K)
    const wideHls = await probeStreamQuality(`${origin}/wide-4k.m3u8`, 'hls', {}, { allowLoopback: true });
    assert.equal(wideHls.ok, true);
    assert.equal(wideHls.height, 2160);
    assert.equal(wideHls.qualityLabel, '4K');

    const wideDash = await probeStreamQuality(`${origin}/wide-4k.mpd`, 'dash', {}, { allowLoopback: true });
    assert.equal(wideDash.ok, true);
    assert.equal(wideDash.height, 2160);
    assert.equal(wideDash.qualityLabel, '4K');

    const fakeSite = { available: () => false, why: () => '', list: () => [], get: () => undefined, close: async () => true };
    const racer = new StreamRacer(
      fakeSite as never,
      agent,
      handle.ctx.blocklist,
      createLogger('silent'),
      () => undefined,
      () => ({}),
      () => true
    );

    // 1. When NO has4k peer exists, fast-1080 settles instantaneously (<500ms) even with a hung non-4K peer
    const t1 = Date.now();
    const res1080No4k = await racer.race({
      sites: [
        { url: `${origin}/hung-non4k`, host: 'a-hung-non4k.example' },
        { url: `${origin}/fast-1080`, host: 'z-fast-1080.example' }
      ],
      cacheKey: `instant-1080-no4k-${Date.now()}`,
      allowLoopback: true
    });
    const dt1080No4k = Date.now() - t1;
    assert.equal(res1080No4k.ok, true, res1080No4k.error ?? 'expected instant 1080p HTTP win');
    assert.equal(res1080No4k.winner?.host, 'z-fast-1080.example');
    assert.equal(res1080No4k.winner?.qualityHeight, 1080);
    assert.ok(dt1080No4k < 500, `expected <500ms instant 1080p settle without 4K peers, took ${dt1080No4k}ms`);

    // 2a. When a has4k: true site delivers 2160p after ~450ms alongside a 20ms 1080p site, 4K (2160) wins
    const res4kSite = await racer.race({
      sites: [
        { url: `${origin}/slow-4k`, host: 'a-slow-4k.example', has4k: true },
        { url: `${origin}/fast-1080`, host: 'z-fast-1080.example' }
      ],
      cacheKey: `4k-site-wins-${Date.now()}`,
      allowLoopback: true
    });
    assert.equal(res4kSite.ok, true, res4kSite.error ?? 'expected 4K site win');
    assert.equal(res4kSite.winner?.host, 'a-slow-4k.example');
    assert.equal(res4kSite.winner?.qualityHeight, 2160);
    assert.equal(res4kSite.winner?.qualityLabel, '4K');

    // Fresh hosts: a cached 480p, then fast 1080p must both yield to declared UHD.
    const sd = { url: `${base}/site-http-sd`, host: 'declared-sd.example', maxHeight: 480 };
    const hd = { url: `${origin}/fast-1080`, host: 'declared-hd.example', maxHeight: 1080 };
    const uhd = { url: `${origin}/slow-4k`, host: 'declared-uhd.example', maxHeight: 2100 };
    const req = { cacheKey: '4k-maxheight-wins', allowLoopback: true };
    assert.equal((await racer.race({ ...req, sites: [sd] })).winner?.qualityHeight, 480);
    const upgrade = { ...req, sites: [sd, hd, uhd] };
    assert.equal(racer.getHostStats()[uhd.host], undefined);
    assert.equal(racer.warmRace(upgrade).started, true);
    const res4kByMaxHeight = await racer.race(upgrade);
    assert.equal(res4kByMaxHeight.ok, true, res4kByMaxHeight.error ?? 'expected maxHeight 4K site win');
    assert.equal(res4kByMaxHeight.winner?.qualityHeight, 2160);
    assert.equal(res4kByMaxHeight.winner?.host, uhd.host);

    // 2a-ter. An explicit maxQuality cap keeps the race at or below the cap
    const resCapped = await racer.race({
      sites: [
        { url: `${origin}/hung-4k`, host: 'cap-uhd.example', maxHeight: 2160 },
        { url: `${origin}/fast-1080`, host: 'cap-hd.example' }
      ],
      maxQuality: 1080,
      cacheKey: `quality-cap-1080-${Date.now()}`,
      allowLoopback: true
    });
    assert.equal(resCapped.ok, true, resCapped.error ?? 'expected capped race');
    assert.equal(resCapped.winner?.qualityHeight, 1080);
    assert.ok(resCapped.elapsedMs < 500, `manual cap took ${resCapped.elapsedMs}ms`);
    const sdOnly = await racer.race({
      sites: [sd, { url: `${origin}/hung-non4k`, host: 'only-sd.example', maxHeight: 480 }], allowLoopback: true
    });
    assert.equal(sdOnly.winner?.qualityHeight, 480);
    assert.ok(sdOnly.elapsedMs < 500, `SD-only race took ${sdOnly.elapsedMs}ms`);

    // 2b. When a 4K addon delivers 2160p after ~450ms alongside a 20ms 1080p site, 4K addon wins
    const res4kAddon = await racer.race({
      sites: [{ url: `${origin}/fast-1080`, host: 'z-fast-1080.example' }],
      streamAddons: [origin],
      imdb: 'tt1234567',
      mediaType: 'movie',
      cacheKey: `4k-addon-wins-${Date.now()}`,
      allowLoopback: true
    });
    assert.equal(res4kAddon.ok, true, res4kAddon.error ?? 'expected 4K addon win');
    assert.equal(res4kAddon.winner?.via, 'addon');
    assert.equal(res4kAddon.winner?.qualityHeight, 2160);

    // 3a. A failed declared UHD peer releases the fallback immediately.
    const tFail = Date.now();
    const res4kFail = await racer.race({
      sites: [
        { url: `${origin}/fail-4k`, host: 'a-fail-4k.example', maxHeight: 2160 },
        { url: `${origin}/fast-1080`, host: 'z-fast-1080.example' }
      ],
      cacheKey: `4k-fail-fallback-${Date.now()}`,
      allowLoopback: true
    });
    const dtFail = Date.now() - tFail;
    assert.equal(res4kFail.ok, true, res4kFail.error ?? 'expected 1080p fallback win');
    assert.equal(res4kFail.winner?.host, 'z-fast-1080.example');
    assert.equal(res4kFail.winner?.qualityHeight, 1080);
    assert.ok(dtFail < 500, `expected <500ms settle after 4K peer failed, took ${dtFail}ms`);

    // 3b. A hung declared UHD peer cannot stall the fallback indefinitely.
    const tHung = Date.now();
    const res4kHung = await racer.race({
      sites: [
        { url: `${origin}/hung-4k`, host: 'a-hung-4k.example', maxHeight: 2160 },
        { url: `${origin}/fast-1080`, host: 'z-fast-1080.example' }
      ],
      cacheKey: `4k-hung-bounded-${Date.now()}`,
      allowLoopback: true
    });
    const dtHung = Date.now() - tHung;
    assert.equal(res4kHung.ok, true, res4kHung.error ?? 'expected 1080p win after bounded 4K grace');
    assert.equal(res4kHung.winner?.host, 'z-fast-1080.example');
    assert.equal(res4kHung.winner?.qualityHeight, 1080);
    assert.ok(dtHung >= 750 && dtHung < 3000, `expected bounded <=2400ms 4K grace before 1080p settle, took ${dtHung}ms`);
  } finally {
    await agent.close();
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

test('StreamRacer prioritizes top-ranked SPA hosts in Chromium instead of starving them behind low-ranked tail when >12 sites exist', async () => {
  const { createServer } = await import('node:http');
  const openedUrls: string[] = [];
  const srv = createServer((req, res) => {
    const u = req.url ?? '';
    if (u === '/1080.m3u8') {
      res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
      res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080\n/seg.ts\n');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<html><body><div id="root"></div></body></html>');
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
  const agent = new Agent();
  try {
    const fakeSite = {
      available: () => true,
      why: () => '',
      list: () => [],
      get: () => undefined,
      close: async () => true,
      open: async (opts: { url: string }, listener?: (e: { kind: string; site?: Record<string, unknown>; stream?: Record<string, unknown> }) => void) => {
        openedUrls.push(opts.url);
        const id = `spa-tab-${openedUrls.length}`;
        const snap = {
          id, url: opts.url, title: opts.url, step: 'ready', message: '',
          streams: [] as Array<{ url: string; type: string; label?: string }>,
          subtitles: [], servers: [], hasVideo: false, blocked: 0, challenged: false
        };
        if (opts.url.includes('/spa-0')) {
          snap.hasVideo = true;
          snap.streams = [{ url: `${origin}/1080.m3u8`, type: 'hls', label: '1080p' }];
          queueMicrotask(() => listener?.({ kind: 'stream', site: snap, stream: snap.streams[0] }));
        } else {
          queueMicrotask(() => listener?.({ kind: 'state', site: snap }));
        }
        return snap;
      }
    };
    const racer = new StreamRacer(
      fakeSite as never,
      agent,
      handle.ctx.blocklist,
      createLogger('silent'),
      () => undefined,
      () => ({}),
      () => true
    );
    const sites = [
      { url: `${origin}/spa-0`, host: 'z-top-direct.example', directExtract: true, feedScore: 960, catalogCoverage: 1 },
      ...Array.from({ length: 13 }, (_, i) => ({
        url: `${origin}/spa-${i + 1}`,
        host: `a-low-${String(i + 1).padStart(2, '0')}.example`,
        feedScore: 200 - i * 10
      }))
    ];
    const res = await racer.race({
      sites,
      cacheKey: `top-spa-no-starvation-${Date.now()}`,
      allowLoopback: true,
      concurrency: 1
    });
    assert.equal(res.ok, true, res.error ?? 'expected top-ranked SPA host to win');
    assert.equal(res.winner?.host, 'z-top-direct.example');
    assert.ok(openedUrls[0]?.includes('/spa-0'), `expected #1 ranked SPA host opened first, got ${openedUrls[0]}`);
  } finally {
    await agent.close();
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

test('probeStreamQuality enforces VOD child duration & MP4 size when enforceMinDuration=true while keeping loopback fixtures valid', async () => {
  const { createServer } = await import('node:http');
  const srv = createServer((req, res) => {
    const u = req.url ?? '';
    if (u === '/master-short.m3u8') {
      res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
      res.end('#EXTM3U\n#ext-x-stream-inf:AVERAGE-BANDWIDTH=6100000,CODECS="hev1.1.6.L153.B0",RESOLUTION=3840x1600\n/child-90s.m3u8\n');
      return;
    }
    if (u === '/child-90s.m3u8') {
      res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
      res.end('#EXTM3U\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXTINF:45.0,\n/s0.ts\n#EXTINF:45.0,\n/s1.ts\n#EXT-X-ENDLIST\n');
      return;
    }
    if (u === '/master-long.m3u8') {
      res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
      res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=6000000,CODECS="hvc1.1.6.L153.B0"\n/child-1800s.m3u8\n');
      return;
    }
    if (u === '/child-1800s.m3u8') {
      res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
      res.end('#EXTM3U\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXTINF:900.0,\n/l0.ts\n#EXTINF:900.0,\n/l1.ts\n#EXT-X-ENDLIST\n');
      return;
    }
    if (u === '/short.mpd') {
      res.writeHead(200, { 'content-type': 'application/dash+xml' });
      res.end('<?xml version="1.0"?><MPD type="static" mediaPresentationDuration="PT2M"><Period><AdaptationSet><Representation width="2560" height="1080" bandwidth="8000000"/></AdaptationSet></Period></MPD>');
      return;
    }
    if (u === '/tiny-movie.mp4') {
      res.writeHead(206, { 'content-type': 'video/mp4', 'content-range': 'bytes 0-0/5242880' });
      res.end('a');
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
  const agent = new Agent();
  try {
    // 1. Default loopback fixtures still pass without enforceMinDuration
    const loopOk = await probeStreamQuality(`${origin}/master-short.m3u8`, 'hls', {}, { dispatcher: agent, allowLoopback: true });
    assert.equal(loopOk.ok, true);
    assert.equal(loopOk.height, 2160);

    // 2. Enforced VOD duration rejects 90s child playlist & 2m DASH & 5MB MP4, while accepting 1800s HEVC 4K master
    const shortMaster = await probeStreamQuality(`${origin}/master-short.m3u8`, 'hls', {}, {
      dispatcher: agent,
      allowLoopback: true,
      enforceMinDuration: true,
      mediaType: 'movie'
    });
    assert.equal(shortMaster.ok, false);
    assert.equal(shortMaster.trailerRejected, true);

    const longHevc = await probeStreamQuality(`${origin}/master-long.m3u8`, 'hls', {}, {
      dispatcher: agent,
      allowLoopback: true,
      enforceMinDuration: true,
      mediaType: 'movie'
    });
    assert.equal(longHevc.ok, true);
    assert.equal(longHevc.height, 2160);

    const shortDash = await probeStreamQuality(`${origin}/short.mpd`, 'dash', {}, {
      dispatcher: agent,
      allowLoopback: true,
      enforceMinDuration: true,
      mediaType: 'movie'
    });
    assert.equal(shortDash.ok, false);
    assert.equal(shortDash.trailerRejected, true);

    const tinyMp4 = await probeStreamQuality(`${origin}/tiny-movie.mp4`, 'mp4', {}, {
      dispatcher: agent,
      allowLoopback: true,
      enforceMinDuration: true,
      mediaType: 'movie'
    });
    assert.equal(tinyMp4.ok, false);
    assert.equal(tinyMp4.trailerRejected, true);

    // Runtime-scaled minVodSec bounds
    assert.equal(computeMinVodSec('movie', 20), 540);
    assert.equal(computeMinVodSec('movie', 120), 1500);
    assert.equal(computeMinVodSec('series', undefined), 360);

    const mpdProbe = parseManifestProbeJs(
      '<?xml version="1.0"?><MPD type="static" mediaPresentationDuration="PT1H15M"><Period><AdaptationSet><Representation width="2560" height="1080" bandwidth="8000000"/></AdaptationSet></Period></MPD>',
      'https://cdn.example/m.mpd'
    );
    assert.equal(mpdProbe.maxHeight, 1440);
    assert.equal(mpdProbe.isVod, true);
    assert.equal(mpdProbe.totalDurationSec, 4500);
  } finally {
    await agent.close();
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

test('has4k browser tab stays open after 1080p probe for 4K emission & Batch-1 interleaves 4K slots', async () => {
  const { createServer } = await import('node:http');
  const srv = createServer((req, res) => {
    const u = req.url ?? '';
    if (u === '/1080.m3u8') {
      res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
      res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=4500000,RESOLUTION=1920x1080\n/s1080.ts\n');
      return;
    }
    if (u === '/2160.m3u8') {
      res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
      res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=12000000,RESOLUTION=3840x1600\n/s2160.ts\n');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<html><body><div id="app"></div></body></html>');
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
  const agent = new Agent();
  const openedOrder: string[] = [];
  const timers: Array<ReturnType<typeof setTimeout>> = [];
  try {
    const fakeSite = {
      available: () => true,
      why: () => '',
      list: () => [],
      get: () => undefined,
      close: async () => true,
      open: async (opts: { url: string }, listener?: (e: { kind: string; site?: Record<string, unknown>; stream?: Record<string, unknown> }) => void) => {
        openedOrder.push(opts.url);
        const snap = {
          id: `tab-${openedOrder.length}`, url: opts.url, title: opts.url, step: 'ready', message: '',
          streams: [] as Array<{ url: string; type: string; label?: string }>,
          subtitles: [], servers: [], hasVideo: false, blocked: 0, challenged: false
        };
        if (opts.url.includes('/uhd-same-tab')) {
          const s1080 = { url: `${origin}/1080.m3u8`, type: 'hls', label: '1080p' };
          const s2160 = { url: `${origin}/2160.m3u8`, type: 'hls', label: '4K' };
          snap.hasVideo = true;
          snap.streams = [s1080];
          queueMicrotask(() => listener?.({ kind: 'state', site: { ...snap } }));
          const t = setTimeout(() => {
            snap.streams = [s2160, s1080];
            listener?.({ kind: 'state', site: { ...snap } });
          }, 260);
          t.unref?.();
          timers.push(t);
        } else {
          queueMicrotask(() => listener?.({ kind: 'state', site: snap }));
        }
        return snap;
      }
    };
    const racer = new StreamRacer(
      fakeSite as never,
      agent,
      handle.ctx.blocklist,
      createLogger('silent'),
      () => undefined,
      () => ({}),
      () => true
    );

    const res = await racer.race({
      sites: [
        { url: `${origin}/hd-1`, host: 'hd-1.example', stable: true, directExtract: true, feedScore: 950 },
        { url: `${origin}/hd-2`, host: 'hd-2.example', stable: true, directExtract: true, feedScore: 940 },
        { url: `${origin}/hd-3`, host: 'hd-3.example', stable: true, directExtract: true, feedScore: 930 },
        { url: `${origin}/hd-4`, host: 'hd-4.example', stable: true, directExtract: true, feedScore: 920 },
        { url: `${origin}/uhd-same-tab`, host: 'uhd-same-tab.example', has4k: true }
      ],
      cacheKey: `tab-4k-keepopen-${Date.now()}`,
      allowLoopback: true,
      concurrency: 4
    });
    assert.equal(res.ok, true, res.error ?? 'expected 4K from uhd-same-tab');
    assert.equal(res.winner?.host, 'uhd-same-tab.example');
    assert.equal(res.winner?.qualityHeight, 2160);
    // Top-4 Batch-1 included uhd-same-tab despite 4 directExtract HD hosts
    assert.ok(openedOrder.slice(0, 4).some((u) => u.includes('/uhd-same-tab')), `expected Batch-1 4K slot reservation, opened: ${openedOrder.join(', ')}`);

    // parseStremioStreamListFast rejects trailers & tiny <80MB movie files
    const addonParsed = parseStremioStreamListFast(
      {
        streams: [
          { url: 'https://cdn.example/movie-trailer.mp4', name: '4K Trailer', title: 'Movie 40 MB' },
          { url: 'https://cdn.example/tiny.mkv', name: 'Tiny 4K', title: 'Movie 2160p WEB-DL 25 MB' },
          { url: 'https://cdn.example/full.mkv', name: 'Real 4K', title: 'Movie 2160p WEB-DL 18 GB' }
        ]
      },
      'addon.example',
      { mediaType: 'movie' }
    );
    assert.deepEqual(addonParsed.map((x) => x.url), ['https://cdn.example/full.mkv']);
  } finally {
    for (const t of timers) clearTimeout(t);
    await agent.close();
    await new Promise<void>((r) => srv.close(() => r()));
  }
});
