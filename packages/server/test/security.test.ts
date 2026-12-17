import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as http from 'node:http';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import { MockAgent } from 'undici';
import { WebSocket } from 'ws';
import { createEasyPlayServer, isAllowedWsUpgradeOrigin, type EasyPlayHandle } from '../src/main.js';
import { NuvioPluginService } from '../src/nuvio-plugins.js';
import { parseMiniHtml, queryMiniHtml } from '../src/nuvio-html.js';
import { readStreamBounded, streamRequest, validateProxyUrl, createDirectDispatcher, createLogger } from '../src/util.js';
import { getSharedSafeDispatcher, isDirectLoopbackRequest, parseLoopbackHostHeader } from '../src/ssrf.js';
import {
  extractDashPrimeUrls,
  pickDefaultHlsAudioUrl,
  proxyHandler,
  rewriteMpdJs
} from '../src/proxy.js';
import { unpackSegIfPng } from '../src/proxy/upstream.js';
import { WatchPartyManager, isValidPartyUrl } from '../src/watchparty.js';
import { ClientRegistry } from '../src/clients.js';
import { castToDevice } from '../src/cast.js';
import { LocalMediaService } from '../src/localmedia.js';
import { JsonStore } from '../src/storage.js';

let fixtureServer: http.Server;
let fixturePort = 0;
let tmpDir = '';
let handle: EasyPlayHandle;

let stalledReqClosed = false;
let secretSsrfHits = 0;
let nuvioAbortStarted = false;
let nuvioAbortClosed = false;

before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'easyplay-sec-test-'));

  fixtureServer = http.createServer((req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');

    if (reqUrl.pathname === '/nuvio/rce-payloads.js') {
      res.setHeader('content-type', 'application/javascript');
      res.end(`
        import CryptoJS from 'crypto-js';
        import cheerio from 'cheerio';

        export default async function getStreams(tmdbId, mediaType) {
          const derived = CryptoJS.PBKDF2('secret-pass', 'salt-1', { iterations: 1.5, keySize: 4 }).toString();
          const clamped = CryptoJS.PBKDF2('secret-pass', 'salt-1', { iterations: -9, keySize: 9999 }).toString();

          const $ = cheerio.load('<div id="out">&#99999999;&#x110000;ok-entity</div>');
          const htmlText = $('#out').text();

          let symbolThrewVmTypeError = false;
          let vmErrorIsolated = false;
          try {
            setTimeout(() => {}, Symbol('bad'));
          } catch (err) {
            symbolThrewVmTypeError = err instanceof TypeError;
            try {
              const fn = err.constructor.constructor('return typeof process');
              vmErrorIsolated = fn() === 'undefined';
            } catch {
              vmErrorIsolated = true;
            }
          }

          let canceledFired = false;
          const tId = setTimeout(() => { canceledFired = true; }, 20);
          clearTimeout(tId);
          await new Promise((r) => setTimeout(r, 45));

          return [{
            name: 'RCE-Check',
            title: derived.slice(0, 8) + '|' + clamped.slice(0, 8) + '|' + htmlText + '|' + symbolThrewVmTypeError + '|' + vmErrorIsolated + '|' + canceledFired,
            url: 'https://cdn.example.invalid/video.mp4'
          }];
        }
      `);
      return;
    }

    if (reqUrl.pathname === '/nuvio/axios-check.js') {
      const base = `http://127.0.0.1:${fixturePort}`;
      res.setHeader('content-type', 'application/javascript');
      res.end(`
        const axios = require('axios');
        module.exports = async function() {
          const ok404 = await axios.get('${base}/status-404', { validateStatus: (s) => s === 404 });
          let errStatus = 0;
          let errIsolated = false;
          try {
            await axios.get('${base}/status-404');
          } catch (err) {
            errStatus = err && err.response ? err.response.status : 0;
            try {
              errIsolated = err.constructor.constructor('return typeof process')() === 'undefined';
            } catch {
              errIsolated = true;
            }
          }
          const abRes = await axios.get('${base}/bin-bytes', { responseType: 'arraybuffer' });
          const bytes = new Uint8Array(abRes.data);
          return [{
            name: 'Axios-Check',
            title: ok404.status + '|' + errStatus + '|' + errIsolated + '|' + (abRes.data instanceof ArrayBuffer) + '|' + Array.from(bytes).join(','),
            url: 'https://cdn.example.invalid/axios.mp4'
          }];
        };
      `);
      return;
    }

    if (reqUrl.pathname === '/nuvio/abort-hang.js') {
      const base = `http://127.0.0.1:${fixturePort}`;
      res.setHeader('content-type', 'application/javascript');
      res.end(`
        module.exports = async function() {
          await fetch('${base}/hang-nuvio');
          return [];
        };
      `);
      return;
    }

    if (reqUrl.pathname === '/status-404') {
      res.statusCode = 404;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ missing: true }));
      return;
    }

    if (reqUrl.pathname === '/bin-bytes') {
      res.setHeader('content-type', 'application/octet-stream');
      res.end(Buffer.from([0xde, 0xad, 0xbe, 0xef]));
      return;
    }

    if (reqUrl.pathname === '/hang-nuvio') {
      nuvioAbortStarted = true;
      req.once('close', () => { nuvioAbortClosed = true; });
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.write('pending');
      return;
    }

    if (reqUrl.pathname === '/stalled-body') {
      req.once('close', () => { stalledReqClosed = true; });
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.write('first-bytes');
      return;
    }

    if (reqUrl.pathname === '/secret-internal.ts') {
      secretSsrfHits += 1;
      res.statusCode = 200;
      res.end(Buffer.from([0x47, 0x40, 0x00, 0x10]));
      return;
    }

    if (reqUrl.pathname === '/catalog/manifest.json') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({
        id: 'sec.test.addon',
        name: 'Sec Catalog',
        version: '1.0.0',
        resources: ['catalog', 'meta'],
        types: ['movie'],
        catalogs: [{ type: 'movie', id: 'top', name: 'Top' }]
      }));
      return;
    }

    if (reqUrl.pathname === '/catalog/movie/top.json') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({
        metas: [{ id: 'tt0816692', type: 'movie', name: 'Sec Movie', releaseInfo: '2024' }]
      }));
      return;
    }

    res.statusCode = 404;
    res.end('not found');
  });

  await new Promise<void>((resolve) => {
    fixtureServer.listen(0, '127.0.0.1', () => {
      fixturePort = (fixtureServer.address() as { port: number }).port;
      resolve();
    });
  });

  handle = await createEasyPlayServer({
    host: '127.0.0.1',
    port: 0,
    dataDir: path.join(tmpDir, 'server-data'),
    skipSiteWarmup: true
  });
});

after(async () => {
  await handle.close();
  await new Promise<void>((resolve) => fixtureServer.close(() => resolve()));
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('Nuvio VM RCE payloads: PBKDF2 float/clamp, decodeEntities >0x10FFFF, delay(Symbol()), axios & export default async', async () => {
  const resBadEntities = parseMiniHtml('<p>&#99999999;&#x110000;&#65;</p>');
  assert.equal(resBadEntities.children[0]?.children[0]?.text, '&#99999999;&#x110000;A');
  assert.equal(queryMiniHtml('<p>&#99999999;</p>', 'p')[0]?.text.trim(), '&#99999999;');

  const svc = new NuvioPluginService({ timeoutMs: 3000, dispatcher: createDirectDispatcher({ allowLoopback: true, allowPrivate: true }) });
  const rceStreams = await svc.runScraper(
    { id: 'rce', name: 'RCE', url: `http://127.0.0.1:${fixturePort}/nuvio/rce-payloads.js`, enabled: true, supportedTypes: ['movie'] },
    { tmdb: '550', mediaType: 'movie', allowLoopback: true }
  );
  assert.equal(rceStreams.length, 1);
  const parts = String(rceStreams[0].label).split('|');
  assert.equal(parts[2], '&#99999999;&#x110000;ok-entity');
  assert.equal(parts[3], 'true', 'delay(Symbol()) must throw VM-realm TypeError');
  assert.equal(parts[4], 'true', 'VM Error constructor chain must not access host process');
  assert.equal(parts[5], 'false', 'clearTimeout must cancel pending host delay timer');

  const axiosStreams = await svc.runScraper(
    { id: 'ax', name: 'Axios', url: `http://127.0.0.1:${fixturePort}/nuvio/axios-check.js`, enabled: true, supportedTypes: ['movie'] },
    { tmdb: '550', mediaType: 'movie', allowLoopback: true }
  );
  assert.equal(axiosStreams.length, 1);
  assert.equal(axiosStreams[0].label, 'Axios-Check · 404|404|true|true|222,173,190,239');

  nuvioAbortStarted = false;
  nuvioAbortClosed = false;
  const abortAc = new AbortController();
  const abortTask = svc.runScraper(
    { id: 'ab', name: 'Abort', url: `http://127.0.0.1:${fixturePort}/nuvio/abort-hang.js`, enabled: true, supportedTypes: ['movie'] },
    { tmdb: '550', mediaType: 'movie', allowLoopback: true, signal: abortAc.signal }
  );
  // Wait until /hang-nuvio request has actually opened before aborting
  for (let i = 0; i < 80 && !nuvioAbortStarted; i++) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(nuvioAbortStarted, true, 'expected /hang-nuvio request to start inside worker');
  abortAc.abort();
  const abortedRes = await abortTask;
  assert.deepEqual(abortedRes, []);
  for (let i = 0; i < 40 && !nuvioAbortClosed; i++) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(nuvioAbortClosed, true, 'aborting worker must abort in-flight host fetch');
});

test('util.ts streamRequest keeps signal & body timeout live after headers until res.body finishes/cancels', async () => {
  stalledReqClosed = false;
  const url = `http://127.0.0.1:${fixturePort}/stalled-body`;

  // 1. Stalled body aborts after timeoutMs and cancels reader
  const res1 = await streamRequest(url, { timeoutMs: 120, allowLoopback: true });
  assert.equal(res1.status, 200);
  await assert.rejects(() => readStreamBounded(res1.body, 4096, 'throw'), /timeout|abort/i);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(stalledReqClosed, true, 'stalled body read timeout must cancel upstream connection');

  // 2. Parent AbortSignal remains linked AFTER headers arrive
  stalledReqClosed = false;
  const ac = new AbortController();
  const res2 = await streamRequest(url, { timeoutMs: 5000, signal: ac.signal, allowLoopback: true });
  assert.equal(res2.status, 200);
  setTimeout(() => ac.abort(new Error('caller cancelled mid-body')), 40);
  await assert.rejects(() => readStreamBounded(res2.body, 4096, 'throw'), /caller cancelled mid-body|abort/i);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(stalledReqClosed, true, 'aborting opts.signal post-headers must abort body read');
});

test('DNS rebinding Host check, WS CSWSH loopback+LAN Origin check, /api/health PIN limiter & /api/pair oracle', async () => {
  // 1. isDirectLoopbackRequest rejects DNS-rebinding Host headers even when Origin is absent
  assert.equal(isDirectLoopbackRequest({ socket: { remoteAddress: '127.0.0.1' }, headers: { host: '127.0.0.1:8085' }, httpVersion: '1.1' }), true);
  assert.equal(isDirectLoopbackRequest({ socket: { remoteAddress: '127.0.0.1' }, headers: { host: 'localhost:8085' }, httpVersion: '1.1' }), true);
  assert.equal(isDirectLoopbackRequest({ socket: { remoteAddress: '::1' }, headers: { host: '[::1]:8085' }, httpVersion: '1.1' }), true);
  assert.equal(isDirectLoopbackRequest({ socket: { remoteAddress: '127.0.0.1' }, headers: { host: 'evil.example:8085' }, httpVersion: '1.1' }), false);
  assert.equal(isDirectLoopbackRequest({ socket: { remoteAddress: '127.0.0.1' }, headers: { host: 'evil.example:8085', origin: 'http://127.0.0.1:8085' }, httpVersion: '1.1' }), false);
  assert.equal(isDirectLoopbackRequest({ socket: { remoteAddress: '127.0.0.1' }, headers: {}, httpVersion: '1.1' }), false);
  assert.equal(isDirectLoopbackRequest({ socket: { remoteAddress: '127.0.0.1' }, headers: {} }), true);
  assert.equal(parseLoopbackHostHeader('evil.example:8085'), null);
  assert.equal(parseLoopbackHostHeader('[::1]:8085')?.hostname, '::1');

  // 2. isAllowedWsUpgradeOrigin enforces CSWSH on both loopback & LAN while allowing Smart TV & Capacitor
  assert.equal(isAllowedWsUpgradeOrigin({ headers: { host: '192.168.1.10:8085', origin: 'null' } }, false, false), true);
  assert.equal(isAllowedWsUpgradeOrigin({ headers: { host: '192.168.1.10:8085', origin: 'file://' } }, false, false), true);
  assert.equal(isAllowedWsUpgradeOrigin({ headers: { host: '192.168.1.10:8085', origin: 'capacitor://localhost' } }, false, false), true);
  assert.equal(isAllowedWsUpgradeOrigin({ headers: { host: '192.168.1.10:8085', origin: 'http://localhost' } }, false, false), true);
  assert.equal(isAllowedWsUpgradeOrigin({ headers: { host: '192.168.1.10:8085', origin: 'http://192.168.1.10:8085' } }, false, false), true);
  assert.equal(isAllowedWsUpgradeOrigin({ headers: { host: '192.168.1.10:8085', origin: 'https://evil.example' } }, false, false), false);
  assert.equal(isAllowedWsUpgradeOrigin({ headers: { host: '192.168.1.10:8085', origin: 'http://192.168.1.99:9999' } }, false, false), false);
  assert.equal(isAllowedWsUpgradeOrigin({ headers: { host: '127.0.0.1:8085', origin: 'null' } }, true, false), false);

  // 3. Dispatcher split + proxyUrl validation
  assert.notEqual(
    getSharedSafeDispatcher({ allowPrivate: true, allowLoopback: false }),
    getSharedSafeDispatcher({ allowPrivate: true, allowLoopback: true })
  );
  assert.equal(validateProxyUrl('file:///etc/passwd').ok, false);
  assert.equal(validateProxyUrl('http://169.254.169.254:80').ok, false);
  assert.equal(validateProxyUrl('socks5://127.0.0.1:40000/bad?q=1').ok, false);
  assert.equal(validateProxyUrl('http://alice:secret@proxy.example:8080').ok, true);

  const base = `http://127.0.0.1:${handle.port}`;
  try {
    // Reject invalid proxyUrl in POST /api/settings
    const badProxyRes = await fetch(`${base}/api/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ proxyUrl: 'http://169.254.169.254:80' })
    });
    assert.equal(badProxyRes.status, 400);

    // Lock server with PIN
    await fetch(`${base}/api/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ accessPin: '5913' })
    });

    // Live DNS-rebinding Host header blocked on locked server even over loopback without Origin!
    const rebindStatus = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        { host: '127.0.0.1', port: handle.port, path: '/api/settings', method: 'GET', headers: { Host: `evil.example:${handle.port}` } },
        (res) => { res.resume(); resolve(res.statusCode ?? 0); }
      );
      req.on('error', reject);
      req.end();
    });
    assert.equal(rebindStatus, 401, 'DNS-rebinding Host header must not receive direct loopback trust');

    // /api/pair/complete/ZZZZZZ does not leak wrong vs right PIN (both return 404)
    const pairWrongPin = await fetch(`${base}/api/pair/complete/ZZZZZZ`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
      body: JSON.stringify({ pin: '0000' })
    });
    const pairRightPin = await fetch(`${base}/api/pair/complete/ZZZZZZ`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
      body: JSON.stringify({ pin: '5913' })
    });
    assert.equal(pairWrongPin.status, 404);
    assert.equal(pairRightPin.status, 404);

    // /api/health discovery without PIN stays 200 & unauthenticated
    const healthAnon = await fetch(`${base}/api/health`, { headers: { origin: 'https://evil.example' } });
    assert.equal(healthAnon.status, 200);
    assert.equal(((await healthAnon.json()) as { authenticated: boolean }).authenticated, false);

    // /api/health enforces PinRateLimiter on repeated bad PIN guesses -> 429 & blocks right PIN while locked!
    for (let i = 1; i <= 4; i++) {
      const r = await fetch(`${base}/api/health?pin=000${i}`, { headers: { origin: 'https://evil.example' } });
      assert.equal(((await r.json()) as { authenticated: boolean }).authenticated, false);
    }
    const lockRes = await fetch(`${base}/api/health?pin=0005`, { headers: { origin: 'https://evil.example' } });
    assert.equal(lockRes.status, 429, '5th wrong PIN on /api/health must trigger 429 lockout');
    assert.ok(lockRes.headers.get('retry-after'));
    const lockJson = (await lockRes.json()) as { authenticated: boolean };
    assert.equal(lockJson.authenticated, false);

    const rightWhileLocked = await fetch(`${base}/api/health?pin=5913`, { headers: { origin: 'https://evil.example' } });
    assert.equal(rightWhileLocked.status, 429, 'Right PIN while locked out on /api/health must remain blocked with 429');
    assert.equal(((await rightWhileLocked.json()) as { authenticated: boolean }).authenticated, false);
  } finally {
    await fetch(`${base}/api/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ accessPin: '' })
    });
  }
});

test('External manifest child http://127.0.0.1 SSRF block, pin-agnostic seed, JPEG TS sync strip & multi-BaseURL MPD', async () => {
  secretSsrfHits = 0;

  // Mock external host 93.184.216.34 (public IP literal so assertSafeUrlAsync needs no DNS)
  const mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  const extOrigin = mockAgent.get('https://93.184.216.34');
  const vodWithLoopbackChild = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    '#EXT-X-TARGETDURATION:4',
    '#EXT-X-PLAYLIST-TYPE:VOD',
    '#EXTINF:4.0,',
    `http://127.0.0.1:${fixturePort}/secret-internal.ts`,
    '#EXT-X-ENDLIST'
  ].join('\n');
  extOrigin.intercept({ path: '/ext.m3u8', method: 'GET' }).reply(200, vodWithLoopbackChild, {
    headers: { 'content-type': 'application/vnd.apple.mpegurl' }
  });

  const handler = proxyHandler(createLogger('test-proxy'), () => mockAgent);
  const proxySrv = http.createServer((req, res) => {
    const expressReq = Object.assign(req, {
      query: Object.fromEntries(new URL(req.url ?? '/', 'http://127.0.0.1').searchParams.entries()),
      header: (name: string) => {
        const v = req.headers[name.toLowerCase()];
        return Array.isArray(v) ? v[0] : v;
      }
    });
    const expressRes = Object.assign(res, {
      status: (code: number) => { res.statusCode = code; return expressRes; },
      send: (body: unknown) => { res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body)); return expressRes; },
      json: (body: unknown) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(body)); return expressRes; }
    });
    void handler(expressReq as never, expressRes as never);
  });

  await new Promise<void>((r) => proxySrv.listen(0, '127.0.0.1', r));
  const proxyPort = (proxySrv.address() as { port: number }).port;
  try {
    // 1. Proxy GET on external manifest must NOT prewarm loopback child target
    const r1 = await fetch(`http://127.0.0.1:${proxyPort}/api/proxy?url=${encodeURIComponent('https://93.184.216.34/ext.m3u8')}`);
    assert.equal(r1.status, 200);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(secretSsrfHits, 0, 'External manifest must NEVER prewarm http://127.0.0.1 child segments');

    // 2. Pin-agnostic seedManifest hit from localhost UI (no ?pin=) + still blocks loopback child
    handler.seedManifest('https://93.184.216.34/seeded.m3u8', vodWithLoopbackChild, {}, '5913', { allowLoopback: true });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(secretSsrfHits, 0, 'seedManifest on external URL must not prewarm loopback children even with allowLoopback');

    const rSeed = await fetch(`http://127.0.0.1:${proxyPort}/api/proxy?url=${encodeURIComponent('https://93.184.216.34/seeded.m3u8')}`);
    assert.equal(rSeed.status, 200, 'seedManifest stored with PIN must hit when requested without ?pin=');
    const seedBody = await rSeed.text();
    assert.ok(seedBody.includes('pin=5913'));
  } finally {
    await new Promise<void>((r) => proxySrv.close(() => r()));
    await mockAgent.close();
  }

  // 3. unpackSegIfPng strips JPEG/junk prefix before 0x47 sync bytes
  const tsPkts = Buffer.alloc(188 * 3, 0);
  tsPkts[0] = 0x47; tsPkts[188] = 0x47; tsPkts[376] = 0x47;
  const jpgDisguised = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x01, 0x02, 0x03]), tsPkts]);
  const unpacked = unpackSegIfPng('https://cdn.example.com/seg1.jpg', 'image/jpeg', jpgDisguised, 'image/jpeg');
  assert.equal(unpacked.contentType, 'video/mp2t');
  assert.equal(unpacked.body[0], 0x47);
  assert.equal(unpacked.body.length, tsPkts.length);

  // 4. Multi-AdaptationSet BaseURL DASH MPD resolution
  const multiMpd =
    '<MPD><Period><AdaptationSet mimeType="video/mp4"><BaseURL>video/</BaseURL>' +
    '<Representation id="v1" width="1920" height="1080" bandwidth="4000000">' +
    '<SegmentTemplate initialization="init.m4s" media="seg-$Number$.m4s" startNumber="1" />' +
    '</Representation></AdaptationSet>' +
    '<AdaptationSet mimeType="audio/mp4"><BaseURL>audio/</BaseURL>' +
    '<Representation id="a1" bandwidth="128000">' +
    '<SegmentTemplate initialization="ainit.m4s" media="aseg-$Number$.m4s" startNumber="1" />' +
    '</Representation></AdaptationSet></Period></MPD>';
  const primedDash = extractDashPrimeUrls(multiMpd, 'https://cdn.example.com/dash/manifest.mpd');
  assert.deepEqual(primedDash, [
    'https://cdn.example.com/dash/video/init.m4s',
    'https://cdn.example.com/dash/video/seg-1.m4s',
    'https://cdn.example.com/dash/audio/ainit.m4s',
    'https://cdn.example.com/dash/audio/aseg-1.m4s'
  ]);
  const rewrittenMulti = rewriteMpdJs(multiMpd, 'https://cdn.example.com/dash/manifest.mpd', '', '');
  assert.ok(rewrittenMulti.includes(encodeURIComponent('https://cdn.example.com/dash/audio/ainit.m4s')));
  assert.ok(!rewrittenMulti.includes(encodeURIComponent('https://cdn.example.com/dash/video/audio/')));

  // 5. pickDefaultHlsAudioUrl prioritizes AUTOSELECT=YES cleanly
  const masterAudio = [
    '#EXTM3U',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="g1",NAME="Commentary",URI="comm.m3u8"',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="g1",NAME="English",AUTOSELECT=YES,URI="eng.m3u8"'
  ].join('\n');
  assert.equal(pickDefaultHlsAudioUrl(masterAudio, 'https://cdn.example.com/master.m3u8', 'g1'), 'https://cdn.example.com/eng.m3u8');
});

test('WatchParty pollClose peerId auth, pollCreate host check, isValidPartyUrl & raw signal splice', async () => {
  assert.equal(isValidPartyUrl('/api/proxy?url=http://127.0.0.1:8085/a.ts'), false);
  assert.equal(isValidPartyUrl('/api/settings'), false);
  assert.equal(isValidPartyUrl('http://127.0.0.1:8085/video.mp4'), false);
  assert.equal(isValidPartyUrl('http://192.168.1.50:8085/video.mp4'), false);
  assert.equal(isValidPartyUrl('/api/local/stream/clip-1'), false);
  assert.equal(isValidPartyUrl('/api/local/stream/0123456789abcdef'), true);
  assert.equal(isValidPartyUrl('https://93.184.216.34/video.m3u8'), true);

  const wp = new WatchPartyManager();
  try {
    const created = wp.create({ url: 'https://93.184.216.34/movie.m3u8', hostName: 'Host', allowGuestControl: false });
    const makeFakeWs = () => {
      const msgs: Array<{ type: string; data: Record<string, unknown> }> = [];
      const ws = {
        readyState: WebSocket.OPEN,
        send: (raw: string) => { msgs.push(JSON.parse(raw)); }
      } as unknown as WebSocket;
      return { ws, msgs };
    };
    const peerA = makeFakeWs();
    const peerB = makeFakeWs();
    const joinPeerId = (p: ReturnType<typeof makeFakeWs>): string =>
      String(p.msgs.find((m) => m.type === 'party:welcome')?.data.peerId ?? '');
    assert.equal(wp.join(peerA.ws, created.code, 'SameName', created.hostToken), true);
    assert.equal(wp.join(peerB.ws, created.code, 'SameName'), true);

    // Guest cannot create poll when allowGuestControl is false
    assert.equal(wp.pollCreate(peerB.ws, created.code, { question: 'Guest?', options: ['A', 'B'] }), false);
    assert.ok(peerB.msgs.some((m) => m.type === 'party:error'));

    // Host creates poll via WS with hostToken
    assert.equal(wp.handleWsMessage(peerA.ws, {
      op: 'party:poll-create',
      data: { code: created.code, hostToken: created.hostToken, question: 'Snack?', options: ['Popcorn', 'Nachos'] }
    }), true);

    const collab = wp.create({ url: 'https://93.184.216.34/m2.m3u8', allowGuestControl: true });
    const c1 = makeFakeWs();
    const c2 = makeFakeWs();
    assert.equal(wp.join(c1.ws, collab.code, 'Alex'), true);
    assert.equal(wp.join(c2.ws, collab.code, 'Alex'), true); // Same display name!
    const senderPeerId = joinPeerId(c1);
    const targetPeerId = joinPeerId(c2);
    assert.ok(senderPeerId && targetPeerId && senderPeerId !== targetPeerId);
    assert.equal(wp.pollCreate(c1.ws, collab.code, { question: 'Movie?', options: ['Dune', 'Heat'] }), true);

    // Peer c2 sharing exact same name 'Alex' MUST NOT be allowed to close c1's poll
    assert.equal(wp.pollClose(c2.ws, collab.code, {}), false);
    assert.equal(wp.pollClose(c1.ws, collab.code, {}), true);

    // Raw SDP signal relay delivers exact JSON payload without mutation
    const sdpPayload = { sdp: { type: 'offer', sdp: 'v=0\r\no=- 123 2 IN IP4 127.0.0.1\r\n' } };
    assert.equal(wp.signal(c1.ws, collab.code, targetPeerId, sdpPayload), true);
    const sigMsg = c2.msgs.find((m) => m.type === 'party:signal');
    assert.ok(sigMsg);
    assert.equal(sigMsg.data.from, senderPeerId);
    assert.deepEqual(sigMsg.data.data, sdpPayload);
  } finally {
    wp.close();
  }
});

test('Cast SSRF / per-WS trust, LocalMedia root cache & catalogRev telemetry cache preservation', async () => {
  // 1. Cast: block loopback host in castToDevice + verify /api/cast rejects undiscovered device + /api/cast-to SSRF check
  const castBlocked = await castToDevice(
    { id: 'fake', kind: 'chromecast', name: 'Loopback', host: '127.0.0.1' },
    'https://93.184.216.34/video.mp4',
    'Test',
    'mp4',
    createLogger('test-cast')
  );
  assert.equal(castBlocked.ok, false);

  const base = `http://127.0.0.1:${handle.port}`;
  const castToBad = await fetch(`${base}/api/cast-to`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ targetId: 'tv1', stream: { url: 'javascript:alert(1)', title: 'Bad' } })
  });
  assert.equal(castToBad.status, 400);

  const castUndiscovered = await fetch(`${base}/api/cast`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      device: { id: 'forged', kind: 'dlna', name: 'Router', host: '192.168.1.1', controlUrl: 'http://192.168.1.1/admin' },
      url: 'https://93.184.216.34/v.mp4'
    })
  });
  assert.equal(castUndiscovered.status, 403);

  // Per-WS trust revocation on disconnect/re-register
  const reg = new ClientRegistry();
  const wsA1 = { readyState: 1, send: () => undefined } as unknown as WebSocket;
  const wsA2 = { readyState: 1, send: () => undefined } as unknown as WebSocket;
  const wsTv = { readyState: 1, send: (_m: string) => undefined } as unknown as WebSocket;
  let lastTrusted = false;
  (wsTv as unknown as { send: (s: string) => void }).send = (raw: string) => {
    const m = JSON.parse(raw) as { type: string; data?: { trusted?: boolean } };
    if (m.type === 'cast:offer') lastTrusted = Boolean(m.data?.trusted);
  };
  reg.add(wsA1, 'phone-1', 'Phone', 'phone');
  reg.add(wsTv, 'tv-1', 'TV', 'tv');
  reg.allow('tv-1', 'phone-1');
  assert.equal(reg.offer('tv-1', { id: 'phone-1', name: 'Phone' }, { url: 'https://93.184.216.34/v.mp4', title: 'Ok' }), true);
  assert.equal(lastTrusted, true);
  reg.remove(wsA1);
  reg.add(wsA2, 'phone-1', 'Attacker', 'phone');
  reg.offer('tv-1', { id: 'phone-1', name: 'Attacker' }, { url: 'https://93.184.216.34/v.mp4', title: 'Spoof' });
  assert.equal(lastTrusted, false, 'Disconnecting trusted sender WS must revoke per-WS trust');

  // 2. LocalMediaService caches canonical folder roots without failing video resolution
  const mediaDir = path.join(tmpDir, 'local-media');
  fs.mkdirSync(mediaDir, { recursive: true });
  const sampleMp4 = path.join(mediaDir, 'Sample.Movie.2024.1080p.mp4');
  fs.writeFileSync(sampleMp4, Buffer.from('\x00\x00\x00\x18ftypisom\x00\x00\x02\x00isomiso2'));
  const foldersStore = new JsonStore<string[]>(tmpDir, 'sec-local-folders', []);
  const lm = new LocalMediaService(foldersStore);
  const added = await lm.addFolder(mediaDir);
  assert.equal(added.itemCount, 1);
  const items = await lm.listItems();
  const resolved = await lm.resolveVideo(items[0].id);
  assert.ok(resolved);
  await lm.removeFolder(mediaDir);
  assert.equal(await lm.resolveVideo(items[0].id), null);

  // 3. Telemetry writes to settings must NOT bust catalogResponseCache
  await fetch(`${base}/api/settings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      catalogAddons: [{ id: 'sec.test.addon', name: 'Sec Catalog', url: `http://127.0.0.1:${fixturePort}/catalog/manifest.json`, enabled: true }]
    })
  });
  const cat1 = await fetch(`${base}/api/catalog/movie/list?extra=top`);
  assert.equal(cat1.status, 200);
  const etag1 = cat1.headers.get('etag');
  assert.ok(etag1);

  await fetch(`${base}/api/settings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      siteRules: { 'example.test': { warp: true } },
      titleSources: { 'demo-movie': { host: 'example.test' } }
    })
  });
  const cat2 = await fetch(`${base}/api/catalog/movie/list?extra=top`, {
    headers: { 'if-none-match': etag1! }
  });
  assert.equal(cat2.status, 304, 'Telemetry settings updates must preserve catalogResponseCache ETag');
});
