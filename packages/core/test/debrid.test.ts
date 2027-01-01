import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEBRID_PROVIDERS,
  maskApiKey,
  sanitizeDebridSettings,
  defaultHomeRows,
  normalizeHomeRows,
  defaultAutoPlayProfile,
  DEFAULT_AUTO_PLAY_PROFILE,
  scoreStreamForProfile,
  matchDebridCloudTitle,
  DEFAULT_SETTINGS
} from '../src/index.js';
import type {
  AppSettings,
  AutoPlayProfile,
  DebridCloudItem,
  DebridProvider,
  DebridSettings,
  HomeRowConfig
} from '../src/index.js';

const GB = 1024 * 1024 * 1024;

test('DEBRID_PROVIDERS defines all four supported Debrid providers with clean metadata', () => {
  const ids = DEBRID_PROVIDERS.map((p) => p.id);
  assert.deepEqual(ids, ['realdebrid', 'torbox', 'alldebrid', 'premiumize']);
  for (const provider of DEBRID_PROVIDERS) {
    assert.ok(provider.name.length > 0, `expected name for ${provider.id}`);
    assert.ok(provider.keyUrl.startsWith('https://'), `expected https keyUrl for ${provider.id}`);
    assert.ok(provider.summary.length > 10, `expected summary for ${provider.id}`);
    assert.equal(/raw\.githubusercontent\.com/i.test(provider.keyUrl), false);
  }
});

test('maskApiKey masks empty, short (<6), boundary (=6), and long API keys without leaking secrets', () => {
  assert.equal(maskApiKey(undefined), '');
  assert.equal(maskApiKey(''), '');
  assert.equal(maskApiKey('   \t\n  '), '');
  assert.equal(maskApiKey('a'), '••••');
  assert.equal(maskApiKey('12345'), '••••');
  assert.equal(maskApiKey('  abc  '), '••••');
  assert.equal(maskApiKey('ab1234'), '••••1234');
  assert.equal(maskApiKey('  rd_super_secret_token_9876  '), '••••9876');
});

test('sanitizeDebridSettings never returns raw API keys and normalizes all four providers', () => {
  const empty = sanitizeDebridSettings(undefined);
  const providers: DebridProvider[] = ['realdebrid', 'torbox', 'alldebrid', 'premiumize'];
  for (const id of providers) {
    assert.deepEqual(empty[id], { configured: false, enabled: false, maskedKey: '' });
  }

  const raw: DebridSettings = {
    realdebrid: { enabled: true, apiKey: 'rd_secret_key_11223344', label: '  Living Room RD  ' },
    torbox: { enabled: false, apiKey: 'tb_paused_secret_9988', label: 'Backup' },
    alldebrid: { enabled: true, apiKey: 'short' },
    premiumize: { enabled: true, apiKey: '   ', label: 'Blank Key' }
  };

  const sanitized = sanitizeDebridSettings(raw);
  const json = JSON.stringify(sanitized);

  assert.equal(json.includes('rd_secret_key_11223344'), false);
  assert.equal(json.includes('tb_paused_secret_9988'), false);
  assert.equal(json.includes('short'), false);
  assert.equal(json.includes('apiKey'), false);

  assert.deepEqual(sanitized.realdebrid, {
    configured: true,
    enabled: true,
    maskedKey: '••••3344',
    label: 'Living Room RD'
  });
  assert.deepEqual(sanitized.torbox, {
    configured: true,
    enabled: false,
    maskedKey: '••••9988',
    label: 'Backup'
  });
  assert.deepEqual(sanitized.alldebrid, {
    configured: true,
    enabled: true,
    maskedKey: '••••'
  });
  assert.deepEqual(sanitized.premiumize, {
    configured: false,
    enabled: false,
    maskedKey: '',
    label: 'Blank Key'
  });
});

test('defaultHomeRows returns canonical list and fresh copies each call', () => {
  const rows = defaultHomeRows();
  assert.deepEqual(rows, [
    { id: 'continue', label: 'Continue Watching', enabled: true },
    { id: 'mylist', label: 'My List', enabled: true },
    { id: 'debrid', label: 'Debrid Cloud', enabled: true },
    { id: 'hubs', label: 'Streaming Hubs', enabled: true },
    { id: 'kids', label: 'Kids & Family', enabled: true },
    { id: 'trending', label: 'Trending & Popular', enabled: true },
    { id: 'genres', label: 'Genres & Curated', enabled: true },
    { id: 'addons', label: 'Catalog Addons & MDBList', enabled: true },
    { id: 'iptv', label: 'Live IPTV & Sports', enabled: true },
    { id: 'local', label: 'Local Media', enabled: true }
  ]);

  rows[0].enabled = false;
  rows.pop();
  const fresh = defaultHomeRows();
  assert.equal(fresh.length, 10);
  assert.equal(fresh[0].enabled, true);
});

test('normalizeHomeRows preserves user order and enabled flags, drops invalid/duplicates, and appends missing defaults', () => {
  assert.deepEqual(normalizeHomeRows(undefined), defaultHomeRows());
  assert.deepEqual(normalizeHomeRows([]), defaultHomeRows());

  const custom: HomeRowConfig[] = [
    { id: 'debrid', label: 'Debrid Cloud', enabled: true },
    { id: 'invalid-row', label: 'Bogus', enabled: true },
    { id: '__proto__', label: 'Proto', enabled: true },
    { id: 'constructor', label: 'Ctor', enabled: true },
    { id: 'iptv', label: 'Live IPTV & Sports', enabled: false },
    { id: 'debrid', label: 'Duplicate Debrid', enabled: false },
    { id: 'continue', label: '', enabled: true }
  ];

  const normalized = normalizeHomeRows(custom);
  assert.equal(normalized.length, 10);
  assert.deepEqual(
    normalized.map((r) => r.id),
    ['debrid', 'iptv', 'continue', 'mylist', 'hubs', 'kids', 'trending', 'genres', 'addons', 'local']
  );
  assert.equal(normalized[0].enabled, true);
  assert.equal(normalized[1].enabled, false);
  assert.equal(normalized[2].label, 'Continue Watching');
  assert.equal(normalized[3].enabled, true);
});

test('defaultAutoPlayProfile returns sensible defaults and AppSettings accepts backward-compatible fields', () => {
  const profile = defaultAutoPlayProfile();
  assert.equal(profile.enabled, true);
  assert.equal(profile.maxResolution, 2160);
  assert.equal(profile.preferCached, true);
  assert.equal(profile.preferDebrid, true);
  assert.equal(profile.avoidDolbyVision, false);

  const settings: AppSettings = {
    ...DEFAULT_SETTINGS,
    debrid: { realdebrid: { enabled: true, apiKey: 'abcdef1234' } },
    autoPlayProfile: profile,
    homeRows: defaultHomeRows()
  };
  assert.equal(settings.homeRows?.length, 10);
  assert.equal(settings.autoPlayProfile?.maxResolution, 2160);
});

test('scoreStreamForProfile is deterministic and enforces maxResolution cap', () => {
  const uhd = {
    url: 'https://cdn.example/movie-4k.mkv',
    label: '[RD+] Movie.2160p.REMUX.HDR.Atmos',
    qualityHeight: 2160,
    meta: { hdr: 'HDR' as const, source: 'REMUX' as const, audio: 'Atmos' as const, cached: true }
  };
  const fhd = {
    url: 'https://cdn.example/movie-1080.mkv',
    label: '[RD+] Movie.1080p.WEB-DL',
    qualityHeight: 1080,
    meta: { source: 'WEB-DL' as const, cached: true }
  };
  const hd = {
    url: 'https://cdn.example/movie-720.mkv',
    label: '[RD+] Movie.720p.WEB-DL',
    qualityHeight: 720,
    meta: { source: 'WEB-DL' as const, cached: true }
  };

  assert.equal(scoreStreamForProfile(uhd), scoreStreamForProfile(uhd));

  const cap2160: AutoPlayProfile = { maxResolution: 2160 };
  assert.ok(scoreStreamForProfile(uhd, cap2160) > scoreStreamForProfile(fhd, cap2160));

  const cap1080: AutoPlayProfile = { maxResolution: 1080 };
  assert.ok(
    scoreStreamForProfile(fhd, cap1080) > scoreStreamForProfile(uhd, cap1080),
    '1080p stream must outscore 4K stream when maxResolution is 1080'
  );
  assert.ok(scoreStreamForProfile(fhd, cap1080) > scoreStreamForProfile(hd, cap1080));

  const cap720: AutoPlayProfile = { maxResolution: 720 };
  assert.ok(
    scoreStreamForProfile(hd, cap720) > scoreStreamForProfile(fhd, cap720),
    '720p stream must outscore 1080p stream when maxResolution is 720'
  );
});

test('scoreStreamForProfile heavily demotes Dolby Vision while boosting HDR10/SDR when avoidDolbyVision is enabled', () => {
  const dv4k = {
    label: '[RD+] Dune.2160p.REMUX.DV.HEVC.TrueHD.Atmos',
    qualityHeight: 2160,
    meta: { hdr: 'DV' as const, codec: 'HEVC' as const, source: 'REMUX' as const, audio: 'Atmos' as const, cached: true }
  };
  const hdr10p4k = {
    label: '[RD+] Dune.2160p.WEB-DL.HDR10+.HEVC',
    qualityHeight: 2160,
    meta: { hdr: 'HDR10+' as const, codec: 'HEVC' as const, source: 'WEB-DL' as const, cached: true }
  };
  const hdr10_4k = {
    label: '[RD+] Dune.2160p.WEB-DL.HDR10.HEVC',
    qualityHeight: 2160,
    meta: { hdr: 'HDR' as const, codec: 'HEVC' as const, source: 'WEB-DL' as const, cached: true }
  };
  const sdr1080 = {
    label: '[RD+] Dune.1080p.WEB-DL.x264',
    qualityHeight: 1080,
    meta: { codec: 'AVC' as const, source: 'WEB-DL' as const, cached: true }
  };

  const nonDvTv: AutoPlayProfile = { avoidDolbyVision: true, preferHdr: true };
  const sDv = scoreStreamForProfile(dv4k, nonDvTv);
  const sHdr10p = scoreStreamForProfile(hdr10p4k, nonDvTv);
  const sHdr10 = scoreStreamForProfile(hdr10_4k, nonDvTv);
  const sSdr = scoreStreamForProfile(sdr1080, nonDvTv);

  assert.ok(sHdr10p > sHdr10, 'HDR10+ should edge HDR10 when preferHdr is true');
  assert.ok(sHdr10 > sSdr, '4K HDR10 should beat 1080p SDR');
  assert.ok(sSdr > sDv, 'even 1080p SDR must beat 4K DV REMUX when avoidDolbyVision is enabled');

  const sdrOnlyTv: AutoPlayProfile = { avoidDolbyVision: true, preferHdr: false };
  const sdr4k = { label: '[RD+] Dune.2160p.WEB-DL.HEVC', qualityHeight: 2160, meta: { codec: 'HEVC' as const, source: 'WEB-DL' as const, cached: true } };
  assert.ok(scoreStreamForProfile(sdr4k, sdrOnlyTv) > scoreStreamForProfile(hdr10_4k, sdrOnlyTv));
  assert.ok(scoreStreamForProfile(hdr10_4k, sdrOnlyTv) > scoreStreamForProfile(dv4k, sdrOnlyTv));

  const dvCapableTv: AutoPlayProfile = { avoidDolbyVision: false, preferHdr: true };
  assert.ok(scoreStreamForProfile(dv4k, dvCapableTv) > scoreStreamForProfile(hdr10_4k, dvCapableTv));
});

test('scoreStreamForProfile enforces maxSizeGb cap and rewards cached, debrid, and preferredAudio matches', () => {
  const remux64 = {
    label: '[RD+] Movie.2160p.REMUX 64 GB',
    qualityHeight: 2160,
    meta: { source: 'REMUX' as const, cached: true, sizeBytes: 64 * GB }
  };
  const web14 = {
    label: '[RD+] Movie.2160p.WEB-DL 14 GB',
    qualityHeight: 2160,
    meta: { source: 'WEB-DL' as const, cached: true, sizeBytes: 14 * GB }
  };
  const compact8 = {
    label: '[RD+] Movie.1080p.WEB-DL 8 GB',
    qualityHeight: 1080,
    meta: { source: 'WEB-DL' as const, cached: true, sizeBytes: 8 * GB }
  };
  const exact10 = {
    label: '[RD+] Movie.1080p.WEB-DL 10 GB',
    qualityHeight: 1080,
    meta: { source: 'WEB-DL' as const, cached: true, sizeBytes: 10 * GB }
  };

  const sizeCap: AutoPlayProfile = { maxSizeGb: 10 };
  assert.ok(scoreStreamForProfile(compact8, sizeCap) > scoreStreamForProfile(web14, sizeCap));
  assert.ok(scoreStreamForProfile(web14, sizeCap) > scoreStreamForProfile(remux64, sizeCap));
  assert.equal(scoreStreamForProfile(exact10, sizeCap), scoreStreamForProfile(compact8, sizeCap));

  // Cached preference
  const cachedStream = { label: '⚡ Movie.1080p', qualityHeight: 1080, meta: { cached: true } };
  const uncachedStream = { label: 'Movie.1080p', qualityHeight: 1080, meta: { cached: false } };
  assert.ok(scoreStreamForProfile(cachedStream, { preferCached: true }) > scoreStreamForProfile(uncachedStream, { preferCached: true }));
  assert.equal(scoreStreamForProfile(cachedStream, { preferCached: false }), scoreStreamForProfile(uncachedStream, { preferCached: false }));

  // Debrid preference
  const debridStream = { url: 'https://download.real-debrid.com/d/abc/movie.mkv', label: 'Movie.1080p', qualityHeight: 1080, source: 'realdebrid' };
  const directStream = { url: 'https://cdn.example/movie.mp4', label: 'Movie.1080p', qualityHeight: 1080, source: 'http' };
  assert.ok(scoreStreamForProfile(debridStream, { preferDebrid: true }) > scoreStreamForProfile(directStream, { preferDebrid: true }));
  assert.equal(scoreStreamForProfile(debridStream, { preferDebrid: false }), scoreStreamForProfile(directStream, { preferDebrid: false }));

  // Preferred audio language matching (ISO-2, ISO-3, full name, and Multi fallback)
  const hindi = { label: 'Movie.1080p.Hindi.AAC', qualityHeight: 1080 };
  const multi = { label: 'Movie.1080p.Multi.AAC', qualityHeight: 1080 };
  const english = { label: 'Movie.1080p.English.AAC', qualityHeight: 1080 };

  for (const lang of ['hi', 'hin', 'Hindi', 'HI']) {
    const sHi = scoreStreamForProfile(hindi, { preferredAudio: lang });
    const sMu = scoreStreamForProfile(multi, { preferredAudio: lang });
    const sEn = scoreStreamForProfile(english, { preferredAudio: lang });
    assert.ok(sHi > sMu, `expected Hindi > Multi for preferredAudio=${lang}`);
    assert.ok(sMu > sEn, `expected Multi > English for preferredAudio=${lang}`);
  }

  // Empty stream never crashes
  assert.equal(Number.isFinite(scoreStreamForProfile({})), true);
});

test('matchDebridCloudTitle filters ready items, matches movie titles with ranking, and supports SxxExx / 1x02 / Season X Episode Y', () => {
  const cloud: DebridCloudItem[] = [
    {
      id: '1',
      provider: 'realdebrid',
      name: 'Breaking.Bad.S01E02.720p.BluRay.x264.mkv',
      status: 'ready',
      streamUrl: 'https://download.real-debrid.com/d/1/ep2-720.mkv'
    },
    {
      id: '2',
      provider: 'torbox',
      name: 'Breaking Bad - 1x02 - Cat in the Bag [1080p WEB-DL].mkv',
      status: 'ready',
      streamUrl: 'https://cdn.torbox.app/d/2/ep2-1080.mkv'
    },
    {
      id: '3',
      provider: 'alldebrid',
      name: 'Breaking.Bad.Season.1.Episode.2.2160p.HDR.HEVC.mkv',
      status: 'ready',
      streamUrl: 'https://alldebrid.com/d/3/ep2-4k.mkv'
    },
    {
      id: '4',
      provider: 'realdebrid',
      name: 'Breaking.Bad.S01E02.2160p.REMUX.mkv',
      status: 'downloading'
    },
    {
      id: '5',
      provider: 'realdebrid',
      name: 'Breaking.Bad.S01E03.2160p.mkv',
      status: 'ready',
      streamUrl: 'https://download.real-debrid.com/d/5/ep3.mkv'
    },
    {
      id: '6',
      provider: 'premiumize',
      name: 'Breaking.News.S01E02.1080p.mkv',
      status: 'ready'
    },
    {
      id: '7',
      provider: 'realdebrid',
      name: 'Breaking.Bad.S02E02.1080p.mkv',
      status: 'ready'
    },
    {
      id: '8',
      provider: 'realdebrid',
      name: 'Dune.Part.Two.2024.2160p.WEB-DL.HDR10+.mkv',
      status: 'ready',
      streamUrl: 'https://download.real-debrid.com/d/8/dune2.mkv'
    },
    {
      id: '9',
      provider: 'realdebrid',
      name: 'Dune.2021.1920x1080.BluRay.mkv',
      status: 'ready',
      streamUrl: 'https://download.real-debrid.com/d/9/dune1.mkv'
    },
    {
      id: '10',
      provider: 'torbox',
      name: 'Dune.Part.One.2021.1080p.mkv',
      status: 'ready'
    },
    {
      id: '11',
      provider: 'alldebrid',
      name: 'Amelie.2001.1080p.BluRay.mkv',
      status: 'ready',
      streamUrl: 'https://alldebrid.com/d/11/amelie.mkv'
    },
    {
      id: '12',
      provider: 'realdebrid',
      name: 'Dune.2021.2160p.mkv',
      status: 'error'
    }
  ];

  // Series match: S01E02 / 1x02 / Season 1 Episode 2 — excludes downloading (4), S01E03 (5), Breaking News (6), S02E02 (7)
  const epMatches = matchDebridCloudTitle(cloud, 'Breaking Bad', 1, 2);
  assert.deepEqual(
    epMatches.map((x) => x.id),
    ['3', '2', '1']
  );

  // Movie match: Dune: Part Two matches only item 8, NOT Dune Part One (10) or Dune 2021 (9)
  const dune2 = matchDebridCloudTitle(cloud, 'Dune: Part Two');
  assert.deepEqual(dune2.map((x) => x.id), ['8']);

  // Movie match: Dune prefers exact title prefix "Dune.2021" (9) ahead of "Dune.Part.Two" (8) & excludes error (12)
  const dune = matchDebridCloudTitle(cloud, 'Dune');
  assert.equal(dune[0]?.id, '9');
  assert.equal(dune.some((x) => x.id === '12'), false);

  // Resolution "1920x1080" in item 9 must NOT be misparsed as Season 19 Episode 1080
  assert.deepEqual(matchDebridCloudTitle(cloud, 'Dune', 19, 1080), []);

  // Accent-insensitive title match
  assert.deepEqual(matchDebridCloudTitle(cloud, 'Amélie').map((x) => x.id), ['11']);

  // Season-only match
  const s2 = matchDebridCloudTitle(cloud, 'Breaking Bad', 2);
  assert.deepEqual(s2.map((x) => x.id), ['7']);

  // Empty/blank inputs
  assert.deepEqual(matchDebridCloudTitle([], 'Dune'), []);
  assert.deepEqual(matchDebridCloudTitle(cloud, '   ---   '), []);
});

test('matchDebridCloudTitle handles underscore filenames, multi-episode packs, stop-word titles, and episode-only anime', () => {
  const items: DebridCloudItem[] = [
    { id: 'u1', provider: 'realdebrid', name: 'Breaking_Bad_S01E02_2160p_HDR.mkv', status: 'ready', streamUrl: 'https://download.real-debrid.com/u1' },
    { id: 'u2', provider: 'torbox', name: 'Breaking_Bad_S01E02E03_1080p.mkv', status: 'ready', streamUrl: 'https://cdn.torbox.app/u2' },
    { id: 'u3', provider: 'alldebrid', name: 'Matrix.1999.1080p.BluRay.mkv', status: 'ready', streamUrl: 'https://alldebrid.com/u3' },
    { id: 'u4', provider: 'alldebrid', name: 'The.Matrix.1999.1080p.BluRay.mkv', status: 'ready', streamUrl: 'https://alldebrid.com/u4' },
    { id: 'u5', provider: 'premiumize', name: 'One.Piece.E1071.1080p.mkv', status: 'ready' }
  ];

  // Underscore S01E02 and multi-episode S01E02E03 both match S1E2, with 2160p first
  assert.deepEqual(matchDebridCloudTitle(items, 'Breaking Bad', 1, 2).map((x) => x.id), ['u1', 'u2']);
  // Multi-episode S01E02E03 also matches S1E3
  assert.deepEqual(matchDebridCloudTitle(items, 'Breaking Bad', 1, 3).map((x) => x.id), ['u2']);
  // "The Matrix" matches both "The.Matrix" and "Matrix", ranking exact full-token match first
  assert.deepEqual(matchDebridCloudTitle(items, 'The Matrix').map((x) => x.id), ['u4', 'u3']);
  // Episode-only anime matching
  assert.deepEqual(matchDebridCloudTitle(items, 'One Piece', undefined, 1071).map((x) => x.id), ['u5']);
});

test('scoreStreamForProfile avoids false 2-letter audio matches on movie titles and parses sizeLabel fallback', () => {
  const itMovie = { label: 'It.2017.1080p.WEB-DL.mkv', qualityHeight: 1080 };
  const italianMovie = { label: 'It.2017.1080p.WEB-DL.Italian.mkv', qualityHeight: 1080 };
  assert.ok(
    scoreStreamForProfile(italianMovie, { preferredAudio: 'it' }) >
      scoreStreamForProfile(itMovie, { preferredAudio: 'it' })
  );
  assert.equal(
    scoreStreamForProfile(itMovie, { preferredAudio: 'it' }),
    scoreStreamForProfile(itMovie, { preferredAudio: 'fr' })
  );

  const labelSizedBig = { label: 'Movie 4K', quality: '4K', meta: { sizeLabel: '25 GB' } };
  const labelSizedSmall = { label: 'Movie 1080p', quality: '1080p', meta: { sizeLabel: '4 GB' } };
  assert.ok(
    scoreStreamForProfile(labelSizedSmall, { maxSizeGb: 10 }) >
      scoreStreamForProfile(labelSizedBig, { maxSizeGb: 10 })
  );
});

test('DEFAULT_AUTO_PLAY_PROFILE is frozen and debrid helpers resist malformed inputs and prototype pollution', () => {
  assert.equal(Object.isFrozen(DEFAULT_AUTO_PLAY_PROFILE), true);

  // Prototype pollution attempts in Debrid settings and home rows
  const maliciousDebrid = JSON.parse('{"__proto__":{"polluted":true},"realdebrid":{"enabled":true,"apiKey":"secret123456"}}');
  const sanitized = sanitizeDebridSettings(maliciousDebrid);
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
  assert.equal(sanitized.realdebrid.configured, true);
  assert.equal(sanitized.realdebrid.maskedKey, '••••3456');

  const protoRows = JSON.parse('[{"id":"__proto__","enabled":true},{"id":"constructor","enabled":false},{"id":"prototype","enabled":true}]');
  const norm = normalizeHomeRows(protoRows);
  assert.equal(norm.length, 10);
  assert.equal(norm.some((r) => r.id === '__proto__' || r.id === 'constructor' || r.id === 'prototype'), false);

  // Malformed scoreStreamForProfile & matchDebridCloudTitle inputs never throw or return NaN
  for (const bad of [null, undefined, {}, { url: 123, label: null, qualityHeight: NaN, meta: null }] as unknown[]) {
    const score = scoreStreamForProfile(bad as never, { maxResolution: 1080, maxSizeGb: -5, preferredAudio: '__proto__' });
    assert.equal(Number.isFinite(score), true);
  }
  assert.deepEqual(matchDebridCloudTitle(null as unknown as DebridCloudItem[], 'Dune'), []);
  assert.deepEqual(
    matchDebridCloudTitle(
      [{ id: '1', provider: 'realdebrid', name: '__proto__ constructor 2160p', status: 'ready' }],
      '__proto__ constructor'
    ).map((x) => x.id),
    ['1']
  );
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
});
