import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  isBlockedUrl,
  filterStreamUrls,
  isLikelyMediaUrl,
  isImageStreamUrl,
  isTrailerOrPromoUrl,
  isTrailerOrPromoLabel
} from '../src/adblock.js';
import { extractMediaUrlsFromHtml, parseStremioStreamList } from '../src/extract.js';
import {
  normalizeCatalog,
  buildSearchUrl,
  cinemetaExtra,
  languagesForCountry,
  platformsForCountry,
  parseCinemetaMeta,
  parseCinemetaList,
  parseTmdbAddonList,
  parseBrandTitle,
  parseIntroDb,
  parseAniSkip,
  isKidSafeTitle,
  rankDeeplinks,
  scoreHostSpeedPriority,
  parseSourceIndex,
  scoreEvent,
  parseScoredEvents,
  parseEventsJson,
  PLAYER_BAR_CONTROL_IDS,
  DEFAULT_PLAYER_BAR_PINS,
  normalizePlayerBarPins
} from '../src/catalog.js';
import { normalizeVideoHeight } from '../src/format.js';
import * as coreIndex from '../src/index.js';

test('isBlockedUrl matches exact hosts and subdomains', () => {
  assert.ok(isBlockedUrl('https://doubleclick.net/x'));
  assert.ok(isBlockedUrl('https://pagead2.googlesyndication.com/pagead/js'));
  assert.ok(isBlockedUrl('https://cdn.hotjar.com/v.js'));
  assert.ok(isBlockedUrl('https://ad.example.com/banner.m3u8'));
  assert.ok(!isBlockedUrl('https://example.com/video.m3u8'));
});

test('isBlockedUrl handles IPv6, uppercase, trailing dots, ports, subdomains, and prototype keys safely', () => {
  // Prototype-pollution & Object.prototype keys as hosts/subdomains
  for (const protoHost of ['__proto__', 'constructor', 'toString', 'valueOf', 'hasOwnProperty', 'prototype']) {
    assert.equal(isBlockedUrl(`https://${protoHost}/video.m3u8`), false, `should not block clean host ${protoHost}`);
    assert.equal(isBlockedUrl(`https://${protoHost}.example.com/video.m3u8`), false);
    assert.equal(isBlockedUrl(`https://${protoHost}.doubleclick.net/pixel.gif`), true, `should block ${protoHost} subdomain of blocked host`);
    assert.equal(isBlockedUrl(`https://${protoHost}/ads/banner.js`), true, `should block ad path on ${protoHost}`);
  }

  // Trailing dots (FQDN form), uppercase, ports, userinfo
  assert.equal(isBlockedUrl('https://doubleclick.net./x'), true);
  assert.equal(isBlockedUrl('https://sub.doubleclick.net../x'), true);
  assert.equal(isBlockedUrl('https://doubleclick.net.:8443/x'), true);
  assert.equal(isBlockedUrl('https://ads.example.com./x'), true);
  assert.equal(isBlockedUrl('https://example.com./video.m3u8'), false);
  assert.equal(isBlockedUrl('HTTPS://DOUBLECLICK.NET/x'), true);
  assert.equal(isBlockedUrl('https://SUB.HOTJAR.COM:8443/v.js'), true);
  assert.equal(isBlockedUrl('https://user:pass@DOUBLECLICK.NET:443/x'), true);
  assert.equal(isBlockedUrl('https://AD.EXAMPLE.COM:8080/x'), true);
  assert.equal(isBlockedUrl('https://ADSERVER.EXAMPLE.COM/x'), true);
  assert.equal(isBlockedUrl('https://ADSERVERS.EXAMPLE.COM/x'), true);

  // Subdomain non-collisions
  assert.equal(isBlockedUrl('https://a.b.c.criteo.com/bid'), true);
  assert.equal(isBlockedUrl('https://notdoubleclick.net/video.m3u8'), false);
  assert.equal(isBlockedUrl('https://doubleclick.net.safe.example/video.m3u8'), false);
  assert.equal(isBlockedUrl('https://adobe.com/video.m3u8'), false);

  // Short blocked path boundary (/ad/ is 4 chars)
  assert.equal(isBlockedUrl('https://example.com/ad/'), true);
  assert.equal(isBlockedUrl('https://example.com?ad_type=banner'), true);

  // IPv6 literals with/without ports, uppercase hex, clean vs blocked paths, malformed brackets
  assert.equal(isBlockedUrl('https://[::1]/video.m3u8'), false);
  assert.equal(isBlockedUrl('http://[::1]:8080/video.mp4'), false);
  assert.equal(isBlockedUrl('http://[2001:DB8::1]:8443/stream.m3u8'), false);
  assert.equal(isBlockedUrl('https://[::ffff:127.0.0.1]/video.m3u8'), false);
  assert.equal(isBlockedUrl('http://[::1]:8080/ads/banner.js'), true);
  assert.equal(isBlockedUrl('https://[2001:db8::1]/ad/'), true);
  assert.equal(isBlockedUrl('http://[::1/ads/banner.js'), false);
  assert.equal(isBlockedUrl('http://[::1]evil/ads/banner.js'), false);
});

test('isLikelyMediaUrl', () => {
  assert.ok(isLikelyMediaUrl('https://cdn.example.com/live/stream.m3u8?session=1'));
  assert.ok(isLikelyMediaUrl('https://cdn.example.com/file.mp4'));
  assert.ok(isLikelyMediaUrl('https://proxy.example.com/fetch?url=https%3A%2F%2Forigin.test%2Fmaster.m3u8'));
  assert.ok(isLikelyMediaUrl('https://proxy.example.com/stream?src=video%2Empd%3Ftok%3D1'));
  assert.ok(!isLikelyMediaUrl('https://example.com/article'));
});

test('filterStreamUrls dedupes, filters and ranks', () => {
  const urls = [
    'https://popads.net/pop.js',
    'https://cdn.example.com/a.m3u8',
    'https://cdn.example.com/a.m3u8',
    'https://cdn.example.com/movie.mp4',
    'https://cdn.example.com/page.html'
  ];
  const out = filterStreamUrls(urls, true);
  assert.equal(out[0], 'https://cdn.example.com/a.m3u8');
  assert.equal(out[1], 'https://cdn.example.com/movie.mp4');
  assert.equal(out.length, 2);
});

test('normalizeCatalog handles array and wrapped shapes', () => {
  const a = normalizeCatalog([
    { name: 'Alpha', url: 'https://alpha.tv', category: 'movies' },
    { title: 'Beta', link: 'https://beta.tv', kind: 'anime' },
    { name: 'bad', url: 'notaurl' }
  ]);
  assert.equal(a.length, 2);
  assert.equal(a[0].name, 'Alpha');
  assert.equal(a[0].category, 'movies');
  assert.equal(a[1].category, 'anime');
  const b = normalizeCatalog({ sources: [{ name: 'Gamma', url: 'https://gamma.tv' }] });
  assert.equal(b.length, 1);
});

test('buildSearchUrl uses template or default', () => {
  const src = { id: 'x', name: 'X', url: 'https://x.tv', category: 'movies', search: '/search?q={query}', enabled: true };
  assert.equal(buildSearchUrl(src, 'star wars'), 'https://x.tv/search?q=star%20wars');
  const src2 = { id: 'y', name: 'Y', url: 'https://y.tv', category: 'other', enabled: true };
  assert.equal(buildSearchUrl(src2, 'dune'), 'https://y.tv/?s=dune');
});

test('isImageStreamUrl detects disguised image hosts and extensions', () => {
  assert.ok(isImageStreamUrl('https://cdn.example.com/seg01.png?tok=1'));
  assert.ok(isImageStreamUrl('https://i.imgur.com/abc123'));
  assert.ok(isImageStreamUrl('https://files.catbox.moe/xyz'));
  assert.ok(!isImageStreamUrl('https://cdn.example.com/master.m3u8'));
});

test('cinemetaExtra, languagesForCountry, and platformsForCountry handle regions and genres', () => {
  assert.equal(cinemetaExtra('series', 'genre=Action%20%26%20Adventure&skip=50'), 'genre=Action&skip=50');
  assert.equal(cinemetaExtra('movie', 'genre=Action%20%26%20Adventure'), 'genre=Action%20%26%20Adventure');
  assert.ok(languagesForCountry('in').includes('Hindi'));
  assert.deepEqual(languagesForCountry('ZZ'), []);
  const inIds = platformsForCountry('IN').map((p) => p.id);
  const usIds = platformsForCountry('US').map((p) => p.id);
  assert.ok(inIds.includes('jhs') && !inIds.includes('dnp') && inIds.includes('kids') && inIds.includes('studios'));
  assert.ok(usIds.includes('dnp') && usIds.includes('hlu') && !usIds.includes('jhs'));
  assert.ok(inIds.includes('mbi') && usIds.includes('mbi'));
});

test('catalog metadata, TMDB, brand, intro and skip parsers handle valid and malformed inputs', () => {
  const meta = parseCinemetaMeta({
    id: 'tt1234567',
    moviedb_id: 42,
    name: 'Test Show',
    poster: 'https://x/poster/small/a.jpg',
    genres: ['Drama', 'Drama', 'Sci-Fi'],
    director: ['Jane Doe', 'John Roe'],
    videos: [{ season: 1, episode: 2, name: 'Ep 2' }, { season: 0, episode: 1, name: 'Special' }]
  }, 'series');
  assert.equal(meta.tmdb, '42');
  assert.equal(meta.poster, 'https://x/poster/medium/a.jpg');
  assert.equal(meta.genres, 'Drama · Sci-Fi');
  assert.equal(meta.director, 'Jane Doe, John Roe');
  assert.equal(meta.episodes.length, 1);

  assert.equal(parseCinemetaList(JSON.stringify({ metas: [{ id: 'tt1', name: 'A' }, { id: '', name: 'NoId' }] }), 'movie').length, 1);
  assert.deepEqual(parseCinemetaList('null', 'movie'), []);

  const tmdb = parseTmdbAddonList(
    JSON.stringify({ metas: [{ id: 'tmdb:99', name: 'M', poster: 'https://img/t/p/w342/a.jpg', links: [{ url: 'https://imdb.com/title/tt7654321' }] }] }),
    'movie'
  );
  assert.equal(tmdb.length, 1);
  assert.equal(tmdb[0].id, 'tt7654321');
  assert.equal(tmdb[0].tmdb, '99');
  assert.equal(tmdb[0].poster, 'https://img/t/p/w500/a.jpg');

  const brandTitle = parseBrandTitle({ id: 'tt9', name: 'Brand Movie', released: '2025-05-01T00:00:00.000Z', tags: ['4k'], genres: ['Family', 'Animation'], votes: 540, pop: 58 });
  assert.equal(brandTitle?.name, 'Brand Movie');
  assert.equal(brandTitle?.released, '2025-05-01T00:00:00.000Z');
  assert.equal(brandTitle?.genres, 'Family · Animation');
  assert.equal(brandTitle?.votes, 540);
  assert.equal(brandTitle?.popularity, 58);
  assert.equal(parseBrandTitle({ id: 'tt10', name: 'No Released' })?.released, '');
  assert.equal(parseBrandTitle({ id: 'bad', name: 'Skip' }), null);

  assert.deepEqual(parseIntroDb(JSON.stringify({ intro: [{ start_ms: 1000, end_ms: 5000 }] })), [{ kind: 'intro', start: 1000, end: 5000 }]);
  assert.deepEqual(parseAniSkip(JSON.stringify({ results: [{ skipType: 'op', interval: { startTime: 10, endTime: 95 } }] })), [
    { kind: 'intro', start: 10000, end: 95000 }
  ]);
  assert.deepEqual(parseIntroDb('null'), []);
  assert.deepEqual(parseAniSkip('not-json'), []);
});

test('rankDeeplinks, parseSourceIndex, and sports event scoring handle ranking and null JSON safely', () => {
  const ranked = rankDeeplinks(
    [
      { host: 'bad.example', url: 'https://bad.example/1', support: 1 },
      { host: 'good.example', url: 'https://good.example/1', support: 3, stable: true, has4k: true },
      { host: 'fav.example', url: 'https://fav.example/1', support: 1 }
    ],
    { 'bad.example': { challenged: true }, 'good.example': { wins: 3 } },
    { favorites: ['https://fav.example'] }
  );
  assert.deepEqual(ranked.map((s) => s.host), ['fav.example', 'good.example', 'bad.example']);
  assert.equal(ranked[2].challenged, true);

  const idx = parseSourceIndex(JSON.stringify({ name: 'Test Index', sources: [{ name: 'Ch', url: 'https://a.tv/list.m3u', type: 'iptv', default: true }] }));
  assert.equal(idx.validJson, true);
  assert.equal(idx.sources[0].type, 'playlist');
  assert.equal(idx.sources[0].isDefault, true);
  assert.deepEqual(parseSourceIndex('null'), { validJson: true, sources: [] });
  assert.equal(parseSourceIndex('{broken').validJson, false);

  const now = 1_700_000_000;
  const eventsJson = JSON.stringify({
    favorites: { IN: ['cricket'] },
    events: [
      { title: 'Upcoming Match', sport: 'Football', start: now + 3600, end: now + 7200, links: ['https://www.s1.example/live'] },
      { title: 'Live Cricket Final', sport: 'Cricket', start: now - 600, end: now + 3600, countries: ['IN'], popularity: 5, links: [{ url: 'https://s2.example/hd', name: 'HD' }] },
      { title: 'Ended', sport: 'Tennis', start: now - 9000, end: now - 100, links: ['https://s3.example/old'] }
    ]
  });
  const scored = parseScoredEvents(eventsJson, 'IN', now);
  assert.equal(scored.length, 2);
  assert.equal(scored[0].event.title, 'Live Cricket Final');
  assert.equal(scored[0].event.live, true);
  assert.ok(scored[0].score > scoreEvent(scored[1].event, 'IN', ['cricket']));
  assert.equal(parseEventsJson(eventsJson, 'IN', now)[1].links[0].name, 's1.example');
  assert.deepEqual(parseScoredEvents('null', 'US', now), []);
});

test('catalog & adblock parsers survive malformed inputs and prototype keys without crashing', () => {
  assert.equal(isLikelyMediaUrl('https://stream.example.com/manifest.json'), false);
  assert.equal(isLikelyMediaUrl('https://media.example.com/app.webmanifest'), false);
  assert.equal(isLikelyMediaUrl('https://cdn.example.com/video.mp4#t=10'), true);
  assert.equal(cinemetaExtra('series', 'genre=toString'), 'genre=toString');

  const cat = normalizeCatalog([null, { name: 'Bad', url: 'http://' }, { name: 'Good', url: 'https://good.tv' }]);
  assert.equal(cat.length, 1);
  assert.equal(cat[0].name, 'Good');

  const idx = parseSourceIndex(JSON.stringify({ sources: [null, { name: 'Ok', url: 'https://ok.tv/idx.json' }] }));
  assert.equal(idx.sources.length, 1);

  assert.equal(parseBrandTitle(null as unknown as Record<string, unknown>), null);

  const meta = parseCinemetaMeta(
    {
      id: 'tt1',
      name: 'Show',
      genres: 'Drama',
      videos: [null, { season: 'x', episode: 'y' }, { season: 1, episode: 1, name: 'Pilot' }],
      trailers: [null]
    },
    'series'
  );
  assert.equal(meta.genres, 'Drama');
  assert.equal(meta.episodes.length, 1);
  assert.equal(meta.episodes[0].title, 'Pilot');

  assert.equal(parseCinemetaList(JSON.stringify({ metas: [null, { id: 'tt1', name: 'Ok' }] }), 'movie').length, 1);
  assert.equal(
    parseTmdbAddonList(
      JSON.stringify({
        metas: [null, { id: 'tmdb:7', name: 'M', links: [null, { url: 'https://imdb.com/title/tt7777777' }] }]
      }),
      'movie'
    ).length,
    1
  );
  assert.equal(parseIntroDb(JSON.stringify({ intro: [null, { start_ms: 1000, end_ms: 5000 }] })).length, 1);
  assert.equal(
    parseAniSkip(JSON.stringify({ results: [null, { skipType: null }, { skipType: 'op', interval: { startTime: 1, endTime: 5 } }] }))
      .length,
    1
  );
  assert.deepEqual(parseScoredEvents(JSON.stringify({ events: [] }), undefined as unknown as string), []);
  assert.equal(
    scoreEvent({ title: 'Match', league: 'L', sport: 'S', popularity: 2, countries: undefined as unknown as string[] }, undefined as unknown as string, []),
    3
  );
  // Prototype keys in rankDeeplinks, languagesForCountry, and parseScoredEvents
  assert.deepEqual(languagesForCountry('__proto__'), []);
  assert.deepEqual(languagesForCountry('constructor'), []);
  assert.deepEqual(parseScoredEvents(JSON.stringify({ favorites: {}, events: [] }), 'constructor'), []);
  const protoRanked = rankDeeplinks(
    [
      { host: 'constructor', url: 'https://constructor/1' },
      { host: '__proto__', url: 'https://__proto__/1' },
      { host: 'toString', url: 'https://toString/1' }
    ],
    {}
  );
  assert.equal(protoRanked.length, 3);
  assert.equal(protoRanked.some((s) => s.challenged), false);
});

test('scoreHostSpeedPriority and rankDeeplinks put probed/fast mirrors ahead of slow, dead, and alphabetical hosts', () => {
  const now = Date.now();
  // Cold-start probe RTT beats A-Z order and failed probes
  const cold = rankDeeplinks(
    [
      { host: 'a-dead.example', url: 'https://a-dead.example/1' },
      { host: 'a-slow.example', url: 'https://a-slow.example/1' },
      { host: 'b-unprobed.example', url: 'https://b-unprobed.example/1' },
      { host: 'z-fast.example', url: 'https://z-fast.example/1' }
    ],
    {},
    {
      hostStats: {
        'a-dead.example': { probeOk: false, probeAt: now - 10_000, probeMs: 500 },
        'a-slow.example': { probeOk: true, probeAt: now - 10_000, probeMs: 4200 },
        'z-fast.example': { probeOk: true, probeAt: now - 10_000, probeMs: 120 }
      }
    }
  );
  assert.deepEqual(
    cold.map((s) => s.host),
    ['z-fast.example', 'b-unprobed.example', 'a-slow.example', 'a-dead.example']
  );

  // Fast proven winner outranks slow winner; HTTP fast-lane gets priority; challenged demotes
  const fastWin = scoreHostSpeedPriority({ wins: 2, fails: 0, avgMs: 900, ewmaTtfbMs: 850, avgHeight: 1080 }, undefined, now);
  const fastHttpWin = scoreHostSpeedPriority({ wins: 2, fails: 0, avgMs: 900, httpWins: 2, avgHeight: 1080 }, undefined, now);
  const slowWin = scoreHostSpeedPriority({ wins: 4, fails: 0, avgMs: 9500, avgHeight: 1080 }, undefined, now);
  const challenged = scoreHostSpeedPriority({ wins: 10, challengedUntil: now + 60_000 }, undefined, now);
  assert.ok(fastHttpWin > fastWin);
  assert.ok(fastWin > slowWin);
  assert.ok(slowWin > challenged);
  assert.equal(challenged, -10_000);
});

test('rankDeeplinks preserves feed order on equal scores instead of alphabetical host sorting', () => {
  const equalSites = [
    { host: 'z-first.example', url: 'https://z-first.example/1', support: 2 },
    { host: 'a-second.example', url: 'https://a-second.example/1', support: 2 },
    { host: 'm-third.example', url: 'https://m-third.example/1', support: 2 }
  ];
  const rankedNoStats = rankDeeplinks(equalSites, {});
  assert.deepEqual(rankedNoStats.map((s) => s.host), ['z-first.example', 'a-second.example', 'm-third.example']);

  const rankedWithEmptyStats = rankDeeplinks(equalSites, {}, { hostStats: {} });
  assert.deepEqual(rankedWithEmptyStats.map((s) => s.host), ['z-first.example', 'a-second.example', 'm-third.example']);
});

test('scoreHostSpeedPriority caps untried SPA HTML probes, boosts directPlay, and penalizes first failures immediately', () => {
  const now = Date.now();
  const fastSpaProbe = scoreHostSpeedPriority({ probeOk: true, probeMs: 30 }, undefined, now);
  const verifiedSlowWin = scoreHostSpeedPriority({ wins: 1, fails: 0, avgMs: 6500 }, undefined, now);
  const verifiedHttp = scoreHostSpeedPriority({ wins: 1, fails: 0, avgMs: 1200, httpWins: 1 }, undefined, now);
  const directPlayHost = scoreHostSpeedPriority({ directPlay: true }, undefined, now);
  const firstFail = scoreHostSpeedPriority({ wins: 0, fails: 1, probeOk: true, probeMs: 30 }, undefined, now);
  const secondFail = scoreHostSpeedPriority({ wins: 0, fails: 2 }, undefined, now);
  const untried = scoreHostSpeedPriority(undefined, undefined, now);

  assert.ok(fastSpaProbe <= 45, `untried probeOk boost must be <= 45, got ${fastSpaProbe}`);
  assert.ok(verifiedSlowWin > fastSpaProbe, 'verified win must outrank 30ms untried SPA HTML probe');
  assert.ok(verifiedHttp > fastSpaProbe, 'HTTP extraction win must outrank 30ms untried SPA HTML probe');
  assert.ok(directPlayHost >= 260 && directPlayHost > fastSpaProbe, 'directPlay grants +260 boost');
  assert.equal(firstFail, -185);
  assert.equal(secondFail, -230);
  assert.ok(firstFail < untried && secondFail < firstFail);

  const ranked = rankDeeplinks(
    [
      { host: 'a-spa-30ms.example', url: 'https://a-spa-30ms.example/1' },
      { host: 'b-failed-once.example', url: 'https://b-failed-once.example/1' },
      { host: 'z-verified-http.example', url: 'https://z-verified-http.example/1' },
      { host: 'm-direct-play.example', url: 'https://m-direct-play.example/1' }
    ],
    {},
    {
      hostStats: {
        'a-spa-30ms.example': { probeOk: true, probeMs: 30 },
        'b-failed-once.example': { wins: 0, fails: 1, probeOk: true, probeMs: 30 },
        'z-verified-http.example': { wins: 1, fails: 0, avgMs: 900, httpWins: 1 },
        'm-direct-play.example': { directPlay: true, wins: 1, fails: 0, avgMs: 700 }
      }
    }
  );
  assert.deepEqual(
    ranked.map((s) => s.host),
    ['m-direct-play.example', 'z-verified-http.example', 'a-spa-30ms.example', 'b-failed-once.example']
  );
});

test('PlayerBarPin contract and normalizePlayerBarPins filter, deduplicate, and handle defaults/empty arrays', () => {
  assert.deepEqual(PLAYER_BAR_CONTROL_IDS, [
    'episodes', 'servers', 'subtitles', 'audio', 'quality', 'cast',
    'enhance', 'speed', 'zoom', 'tools', 'pip', 'fullscreen'
  ]);
  assert.deepEqual(DEFAULT_PLAYER_BAR_PINS, ['subtitles', 'audio', 'quality', 'cast', 'pip', 'fullscreen']);
  assert.equal(coreIndex.normalizePlayerBarPins, normalizePlayerBarPins);
  assert.deepEqual(coreIndex.DEFAULT_PLAYER_BAR_PINS, DEFAULT_PLAYER_BAR_PINS);
  assert.deepEqual(coreIndex.PLAYER_BAR_CONTROL_IDS, PLAYER_BAR_CONTROL_IDS);

  const fromUndef = normalizePlayerBarPins(undefined);
  assert.deepEqual(fromUndef, DEFAULT_PLAYER_BAR_PINS);
  fromUndef.push('tools');
  assert.deepEqual(DEFAULT_PLAYER_BAR_PINS, ['subtitles', 'audio', 'quality', 'cast', 'pip', 'fullscreen']);

  assert.deepEqual(normalizePlayerBarPins(null), DEFAULT_PLAYER_BAR_PINS);
  assert.deepEqual(normalizePlayerBarPins('quality'), DEFAULT_PLAYER_BAR_PINS);
  assert.deepEqual(normalizePlayerBarPins([]), []);
  assert.deepEqual(normalizePlayerBarPins(['invalid', '__proto__', 'constructor', 42]), DEFAULT_PLAYER_BAR_PINS);
  assert.deepEqual(
    normalizePlayerBarPins(['fullscreen', 'quality', 'bogus', 'quality', 'audio', '__proto__', 'subtitles']),
    ['fullscreen', 'quality', 'audio', 'subtitles']
  );
});

test('scoreHostSpeedPriority and rankDeeplinks reward verified directExtract/feedScore hosts and demote dead hosts', () => {
  const now = Date.now();
  const deadScore = scoreHostSpeedPriority(undefined, { dead: true, directExtract: true, feedScore: 990 }, now);
  const challengedScore = scoreHostSpeedPriority(undefined, { challenged: true, feedScore: 990 }, now);
  const topFeedScore = scoreHostSpeedPriority(undefined, { directExtract: true, feedScore: 940, avgMs: 2100, catalogCoverage: 1, stable: true }, now);
  const weakFeedScore = scoreHostSpeedPriority(undefined, { directExtract: false, feedScore: 150, avgMs: 5500 }, now);
  const localWinnerScore = scoreHostSpeedPriority({ wins: 3, fails: 0, directPlay: true, httpWins: 2, avgMs: 420 }, { feedScore: 400 }, now);

  assert.equal(deadScore, -15_000);
  assert.ok(deadScore < challengedScore);
  assert.ok(topFeedScore > weakFeedScore);
  assert.ok(localWinnerScore > topFeedScore, 'local proven direct-play speed wins over static feed metadata');

  const ranked = rankDeeplinks(
    [
      { host: 'dead-host.example', url: 'https://dead-host.example/1', dead: true, score: 999 },
      { host: 'challenged.example', url: 'https://challenged.example/1', challenged: true },
      { host: 'slow-unverified.example', url: 'https://slow-unverified.example/1', score: 120 },
      { host: 'fast-direct.example', url: 'https://fast-direct.example/1', directExtract: true, stable: true, score: 920, catalogCoverage: 1, avgMs: 1800 }
    ],
    {}
  );
  assert.deepEqual(
    ranked.map((s) => s.host),
    ['fast-direct.example', 'slow-unverified.example', 'challenged.example', 'dead-host.example']
  );
});

test('normalizeVideoHeight handles widescreen 4K/HD and 4K-first host scoring/ranking', () => {
  assert.equal(coreIndex.normalizeVideoHeight, normalizeVideoHeight);
  assert.equal(normalizeVideoHeight(3840, 1600), 2160);
  assert.equal(normalizeVideoHeight(3840, 1920), 2160);
  assert.equal(normalizeVideoHeight(2560, 1080), 1440);
  assert.equal(normalizeVideoHeight(1920, 800), 1080);
  assert.equal(normalizeVideoHeight(1280, 534), 720);
  assert.equal(normalizeVideoHeight(854, 480), 480);
  assert.equal(normalizeVideoHeight(640, 360), 360);
  assert.equal(normalizeVideoHeight(0, 0), 0);

  const now = Date.now();
  const score4kAvg = scoreHostSpeedPriority({ wins: 2, fails: 0, avgMs: 900, avgHeight: 2160 }, undefined, now);
  const score1080Avg = scoreHostSpeedPriority({ wins: 2, fails: 0, avgMs: 900, avgHeight: 1080 }, undefined, now);
  assert.ok(score4kAvg > score1080Avg + 50, `expected 4K avgHeight bonus to beat 1080p (${score4kAvg} vs ${score1080Avg})`);

  const rankedNoStats = rankDeeplinks(
    [
      { host: 'a-1080.example', url: 'https://a-1080.example/1', stable: true, directExtract: true, score: 500 },
      { host: 'z-4k.example', url: 'https://z-4k.example/1', stable: true, directExtract: true, score: 500, has4k: true }
    ],
    {}
  );
  assert.deepEqual(rankedNoStats.map((s) => s.host), ['z-4k.example', 'a-1080.example']);

  const rankedWithStats = rankDeeplinks(
    [
      { host: 'a-1080.example', url: 'https://a-1080.example/1', stable: true },
      { host: 'z-4k.example', url: 'https://z-4k.example/1', stable: true, has4k: true }
    ],
    {},
    {
      hostStats: {
        'a-1080.example': { probeOk: true, probeAt: now - 1000, probeMs: 120 },
        'z-4k.example': { probeOk: true, probeAt: now - 1000, probeMs: 150 }
      }
    }
  );
  assert.deepEqual(rankedWithStats.map((s) => s.host), ['z-4k.example', 'a-1080.example']);
});

test('unified trailer/promo URL & label filter blocks promos and preserves titles with keyword guard', () => {
  assert.equal(coreIndex.isTrailerOrPromoUrl, isTrailerOrPromoUrl);
  assert.equal(coreIndex.isTrailerOrPromoLabel, isTrailerOrPromoLabel);

  // Separators across /, ., -, _, ?, &, =, whitespace and embed domains
  assert.equal(isTrailerOrPromoUrl('https://cdn.example.com/movies/official_trailer.mp4'), true);
  assert.equal(isTrailerOrPromoUrl('https://cdn.example.com/watch?preview=1&hd=1'), true);
  assert.equal(isTrailerOrPromoUrl('https://cdn.example.com/video/behind-the-scenes/clip.m3u8'), true);
  assert.equal(isTrailerOrPromoUrl('https://cdn.example.com/sample/movie.mkv'), true);
  assert.equal(isTrailerOrPromoUrl('https://cdn.example.com/sizzle_reel_4k.mp4'), true);
  assert.equal(isTrailerOrPromoUrl('https://cdn.example.com/tv_spot_final.mp4'), true);
  assert.equal(isTrailerOrPromoUrl('https://www.youtube.com/embed/abc123'), true);
  assert.equal(isTrailerOrPromoUrl('https://www.youtube-nocookie.com/embed/abc123'), true);
  assert.equal(isTrailerOrPromoUrl('https://youtu.be/abc123'), true);
  assert.equal(isTrailerOrPromoUrl('https://www.imdb.com/video/vi123456'), true);
  assert.equal(isTrailerOrPromoUrl('https://r1---sn.googlevideo.com/videoplayback?itag=22'), true);

  // False-positive guard via titleHint ("Trailer Park Boys")
  assert.equal(
    isTrailerOrPromoUrl('https://cdn.example.com/trailer-park-boys/s01e01-1080p.mkv', 'Trailer Park Boys'),
    false
  );
  assert.equal(
    isTrailerOrPromoLabel('Trailer.Park.Boys.S01E01.1080p', 'Trailer Park Boys'),
    false
  );
  assert.equal(
    isTrailerOrPromoUrl('https://cdn.example.com/trailer-park-boys/official-teaser.mp4', 'Trailer Park Boys'),
    true
  );
  assert.equal(isTrailerOrPromoUrl('https://www.youtube.com/embed/tpb', 'Trailer Park Boys'), true);

  // filterStreamUrls, extractMediaUrlsFromHtml, parseStremioStreamList reject trailers & check behaviorHints.filename
  assert.deepEqual(
    filterStreamUrls(
      [
        'https://cdn.example.com/videos/movie-trailer.m3u8',
        'https://cdn.example.com/videos/feature/master.m3u8'
      ],
      false
    ),
    ['https://cdn.example.com/videos/feature/master.m3u8']
  );

  const html = '<video src="https://cdn.example.com/pre-roll/clip.mp4"></video><source src="https://cdn.example.com/main/1080.m3u8">';
  assert.deepEqual(extractMediaUrlsFromHtml(html, 'https://site.example/'), ['https://cdn.example.com/main/1080.m3u8']);

  const parsed = parseStremioStreamList(
    {
      streams: [
        { url: 'https://cdn.example.com/a.mkv', name: '4K Teaser', title: 'Movie' },
        { url: 'https://cdn.example.com/b.mkv', name: 'Stream 4K', behaviorHints: { filename: 'Movie.2024.Sample.2160p.mkv' } },
        { url: 'https://cdn.example.com/real.mkv', name: 'Stream 4K', behaviorHints: { filename: 'Movie.2024.2160p.WEB-DL.mkv' } }
      ]
    },
    'addon.example'
  );
  assert.deepEqual(parsed.map((s) => s.url), ['https://cdn.example.com/real.mkv']);
});

test('scoreHostSpeedPriority strongly favors 4K priors while keeping dead/challenged penalties dominant', () => {
  const now = Date.now();
  const s4k = scoreHostSpeedPriority({ probeOk: true, probeAt: now - 1000, probeMs: 300 }, { has4k: true, stable: true }, now);
  const s1080 = scoreHostSpeedPriority({ probeOk: true, probeAt: now - 1000, probeMs: 100 }, { stable: true }, now);
  assert.ok(s4k > s1080 + 200, `expected has4k prior (+320) to beat faster 1080p host (${s4k} vs ${s1080})`);

  const challenged4k = scoreHostSpeedPriority({ wins: 5, fails: 1, avgHeight: 2160, challengedUntil: now + 60_000 }, { has4k: true }, now);
  assert.ok(challenged4k < s1080 - 1500, `expected challenged penalty to still dominate (${challenged4k} vs ${s1080})`);
});

test('isKidSafeTitle admits all-ages ratings and family genres, but rejects mature titles', () => {
  assert.equal(isKidSafeTitle({ ageRating: 'TV-G', genres: 'Family · Animation' }), true);
  assert.equal(isKidSafeTitle({ ageRating: 'PG', genres: 'Adventure · Family' }), true);
  assert.equal(isKidSafeTitle({ ageRating: '', genres: 'Kids · Animation' }), true);
  assert.equal(isKidSafeTitle({ ageRating: 'TV-MA', genres: 'Family' }), false);
  assert.equal(isKidSafeTitle({ ageRating: 'R', genres: 'Animation' }), false);
  assert.equal(isKidSafeTitle({ ageRating: 'PG-13', genres: 'Action' }), false);
  assert.equal(isKidSafeTitle({ ageRating: '', genres: 'Horror · Family' }), false);
  assert.equal(isKidSafeTitle({ ageRating: '', genres: 'Slice of Life' }), false);
  assert.equal(isKidSafeTitle({ ageRating: '', genres: 'Animation', anime: false }, true), true);
  assert.equal(isKidSafeTitle({ ageRating: '', genres: 'Animation', anime: true }, true), false);
  // A blocked genre always wins over an all-ages rating (mislabeled provider data).
  assert.equal(isKidSafeTitle({ ageRating: 'PG', genres: 'Horror · Family' }), false);
  assert.equal(isKidSafeTitle({ ageRating: 'TV-G', genres: 'Crime · Comedy' }), false);
  assert.equal(isKidSafeTitle({ ageRating: 'G', genres: 'Erotic' }), false);
  // Numeric-plus ratings must be blocked even when the genre says Family.
  assert.equal(isKidSafeTitle({ ageRating: '18+', genres: 'Family · Animation' }), false);
  assert.equal(isKidSafeTitle({ ageRating: '16+', genres: 'Family' }), false);
  assert.equal(isKidSafeTitle({ ageRating: 'MA15+', genres: 'Family' }), false);
  assert.equal(isKidSafeTitle({ ageRating: 'R18+', genres: 'Family' }), false);
  assert.equal(isKidSafeTitle({ ageRating: 'TV-14', genres: 'Family' }), false);
  assert.equal(isKidSafeTitle({ ageRating: 'PG-13', genres: 'Family' }), false);
  assert.equal(isKidSafeTitle({ ageRating: '0+', genres: 'Family' }), true);
  assert.equal(isKidSafeTitle({ ageRating: '6+', genres: 'Animation' }), true);
});
