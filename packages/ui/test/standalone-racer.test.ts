import test from 'node:test';
import assert from 'node:assert/strict';
import { buildStandaloneDeeplinks, catalogMeta } from '../src/standalone/catalog';
import {
  applyHostProbeResults,
  applyRaceOutcome,
  handleRaceRoutes,
  probeStandaloneHosts,
  rankStandaloneSites,
  type HostStatEntry
} from '../src/standalone/racer';
import { handleIptvRoutes } from '../src/standalone/iptv';
import { buildCountryCards, countryName, formatChannelSubtitle } from '../src/screens/iptv-helpers';
import { buildPlayerReqFromCandidate, isNativePlaybackEnabled } from '../src/screens/title-helpers';
import { fetchExternalText, firstMirrorText, memTextCache } from '../src/standalone/store';
import { DEEP_LINK_ALLOWED_ROUTES, parseIncomingDeepLinkRoute } from '../src/ux-helpers';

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

test('buildStandaloneDeeplinks prefers tpl.episode over tpl.tv on S1E1 and falls back cleanly', () => {
  const links = buildStandaloneDeeplinks(
    {
      'z-ep.example': { tv: '/show/{tmdb}', episode: '/watch/tv/{tmdb}/{season}/{episode}', stable: true },
      'a-tv-only.example': { tv: '/show/{tmdb}' },
      'm-anime.example': { anime: '/anime/{anilist}/{episode}', episode: '/ep/{tmdb}/{season}/{episode}', tv: '/show/{tmdb}' }
    },
    { tmdb: '1399', type: 'series', season: 1, episode: 1, anime: false }
  );
  const byHost = new Map(links.map((l) => [l.host, l.url]));
  assert.equal(byHost.get('z-ep.example'), 'https://z-ep.example/watch/tv/1399/1/1');
  assert.equal(byHost.get('a-tv-only.example'), 'https://a-tv-only.example/show/1399');

  const animeLinks = buildStandaloneDeeplinks(
    {
      'm-anime.example': { anime: '/anime/{anilist}/{episode}', episode: '/ep/{tmdb}/{season}/{episode}', tv: '/show/{tmdb}' }
    },
    { tmdb: '1399', type: 'series', season: 1, episode: 1, anime: true }
  );
  assert.equal(animeLinks[0]?.url, 'https://m-anime.example/ep/1399/1/1');
});

test('rankStandaloneSites preserves non-alphabetical order, prioritizes directPlay/wins over SPA HTML probes, and penalizes first fails', () => {
  const now = 1_700_000_300_000;
  const equalSites = [
    { url: 'https://z-first.example/1', host: 'z-first.example' },
    { url: 'https://a-second.example/1', host: 'a-second.example' },
    { url: 'https://m-third.example/1', host: 'm-third.example' }
  ];
  assert.deepEqual(
    rankStandaloneSites(equalSites, {}, '', now).map((s) => s.host),
    ['z-first.example', 'a-second.example', 'm-third.example']
  );

  const stats: Record<string, HostStatEntry> = {};
  applyHostProbeResults(stats, { 'a-spa-30ms.example': { ok: true, ms: 30, status: 200 } }, now);
  applyRaceOutcome(stats, { host: 'b-first-fail.example', outcome: 'fail', ms: 1200, via: 'http' }, now);
  applyRaceOutcome(stats, { host: 'z-verified.example', outcome: 'win', ms: 2800, height: 1080, via: 'browser' }, now);
  applyRaceOutcome(stats, { host: 'm-direct.example', outcome: 'win', ms: 600, height: 1080, via: 'http', directPlay: true }, now);

  const ranked = rankStandaloneSites(
    [
      { url: 'https://a-spa-30ms.example/1', host: 'a-spa-30ms.example' },
      { url: 'https://b-first-fail.example/1', host: 'b-first-fail.example' },
      { url: 'https://z-verified.example/1', host: 'z-verified.example' },
      { url: 'https://m-direct.example/1', host: 'm-direct.example' }
    ],
    stats,
    '',
    now
  );
  assert.deepEqual(
    ranked.map((s) => s.host),
    ['m-direct.example', 'z-verified.example', 'a-spa-30ms.example', 'b-first-fail.example']
  );
});

test('standalone race prioritizes 4K-first sites/addons over fast 1080p and settles immediately without 4K peers', async () => {
  const g = globalThis as unknown as { fetch: typeof fetch; window?: unknown };
  const origFetch = g.fetch;
  const origWindow = g.window;
  const timers: Array<ReturnType<typeof setTimeout>> = [];

  g.window = {
    setTimeout: (fn: () => void, ms: number) => {
      const t = setTimeout(fn, ms);
      (t as { unref?: () => void }).unref?.();
      timers.push(t);
      return t;
    },
    clearTimeout: (t: ReturnType<typeof setTimeout>) => clearTimeout(t)
  };
  g.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const makeRes = (status: number, body: string) =>
      ({ ok: status >= 200 && status < 300, status, text: async () => body }) as unknown as Response;

    if (url.includes('fast-1080.example/e')) {
      return makeRes(200, '<html><video src="https://cdn.fast-1080.example/master.m3u8"></video></html>');
    }
    if (url === 'https://cdn.fast-1080.example/master.m3u8') {
      return makeRes(200, '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080\n1080.m3u8\n');
    }
    if (url === 'https://cdn.fast-1080.example/1080.m3u8' || url === 'https://cdn.fast-720.example/720.m3u8' || url === 'https://cdn.slow-4k.example/4k.m3u8') {
      return makeRes(200, '#EXTM3U\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXTINF:1800.0,\nseg0.ts\n#EXT-X-ENDLIST\n');
    }
    if (url.includes('short-trailer-master.example/e')) {
      return makeRes(200, '<html><video src="https://cdn.short-trailer.example/master.m3u8"></video></html>');
    }
    if (url === 'https://cdn.short-trailer.example/master.m3u8') {
      return makeRes(200, '#EXTM3U\n#EXT-X-STREAM-INF:AVERAGE-BANDWIDTH=6200000,CODECS="hev1.1.6.L153.B0"\nshort_90s.m3u8\n');
    }
    if (url === 'https://cdn.short-trailer.example/short_90s.m3u8') {
      return makeRes(200, '#EXTM3U\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXTINF:90.0,\ntr.ts\n#EXT-X-ENDLIST\n');
    }
    if (url.includes('hevc-4k-bw.example/e')) {
      return makeRes(200, '<html><video src="https://cdn.hevc-4k.example/master.m3u8"></video></html>');
    }
    if (url === 'https://cdn.hevc-4k.example/master.m3u8') {
      return makeRes(200, '#EXTM3U\n#ext-x-stream-inf:AVERAGE-BANDWIDTH=6000000,CODECS="hvc1.1.6.L153.B0"\nuhd.m3u8\n');
    }
    if (url === 'https://cdn.hevc-4k.example/uhd.m3u8') {
      return makeRes(200, '#EXTM3U\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXTINF:1800.0,\nfull.ts\n#EXT-X-ENDLIST\n');
    }
    if (url.includes('addon-1080.example/stream/')) {
      return makeRes(200, JSON.stringify({
        streams: [
          { name: 'Official Trailer 4K', title: '2160p trailer', url: 'https://cdn.addon.example/movie-trailer.mp4' },
          { name: 'Addon 1080p', title: '1080p WEB-DL 4 GB', url: 'https://cdn.addon.example/1080.m3u8' }
        ]
      }));
    }
    if (url.includes('slow-4k.example/e')) {
      return await new Promise<Response>((resolve) => {
        const t = setTimeout(() => resolve(makeRes(200, '<html><video src="https://cdn.slow-4k.example/master.m3u8"></video></html>')), 220);
        (t as { unref?: () => void }).unref?.();
        timers.push(t);
        init?.signal?.addEventListener('abort', () => { clearTimeout(t); resolve(makeRes(404, '')); }, { once: true });
      });
    }
    if (url === 'https://cdn.slow-4k.example/master.m3u8') {
      return makeRes(200, '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=14000000,RESOLUTION=3840x1600\n4k.m3u8\n');
    }
    if (url.includes('fail-4k.example/e')) {
      return await new Promise<Response>((resolve) => {
        const t = setTimeout(() => resolve(makeRes(404, '')), 120);
        (t as { unref?: () => void }).unref?.();
        timers.push(t);
        init?.signal?.addEventListener('abort', () => { clearTimeout(t); resolve(makeRes(404, '')); }, { once: true });
      });
    }
    if (url.includes('addon-4k.example/stream/')) {
      return await new Promise<Response>((resolve) => {
        const t = setTimeout(() => resolve(makeRes(200, JSON.stringify({
          streams: [{ name: 'Addon 4K', title: '2160p HDR', url: 'https://cdn.addon-4k.example/4k.m3u8' }]
        }))), 220);
        (t as { unref?: () => void }).unref?.();
        timers.push(t);
        init?.signal?.addEventListener('abort', () => { clearTimeout(t); resolve(makeRes(404, '')); }, { once: true });
      });
    }
    if (url.includes('slow-1080.example/e')) {
      return await new Promise<Response>((resolve) => {
        const t = setTimeout(() => resolve(makeRes(200, '<html><video src="https://cdn.slow-1080.example/master.m3u8"></video></html>')), 500);
        (t as { unref?: () => void }).unref?.();
        timers.push(t);
        init?.signal?.addEventListener('abort', () => { clearTimeout(t); resolve(makeRes(404, '')); }, { once: true });
      });
    }
    if (url === 'https://cdn.slow-1080.example/master.m3u8') {
      return makeRes(200, '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080\n1080.m3u8\n');
    }
    if (url === 'https://cdn.slow-1080.example/1080.m3u8') {
      return makeRes(200, '#EXTM3U\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXTINF:1800.0,\nseg0.ts\n#EXT-X-ENDLIST\n');
    }
    if (url.includes('addon-sd.example/stream/')) {
      return makeRes(200, JSON.stringify({
        streams: [{ name: 'Addon SD', title: '480p WEB-DL', url: 'https://cdn.addon-sd.example/480.m3u8' }]
      }));
    }
    if (url.includes('fast-720.example/e')) {
      return makeRes(200, '<html><video src="https://cdn.fast-720.example/master.m3u8"></video></html>');
    }
    if (url === 'https://cdn.fast-720.example/master.m3u8') {
      return makeRes(200, '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2400000,RESOLUTION=1280x720\n720.m3u8\n');
    }
    if (url.includes('dead-peer.example')) {
      return makeRes(404, '');
    }
    return await new Promise<Response>((resolve) => {
      const t = setTimeout(() => resolve(makeRes(404, '')), 4000);
      (t as { unref?: () => void }).unref?.();
      timers.push(t);
      init?.signal?.addEventListener('abort', () => { clearTimeout(t); resolve(makeRes(404, '')); }, { once: true });
    });
  }) as typeof fetch;

  try {
    // 1. Non-4K 1080p settles immediately (<400ms) when no has4k peer exists
    const t1 = Date.now();
    const res1080 = (await handleRaceRoutes('/api/site/race', 'POST', {
      cacheKey: 'sa-instant-1080-no4k',
      forceFresh: true,
      sites: [
        { url: 'https://a-hung-non4k.example/e', host: 'a-hung-non4k.example' },
        { url: 'https://z-fast-1080.example/fast-1080.example/e', host: 'z-fast-1080.example' }
      ]
    })) as { ok: boolean; winner?: { host: string; qualityHeight: number } };
    const dt1080 = Date.now() - t1;
    assert.equal(res1080.ok, true);
    assert.equal(res1080.winner?.host, 'z-fast-1080.example');
    assert.equal(res1080.winner?.qualityHeight, 1080);
    assert.ok(dt1080 < 400, `expected 0ms-grace 1080p settle without 4K peers (<400ms), got ${dt1080}ms`);

    // 2. 720p settles immediately when peer is dead
    const t2 = Date.now();
    const res720NoPeers = (await handleRaceRoutes('/api/site/race', 'POST', {
      cacheKey: 'sa-fast-720-nopeer',
      forceFresh: true,
      sites: [
        { url: 'https://dead-peer.example/e', host: 'dead-peer.example' },
        { url: 'https://z-fast-720.example/fast-720.example/e', host: 'z-fast-720.example' }
      ]
    })) as { ok: boolean; winner?: { host: string; qualityHeight: number } };
    const dt720NoPeer = Date.now() - t2;
    assert.equal(res720NoPeers.ok, true);
    assert.equal(res720NoPeers.winner?.qualityHeight, 720);
    assert.ok(dt720NoPeer < 350, `expected immediate 720p settle when no higher-res host active (<350ms), got ${dt720NoPeer}ms`);

    // 3. Slower has4k: true site (widescreen 3840x1600) beats fast 1080p site
    const res4kSite = (await handleRaceRoutes('/api/site/race', 'POST', {
      cacheKey: 'sa-slow-4k-wins',
      forceFresh: true,
      sites: [
        { url: 'https://a-slow-4k.example/slow-4k.example/e', host: 'a-slow-4k.example', has4k: true },
        { url: 'https://z-fast-1080.example/fast-1080.example/e', host: 'z-fast-1080.example' }
      ]
    })) as { ok: boolean; winner?: { host: string; qualityHeight: number; qualityLabel: string } };
    assert.equal(res4kSite.ok, true);
    assert.equal(res4kSite.winner?.host, 'a-slow-4k.example');
    assert.equal(res4kSite.winner?.qualityHeight, 2160);
    assert.equal(res4kSite.winner?.qualityLabel, '4K');

    // 4. Pending 4K Stremio addon beats fast 1080p site
    const res4kAddon = (await handleRaceRoutes('/api/site/race', 'POST', {
      cacheKey: 'sa-addon-4k-wins',
      forceFresh: true,
      imdb: 'tt1234567',
      mediaType: 'movie',
      streamAddons: ['https://addon-4k.example'],
      sites: [
        { url: 'https://z-fast-1080.example/fast-1080.example/e', host: 'z-fast-1080.example' }
      ]
    })) as { ok: boolean; winner?: { via?: string; qualityHeight: number } };
    assert.equal(res4kAddon.ok, true);
    assert.equal(res4kAddon.winner?.via, 'addon');
    assert.equal(res4kAddon.winner?.qualityHeight, 2160);

    // 4b. Fast 480p addon must NOT end the race while a 1080p site is still probing.
    const resSlowHd = (await handleRaceRoutes('/api/site/race', 'POST', {
      cacheKey: 'sa-addon-sd-vs-slow-1080',
      forceFresh: true,
      imdb: 'tt1234567',
      mediaType: 'series',
      season: 1,
      episode: 1,
      streamAddons: ['https://addon-sd.example'],
      sites: [
        { url: 'https://slow-1080.example/e', host: 'slow-1080.example' }
      ]
    })) as { ok: boolean; winner?: { via?: string; qualityHeight: number } };
    assert.equal(resSlowHd.ok, true);
    assert.equal(resSlowHd.winner?.qualityHeight, 1080, 'slow 1080p site must beat a fast 480p addon');
    assert.equal(resSlowHd.winner?.via, 'http');

    // 5. A failed declared UHD peer releases the fallback immediately.
    const tFail = Date.now();
    const res4kFail = (await handleRaceRoutes('/api/site/race', 'POST', {
      cacheKey: 'sa-fail-4k-fallback',
      forceFresh: true,
      sites: [
        { url: 'https://a-fail-4k.example/fail-4k.example/e', host: 'a-fail-4k.example', maxHeight: 2160 },
        { url: 'https://z-fast-1080.example/fast-1080.example/e', host: 'z-fast-1080.example' }
      ]
    })) as { ok: boolean; winner?: { host: string; qualityHeight: number } };
    const dtFail = Date.now() - tFail;
    assert.equal(res4kFail.ok, true);
    assert.equal(res4kFail.winner?.host, 'z-fast-1080.example');
    assert.equal(res4kFail.winner?.qualityHeight, 1080);
    assert.ok(dtFail < 400, `expected <400ms settle after 4K peer failed, got ${dtFail}ms`);
  } finally {
    for (const t of timers) clearTimeout(t);
    g.fetch = origFetch;
    g.window = origWindow;
  }
});

test('title helpers build S1E1 series race payloads and detect native ExoPlayer/AVPlayer playback', () => {
  const req = buildPlayerReqFromCandidate({
    t: {
      id: 'tt0944947', tmdb: '1399', type: 'series', name: 'Sample Show', year: '2011',
      released: '', rating: '', poster: '', background: '', overview: '', runtime: '',
      genres: '', trailer: '', anime: false, episodes: [{ season: 1, number: 1, title: 'Pilot' }]
    },
    chosen: {
      url: 'https://cdn.example/s1e1.m3u8', type: 'hls', host: 'z-fast.example',
      siteUrl: 'https://z-fast.example/tv/1399/1/1', pageUrl: 'https://z-fast.example/tv/1399/1/1',
      qualityHeight: 1080, qualityLabel: '1080p', bandwidth: 5_000_000, ttfbMs: 90, elapsedMs: 120,
      score: 2500, via: 'http'
    },
    backups: [],
    titleLabel: 'Sample Show S1E1 · z-fast.example',
    useSeason: 1,
    useEp: 1,
    candidateSites: [{ url: 'https://z-fast.example/tv/1399/1/1', host: 'z-fast.example' }],
    year: '2011',
    cacheKey: 'tt0944947:series:1:1',
    exactKey: 'tt0944947:s1:e1',
    streamAddons: []
  });
  assert.equal(req.season, 1);
  assert.equal(req.episode, 1);
  assert.equal(req.seriesKey, 'tt0944947-s1');
  assert.equal(req.raceContext?.mediaType, 'series');
  assert.equal(req.raceContext?.season, 1);
  assert.equal(req.raceContext?.episode, 1);

  assert.equal(isNativePlaybackEnabled({ hasExoPlayer: true, androidExoPref: '' }), true);
  assert.equal(isNativePlaybackEnabled({ hasAvPlayer: true, iosAvPref: '' }), true);
  assert.equal(isNativePlaybackEnabled({ hasExoPlayer: true, androidExoPref: '0' }), false);
  assert.equal(isNativePlaybackEnabled({ isTvClassic: true, hasExoPlayer: true }), false);
  assert.equal(isNativePlaybackEnabled({}), false);
});

test('rankStandaloneSites reserves top-4 Batch-1 slots for 4K and caps non-4K sticky bonus', () => {
  const now = 1_700_000_400_000;
  const stats: Record<string, HostStatEntry> = {};
  for (let i = 1; i <= 4; i++) {
    applyRaceOutcome(stats, { host: `hd-${i}.example`, outcome: 'win', ms: 300 + i * 50, height: 1080, via: 'http', directPlay: true }, now);
  }
  const ranked = rankStandaloneSites(
    [
      { url: 'https://hd-1.example/1', host: 'hd-1.example' },
      { url: 'https://hd-2.example/1', host: 'hd-2.example' },
      { url: 'https://hd-3.example/1', host: 'hd-3.example' },
      { url: 'https://hd-4.example/1', host: 'hd-4.example' },
      { url: 'https://uhd-a.example/1', host: 'uhd-a.example', has4k: true },
      { url: 'https://uhd-b.example/1', host: 'uhd-b.example', has4k: true }
    ],
    stats,
    'hd-1.example',
    now,
    0
  );
  const top4 = ranked.slice(0, 4);
  const fourkInTop4 = top4.filter((s) => s.has4k);
  assert.ok(fourkInTop4.length >= 2, `expected >=2 4K sites in Batch-1 top 4, got ${JSON.stringify(top4.map((s) => s.host))}`);
});

test('standalone race blocks 90s VOD trailers, classifies HEVC bitrate 4K, and waits for 4K site against <2160p addon', async () => {
  const g = globalThis as unknown as { fetch: typeof fetch; window?: unknown };
  const origFetch = g.fetch;
  const origWindow = g.window;
  const timers: Array<ReturnType<typeof setTimeout>> = [];
  g.window = {
    setTimeout: (fn: () => void, ms: number) => {
      const t = setTimeout(fn, ms);
      (t as { unref?: () => void }).unref?.();
      timers.push(t);
      return t;
    },
    clearTimeout: (t: ReturnType<typeof setTimeout>) => clearTimeout(t)
  };
  g.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const makeRes = (status: number, body: string) =>
      ({ ok: status >= 200 && status < 300, status, text: async () => body }) as unknown as Response;
    if (url.includes('short-trailer.example/e')) {
      return makeRes(200, '<html><video src="https://cdn.short-trailer.example/master.m3u8"></video></html>');
    }
    if (url === 'https://cdn.short-trailer.example/master.m3u8') {
      return makeRes(200, '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=12000000,RESOLUTION=3840x2160\ntr.m3u8\n');
    }
    if (url === 'https://cdn.short-trailer.example/tr.m3u8') {
      return makeRes(200, '#EXTM3U\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXTINF:90.0,\ntr.ts\n#EXT-X-ENDLIST\n');
    }
    if (url.includes('hevc-4k.example/e')) {
      return await new Promise<Response>((resolve) => {
        const t = setTimeout(() => resolve(makeRes(200, '<html><video src="https://cdn.hevc-4k.example/master.m3u8"></video></html>')), 180);
        (t as { unref?: () => void }).unref?.();
        timers.push(t);
        init?.signal?.addEventListener('abort', () => { clearTimeout(t); resolve(makeRes(404, '')); }, { once: true });
      });
    }
    if (url === 'https://cdn.hevc-4k.example/master.m3u8') {
      return makeRes(200, '#EXTM3U\n#ext-x-stream-inf:AVERAGE-BANDWIDTH=6000000,CODECS="hev1.1.6.L153.B0"\nuhd.m3u8\n');
    }
    if (url === 'https://cdn.hevc-4k.example/uhd.m3u8') {
      return makeRes(200, '#EXTM3U\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXTINF:1800.0,\nfull.ts\n#EXT-X-ENDLIST\n');
    }
    if (url.includes('addon-1080.example/stream/')) {
      return makeRes(200, JSON.stringify({
        streams: [
          { name: 'Official Trailer 4K', title: '2160p trailer', url: 'https://cdn.addon.example/movie-trailer.mp4' },
          { name: 'Addon 1080p', title: '1080p WEB-DL 4 GB', url: 'https://cdn.addon.example/1080.m3u8' }
        ]
      }));
    }
    return makeRes(404, '');
  }) as typeof fetch;

  try {
    // 90s VOD master is rejected so the slower real HEVC 4K site (AVERAGE-BANDWIDTH 6M) wins instead of 1080p addon
    const res = (await handleRaceRoutes('/api/site/race', 'POST', {
      cacheKey: 'sa-4k-beats-1080-addon-and-90s-trailer',
      forceFresh: true,
      imdb: 'tt1234567',
      mediaType: 'movie',
      enforceMinDuration: true,
      streamAddons: ['https://addon-1080.example'],
      sites: [
        { url: 'https://short-trailer.example/e', host: 'short-trailer.example', has4k: true },
        { url: 'https://hevc-4k.example/e', host: 'hevc-4k.example', has4k: true }
      ]
    })) as { ok: boolean; winner?: { host: string; qualityHeight: number; via?: string } };
    assert.equal(res.ok, true);
    assert.equal(res.winner?.host, 'hevc-4k.example');
    assert.equal(res.winner?.qualityHeight, 2160);
  } finally {
    for (const t of timers) clearTimeout(t);
    g.fetch = origFetch;
    g.window = origWindow;
  }
});

test('firstMirrorText launches backup mirrors immediately when primary fails null without stalling 350ms', async () => {
  const g = globalThis as unknown as { fetch: typeof fetch; window?: unknown };
  const origFetch = g.fetch;
  const origWin = g.window;
  const starts: Array<{ url: string; at: number }> = [];
  const t0 = Date.now();
  g.window = { setTimeout, clearTimeout };
  g.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    starts.push({ url, at: Date.now() - t0 });
    if (url.includes('m1.example')) return new Response('', { status: 404 });
    return new Response('mirror-2-ok', { status: 200 });
  }) as typeof fetch;
  try {
    const res = await firstMirrorText(['https://m1.example/x.json', 'https://m2.example/x.json'], { force: true, timeoutMs: 2000 });
    assert.equal(res, 'mirror-2-ok');
    assert.equal(starts.length, 2);
    assert.ok(starts[1].at < 250, `Expected backup mirror to launch immediately without 350ms stall, got ${starts[1].at}ms`);
  } finally {
    g.fetch = origFetch;
    g.window = origWin;
  }
});

test('deep-link parser enforces DEEP_LINK_ALLOWED_ROUTES and blocks RFC1918/IMDS/CGNAT hosts', () => {
  assert.equal(DEEP_LINK_ALLOWED_ROUTES.has('title'), true);
  assert.equal(parseIncomingDeepLinkRoute('easyplay://evil/payload'), null);
  assert.equal(parseIncomingDeepLinkRoute('easyplay://api/settings'), null);
  assert.equal(parseIncomingDeepLinkRoute('stremio://10.0.0.1/manifest.json'), null);
  assert.equal(parseIncomingDeepLinkRoute('stremio://192.168.1.50/manifest.json'), null);
  assert.equal(parseIncomingDeepLinkRoute('stremio://172.16.5.4/manifest.json'), null);
  assert.equal(parseIncomingDeepLinkRoute('nuvio://100.100.100.200/latest/meta-data/'), null);
  assert.equal(parseIncomingDeepLinkRoute('stremio://[fd00:ec2::254]/latest/meta-data/'), null);
  assert.equal(parseIncomingDeepLinkRoute('stremio://[::ffff:a9fe:a9fe]/manifest.json'), null);
  assert.equal(parseIncomingDeepLinkRoute('easyplay://play?u=http://127.0.0.1:8085/stream.mp4'), null);
  assert.equal(parseIncomingDeepLinkRoute('easyplay://play?u=https://cdn.example.com/stream.m3u8'), '/play?u=https://cdn.example.com/stream.m3u8');
});

test('catalogMeta resolves titles when Cinemeta returns null meta, malformed JSON, tmdb: IDs, or catalogAddon fallback', async () => {
  const g = globalThis as unknown as { fetch: typeof fetch; window?: unknown };
  const origFetch = g.fetch;
  const origWin = g.window;
  const timers: ReturnType<typeof setTimeout>[] = [];
  const lsData = new Map<string, string>();
  const mockLocalStorage = {
    get length() { return lsData.size; },
    key: (i: number) => [...lsData.keys()][i] ?? null,
    getItem: (k: string) => lsData.get(k) ?? null,
    setItem: (k: string, v: string) => { lsData.set(k, String(v)); },
    removeItem: (k: string) => { lsData.delete(k); }
  };
  g.window = { setTimeout, clearTimeout, localStorage: mockLocalStorage };
  memTextCache.clear();

  let cinemetaHitsForTmdb = 0;
  g.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    // Case 1: tt9991001 -> Cinemeta & cinemeta-live return {"meta":null}, TMDB responds after 450ms
    if (url.includes('v3-cinemeta.strem.io/meta/movie/tt9991001.json') || url.includes('cinemeta-live.strem.io/meta/movie/tt9991001.json')) {
      return new Response(JSON.stringify({ meta: null }), { status: 200 });
    }
    if (url.includes('tmdb.elfhosted.com/meta/movie/tt9991001.json')) {
      return await new Promise<Response>((resolve) => {
        const t = setTimeout(() => {
          resolve(new Response(JSON.stringify({
            meta: { id: 'tmdb:603', imdb_id: 'tt9991001', type: 'movie', name: 'Null Meta Fallback', releaseInfo: '1999', imdbRating: '8.7' }
          }), { status: 200 }));
        }, 450);
        timers.push(t);
      });
    }
    // Case 2: tmdb:603 -> Cinemeta must be skipped; TMDB resolves
    if (url.includes('v3-cinemeta.strem.io/meta/movie/tmdb')) {
      cinemetaHitsForTmdb += 1;
      return new Response('Not Found', { status: 404 });
    }
    if (url.includes('tmdb.elfhosted.com/meta/movie/tmdb%3A603.json')) {
      return new Response(JSON.stringify({
        meta: { id: 'tmdb:603', type: 'movie', name: 'The Matrix TMDB', releaseInfo: '1999' }
      }), { status: 200 });
    }
    // Case 3: tt9991002 -> Cinemeta returns malformed JSON, TMDB succeeds
    if (url.includes('v3-cinemeta.strem.io/meta/movie/tt9991002.json') || url.includes('cinemeta-live.strem.io/meta/movie/tt9991002.json')) {
      return new Response('{broken json', { status: 200 });
    }
    if (url.includes('tmdb.elfhosted.com/meta/movie/tt9991002.json')) {
      return new Response(JSON.stringify({
        meta: { id: 'tmdb:999', imdb_id: 'tt9991002', type: 'movie', name: 'Bad Json Fallback', releaseInfo: '2024' }
      }), { status: 200 });
    }
    // Case 4: custom catalogAddon fallback
    if (url.includes('custom-meta.example/meta/movie/custom%3Aabc123.json')) {
      return new Response(JSON.stringify({
        meta: { id: 'custom:abc123', type: 'movie', name: 'Addon Meta Title', releaseInfo: '2025' }
      }), { status: 200 });
    }
    return new Response('', { status: 404 });
  }) as typeof fetch;

  try {
    const nullFallback = await catalogMeta('movie', 'tt9991001');
    assert.equal(nullFallback?.name, 'Null Meta Fallback');

    const tmdbDirect = await catalogMeta('movie', 'tmdb:603');
    assert.equal(tmdbDirect?.name, 'The Matrix TMDB');
    assert.equal(cinemetaHitsForTmdb, 0, 'tmdb: IDs should skip Cinemeta 307->404 round-trip');

    const badJsonFallback = await catalogMeta('movie', 'tt9991002');
    assert.equal(badJsonFallback?.name, 'Bad Json Fallback');

    lsData.set('easyplay.sa.settings', JSON.stringify({
      catalogAddons: [{ url: 'https://custom-meta.example/manifest.json', name: 'Custom', enabled: true }]
    }));
    const addonMeta = await catalogMeta('movie', 'custom:abc123');
    assert.equal(addonMeta?.name, 'Addon Meta Title');
  } finally {
    for (const t of timers) clearTimeout(t);
    memTextCache.clear();
    g.fetch = origFetch;
    g.window = origWin;
  }
});

test('fetchExternalText falls back to direct HTTPS fetch on proxy 503 but never on 403 SSRF blocks', async () => {
  const g = globalThis as unknown as { fetch: typeof fetch; window?: unknown };
  const origFetch = g.fetch;
  const origWin = g.window;
  const seenUrls: string[] = [];
  g.window = {
    setTimeout,
    clearTimeout,
    EasyPlayNative: { getProxyBaseUrl: () => 'http://127.0.0.1:45555' }
  };
  memTextCache.clear();

  g.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    seenUrls.push(url);
    if (url.startsWith('http://127.0.0.1:45555/api/fetch') && url.includes('503-test')) {
      return new Response('{"error":"proxy starting"}', { status: 503 });
    }
    if (url === 'https://cdn.example.com/503-test.json') {
      return new Response('{"ok":"direct-fallback"}', { status: 200 });
    }
    if (url.startsWith('http://127.0.0.1:45555/api/fetch') && url.includes('403-ssrf')) {
      return new Response('{"error":"Blocked disallowed host"}', { status: 403 });
    }
    return new Response('should-not-happen', { status: 500 });
  }) as typeof fetch;

  try {
    const res503 = await fetchExternalText('https://cdn.example.com/503-test.json', { skipSwr: true, timeoutMs: 2000 });
    assert.equal(res503, '{"ok":"direct-fallback"}');
    assert.equal(seenUrls.includes('https://cdn.example.com/503-test.json'), true);

    seenUrls.length = 0;
    const res403 = await fetchExternalText('https://169.254.169.254/403-ssrf', { skipSwr: true, timeoutMs: 2000 });
    assert.equal(res403, null);
    assert.deepEqual(seenUrls, ['http://127.0.0.1:45555/api/fetch?url=https%3A%2F%2F169.254.169.254%2F403-ssrf']);
  } finally {
    memTextCache.clear();
    g.fetch = origFetch;
    g.window = origWin;
  }
});

test('probeStandaloneHosts and runSiteRace skip direct third-party HTML probing on http/https origin without proxyBase', async () => {
  const g = globalThis as unknown as { fetch: typeof fetch; window?: unknown };
  const origFetch = g.fetch;
  const origWin = g.window;
  let fetchCalls = 0;

  g.window = {
    setTimeout,
    clearTimeout,
    location: { protocol: 'http:' }
  };
  memTextCache.clear();
  g.fetch = (async () => {
    fetchCalls += 1;
    return new Response('', { status: 200 });
  }) as typeof fetch;

  try {
    const probeRes = await probeStandaloneHosts([{ url: 'https://reelix.ac/watch/movie/1515392', host: 'reelix.ac' }], true);
    assert.equal(probeRes.ok, true);
    assert.equal(probeRes.probed, 0);
    assert.equal(fetchCalls, 0);

    const raceRes = (await handleRaceRoutes('/api/site/race', 'POST', {
      cacheKey: 'cors-skip-http-origin',
      forceFresh: true,
      sites: [{ url: 'https://reelix.ac/watch/movie/1515392', host: 'reelix.ac' }]
    })) as { ok: boolean; tried?: number };
    assert.equal(raceRes.ok, false);
    assert.equal(raceRes.tried, 0);
    assert.equal(fetchCalls, 0);
  } finally {
    memTextCache.clear();
    g.fetch = origFetch;
    g.window = origWin;
  }
});

test('standalone handleIptvRoutes validates Stalker, constructs Xtream get.php URL, and reports load errors', async () => {
  const g = globalThis as unknown as { fetch: typeof fetch; window?: unknown };
  const origFetch = g.fetch;
  const origWin = g.window;
  const lsData = new Map<string, string>();
  const seenUrls: string[] = [];

  const mockLocalStorage = {
    get length() { return lsData.size; },
    key: (i: number) => [...lsData.keys()][i] ?? null,
    getItem: (k: string) => lsData.get(k) ?? null,
    setItem: (k: string, v: string) => { lsData.set(k, String(v)); },
    removeItem: (k: string) => { lsData.delete(k); }
  };

  g.window = { setTimeout, clearTimeout, localStorage: mockLocalStorage };
  memTextCache.clear();
  g.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    seenUrls.push(url);
    if (url.startsWith('http://xtream.example:8080/get.php')) {
      return new Response('#EXTM3U\n#EXTINF:-1 group-title="News",Alpha HD\nhttps://stream.example/alpha.m3u8\n', { status: 200 });
    }
    if (url === 'https://dead-m3u.example/list.m3u') {
      return new Response('', { status: 500 });
    }
    return new Response('', { status: 404 });
  }) as typeof fetch;

  try {
    await assert.rejects(
      () => handleIptvRoutes(
        '/api/iptv/playlists',
        'POST',
        new URLSearchParams(),
        { name: 'My Stalker', kind: 'stalker', url: 'http://portal.example/c/', mac: '00:1A:79:00:00:01' },
        async () => undefined
      ),
      /Settings → Connection/
    );

    const xtRes = (await handleIptvRoutes(
      '/api/iptv/playlists',
      'POST',
      new URLSearchParams(),
      { name: 'My Xtream', kind: 'xtream', url: 'http://xtream.example:8080/', username: 'demo', password: 'secret' },
      async () => undefined
    )) as { channelCount?: number; error?: string };
    assert.equal(xtRes.channelCount, 1);
    assert.equal(xtRes.error, undefined);
    assert.equal(
      seenUrls.includes('http://xtream.example:8080/get.php?username=demo&password=secret&type=m3u_plus&output=ts'),
      true
    );

    const failRes = (await handleIptvRoutes(
      '/api/iptv/playlists',
      'POST',
      new URLSearchParams(),
      { name: 'Dead M3U', kind: 'm3u', url: 'https://dead-m3u.example/list.m3u' },
      async () => undefined
    )) as { channelCount?: number; error?: string };
    assert.equal(typeof failRes.error, 'string');
    assert.ok((failRes.error ?? '').length > 0);
  } finally {
    memTextCache.clear();
    g.fetch = origFetch;
    g.window = origWin;
  }
});

test('iptv helpers fallback countryName, buildCountryCards ordering, formatChannelSubtitle & standalone health/countryCounts', async () => {
  const intlObj = Intl as unknown as { DisplayNames?: unknown };
  const origDN = intlObj.DisplayNames;
  intlObj.DisplayNames = undefined;
  try {
    assert.equal(countryName('BD'), 'Bangladesh');
    assert.equal(countryName('UK'), 'United Kingdom');
    assert.equal(countryName('INT'), 'International');
    assert.equal(formatChannelSubtitle('Entertainment', 'BD'), 'Entertainment · Bangladesh');
    assert.equal(formatChannelSubtitle('Bangladesh', 'BD'), 'Bangladesh');
    const cards = buildCountryCards(
      ['BD', 'US', 'IN', 'DE'],
      { BD: 10, US: 50, IN: 10, DE: 0 },
      ''
    );
    assert.deepEqual(
      cards.map((c) => `${c.code}:${c.count}`),
      ['US:50', 'BD:10', 'IN:10']
    );
    const filteredCards = buildCountryCards(['BD', 'US', 'IN'], { BD: 10, US: 50, IN: 10 }, 'bang');
    assert.deepEqual(filteredCards.map((c) => c.code), ['BD']);
  } finally {
    intlObj.DisplayNames = origDN;
  }

  const g = globalThis as unknown as { fetch: typeof fetch; window?: unknown };
  const origFetch = g.fetch;
  const origWin = g.window;
  const lsData = new Map<string, string>();
  const mockLocalStorage = {
    get length() { return lsData.size; },
    key: (i: number) => [...lsData.keys()][i] ?? null,
    getItem: (k: string) => lsData.get(k) ?? null,
    setItem: (k: string, v: string) => { lsData.set(k, String(v)); },
    removeItem: (k: string) => { lsData.delete(k); }
  };
  g.window = {
    setTimeout,
    clearTimeout,
    localStorage: mockLocalStorage,
    dispatchEvent: () => true,
    EasyPlayNative: { getProxyBaseUrl: () => 'http://127.0.0.1:9999' }
  };
  memTextCache.clear();
  g.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === 'https://world.example/list.m3u' || url.includes('world.example%2Flist.m3u')) {
      return new Response([
        '#EXTM3U',
        '#EXTINF:-1 tvg-id="ch1.us" group-title="News",US News',
        'https://live.example/us1.m3u8',
        '#EXTINF:-1 tvg-id="ch2.us" group-title="Sports",US Sports',
        'https://live.example/us2.m3u8',
        '#EXTINF:-1 tvg-id="ch3.bd" group-title="Entertainment",Bangla Vision',
        'https://live.example/bd1.m3u8'
      ].join('\n'), { status: 200 });
    }
    if (url.startsWith('http://127.0.0.1:9999/api/proxy?url=')) {
      if (url.includes('bd1.m3u8')) return new Response('', { status: 500 });
      return new Response('', { status: 200 });
    }
    return new Response('', { status: 404 });
  }) as typeof fetch;

  try {
    const pl = (await handleIptvRoutes(
      '/api/iptv/playlists',
      'POST',
      new URLSearchParams(),
      { name: 'World', kind: 'm3u', url: 'https://world.example/list.m3u' },
      async () => undefined
    )) as { id: string; channelCount?: number };
    assert.equal(pl.channelCount, 3);

    const chFiltered = (await handleIptvRoutes(
      '/api/iptv/channels',
      'GET',
      new URLSearchParams([['playlistId', pl.id], ['country', 'US']]),
      {},
      async () => undefined
    )) as { channels: Array<{ name: string }>; countryCounts: Record<string, number> };
    assert.equal(chFiltered.channels.length, 2);
    assert.deepEqual(chFiltered.countryCounts, { US: 2, BD: 1 });

    // History stores country + safe url and rejects javascript:
    const h1 = (await handleIptvRoutes(
      '/api/iptv/history',
      'POST',
      new URLSearchParams(),
      { channelId: `ch-${pl.id}-2`, playlistId: pl.id, name: 'Bangla Vision', country: 'bd', url: 'https://live.example/bd1.m3u8' },
      async () => undefined
    )) as { country?: string; url?: string };
    assert.equal(h1.country, 'BD');
    assert.equal(h1.url, 'https://live.example/bd1.m3u8');

    const h2 = (await handleIptvRoutes(
      '/api/iptv/history',
      'POST',
      new URLSearchParams(),
      { channelId: `ch-${pl.id}-0`, playlistId: pl.id, name: 'Bad', country: 'us', url: 'javascript:alert(1)' },
      async () => undefined
    )) as { url?: string };
    assert.equal(h2.url, undefined);

    // Trigger standalone health check via proxyBase, wait for completion, verify offline & restore
    const chk = (await handleIptvRoutes(
      '/api/iptv/check',
      'POST',
      new URLSearchParams(),
      { playlistId: pl.id },
      async () => undefined
    )) as { started: boolean };
    assert.equal(chk.started, true);
    for (let i = 0; i < 40; i++) {
      const st = (await handleIptvRoutes('/api/iptv/check', 'GET', new URLSearchParams(), {}, async () => undefined)) as { running: boolean };
      if (!st.running) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    const off = (await handleIptvRoutes('/api/iptv/offline', 'GET', new URLSearchParams(), {}, async () => undefined)) as { total: number; channels: Array<{ name: string }> };
    assert.equal(off.total, 1);
    assert.equal(off.channels[0]?.name, 'Bangla Vision');

    const afterCheck = (await handleIptvRoutes(
      '/api/iptv/channels',
      'GET',
      new URLSearchParams([['playlistId', pl.id]]),
      {},
      async () => undefined
    )) as { countryCounts: Record<string, number>; hidden: number; workingCount: number };
    assert.deepEqual(afterCheck.countryCounts, { US: 2 });
    assert.equal(afterCheck.hidden, 1);
    assert.equal(afterCheck.workingCount, 2);

    const rst = (await handleIptvRoutes('/api/iptv/restore', 'POST', new URLSearchParams(), { all: true }, async () => undefined)) as { restored: number };
    assert.equal(rst.restored, 1);
    const offAfter = (await handleIptvRoutes('/api/iptv/offline', 'GET', new URLSearchParams(), {}, async () => undefined)) as { total: number };
    assert.equal(offAfter.total, 0);
  } finally {
    memTextCache.clear();
    g.fetch = origFetch;
    g.window = origWin;
  }
});

test('instant-load: standalone progressive addon race beats dead sibling and exposes cachedRace', async () => {
  const g = globalThis as unknown as { fetch: typeof fetch; window?: unknown };
  const origFetch = g.fetch;
  const origWin = g.window;
  const timers: Array<ReturnType<typeof setTimeout>> = [];
  g.window = {
    setTimeout: (fn: () => void, ms: number) => {
      const t = setTimeout(fn, ms);
      (t as { unref?: () => void }).unref?.();
      timers.push(t);
      return t;
    },
    clearTimeout: (t: ReturnType<typeof setTimeout>) => clearTimeout(t)
  };
  g.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('fast-addon.example/stream/')) {
      return new Response(JSON.stringify({
        streams: [{ name: 'Fast 1080p', title: '1080p WEB-DL 3 GB', url: 'https://cdn.fast.example/1080.m3u8' }]
      }), { status: 200 });
    }
    if (url.includes('dead-addon.example/stream/')) {
      return await new Promise<Response>((resolve) => {
        const t = setTimeout(() => resolve(new Response('', { status: 504 })), 4000);
        (t as { unref?: () => void }).unref?.();
        timers.push(t);
        init?.signal?.addEventListener('abort', () => { clearTimeout(t); resolve(new Response('', { status: 499 })); }, { once: true });
      });
    }
    return new Response('', { status: 404 });
  }) as typeof fetch;

  try {
    const t0 = Date.now();
    const res = (await handleRaceRoutes('/api/site/race', 'POST', {
      cacheKey: 'sa-prog-race-1',
      forceFresh: true,
      imdb: 'tt7654321',
      mediaType: 'movie',
      streamAddons: ['https://fast-addon.example', 'https://dead-addon.example'],
      sites: []
    })) as { ok: boolean; winner?: { url: string } };
    const elapsed = Date.now() - t0;
    assert.equal(res.ok, true);
    assert.equal(res.winner?.url, 'https://cdn.fast.example/1080.m3u8');
    assert.ok(elapsed < 2700, `Expected progressive addon race to ignore dead sibling after 2200ms 4K grace, got ${elapsed}ms`);

    const cached = (await handleRaceRoutes('/api/site/race/cached', 'GET', {}, new URLSearchParams('cacheKey=sa-prog-race-1'))) as {
      hit: boolean;
      winner?: { url: string };
    };
    assert.equal(cached.hit, true);
    assert.equal(cached.winner?.url, 'https://cdn.fast.example/1080.m3u8');

    const cachedBody = (await handleRaceRoutes('/api/site/race/cached', 'GET', { cacheKey: 'sa-prog-race-1' })) as {
      hit: boolean;
      winner?: { url: string };
    };
    assert.equal(cachedBody.hit, true);

    const miss = (await handleRaceRoutes('/api/site/race/cached', 'GET', {}, new URLSearchParams('cacheKey=sa-prog-missing'))) as {
      hit: boolean;
    };
    assert.equal(miss.hit, false);
  } finally {
    for (const t of timers) clearTimeout(t);
    memTextCache.clear();
    g.fetch = origFetch;
    g.window = origWin;
  }
});

test('instant-load: title preview and person photo memos store and peek synchronously', async () => {
  const { seedTitlePreview, peekTitlePreview, seedPersonPhoto, peekPersonPhoto } = await import('../src/api');
  seedTitlePreview({
    id: 'tt0133093', tmdb: '603', type: 'movie', name: 'The Matrix',
    year: '1999', released: '1999-03-31', rating: '8.7', poster: 'https://img.example/m.jpg',
    background: '', overview: '', runtime: '', genres: '', trailer: '', anime: false, episodes: []
  });
  assert.equal(peekTitlePreview('movie', 'tt0133093')?.name, 'The Matrix');
  assert.equal(peekTitlePreview('series', 'tt0133093'), null);

  seedPersonPhoto('Keanu Reeves', 'https://upload.wikimedia.org/keanu.jpg');
  assert.equal(peekPersonPhoto('keanu reeves'), 'https://upload.wikimedia.org/keanu.jpg');
  assert.equal(peekPersonPhoto('Unknown Person'), '');
});

test('wave2: verified-4K filtering, maxSeenHeight persistence, and bare-HTTP probe non-ban', () => {
  const links = buildStandaloneDeeplinks(
    {
      'unextractable-tag4k.example': { movie: '/m/{tmdb}', directExtract: false, catalogCoverage: 0 },
      'scope-4k.example': { movie: '/m/{tmdb}', maxHeight: 1600, directExtract: true },
      'capped-1080.example': { movie: '/m/{tmdb}', maxHeight: 1080, directExtract: true }
    },
    {
      tmdb: '603',
      type: 'movie',
      sitesMeta: new Map([
        ['unextractable-tag4k.example', { has4k: true, directExtract: false, catalogCoverage: 0 }],
        ['capped-1080.example', { has4k: false, maxHeight: 1080, directExtract: true }]
      ])
    }
  );
  const byHost = new Map(links.map((l) => [l.host, l]));
  assert.equal(Boolean(byHost.get('unextractable-tag4k.example')?.has4k), false);
  assert.equal(byHost.get('scope-4k.example')?.has4k, true);
  assert.equal(byHost.get('scope-4k.example')?.maxHeight, 1600);
  assert.equal(Boolean(byHost.get('capped-1080.example')?.has4k), false);
  assert.equal(byHost.get('capped-1080.example')?.maxHeight, 1080);

  const now = 1_700_000_500_000;
  const stats: Record<string, HostStatEntry> = {};
  applyRaceOutcome(stats, { host: 'true-4k.example', outcome: 'win', ms: 500, height: 2160, via: 'http' }, now);
  applyRaceOutcome(stats, { host: 'true-4k.example', outcome: 'win', ms: 500, height: 1080, via: 'http' }, now + 1000);
  assert.equal(stats['true-4k.example'].maxSeenHeight, 2160);
  assert.equal(stats['true-4k.example'].avgHeight, 1620);

  // Two 1080p wins suppress unverified tag-only has4k
  applyRaceOutcome(stats, { host: 'fake-tag4k.example', outcome: 'win', ms: 400, height: 1080, via: 'http' }, now);
  applyRaceOutcome(stats, { host: 'fake-tag4k.example', outcome: 'win', ms: 400, height: 1080, via: 'http' }, now + 1000);
  // Bare-HTTP probeHosts challenge sets probeOk=false but MUST NOT apply 20-min challengedUntil ban
  applyHostProbeResults(stats, { 'waf-probe.example': { ok: false, ms: 100, status: 403, challenged: true } }, now);
  assert.equal(stats['waf-probe.example'].probeOk, false);
  assert.equal(stats['waf-probe.example'].challengedUntil, 0);
  assert.equal(stats['waf-probe.example'].cooldownUntil, 0);

  const ranked = rankStandaloneSites(
    [
      { url: 'https://fake-tag4k.example/1', host: 'fake-tag4k.example', has4k: true },
      { url: 'https://true-4k.example/1', host: 'true-4k.example' }
    ],
    stats,
    '',
    now
  );
  assert.equal(ranked[0].host, 'true-4k.example');
  assert.equal(ranked[0].has4k, true);
  assert.equal(ranked.find((s) => s.host === 'fake-tag4k.example')?.has4k, false);
});

test('wave2: rankStandaloneSites places healthy verified 4K hosts in Slots #0 and #1', () => {
  const now = 1_700_000_600_000;
  const stats: Record<string, HostStatEntry> = {};
  for (let i = 1; i <= 4; i++) {
    applyRaceOutcome(stats, { host: `hd-${i}.example`, outcome: 'win', ms: 250 + i * 20, height: 1080, via: 'http', directPlay: true }, now);
  }
  const ranked = rankStandaloneSites(
    [
      { url: 'https://hd-1.example/1', host: 'hd-1.example' },
      { url: 'https://hd-2.example/1', host: 'hd-2.example' },
      { url: 'https://hd-3.example/1', host: 'hd-3.example' },
      { url: 'https://hd-4.example/1', host: 'hd-4.example' },
      { url: 'https://uhd-a.example/1', host: 'uhd-a.example', has4k: true, maxHeight: 2160 },
      { url: 'https://uhd-b.example/1', host: 'uhd-b.example', has4k: true, maxHeight: 2160 }
    ],
    stats,
    'hd-1.example',
    now,
    0
  );
  assert.equal(ranked[0].has4k, true, `Expected Slot #0 to be 4K, got ${JSON.stringify(ranked.map((s) => s.host))}`);
  assert.equal(ranked[1].has4k, true, `Expected Slot #1 to be 4K, got ${JSON.stringify(ranked.map((s) => s.host))}`);
});

test('wave2: standalone router dispatches early without calling downstream routers', async () => {
  const { handleStandaloneRequest } = await import('../src/standalone');
  const g = globalThis as unknown as { fetch: typeof fetch };
  const origFetch = g.fetch;
  let fetchCalls = 0;
  g.fetch = (async () => {
    fetchCalls += 1;
    throw new Error('Unexpected fetch during short-circuit route');
  }) as typeof fetch;
  try {
    const iptvEpg = await handleStandaloneRequest<Record<string, unknown>>('GET', '/api/iptv/epg');
    assert.deepEqual(iptvEpg, {});
    const status = await handleStandaloneRequest<{ open: number }>('GET', '/api/site/status');
    assert.equal(status.open, 0);
    const clients = await handleStandaloneRequest<unknown[]>('GET', '/api/clients');
    assert.deepEqual(clients, []);
    assert.equal(fetchCalls, 0);
  } finally {
    g.fetch = origFetch;
  }
});

test('wave2: sortStreamCandidatesBest ranks tier first and rankEntries ignores raw play count', async () => {
  const { sortStreamCandidatesBest } = await import('../src/ux-helpers');
  const { isAutoplayReady, rankEntries } = await import('../src/screens/title-helpers');
  const { defaultAutoPlayProfile } = await import('@easyplay/core');

  const profile = { ...defaultAutoPlayProfile(), enabled: true, avoidDolbyVision: false, preferHdr: true };
  const metrics = { bandwidth: 0, elapsedMs: 0, score: 0 };
  const picked = sortStreamCandidatesBest(
    [
      { ...metrics, url: 'https://cdn/1080-hdr.m3u8', type: 'hls', host: 'a', siteUrl: 'a', pageUrl: 'a', qualityHeight: 1080, qualityLabel: '1080p', ttfbMs: 120, via: 'addon', meta: { hdr: 'HDR', cached: true } },
      { ...metrics, url: 'https://cdn/4k-sdr.m3u8', type: 'hls', host: 'b', siteUrl: 'b', pageUrl: 'b', qualityHeight: 2160, qualityLabel: '4K', ttfbMs: 900, via: 'http' }
    ],
    profile
  );
  assert.equal(picked[0].qualityHeight, 2160);

  const dvDemoted = sortStreamCandidatesBest(
    [
      { ...metrics, url: 'https://cdn/4k-dv.m3u8', type: 'hls', host: 'a', siteUrl: 'a', pageUrl: 'a', qualityHeight: 2160, qualityLabel: '4K', ttfbMs: 100, via: 'addon', meta: { hdr: 'DV' } },
      { ...metrics, url: 'https://cdn/4k-hdr10.m3u8', type: 'hls', host: 'b', siteUrl: 'b', pageUrl: 'b', qualityHeight: 2160, qualityLabel: '4K', ttfbMs: 500, via: 'addon', meta: { hdr: 'HDR' } }
    ],
    { ...profile, avoidDolbyVision: true }
  );
  assert.equal(dvDemoted[0].url, 'https://cdn/4k-hdr10.m3u8');

  const capped = sortStreamCandidatesBest(
    [
      { ...metrics, url: 'https://cdn/4k.m3u8', type: 'hls', host: 'a', siteUrl: 'a', pageUrl: 'a', qualityHeight: 2160, qualityLabel: '4K', ttfbMs: 600, via: 'addon' },
      { ...metrics, url: 'https://cdn/1080.m3u8', type: 'hls', host: 'b', siteUrl: 'b', pageUrl: 'b', qualityHeight: 1080, qualityLabel: '1080p', ttfbMs: 100, via: 'addon' }
    ],
    profile,
    1080
  );
  assert.equal(capped[0].qualityHeight, 1080);

  const rankedLinks = rankEntries(
    [
      { host: 'verified-4k.example', url: 'https://verified-4k.example/1', challenged: false },
      { host: 'played-1080.example', url: 'https://played-1080.example/1', challenged: false }
    ],
    (x) => x.host,
    (x) => x.url,
    (x) => x.challenged,
    [],
    new Map(),
    { 'played-1080': 99 }
  );
  assert.equal(rankedLinks[0].host, 'verified-4k.example');

  assert.equal(
    isAutoplayReady({
      t: { id: 'tt1', tmdb: '', type: 'movie', name: 'X', year: '', released: '', rating: '', poster: '', background: '', overview: '', runtime: '', genres: '', trailer: '', anime: false, episodes: [] },
      settingsLoaded: true,
      metaLoaded: false,
      resume: false,
      continueLoaded: true,
      linksLoadedScope: '',
      expectedScope: 'tt1:1:1',
      catalogSitesLoaded: true,
      rankedLinksCount: 0,
      streamAddonsCount: 1,
      hasDebrid: false
    }),
    false
  );
});

test('standalone upgrades cached 480p to delayed HD and declared UHD, with bounded fallback and caps', async () => {
  const g = globalThis as unknown as { fetch: typeof fetch; window?: unknown };
  const origFetch = g.fetch;
  const origWindow = g.window;
  const timers: Array<ReturnType<typeof setTimeout>> = [];
  g.window = {
    setTimeout: (fn: () => void, ms: number) => {
      const t = setTimeout(fn, ms);
      (t as { unref?: () => void }).unref?.();
      timers.push(t);
      return t;
    },
    clearTimeout: (t: ReturnType<typeof setTimeout>) => clearTimeout(t)
  };
  g.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const makeRes = (status: number, body: string) =>
      ({ ok: status >= 200 && status < 300, status, text: async () => body }) as unknown as Response;
    if (url.includes('cached-sd.example/e')) {
      return makeRes(200, '<html><video src="https://cdn.cached-sd.example/master.m3u8"></video></html>');
    }
    if (url === 'https://cdn.cached-sd.example/master.m3u8') {
      return makeRes(200, '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=854x480\n480.m3u8\n');
    }
    if (url === 'https://cdn.cached-sd.example/480.m3u8') {
      return makeRes(200, '#EXTM3U\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXTINF:1800.0,\nseg.ts\n#EXT-X-ENDLIST\n');
    }
    if (url.includes('delay-hd.example/e') || url.includes('delay-uhd.example/e') || url.includes('hung-peer.example/e')) {
      return await new Promise<Response>((resolve) => {
        const h = url.includes('delay-hd') ? 1080 : 2160;
        const delay = url.includes('hung-peer') ? 5000 : h === 1080 ? 600 : 900;
        const t = setTimeout(() => resolve(makeRes(200, `<html><video src="https://cdn.delay.example/movie-${h}p.mp4"></video></html>`)), delay);
        (t as { unref?: () => void }).unref?.();
        timers.push(t);
        init?.signal?.addEventListener('abort', () => { clearTimeout(t); resolve(makeRes(404, '')); }, { once: true });
      });
    }
    return makeRes(404, '');
  }) as typeof fetch;
  try {
    const sd = { url: 'https://cached-sd.example/e', host: 'cached-sd.example', maxHeight: 480 };
    const hd = { url: 'https://delay-hd.example/e', host: 'delay-hd.example', maxHeight: 1080 };
    const uhd = { url: 'https://delay-uhd.example/e', host: 'delay-uhd.example', maxHeight: 2100 };
    const hung = { url: 'https://hung-peer.example/e', host: 'hung-peer.example', maxHeight: 2160 };
    const race = (sites: typeof sd[], cacheKey = '', maxQuality = 0) => handleRaceRoutes('/api/site/race', 'POST', {
      sites, cacheKey, maxQuality
    }) as Promise<{ ok: boolean; raceId: string; elapsedMs: number; winner?: { host: string; qualityHeight: number; via: string } }>;
    const warm = (sites: typeof sd[], cacheKey: string, maxQuality = 0) => handleRaceRoutes('/api/site/race/warm', 'POST', {
      sites, cacheKey, maxQuality
    }) as Promise<{ cached: boolean; raceId?: string }>;
    const key = 'sa-cached-sd-upgrade';
    const first = await race([sd], key);
    assert.equal(first.ok, true);
    assert.equal(first.winner?.qualityHeight, 480);
    assert.equal((await warm([sd, uhd], key, 480)).cached, true);
    assert.equal((await warm([sd, { ...hd, maxHeight: 480 }], key)).cached, true);

    const t2 = Date.now();
    const warming = await warm([sd, hd], key);
    assert.equal(warming.cached, false);
    const second = await race([sd, hd], key);
    const elapsed = Date.now() - t2;
    assert.equal(second.raceId, warming.raceId);
    assert.equal(second.ok, true);
    assert.equal(second.winner?.via, 'http');
    assert.equal(second.winner?.qualityHeight, 1080, 'cached 480p must not short-circuit a reachable 1080p site');
    assert.equal(second.winner?.host, 'delay-hd.example');
    assert.ok(elapsed >= 450, `must wait for the delayed 1080p site, took ${elapsed}ms`);
    assert.equal((await warm([hd, uhd], key, 1080)).cached, true);
    assert.equal((await warm([hd, uhd], key)).cached, false);
    const best = await race([hd, uhd], key);
    assert.equal(best.winner?.qualityHeight, 2160);
    assert.equal(best.winner?.host, uhd.host);
    const sdKey = 'sa-cached-sd-to-uhd';
    assert.equal((await race([sd], sdKey)).winner?.qualityHeight, 480);
    const freshUhd = { url: 'https://fresh-delay-uhd.example/e', host: 'fresh-delay-uhd.example', maxHeight: 2160 };
    assert.equal((await race([sd, freshUhd], sdKey)).winner?.qualityHeight, 2160);

    for (const fallback of [await race([sd, hung], '', 480), await race([sd, { ...hung, maxHeight: 480 }])]) {
      assert.equal(fallback.winner?.qualityHeight, 480);
      assert.ok(fallback.elapsedMs < 500, `unnecessary SD wait: ${fallback.elapsedMs}ms`);
    }
    const bounded = await race([sd, hung]);
    assert.equal(bounded.winner?.qualityHeight, 480);
    assert.ok(bounded.elapsedMs >= 1000 && bounded.elapsedMs < 2900, `expected bounded UHD grace: ${bounded.elapsedMs}ms`);
  } finally {
    for (const t of timers) clearTimeout(t);
    g.fetch = origFetch;
    g.window = origWindow;
  }
});
test('quality-first race: delayed 1440p site beats fast 1080p, and maxQuality=1080 cap settles fast at 1080p', async () => {
  const g = globalThis as unknown as { fetch: typeof fetch; window?: unknown };
  const origFetch = g.fetch;
  const origWindow = g.window;
  const timers: Array<ReturnType<typeof setTimeout>> = [];
  g.window = {
    setTimeout: (fn: () => void, ms: number) => {
      const t = setTimeout(fn, ms);
      (t as { unref?: () => void }).unref?.();
      timers.push(t);
      return t;
    },
    clearTimeout: (t: ReturnType<typeof setTimeout>) => clearTimeout(t)
  };
  g.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const makeRes = (status: number, body: string) =>
      ({ ok: status >= 200 && status < 300, status, text: async () => body }) as unknown as Response;
    if (url.includes('fast-1080q.example/e')) {
      return makeRes(200, '<html><video src="https://cdn.race-quality.example/movie-1080p.mp4"></video></html>');
    }
    if (url.includes('slow-1440q.example/e')) {
      return await new Promise<Response>((resolve) => {
        const t = setTimeout(() => resolve(makeRes(200, '<html><video src="https://cdn.race-quality.example/master-1440.m3u8"></video></html>')), 160);
        (t as { unref?: () => void }).unref?.();
        timers.push(t);
        init?.signal?.addEventListener('abort', () => { clearTimeout(t); resolve(makeRes(404, '')); }, { once: true });
      });
    }
    if (url === 'https://cdn.race-quality.example/master-1440.m3u8') {
      return makeRes(200, '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=8000000,RESOLUTION=2560x1440\n1440-v.m3u8\n');
    }
    if (url === 'https://cdn.race-quality.example/1440-v.m3u8') {
      return makeRes(200, '#EXTM3U\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXTINF:1800.0,\nseg.ts\n#EXT-X-ENDLIST\n');
    }
    return makeRes(404, '');
  }) as typeof fetch;
  try {
    const sites = [
      { url: 'https://slow-1440q.example/e', host: 'slow-1440q.example', maxHeight: 1440 },
      { url: 'https://fast-1080q.example/e', host: 'fast-1080q.example' }
    ];
    const res = (await handleRaceRoutes('/api/site/race', 'POST', {
      cacheKey: 'sa-quality-1440-beats-fast-1080', forceFresh: true, sites
    })) as { ok: boolean; winner?: { host: string; qualityHeight: number } };
    assert.equal(res.ok, true);
    assert.equal(res.winner?.host, 'slow-1440q.example', 'delayed 1440p must beat fast 1080p');
    assert.equal(res.winner?.qualityHeight, 1440);

    const t0 = Date.now();
    const capped = (await handleRaceRoutes('/api/site/race', 'POST', {
      cacheKey: 'sa-quality-1440-capped-1080', forceFresh: true, maxQuality: 1080, sites
    })) as { ok: boolean; winner?: { host: string; qualityHeight: number } };
    const elapsed = Date.now() - t0;
    assert.equal(capped.ok, true);
    assert.equal(capped.winner?.host, 'fast-1080q.example');
    assert.equal(capped.winner?.qualityHeight, 1080);
    assert.ok(elapsed < 400, `cap should not wait for higher 1440p site, took ${elapsed}ms`);
  } finally {
    for (const t of timers) clearTimeout(t);
    g.fetch = origFetch;
    g.window = origWindow;
  }
});

test('site race verifies beyond the first two URL-ranked streams and settles as soon as a 4K manifest is viable', async () => {
  const g = globalThis as unknown as { fetch: typeof fetch; window?: unknown };
  const origFetch = g.fetch;
  const origWindow = g.window;
  const timers: Array<ReturnType<typeof setTimeout>> = [];
  g.window = {
    setTimeout: (fn: () => void, ms: number) => {
      const t = setTimeout(fn, ms);
      (t as { unref?: () => void }).unref?.();
      timers.push(t);
      return t;
    },
    clearTimeout: (t: ReturnType<typeof setTimeout>) => clearTimeout(t)
  };
  g.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const makeRes = (status: number, body: string) =>
      ({ ok: status >= 200 && status < 300, status, text: async () => body }) as unknown as Response;
    if (url.includes('verify-4kq.example/e')) {
      return makeRes(200, '<html><body>'
        + '<video src="https://cdn.verify-4kq.example/one.m3u8"></video>'
        + '<video src="https://cdn.verify-4kq.example/two.m3u8"></video>'
        + '<video src="https://cdn.verify-4kq.example/three.m3u8"></video>'
        + '<video src="https://cdn.verify-4kq.example/four.m3u8"></video>'
        + '</body></html>');
    }
    if (url === 'https://cdn.verify-4kq.example/one.m3u8') {
      return makeRes(200, '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080\none-v.m3u8\n');
    }
    if (url === 'https://cdn.verify-4kq.example/one-v.m3u8' || url === 'https://cdn.verify-4kq.example/two-v.m3u8' || url === 'https://cdn.verify-4kq.example/three-v.m3u8' || url === 'https://cdn.verify-4kq.example/four-v.m3u8') {
      return makeRes(200, '#EXTM3U\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXTINF:1800.0,\nseg.ts\n#EXT-X-ENDLIST\n');
    }
    if (url === 'https://cdn.verify-4kq.example/two.m3u8') {
      return makeRes(200, '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720\ntwo-v.m3u8\n');
    }
    if (url === 'https://cdn.verify-4kq.example/three.m3u8') {
      return makeRes(200, '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=14000000,RESOLUTION=3840x2160\nthree-v.m3u8\n');
    }
    if (url === 'https://cdn.verify-4kq.example/four.m3u8') {
      return await new Promise<Response>((resolve) => {
        const t = setTimeout(() => resolve(makeRes(200, '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=854x480\nfour-v.m3u8\n')), 1500);
        (t as { unref?: () => void }).unref?.();
        timers.push(t);
        init?.signal?.addEventListener('abort', () => { clearTimeout(t); resolve(makeRes(404, '')); }, { once: true });
      });
    }
    return makeRes(404, '');
  }) as typeof fetch;
  try {
    const t0 = Date.now();
    const res = (await handleRaceRoutes('/api/site/race', 'POST', {
      cacheKey: 'sa-verify-all-streams-4k', forceFresh: true,
      sites: [{ url: 'https://verify-4kq.example/e', host: 'verify-4kq.example', maxHeight: 2160 }]
    })) as { ok: boolean; winner?: { host: string; qualityHeight: number; qualityLabel: string } };
    const elapsed = Date.now() - t0;
    assert.equal(res.ok, true);
    assert.equal(res.winner?.qualityHeight, 2160, '4K manifest three.m3u8 must be verified instead of stopping at first two streams');
    assert.equal(res.winner?.qualityLabel, '4K');
    assert.ok(elapsed < 700, `expected immediate settle on viable 4K without waiting for hung 480p sibling (<700ms), got ${elapsed}ms`);
  } finally {
    for (const t of timers) clearTimeout(t);
    g.fetch = origFetch;
    g.window = origWindow;
  }
});
test('standalone racer prefers in-cap 720p over over-cap 4K addon under maxQuality=1080', async () => {
  const g = globalThis as unknown as { fetch: typeof fetch; window?: unknown };
  const origFetch = g.fetch;
  const origWindow = g.window;
  const timers: Array<ReturnType<typeof setTimeout>> = [];
  g.window = {
    setTimeout: (fn: () => void, ms: number) => {
      const t = setTimeout(fn, ms);
      (t as { unref?: () => void }).unref?.();
      timers.push(t);
      return t;
    },
    clearTimeout: (t: ReturnType<typeof setTimeout>) => clearTimeout(t)
  };
  g.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('cap-addon.example/stream/')) {
      return new Response(JSON.stringify({
        streams: [
          { name: '4K DV', title: '2160p HDR', url: 'https://cdn.cap.example/4k.m3u8' },
          { name: '720p', title: '720p WEB-DL', url: 'https://cdn.cap.example/720.m3u8' }
        ]
      }), { status: 200 });
    }
    return new Response('', { status: 404 });
  }) as typeof fetch;
  try {
    const res = (await handleRaceRoutes('/api/site/race', 'POST', {
      cacheKey: 'sa-cap-filter-720-over-4k', forceFresh: true, enumerate: true, maxResults: 8,
      imdb: 'tt1234567', mediaType: 'movie', streamAddons: ['https://cap-addon.example'],
      sites: [], maxQuality: 1080
    })) as { ok: boolean; winner?: { url: string; qualityHeight: number } };
    assert.equal(res.ok, true);
    assert.equal(res.winner?.url, 'https://cdn.cap.example/720.m3u8', 'in-cap 720p must outrank over-cap 4K');
    assert.equal(res.winner?.qualityHeight, 720);
  } finally {
    for (const t of timers) clearTimeout(t);
    memTextCache.clear();
    g.fetch = origFetch;
    g.window = origWindow;
  }
});

test('standalone racer upgrades cached 1080p to healthy 1440p even when cached race had 4K contenders', async () => {
  const g = globalThis as unknown as { fetch: typeof fetch; window?: unknown };
  const origFetch = g.fetch;
  const origWindow = g.window;
  const timers: Array<ReturnType<typeof setTimeout>> = [];
  g.window = {
    setTimeout: (fn: () => void, ms: number) => {
      const t = setTimeout(fn, ms);
      (t as { unref?: () => void }).unref?.();
      timers.push(t);
      return t;
    },
    clearTimeout: (t: ReturnType<typeof setTimeout>) => clearTimeout(t)
  };
  const makeRes = (status: number, body: string) =>
    ({ ok: status >= 200 && status < 300, status, text: async () => body }) as unknown as Response;
  g.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('cached-1080u.example/e')) {
      return makeRes(200, '<html><video src="https://cdn.upgrade-u.example/movie-1080p.mp4"></video></html>');
    }
    if (url.includes('dead-4ku.example/e')) {
      return makeRes(404, '');
    }
    if (url.includes('healthy-1440u.example/e')) {
      return await new Promise<Response>((resolve) => {
        const t = setTimeout(() => resolve(makeRes(200, '<html><video src="https://cdn.upgrade-u.example/master-1440.m3u8"></video></html>')), 140);
        (t as { unref?: () => void }).unref?.();
        timers.push(t);
        init?.signal?.addEventListener('abort', () => { clearTimeout(t); resolve(makeRes(404, '')); }, { once: true });
      });
    }
    if (url === 'https://cdn.upgrade-u.example/master-1440.m3u8') {
      return makeRes(200, '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=8000000,RESOLUTION=2560x1440\n1440-v.m3u8\n');
    }
    if (url === 'https://cdn.upgrade-u.example/1440-v.m3u8') {
      return makeRes(200, '#EXTM3U\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXTINF:1800.0,\nseg.ts\n#EXT-X-ENDLIST\n');
    }
    return makeRes(404, '');
  }) as typeof fetch;
  try {
    const key = 'sa-cached-1080-to-1440-had4k';
    const hd = { url: 'https://cached-1080u.example/e', host: 'cached-1080u.example', maxHeight: 1080 };
    const dead4k = { url: 'https://dead-4ku.example/e', host: 'dead-4ku.example', maxHeight: 2160, has4k: true };
    const first = (await handleRaceRoutes('/api/site/race', 'POST', {
      sites: [hd, dead4k], cacheKey: key, forceFresh: true
    })) as { ok: boolean; winner?: { host: string; qualityHeight: number } };
    assert.equal(first.ok, true);
    assert.equal(first.winner?.qualityHeight, 1080);
    const upgraded = { url: 'https://healthy-1440u.example/e', host: 'healthy-1440u.example', maxHeight: 1440 };
    const t0 = Date.now();
    const second = (await handleRaceRoutes('/api/site/race', 'POST', {
      sites: [hd, upgraded], cacheKey: key
    })) as { ok: boolean; winner?: { host: string; qualityHeight: number }; fromCache?: boolean };
    const elapsed = Date.now() - t0;
    assert.equal(second.ok, true);
    assert.equal(second.winner?.host, 'healthy-1440u.example', 'healthy 1440p must upgrade a cached 1080p with prior 4K contenders');
    assert.equal(second.winner?.qualityHeight, 1440);
    assert.ok(elapsed >= 110, `expected cache miss/upgrade to wait for delayed 1440p, got ${elapsed}ms`);
  } finally {
    for (const t of timers) clearTimeout(t);
    g.fetch = origFetch;
    g.window = origWindow;
  }
});
