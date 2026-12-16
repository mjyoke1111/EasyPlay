import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyHostProbeResults,
  applyRaceOutcome,
  rankStandaloneSites,
  type HostStatEntry
} from '../src/standalone/racer';

test('applyRaceOutcome tracks EWMA speed, httpWins, and challenge/failure cooldowns', () => {
  const now = 1_700_000_000_000;
  const stats: Record<string, HostStatEntry> = {};

  applyRaceOutcome(stats, { host: 'www.z-fast.example', outcome: 'win', ms: 620, height: 1080, via: 'http' }, now);
  applyRaceOutcome(stats, { host: 'z-fast.example', outcome: 'win', ms: 400, height: 2160, via: 'http' }, now + 1000);
  const fast = stats['z-fast.example'];
  assert.ok(fast);
  assert.equal(fast.wins, 2);
  assert.equal(fast.httpWins, 2);
  assert.equal(fast.avgMs, 510);
  // EWMA 620 * 0.65 + 400 * 0.35 = 403 + 140 = 543
  assert.equal(fast.ewmaTtfbMs, 543);
  assert.equal(fast.probeOk, true);
  assert.equal(fast.cooldownUntil, 0);

  applyRaceOutcome(stats, { host: 'a-blocked.example', outcome: 'challenged', ms: 200, via: 'browser' }, now);
  assert.equal(stats['a-blocked.example'].fails, 1);
  assert.ok(stats['a-blocked.example'].challengedUntil > now);
  assert.ok(stats['a-blocked.example'].cooldownUntil > now);

  applyRaceOutcome(stats, { host: 'dead-mirror.example', outcome: 'timeout', ms: 5000, via: 'browser' }, now);
  assert.equal(stats['dead-mirror.example'].cooldownUntil, 0);
  applyRaceOutcome(stats, { host: 'dead-mirror.example', outcome: 'fail', ms: 1200, via: 'browser' }, now + 500);
  assert.ok(stats['dead-mirror.example'].cooldownUntil > now);
});

test('applyHostProbeResults ranks fast probed cold mirrors ahead of slow, dead, and alphabetical hosts', () => {
  const now = 1_700_000_100_000;
  const stats: Record<string, HostStatEntry> = {};
  applyHostProbeResults(stats, {
    'a-slow.example': { ok: true, ms: 2400, status: 200, challenged: false },
    'b-dead.example': { ok: false, ms: 90, status: 503, challenged: false },
    'c-waf.example': { ok: true, ms: 120, status: 403, challenged: true },
    'z-snappy.example': { ok: true, ms: 140, status: 200, challenged: false }
  }, now);

  const sites = [
    { url: 'https://a-slow.example/e/tt1', host: 'a-slow.example' },
    { url: 'https://b-dead.example/e/tt1', host: 'b-dead.example' },
    { url: 'https://c-waf.example/e/tt1', host: 'c-waf.example' },
    { url: 'https://m-unknown.example/e/tt1', host: 'm-unknown.example' },
    { url: 'https://z-snappy.example/e/tt1', host: 'z-snappy.example' }
  ];
  const ranked = rankStandaloneSites(sites, stats, '', now);
  assert.deepEqual(
    ranked.map((s) => s.host),
    ['z-snappy.example', 'm-unknown.example', 'a-slow.example', 'b-dead.example', 'c-waf.example']
  );
});

test('rankStandaloneSites marks httpFast, honors healthy sticky host, and bypasses challenged sticky host', () => {
  const now = 1_700_000_200_000;
  const stats: Record<string, HostStatEntry> = {};
  applyRaceOutcome(stats, { host: 'fast-http.example', outcome: 'win', ms: 480, height: 1080, via: 'http' }, now);
  applyRaceOutcome(stats, { host: 'slower-web.example', outcome: 'win', ms: 3200, height: 1080, via: 'browser' }, now);
  applyRaceOutcome(stats, { host: 'broken-sticky.example', outcome: 'challenged', ms: 150, via: 'browser' }, now);

  const sites = [
    { url: 'https://slower-web.example/1', host: 'slower-web.example' },
    { url: 'https://broken-sticky.example/1', host: 'broken-sticky.example' },
    { url: 'https://fast-http.example/1', host: 'fast-http.example' }
  ];

  // Healthy sticky host wins priority #1 even if slower than fast-http
  const stickyRanked = rankStandaloneSites(sites, stats, 'slower-web.example', now);
  assert.equal(stickyRanked[0].host, 'slower-web.example');
  assert.equal(stickyRanked.find((s) => s.host === 'fast-http.example')?.httpFast, true);
  assert.equal(stickyRanked.find((s) => s.host === 'slower-web.example')?.httpFast, undefined);

  // Challenged sticky host is automatically bypassed so fast-http runs first
  const bypassed = rankStandaloneSites(sites, stats, 'broken-sticky.example', now);
  assert.equal(bypassed[0].host, 'fast-http.example');
  assert.equal(bypassed[bypassed.length - 1].host, 'broken-sticky.example');
});
