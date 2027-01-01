import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as http from 'node:http';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Agent } from 'undici';
import { Blocklist } from '../src/hagezi.js';
import { StreamRacer, scoreRaceCandidate } from '../src/engine/racer.js';
import { createLogger } from '../src/util.js';

function startFixtureServer(): Promise<{ srv: http.Server; origin: string }> {
  const m3u8 = (res: http.ServerResponse, resLine: string) => {
    res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
    res.end(`#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=8000000,${resLine}\n/v.m3u8\n`);
  };
  const srv = http.createServer((req, res) => {
    const hostPort = req.headers.host ?? '127.0.0.1';
    const u = (req.url ?? '/').split('?')[0];
    if (u === '/1080.m3u8') return m3u8(res, 'RESOLUTION=1920x1080');
    if (u === '/1440.m3u8') return m3u8(res, 'RESOLUTION=2560x1440');
    if (u === '/2160.m3u8') return m3u8(res, 'RESOLUTION=3840x2160');
    if (u === '/720.m3u8') return m3u8(res, 'RESOLUTION=1280x720');
    if (u === '/480.m3u8') return m3u8(res, 'RESOLUTION=854x480');
    const html = (delay: number, stream: string) => {
      const t = setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200, { 'content-type': 'text/html' });
          res.end(`<html><body><video src="http://${hostPort}${stream}"></video></body></html>`);
        }
      }, delay);
      t.unref?.();
    };
    if (u === '/fast-1080') return html(20, '/1080.m3u8');
    if (u === '/fast-720') return html(20, '/720.m3u8');
    if (u === '/fast-4k') return html(20, '/2160.m3u8');
    if (u === '/slow-1440') return html(350, '/1440.m3u8');
    if (u === '/slow-4k') return html(400, '/2160.m3u8');
    if (u === '/slow-4k-3300') return html(3300, '/2160.m3u8');
    if (u === '/fail-4k') {
      const t = setTimeout(() => {
        if (!res.writableEnded) { res.writeHead(404); res.end(); }
      }, 100);
      t.unref?.();
      return;
    }
    if (u === '/hung-480' || u === '/hung-4k') {
      const t = setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200, { 'content-type': 'text/html' });
          res.end('<html><body>too late</body></html>');
        }
      }, 4500);
      t.unref?.();
      return;
    }
    res.writeHead(404);
    res.end();
  });
  return new Promise((resolve) => {
    srv.listen(0, '127.0.0.1', () => {
      resolve({ srv, origin: `http://127.0.0.1:${(srv.address() as { port: number }).port}` });
    });
  });
}

function makeRacer(agent: Agent, origin: string, browserAvailable = false): { racer: StreamRacer; cleanup: () => Promise<void> } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ep-racer-q-'));
  const fakeSite = {
    available: () => browserAvailable,
    why: () => '',
    list: () => [],
    get: () => undefined,
    close: async () => true,
    open: async (opts: { url: string }) => ({
      id: `fake-${Math.random().toString(36).slice(2)}`,
      url: opts.url,
      title: opts.url,
      step: 'ready',
      message: '',
      streams: [],
      subtitles: [],
      servers: [],
      hasVideo: false,
      blocked: 0,
      challenged: false
    })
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
  return {
    racer,
    cleanup: async () => {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}

let seq = 0;
const nextKey = (label: string): string => `q-order-${label}-${Date.now()}-${++seq}`;
const fast1080 = (origin: string) => ({ url: `${origin}/fast-1080`, host: 'fast-1080.test' });
const slow1440 = (origin: string) => ({ url: `${origin}/slow-1440`, host: 'slow-1440.test', maxHeight: 1440 });
const slow4k = (origin: string) => ({ url: `${origin}/slow-4k`, host: 'slow-4k.test', has4k: true, maxHeight: 2160 });

test('scoreRaceCandidate strictly orders tiers 2160 > 1440 > 1080 > 720 > 480', () => {
  const heights = [2160, 1440, 1080, 720, 480];
  const scores = heights.map((h) => scoreRaceCandidate({ qualityHeight: h, bandwidth: 5_000_000, ttfbMs: 400, elapsedMs: 900 }));
  for (let i = 0; i < scores.length - 1; i++) {
    assert.ok(scores[i] > scores[i + 1], `${heights[i]}p (${scores[i]}) must outrank ${heights[i + 1]}p (${scores[i + 1]})`);
  }
  // Even a fast 1080p must lose to a slow 1440p.
  const fast1080Score = scoreRaceCandidate({ qualityHeight: 1080, bandwidth: 8_000_000, ttfbMs: 20, elapsedMs: 30 });
  const slow1440Score = scoreRaceCandidate({ qualityHeight: 1440, bandwidth: 4_000_000, ttfbMs: 2500, elapsedMs: 4000 });
  assert.ok(slow1440Score > fast1080Score, 'slow 1440p must still outrank fast 1080p');
});

test('slow 4K beats fast 1080p; 1080p wins when no viable 4K exists', async () => {
  const { srv, origin } = await startFixtureServer();
  const agent = new Agent();
  const { racer, cleanup } = makeRacer(agent, origin);
  try {
    // 4K arrives ~400ms after the 20ms 1080p source but must still win.
    const res4k = await racer.race({
      sites: [slow4k(origin), fast1080(origin)],
      cacheKey: nextKey('slow-4k-vs-fast-1080'),
      allowLoopback: true
    });
    assert.equal(res4k.ok, true, res4k.error ?? 'race failed');
    assert.equal(res4k.winner?.qualityHeight, 2160, 'slower 4K must beat faster 1080p');
    assert.equal(res4k.winner?.host, 'slow-4k.test');

    // No viable 4K (UHD peer fails) => 1080p fallback wins promptly.
    const t0 = Date.now();
    const res1080 = await racer.race({
      sites: [
        { url: `${origin}/fail-4k`, host: 'fail-4k.test', has4k: true, maxHeight: 2160 },
        fast1080(origin)
      ],
      cacheKey: nextKey('no-viable-4k'),
      allowLoopback: true
    });
    const dt = Date.now() - t0;
    assert.equal(res1080.ok, true, res1080.error ?? 'race failed');
    assert.equal(res1080.winner?.qualityHeight, 1080, '1080p must win when 4K peer fails');
    assert.equal(res1080.winner?.host, 'fast-1080.test');
    assert.ok(dt < 1000, `expected prompt 1080p fallback after 4K failure, took ${dt}ms`);
  } finally {
    await cleanup();
    await agent.close();
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

test('1440p beats fast 1080p and explicit maxQuality caps are respected', async () => {
  const { srv, origin } = await startFixtureServer();
  const agent = new Agent();
  const { racer, cleanup } = makeRacer(agent, origin);
  try {
    // No cap: pending 1440p peer must not lose to an instant 1080p source.
    const res1440 = await racer.race({
      sites: [slow1440(origin), fast1080(origin)],
      cacheKey: nextKey('slow-1440-vs-fast-1080'),
      allowLoopback: true
    });
    assert.equal(res1440.ok, true, res1440.error ?? 'race failed');
    assert.equal(res1440.winner?.qualityHeight, 1440, '1440p must outrank fast 1080p');
    assert.equal(res1440.winner?.host, 'slow-1440.test');

    // maxQuality=1440: cached 1080p debrid candidate must yield to a pending 1440p source, and never exceed 1440.
    const capped1440 = await racer.race({
      sites: [{ ...slow4k(origin), maxHeight: 1440, host: 'slow-capped-1440.test' }],
      debridStreams: [
        {
          url: `${origin}/1080.m3u8`,
          label: 'Movie 1080p',
          provider: 'rd',
          sizeBytes: 200 * 1024 * 1024,
          meta: { cached: true }
        }
      ],
      maxQuality: 1440,
      mediaType: 'movie',
      cacheKey: nextKey('cap-1440'),
      allowLoopback: true
    });
    assert.equal(capped1440.ok, true, capped1440.error ?? 'capped 1440 race failed');
    assert.equal(capped1440.winner?.qualityHeight, 1440, 'maxQuality=1440 must prefer 1440p over instant 1080p');
    assert.ok((capped1440.winner?.qualityHeight ?? 0) <= 1440, 'winner must not exceed maxQuality');

    // maxQuality=1080: 1080p is the cap peak and settles immediately even with a UHD peer pending.
    const t0 = Date.now();
    const capped1080 = await racer.race({
      sites: [{ url: `${origin}/hung-4k`, host: 'hung-4k-cap.test', maxHeight: 2160 }, fast1080(origin)],
      maxQuality: 1080,
      cacheKey: nextKey('cap-1080'),
      allowLoopback: true
    });
    const dt = Date.now() - t0;
    assert.equal(capped1080.ok, true, capped1080.error ?? 'capped 1080 race failed');
    assert.equal(capped1080.winner?.qualityHeight, 1080);
    assert.ok(dt < 600, `cap 1080 should return as soon as capped peak is confirmed, took ${dt}ms`);

    // maxQuality=720: 4K/1080p sources are capped to 720 and nothing above cap is returned.
    const t1 = Date.now();
    const capped720 = await racer.race({
      sites: [slow4k(origin), fast1080(origin)],
      maxQuality: 720,
      cacheKey: nextKey('cap-720'),
      allowLoopback: true
    });
    const dt720 = Date.now() - t1;
    assert.equal(capped720.ok, true, capped720.error ?? 'capped 720 race failed');
    assert.equal(capped720.winner?.qualityHeight, 720, 'maxQuality=720 must cap reported height at 720');
    assert.ok(dt720 < 600, `cap 720 should settle immediately at cap peak, took ${dt720}ms`);
  } finally {
    await cleanup();
    await agent.close();
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

test('early return once best available tier is confirmed instead of waiting on lower-tier sources', async () => {
  const { srv, origin } = await startFixtureServer();
  const agent = new Agent();
  const { racer, cleanup } = makeRacer(agent, origin);
  try {
    // Lower-tier 480p source hangs 4.5s; confirmed 1080p must return without waiting on it.
    const t0 = Date.now();
    const res = await racer.race({
      sites: [
        fast1080(origin),
        { url: `${origin}/hung-480`, host: 'hung-480.test', maxHeight: 480 }
      ],
      cacheKey: nextKey('early-return-lower'),
      allowLoopback: true
    });
    const dt = Date.now() - t0;
    assert.equal(res.ok, true, res.error ?? 'race failed');
    assert.equal(res.winner?.qualityHeight, 1080);
    assert.equal(res.winner?.host, 'fast-1080.test');
    assert.ok(dt < 700, `expected early return without waiting on hung lower tier, took ${dt}ms`);

    // Confirmed 4K peak returns immediately even with another source still pending.
    const t1 = Date.now();
    const res4k = await racer.race({
      sites: [
        { url: `${origin}/fast-1080`, host: 'fast-1080-b.test' },
        { url: `${origin}/slow-4k`, host: 'slow-4k-peak.test', has4k: true, maxHeight: 2160 }
      ],
      cacheKey: nextKey('early-return-peak'),
      allowLoopback: true
    });
    assert.equal(res4k.ok, true, res4k.error ?? 'race failed');
    assert.equal(res4k.winner?.qualityHeight, 2160);
    assert.ok(Date.now() - t1 < 2500, '4K peak should end the race as soon as it is confirmed');
  } finally {
    await cleanup();
    await agent.close();
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

test('enumerate mode collects multiple results ordered by quality 2160 > 1440 > 1080 > 720 > 480', async () => {
  const { srv, origin } = await startFixtureServer();
  const addonSrv = http.createServer((req, res) => {
    if (req.url === '/manifest.json') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ id: 'test.enum.order', name: 'EnumOrder', version: '1.0.0', resources: ['stream'], types: ['movie'] }));
      return;
    }
    if (req.url?.startsWith('/stream/movie/')) {
      res.setHeader('content-type', 'application/json');
      // Deliberately shuffled (lowest first) to prove quality ordering, not arrival order.
      res.end(JSON.stringify({
        streams: [
          { name: '480p', title: '480p SD', url: `${origin}/480.m3u8` },
          { name: '1440p', title: '1440p QHD', url: `${origin}/1440.m3u8` },
          { name: '720p', title: '720p HD', url: `${origin}/720.m3u8` },
          { name: '4K UHD', title: '2160p HDR', url: `${origin}/2160.m3u8` },
          { name: '1080p', title: '1080p FHD', url: `${origin}/1080.m3u8` }
        ]
      }));
      return;
    }
    res.writeHead(404);
    res.end('{}');
  });
  await new Promise<void>((r) => addonSrv.listen(0, '127.0.0.1', () => r()));
  const addonUrl = `http://127.0.0.1:${(addonSrv.address() as { port: number }).port}/manifest.json`;
  const agent = new Agent();
  const { racer, cleanup } = makeRacer(agent, origin);
  try {
    const res = await racer.race({
      sites: [],
      imdb: 'tt0000001',
      mediaType: 'movie',
      streamAddons: [addonUrl],
      enumerate: true,
      maxResults: 10,
      allowLoopback: true
    });
    assert.equal(res.ok, true, res.error ?? 'enumerate race failed');
    assert.equal(res.winner?.qualityHeight, 2160);
    const ordered = [res.winner!, ...res.backups].map((c) => c.qualityHeight);
    assert.deepEqual(ordered.slice(0, 5), [2160, 1440, 1080, 720, 480], `expected quality-ordered enumerate results, got ${ordered.join(',')}`);
  } finally {
    await cleanup();
    await agent.close();
    await new Promise<void>((r) => addonSrv.close(() => r()));
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

test('cached 1080p is upgraded when a healthy 1440p source exists (uncapped and maxQuality=1440)', async () => {
  const { srv, origin } = await startFixtureServer();
  const agent = new Agent();
  const { racer, cleanup } = makeRacer(agent, origin);
  try {
    const key = nextKey('cache-upgrade-1440');
    const first = await racer.race({
      sites: [fast1080(origin)],
      cacheKey: key,
      allowLoopback: true
    });
    assert.equal(first.ok, true, first.error ?? 'first race failed');
    assert.equal(first.winner?.qualityHeight, 1080);

    const second = await racer.race({
      sites: [fast1080(origin), slow1440(origin)],
      cacheKey: key,
      allowLoopback: true
    });
    assert.equal(second.ok, true, second.error ?? 'upgrade race failed');
    assert.equal(second.winner?.qualityHeight, 1440, 'cached 1080p must yield to a healthy 1440p source');
    assert.equal(second.winner?.host, 'slow-1440.test');
    assert.notEqual(second.fromCache, true, 'cache must not short-circuit the 1440p upgrade race');

    // Capped race: cached 1080p must yield to a 1440-capable source under maxQuality=1440.
    const cappedKey = nextKey('cache-upgrade-1440-capped');
    const firstCapped = await racer.race({
      sites: [fast1080(origin)],
      maxQuality: 1440,
      cacheKey: cappedKey,
      allowLoopback: true
    });
    assert.equal(firstCapped.winner?.qualityHeight, 1080);
    const secondCapped = await racer.race({
      sites: [fast1080(origin), { ...slow4k(origin), host: 'slow-4k-capped.test', maxHeight: 2160 }],
      maxQuality: 1440,
      cacheKey: cappedKey,
      allowLoopback: true
    });
    assert.equal(secondCapped.ok, true, secondCapped.error ?? 'capped upgrade race failed');
    assert.equal(secondCapped.winner?.qualityHeight, 1440, 'capped cached 1080p must yield to 1440p-capable source');
    assert.equal(secondCapped.winner?.host, 'slow-4k-capped.test');
  } finally {
    await cleanup();
    await agent.close();
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

test('1440p source beyond the HTTP queue cap is scheduled under maxQuality=1440', async () => {
  const { srv, origin } = await startFixtureServer();
  const agent = new Agent();
  const { racer, cleanup } = makeRacer(agent, origin, false);
  try {
    const sites = [
      ...Array.from({ length: 8 }, (_, i) => ({
        url: `${origin}/fast-1080`,
        host: `fast-filler-${i}.test`
      })),
      { url: `${origin}/slow-1440`, host: 'tail-1440.test', maxHeight: 1440 }
    ];
    const t0 = Date.now();
    const res = await racer.race({
      sites,
      maxQuality: 1440,
      cacheKey: nextKey('unlaunched-1440-schedule'),
      allowLoopback: true
    });
    assert.equal(res.ok, true, res.error ?? 'race failed');
    assert.equal(res.winner?.qualityHeight, 1440, 'tail 1440p source must be scheduled and win under maxQuality=1440');
    assert.equal(res.winner?.host, 'tail-1440.test');
    assert.ok(Date.now() - t0 >= 300, '1440p winner should come from the slow 1440p source, not an instant 1080p');
  } finally {
    await cleanup();
    await agent.close();
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

test('unlaunched healthy higher-tier remaining sites keep the race pending (bounded grace)', async () => {
  const { srv, origin } = await startFixtureServer();
  const agent = new Agent();
  const { racer, cleanup } = makeRacer(agent, origin, false);
  try {
    // 9 declared-4K sites but only 8 fit in the HTTP queue; all launched fast ones reply 1080p.
    // A lower-tier hung site keeps one launched task active so the unlaunched 4K tail is what holds the settle.
    const sites = [
      {
        url: `${origin}/hung-480`,
        host: 'hung-480-anchor.test',
        maxHeight: 480,
        stable: true,
        directExtract: true,
        feedScore: 1000,
        catalogCoverage: 1
      },
      ...Array.from({ length: 9 }, (_, i) => ({
        url: `${origin}/fast-1080`,
        host: `uhd-declared-${i}.test`,
        has4k: true,
        maxHeight: 2160
      }))
    ];
    const t0 = Date.now();
    const res = await racer.race({
      sites,
      cacheKey: nextKey('unlaunched-4k-pending'),
      allowLoopback: true
    });
    const dt = Date.now() - t0;
    assert.equal(res.ok, true, res.error ?? 'race failed');
    assert.equal(res.winner?.qualityHeight, 1080);
    assert.ok(dt >= 700, `unlaunched 4K tail must keep settle pending for bounded grace, took ${dt}ms`);
    assert.ok(dt < 4500, `unlaunched 4K tail wait must stay bounded, took ${dt}ms`);
  } finally {
    await cleanup();
    await agent.close();
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

test('enumerate grace timer does not arm/finish while a higher tier is still pending', async () => {
  const { srv, origin } = await startFixtureServer();
  const agent = new Agent();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ep-racer-q-'));
  const timers: Array<ReturnType<typeof setTimeout>> = [];
  const fakeSite = {
    available: () => true,
    why: () => '',
    list: () => [],
    get: () => undefined,
    close: async () => true,
    open: async (opts: { url: string }, listener?: (e: { kind: string; site?: Record<string, unknown> }) => void) => {
      const id = `fake-${Math.random().toString(36).slice(2)}`;
      const snap = {
        id,
        url: opts.url,
        title: opts.url,
        step: 'loading',
        message: '',
        streams: [] as Array<{ url: string; type: string; label?: string }>,
        subtitles: [],
        servers: [],
        hasVideo: false,
        blocked: 0,
        challenged: false
      };
      if (opts.url.includes('/slow-site-4k')) {
        // Browser-only 4K emission lands just after the 3s enumerate grace window would fire.
        const t = setTimeout(() => {
          listener?.({
            kind: 'state',
            site: {
              ...snap,
              step: 'ready',
              hasVideo: true,
              streams: [{ url: `${origin}/2160.m3u8?late=1`, type: 'hls', label: '4K' }]
            }
          });
        }, 3300);
        t.unref?.();
        timers.push(t);
      } else {
        queueMicrotask(() => listener?.({ kind: 'state', site: { ...snap, step: 'ready' } }));
      }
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
  const cleanup = async (): Promise<void> => {
    for (const t of timers) clearTimeout(t);
    fs.rmSync(dir, { recursive: true, force: true });
  };
  try {
    const t0 = Date.now();
    const res = await racer.race({
      sites: [
        fast1080(origin),
        { url: `${origin}/fast-720`, host: 'fast-720-enum.test' },
        { url: `${origin}/slow-site-4k`, host: 'late-4k.test', has4k: true, maxHeight: 2160 }
      ],
      enumerate: true,
      maxResults: 3,
      cacheKey: nextKey('enumerate-pending-higher'),
      allowLoopback: true
    });
    const dt = Date.now() - t0;
    assert.equal(res.ok, true, res.error ?? 'enumerate race failed');
    assert.equal(res.winner?.qualityHeight, 2160, 'enumerate must wait for pending higher tier instead of 3s timer finish');
    assert.ok(dt >= 3000, `expected enumerate race to stay open for pending 4K, took ${dt}ms`);
  } finally {
    await cleanup();
    await agent.close();
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

test('maybeInstantWin profile guard rejects lower instant tier when a compliant higher-tier candidate is verified', async () => {
  const { srv, origin } = await startFixtureServer();
  const agent = new Agent();
  const { racer, cleanup } = makeRacer(agent, origin, true);
  try {
    const profile = { enabled: true, avoidDolbyVision: true };
    const big = 200 * 1024 * 1024;
    const res = await racer.race({
      sites: [{ url: `${origin}/fast-4k`, host: 'fast-4k-profile.test', has4k: true, maxHeight: 2160 }],
      debridStreams: [
        { url: `${origin}/1080.m3u8`, label: 'Movie 1080p', provider: 'rd', sizeBytes: big, meta: { cached: true } },
        { url: `${origin}/1440.m3u8`, label: 'Movie 1440p', provider: 'rd', sizeBytes: big, meta: { cached: true } },
        { url: `${origin}/2160.m3u8?rd=dv`, label: 'Movie 2160p DV', provider: 'rd', sizeBytes: big, meta: { cached: true, hdr: 'DV' } }
      ],
      autoPlayProfile: profile,
      hdSettleMs: 1500,
      mediaType: 'movie',
      cacheKey: nextKey('profile-guard'),
      allowLoopback: true
    });
    assert.equal(res.ok, true, res.error ?? 'profile race failed');
    assert.equal(
      res.winner?.qualityHeight,
      2160,
      `compliant 4K should win over lower tier under profile (got ${JSON.stringify({ h: res.winner?.qualityHeight, host: res.winner?.host, via: res.winner?.via, err: res.error, backups: res.backups.map((b) => [b.qualityHeight, b.host, b.via]) })})`
    );
    assert.notEqual(res.winner?.host, 'rd', 'DV 4K violation must not win; compliant higher-tier candidate should');
    assert.equal(res.winner?.host, 'fast-4k-profile.test');

    // Debrid-only: DV 4K violation must lose to compliant 1440p even though it is cached/instant.
    const dvRace = await racer.race({
      sites: [],
      debridStreams: [
        { url: `${origin}/1080.m3u8`, label: 'Movie 1080p', provider: 'rd', sizeBytes: big, meta: { cached: true } },
        { url: `${origin}/2160.m3u8?rd=dv`, label: 'Movie 2160p DV', provider: 'rd', sizeBytes: big, meta: { cached: true, hdr: 'DV' } }
      ],
      autoPlayProfile: profile,
      mediaType: 'movie',
      cacheKey: nextKey('profile-guard-dv'),
      allowLoopback: true
    });
    assert.equal(dvRace.ok, true, dvRace.error ?? 'DV profile race failed');
    assert.equal(dvRace.winner?.qualityHeight, 1080, 'DV 4K violation must lose to compliant 1080p');
  } finally {
    await cleanup();
    await agent.close();
    await new Promise<void>((r) => srv.close(() => r()));
  }
});
