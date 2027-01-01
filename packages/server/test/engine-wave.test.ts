import { test } from 'node:test';
import assert from 'node:assert/strict';
import { StreamRacer } from '../src/engine/racer.js';
import { HostStatsTracker } from '../src/engine/racer-stats.js';
import { parseManifestProbeJs, scoreRaceCandidate } from '../src/engine/racer-probe.js';
import {
  rewriteAndExtractM3u8,
  rewriteAndExtractM3u8Js,
  rewriteM3u8,
  rewriteMpd,
  rewriteMpdJs
} from '../src/proxy/manifests.js';
import { buildReqHeaders, metaFromHeaders, sanitizeProxyContentType } from '../src/proxy/upstream.js';
import { assertSafeUrl, isBlockedUrlTarget } from '../src/ssrf.js';
import { sortCloudItems } from '../src/debrid-providers.js';
import { envelope, estimateOffsetAdvancedJs, estimateOffsetJs, parseVttCuesJs } from '../src/subsync.js';
import { createLogger } from '../src/util.js';

function makeRacer(): StreamRacer {
  return new StreamRacer(
    {} as never,
    {} as never,
    { blocked: () => false } as never,
    createLogger('engine-wave-test'),
    () => undefined,
    () => ({}),
    () => false
  );
}

test('engine-wave: empty race result keeps optional winner and cancel semantics', async () => {
  const racer = makeRacer();
  const empty = await racer.race({ sites: [] });
  assert.equal(empty.ok, false);
  assert.equal(empty.winner, undefined);
  assert.deepEqual(empty.backups, []);
  assert.equal(empty.tried, 0);
  assert.equal(empty.error, 'No candidate sites');

  const ac = new AbortController();
  ac.abort();
  const canceled = await racer.race({ sites: [], signal: ac.signal });
  assert.equal(canceled.ok, false);
  assert.equal(canceled.winner, undefined);
  assert.deepEqual(canceled.backups, []);
  assert.equal(canceled.error, 'Race canceled');
});

test('engine-wave: race cache filters by maxQuality/profile and tags fresh hits as cache', async () => {
  const racer = makeRacer();
  const base = {
    type: 'hls' as const,
    host: 'cdn.example.com',
    siteUrl: 'https://cdn.example.com/x.m3u8',
    pageUrl: 'https://cdn.example.com/x.m3u8',
    bandwidth: 5_000_000,
    ttfbMs: 5,
    elapsedMs: 10,
    score: 1,
    via: 'addon' as const
  };
  const winner = { ...base, url: 'https://cdn.example.com/4k.m3u8', qualityHeight: 2160, qualityLabel: '4K', score: 900, meta: { hdr: 'DV' as const, cached: true } };
  const backup1080 = { ...base, url: 'https://cdn.example.com/1080.m3u8', qualityHeight: 1080, qualityLabel: '1080p', score: 800, meta: { hdr: 'HDR10' as const, cached: true } };
  const backup720 = { ...base, url: 'https://cdn.example.com/720.m3u8', qualityHeight: 720, qualityLabel: '720p', score: 700, meta: {}, host: 'cdn2.example.com' };
  racer.putCache('wave-cache', winner, [backup1080, backup720], false, false);

  assert.equal(racer.peekCached('wave-cache')?.winner.qualityHeight, 2160);
  const capped = racer.peekCached('wave-cache', { maxQuality: 1080 });
  assert.equal(capped?.winner.qualityHeight, 1080);
  assert.equal(capped?.winner.via, 'cache');
  assert.deepEqual(capped?.backups.map((b) => b.qualityHeight), [720]);
  const noDv = racer.peekCached('wave-cache', { autoPlayProfile: { enabled: true, avoidDolbyVision: true } });
  assert.equal(noDv?.winner.qualityHeight, 1080);
  assert.equal(racer.peekCached('missing'), null);

  const checked = await racer.checkCache('wave-cache', 1080, Date.now(), undefined, false);
  assert.equal(checked?.winner.qualityHeight, 1080);
  assert.equal(checked?.winner.via, 'cache');
  assert.equal(checked?.backups.length, 1);
  assert.equal(racer.peekCached('wave-cache', { maxQuality: 480 }), null);
});

test('engine-wave: host stats incremental totals match restored tracker and winRate stem lookup works', () => {
  const rules = { 'foo.example.com': { wins: 3, fails: 1 }, 'blocked.example.com': { challenged: true } };
  const tracker = new HostStatsTracker(() => rules as never);
  assert.ok(Math.abs(tracker.winRateFor('www.foo.example.com') - 4 / 6) < 1e-9);
  assert.equal(tracker.hostPriority('blocked.example.com'), -1000);
  for (let i = 0; i < 300; i++) tracker.recordHostOutcome(`h${i}.example.com`, 'win', 100 + i, 1080, 50);
  tracker.recordHostOutcome('h0.example.com', 'fail');
  const snapshot = tracker.getHostStats();
  const restored = new HostStatsTracker(() => ({} as never), { get: () => snapshot, set: () => undefined });
  for (let i = 0; i < 12; i++) {
    const host = `h${i * 25}.example.com`;
    assert.equal(tracker.hostPriority(host), restored.hostPriority(host), host);
  }
});

test('engine-wave: SSRF policy matrix handles loopback/private/env overrides and assertSafeUrl returns parsed URL', () => {
  const savedLoop = process.env.EASYPLAY_ALLOW_LOOPBACK_PROXY;
  const savedPriv = process.env.EASYPLAY_ALLOW_PRIVATE_PROXY;
  const restore = (name: string, value: string | undefined): void => {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  };
  try {
    delete process.env.EASYPLAY_ALLOW_LOOPBACK_PROXY;
    delete process.env.EASYPLAY_ALLOW_PRIVATE_PROXY;
    assert.match(isBlockedUrlTarget('http://127.0.0.1/x') ?? '', /loopback/);
    assert.equal(isBlockedUrlTarget('http://127.0.0.1/x', { allowLoopback: true }), null);
    assert.match(isBlockedUrlTarget('http://192.168.1.5/x') ?? '', /private/);
    assert.equal(isBlockedUrlTarget('http://192.168.1.5/x', { allowPrivate: true }), null);
    assert.match(isBlockedUrlTarget('http://192.168.1.5/x', { allowLoopback: true }) ?? '', /private/);
    assert.equal(isBlockedUrlTarget('http://192.168.1.5/x', { allowPrivate: true, allowEnvOverride: false }), null);

    process.env.EASYPLAY_ALLOW_LOOPBACK_PROXY = '1';
    assert.equal(isBlockedUrlTarget('http://127.0.0.1/x'), null);
    assert.match(isBlockedUrlTarget('http://127.0.0.1/x', { allowEnvOverride: false }) ?? '', /loopback/);
    process.env.EASYPLAY_ALLOW_LOOPBACK_PROXY = '0';
    process.env.EASYPLAY_ALLOW_PRIVATE_PROXY = '1';
    assert.equal(isBlockedUrlTarget('http://192.168.1.5/x'), null);
    assert.match(isBlockedUrlTarget('http://192.168.1.5/x', { allowEnvOverride: false }) ?? '', /private/);
    delete process.env.EASYPLAY_ALLOW_PRIVATE_PROXY;

    const parsed = assertSafeUrl('http://127.0.0.1:8080/x', { allowLoopback: true });
    assert.equal(parsed.hostname, '127.0.0.1');
    assert.equal(parsed.port, '8080');
    assert.equal(assertSafeUrl('https://cdn.example.com/stream.m3u8').hostname, 'cdn.example.com');
    assert.throws(() => assertSafeUrl('file:///etc/passwd'), /only http/);
    assert.throws(() => assertSafeUrl('http://169.254.169.254/latest/meta-data/'), /link-local/);
    assert.equal(isBlockedUrlTarget('http://exam\nple.com/'), 'invalid URL');
  } finally {
    restore('EASYPLAY_ALLOW_LOOPBACK_PROXY', savedLoop);
    restore('EASYPLAY_ALLOW_PRIVATE_PROXY', savedPriv);
  }
});

test('engine-wave: manifest rewrites keep parity across entry points and same-host cookie scoping', () => {
  const vod = [
    '#EXTM3U',
    '#EXT-X-MAP:URI="init.mp4"',
    '#EXT-X-KEY:METHOD=AES-128,URI="/key.bin"',
    '#EXTINF:4.0,',
    'seg0.ts',
    '#EXTINF:4.0,',
    'http://[bad',
    '#EXTINF:4.0,',
    'https://other.example.com/seg1.ts',
    '#EXT-X-ENDLIST',
    ''
  ].join('\n');
  const base = 'https://cdn.example.com/vod/index.m3u8';
  const args = [vod, base, 'UA', 'https://ref.example.com', 'https://origin.example.com', 'pin1', 'sid=1'] as const;
  const combined = rewriteAndExtractM3u8(...args);
  assert.deepEqual(combined, rewriteAndExtractM3u8Js(...args));
  assert.equal(combined.initUrl, 'https://cdn.example.com/vod/init.mp4');
  assert.deepEqual(combined.segUrls, ['https://cdn.example.com/vod/seg0.ts', 'https://other.example.com/seg1.ts']);
  assert.equal(combined.isVod, true);
  assert.equal(combined.isMaster, false);
  const rewritten = rewriteM3u8(...args);
  assert.equal(rewritten, combined.rewritten);
  assert.ok(rewritten.includes('ck=sid%3D1'));
  const lines = rewritten.split('\n');
  const sameHostLine = lines.find((l) => l.includes('seg0.ts')) ?? '';
  const otherHostLine = lines.find((l) => l.includes('seg1.ts')) ?? '';
  assert.ok(sameHostLine.includes('ck=sid%3D1'));
  assert.ok(!otherHostLine.includes('ck='));
  assert.ok(rewritten.includes('http://[bad'));

  const mpd = '<MPD type="static"><Period><AdaptationSet mimeType="video/mp4" height="1080"><BaseURL>https://cdn.example.com/</BaseURL><Representation id="v1" width="1920" height="1080" bandwidth="5000000"><SegmentTemplate initialization="init-$RepresentationID$.mp4" media="seg-$Number%05d$.m4s" startNumber="1"/></Representation></AdaptationSet></Period></MPD>';
  assert.equal(rewriteMpd(mpd, base, 'UA', 'https://ref.example.com', 'https://origin.example.com', 'pin1', 'sid=1'), rewriteMpdJs(mpd, base, 'UA', 'https://ref.example.com', 'https://origin.example.com', 'pin1', 'sid=1'));
});

test('engine-wave: manifest probes and candidate scoring handle master/DASH/malformed inputs', () => {
  assert.equal(parseManifestProbeJs('not a manifest', '').kind, 'unknown');
  const master = parseManifestProbeJs(
    '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=9000000,RESOLUTION=3840x2160\n4k.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720\n720.m3u8\n',
    'https://cdn.example.com/master.m3u8'
  );
  assert.equal(master.kind, 'hls');
  assert.equal(master.isMaster, true);
  assert.equal(master.maxHeight, 2160);
  assert.equal(master.bestVariantUrl, 'https://cdn.example.com/4k.m3u8');
  const dash = parseManifestProbeJs(
    '<?xml version="1.0"?><MPD type="static" mediaPresentationDuration="PT1H2M3S"><!-- comment --><Period><AdaptationSet mimeType="video/mp4"><Representation width="1920" height="1080" bandwidth="5000000"/></AdaptationSet></Period></MPD>',
    'https://cdn.example.com/a.mpd'
  );
  assert.equal(dash.kind, 'dash');
  assert.equal(dash.isVod, true);
  assert.equal(dash.maxHeight, 1080);
  assert.equal(dash.totalDurationSec, 3723);

  const slow4k = scoreRaceCandidate({ qualityHeight: 2160, bandwidth: 8_000_000, ttfbMs: 900, elapsedMs: 2000 }, { maxQuality: 2160 });
  const fast720 = scoreRaceCandidate({ qualityHeight: 720, bandwidth: 2_000_000, ttfbMs: 10, elapsedMs: 10 }, { maxQuality: 2160 });
  assert.ok(slow4k > fast720);
});

test('engine-wave: cloud sort precomputes keys, preserves input, and orders status/date/size/name', () => {
  const mk = (id: string, status: 'ready' | 'downloading' | 'error', addedAt: string, sizeBytes: number, name: string) => ({
    id, provider: 'realdebrid' as const, name, status, addedAt, sizeBytes, streamType: 'mp4' as const, link: `https://example.com/${id}`
  });
  const items = [
    mk('r1', 'ready', '2024-01-01T00:00:00Z', 100, 'beta'),
    mk('r2', 'ready', '2024-01-01T00:00:00Z', 100, 'alpha'),
    mk('r3', 'ready', '2024-01-01T00:00:00Z', 200, 'zeta'),
    mk('r4', 'ready', '2024-01-02T00:00:00Z', 50, 'a'),
    mk('d1', 'downloading', '2025-01-01T00:00:00Z', 900, 'fresh'),
    mk('e1', 'error', '2025-01-02T00:00:00Z', 900, 'broken')
  ];
  const snapshot = items.map((i) => i.id);
  const sorted = sortCloudItems(items);
  assert.deepEqual(sorted.map((i) => i.id), ['r4', 'r3', 'r2', 'r1', 'd1', 'e1']);
  assert.deepEqual(items.map((i) => i.id), snapshot);
});

test('engine-wave: proxy header sanitization and metadata roundtrip', () => {
  assert.deepEqual(sanitizeProxyContentType('text/html; charset=utf-8'), { contentType: 'application/octet-stream', attachment: true });
  assert.deepEqual(sanitizeProxyContentType(undefined), { contentType: 'application/octet-stream', attachment: false });
  assert.deepEqual(sanitizeProxyContentType('application/dash+xml', { isDashMpd: true }), {
    contentType: 'application/dash+xml; charset=utf-8',
    attachment: false
  });
  assert.deepEqual(sanitizeProxyContentType('application/vnd.apple.mpegurl'), {
    contentType: 'application/vnd.apple.mpegurl',
    attachment: false
  });
  const meta = metaFromHeaders({ 'User-Agent': 'UA', Referer: 'https://a.example.com/page', Cookie: 'sid=1' });
  assert.deepEqual(meta, { ua: 'UA', ref: 'https://a.example.com/page', origin: 'https://a.example.com', ck: 'sid=1' });
  assert.deepEqual(buildReqHeaders(meta, 'bytes=0-9'), {
    range: 'bytes=0-9',
    'user-agent': 'UA',
    referer: 'https://a.example.com/page',
    origin: 'https://a.example.com',
    cookie: 'sid=1'
  });
});

test('engine-wave: subtitle VTT parsing and typed-array PCM path match odd-offset buffers', () => {
  const vtt = [
    'WEBVTT',
    '',
    'NOTE ignore this cue',
    '00:00:00.000 --> 00:00:02.000',
    '',
    '00:00:02.000 --> 00:00:03.500',
    'Speech one',
    '',
    'bad line',
    '00:00:04.000 --> 00:00:05.000',
    'Speech two',
    ''
  ].join('\n');
  const cues = parseVttCuesJs(vtt);
  assert.deepEqual(cues, [{ start: 2, end: 3.5 }, { start: 4, end: 5 }]);

  const pcm = Buffer.alloc(8000 * 2 * 6);
  for (let i = 0; i < pcm.length / 2; i++) {
    const t = i / 8000;
    const v = Math.max(0, Math.sin(2 * Math.PI * 220 * t)) * 0.3;
    pcm.writeInt16LE(Math.round(v * 32767), i * 2);
  }
  const fastEnv = envelope(pcm);
  const oddPcm = Buffer.concat([Buffer.from([0]), pcm]).subarray(1);
  assert.equal(oddPcm.byteOffset & 1, 1);
  assert.deepEqual(Array.from(envelope(oddPcm)), Array.from(fastEnv));
  assert.deepEqual(estimateOffsetJs(oddPcm, cues, 10), estimateOffsetJs(pcm, cues, 10));
  assert.deepEqual(estimateOffsetAdvancedJs(oddPcm, cues, 10), estimateOffsetAdvancedJs(pcm, cues, 10));
  assert.deepEqual(envelope(Buffer.alloc(0)), new Float32Array(0));
});
