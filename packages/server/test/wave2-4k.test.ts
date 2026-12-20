import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import test from 'node:test';
import { Agent } from 'undici';
import { CatalogService } from '../src/catalog.js';
import { Blocklist } from '../src/hagezi.js';
import { StreamRacer, scoreRaceCandidate } from '../src/engine/racer.js';
import { NuvioPluginService } from '../src/nuvio-plugins.js';
import {
  extractDashPrimeUrls,
  pickPeakHlsVariant,
  sortHlsMasterHighestFirst,
  sortMpdHighestFirst
} from '../src/proxy/manifests.js';
import { createLogger } from '../src/util.js';

function makeTmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('CatalogService rejects false-4K tags when maxHeight < 1600 or unextractable 0 coverage, and propagates maxHeight', async () => {
  const dir = makeTmpDir('ep-w2-cat-');
  const agent = new Agent();
  const srv = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      'false-cap.test': { movie: '/m/{tmdb}', maxHeight: 1080, directExtract: true },
      'unext.test': { movie: '/m/{tmdb}', directExtract: false, catalogCoverage: 0 },
      'true-uhd.test': { movie: '/m/{tmdb}', maxHeight: 2160, directExtract: true },
      'scope-4k.test': { movie: '/m/{tmdb}', maxHeight: 1600, directExtract: true }
    }));
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
  try {
    const cat = new CatalogService(
      dir,
      agent,
      createLogger('silent'),
      () => undefined,
      () => undefined,
      () => [`${origin}/deeplinks.json`],
      () => [],
      { allowLoopback: true }
    );
    cat.setSitesCatalog({
      movies: [
        { url: 'https://false-cap.test', tags: ['4K'], maxHeight: 1080, directExtract: true },
        { url: 'https://unext.test', tags: ['4K'], directExtract: false, catalogCoverage: 0 },
        { url: 'https://true-uhd.test', tags: ['4K'], maxHeight: 2160, directExtract: true },
        { url: 'https://scope-4k.test', tags: ['HD'], maxHeight: 1600, directExtract: true }
      ]
    });
    const list = await cat.resolveDeeplinks('693134', 'movie');
    const byHost = new Map(list.map((s) => [s.host, s]));
    assert.equal(byHost.get('false-cap.test')?.has4k, undefined, 'maxHeight=1080 must reject false 4K tag');
    assert.equal(byHost.get('false-cap.test')?.maxHeight, 1080);
    assert.equal(byHost.get('unext.test')?.has4k, undefined, 'directExtract=false & coverage=0 must reject false 4K tag');
    assert.equal(byHost.get('true-uhd.test')?.has4k, true);
    assert.equal(byHost.get('true-uhd.test')?.maxHeight, 2160);
    assert.equal(byHost.get('scope-4k.test')?.has4k, true, 'cinemascope maxHeight=1600 qualifies as 4K');
    assert.equal(byHost.get('scope-4k.test')?.maxHeight, 1600);
  } finally {
    await agent.close();
    await new Promise<void>((r) => srv.close(() => r()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('hostPriority retains 4K bonus after trials >= 1 and preserves maxHeight peak tier across a 1080p play', () => {
  const dir = makeTmpDir('ep-w2-prio-');
  const agent = new Agent();
  const racer = new StreamRacer(
    { available: () => false } as never,
    agent,
    new Blocklist(dir, agent, createLogger('silent')),
    createLogger('silent'),
    () => undefined,
    () => ({}),
    () => true
  );
  try {
    // Verified 4K site that has played once at 1080p keeps both its 4K feedMetaBonus and peak qualScore after seeing 2160p
    racer.recordHostOutcome('peak-uhd.test', 'win', 500, 2160, 200);
    racer.recordHostOutcome('peak-uhd.test', 'win', 500, 1080, 200);
    const stats = racer.getHostStats();
    assert.equal(stats['peak-uhd.test']?.maxHeight, 2160);
    assert.ok((stats['peak-uhd.test']?.avgHeight ?? 0) < 2100, 'avgHeight drops below 2100 after a 1080p play');

    racer.recordHostOutcome('only-hd.test', 'win', 500, 1080, 200);
    racer.recordHostOutcome('only-hd.test', 'win', 500, 1080, 200);
    const pPeak = racer.hostPriority('peak-uhd.test', { url: 'https://peak-uhd.test', host: 'peak-uhd.test', has4k: true, maxHeight: 2160 });
    const pHd = racer.hostPriority('only-hd.test', { url: 'https://only-hd.test', host: 'only-hd.test' });
    assert.ok(pPeak > pHd + 300, `expected peak-uhd (${pPeak}) to strongly lead only-hd (${pHd}) via maxHeight + feedMetaBonus`);

    // Unverified has4k tag (no explicit maxHeight) is suppressed after >= 2 wins < 1600p
    racer.recordHostOutcome('fake-4k.test', 'win', 500, 1080, 200);
    racer.recordHostOutcome('fake-4k.test', 'win', 500, 1080, 200);
    const pFake = racer.hostPriority('fake-4k.test', { url: 'https://fake-4k.test', host: 'fake-4k.test', has4k: true });
    const pRealHd = racer.hostPriority('only-hd.test', { url: 'https://only-hd.test', host: 'only-hd.test' });
    assert.equal(pFake, pRealHd, 'unverified 4K tag must be suppressed after >=2 sub-1600p wins');

    // Explicit maxHeight=2160 keeps bonus even after 2 wins at 1080p
    const pVerified = racer.hostPriority('fake-4k.test', { url: 'https://fake-4k.test', host: 'fake-4k.test', maxHeight: 2160 });
    assert.ok(pVerified > pRealHd + 120, 'explicit maxHeight=2160 retains 4K bonus after trials >= 1');
  } finally {
    void agent.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('scoreRaceCandidate ranks compliant 4K above 1080p cached Debrid HDR/Atmos while respecting avoidDolbyVision & maxQuality', () => {
  const profile = { enabled: true, avoidDolbyVision: true, preferredHdr: 'HDR10+' as const, preferredAudio: 'Atmos' as const };
  const compliant4k = scoreRaceCandidate(
    { qualityHeight: 2160, bandwidth: 12_000_000, ttfbMs: 900, elapsedMs: 2500, host: 'site-4k.test', via: 'browser' },
    { autoPlayProfile: profile, rawQualityHeight: 2160 }
  );
  const cached1080Rich = scoreRaceCandidate(
    {
      qualityHeight: 1080,
      bandwidth: 8_000_000,
      ttfbMs: 1,
      elapsedMs: 10,
      host: 'realdebrid',
      via: 'addon',
      meta: { cached: true, hdr: 'HDR10+', audio: 'Atmos', codec: 'HEVC', source: 'REMUX' }
    },
    { autoPlayProfile: profile, rawQualityHeight: 1080 }
  );
  assert.ok(compliant4k > cached1080Rich, `compliant 4K (${compliant4k}) must beat cached 1080p HDR/Atmos (${cached1080Rich})`);

  const dv4k = scoreRaceCandidate(
    {
      qualityHeight: 2160,
      bandwidth: 25_000_000,
      ttfbMs: 1,
      elapsedMs: 10,
      host: 'realdebrid',
      via: 'addon',
      meta: { cached: true, hdr: 'DV', audio: 'Atmos' }
    },
    { autoPlayProfile: profile, rawQualityHeight: 2160 }
  );
  assert.ok(cached1080Rich > dv4k, `DV violation 4K (${dv4k}) must lose to compliant 1080p (${cached1080Rich})`);

  const capped4k = scoreRaceCandidate(
    { qualityHeight: 2160, bandwidth: 20_000_000, ttfbMs: 400, elapsedMs: 800 },
    { maxQuality: 1080, rawQualityHeight: 2160 }
  );
  const native1080 = scoreRaceCandidate(
    { qualityHeight: 1080, bandwidth: 5_000_000, ttfbMs: 50, elapsedMs: 100 },
    { maxQuality: 1080, rawQualityHeight: 1080 }
  );
  assert.ok(native1080 > capped4k, 'maxQuality=1080 lets fast native 1080p beat capped 4K');
});

test('interleave4kSlots places top healthy 4K sites in Slot #0..#2 ahead of non-4K hosts', async () => {
  const dir = makeTmpDir('ep-w2-slot0-');
  const agent = new Agent();
  const openedOrder: string[] = [];
  const srv = http.createServer((req, res) => {
    if (req.url === '/4k.m3u8') {
      res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
      res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=15000000,RESOLUTION=3840x2160\n/s.ts\n');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<html></html>');
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
  try {
    const fakeSite = {
      available: () => true,
      why: () => '',
      list: () => [],
      get: () => undefined,
      close: async () => true,
      open: async (opts: { url: string }, listener?: (e: { kind: string; site?: Record<string, unknown> }) => void) => {
        openedOrder.push(opts.url);
        const is4k = opts.url.includes('/k');
        const snap = {
          id: `s-${openedOrder.length}`, url: opts.url, title: opts.url, step: 'ready', message: '',
          streams: is4k ? [{ url: `${origin}/4k.m3u8`, type: 'hls', label: '4K' }] : [],
          subtitles: [], servers: [], hasVideo: is4k, blocked: 0, challenged: false
        };
        queueMicrotask(() => listener?.({ kind: 'state', site: snap }));
        return snap;
      }
    };
    const racer = new StreamRacer(
      fakeSite as never,
      agent,
      new Blocklist(dir, agent, createLogger('silent')),
      createLogger('silent'),
      () => undefined,
      () => ({}),
      () => true
    );
    const res = await racer.race({
      sites: [
        { url: `${origin}/hd1`, host: 'hd1.test', stable: true, directExtract: true, feedScore: 980 },
        { url: `${origin}/hd2`, host: 'hd2.test', stable: true, directExtract: true, feedScore: 970 },
        { url: `${origin}/k1`, host: 'k1.test', has4k: true, maxHeight: 2160 },
        { url: `${origin}/k2`, host: 'k2.test', has4k: true, maxHeight: 2160 },
        { url: `${origin}/k3`, host: 'k3.test', has4k: true, maxHeight: 2160 }
      ],
      cacheKey: `slot0-4k-${Date.now()}`,
      allowLoopback: true,
      concurrency: 3
    });
    assert.equal(res.ok, true);
    assert.equal(res.winner?.qualityHeight, 2160);
    assert.ok(openedOrder[0]?.includes('/k1'), `expected healthy 4K site in Slot #0, got: ${openedOrder.join(', ')}`);
    assert.ok(openedOrder.slice(0, 3).every((u) => u.includes('/k')), `expected Slots #0..#2 reserved for 3 healthy 4K sites, got: ${openedOrder.join(', ')}`);
  } finally {
    await agent.close();
    await new Promise<void>((r) => srv.close(() => r()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('height=0 stream does not kill a race in 220ms while a has4k peer is pending', async () => {
  const dir = makeTmpDir('ep-w2-h0-');
  const agent = new Agent();
  const srv = http.createServer((req, res) => {
    if (req.url === '/unknown') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<video src="${`http://127.0.0.1:${(srv.address() as { port: number }).port}/plain.mp4`}"></video>`);
      return;
    }
    if (req.url === '/plain.mp4') {
      res.writeHead(206, { 'content-type': 'video/mp4', 'content-range': 'bytes 0-0/200000000' });
      res.end('x');
      return;
    }
    if (req.url === '/delayed-4k') {
      setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200, { 'content-type': 'text/html' });
          res.end(`<video src="${`http://127.0.0.1:${(srv.address() as { port: number }).port}/uhd.m3u8`}"></video>`);
        }
      }, 420);
      return;
    }
    if (req.url === '/uhd.m3u8') {
      res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
      res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=14000000,RESOLUTION=3840x2160\n/s.ts\n');
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
  try {
    const racer = new StreamRacer(
      { available: () => false } as never,
      agent,
      new Blocklist(dir, agent, createLogger('silent')),
      createLogger('silent'),
      () => undefined,
      () => ({}),
      () => true
    );
    const res = await racer.race({
      sites: [
        { url: `${origin}/unknown`, host: 'unknown.test' },
        { url: `${origin}/delayed-4k`, host: 'delayed-4k.test', has4k: true, maxHeight: 2160 }
      ],
      cacheKey: `h0-wait-4k-${Date.now()}`,
      allowLoopback: true
    });
    assert.equal(res.ok, true);
    assert.equal(res.winner?.host, 'delayed-4k.test', 'height=0 must wait beyond 220ms for pending 4K peer');
    assert.equal(res.winner?.qualityHeight, 2160);
  } finally {
    await agent.close();
    await new Promise<void>((r) => srv.close(() => r()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('HLS AVERAGE-BANDWIDTH parsing and DASH multi-AdaptationSet 4K ordering with $Time$ expansion', () => {
  const master = [
    '#EXTM3U',
    '#EXT-X-STREAM-INF:AVERAGE-BANDWIDTH=20000000,BANDWIDTH=2000000,CODECS="hvc1.1.6.L150.90"',
    'low-peak-claim.m3u8',
    '#EXT-X-STREAM-INF:AVERAGE-BANDWIDTH=4000000,BANDWIDTH=12000000,CODECS="hvc1.1.6.L150.90"',
    'real-4k-stream.m3u8',
    '#EXT-X-STREAM-INF:AVERAGE-BANDWIDTH=8000000',
    'avg-only-4k.m3u8'
  ].join('\n');
  const sortedHls = sortHlsMasterHighestFirst(master);
  assert.ok(sortedHls.indexOf('real-4k-stream.m3u8') < sortedHls.indexOf('low-peak-claim.m3u8'));
  const peak = pickPeakHlsVariant(master, 'https://cdn.example.com/master.m3u8');
  assert.equal(peak?.url, 'https://cdn.example.com/real-4k-stream.m3u8');

  const multiSetMpd =
    '<MPD type="static"><Period>' +
    '<AdaptationSet mimeType="video/mp4" codecs="avc1.640028">' +
    '<SegmentTemplate initialization="init-avc-$RepresentationID$.m4s" media="seg-avc-$RepresentationID$-$Time$.m4s">' +
    '<SegmentTimeline><S t="100" d="4000"/></SegmentTimeline></SegmentTemplate>' +
    '<Representation id="v1080" width="1920" height="1080" bandwidth="5000000" />' +
    '</AdaptationSet>' +
    '<AdaptationSet mimeType="audio/mp4">' +
    '<SegmentTemplate initialization="ainit.m4s" media="aseg-$Number$.m4s" startNumber="1" />' +
    '<Representation id="a1" bandwidth="128000" />' +
    '</AdaptationSet>' +
    '<AdaptationSet mimeType="video/mp4" codecs="hvc1.1.6.L150.90">' +
    '<SegmentTemplate initialization="init-hevc-$RepresentationID$.m4s" media="seg-hevc-$RepresentationID$-$Time$.m4s">' +
    '<SegmentTimeline><S t="250" d="4000"/></SegmentTimeline></SegmentTemplate>' +
    '<Representation id="v2160" width="3840" height="2160" bandwidth="14000000" />' +
    '</AdaptationSet>' +
    '</Period></MPD>';

  const sortedMpd = sortMpdHighestFirst(multiSetMpd);
  assert.ok(
    sortedMpd.indexOf('id="v2160"') < sortedMpd.indexOf('id="v1080"'),
    '4K HEVC AdaptationSet must move ahead of 1080p AVC AdaptationSet'
  );
  assert.ok(
    sortedMpd.indexOf('id="a1"') > sortedMpd.indexOf('id="v2160"') &&
      sortedMpd.indexOf('id="a1"') < sortedMpd.indexOf('id="v1080"'),
    'audio AdaptationSet stays in its slot while video sets swap'
  );

  const primed = extractDashPrimeUrls(multiSetMpd, 'https://cdn.example.com/dash/movie.mpd');
  assert.deepEqual(primed, [
    'https://cdn.example.com/dash/init-hevc-v2160.m4s',
    'https://cdn.example.com/dash/seg-hevc-v2160-250.m4s',
    'https://cdn.example.com/dash/ainit.m4s',
    'https://cdn.example.com/dash/aseg-1.m4s'
  ]);
});

test('NuvioPluginService caches scraper results and accepts numeric quality values', async () => {
  let upstreamHits = 0;
  let scriptHits = 0;
  const srv = http.createServer((req, res) => {
    if (req.url === '/scraper.js') {
      scriptHits += 1;
      res.writeHead(200, { 'content-type': 'application/javascript' });
      res.end(`
        async function getStreams(tmdbId, mediaType) {
          const r = await fetch(${JSON.stringify(`http://127.0.0.1:${(srv.address() as { port: number }).port}/api/`)} + tmdbId);
          const j = await r.json();
          return j.streams;
        }
        module.exports = { getStreams };
      `);
      return;
    }
    if (req.url?.startsWith('/api/')) {
      upstreamHits += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        streams: [
          { name: 'Numeric UHD', url: 'https://cdn.example.com/movie.m3u8', quality: 2160, title: 'Movie Stream' }
        ]
      }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
  try {
    const svc = new NuvioPluginService();
    const scraper = { id: 'num-uhd', name: 'NumericUHD', url: `${origin}/scraper.js`, enabled: true, supportedTypes: ['movie'] };
    const first = await svc.runScraper(scraper, { tmdb: '693134', mediaType: 'movie', allowLoopback: true });
    assert.equal(first.length, 1);
    assert.equal(first[0].qualityHeight, 2160);
    assert.equal(first[0].qualityLabel, '4K');

    const [second, third] = await Promise.all([
      svc.runScraper(scraper, { tmdb: '693134', mediaType: 'movie', allowLoopback: true }),
      svc.runScraper(scraper, { tmdb: '693134', mediaType: 'movie', allowLoopback: true })
    ]);
    assert.equal(second.length, 1);
    assert.equal(third.length, 1);
    assert.equal(scriptHits, 1, 'scraper script should be cached');
    assert.equal(upstreamHits, 1, 'identical scraper query should hit 5-min TTL result cache');

    svc.clearCache();
    await svc.runScraper(scraper, { tmdb: '693134', mediaType: 'movie', allowLoopback: true });
    assert.equal(upstreamHits, 2, 'clearCache invalidates query cache');
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
  }
});
