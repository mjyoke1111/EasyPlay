import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as http from 'node:http';
import * as net from 'node:net';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import { WebSocket } from 'ws';
import { cleanAioUrl } from '@easyplay/core';
import { createEasyPlayServer, type EasyPlayHandle } from '../src/main.js';
import {
  PinRateLimiter,
  Semaphore,
  assertSafeUrl,
  clientIpOf,
  createSafeLookup,
  hopSsrfOptions,
  isBlockedIp,
  isBlockedUrlTarget,
  isCrossHostOrDowngrade,
  isDirectLoopbackRequest,
  isSafeKey,
  resolveSafeOrigin,
  stripCrossHostAuthHeaders,
  validateHostHeader
} from '../src/ssrf.js';
import { createPinMiddleware } from '../src/api.js';
import { WIREPROXY_SHA256, WIREPROXY_VERSION, extractWireproxy, verifyWireproxySha256 } from '../src/warp.js';
import { LocalMediaService, isValidMpegTsFile, parseLocalMediaFilename } from '../src/localmedia.js';
import { unpackPngTs } from '../src/unpng.js';
import { formatDashNumber } from '../src/downloads.js';
import { STALKER_MAC_RE, validateStalkerMac } from '../src/iptv.js';
import { MAX_MEMBERS_PER_ROOM, MAX_PARTY_HEADERS, WatchPartyManager } from '../src/watchparty.js';
import { ClientRegistry } from '../src/clients.js';
import { firstSubtitleEntry } from '../src/zip.js';
import { socksConnect } from '../src/util.js';
import { DEFAULT_AIO_URL } from '../src/aio.js';
import { isLowProcEnv, launchOptions } from '../src/engine/browser.js';
import { JsonStore } from '../src/storage.js';

let tmpDir = '';
let handle: EasyPlayHandle;
let fixtureSrv: http.Server;
let fixturePort = 0;
let peerSrv: http.Server;
let peerPort = 0;
let peerLastHeaders: http.IncomingHttpHeaders = {};

function base(): string {
  return `http://127.0.0.1:${handle.port}`;
}

function makePngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  return Buffer.concat([len, typeBuf, data, crc]);
}

function makePngWithChunks(chunks: Buffer[]): Buffer {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0);
  ihdr.writeUInt32BE(1, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([sig, makePngChunk('IHDR', ihdr), ...chunks, makePngChunk('IEND', Buffer.alloc(0))]);
}

function makeFakeZip(entries: Array<{ name: string; method: number; data: Buffer }>): Buffer {
  const parts: Buffer[] = [];
  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8');
    const hdr = Buffer.alloc(30);
    hdr.writeUInt32LE(0x04034b50, 0);
    hdr.writeUInt16LE(20, 4);
    hdr.writeUInt16LE(0, 6);
    hdr.writeUInt16LE(e.method, 8);
    hdr.writeUInt32LE(e.data.length, 18);
    hdr.writeUInt32LE(e.data.length, 22);
    hdr.writeUInt16LE(nameBuf.length, 26);
    hdr.writeUInt16LE(0, 28);
    parts.push(hdr, nameBuf, e.data);
  }
  return Buffer.concat(parts);
}

before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'easyplay-redteam-'));

  peerSrv = http.createServer((req, res) => {
    peerLastHeaders = { ...req.headers };
    res.setHeader('content-type', 'text/plain');
    res.end('peer-ok');
  });
  await new Promise<void>((r) => peerSrv.listen(0, '127.0.0.1', r));
  peerPort = (peerSrv.address() as { port: number }).port;

  fixtureSrv = http.createServer((req, res) => {
    const u = req.url ?? '/';
    if (u === '/xss.html') {
      res.setHeader('content-type', 'text/html; charset=utf-8');
      res.end('<!doctype html><script>alert(document.domain)</script>');
      return;
    }
    if (u === '/xss.svg') {
      res.setHeader('content-type', 'image/svg+xml');
      res.end('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>');
      return;
    }
    if (u === '/xss.xhtml') {
      res.setHeader('content-type', 'application/xhtml+xml');
      res.end('<html xmlns="http://www.w3.org/1999/xhtml"><script>alert(1)</script></html>');
      return;
    }
    if (u === '/generic.xml') {
      res.setHeader('content-type', 'text/xml');
      res.end('<root><script>alert(1)</script></root>');
      return;
    }
    if (u === '/stream.mpd') {
      res.setHeader('content-type', 'application/dash+xml');
      res.end(
        '<?xml version="1.0"?><MPD><Period><AdaptationSet><Representation id="1">' +
        '<BaseURL>seg.m4s</BaseURL></Representation></AdaptationSet></Period></MPD>'
      );
      return;
    }
    if (u === '/stream.m3u8') {
      res.setHeader('content-type', 'application/vnd.apple.mpegurl');
      res.end('#EXTM3U\n#EXT-X-VERSION:3\n#EXTINF:4,\nseg.ts\n#EXT-X-ENDLIST\n');
      return;
    }
    if (u === '/redir-imds') {
      res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' });
      res.end();
      return;
    }
    if (u === '/redir-cross-host') {
      res.writeHead(302, { location: `http://127.0.0.1:${peerPort}/landed` });
      res.end();
      return;
    }
    if (u === '/dup-channels.m3u') {
      res.setHeader('content-type', 'text/plain');
      res.end(
        [
          '#EXTM3U',
          '#EXTINF:-1 group-title="Sports",Channel Alpha',
          `http://127.0.0.1:${fixturePort}/ch-shared.ts`,
          '#EXTINF:-1 group-title="Sports",Channel Beta',
          `http://127.0.0.1:${fixturePort}/ch-shared.ts`,
          '#EXTINF:-1 group-title="News",Channel Gamma',
          `http://127.0.0.1:${fixturePort}/ch-unique.ts`
        ].join('\n')
      );
      return;
    }
    if (u === '/huge.m3u8') {
      res.setHeader('content-type', 'application/vnd.apple.mpegurl');
      const line = '#EXTINF:4,\nhttp://127.0.0.1/s.ts\n';
      res.write('#EXTM3U\n');
      const chunk = line.repeat(4000);
      for (let i = 0; i < 80; i++) res.write(chunk);
      res.end('#EXT-X-ENDLIST\n');
      return;
    }
    res.setHeader('content-type', 'application/octet-stream');
    res.end(Buffer.from('fixture-bytes'));
  });
  await new Promise<void>((r) => fixtureSrv.listen(0, '127.0.0.1', r));
  fixturePort = (fixtureSrv.address() as { port: number }).port;

  handle = await createEasyPlayServer({ port: 0, host: '127.0.0.1', dataDir: path.join(tmpDir, 'data') });
});

after(async () => {
  await handle?.close().catch(() => undefined);
  await new Promise<void>((r) => fixtureSrv?.close(() => r()));
  await new Promise<void>((r) => peerSrv?.close(() => r()));
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

/* -------------------------------------------------------------------------- C1: Universal SSRF Guard */

test('Red-Team C1: isBlockedIp & isBlockedUrlTarget block full IPv4/IPv6/decimal/hex/octal/IMDS/scheme matrix', async () => {
  const blockedIps = [
    '127.0.0.1', '127.255.255.254', '0.0.0.0', '0.1.2.3',
    '169.254.169.254', '169.254.0.1', '10.0.0.1', '10.255.255.255',
    '172.16.0.1', '172.31.255.254', '192.168.0.1', '192.168.1.1',
    '100.64.0.1', '100.127.255.254', '224.0.0.1', '240.0.0.1', '255.255.255.255',
    '::1', '::', '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:169.254.169.254',
    '::ffff:a9fe:a9fe', '::169.254.169.254', '::127.0.0.1',
    'fe80::1', 'fe90::1', 'fea0::1', 'febf::ffff',
    'fc00::1', 'fd00::1', 'fd00:ec2::254',
    '64:ff9b::169.254.169.254', '64:ff9b::a9fe:a9fe', 'ff02::1'
  ];
  for (const ip of blockedIps) {
    assert.ok(isBlockedIp(ip), `expected IP ${ip} to be blocked`);
  }

  for (const pub of ['1.1.1.1', '8.8.8.8', '93.184.216.34', '172.15.255.255', '172.32.0.1', '100.63.255.255', '100.128.0.1', '2606:4700:4700::1111']) {
    assert.equal(isBlockedIp(pub), null, `expected public IP ${pub} to be allowed`);
  }

  // Cloud IMDS + non-http(s) schemes are ALWAYS blocked even with allowLoopback + allowPrivate
  const alwaysBlockedUrls = [
    'http://169.254.169.254/latest/meta-data/',
    'http://2852039166/latest/meta-data/',
    'http://0xa9fea9fe/latest/meta-data/',
    'http://[::ffff:a9fe:a9fe]/latest/meta-data/',
    'http://[::ffff:169.254.169.254]/latest/meta-data/',
    'http://[::169.254.169.254]/latest/meta-data/',
    'http://[fd00:ec2::254]/latest/meta-data/',
    'http://[fe80::1]/',
    'http://[fe90::1]/',
    'http://[febf::1]/',
    'http://[64:ff9b::a9fe:a9fe]/',
    'http://metadata.google.internal/computeMetadata/v1/',
    'http://metadata.google.internal./computeMetadata/v1/',
    'http://sub.metadata.google.internal/',
    'http://metadata.goog/computeMetadata/v1/',
    'file:///etc/passwd',
    'gopher://127.0.0.1:6379/_INFO',
    'ftp://127.0.0.1/secret',
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>'
  ];
  for (const u of alwaysBlockedUrls) {
    assert.ok(isBlockedUrlTarget(u, { allowLoopback: true, allowPrivate: true }), `expected ${u} to ALWAYS be blocked`);
  }

  // Loopback & encoded loopback variants blocked by default
  const loopbackUrls = [
    'http://127.0.0.1:8085/',
    'http://2130706433:8085/',
    'http://0x7f000001:8085/',
    'http://0177.0.0.1:8085/',
    'http://127.1:8085/',
    'http://localhost:8085/',
    'http://localhost.:8085/',
    'http://app.localhost:8085/',
    'http://[::1]:8085/',
    'http://[::ffff:7f00:1]:8085/',
    'http://0.0.0.0:8085/',
    'http://public.example@127.0.0.1:8085/'
  ];
  for (const u of loopbackUrls) {
    assert.ok(isBlockedUrlTarget(u, { allowLoopback: false }), `expected loopback URL ${u} to be blocked by default`);
  }

  // Redirect hop policy: external initial URL NEVER inherits allowLoopback on redirect hops
  assert.equal(hopSsrfOptions('https://public.example/video.m3u8', { allowLoopback: true }).allowLoopback, false);
  assert.equal(hopSsrfOptions('http://127.0.0.1:9000/video.m3u8', { allowLoopback: true }).allowLoopback, true);

  // Cross-host / HTTPS->HTTP downgrade credential stripping
  assert.equal(isCrossHostOrDowngrade('https://a.example/x', 'http://a.example/x'), true);
  assert.equal(isCrossHostOrDowngrade('https://a.example/x', 'https://b.example/x'), true);
  assert.equal(isCrossHostOrDowngrade('http://127.0.0.1:8080/a', 'http://127.0.0.1:8081/b'), true);
  assert.equal(isCrossHostOrDowngrade('https://a.example/x', 'https://a.example/y'), false);
  const hdrs: Record<string, string> = { Cookie: 's=1', Authorization: 'Bearer abc', 'Proxy-Authorization': 'Basic x', Accept: '*/*' };
  stripCrossHostAuthHeaders(hdrs);
  assert.deepEqual(hdrs, { Accept: '*/*' });

  // DNS-rebinding-proof lookup hook rejects IMDS & loopback
  const strictLookup = createSafeLookup({ allowLoopback: false, allowPrivate: false });
  for (const badHost of ['metadata.google.internal', '169.254.169.254', '127.0.0.1', 'localhost', '::ffff:a9fe:a9fe']) {
    await assert.rejects(
      () => new Promise((resolve, reject) => {
        strictLookup(badHost, { family: 0 }, (err, addr) => (err ? reject(err) : resolve(addr)));
      }),
      /blocked/i,
      `createSafeLookup must reject ${badHost}`
    );
  }
});

test('Red-Team C1: HTTP endpoints enforce SSRF guard across IMDS, cross-origin loopback, redirects & cross-host cookies', async () => {
  const imds = 'http://169.254.169.254/latest/meta-data/';
  const imdsHex6 = 'http://[::ffff:a9fe:a9fe]/latest/meta-data/';
  const imdsB64 = Buffer.from(imds, 'utf8').toString('base64url');
  const loopUrl = `http://127.0.0.1:${fixturePort}/stream.m3u8`;

  // 1. IMDS blocked with 403 across all server endpoints (even from direct loopback!)
  assert.equal((await fetch(`${base()}/api/proxy?url=${encodeURIComponent(imds)}`)).status, 403);
  assert.equal((await fetch(`${base()}/api/proxy?url=${encodeURIComponent(imdsHex6)}`)).status, 403);
  assert.equal((await fetch(`${base()}/api/subtitles/proxy?url=${encodeURIComponent(imds)}`)).status, 403);
  assert.equal((await fetch(`${base()}/api/subtitles/ts:${imdsB64}`)).status, 403);
  assert.equal((await fetch(`${base()}/api/subtitles/sa:${imdsB64}`)).status, 403);

  for (const [endpoint, body] of [
    ['/api/iptv/playlists', { name: 'Evil', kind: 'm3u', url: imds }],
    ['/api/iptv/prewarm', { urls: [{ url: imds }] }],
    ['/api/downloads', { url: imds, title: 'evil' }],
    ['/api/extract', { pageUrl: imds }],
    ['/api/site', { url: imds }],
    ['/api/site/race', { sites: [{ url: imds, host: 'imds' }] }],
    ['/api/sources/import-bundle', { url: imds }],
    ['/api/indexes', { url: imds }],
    ['/api/subsync', { url: imds, cues: [{ start: 1, end: 2 }] }]
  ] as const) {
    const r = await fetch(`${base()}${endpoint}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body)
    });
    assert.equal(r.status, 403, `${endpoint} must return 403 for IMDS target, got ${r.status}`);
  }

  // 2. Cross-origin & opaque Origin requests CANNOT reach 127.0.0.1 via proxy/downloads/subtitles/extract/prewarm/site
  const evilHeaderSets: Array<Record<string, string>> = [
    { origin: 'https://evil.example' },
    { origin: 'null' },
    { 'sec-fetch-site': 'cross-site' }
  ];
  for (const evilHeaders of evilHeaderSets) {
    assert.equal(
      (await fetch(`${base()}/api/proxy?url=${encodeURIComponent(loopUrl)}`, { headers: evilHeaders })).status,
      403,
      `/api/proxy must block loopback for ${JSON.stringify(evilHeaders)}`
    );
    assert.equal(
      (await fetch(`${base()}/api/downloads`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...evilHeaders },
        body: JSON.stringify({ url: loopUrl, title: 'x' })
      })).status,
      403
    );
    assert.equal(
      (await fetch(`${base()}/api/iptv/prewarm`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...evilHeaders },
        body: JSON.stringify({ urls: [{ url: loopUrl }] })
      })).status,
      403
    );
  }

  // 3. Redirect to IMDS is blocked (never allowed!)
  const redirImds = await fetch(`${base()}/api/proxy?url=${encodeURIComponent(`http://127.0.0.1:${fixturePort}/redir-imds`)}`);
  assert.equal(redirImds.status, 403, 'redirect into IMDS must be rejected with 403');

  // 4. Cross-host redirect strips Cookie & Authorization headers
  peerLastHeaders = {};
  const redirCross = await fetch(
    `${base()}/api/proxy?url=${encodeURIComponent(`http://127.0.0.1:${fixturePort}/redir-cross-host`)}&ck=${encodeURIComponent('session=TOPSECRET')}`
  );
  assert.equal(redirCross.status, 200);
  assert.equal(await redirCross.text(), 'peer-ok');
  assert.equal(peerLastHeaders.cookie, undefined, 'Cookie header MUST be stripped on cross-origin redirect');
  assert.equal(peerLastHeaders.authorization, undefined, 'Authorization header MUST be stripped on cross-origin redirect');
});

/* -------------------------------------------------------------------------- C2: Same-Origin XSS on /api/proxy */

test('Red-Team C2: /api/proxy hardens active document MIME types with nosniff, sandbox CSP, and attachment', async () => {
  for (const p of ['/xss.html', '/xss.svg', '/xss.xhtml', '/generic.xml']) {
    const res = await fetch(`${base()}/api/proxy?url=${encodeURIComponent(`http://127.0.0.1:${fixturePort}${p}`)}`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff', `${p} must emit nosniff`);
    assert.equal(res.headers.get('content-security-policy'), "sandbox; default-src 'none'", `${p} must emit sandbox CSP`);
    assert.equal(res.headers.get('content-type'), 'application/octet-stream', `${p} active MIME must be neutered`);
    assert.equal(res.headers.get('content-disposition'), 'attachment', `${p} must force attachment disposition`);
  }

  // Streaming manifests (DASH MPD & HLS M3U8) keep streaming MIME + nosniff + sandbox CSP
  const mpdRes = await fetch(`${base()}/api/proxy?url=${encodeURIComponent(`http://127.0.0.1:${fixturePort}/stream.mpd`)}`);
  assert.equal(mpdRes.status, 200);
  assert.equal(mpdRes.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(mpdRes.headers.get('content-security-policy'), "sandbox; default-src 'none'");
  assert.ok((mpdRes.headers.get('content-type') ?? '').includes('dash+xml'));

  const m3u8Res = await fetch(`${base()}/api/proxy?url=${encodeURIComponent(`http://127.0.0.1:${fixturePort}/stream.m3u8`)}`);
  assert.equal(m3u8Res.status, 200);
  assert.equal(m3u8Res.headers.get('x-content-type-options'), 'nosniff');
  assert.ok((m3u8Res.headers.get('content-type') ?? '').includes('mpegurl'));
});

/* -------------------------------------------------------------------------- C5: warp.ts Pinning & Gunzip Bomb */

test('Red-Team C5: wireproxy v1.0.9 SHA-256 pinning fails closed and extractWireproxy blocks >32MB gunzip bomb', () => {
  assert.equal(WIREPROXY_VERSION, 'v1.0.9');
  for (const key of [
    'wireproxy_linux_amd64.tar.gz',
    'wireproxy_linux_arm64.tar.gz',
    'wireproxy_darwin_amd64.tar.gz',
    'wireproxy_darwin_arm64.tar.gz',
    'wireproxy_windows_amd64.tar.gz'
  ]) {
    assert.match(WIREPROXY_SHA256[key] ?? '', /^[0-9a-f]{64}$/, `missing SHA-256 pin for ${key}`);
  }

  const prevOverride = process.env.EASYPLAY_WARP_ALLOW_UNPINNED;
  try {
    delete process.env.EASYPLAY_WARP_ALLOW_UNPINNED;
    assert.throws(() => verifyWireproxySha256('wireproxy_linux_amd64.tar.gz', Buffer.from('tampered')), /mismatch|sha-256/i);
    assert.throws(() => verifyWireproxySha256('wireproxy_plan9_mips.tar.gz', Buffer.from('anything')), /missing|pin/i);

    process.env.EASYPLAY_WARP_ALLOW_UNPINNED = '1';
    assert.doesNotThrow(() => verifyWireproxySha256('wireproxy_plan9_mips.tar.gz', Buffer.from('anything')));
  } finally {
    if (prevOverride === undefined) delete process.env.EASYPLAY_WARP_ALLOW_UNPINNED;
    else process.env.EASYPLAY_WARP_ALLOW_UNPINNED = prevOverride;
  }

  // 34 MB all-zero gzip bomb compresses to ~34 KB but must fail maxOutputLength (32 MB)
  const bomb = zlib.gzipSync(Buffer.alloc(34 * 1024 * 1024));
  assert.throws(() => extractWireproxy(bomb), /larger|length|limit|maxOutputLength|ERR_BUFFER_TOO_LARGE/i);
});

/* -------------------------------------------------------------------------- H1: Loopback & /ws CSWSH */

test('Red-Team H1: hardened isDirectLoopbackRequest & /ws CSWSH protection', async () => {
  assert.equal(isDirectLoopbackRequest({ socket: { remoteAddress: '127.0.0.1' }, headers: {} }), true);
  assert.equal(
    isDirectLoopbackRequest({
      socket: { remoteAddress: '127.0.0.1' },
      headers: { host: '127.0.0.1:8085', origin: 'http://127.0.0.1:8085', 'sec-fetch-site': 'same-origin' }
    }),
    true
  );
  // Reject opaque Origin: null, file://, foreign origin, port mismatch, cross-site/same-site, forwarding headers
  for (const headers of [
    { origin: 'null' },
    { origin: 'file://' },
    { origin: 'https://evil.example' },
    { host: '127.0.0.1:8085', origin: 'http://127.0.0.1:9999' },
    { 'sec-fetch-site': 'cross-site' },
    { 'sec-fetch-site': 'same-site' },
    { 'x-forwarded-for': '1.2.3.4' },
    { 'x-real-ip': '1.2.3.4' },
    { forwarded: 'for=1.2.3.4' }
  ]) {
    assert.equal(
      isDirectLoopbackRequest({ socket: { remoteAddress: '127.0.0.1' }, headers }),
      false,
      `must reject ${JSON.stringify(headers)}`
    );
  }

  // Live /ws upgrade over loopback with NO PIN set: cross-origin & Origin: null rejected with 403!
  const connectWsStatus = (origin?: string): Promise<number> =>
    new Promise((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${handle.port}/ws`, origin ? { headers: { origin } } : undefined);
      let settled = false;
      ws.once('open', () => {
        if (settled) return;
        settled = true;
        ws.close();
        resolve(101);
      });
      ws.once('unexpected-response', (_req, res) => {
        if (settled) return;
        settled = true;
        resolve(res.statusCode ?? 0);
      });
      ws.once('error', () => {
        if (settled) return;
        settled = true;
        resolve(0);
      });
    });

  assert.equal(await connectWsStatus('https://evil.example'), 403, 'cross-origin loopback WS must be rejected with 403');
  assert.equal(await connectWsStatus('null'), 403, 'Origin: null loopback WS must be rejected with 403');
  assert.equal(await connectWsStatus(undefined), 101, 'direct loopback WS without Origin must succeed');
});

/* -------------------------------------------------------------------------- H2: PIN Brute-Force, XFF, /auth/mal, Host */

test('Red-Team H2: PIN brute-force 429 lockout, TRUST_PROXY XFF gating, /auth/mal PIN gate & Host validation', async () => {
  // 1. clientIpOf ignores spoofed X-Forwarded-For unless TRUST_PROXY=1
  const prevTrust = process.env.TRUST_PROXY;
  try {
    delete process.env.TRUST_PROXY;
    assert.equal(
      clientIpOf({ socket: { remoteAddress: '127.0.0.1' }, headers: { 'x-forwarded-for': '203.0.113.5' } }),
      '127.0.0.1'
    );
    process.env.TRUST_PROXY = '1';
    assert.equal(
      clientIpOf({ socket: { remoteAddress: '127.0.0.1' }, headers: { 'x-forwarded-for': '198.51.100.1, 203.0.113.9, 127.0.0.1' } }),
      '203.0.113.9'
    );
  } finally {
    if (prevTrust === undefined) delete process.env.TRUST_PROXY;
    else process.env.TRUST_PROXY = prevTrust;
  }

  // 2. Strict Host / X-Forwarded-Host validation
  assert.equal(validateHostHeader('example.com:8085'), 'example.com:8085');
  assert.equal(validateHostHeader('[::1]:8085'), '[::1]:8085');
  assert.equal(validateHostHeader('evil.com/path'), null);
  assert.equal(validateHostHeader('evil.com@good.com'), null);
  assert.equal(validateHostHeader('evil.com:99999'), null);
  assert.equal(validateHostHeader('evil.com\r\nX-Inject: 1'), null);
  assert.equal(
    resolveSafeOrigin({ protocol: 'http', headers: { host: 'bad host/xss', 'x-forwarded-host': 'evil.com' } }, 8085),
    'http://127.0.0.1:8085'
  );

  // 3. Per-IP PIN lockout via PinRateLimiter + createPinMiddleware + /auth/mal gate + /api/auth/verify + /stremio
  const limiter = new PinRateLimiter(5, 60_000, 15_000, 60_000);
  const mw = createPinMiddleware(() => '4829', limiter);
  const invoke = (p: string, pin = ''): { status: number; retryAfter?: string; nextCalled: boolean } => {
    let status = 200;
    let retryAfter: string | undefined;
    let nextCalled = false;
    mw(
      {
        path: p,
        socket: { remoteAddress: '192.168.50.10' },
        headers: pin ? { 'x-easyplay-pin': pin } : {},
        query: {},
        header: (k: string) => (k.toLowerCase() === 'x-easyplay-pin' ? pin : undefined)
      } as never,
      {
        setHeader(k: string, v: string) { if (k.toLowerCase() === 'retry-after') retryAfter = v; },
        status(c: number) { status = c; return this; },
        json() { return this; }
      } as never,
      () => { nextCalled = true; }
    );
    return { status, retryAfter, nextCalled };
  };

  // /auth/mal requires PIN for non-loopback client
  assert.equal(invoke('/auth/mal').status, 401);
  assert.equal(invoke('/auth/mal', '4829').status, 200);

  // 5 consecutive wrong PINs trigger 429 + Retry-After lockout
  for (let i = 0; i < 4; i++) assert.equal(invoke('/api/settings', '0000').status, 401);
  const locked = invoke('/api/settings', '0000');
  assert.equal(locked.status, 429);
  assert.ok(Number(locked.retryAfter ?? 0) >= 1);
  // Even the right PIN is blocked during lockout!
  assert.equal(invoke('/api/settings', '4829').status, 429);

  // Live /api/auth/verify lockout & /auth/mal PIN protection on running server
  const prevPin = process.env.EASYPLAY_PIN;
  try {
    process.env.EASYPLAY_PIN = '7741';
    handle.ctx.pinLimiter?.clear();

    const malBlocked = await fetch(`${base()}/auth/mal`, {
      headers: { origin: 'https://evil.example' },
      redirect: 'manual'
    });
    assert.equal(malBlocked.status, 401, '/auth/mal must require PIN for non-direct-loopback callers');

    handle.ctx.pinLimiter?.clear();
    for (let i = 0; i < 4; i++) {
      const r = await fetch(`${base()}/api/auth/verify`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ pin: '1111' })
      });
      assert.equal(r.status, 200);
      assert.equal(((await r.json()) as { ok: boolean }).ok, false);
    }
    const fifth = await fetch(`${base()}/api/auth/verify`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pin: '1111' })
    });
    assert.equal(fifth.status, 429, '5th failed /api/auth/verify must lock out with 429');
    assert.ok(Number(fifth.headers.get('retry-after') ?? 0) >= 1);
  } finally {
    handle.ctx.pinLimiter?.clear();
    if (prevPin === undefined) delete process.env.EASYPLAY_PIN;
    else process.env.EASYPLAY_PIN = prevPin;
  }
});

/* -------------------------------------------------------------------------- H3: Local Media .ts & Symlink Hardening */

test('Red-Team H3: LocalMedia rejects TypeScript .ts source, accepts valid MPEG-TS, blocks .ssh/.aws/.gnupg & symlink escape', async () => {
  const mediaDir = path.join(tmpDir, 'local-media-h3');
  const outsideDir = path.join(tmpDir, 'outside-secret');
  const sshDir = path.join(tmpDir, '.ssh');
  fs.mkdirSync(mediaDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.mkdirSync(sshDir, { recursive: true });

  // 1. TypeScript .ts source file MUST NEVER be indexed or streamed
  const tsSource = path.join(mediaDir, 'config.ts');
  fs.writeFileSync(tsSource, 'export const SECRET_API_KEY = "super-secret-token";\n'.repeat(20));
  assert.equal(await isValidMpegTsFile(tsSource), false);

  // 2. Valid 188-byte MPEG-TS file (0x47 at offsets 0 and 188)
  const validTs = path.join(mediaDir, 'Clip.2024.ts');
  const tsBuf = Buffer.alloc(376, 0);
  tsBuf[0] = 0x47;
  tsBuf[188] = 0x47;
  fs.writeFileSync(validTs, tsBuf);
  assert.equal(await isValidMpegTsFile(validTs), true);

  // 3. Valid 192-byte M2TS file (0x47 at offsets 4 and 196)
  const validM2ts = path.join(mediaDir, 'Bluray.2024.m2ts');
  const m2tsBuf = Buffer.alloc(384, 0);
  m2tsBuf[4] = 0x47;
  m2tsBuf[196] = 0x47;
  fs.writeFileSync(validM2ts, m2tsBuf);
  assert.equal(await isValidMpegTsFile(validM2ts), true);

  // 4. Symlink escaping registered folder
  const outsideFile = path.join(outsideDir, 'escape.mp4');
  fs.writeFileSync(outsideFile, Buffer.alloc(128, 0x20));
  fs.symlinkSync(outsideFile, path.join(mediaDir, 'escape.mp4'));

  const folderStore = new JsonStore<string[]>(tmpDir, 'h3-folders', []);
  const svc = new LocalMediaService(folderStore);

  // Sensitive dirs rejected with uniform error
  for (const sensitive of [sshDir, '/etc']) {
    await assert.rejects(() => svc.addFolder(sensitive), /folder path is not allowed/);
  }

  // EASYPLAY_LOCAL_ROOTS allowlist enforcement
  const prevRoots = process.env.EASYPLAY_LOCAL_ROOTS;
  try {
    process.env.EASYPLAY_LOCAL_ROOTS = outsideDir;
    await assert.rejects(() => svc.addFolder(mediaDir), /folder path is not allowed/);
  } finally {
    if (prevRoots === undefined) delete process.env.EASYPLAY_LOCAL_ROOTS;
    else process.env.EASYPLAY_LOCAL_ROOTS = prevRoots;
  }

  // Register mediaDir and inspect scanned items
  await svc.addFolder(mediaDir);
  const items = await svc.listItems(true);
  const names = items.map((it) => it.name);
  assert.ok(names.includes('Clip.2024.ts'), 'valid MPEG-TS must be indexed');
  assert.ok(names.includes('Bluray.2024.m2ts'), 'valid M2TS must be indexed');
  assert.equal(names.includes('config.ts'), false, 'TypeScript .ts source must NEVER be indexed');
  assert.equal(names.includes('escape.mp4'), false, 'symlink escaping folder must NEVER be indexed');

  // Verify /api/local/stream/:id emits X-Content-Type-Options: nosniff
  const addRes = await fetch(`${base()}/api/local/folders`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path: mediaDir })
  });
  assert.equal(addRes.status, 200);
  const listRes = await fetch(`${base()}/api/local/items?refresh=1`);
  const listJson = (await listRes.json()) as { items: Array<{ id: string; name: string }> };
  const clip = listJson.items.find((x) => x.name === 'Clip.2024.ts');
  assert.ok(clip);
  const streamRes = await fetch(`${base()}/api/local/stream/${clip.id}`);
  assert.equal(streamRes.status, 200);
  assert.equal(streamRes.headers.get('x-content-type-options'), 'nosniff');
});

/* -------------------------------------------------------------------------- H5: unpng.ts Decompression Bomb */

test('Red-Team H5: unpackPngTs enforces 64 compressed iTXt chunk cap and 32 MB cumulative inflated byte cap', () => {
  // 1. >64 compressed iTXt chunks rejected
  const smallPayload = zlib.deflateSync(Buffer.alloc(188, 0x47));
  const manyChunks: Buffer[] = [];
  for (let i = 0; i < 65; i++) {
    const key = Buffer.from(`ts_${String(i).padStart(4, '0')}\0\x01\x00\0\0`, 'binary');
    manyChunks.push(makePngChunk('iTXt', Buffer.concat([key, smallPayload])));
  }
  assert.equal(unpackPngTs(makePngWithChunks(manyChunks)), null, '>64 compressed iTXt chunks must be rejected');

  // 2. 4 compressed iTXt chunks x 9 MB = 36 MB cumulative (>32 MB cap) rejected
  const nineMbCompressed = zlib.deflateSync(Buffer.alloc(9 * 1024 * 1024, 0x47));
  const bombChunks: Buffer[] = [];
  for (let i = 0; i < 4; i++) {
    const key = Buffer.from(`chunk_${i}\0\x01\x00\0\0`, 'binary');
    bombChunks.push(makePngChunk('iTXt', Buffer.concat([key, nineMbCompressed])));
  }
  assert.equal(unpackPngTs(makePngWithChunks(bombChunks)), null, '>32 MB cumulative iTXt bomb must be rejected');
});

/* -------------------------------------------------------------------------- H6: downloads.ts Bounds */

test('Red-Team H6: formatDashNumber clamps padStart <= 16 and downloads cap >8 MB manifest', async () => {
  assert.equal(formatDashNumber(7, '99999999'), '0000000000000007');
  assert.equal(formatDashNumber(42, '04'), '0042');
  assert.equal(formatDashNumber(1, '100000').length, 16);

  // Oversized manifest (>8 MB) fails gracefully instead of exhausting RAM
  const startRes = await fetch(`${base()}/api/downloads`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url: `http://127.0.0.1:${fixturePort}/huge.m3u8`, title: 'HugeManifest', type: 'hls' })
  });
  assert.equal(startRes.status, 201);
  const job = (await startRes.json()) as { id: string };
  let finalState = '';
  let finalError = '';
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 40));
    const list = (await (await fetch(`${base()}/api/downloads`)).json()) as Array<{ id: string; state: string; error?: string }>;
    const found = list.find((j) => j.id === job.id);
    if (found && (found.state === 'error' || found.state === 'done')) {
      finalState = found.state;
      finalError = found.error ?? '';
      break;
    }
  }
  assert.equal(finalState, 'error');
  assert.match(finalError, /limit|exceeds/i);
});

/* -------------------------------------------------------------------------- M1: publicSettings() Masking */

test('Red-Team M1: publicSettings masks ALL secrets & proxyUrl password and preserves them on masked write-back', async () => {
  const secrets = {
    accessPin: '8492',
    traktClientSecret: 'trakt-sec-xyz',
    opensubtitlesKey: 'os-key-xyz',
    subdlKey: 'subdl-key-xyz',
    subsourceKey: 'subsrc-key-xyz',
    omdbKey: 'omdb-key-xyz',
    mdblistKey: 'mdblist-key-xyz',
    proxyUrl: 'http://alice:SuperSecretPass99@proxy.example:8080'
  };

  try {
    handle.ctx.settings.update((s) => {
      s.aniListToken = 'anilist-tok-xyz';
      s.malToken = 'mal-tok-xyz';
      s.simklToken = 'simkl-tok-xyz';
    });

    const postRes = await fetch(`${base()}/api/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(secrets)
    });
    assert.equal(postRes.status, 200);
    const postText = await postRes.text();
    for (const raw of [...Object.values(secrets), 'SuperSecretPass99', 'anilist-tok-xyz', 'mal-tok-xyz', 'simkl-tok-xyz']) {
      assert.equal(postText.includes(raw), false, `POST /api/settings leaked raw secret: ${raw}`);
    }

    const getRes = await fetch(`${base()}/api/settings`);
    const getText = await getRes.text();
    const getJson = JSON.parse(getText) as Record<string, unknown>;
    assert.equal(getJson.accessPin, '\u2022\u2022\u2022\u2022');
    assert.equal(getJson.proxyUrl, 'http://alice:\u2022\u2022\u2022\u2022@proxy.example:8080');
    for (const raw of [...Object.values(secrets), 'SuperSecretPass99', 'anilist-tok-xyz', 'mal-tok-xyz', 'simkl-tok-xyz']) {
      assert.equal(getText.includes(raw), false, `GET /api/settings leaked raw secret: ${raw}`);
    }

    // Posting back masked values preserves stored raw secrets
    const roundtrip = await fetch(`${base()}/api/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        accessPin: getJson.accessPin,
        traktClientSecret: getJson.traktClientSecret,
        opensubtitlesKey: getJson.opensubtitlesKey,
        proxyUrl: getJson.proxyUrl
      })
    });
    assert.equal(roundtrip.status, 200);
    const stored = handle.ctx.settings.get();
    assert.equal(stored.accessPin, '8492');
    assert.equal(stored.traktClientSecret, 'trakt-sec-xyz');
    assert.equal(stored.opensubtitlesKey, 'os-key-xyz');
    assert.equal(stored.proxyUrl, secrets.proxyUrl);
  } finally {
    await fetch(`${base()}/api/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        accessPin: '',
        traktClientSecret: '',
        opensubtitlesKey: '',
        subdlKey: '',
        subsourceKey: '',
        omdbKey: '',
        mdblistKey: '',
        proxyUrl: ''
      })
    });
    handle.ctx.settings.update((s) => {
      delete s.aniListToken;
      delete s.malToken;
      delete s.simklToken;
    });
  }
});

/* -------------------------------------------------------------------------- M2: Stalker MAC Validation */

test('Red-Team M2: Stalker MAC regex & POST /api/iptv/playlists reject header/cookie injection', async () => {
  assert.equal(STALKER_MAC_RE.test('00:1a:79:ab:cd:ef'), true);
  assert.equal(validateStalkerMac('00:1a:79:ab:cd:ef'), '00:1A:79:AB:CD:EF');
  for (const badMac of ['00:1A:79:00:00:00; admin=1', '00:1A:79:00:00:00\r\nX-Inject: 1', 'GG:1A:79:00:00:00', '12345']) {
    assert.throws(() => validateStalkerMac(badMac), /invalid Stalker MAC/i);
    const res = await fetch(`${base()}/api/iptv/playlists`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'BadStalker', kind: 'stalker', url: 'https://portal.example', mac: badMac })
    });
    assert.equal(res.status, 400, `malicious MAC ${JSON.stringify(badMac)} must be rejected with 400`);
  }
});

/* -------------------------------------------------------------------------- M3: WatchParty & WS Register Hijack */

test('Red-Team M3: WatchParty membership/name enforcement, header/member caps & WS register hijack prevention', () => {
  const wp = new WatchPartyManager();
  const noisyHeaders: Record<string, string> = {
    host: 'evil.example',
    cookie: 'stolen=1',
    __proto__: 'polluted',
    'x-oversized': 'A'.repeat(2048)
  };
  for (let i = 0; i < 15; i++) noisyHeaders[`x-hdr-${i}`] = `val-${i}`;
  const created = wp.create({ url: 'https://cdn.example/video.m3u8', headers: noisyHeaders, hostName: 'HostUser' });
  const room = wp.get(created.code)!;
  const rh = room.headers ?? {};
  assert.ok(Object.keys(rh).length <= MAX_PARTY_HEADERS, 'headers capped at MAX_PARTY_HEADERS');
  assert.equal(rh.host, undefined);
  assert.equal(rh.cookie, undefined);
  assert.equal(rh['x-oversized'], undefined);

  const makeMockWs = () => {
    const sent: Array<Record<string, unknown>> = [];
    const ws = {
      readyState: WebSocket.OPEN,
      send: (raw: string) => sent.push(JSON.parse(raw) as Record<string, unknown>)
    } as unknown as WebSocket;
    return { ws, sent };
  };

  // Non-member cannot chat
  const outsider = makeMockWs();
  wp.handleWsMessage(outsider.ws, { op: 'party:chat', data: { code: created.code, name: 'Ghost', text: 'hijack' } });
  assert.ok(outsider.sent.some((m) => m.type === 'party:error'), 'non-member chat must return party:error');

  // Registered member cannot spoof another user's display name in chat
  const alice = makeMockWs();
  wp.handleWsMessage(alice.ws, { op: 'party:join', data: { code: created.code, name: 'Alice' } });
  wp.handleWsMessage(alice.ws, { op: 'party:chat', data: { code: created.code, name: 'SpoofedAdmin', text: 'hello' } });
  const chatMsg = alice.sent.find((m) => m.type === 'party:chat') as { data?: { name?: string; text?: string } } | undefined;
  assert.equal(chatMsg?.data?.name, 'Alice', 'chat must use registered member name, never client-supplied name');

  // Room enforces MAX_MEMBERS_PER_ROOM = 32
  for (let i = 1; i < MAX_MEMBERS_PER_ROOM; i++) {
    const m = makeMockWs();
    wp.handleWsMessage(m.ws, { op: 'party:join', data: { code: created.code, name: `Guest${i}` } });
  }
  const extra = makeMockWs();
  wp.handleWsMessage(extra.ws, { op: 'party:join', data: { code: created.code, name: 'Overflow' } });
  assert.ok(extra.sent.some((m) => m.type === 'party:error'), '33rd member must be rejected');
  wp.close();

  // ClientRegistry rejects active ID hijack by another open socket
  const reg = new ClientRegistry();
  const s1 = makeMockWs();
  const s2 = makeMockWs();
  assert.equal(reg.add(s1.ws, 'tv-living-room', 'Living Room TV', 'tv'), true);
  assert.equal(reg.add(s2.ws, 'tv-living-room', 'Attacker', 'browser'), false, 'active client id cannot be hijacked');
  assert.equal(reg.nameOf('tv-living-room'), 'Living Room TV');
  assert.equal(reg.add(s2.ws, '__proto__', 'Proto', 'browser'), false, 'prototype key rejected');
});

/* -------------------------------------------------------------------------- M4: Zip Caps, Prototype Pollution, Semaphore */

test('Red-Team M4: zip entry cap, prototype pollution rejection on stores, and Semaphore concurrency cap', async () => {
  // 1. ZIP with >16 non-subtitle entries terminates safely at cap
  const badEntries = Array.from({ length: 24 }, (_, i) => ({
    name: `junk_${i}.bin`,
    method: 0,
    data: Buffer.from('xxxx')
  }));
  badEntries.push({ name: 'too_late.srt', method: 0, data: Buffer.from('1\n00:00:01,000 --> 00:00:02,000\nHi\n') });
  assert.equal(firstSubtitleEntry(makeFakeZip(badEntries)), null, 'entry past 16-attempt cap must not be processed');

  // 2. Prototype pollution keys rejected across API routes
  assert.equal(isSafeKey('__proto__'), false);
  assert.equal(isSafeKey('constructor'), false);
  assert.equal(isSafeKey('prototype'), false);

  for (const badKey of ['__proto__', 'constructor', 'prototype']) {
    const rResume = await fetch(`${base()}/api/resume/${badKey}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'https://example.com/a.mp4', position: 10 })
    });
    assert.equal(rResume.status, 400);

    const rIntro = await fetch(`${base()}/api/intros`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key: badKey, start: 10, end: 90 })
    });
    assert.equal(rIntro.status, 400);

    const rRule = await fetch(`${base()}/api/site-rules`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ host: badKey, adblock: false })
    });
    assert.equal(rRule.status, 400);
  }
  assert.equal(({} as Record<string, unknown>).polluted, undefined);

  // 3. Semaphore enforces max concurrency + queue cap
  const sem = new Semaphore(2, 1);
  const rel1 = await sem.acquire();
  const rel2 = await sem.acquire();
  const queued = sem.acquire();
  await assert.rejects(() => sem.acquire(), /concurrency limit/i);
  rel1();
  const rel3 = await queued;
  rel2();
  rel3();
  assert.equal(sem.inUse, 0);
});

/* -------------------------------------------------------------------------- M5: SOCKS5 Framing Bounds */

test('Red-Team M5: socksConnect rejects >255 auth/host fields and >1024B handshake flood', async () => {
  await assert.rejects(
    () => socksConnect({ host: '127.0.0.1', port: 1080 }, { host: 'a'.repeat(256), port: 80 }, 2000),
    /host length invalid/i
  );
  await assert.rejects(
    () => socksConnect({ host: '127.0.0.1', port: 1080, user: 'u'.repeat(256), pass: 'x' }, { host: 'example.com', port: 80 }, 2000),
    /username exceeds 255/i
  );
  await assert.rejects(
    () => socksConnect({ host: '127.0.0.1', port: 1080, user: 'alice', pass: 'p'.repeat(256) }, { host: 'example.com', port: 80 }, 2000),
    /password exceeds 255/i
  );

  // Malicious SOCKS5 server blasting 2 KB during greeting
  const floodSrv = net.createServer((sock) => {
    sock.once('data', () => {
      sock.write(Buffer.alloc(2048, 0x05));
    });
  });
  await new Promise<void>((r) => floodSrv.listen(0, '127.0.0.1', r));
  const floodPort = (floodSrv.address() as { port: number }).port;
  try {
    await assert.rejects(
      () => socksConnect({ host: '127.0.0.1', port: floodPort }, { host: 'example.com', port: 80 }, 2000),
      /overflow|unsupported|reply|eof/i
    );
  } finally {
    await new Promise<void>((r) => floodSrv.close(() => r()));
  }
});

/* -------------------------------------------------------------------------- M6: Zero Personal Defaults & TLS */

test('Red-Team M6: DEFAULT_AIO_URL is empty, ignoreHTTPSErrors defaults false, DSH_HOME removed', () => {
  assert.equal(DEFAULT_AIO_URL, '');
  const prevDsh = process.env.DSH_HOME;
  const prevLow = process.env.EASYPLAY_LOW_PROC;
  const prevTls = process.env.EASYPLAY_INSECURE_TLS;
  try {
    delete process.env.EASYPLAY_LOW_PROC;
    delete process.env.EASYPLAY_INSECURE_TLS;
    process.env.DSH_HOME = '/tmp/internal-dsh';
    assert.equal(isLowProcEnv(), false, 'DSH_HOME must not trigger low-proc mode');
    assert.equal(launchOptions().ignoreHTTPSErrors, false, 'TLS validation must be enabled by default');
  } finally {
    if (prevDsh === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prevDsh;
    if (prevLow === undefined) delete process.env.EASYPLAY_LOW_PROC; else process.env.EASYPLAY_LOW_PROC = prevLow;
    if (prevTls === undefined) delete process.env.EASYPLAY_INSECURE_TLS; else process.env.EASYPLAY_INSECURE_TLS = prevTls;
  }
});

/* -------------------------------------------------------------------------- P0 #1: IPTV Health Mask & Duplicate URL IDs */

test('Perf P0 #1: IPTV duplicate URLs get distinct channel IDs and queryChannels applies healthMask modes 0..3', async () => {
  const addPl = await fetch(`${base()}/api/iptv/playlists`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'DupTest', kind: 'm3u', url: `http://127.0.0.1:${fixturePort}/dup-channels.m3u` })
  });
  assert.equal(addPl.status, 201);
  const pl = (await addPl.json()) as { id: string; channelCount: number };
  assert.equal(pl.channelCount, 3);

  const chAll = (await (await fetch(`${base()}/api/iptv/channels?playlistId=${pl.id}&show=all`)).json()) as {
    channels: Array<{ id: string; name: string }>;
    total: number;
  };
  assert.equal(chAll.total, 3);
  const ids = chAll.channels.map((c) => c.id);
  assert.equal(new Set(ids).size, 3, 'duplicate URL channels must have distinct deterministic IDs');

  // Mark channel 0 working, channel 1 offline
  handle.ctx.health.markWorking(ids[0]);
  handle.ctx.health['store'].update((m) => {
    m[ids[1]] = { ok: false, at: Date.now() };
  });

  const hideOff = (await (await fetch(`${base()}/api/iptv/channels?playlistId=${pl.id}`)).json()) as {
    channels: Array<{ id: string }>;
    total: number;
    hidden: number;
    workingCount: number;
  };
  assert.equal(hideOff.total, 2);
  assert.equal(hideOff.hidden, 1);
  assert.equal(hideOff.workingCount, 1);
  assert.equal(hideOff.channels.some((c) => c.id === ids[1]), false);

  const workOnly = (await (await fetch(`${base()}/api/iptv/channels?playlistId=${pl.id}&show=working`)).json()) as {
    channels: Array<{ id: string }>;
    total: number;
  };
  assert.equal(workOnly.total, 1);
  assert.equal(workOnly.channels[0]?.id, ids[0]);

  const offOnly = (await (await fetch(`${base()}/api/iptv/channels?playlistId=${pl.id}&show=offline`)).json()) as {
    channels: Array<{ id: string }>;
    total: number;
  };
  assert.equal(offOnly.total, 1);
  assert.equal(offOnly.channels[0]?.id, ids[1]);
});

/* -------------------------------------------------------------------------- 1,050+ Adversarial Chaos Fuzz Cases */

test('Red-Team Chaos Fuzz: 1,050+ deterministic adversarial inputs never crash, bypass SSRF, or leak bad outputs', () => {
  // Deterministic PRNG (Mulberry32)
  let seed = 0x51eed123;
  const rand = (): number => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const alphabet = 'abcdef0123456789.:/\\@%?#[];\r\n\t\0xyz-_+~';
  const randStr = (maxLen: number): string => {
    const len = Math.floor(rand() * maxLen);
    let out = '';
    for (let i = 0; i < len; i++) out += alphabet[Math.floor(rand() * alphabet.length)];
    return out;
  };

  let cases = 0;

  // 1. 250 fuzzed SSRF URLs & IPs
  const prefixes = ['http://', 'https://', 'file://', 'gopher://', 'javascript:', 'http://169.254.169.254/', 'http://[::ffff:a9fe:a9fe]/', 'http://127.0.0.1/', ''];
  for (let i = 0; i < 250; i++) {
    const pfx = prefixes[i % prefixes.length];
    const candidate = pfx + randStr(48);
    const res = isBlockedUrlTarget(candidate, { allowLoopback: false });
    if (pfx === 'file://' || pfx === 'gopher://' || pfx === 'javascript:' || pfx.includes('169.254.169.254') || pfx.includes('a9fe:a9fe') || pfx.includes('127.0.0.1')) {
      assert.ok(res !== null, `fuzzed dangerous URL must stay blocked: ${candidate}`);
    }
    isBlockedIp(randStr(40));
    cases += 1;
  }

  // 2. 200 fuzzed Host headers
  for (let i = 0; i < 200; i++) {
    const raw = randStr(40);
    const ok = validateHostHeader(raw);
    if (ok !== null) {
      assert.equal(/[\r\n\s/@\\]/.test(ok), false, `validateHostHeader accepted unsafe host: ${JSON.stringify(ok)}`);
    }
    cases += 1;
  }

  // 3. 150 fuzzed Stalker MAC addresses
  for (let i = 0; i < 150; i++) {
    const raw = randStr(32);
    try {
      const mac = validateStalkerMac(raw);
      assert.match(mac, /^([0-9A-F]{2}:){5}[0-9A-F]{2}$/);
    } catch {
      /* expected for invalid MACs */
    }
    cases += 1;
  }

  // 4. 150 fuzzed PNG & ZIP binary buffers
  for (let i = 0; i < 150; i++) {
    const len = Math.floor(rand() * 128);
    const buf = Buffer.alloc(len);
    for (let j = 0; j < len; j++) buf[j] = Math.floor(rand() * 256);
    assert.doesNotThrow(() => unpackPngTs(buf));
    assert.doesNotThrow(() => firstSubtitleEntry(buf));
    cases += 1;
  }

  // 5. 150 fuzzed AIOMetadata URLs
  for (let i = 0; i < 150; i++) {
    const raw = (i % 3 === 0 ? 'stremio://' : i % 3 === 1 ? 'https://' : '') + randStr(48);
    const cleaned = cleanAioUrl(raw);
    if (cleaned) assert.match(cleaned, /^https?:\/\//i);
    cases += 1;
  }

  // 6. 150 fuzzed local media filenames
  for (let i = 0; i < 150; i++) {
    const raw = randStr(48) + (i % 2 === 0 ? '.mkv' : '.mp4');
    const parsed = parseLocalMediaFilename(raw);
    assert.equal(typeof parsed.title, 'string');
    assert.equal(typeof parsed.ext, 'string');
    cases += 1;
  }

  assert.ok(cases >= 1050, `expected >= 1050 chaos fuzz cases, ran ${cases}`);
});
