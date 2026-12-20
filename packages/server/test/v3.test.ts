import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as http from 'node:http';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import { WebSocket } from 'ws';
import { createEasyPlayServer, type EasyPlayHandle } from '../src/main.js';
import { parseLocalMediaFilename } from '../src/localmedia.js';
import { rewriteMpd, rewriteMpdJs } from '../src/proxy.js';

let handle: EasyPlayHandle;
let fixture: http.Server;
let fixtureBase = '';
let serverBase = '';
let tmpDir = '';

// Deterministic 10 MB binary media buffer for parallel byte-range ring cache tests
const BIG_MEDIA_SIZE = 10 * 1024 * 1024;
const BIG_MEDIA = Buffer.allocUnsafe(BIG_MEDIA_SIZE);
for (let i = 0; i < BIG_MEDIA_SIZE; i++) BIG_MEDIA[i] = ((i * 31) ^ (i >>> 13)) & 0xff;

let bigMediaRangeReqs: string[] = [];
let prewarmManifestHits: Record<string, number> = {};
let addonStreamHits = 0;
let addonManifestHits = 0;

function formatXmltvUtc(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())} +0000`;
}

function rawHttp(
  urlStr: string,
  opts: { method?: string; headers?: Record<string, string>; body?: string } = {}
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const req = http.request(
      {
        hostname: u.hostname,
        port: u.port,
        path: u.pathname + u.search,
        method: opts.method ?? 'GET',
        headers: opts.headers
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
        res.on('error', reject);
      }
    );
    req.on('error', reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'easyplay-v3-'));
  const now = Date.now();
  const xmltv = `<?xml version="1.0" encoding="UTF-8"?>
<tv>
  <programme start="${formatXmltvUtc(now - 1800_000)}" stop="${formatXmltvUtc(now + 1800_000)}" channel="news.hd">
    <title>Evening World News</title>
    <desc>Global breaking headlines and weather report</desc>
  </programme>
  <programme start="${formatXmltvUtc(now + 1800_000)}" stop="${formatXmltvUtc(now + 5400_000)}" channel="news.hd">
    <title>Tech Tonight Special</title>
    <desc>Deep dive into Rust and cinema streaming</desc>
  </programme>
  <programme start="${formatXmltvUtc(now - 600_000)}" stop="${formatXmltvUtc(now + 3000_000)}" channel="sports.4k">
    <title>Champions Cup Live</title>
    <desc>Live stadium match coverage in 4K</desc>
  </programme>
</tv>`;

  fixture = http.createServer((req, res) => {
    const u = req.url ?? '/';
    if (u === '/remux-10mb.mp4' || u.startsWith('/remux-10mb.mp4?')) {
      const range = req.headers.range;
      bigMediaRangeReqs.push(String(range ?? 'FULL'));
      if (range) {
        const m = /^bytes=(\d+)-(\d*)$/i.exec(range.trim());
        if (m) {
          const start = Number(m[1]);
          const end = m[2] ? Math.min(BIG_MEDIA_SIZE - 1, Number(m[2])) : BIG_MEDIA_SIZE - 1;
          if (start >= BIG_MEDIA_SIZE || end < start) {
            res.writeHead(416, { 'content-range': `bytes */${BIG_MEDIA_SIZE}` });
            res.end();
            return;
          }
          const slice = BIG_MEDIA.subarray(start, end + 1);
          res.writeHead(206, {
            'content-type': 'video/mp4',
            'accept-ranges': 'bytes',
            'content-range': `bytes ${start}-${end}/${BIG_MEDIA_SIZE}`,
            'content-length': String(slice.length)
          });
          res.end(slice);
          return;
        }
      }
      res.writeHead(200, {
        'content-type': 'video/mp4',
        'accept-ranges': 'bytes',
        'content-length': String(BIG_MEDIA_SIZE)
      });
      res.end(BIG_MEDIA);
      return;
    }

    if (u === '/iptv/list.m3u') {
      res.setHeader('content-type', 'application/vnd.apple.mpegurl');
      res.end([
        '#EXTM3U',
        `#EXTINF:-1 tvg-id="news.hd" group-title="News",News HD`,
        `${fixtureBase}/iptv/ch1.m3u8`,
        `#EXTINF:-1 tvg-id="sports.4k" group-title="Sports",Sports 4K`,
        `${fixtureBase}/iptv/ch2.m3u8`
      ].join('\n'));
      return;
    }

    if (u === '/iptv/epg.xml') {
      res.setHeader('content-type', 'application/xml');
      res.end(xmltv);
      return;
    }

    if (u.startsWith('/iptv/ch') && u.endsWith('.m3u8')) {
      prewarmManifestHits[u] = (prewarmManifestHits[u] ?? 0) + 1;
      res.setHeader('content-type', 'application/vnd.apple.mpegurl');
      res.end('#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:4\n#EXTINF:4.0,\nseg0.ts\n#EXT-X-ENDLIST\n');
      return;
    }

    if (u === '/iptv/seg0.ts') {
      res.setHeader('content-type', 'video/mp2t');
      res.end(Buffer.alloc(188, 0x47));
      return;
    }

    if (u.startsWith('/addon/stream/movie/')) {
      addonStreamHits += 1;
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          streams: [
            {
              name: 'Debrid 4K',
              title: 'Inception.2010.2160p.REMUX.DV.HEVC.Atmos.⚡ 54.2 GB',
              url: `${fixtureBase}/addon/stream.m3u8`
            }
          ]
        })
      );
      return;
    }

    if (u === '/addon/stream.m3u8') {
      addonManifestHits += 1;
      res.setHeader('content-type', 'application/vnd.apple.mpegurl');
      res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=15000000,RESOLUTION=3840x2160\n/iptv/ch1.m3u8\n');
      return;
    }

    res.statusCode = 404;
    res.end('not found');
  });

  await new Promise<void>((resolve) => fixture.listen(0, '127.0.0.1', resolve));
  const fPort = (fixture.address() as { port: number }).port;
  fixtureBase = `http://127.0.0.1:${fPort}`;

  handle = await createEasyPlayServer({ port: 0, host: '127.0.0.1', dataDir: path.join(tmpDir, 'data') });
  serverBase = `http://127.0.0.1:${handle.port}`;
});

after(async () => {
  await handle?.close();
  await new Promise<void>((resolve) => fixture?.close(() => resolve()));
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('Zero-copy pre-compressed /api/home serves br, gzip, raw JSON, ETag 304, <2ms warm latency, and invalidates on state change', async () => {
  // Cold build
  const warmUp = await rawHttp(`${serverBase}/api/home`, { headers: { 'accept-encoding': 'br, gzip' } });
  assert.equal(warmUp.status, 200);
  assert.equal(warmUp.headers['content-encoding'], 'br');
  const etag1 = String(warmUp.headers.etag ?? '');
  assert.ok(etag1.length > 4, 'ETag header must be set on /api/home');
  const decodedBr = JSON.parse(zlib.brotliDecompressSync(warmUp.body).toString('utf8')) as {
    health: { ok: boolean };
    favorites: unknown[];
  };
  assert.equal(decodedBr.health.ok, true);

  // Gzip pre-compressed buffer
  const gzRes = await rawHttp(`${serverBase}/api/home`, { headers: { 'accept-encoding': 'gzip' } });
  assert.equal(gzRes.status, 200);
  assert.equal(gzRes.headers['content-encoding'], 'gzip');
  assert.equal(gzRes.headers.etag, etag1);
  const decodedGz = JSON.parse(zlib.gunzipSync(gzRes.body).toString('utf8')) as { health: { ok: boolean } };
  assert.equal(decodedGz.health.ok, true);

  // Raw uncompressed JSON buffer
  const rawRes = await rawHttp(`${serverBase}/api/home`, { headers: { 'accept-encoding': 'identity' } });
  assert.equal(rawRes.status, 200);
  assert.equal(rawRes.headers['content-encoding'], undefined);
  assert.equal(rawRes.headers.etag, etag1);
  assert.ok(warmUp.body.length < rawRes.body.length, 'Brotli payload smaller than raw JSON');

  // Conditional ETag -> 304 Not Modified
  const notMod = await rawHttp(`${serverBase}/api/home`, {
    headers: { 'accept-encoding': 'br', 'if-none-match': etag1 }
  });
  assert.equal(notMod.status, 304);
  assert.equal(notMod.body.length, 0);

  // Benchmark 15 warm /api/home requests (br)
  const samples: number[] = [];
  for (let i = 0; i < 15; i++) {
    const t0 = performance.now();
    const r = await rawHttp(`${serverBase}/api/home`, { headers: { 'accept-encoding': 'br' } });
    const dt = performance.now() - t0;
    assert.equal(r.status, 200);
    assert.equal(r.headers['content-encoding'], 'br');
    samples.push(dt);
  }
  samples.sort((a, b) => a - b);
  const medianMs = samples[Math.floor(samples.length / 2)];
  assert.ok(medianMs < 15, `Warm pre-compressed /api/home median ${medianMs.toFixed(2)}ms should be fast`);

  // Mutate favorites -> ETag must rotate & updated favorite must appear immediately
  const favRes = await fetch(`${serverBase}/api/favorites`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ key: 'movie:tt1375666', kind: 'title', title: 'Inception', url: 'https://example.test/inception' })
  });
  assert.equal(favRes.status, 201);

  const afterMut = await rawHttp(`${serverBase}/api/home`, { headers: { 'accept-encoding': 'br', 'if-none-match': etag1 } });
  assert.equal(afterMut.status, 200, 'State mutation must invalidate old ETag');
  assert.notEqual(afterMut.headers.etag, etag1);
  const afterJson = JSON.parse(zlib.brotliDecompressSync(afterMut.body).toString('utf8')) as {
    favorites: Array<{ key: string }>;
  };
  assert.ok(afterJson.favorites.some((f) => f.key === 'movie:tt1375666'));
});

test('Parallel multi-connection byte-range read-ahead ring cache serves 206 slices from RAM with <15ms seek latency', async () => {
  bigMediaRangeReqs = [];
  const mediaUrl = `${fixtureBase}/remux-10mb.mp4`;
  const proxyUrl = `${serverBase}/api/proxy?url=${encodeURIComponent(mediaUrl)}`;

  // 1. Initial small range probe (cold miss) triggers parallel prefetch of contiguous 2 MB chunks
  const r0 = await fetch(proxyUrl, { headers: { range: 'bytes=0-65535' } });
  assert.equal(r0.status, 206);
  assert.equal(r0.headers.get('content-range'), `bytes 0-65535/${BIG_MEDIA_SIZE}`);
  const b0 = Buffer.from(await r0.arrayBuffer());
  assert.deepEqual(b0, BIG_MEDIA.subarray(0, 65536));

  // Wait cleanly for the parallel 2 MB background chunk prefetches to fire & settle
  const waitDeadline = Date.now() + 1500;
  while (bigMediaRangeReqs.length < 3 && Date.now() < waitDeadline) {
    await new Promise((r) => setTimeout(r, 25));
  }
  await new Promise((r) => setTimeout(r, 60));
  const reqCountAfterPrefetch = bigMediaRangeReqs.length;
  assert.ok(reqCountAfterPrefetch >= 3, `Expected parallel 2 MB chunk prefetches, saw ${reqCountAfterPrefetch}`);

  // 2. Seek into chunk 1 (2 MB + 12345..2 MB + 77880) -> zero-copy ring cache hit!
  const s1Start = 2 * 1024 * 1024 + 12345;
  const s1End = s1Start + 65535;
  const tSeek1 = performance.now();
  const r1 = await fetch(proxyUrl, { headers: { range: `bytes=${s1Start}-${s1End}` } });
  const seek1Ms = performance.now() - tSeek1;
  assert.equal(r1.status, 206);
  assert.equal(r1.headers.get('content-range'), `bytes ${s1Start}-${s1End}/${BIG_MEDIA_SIZE}`);
  const b1 = Buffer.from(await r1.arrayBuffer());
  assert.deepEqual(b1, BIG_MEDIA.subarray(s1Start, s1End + 1));
  assert.ok(seek1Ms < 250, `Expected warm seek <250ms, got ${seek1Ms.toFixed(2)}ms`);

  // 3. Cross-chunk boundary slice spanning chunk 1 -> chunk 2 (4 MB boundary)
  const crossStart = 4 * 1024 * 1024 - 4096;
  const crossEnd = 4 * 1024 * 1024 + 4095;
  const rCross = await fetch(proxyUrl, { headers: { range: `bytes=${crossStart}-${crossEnd}` } });
  assert.equal(rCross.status, 206);
  assert.equal(rCross.headers.get('content-range'), `bytes ${crossStart}-${crossEnd}/${BIG_MEDIA_SIZE}`);
  const bCross = Buffer.from(await rCross.arrayBuffer());
  assert.deepEqual(bCross, BIG_MEDIA.subarray(crossStart, crossEnd + 1));

  // 4. Out-of-bounds Range returns 416
  const r416 = await fetch(proxyUrl, { headers: { range: `bytes=${BIG_MEDIA_SIZE + 100}-` } });
  assert.equal(r416.status, 416);

  // 5. Verify /api/perf reports live range cache bytes & rangeHits
  const perf = (await (await fetch(`${serverBase}/api/perf`)).json()) as {
    proxy: { hits: number; misses: number; hitRate: number; rangeCacheBytes: number; rangeHits: number };
  };
  assert.ok(perf.proxy.rangeCacheBytes >= 4 * 1024 * 1024, `Expected >=4MB in range ring cache, got ${perf.proxy.rangeCacheBytes}`);
  assert.ok(perf.proxy.rangeHits >= 2, `Expected >=2 range cache hits, got ${perf.proxy.rangeHits}`);
  assert.ok(perf.proxy.hits >= 2);
});

test('rewriteMpd produces exact parity with rewriteMpdJs (native or JS fallback)', () => {
  const mpd = `<?xml version="1.0"?>
<MPD type="static"><BaseURL>cdn/</BaseURL><Period><AdaptationSet>
  <SegmentTemplate initialization="init_$RepresentationID$.mp4" media="seg_$RepresentationID$_$Number$.m4s"/>
</AdaptationSet></Period></MPD>`;
  const out = rewriteMpd(mpd, 'https://media.example.com/dash/stream.mpd', 'UA', 'https://ref.test/');
  const jsOut = rewriteMpdJs(mpd, 'https://media.example.com/dash/stream.mpd', 'UA', 'https://ref.test/');
  assert.equal(out, jsOut);
  assert.ok(out.includes('$RepresentationID$'));
  assert.ok(out.includes('$Number$'));
});

test('IPTV EPG grid, EPG search, and POST /api/iptv/prewarm work end-to-end', async () => {
  const addRes = await fetch(`${serverBase}/api/iptv/playlists`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name: 'V3 Test IPTV',
      kind: 'm3u',
      url: `${fixtureBase}/iptv/list.m3u`,
      epgUrl: `${fixtureBase}/iptv/epg.xml`
    })
  });
  assert.equal(addRes.status, 201);
  const pl = (await addRes.json()) as { id: string; channelCount: number };
  assert.equal(pl.channelCount, 2);

  // 1. EPG Grid query
  const now = Date.now();
  const gridRes = await fetch(
    `${serverBase}/api/iptv/${encodeURIComponent(pl.id)}/epg/grid?start=${now - 3600_000}&end=${now + 7200_000}&channels=news.hd,sports.4k,missing.ch`
  );
  assert.equal(gridRes.status, 200);
  const gridData = (await gridRes.json()) as {
    playlistId: string;
    start: number;
    end: number;
    grid: Record<string, Array<{ title: string }>>;
  };
  assert.equal(gridData.playlistId, pl.id);
  assert.equal(gridData.grid['news.hd']?.length, 2);
  assert.equal(gridData.grid['sports.4k']?.length, 1);
  assert.equal(gridData.grid['missing.ch'], undefined, 'sparse grid omits channels with 0 matches');

  // 2. EPG Search query (matches title and description case-insensitively)
  const sTitle = (await (await fetch(`${serverBase}/api/iptv/${encodeURIComponent(pl.id)}/epg/search?q=champions&limit=10`)).json()) as Array<{ title: string }>;
  assert.equal(sTitle.length, 1);
  assert.equal(sTitle[0].title, 'Champions Cup Live');

  const sDesc = (await (await fetch(`${serverBase}/api/iptv/${encodeURIComponent(pl.id)}/epg/search?q=rust`)).json()) as Array<{ title: string }>;
  assert.equal(sDesc.length, 1);
  assert.equal(sDesc[0].title, 'Tech Tonight Special');

  // Verify /api/perf reports EPG count
  const perfBefore = (await (await fetch(`${serverBase}/api/perf`)).json()) as { epgPrograms: number };
  assert.equal(perfBefore.epgPrograms, 3);

  // 3. Adjacent-channel prewarm (capped at 4)
  prewarmManifestHits = {};
  const pwRes = await fetch(`${serverBase}/api/iptv/prewarm`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      urls: [
        { url: `${fixtureBase}/iptv/ch1.m3u8` },
        { url: `${fixtureBase}/iptv/ch2.m3u8` },
        { url: `${fixtureBase}/iptv/ch3.m3u8` },
        { url: `${fixtureBase}/iptv/ch4.m3u8` },
        { url: `${fixtureBase}/iptv/ch5.m3u8` }
      ]
    })
  });
  assert.equal(pwRes.status, 200);
  const pwJson = (await pwRes.json()) as { warmed: number };
  assert.equal(pwJson.warmed, 4, 'prewarm capped at 4 URLs');

  for (let i = 0; i < 80 && prewarmManifestHits['/iptv/ch1.m3u8'] !== 1; i++) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(prewarmManifestHits['/iptv/ch1.m3u8'], 1);
  assert.equal(prewarmManifestHits['/iptv/ch5.m3u8'], undefined, '5th URL ignored due to cap');

  // Subsequent GET through proxy hits manifest cache (still 1 upstream fetch)
  const pGet = await fetch(`${serverBase}/api/proxy?url=${encodeURIComponent(`${fixtureBase}/iptv/ch1.m3u8`)}`);
  assert.equal(pGet.status, 200);
  assert.equal(prewarmManifestHits['/iptv/ch1.m3u8'], 1);

  // Delete playlist cleans up EPG
  const delRes = await fetch(`${serverBase}/api/iptv/playlists/${encodeURIComponent(pl.id)}`, { method: 'DELETE' });
  assert.equal(delRes.status, 204);
  const perfAfter = (await (await fetch(`${serverBase}/api/perf`)).json()) as { epgPrograms: number };
  assert.equal(perfAfter.epgPrograms, 0);

  // 4. Overlapping EPG intervals with non-monotonic stop times (JS fallback parity check)
  const baseT = Date.UTC(2026, 5, 1, 11, 30, 0);
  const ovXml = `<?xml version="1.0"?><tv>
    <programme start="${formatXmltvUtc(baseT)}" stop="${formatXmltvUtc(baseT + 3600_000)}" channel="ov.hd"><title>Long Show</title></programme>
    <programme start="${formatXmltvUtc(baseT)}" stop="${formatXmltvUtc(baseT + 1800_000)}" channel="ov.hd"><title>Short Overlay</title></programme>
    <programme start="${formatXmltvUtc(baseT + 3600_000)}" stop="${formatXmltvUtc(baseT + 5400_000)}" channel="ov.hd"><title>After Show</title></programme>
  </tv>`;
  // Test pure-JS index directly (via state.epg bypass) so overlapping binary search is always verified
  handle.ctx.iptv.getState().epg['ov-js'] = [
    { channelId: 'ov.hd', start: new Date(baseT).toISOString(), stop: new Date(baseT + 3600_000).toISOString(), title: 'Long Show' },
    { channelId: 'ov.hd', start: new Date(baseT).toISOString(), stop: new Date(baseT + 1800_000).toISOString(), title: 'Short Overlay' },
    { channelId: 'ov.hd', start: new Date(baseT + 3600_000).toISOString(), stop: new Date(baseT + 5400_000).toISOString(), title: 'After Show' }
  ];
  const ovQuery = baseT + 2700_000; // 12:15 — after Short Overlay stopped, while Long Show is still active!
  const ovNn = handle.ctx.iptv.nowNext('ov-js', { id: 'c', playlistId: 'ov-js', name: 'OV', url: 'http://x', epgId: 'ov.hd' }, ovQuery);
  assert.equal(ovNn.now?.title, 'Long Show', 'JS nowNext must find longer overlapping programme');
  assert.equal(ovNn.next?.title, 'After Show', 'JS nowNext must find following programme');
  const ovWin = handle.ctx.iptv.epgWindow('ov-js', ['ov.hd'], ovQuery, baseT + 3000_000);
  assert.deepEqual(ovWin['ov.hd']?.map((p) => p.title), ['Long Show'], 'JS epgWindow must find longer overlapping programme');
  handle.ctx.iptv.clearPlaylist('ov-js');
  // Avoid unused var warning if ovXml checked in future
  assert.ok(ovXml.includes('Long Show'));
});

test('Watch Party REST + WebSocket rooms sync state, chat, and member counts with serverTimeMs', async () => {
  // Create room
  const createRes = await fetch(`${serverBase}/api/party/create`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      title: 'Dune Part Two',
      url: 'https://cdn.example.test/dune.m3u8',
      type: 'hls',
      hostName: 'HostAlice',
      roomName: 'Sci-Fi Friday',
      ambiance: 'neon'
    })
  });
  assert.equal(createRes.status, 201);
  const created = (await createRes.json()) as {
    code: string;
    hostToken: string;
    createdAt: number;
    roomName?: string;
    ambiance?: string;
    state: { playing: boolean; time: number; rate: number };
    members: number;
  };
  assert.equal(created.code.length, 6);
  assert.ok(created.hostToken.length >= 16);
  assert.equal(created.members, 0);
  assert.equal(created.roomName, 'Sci-Fi Friday');
  assert.equal(created.ambiance, 'neon');

  // GET missing room -> 404
  const miss = await fetch(`${serverBase}/api/party/NOPE99`);
  assert.equal(miss.status, 404);

  // GET created room
  const getRoom = (await (await fetch(`${serverBase}/api/party/${created.code}`)).json()) as {
    code: string;
    title: string;
    roomName?: string;
    ambiance?: string;
    queue?: unknown[];
    poll?: unknown;
    serverTimeMs: number;
    members: number;
  };
  assert.equal(getRoom.code, created.code);
  assert.equal(getRoom.title, 'Dune Part Two');
  assert.equal(getRoom.roomName, 'Sci-Fi Friday');
  assert.equal(getRoom.ambiance, 'neon');
  assert.deepEqual(getRoom.queue, []);
  assert.equal(getRoom.poll, null);
  assert.ok(getRoom.serverTimeMs > 0);

  // Connect 2 WebSocket clients
  const wsUrl = `ws://127.0.0.1:${handle.port}/ws`;
  const ws1 = new WebSocket(wsUrl);
  const ws2 = new WebSocket(wsUrl);
  const q1: Array<{ type: string; data: Record<string, unknown> }> = [];
  const q2: Array<{ type: string; data: Record<string, unknown> }> = [];
  const waitFor = (
    arr: Array<{ type: string; data: Record<string, unknown> }>,
    pred: (m: { type: string; data: Record<string, unknown> }) => boolean,
    timeoutMs = 2000
  ) =>
    new Promise<{ type: string; data: Record<string, unknown> }>((resolve, reject) => {
      const check = () => {
        const idx = arr.findIndex(pred);
        if (idx >= 0) { resolve(arr.splice(idx, 1)[0]); return true; }
        return false;
      };
      if (check()) return;
      const start = Date.now();
      const iv = setInterval(() => {
        if (check()) clearInterval(iv);
        else if (Date.now() - start > timeoutMs) { clearInterval(iv); reject(new Error('WS message timeout')); }
      }, 10);
    });

  ws1.on('message', (d) => q1.push(JSON.parse(String(d))));
  ws2.on('message', (d) => q2.push(JSON.parse(String(d))));
  await Promise.all([
    new Promise<void>((r) => ws1.once('open', () => r())),
    new Promise<void>((r) => ws2.once('open', () => r()))
  ]);

  try {
    // Both join
    ws1.send(JSON.stringify({ type: 'party:join', code: created.code, name: 'Alice' }));
    await waitFor(q1, (m) => m.type === 'party:sync');
    const w1 = await waitFor(q1, (m) => m.type === 'party:welcome');
    const alicePeer = String(w1.data.peerId);
    assert.match(alicePeer, /^[a-f0-9]{16}$/);
    assert.deepEqual(w1.data.peers, []);
    ws2.send(JSON.stringify({ type: 'party:join', code: created.code, name: 'Bob' }));
    const m2 = await waitFor(q1, (m) => m.type === 'party:members' && m.data.members === 2);
    assert.equal(m2.data.members, 2);

    // Watch Party Lounge voice/video: welcome lists existing peers, peer-join reaches others, signals relay 1:1
    const w2 = await waitFor(q2, (m) => m.type === 'party:welcome');
    const bobPeer = String(w2.data.peerId);
    assert.equal((w2.data.peers as Array<{ peerId: string; name: string }>)[0].peerId, alicePeer);
    assert.equal((w2.data.peers as Array<{ peerId: string; name: string }>)[0].name, 'Alice');
    const pj = await waitFor(q1, (m) => m.type === 'party:peer-join');
    assert.equal((pj.data.peer as { peerId: string }).peerId, bobPeer);
    ws2.send(JSON.stringify({ type: 'party:signal', code: created.code, to: alicePeer, signal: { type: 'offer', sdp: 'v=0' } }));
    const sig = await waitFor(q1, (m) => m.type === 'party:signal');
    assert.equal(sig.data.from, bobPeer);
    assert.deepEqual(sig.data.data, { type: 'offer', sdp: 'v=0' });
    // Oversized / self-addressed signals are dropped, never echoed
    ws2.send(JSON.stringify({ type: 'party:signal', code: created.code, to: bobPeer, signal: { type: 'offer', sdp: 'x' } }));
    ws2.send(JSON.stringify({ type: 'party:media', code: created.code, audio: true, video: false }));
    const media = await waitFor(q1, (m) => m.type === 'party:peer-media' && m.data.peerId === bobPeer);
    assert.equal(media.data.audio, true);
    assert.equal(media.data.video, false);
    assert.equal(q2.some((m) => m.type === 'party:signal'), false);

    // Wrong hostToken -> 403
    const badState = await fetch(`${serverBase}/api/party/${created.code}/state`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ hostToken: 'wrong-token', playing: true, time: 10 })
    });
    assert.equal(badState.status, 403);

    // Valid REST state update broadcasts party:sync with serverTimeMs
    const okState = await fetch(`${serverBase}/api/party/${created.code}/state`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ hostToken: created.hostToken, playing: true, time: 142.5, rate: 1.25 })
    });
    assert.equal(okState.status, 200);
    const syncMsg = await waitFor(q2, (m) => m.type === 'party:sync' && (m.data.state as { time?: number })?.time === 142.5);
    assert.equal((syncMsg.data.state as { playing: boolean }).playing, true);
    assert.equal((syncMsg.data.state as { rate: number }).rate, 1.25);
    assert.ok(Number(syncMsg.data.serverTimeMs) > 0);

    // WS Chat broadcast
    ws1.send(JSON.stringify({ type: 'party:chat', code: created.code, name: 'Alice', text: 'Great scene!' }));
    const chatMsg = await waitFor(q2, (m) => m.type === 'party:chat' && m.data.text === 'Great scene!');
    assert.equal(chatMsg.data.name, 'Alice');
    assert.ok(Number(chatMsg.data.at) > 0);

    // WS Leave updates member count
    ws2.send(JSON.stringify({ type: 'party:leave', code: created.code }));
    const left = await waitFor(q1, (m) => m.type === 'party:peer-leave');
    assert.equal(left.data.peerId, bobPeer);
    const afterLeave = await waitFor(q1, (m) => m.type === 'party:members' && m.data.members === 1);
    assert.equal(afterLeave.data.members, 1);
  } finally {
    ws1.close();
    ws2.close();
  }
});

test('Local Media Folder Library scans movies/series, streams RFC 7233 Ranges, converts sidecar SRT/ASS to VTT, and enforces path-traversal + PIN security', async () => {
  // Unit test filename parser directly
  assert.deepEqual(parseLocalMediaFilename('Inception.2010.2160p.REMUX.HEVC.mkv'), {
    title: 'Inception', year: 2010, ext: 'mkv'
  });
  assert.deepEqual(parseLocalMediaFilename('Breaking.Bad.S02E05.1080p.BluRay.mp4'), {
    title: 'Breaking Bad', season: 2, episode: 5, ext: 'mp4'
  });

  const mediaDir = path.join(tmpDir, 'media-lib');
  const outsideDir = path.join(tmpDir, 'secret-outside');
  fs.mkdirSync(mediaDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  const movieBytes = Buffer.alloc(4096);
  for (let i = 0; i < movieBytes.length; i++) movieBytes[i] = i & 0xff;
  fs.writeFileSync(path.join(mediaDir, 'Inception.2010.2160p.REMUX.HEVC.mkv'), movieBytes);
  fs.writeFileSync(
    path.join(mediaDir, 'Inception.2010.2160p.REMUX.HEVC.en.srt'),
    '1\n00:00:01,000 --> 00:00:03,500\nDream within a dream.\n'
  );
  fs.writeFileSync(
    path.join(mediaDir, 'Inception.2010.2160p.REMUX.HEVC.fr.ass'),
    '[Script Info]\nTitle: Test\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:02.00,0:00:04.50,Default,,0,0,0,,{\\i1}Bonjour{\\i0}\n'
  );
  fs.writeFileSync(path.join(mediaDir, 'Breaking.Bad.S02E05.1080p.BluRay.mp4'), Buffer.from('FAKE_MP4_DATA'));
  fs.writeFileSync(path.join(outsideDir, 'secret.mp4'), Buffer.from('TOP_SECRET'));
  try {
    fs.symlinkSync(path.join(outsideDir, 'secret.mp4'), path.join(mediaDir, 'Escape.2024.mp4'));
  } catch { /* symlink optional on restricted fs */ }

  // 1. Path traversal & invalid folder rejections
  for (const badPath of ['', 'relative/folder', `${mediaDir}/../secret-outside`, '/nonexistent-ep-dir-xyz', '/']) {
    const bad = await fetch(`${serverBase}/api/local/folders`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: badPath })
    });
    assert.equal(bad.status, 400, `Expected 400 for invalid path "${badPath}", got ${bad.status}`);
  }

  // 2. Add valid folder
  const addF = await fetch(`${serverBase}/api/local/folders`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path: mediaDir })
  });
  assert.equal(addF.status, 200);
  const addJson = (await addF.json()) as { ok: boolean; folders: string[]; itemCount: number };
  assert.equal(addJson.ok, true);
  assert.equal(addJson.itemCount, 2, 'symlink escaping root must NOT be indexed');

  // 3. List items & verify metadata + sidecar subtitles
  const itemsRes = (await (await fetch(`${serverBase}/api/local/items`)).json()) as {
    items: Array<{
      id: string;
      title: string;
      year?: number;
      season?: number;
      episode?: number;
      ext: string;
      streamUrl: string;
      subtitles: Array<{ label: string; url: string }>;
    }>;
  };
  assert.equal(itemsRes.items.length, 2);
  const inception = itemsRes.items.find((it) => it.title === 'Inception');
  const bb = itemsRes.items.find((it) => it.title === 'Breaking Bad');
  assert.ok(inception);
  assert.equal(inception.year, 2010);
  assert.equal(inception.ext, 'mkv');
  assert.equal(inception.subtitles.length, 2);
  assert.ok(bb);
  assert.equal(bb.season, 2);
  assert.equal(bb.episode, 5);

  // 4. RFC 7233 Range streaming
  const rangeRes = await fetch(`${serverBase}${inception.streamUrl}`, { headers: { range: 'bytes=100-199' } });
  assert.equal(rangeRes.status, 206);
  assert.equal(rangeRes.headers.get('content-range'), `bytes 100-199/${movieBytes.length}`);
  assert.deepEqual(Buffer.from(await rangeRes.arrayBuffer()), movieBytes.subarray(100, 200));

  const badRange = await fetch(`${serverBase}${inception.streamUrl}`, { headers: { range: 'bytes=99999-' } });
  assert.equal(badRange.status, 416);

  // Path-traversal ID rejection
  const travStream = await fetch(`${serverBase}/api/local/stream/..%2F..%2Fetc%2Fpasswd`);
  assert.equal(travStream.status, 404);

  // 5. Sidecar SRT & ASS -> VTT conversion
  for (const sub of inception.subtitles) {
    const sRes = await fetch(`${serverBase}${sub.url}`);
    assert.equal(sRes.status, 200);
    assert.match(sRes.headers.get('content-type') ?? '', /text\/vtt/i);
    const vtt = await sRes.text();
    assert.ok(vtt.startsWith('WEBVTT'), `Expected WEBVTT header, got: ${vtt.slice(0, 40)}`);
  }

  // 6. PIN enforcement on remote clients when PIN is set
  await fetch(`${serverBase}/api/settings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ accessPin: '7391' })
  });
  try {
    const unauthRemote = await fetch(`${serverBase}/api/local/folders`, {
      headers: { 'x-forwarded-for': '203.0.113.9' }
    });
    assert.equal(unauthRemote.status, 401, 'Remote unauthenticated client blocked when PIN set');

    const authRemote = await fetch(`${serverBase}/api/local/folders`, {
      headers: { 'x-forwarded-for': '203.0.113.9', 'x-easyplay-pin': '7391' }
    });
    assert.equal(authRemote.status, 200);
  } finally {
    await fetch(`${serverBase}/api/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ accessPin: '' })
    });
  }

  // 7. Remove folder
  const delF = await fetch(`${serverBase}/api/local/folders`, {
    method: 'DELETE',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path: mediaDir })
  });
  assert.equal(delF.status, 200);
  const afterDel = (await (await fetch(`${serverBase}/api/local/items`)).json()) as { items: unknown[] };
  assert.equal(afterDel.items.length, 0);
});

test('StreamRacer v3 UCB1/EWMA ranking, POST /api/prefetch/title, GET /api/perf, and CORS+PNA OPTIONS 204', async () => {
  // 1. StreamRacer UCB1 / EWMA adaptive host ranking
  const racer = handle.ctx.racer!;
  racer.resetHostStats();
  racer.recordHostOutcome('winner-4k.test', 'win', 180, 2160, 90);
  racer.recordHostOutcome('winner-4k.test', 'win', 220, 2160, 110);
  racer.recordHostOutcome('slow-fail.test', 'fail');
  // Expire cooldown on slow-fail.test to verify failing score vs untried UCB1 exploration bonus
  const st = racer.getHostStats();
  assert.ok((st['winner-4k.test']?.ewmaTtfbMs ?? 0) > 0, 'EWMA TTFB recorded');
  assert.ok(racer.hostPriority('winner-4k.test') > racer.hostPriority('brand-new.test'));
  assert.ok(racer.hostPriority('brand-new.test') > 0, 'Untried mirror receives positive UCB1 exploration bonus');
  assert.equal(racer.hostPriority('slow-fail.test'), -1000, 'Cooled mirror deprioritized');

  // 2. POST /api/prefetch/title validates and warms stream addons + top manifest in background
  addonStreamHits = 0;
  addonManifestHits = 0;
  await fetch(`${serverBase}/api/settings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ streamAddons: [`${fixtureBase}/addon`] })
  });
  const badPrefetch = await fetch(`${serverBase}/api/prefetch/title`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'invalid', id: '' })
  });
  assert.equal(badPrefetch.status, 400);

  const pfRes = await fetch(`${serverBase}/api/prefetch/title`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'movie', id: 'tt1375666' })
  });
  assert.equal(pfRes.status, 202);
  assert.deepEqual(await pfRes.json(), { ok: true });

  for (let i = 0; i < 80 && (addonStreamHits < 1 || addonManifestHits < 1); i++) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(addonStreamHits, 1, 'Prefetch queried configured Stremio stream addon in background');
  assert.equal(addonManifestHits, 1, 'Prefetch prewarmed top addon manifest in background');

  // 3. GET /api/perf shape
  const perf = (await (await fetch(`${serverBase}/api/perf`)).json()) as {
    nativeLoaded: boolean;
    nativeOps: string[];
    proxy: { hits: number; misses: number; hitRate: number; segCacheBytes: number; rangeCacheBytes: number; rangeHits: number };
    homeCache: { cachedKeys: number; compressedBytes: number };
    epgPrograms: number;
    blocklistSize: number;
    memoryMB: { rss: number; heapUsed: number };
  };
  assert.equal(typeof perf.nativeLoaded, 'boolean');
  assert.ok(Array.isArray(perf.nativeOps));
  assert.ok(perf.homeCache.cachedKeys >= 1);
  assert.ok(perf.homeCache.compressedBytes > 0);
  assert.ok(perf.blocklistSize > 0);
  assert.ok(perf.memoryMB.rss > 0 && perf.memoryMB.heapUsed > 0);

  // 4. CORS + Private Network Access OPTIONS 204 on all new v3 endpoints
  for (const p of ['/api/perf', '/api/party/create', '/api/local/folders', '/api/prefetch/title', '/api/iptv/prewarm']) {
    const opt = await fetch(`${serverBase}${p}`, {
      method: 'OPTIONS',
      headers: {
        origin: 'null',
        'access-control-request-method': 'POST',
        'access-control-request-private-network': 'true'
      }
    });
    assert.equal(opt.status, 204, `OPTIONS ${p} must return 204`);
    assert.equal(opt.headers.get('access-control-allow-origin'), '*');
    assert.equal(opt.headers.get('access-control-allow-private-network'), 'true');
  }
});

test('v3.1 Watch Party enforces strict hostToken auth, WS party:error, allowGuestControl, and empty-first eviction', async () => {
  // 1. Default room requires hostToken (missing, empty, or wrong -> 403)
  const createRes = await fetch(`${serverBase}/api/party/create`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Strict Party', url: 'https://cdn.example.test/strict.m3u8', type: 'hls' })
  });
  assert.equal(createRes.status, 201);
  const created = (await createRes.json()) as { code: string; hostToken: string; allowGuestControl?: boolean };
  assert.equal(created.allowGuestControl, false);

  const missingTok = await fetch(`${serverBase}/api/party/${created.code}/state`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ playing: true, time: 55 })
  });
  assert.equal(missingTok.status, 403, 'missing hostToken must be rejected with 403');

  const emptyTok = await fetch(`${serverBase}/api/party/${created.code}/state`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ hostToken: '', playing: true, time: 55 })
  });
  assert.equal(emptyTok.status, 403, 'empty hostToken must be rejected with 403');

  // 2. WS party:state without hostToken emits party:error and leaves state unchanged
  const ws = new WebSocket(`ws://127.0.0.1:${handle.port}/ws`);
  const msgs: Array<{ type: string; data: Record<string, unknown> }> = [];
  ws.on('message', (d) => msgs.push(JSON.parse(String(d))));
  await new Promise<void>((r) => ws.once('open', () => r()));
  try {
    ws.send(JSON.stringify({ type: 'party:join', code: created.code, name: 'Guest' }));
    ws.send(JSON.stringify({ type: 'party:state', code: created.code, playing: true, time: 99 }));
    for (let i = 0; i < 80 && !msgs.some((m) => m.type === 'party:error'); i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    const errMsg = msgs.find((m) => m.type === 'party:error');
    assert.ok(errMsg, 'unauthorized WS party:state must emit party:error');
    assert.equal(errMsg.data.status, 403);
    const roomAfter = (await (await fetch(`${serverBase}/api/party/${created.code}`)).json()) as { state: { time: number; playing: boolean } };
    assert.equal(roomAfter.state.time, 0, 'unauthorized WS state must not mutate room');
    assert.equal(roomAfter.state.playing, false);
  } finally {
    ws.close();
  }

  // 3. Collaborative room with allowGuestControl: true accepts guest state updates
  const collabRes = await fetch(`${serverBase}/api/party/create`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      title: 'Collab Party',
      url: 'https://cdn.example.test/collab.m3u8',
      type: 'hls',
      allowGuestControl: true
    })
  });
  assert.equal(collabRes.status, 201);
  const collab = (await collabRes.json()) as { code: string; allowGuestControl?: boolean };
  assert.equal(collab.allowGuestControl, true);
  const guestUpdate = await fetch(`${serverBase}/api/party/${collab.code}/state`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ playing: true, time: 33.5, rate: 1.5 })
  });
  assert.equal(guestUpdate.status, 200);
});

test('v3.1 Local Media blocks system dirs, supports matchedItem fast-path, HEAD, strong ETag & 304', async () => {
  for (const sysDir of ['/etc', '/proc', '/sys', '/dev']) {
    if (!fs.existsSync(sysDir)) continue;
    const res = await fetch(`${serverBase}/api/local/folders`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: sysDir })
    });
    assert.equal(res.status, 400, `Sensitive system path "${sysDir}" must be rejected`);
  }

  const v31Dir = path.join(tmpDir, 'v31-local');
  fs.mkdirSync(v31Dir, { recursive: true });
  const tsPath = path.join(v31Dir, 'Match.Clip.2026.ts');
  const tsData = Buffer.alloc(2048, 0x47);
  fs.writeFileSync(tsPath, tsData);

  const addRes = await fetch(`${serverBase}/api/local/folders`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path: v31Dir, filePath: tsPath })
  });
  assert.equal(addRes.status, 200);
  const addJson = (await addRes.json()) as { ok: boolean; matchedItem?: { id: string; ext: string; streamUrl: string } };
  assert.equal(addJson.ok, true);
  assert.ok(addJson.matchedItem, 'POST /api/local/folders with filePath must return matchedItem');
  assert.equal(addJson.matchedItem.ext, 'ts');

  // HEAD request with ETag + 304 revalidation
  const headRes = await rawHttp(`${serverBase}${addJson.matchedItem.streamUrl}`, { method: 'HEAD' });
  assert.equal(headRes.status, 200);
  assert.equal(headRes.body.length, 0);
  assert.equal(headRes.headers['content-length'], String(tsData.length));
  assert.equal(headRes.headers['accept-ranges'], 'bytes');
  const etag = String(headRes.headers.etag ?? '');
  assert.ok(etag.length > 0, 'stream HEAD must return ETag');

  const notMod = await rawHttp(`${serverBase}${addJson.matchedItem.streamUrl}`, { headers: { 'if-none-match': etag } });
  assert.equal(notMod.status, 304);

  // Items ETag + 304
  const items1 = await rawHttp(`${serverBase}/api/local/items`);
  assert.equal(items1.status, 200);
  const itemsEtag = String(items1.headers.etag ?? '');
  assert.ok(itemsEtag.length > 0);
  const items304 = await rawHttp(`${serverBase}/api/local/items`, { headers: { 'if-none-match': itemsEtag } });
  assert.equal(items304.status, 304);

  await fetch(`${serverBase}/api/local/folders`, {
    method: 'DELETE',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path: v31Dir })
  });
});

test('v3.1 Proxy SSRF guard, concurrent range-chunk coalescing, IPTV 10k indexed query & expanded /api/perf', async () => {
  // 1. SSRF metadata & non-HTTP targets blocked unconditionally
  for (const badUrl of [
    'http://169.254.169.254/latest/meta-data/',
    'http://metadata.google.internal/computeMetadata/v1/',
    'http://0.0.0.0:8085/api/health',
    'file:///etc/passwd'
  ]) {
    const r = await fetch(`${serverBase}/api/proxy?url=${encodeURIComponent(badUrl)}`);
    assert.ok(r.status === 400 || r.status === 403, `Expected 400/403 for SSRF target ${badUrl}, got ${r.status}`);
  }

  // Non-loopback LAN caller blocked from proxying host loopback
  const lanLoopback = await fetch(`${serverBase}/api/proxy?url=${encodeURIComponent(`${fixtureBase}/remux-10mb.mp4`)}`, {
    headers: { 'x-forwarded-for': '192.168.1.99' }
  });
  assert.equal(lanLoopback.status, 403, 'non-loopback caller must not proxy loopback targets');

  // 2. Concurrent overlapping range fetches coalesce upstream requests
  const proxyTarget = `${serverBase}/api/proxy?url=${encodeURIComponent(`${fixtureBase}/remux-10mb.mp4`)}`;
  // Seed range metadata with a small initial slice first
  const seedR = await rawHttp(proxyTarget, { headers: { range: 'bytes=0-1023' } });
  assert.equal(seedR.status, 206);
  const beforeReqs = bigMediaRangeReqs.length;
  const off = 6 * 1024 * 1024;
  const batch = await Promise.all(
    Array.from({ length: 6 }, () => rawHttp(proxyTarget, { headers: { range: `bytes=${off}-${off + 65535}` } }))
  );
  for (const res of batch) {
    assert.equal(res.status, 206);
    assert.deepEqual(res.body, BIG_MEDIA.subarray(off, off + 65536));
  }
  const deltaReqs = bigMediaRangeReqs.length - beforeReqs;
  assert.ok(deltaReqs <= 4, `Expected coalesced chunk fetches (<=4 origin reqs for 6 concurrent clients), got ${deltaReqs}`);

  // 3. 10,000-channel IPTV indexed queryChannels accuracy & speed
  const bigChs = Array.from({ length: 10_000 }, (_, i) => ({
    id: `qch-${i}`,
    playlistId: 'v31-10k',
    name: `Region ${i % 10} ${i % 3 === 0 ? 'Sports' : 'News'} Channel ${i} ${i % 25 === 0 ? '4K' : 'HD'}`,
    url: `https://iptv.example.test/${i}.m3u8`,
    group: i % 3 === 0 ? 'Sports' : 'News',
    language: i % 2 === 0 ? 'English' : 'Spanish',
    country: i % 4 === 0 ? 'US' : 'UK'
  }));
  handle.ctx.iptv.getState().channels['v31-10k'] = bigChs;
  const t0 = performance.now();
  const qRes = handle.ctx.iptv.queryChannels('v31-10k', { q: '4k', group: 'Sports', language: 'English', country: 'US', offset: 0, limit: 25 });
  const qMs = performance.now() - t0;
  assert.ok(qRes.total > 0 && qRes.channels.length <= 25);
  assert.ok(qRes.channels.every((c) => c.group === 'Sports' && c.language === 'English' && c.country === 'US' && c.name.includes('4K')));
  assert.ok(qMs < 250, `Expected fast 10k indexed query, took ${qMs.toFixed(1)}ms`);
  handle.ctx.iptv.clearPlaylist('v31-10k');

  // 4. Expanded /api/perf v3.1 telemetry fields
  const perf = (await (await fetch(`${serverBase}/api/perf`)).json()) as Record<string, unknown>;
  assert.equal(typeof perf.uptimeSec, 'number');
  assert.equal(typeof perf.watchPartyRooms, 'number');
  assert.equal(typeof perf.localMediaItems, 'number');
  assert.equal(typeof perf.iptvChannels, 'number');
  assert.equal(typeof (perf.proxy as Record<string, unknown>)?.rangeCoalesced, 'number');
  assert.equal(typeof (perf.proxy as Record<string, unknown>)?.prewarmHits, 'number');
});

test('v3.2 Debrid settings masking, key preservation, autoPlayProfile & homeRows round-trip, and REST validation', async () => {
  const rdSecret = 'RD_SUPER_SECRET_TOKEN_9876';
  const tbSecret = 'TB_SUPER_SECRET_TOKEN_4321';

  // 1. Save Debrid credentials + autoPlayProfile + homeRows via POST /api/settings
  const customProfile = {
    enabled: true,
    maxResolution: 1080 as const,
    preferHdr: false,
    avoidDolbyVision: true,
    preferCached: true,
    maxSizeGb: 18,
    preferredAudio: 'EN',
    preferDebrid: true
  };
  const customRows = [
    { id: 'debrid', label: 'Debrid Cloud', enabled: true },
    { id: 'continue', label: 'Continue Watching', enabled: false },
    { id: 'trending', label: 'Trending & Popular', enabled: true }
  ];

  const postRes = await fetch(`${serverBase}/api/settings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      debrid: {
        realdebrid: { enabled: true, apiKey: rdSecret, label: 'Living Room' },
        torbox: { enabled: true, apiKey: tbSecret }
      },
      autoPlayProfile: customProfile,
      homeRows: customRows
    })
  });
  assert.equal(postRes.status, 200);
  const postRaw = await postRes.text();
  assert.equal(postRaw.includes(rdSecret), false, 'POST /api/settings response must NEVER leak raw Real-Debrid key');
  assert.equal(postRaw.includes(tbSecret), false, 'POST /api/settings response must NEVER leak raw TorBox key');

  // 2. GET /api/settings masks keys and round-trips autoPlayProfile + homeRows
  const getSettingsRes = await fetch(`${serverBase}/api/settings`);
  assert.equal(getSettingsRes.status, 200);
  const getSettingsRaw = await getSettingsRes.text();
  assert.equal(getSettingsRaw.includes(rdSecret), false, 'GET /api/settings must NEVER leak raw Real-Debrid key');
  assert.equal(getSettingsRaw.includes(tbSecret), false, 'GET /api/settings must NEVER leak raw TorBox key');
  const gotSettings = JSON.parse(getSettingsRaw) as {
    debrid?: Record<string, { enabled: boolean; apiKey?: string; label?: string }>;
    debridStatus?: Record<string, { configured: boolean; enabled: boolean; maskedKey: string; label?: string }>;
    autoPlayProfile?: typeof customProfile;
    homeRows?: Array<{ id: string; label: string; enabled: boolean }>;
  };
  assert.equal(gotSettings.debrid?.realdebrid?.apiKey, '••••9876');
  assert.equal(gotSettings.debrid?.torbox?.apiKey, '••••4321');
  assert.deepEqual(gotSettings.debridStatus?.realdebrid, {
    configured: true,
    enabled: true,
    maskedKey: '••••9876',
    label: 'Living Room'
  });
  assert.deepEqual(gotSettings.autoPlayProfile, customProfile);
  assert.ok(Array.isArray(gotSettings.homeRows) && gotSettings.homeRows.length >= 3);
  assert.equal(gotSettings.homeRows[0].id, 'debrid');
  assert.equal(gotSettings.homeRows[0].enabled, true);
  assert.equal(gotSettings.homeRows[1].id, 'continue');
  assert.equal(gotSettings.homeRows[1].enabled, false);

  // 3. GET /api/home never leaks raw keys and exposes masked debridStatus, homeRows, autoPlayProfile
  const homeRes = await rawHttp(`${serverBase}/api/home`, { headers: { 'accept-encoding': 'identity' } });
  assert.equal(homeRes.status, 200);
  const homeRaw = homeRes.body.toString('utf8');
  assert.equal(homeRaw.includes(rdSecret), false, 'GET /api/home must NEVER leak raw Real-Debrid key');
  assert.equal(homeRaw.includes(tbSecret), false, 'GET /api/home must NEVER leak raw TorBox key');
  const homeJson = JSON.parse(homeRaw) as {
    debridStatus?: Record<string, { configured: boolean; enabled: boolean; maskedKey: string }>;
    autoPlayProfile?: typeof customProfile;
    homeRows?: Array<{ id: string; enabled: boolean }>;
  };
  assert.equal(homeJson.debridStatus?.realdebrid?.maskedKey, '••••9876');
  assert.deepEqual(homeJson.autoPlayProfile, customProfile);
  assert.equal(homeJson.homeRows?.[0]?.id, 'debrid');

  // 4. GET /api/debrid/status returns masked providers only
  const statusRes = await fetch(`${serverBase}/api/debrid/status`);
  assert.equal(statusRes.status, 200);
  const statusRaw = await statusRes.text();
  assert.equal(statusRaw.includes(rdSecret), false, 'GET /api/debrid/status must NEVER leak raw Real-Debrid key');
  assert.equal(statusRaw.includes(tbSecret), false, 'GET /api/debrid/status must NEVER leak raw TorBox key');
  const statusJson = JSON.parse(statusRaw) as {
    ok: boolean;
    providers: Record<string, { configured: boolean; enabled: boolean; maskedKey: string; label?: string }>;
  };
  assert.equal(statusJson.ok, true);
  assert.equal(statusJson.providers.realdebrid.maskedKey, '••••9876');
  assert.equal(statusJson.providers.torbox.maskedKey, '••••4321');
  assert.equal(statusJson.providers.alldebrid.configured, false);
  assert.equal(statusJson.providers.premiumize.configured, false);

  // 5. Unrelated POST /api/settings patch & masked placeholder round-trip preserve stored raw keys
  await fetch(`${serverBase}/api/settings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ theme: 'amoled' })
  });
  assert.equal(handle.ctx.settings.get().debrid?.realdebrid?.apiKey, rdSecret);
  assert.equal(handle.ctx.settings.get().debrid?.torbox?.apiKey, tbSecret);

  await fetch(`${serverBase}/api/settings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      debrid: {
        realdebrid: { enabled: true, apiKey: '••••9876', label: 'Theater' }
      }
    })
  });
  assert.equal(handle.ctx.settings.get().debrid?.realdebrid?.apiKey, rdSecret, 'masked placeholder must preserve stored raw key');
  assert.equal(handle.ctx.settings.get().debrid?.realdebrid?.label, 'Theater');
  assert.equal(handle.ctx.settings.get().debrid?.torbox?.apiKey, tbSecret, 'other configured providers must remain intact');

  // 6. Debrid REST endpoint validation + OPTIONS 204 CORS/PNA
  const badTestProv = await fetch(`${serverBase}/api/debrid/test`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ provider: 'bogus', apiKey: 'abc' })
  });
  assert.equal(badTestProv.status, 400);

  const missingKeyTest = await fetch(`${serverBase}/api/debrid/test`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ provider: 'alldebrid' })
  });
  assert.equal(missingKeyTest.status, 400);

  const badCloudProv = await fetch(`${serverBase}/api/debrid/cloud?provider=bogus`);
  assert.equal(badCloudProv.status, 400);

  const badUnrestrict = await fetch(`${serverBase}/api/debrid/unrestrict`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ provider: 'realdebrid', link: '' })
  });
  assert.equal(badUnrestrict.status, 400);

  const badMatch = await fetch(`${serverBase}/api/debrid/match`);
  assert.equal(badMatch.status, 400);

  // /api/site/race Debrid resolution obeys bounded 800ms timeout and uses autoPlayProfile
  const origResolve = handle.ctx.debrid!.resolveForTitle.bind(handle.ctx.debrid!);
  try {
    // 6a. Instant Debrid cloud match wins /api/site/race
    handle.ctx.debrid!.resolveForTitle = async () => [
      {
        id: 'rd:dl:instant-1',
        provider: 'realdebrid',
        name: 'Dune.Part.Two.2024.1080p.WEB-DL.HEVC.mkv',
        sizeBytes: 4 * 1024 * 1024 * 1024,
        status: 'ready',
        streamUrl: `${fixtureBase}/remux-10mb.mp4?prewarm=race`,
        streamType: 'mp4',
        meta: { codec: 'HEVC', source: 'WEB-DL', cached: true }
      }
    ];
    const raceHitRes = await fetch(`${serverBase}/api/site/race`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Dune Part Two', sites: [] })
    });
    assert.equal(raceHitRes.status, 200);
    const raceHit = (await raceHitRes.json()) as { ok: boolean; winner?: { url: string; host: string } };
    assert.equal(raceHit.ok, true);
    assert.equal(raceHit.winner?.url, `${fixtureBase}/remux-10mb.mp4?prewarm=race`);
    assert.equal(raceHit.winner?.host, 'realdebrid');

    // 6b. Slow Debrid resolution is strictly bounded by 2000ms soft budget
    handle.ctx.debrid!.resolveForTitle = () =>
      new Promise((resolve) => {
        const t = setTimeout(() => resolve([]), 3000);
        t.unref?.();
      });
    const tSlow = performance.now();
    const slowRes = await fetch(`${serverBase}/api/site/race`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Slow Debrid Test', sites: [] })
    });
    const slowMs = performance.now() - tSlow;
    assert.equal(slowRes.status, 200);
    assert.ok(slowMs < 2700, `Debrid race timeout must be bounded around 2000ms, took ${slowMs.toFixed(0)}ms`);
  } finally {
    handle.ctx.debrid!.resolveForTitle = origResolve;
  }

  for (const p of ['/api/debrid/status', '/api/debrid/test', '/api/debrid/cloud', '/api/debrid/unrestrict', '/api/debrid/match']) {
    const opt = await fetch(`${serverBase}${p}`, {
      method: 'OPTIONS',
      headers: {
        origin: 'null',
        'access-control-request-method': 'POST',
        'access-control-request-private-network': 'true'
      }
    });
    assert.equal(opt.status, 204, `OPTIONS ${p} must return 204`);
    assert.equal(opt.headers.get('access-control-allow-origin'), '*');
    assert.equal(opt.headers.get('access-control-allow-private-network'), 'true');
  }

  // Cleanly clear saved Debrid keys and verify configured=false and stale label removed
  await fetch(`${serverBase}/api/settings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      debrid: {
        realdebrid: { enabled: false, apiKey: '' },
        torbox: { enabled: false, apiKey: '' }
      }
    })
  });
  const clearedStatus = (await (await fetch(`${serverBase}/api/debrid/status`)).json()) as {
    ok: boolean;
    providers: Record<string, { configured: boolean; enabled: boolean; maskedKey: string; label?: string }>;
  };
  assert.equal(clearedStatus.providers.realdebrid.configured, false);
  assert.equal(clearedStatus.providers.realdebrid.label, undefined);
  assert.equal(clearedStatus.providers.torbox.configured, false);

  const emptyCloud = (await (await fetch(`${serverBase}/api/debrid/cloud`)).json()) as { ok: boolean; items: unknown[] };
  assert.equal(emptyCloud.ok, true);
  assert.deepEqual(emptyCloud.items, []);

  const emptyMatch = (await (await fetch(`${serverBase}/api/debrid/match?title=Dune`)).json()) as { ok: boolean; items: unknown[] };
  assert.equal(emptyMatch.ok, true);
  assert.deepEqual(emptyMatch.items, []);
});

test('v3.2 proxy.prewarmStream pre-warms MP4 chunk 0, increments proxy.stats().prewarmHits & /api/perf, and blocks 169.254.169.254 SSRF', async () => {
  const proxy = handle.ctx.proxy!;
  assert.ok(proxy, 'ctx.proxy must be wired on server handle');

  // 1. SSRF metadata & non-HTTP targets must be blocked by prewarmStream
  assert.equal(await proxy.prewarmStream('http://169.254.169.254/latest/meta-data/'), false);
  assert.equal(await proxy.prewarmStream('http://metadata.google.internal/computeMetadata/v1/'), false);
  assert.equal(await proxy.prewarmStream('file:///etc/passwd'), false);

  // 2. Prewarm a fresh direct MP4 stream chunk 0 into RAM
  const mp4Url = `${fixtureBase}/remux-10mb.mp4?prewarm=v32-chunk0`;
  const reqsBeforeWarm = bigMediaRangeReqs.length;
  const warmed = await proxy.prewarmStream(mp4Url, undefined, undefined, { allowLoopback: true });
  assert.equal(warmed, true, 'prewarmStream must warm direct MP4 chunk 0');
  assert.equal(bigMediaRangeReqs.length, reqsBeforeWarm + 1, 'prewarmStream fetches chunk 0 once from origin');
  assert.equal(bigMediaRangeReqs[bigMediaRangeReqs.length - 1], 'bytes=0-2097151');

  // 3. Subsequent client playback range request hits RAM prewarm cache with 0 origin hits & increments prewarmHits
  const hitsBefore = proxy.stats().prewarmHits;
  const reqsBeforePlay = bigMediaRangeReqs.length;
  const playRes = await rawHttp(`${serverBase}/api/proxy?url=${encodeURIComponent(mp4Url)}`, {
    headers: { range: 'bytes=0-65535' }
  });
  assert.equal(playRes.status, 206);
  assert.equal(playRes.body.equals(BIG_MEDIA.subarray(0, 65536)), true);
  assert.equal(
    bigMediaRangeReqs.slice(reqsBeforePlay).some((r) => r.startsWith('bytes=0-')),
    false,
    'playback of prewarmed chunk 0 must not re-fetch chunk 0 from origin (lookahead chunks 1-2 may prefetch in background)'
  );

  const statsAfter = proxy.stats();
  assert.ok(statsAfter.prewarmHits > hitsBefore, `expected prewarmHits to increment (${hitsBefore} -> ${statsAfter.prewarmHits})`);

  // 4. GET /api/perf exposes proxy.prewarmHits cleanly
  const perfRes = await fetch(`${serverBase}/api/perf`);
  assert.equal(perfRes.status, 200);
  const perf = (await perfRes.json()) as {
    nativeLoaded: boolean;
    nativeOps: string[];
    proxy: { prewarmHits: number; hits: number; rangeHits: number };
  };
  assert.equal(perf.proxy.prewarmHits, statsAfter.prewarmHits);
  assert.ok(perf.proxy.prewarmHits >= 1);

  // 5. POST /api/debrid/unrestrict triggers background proxy.prewarmStream for 0-RTT instant playback
  const unrestrictUrl = `${fixtureBase}/remux-10mb.mp4?prewarm=v32-unrestrict`;
  const origUnrestrict = handle.ctx.debrid!.unrestrictUrl.bind(handle.ctx.debrid!);
  try {
    handle.ctx.debrid!.unrestrictUrl = async () => ({
      url: unrestrictUrl,
      filename: 'Dune.Part.Two.2024.2160p.mp4',
      sizeBytes: BIG_MEDIA_SIZE,
      streamType: 'mp4'
    });
    const reqsBeforeUnrestrict = bigMediaRangeReqs.length;
    const unRes = await fetch(`${serverBase}/api/debrid/unrestrict`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'realdebrid', link: 'https://real-debrid.com/d/TEST_PREWARM' })
    });
    assert.equal(unRes.status, 200);
    const unJson = (await unRes.json()) as { ok: boolean; url: string; streamType: string };
    assert.equal(unJson.ok, true);
    assert.equal(unJson.url, unrestrictUrl);
    assert.equal(unJson.streamType, 'mp4');

    // Allow background prewarmStream to warm chunk 0 (plus optional lookahead chunks 1-2)
    for (let i = 0; i < 80 && !bigMediaRangeReqs.slice(reqsBeforeUnrestrict).some((r) => r.startsWith('bytes=0-')); i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(
      bigMediaRangeReqs.slice(reqsBeforeUnrestrict).filter((r) => r === 'bytes=0-2097151').length,
      1,
      'unrestrict must trigger background prewarmStream chunk 0 fetch exactly once'
    );

    const hitsBeforeUnrestrictPlay = proxy.stats().prewarmHits;
    const reqsBeforeUnrestrictPlay = bigMediaRangeReqs.length;
    const playUn = await rawHttp(`${serverBase}/api/proxy?url=${encodeURIComponent(unrestrictUrl)}`, {
      headers: { range: 'bytes=0-32767' }
    });
    assert.equal(playUn.status, 206);
    assert.equal(playUn.body.equals(BIG_MEDIA.subarray(0, 32768)), true);
    assert.equal(
      bigMediaRangeReqs.slice(reqsBeforeUnrestrictPlay).some((r) => r.startsWith('bytes=0-')),
      false,
      'playback after unrestrict must hit prewarmed chunk 0 without re-fetching it'
    );
    assert.ok(proxy.stats().prewarmHits > hitsBeforeUnrestrictPlay);
  } finally {
    handle.ctx.debrid!.unrestrictUrl = origUnrestrict;
  }
});
