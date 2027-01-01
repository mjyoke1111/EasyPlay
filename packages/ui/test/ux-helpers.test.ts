import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  buildNextEpisodeRacePayload,
  buildReRacePayload,
  classifyDoubleClickZone,
  classifyVideoMediaError,
  debridShortBadge,
  extractProviderOptions,
  filterAndSortStreams,
  formatEmptyStreamFilterMessage,
  formatEndsAtClock,
  formatEpisodeAirDate,
  formatFriendlyPlaybackError,
  formatTimeLeft,
  isHlsPrewarmSafeUrl,
  mapCastStreamToPlayerRequest,
  matchLibraryQuery,
  parseIncomingDeepLinkRoute,
  parseStreamSourceExtras,
  parseTitleRoute,
  parseYoutubeTrailerId,
  redactAddonUrl,
  sortStreamCandidatesBest,
  streamEffectiveHeight,
  streamHdrTag,
  streamQualityBucket,
  youtubeEmbedUrl,
  rewriteCastLoopbackUrl
} from '../src/ux-helpers';
import { defaultAutoPlayProfile, type RaceStreamCandidate } from '@easyplay/core';

test('parseYoutubeTrailerId accepts raw IDs and YouTube URL variants while rejecting unsafe URLs', () => {
  assert.equal(parseYoutubeTrailerId('dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
  assert.equal(parseYoutubeTrailerId('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=12s'), 'dQw4w9WgXcQ');
  assert.equal(parseYoutubeTrailerId('https://youtu.be/dQw4w9WgXcQ?si=abc'), 'dQw4w9WgXcQ');
  assert.equal(parseYoutubeTrailerId('https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
  assert.equal(parseYoutubeTrailerId('https://m.youtube.com/shorts/dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
  assert.equal(parseYoutubeTrailerId('javascript:alert(1)'), null);
  assert.equal(parseYoutubeTrailerId('https://evil.example.com/watch?v=dQw4w9WgXcQ'), null);
  assert.equal(parseYoutubeTrailerId('too-short'), null);
  assert.equal(
    youtubeEmbedUrl('https://youtu.be/dQw4w9WgXcQ'),
    'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?autoplay=1&rel=0&modestbranding=1'
  );
  assert.equal(youtubeEmbedUrl('https://vimeo.com/123456'), null);
});

test('parseTitleRoute extracts type, clean id, and autoplay/resume flags without polluting id', () => {
  assert.deepEqual(parseTitleRoute('/title/movie/tt1375666'), {
    type: 'movie',
    id: 'tt1375666',
    autoplay: false,
    resume: false
  });
  assert.deepEqual(parseTitleRoute('/title/series/tt0903747?autoplay=1'), {
    type: 'series',
    id: 'tt0903747',
    autoplay: true,
    resume: false
  });
  assert.deepEqual(parseTitleRoute('/title/movie/tt15239678?resume=1'), {
    type: 'movie',
    id: 'tt15239678',
    autoplay: true,
    resume: true
  });
  assert.equal(parseTitleRoute('/home'), null);
});

test('formatEndsAtClock computes speed-adjusted finish time and rejects invalid/live values', () => {
  const base = Date.UTC(2026, 0, 1, 20, 0, 0);
  const at1x = formatEndsAtClock(3600, 1, base, 'UTC');
  const at2x = formatEndsAtClock(3600, 2, base, 'UTC');
  assert.match(at1x, /21:00|9:00/);
  assert.match(at2x, /20:30|8:30/);
  assert.equal(formatEndsAtClock(0, 1, base, 'UTC'), '');
  assert.equal(formatEndsAtClock(-5, 1, base, 'UTC'), '');
  assert.equal(formatEndsAtClock(Number.NaN, 1, base, 'UTC'), '');
});

test('formatTimeLeft produces concise remaining duration labels for Continue Watching', () => {
  assert.equal(formatTimeLeft(1800, 3600, false), '30m left');
  assert.equal(formatTimeLeft(600, 5400, false), '1h 20m left');
  assert.equal(formatTimeLeft(3580, 3600, false), '<1m left');
  assert.equal(formatTimeLeft(3600, 3600, true), 'Finished');
  assert.equal(formatTimeLeft(0, 0, false), '');
});

test('formatEpisodeAirDate formats past dates and flags future unaired episodes', () => {
  const now = Date.UTC(2026, 5, 15);
  const past = formatEpisodeAirDate('2025-10-12', now);
  assert.equal(past.unaired, false);
  assert.ok(past.label.includes('2025'));

  const future = formatEpisodeAirDate('2026-12-25', now);
  assert.equal(future.unaired, true);
  assert.ok(future.label.includes('2026'));

  assert.deepEqual(formatEpisodeAirDate('', now), { label: '', unaired: false });
  assert.deepEqual(formatEpisodeAirDate('not-a-date', now), { label: '', unaired: false });
});

test('classifyDoubleClickZone maps left/center/right cleanly for seek vs fullscreen', () => {
  assert.equal(classifyDoubleClickZone(100, 0, 1000), 'left');
  assert.equal(classifyDoubleClickZone(500, 0, 1000), 'center');
  assert.equal(classifyDoubleClickZone(850, 0, 1000), 'right');
  assert.equal(classifyDoubleClickZone(0, 0, 0), 'center');
});

test('buildNextEpisodeRacePayload works for Stremio/Nuvio addon and Debrid users with zero site links', () => {
  const payload = buildNextEpisodeRacePayload({
    sites: [],
    title: 'Severance',
    year: '2022',
    imdb: 'tt11280740',
    tmdb: undefined,
    season: 2,
    episode: 4,
    preferredHost: 'torrentio.strem.fun',
    maxQuality: 2160,
    streamAddons: ['https://torrentio.strem.fun']
  });
  assert.equal(payload.mediaType, 'series');
  assert.equal(payload.season, 2);
  assert.equal(payload.episode, 4);
  assert.equal(payload.imdb, 'tt11280740');
  assert.equal(payload.cacheKey, 'tt11280740:series:2:4');
  assert.equal(payload.titleKey, 'tt11280740:s2:e4');
  assert.deepEqual(payload.sites, []);
  assert.deepEqual(payload.streamAddons, ['https://torrentio.strem.fun']);
});

test('buildReRacePayload preserves series season/episode and supports addon-only failover when sites is empty', () => {
  const payload = buildReRacePayload(
    {
      sites: [],
      title: 'Dune: Prophecy',
      cacheKey: 'tt10466872:series:1:3',
      imdb: 'tt10466872',
      mediaType: 'series',
      season: 1,
      episode: 3,
      streamAddons: ['https://comet.example']
    },
    { failedHost: 'dead.host', maxQuality: 1080 }
  );
  assert.ok(payload);
  assert.equal(payload.mediaType, 'series');
  assert.equal(payload.season, 1);
  assert.equal(payload.episode, 3);
  assert.equal(payload.skipSticky, true);
  assert.equal(payload.forceFresh, true);
  assert.deepEqual(payload.streamAddons, ['https://comet.example']);
});

test('filterAndSortStreams supports provider filtering, counts, debrid short badges, and clean empty messages', () => {
  const make = (overrides: Partial<RaceStreamCandidate>): RaceStreamCandidate => ({
    url: 'https://cdn.example/video.mp4',
    type: 'mp4',
    host: 'torrentio.strem.fun',
    siteUrl: '',
    label: 'Torrentio 4K',
    pageUrl: '',
    via: 'addon',
    qualityHeight: 2160,
    qualityLabel: '4K',
    bandwidth: 0,
    ttfbMs: 320,
    elapsedMs: 320,
    score: 100,
    ...overrides
  });
  const streams: RaceStreamCandidate[] = [
    make({
      url: 'https://download.real-debrid.com/a/1.mkv',
      host: 'torrentio.strem.fun',
      label: '[RD+] Torrentio 4K 👤 210',
      qualityHeight: 2160,
      qualityLabel: '4K',
      meta: { cached: true, hdr: 'DV', sizeBytes: 40e9, sizeLabel: '40 GB' }
    }),
    make({
      url: 'https://cdn.torbox.app/a/2.mkv',
      host: 'comet.elfhosted.com',
      label: '[TB+] Comet 1080p 🌱 45',
      qualityHeight: 1080,
      qualityLabel: '1080p',
      ttfbMs: 180,
      meta: { cached: true, hdr: 'HDR', sizeBytes: 6e9, sizeLabel: '6 GB' }
    }),
    make({
      url: 'https://a/3.m3u8',
      host: 'vidsrc.example',
      via: 'browser',
      qualityHeight: 720,
      qualityLabel: '720p',
      ttfbMs: 900
    })
  ];

  const providers = extractProviderOptions(streams);
  assert.equal(providers.length, 3);
  assert.ok(providers.some((p) => p.key === 'torrentio.strem.fun' && p.count === 1));
  assert.deepEqual(parseStreamSourceExtras(streams[0]), { debridBadge: 'RD+', seeders: 210 });
  assert.deepEqual(parseStreamSourceExtras(streams[1]), { debridBadge: 'TB+', seeders: 45 });

  const cometOnly = filterAndSortStreams(streams, {
    quality: 'all',
    provider: 'comet.elfhosted.com',
    sort: 'best',
    profile: defaultAutoPlayProfile()
  });
  assert.equal(cometOnly.length, 1);
  assert.equal(cometOnly[0].host, 'comet.elfhosted.com');

  const cachedFast = filterAndSortStreams(streams, {
    quality: 'cached',
    provider: 'all',
    sort: 'fast',
    profile: defaultAutoPlayProfile()
  });
  assert.equal(cachedFast.length, 2);
  assert.equal(cachedFast[0].host, 'comet.elfhosted.com');

  assert.equal(debridShortBadge('realdebrid', true), 'RD+');
  assert.equal(debridShortBadge('torbox', true), 'TB+');
  assert.equal(debridShortBadge('alldebrid', false), 'AD');
  assert.equal(debridShortBadge('premiumize', true), 'PM+');

  assert.equal(formatEmptyStreamFilterMessage('hdr', 'all'), 'No HDR / DV streams found.');
  assert.equal(formatEmptyStreamFilterMessage('cached', 'all'), 'No cached streams found.');
  assert.equal(formatEmptyStreamFilterMessage('4k', 'comet.elfhosted.com'), 'No 4K streams from comet.elfhosted.com.');
});

test('rewriteCastLoopbackUrl swaps loopback proxy origins for the LAN base only', () => {
  assert.equal(
    rewriteCastLoopbackUrl('http://127.0.0.1:41234/api/proxy?url=x', 'http://192.168.1.5:51234/'),
    'http://192.168.1.5:51234/api/proxy?url=x'
  );
  assert.equal(
    rewriteCastLoopbackUrl('http://localhost:8099/api/proxy?url=x', 'http://10.0.0.9:8099'),
    'http://10.0.0.9:8099/api/proxy?url=x'
  );
  assert.equal(rewriteCastLoopbackUrl('https://cdn.example/video.m3u8', 'http://192.168.1.5:8099'), 'https://cdn.example/video.m3u8');
  assert.equal(rewriteCastLoopbackUrl('http://127.0.0.1:41234/api/proxy?url=x', ''), 'http://127.0.0.1:41234/api/proxy?url=x');
});

test('filterAndSortStreams best mode ranks highest quality first, then fastest TTFB within a tier', () => {
  const make = (overrides: Partial<RaceStreamCandidate>): RaceStreamCandidate => ({
    url: 'https://cdn.example/video.mp4', type: 'mp4', host: 'addon.example', siteUrl: '', label: 'stream',
    pageUrl: '', via: 'addon', qualityHeight: 1080, qualityLabel: '1080p', bandwidth: 0,
    ttfbMs: 300, elapsedMs: 300, score: 0, ...overrides
  });
  const streams: RaceStreamCandidate[] = [
    make({ url: 'https://a/720.m3u8', label: '720p fast', qualityHeight: 720, qualityLabel: '720p', ttfbMs: 20, score: 999 }),
    make({ url: 'https://a/1080-slow.m3u8', label: '1080p slow', qualityHeight: 1080, qualityLabel: '1080p', ttfbMs: 1500, score: 500 }),
    make({ url: 'https://a/1080-fast.m3u8', label: '1080p fast', qualityHeight: 1080, qualityLabel: '1080p', ttfbMs: 80, score: 400 }),
    make({ url: 'https://a/2160-slow.m3u8', label: '4K slow', qualityHeight: 2160, qualityLabel: '4K', ttfbMs: 2500, score: 10 })
  ];
  const ranked = filterAndSortStreams(streams, {
    quality: 'all', provider: 'all', sort: 'best', profile: defaultAutoPlayProfile()
  });
  assert.equal(ranked[0].qualityHeight, 2160, '4K must be first even when slower than 1080p');
  assert.equal(ranked[1].url, 'https://a/1080-fast.m3u8', 'within a tier the fastest TTFB wins');
  assert.equal(ranked[2].url, 'https://a/1080-slow.m3u8');
  assert.equal(ranked[3].qualityHeight, 720);
  // Profile maxResolution caps the tier, so 1080p beats the bigger stream it would refuse.
  const capped = filterAndSortStreams(streams, {
    quality: 'all', provider: 'all', sort: 'best', profile: { ...defaultAutoPlayProfile(), maxResolution: 1080 }
  });
  assert.equal(capped[0].url, 'https://a/1080-fast.m3u8', 'maxResolution=1080 prefers 1080p over 4K');
});

test('stream quality labels classify 4K/1440p/HDR/DV and HDR filter catches label-only tags', () => {
  const make = (overrides: Partial<RaceStreamCandidate>): RaceStreamCandidate => ({
    url: 'https://cdn.example/video.mp4', type: 'mp4', host: 'addon.example', siteUrl: '', label: 'stream',
    pageUrl: '', via: 'addon', qualityHeight: 0, qualityLabel: 'Auto', bandwidth: 0,
    ttfbMs: 300, elapsedMs: 300, score: 0, ...overrides
  });
  assert.equal(streamQualityBucket(make({ qualityLabel: '4K', label: 'Movie 2160p HDR10+ DV' })), '4k');
  assert.equal(streamQualityBucket(make({ qualityLabel: '1440p', label: 'Movie 1440p' })), '1080');
  assert.equal(streamQualityBucket(make({ qualityHeight: 720, qualityLabel: '720p', label: '720p HDR' })), '720');
  assert.equal(streamHdrTag(make({ label: 'Movie 2024 4K Dolby Vision' })), 'DV');
  assert.equal(streamHdrTag(make({ label: '1080p HDR10+' })), 'HDR10+');
  assert.equal(streamHdrTag(make({ label: '1080p HDR' })), 'HDR');
  assert.equal(streamHdrTag(make({ label: 'Movie 2024 HDRip 720p' })), '');
  const streams = [
    make({ url: 'https://x/sdr.m3u8', label: '1080p WEB-DL', qualityHeight: 1080, qualityLabel: '1080p' }),
    make({ url: 'https://x/dv.m3u8', label: '4K Dolby Vision', qualityHeight: 2160, qualityLabel: '4K' })
  ];
  const hdr = filterAndSortStreams(streams, {
    quality: 'hdr', provider: 'all', sort: 'best', profile: defaultAutoPlayProfile()
  });
  assert.deepEqual(hdr.map((x) => x.url), ['https://x/dv.m3u8']);
});

test('sortStreamCandidatesBest enforces 4K>1440>1080>720 tier order, label fallback, cached 4K, and profile caps', () => {
  const make = (overrides: Partial<RaceStreamCandidate>): RaceStreamCandidate => ({
    url: 'https://cdn.example/video.mp4', type: 'mp4', host: 'addon.example', siteUrl: '', label: 'stream',
    pageUrl: '', via: 'addon', qualityHeight: 0, qualityLabel: 'Auto', bandwidth: 0,
    ttfbMs: 300, elapsedMs: 300, score: 0, ...overrides
  });
  const profile = defaultAutoPlayProfile();
  const labelOnly: RaceStreamCandidate[] = [
    make({ url: 'https://x/480', qualityLabel: '480p', label: '480p', ttfbMs: 10 }),
    make({ url: 'https://x/720', qualityLabel: '720p', label: '720p', ttfbMs: 20 }),
    make({ url: 'https://x/1080', qualityLabel: '1080p', label: '1080p', ttfbMs: 30 }),
    make({ url: 'https://x/1440', qualityLabel: '1440p', label: '1440p', ttfbMs: 40 }),
    make({ url: 'https://x/4k', qualityLabel: '4K HDR', label: '4K DV', meta: { hdr: 'DV', cached: true }, ttfbMs: 50 })
  ];
  assert.deepEqual(
    sortStreamCandidatesBest(labelOnly, profile).map((x) => x.url),
    ['https://x/4k', 'https://x/1440', 'https://x/1080', 'https://x/720', 'https://x/480']
  );
  // Even with profile scoring disabled, tier order still comes from labels, never from speed.
  const disabled = sortStreamCandidatesBest(
    [
      make({ url: 'https://x/fast-720', qualityLabel: '720p', label: '720p', ttfbMs: 5 }),
      make({ url: 'https://x/slow-4k', qualityLabel: '4K', label: '2160p', ttfbMs: 2500 })
    ],
    { ...profile, enabled: false }
  );
  assert.equal(disabled[0].url, 'https://x/slow-4k');

  // Cached 4K with only a label still beats a much faster 1080p.
  const cached4k = sortStreamCandidatesBest(
    [
      make({ url: 'https://x/1080-fast', qualityHeight: 1080, qualityLabel: '1080p', ttfbMs: 10 }),
      make({ url: 'https://x/4k-cached', qualityLabel: '4K', label: '4K HDR', meta: { cached: true }, ttfbMs: 900 })
    ],
    profile
  );
  assert.equal(cached4k[0].url, 'https://x/4k-cached');

  // Profile maxResolution and user cap both prefer the in-cap 1080p over a fast cached 4K.
  const cappedPool = [
    make({ url: 'https://x/4k-fast', qualityHeight: 2160, qualityLabel: '4K', meta: { cached: true }, ttfbMs: 10 }),
    make({ url: 'https://x/1080-slow', qualityHeight: 1080, qualityLabel: '1080p', ttfbMs: 900 })
  ];
  assert.equal(sortStreamCandidatesBest(cappedPool, { ...profile, maxResolution: 1080 })[0].url, 'https://x/1080-slow');
  assert.equal(sortStreamCandidatesBest(cappedPool, profile, 1080)[0].url, 'https://x/1080-slow');
  assert.equal(sortStreamCandidatesBest(cappedPool, profile)[0].url, 'https://x/4k-fast');
});

test('streamEffectiveHeight priority avoids URL false positives and streamHdrTag prefers DV labels over meta HDR', () => {
  const base = { type: 'hls', host: 'x', siteUrl: '', pageUrl: '', via: 'addon', bandwidth: 0, ttfbMs: 100, elapsedMs: 100, score: 0 } as const;
  assert.equal(streamEffectiveHeight({ qualityHeight: 0, qualityLabel: '1080p', label: '1080p WEB-DL', url: 'https://cdn.example/2160p/4k/master.m3u8' }), 1080);
  assert.equal(streamEffectiveHeight({ qualityHeight: 0, qualityLabel: 'Auto', label: 'Movie 720p', url: 'https://cdn.example/4k/master.m3u8' }), 720);
  assert.equal(streamEffectiveHeight({ qualityHeight: 0, qualityLabel: 'Auto', label: 'Movie', url: 'https://cdn.example/2160p/master.m3u8' }), 2160);
  assert.equal(streamQualityBucket({ ...base, qualityHeight: 0, qualityLabel: '1080p', label: '1080p WEB-DL', url: 'https://cdn.example/4k/master.m3u8' } as RaceStreamCandidate), '1080');
  assert.equal(streamHdrTag({ meta: { hdr: 'HDR' }, label: '4K Dolby Vision' }), 'DV');
  assert.equal(streamHdrTag({ meta: { hdr: 'HDR' }, label: '4K DV' }), 'DV');
  assert.equal(streamHdrTag({ meta: { hdr: 'DV' }, label: '4K HDR' }), 'DV');
});

test('quality cap filters over-cap streams behind all in-cap candidates, including profile-disabled cap', () => {
  const make = (overrides: Partial<RaceStreamCandidate>): RaceStreamCandidate => ({
    url: 'https://cdn.example/video.mp4', type: 'mp4', host: 'addon.example', siteUrl: '', label: 'stream',
    pageUrl: '', via: 'addon', qualityHeight: 0, qualityLabel: 'Auto', bandwidth: 0,
    ttfbMs: 300, elapsedMs: 300, score: 0, ...overrides
  });
  const profile = defaultAutoPlayProfile();
  const pool = [
    make({ url: 'https://x/4k-fast', qualityHeight: 2160, qualityLabel: '4K', ttfbMs: 5 }),
    make({ url: 'https://x/720-slow', qualityHeight: 720, qualityLabel: '720p', ttfbMs: 900 }),
    make({ url: 'https://x/480-slower', qualityHeight: 480, qualityLabel: '480p', ttfbMs: 1500 })
  ];
  const capped = sortStreamCandidatesBest(pool, { ...profile, maxResolution: 1080 });
  assert.deepEqual(capped.slice(0, 3).map((x) => x.url), ['https://x/720-slow', 'https://x/480-slower', 'https://x/4k-fast']);
  const cappedDisabled = sortStreamCandidatesBest(pool, { ...profile, enabled: false }, 1080);
  assert.deepEqual(cappedDisabled.slice(0, 3).map((x) => x.url), ['https://x/720-slow', 'https://x/480-slower', 'https://x/4k-fast']);
  // Fallback still works when no candidate is in-cap.
  const fallback = sortStreamCandidatesBest(
    [make({ url: 'https://x/4k', qualityHeight: 2160, qualityLabel: '4K', ttfbMs: 900 }), make({ url: 'https://x/480', qualityHeight: 480, qualityLabel: '480p', ttfbMs: 10 })],
    { ...profile, maxResolution: 480 }
  );
  assert.equal(fallback[0].url, 'https://x/480');
});

test('redactAddonUrl hides embedded debrid API keys and token path segments while keeping readable host', () => {
  const rdUrl = 'https://torrentio.strem.fun/sort=qualitysize|realdebrid=SECRETKEY1234567890/manifest.json';
  const redacted = redactAddonUrl(rdUrl);
  assert.equal(redacted.includes('SECRETKEY1234567890'), false);
  assert.ok(redacted.includes('torrentio.strem.fun'));

  const cometUrl = 'https://comet.elfhosted.com/eyJkZWJyaWQiOiJzdXBlcnNlY3JldGtleSJ9/manifest.json';
  const cometRedacted = redactAddonUrl(cometUrl);
  assert.equal(cometRedacted.includes('eyJkZWJyaWQiOiJzdXBlcnNlY3JldGtleSJ9'), false);
  assert.ok(cometRedacted.includes('comet.elfhosted.com'));

  assert.equal(redactAddonUrl('https://v3-cinemeta.strem.io/manifest.json'), 'v3-cinemeta.strem.io');
});

test('matchLibraryQuery normalizes dots/underscores and supports multi-token matching for Debrid and Local libraries', () => {
  const files = [
    { id: '1', name: 'Dune.Part.Two.2024.2160p.REMUX.DV.Atmos.mkv' },
    { id: '2', name: 'Severance_S02E01_1080p_WEB-DL.mkv' },
    { id: '3', name: 'Oppenheimer (2023) 4K HDR.mp4' }
  ];
  const duneHits = matchLibraryQuery(files, 'dune part two', (x) => x.name);
  assert.deepEqual(duneHits.map((x) => x.id), ['1']);

  const sevHits = matchLibraryQuery(files, 'severance s02', (x) => x.name);
  assert.deepEqual(sevHits.map((x) => x.id), ['2']);

  assert.deepEqual(matchLibraryQuery(files, '   ', (x) => x.name), []);
});

test('isHlsPrewarmSafeUrl allows only HLS .m3u8 playlists and blocks live MPEG-TS single-connection channels', () => {
  assert.equal(isHlsPrewarmSafeUrl('https://iptv.example.com/live/ch1.m3u8'), true);
  assert.equal(isHlsPrewarmSafeUrl('https://iptv.example.com/live/ch1.m3u8?token=abc'), true);
  assert.equal(isHlsPrewarmSafeUrl('https://iptv.example.com/live/user/pass/12345.ts'), false);
  assert.equal(isHlsPrewarmSafeUrl('https://iptv.example.com/live/user/pass/12345'), false);
  assert.equal(isHlsPrewarmSafeUrl(''), false);
});

test('parseIncomingDeepLinkRoute handles easyplay://, stremio://, web+easyplay://, and web+stremio:// cleanly', () => {
  assert.equal(parseIncomingDeepLinkRoute('easyplay://title/movie/tt0133093'), '/title/movie/tt0133093');
  assert.equal(parseIncomingDeepLinkRoute('web+easyplay://search?q=Dune'), '/search?q=Dune');
  assert.equal(
    parseIncomingDeepLinkRoute('stremio://torrentio.strem.fun/manifest.json'),
    '/import?url=https%3A%2F%2Ftorrentio.strem.fun%2Fmanifest.json'
  );
  assert.equal(
    parseIncomingDeepLinkRoute('web+stremio://comet.elfhosted.com/manifest.json'),
    '/import?url=https%3A%2F%2Fcomet.elfhosted.com%2Fmanifest.json'
  );
  assert.equal(
    parseIncomingDeepLinkRoute('nuvio://raw.githubusercontent.com/org/nuvio-providers/main/manifest.json'),
    '/import?url=https%3A%2F%2Fraw.githubusercontent.com%2Forg%2Fnuvio-providers%2Fmain%2Fmanifest.json'
  );
  assert.equal(
    parseIncomingDeepLinkRoute('web+nuvio://raw.githubusercontent.com/org/nuvio-providers/main/manifest.json'),
    '/import?url=https%3A%2F%2Fraw.githubusercontent.com%2Forg%2Fnuvio-providers%2Fmain%2Fmanifest.json'
  );
  assert.equal(parseIncomingDeepLinkRoute('javascript:alert(1)'), null);
  assert.equal(parseIncomingDeepLinkRoute('stremio://127.0.0.1:8085/manifest.json'), null);
  assert.equal(parseIncomingDeepLinkRoute('nuvio://169.254.169.254/latest/meta-data/'), null);
  assert.equal(parseIncomingDeepLinkRoute('nuvio://user:pass@evil.example/providers.json'), null);
  assert.equal(parseIncomingDeepLinkRoute('stremio://addon.example/../../etc/passwd'), null);
  assert.equal(parseIncomingDeepLinkRoute('easyplay://import?url=javascript:alert(1)'), null);
  assert.equal(parseIncomingDeepLinkRoute(''), null);
});

test('mapCastStreamToPlayerRequest preserves timestamp, IMDb/TMDB, season/episode, and subtitles across screens', () => {
  const req = mapCastStreamToPlayerRequest({
    url: 'https://cdn.example.com/master.m3u8',
    title: 'Severance',
    type: 'hls',
    startSec: 1842.7,
    imdb: 'tt11280740',
    tmdb: '95396',
    mediaType: 'series',
    season: 2,
    episode: 5,
    poster: 'https://img.example.com/p.jpg',
    subtitles: [{ url: 'https://cdn.example.com/en.vtt', lang: 'en', label: 'English' }]
  });
  assert.equal(req.startSec, 1842);
  assert.equal(req.imdb, 'tt11280740');
  assert.equal(req.seriesKey, 'tt11280740');
  assert.equal(req.season, 2);
  assert.equal(req.episode, 5);
  assert.equal(req.subtitles?.[0]?.label, 'English');
});

test('classifyVideoMediaError distinguishes FFmpegDemuxer seek/read errors from true codec decode errors', () => {
  const seekOnDecodeCode = classifyVideoMediaError(3, 'PipelineStatus::PIPELINE_ERROR_READ: FFmpegDemuxer: demuxer seek failed');
  assert.equal(seekOnDecodeCode.kind, 'network');
  assert.equal(seekOnDecodeCode.isSeekFailure, true);

  const seekOnNetCode = classifyVideoMediaError(2, 'FFmpegDemuxer: demuxer seek failed');
  assert.equal(seekOnNetCode.kind, 'network');
  assert.equal(seekOnNetCode.isSeekFailure, true);

  const openFail = classifyVideoMediaError(4, 'DEMUXER_ERROR_COULD_NOT_OPEN: FFmpegDemuxer: open context failed');
  assert.equal(openFail.kind, 'network');
  assert.equal(openFail.isSeekFailure, false);

  const realDecode = classifyVideoMediaError(3, 'PIPELINE_ERROR_DECODE: VideoDecoder::Decode failed');
  assert.equal(realDecode.kind, 'decode');
  assert.equal(realDecode.isSeekFailure, false);

  const friendly = formatFriendlyPlaybackError('PipelineStatus::PIPELINE_ERROR_READ: FFmpegDemuxer: demuxer seek failed');
  assert.ok(!friendly.includes('PipelineStatus::'), 'should not expose raw C++ PipelineStatus enum');
  assert.match(friendly, /seek|stream|source/i);
});

function readCssRecursive(filePath: string, seen = new Set<string>()): string {
  const abs = resolve(filePath);
  if (seen.has(abs) || !existsSync(abs)) return '';
  seen.add(abs);
  const raw = readFileSync(abs, 'utf8');
  return raw.replace(/@import\s+['"]([^'"]+)['"]\s*;/g, (_m, rel) => readCssRecursive(resolve(abs, '..', String(rel)), seen));
}

test('styles.css hides underlying app shell when native video cutout is active and wraps mobile player title cleanly', () => {
  const candidates = [
    resolve(process.cwd(), 'src/styles.css'),
    resolve(process.cwd(), 'packages/ui/src/styles.css')
  ];
  const cssPath = candidates.find((p) => existsSync(p));
  assert.ok(cssPath, `Could not locate styles.css from ${process.cwd()}`);
  const css = readCssRecursive(cssPath);
  assert.match(css, /html\.native-video-active\s+\.app\s*>\s*main\b/, 'native-video-active must hide .app > main so Title screen cannot cover native video');
  assert.match(css, /html\.native-video-active\s+\.app\s*>\s*\.rail\b/, 'native-video-active must hide .app > .rail so nav bar cannot overlap video');
  assert.match(css, /html\.player-open\s+\.app\s*>\s*\.rail\b/, 'player-open must hide .rail on mobile/desktop');
  assert.match(css, /\.p-title-row\b/, 'player top bar must use responsive .p-title-row');
  assert.match(css, /\.p-error\s*\{[^}]*padding:/, '.p-error must have padding for mobile screens');
  assert.match(css, /::backdrop\s*[,{]/, 'fullscreen ::backdrop must be styled so the UA never paints the native video black');
  assert.match(css, /html\.ep-native-exo\s+body\b/, 'shell-owned ep-native-exo cutout must cover body for native video');
});
