import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { deflateSync } from 'node:zlib';
import {
  assToVtt,
  extractMediaUrlsFromHtml,
  parseM3U,
  parseStreamMeta,
  parseXmltv,
  scoreStreamForProfile,
  srtToVtt
} from '@easyplay/core';
import {
  NATIVE_OP_NAMES,
  assToVttNative,
  blocklistSizeNative,
  clearEpgPlaylistNative,
  clearIptvChannelsNative,
  clearSearchCorpusNative,
  epgChannelIdsNative,
  epgNowNextNative,
  epgSearchNative,
  epgTotalCountNative,
  epgWindowNative,
  estimateOffsetAdvancedNative,
  estimateOffsetFromVttNative,
  estimateOffsetNative,
  extractMediaUrlsNative,
  fuzzyScoreBatchNative,
  getNativeOps,
  isHostBlockedNative,
  isNativeLoaded,
  loadBlocklistNative,
  loadEpgXmltvNative,
  loadIptvChannelsNative,
  loadSearchCorpusNative,
  matchDebridCloudBatchNative,
  parseM3uNative,
  parseStreamMetaNative,
  parseStremioStreamsBatchNative,
  parseVttNative,
  probeManifestNative,
  queryIptvChannelsNative,
  querySearchCorpusNative,
  rewriteAndExtractM3u8Native,
  rewriteM3u8Native,
  rewriteMpdNative,
  scoreRankStreamsNative,
  srtToVttNative,
  unpackPngTsNative,
  type NativeParsedStremioStream,
  type NativeRankedStream
} from '../src/native';
import { parseManifestProbeJs } from '../src/engine/racer-probe';
import { rewriteM3u8Js, rewriteMpdJs } from '../src/proxy';
import { estimateOffsetAdvancedJs, estimateOffsetJs, parseVttCuesJs } from '../src/subsync';
import { unpackPngTsJs } from '../src/unpng';

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function pngChunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 4, 'latin1');
  return Buffer.concat([head, data, Buffer.alloc(4)]);
}

function makeTs(packets: number): Buffer {
  const buf = Buffer.alloc(packets * 188, 0xee);
  for (let p = 0; p < packets; p++) {
    buf[p * 188] = 0x47;
    buf[p * 188 + 1] = 0x40;
    buf[p * 188 + 2] = p & 0xff;
  }
  return buf;
}

function makeFreqPcm(
  bursts: Array<{ from: number; to: number; freq: number; amp: number }>,
  totalSeconds: number
): Buffer {
  const rate = 8000;
  const samples = totalSeconds * rate;
  const pcm = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) {
    const t = i / rate;
    let val = 0;
    for (const b of bursts) {
      if (t >= b.from && t <= b.to) val += Math.sin(t * 2 * Math.PI * b.freq) * b.amp;
    }
    const clamped = Math.max(-1, Math.min(1, val));
    pcm.writeInt16LE(Math.round(clamped * 32767), i * 2);
  }
  return pcm;
}

test('NATIVE_OP_NAMES enumerates all 34 FastAnything Hyper-Engine ops cleanly', () => {
  assert.equal(NATIVE_OP_NAMES.length, 34);
  assert.equal(new Set(NATIVE_OP_NAMES).size, 34);
  assert.deepEqual([...NATIVE_OP_NAMES], [...NATIVE_OP_NAMES].sort());

  const wrappers: Record<string, unknown> = {
    assToVttNative,
    blocklistSizeNative,
    clearEpgPlaylistNative,
    clearIptvChannelsNative,
    clearSearchCorpusNative,
    epgChannelIdsNative,
    epgNowNextNative,
    epgSearchNative,
    epgTotalCountNative,
    epgWindowNative,
    estimateOffset: estimateOffsetNative,
    estimateOffsetAdvanced: estimateOffsetAdvancedNative,
    estimateOffsetFromVttNative,
    extractMediaUrlsNative,
    fuzzyScoreBatchNative,
    isHostBlockedNative,
    loadBlocklistNative,
    loadEpgXmltvNative,
    loadIptvChannelsNative,
    loadSearchCorpusNative,
    matchDebridCloudBatchNative,
    parseM3uNative,
    parseStreamMetaNative,
    parseStremioStreamsBatchNative,
    parseVttNative,
    probeManifestNative,
    queryIptvChannelsNative,
    querySearchCorpusNative,
    rewriteAndExtractM3u8Native,
    rewriteM3u8Native,
    rewriteMpdNative,
    scoreRankStreamsNative,
    srtToVttNative,
    unpackPngTs: unpackPngTsNative
  };
  for (const name of NATIVE_OP_NAMES) {
    assert.equal(typeof wrappers[name], 'function', `expected wrapper export for ${name}`);
  }

  const ops = getNativeOps();
  if (!isNativeLoaded()) {
    assert.deepEqual(ops, []);
  } else {
    assert.equal(ops.length, 34, `expected 34 native exports, got ${ops.length}: ${ops.join(', ')}`);
    for (const name of NATIVE_OP_NAMES) {
      assert.ok(ops.includes(name), `missing native export ${name} in loaded binary`);
    }
  }
});

test('all 34 native wrappers degrade cleanly to null/false when native addon is disabled', () => {
  const nativeModPath = path.join(__dirname, '..', 'src', 'native.js');
  const script = `
    const assert = require('node:assert/strict');
    const n = require(${JSON.stringify(nativeModPath)});
    assert.equal(n.isNativeLoaded(), false);
    assert.deepEqual(n.getNativeOps(), []);
    assert.equal(n.unpackPngTsNative(Buffer.alloc(16)), null);
    assert.equal(n.estimateOffsetNative(Buffer.alloc(640), [{ start: 0, end: 1 }], 10), null);
    assert.equal(n.estimateOffsetAdvancedNative(Buffer.alloc(640), [{ start: 0, end: 1 }], 10), null);
    assert.equal(n.estimateOffsetFromVttNative(Buffer.alloc(640), 'WEBVTT\\n\\n00:00:01.000 --> 00:00:02.000\\nHi', 10), null);
    assert.equal(n.rewriteM3u8Native('#EXTM3U\\nseg.ts', 'https://a.test/m.m3u8', 'a.test', '', ''), null);
    assert.equal(n.rewriteAndExtractM3u8Native('#EXTM3U\\nseg.ts', 'https://a.test/m.m3u8', 'a.test', '', '', 10), null);
    assert.equal(n.rewriteMpdNative('<MPD/>', 'https://a.test/m.mpd', 'a.test', '', ''), null);
    assert.equal(n.loadBlocklistNative('ads.test', 1), null);
    assert.equal(n.loadBlocklistNative('ads.test', ['seed.test'], 1), null);
    assert.equal(n.isHostBlockedNative('ads.test'), null);
    assert.equal(n.blocklistSizeNative(), null);
    assert.equal(n.parseM3uNative('#EXTM3U'), null);
    assert.equal(n.loadEpgXmltvNative('p', '<tv/>'), null);
    assert.equal(n.clearEpgPlaylistNative('p'), false);
    assert.equal(n.epgNowNextNative('p', 'c1', 0), null);
    assert.equal(n.epgWindowNative('p', ['c1'], 0, 1000), null);
    assert.equal(n.epgSearchNative('p', 'news', 10), null);
    assert.equal(n.epgTotalCountNative(), null);
    assert.equal(n.epgChannelIdsNative('p', 50), null);
    assert.equal(n.loadIptvChannelsNative('p', '[]'), null);
    assert.equal(n.clearIptvChannelsNative('p'), false);
    assert.equal(n.queryIptvChannelsNative('p', { q: 'espn', healthMask: new Uint8Array([1]), healthMode: 1 }), null);
    assert.equal(n.queryIptvChannelsNative('p', 'espn', '', '', '', 0, 10, Buffer.from([1]), 2), null);
    assert.equal(n.srtToVttNative('1\\n00:00:01,000 --> 00:00:02,000\\nHi'), null);
    assert.equal(n.assToVttNative(''), null);
    assert.equal(n.parseVttNative('WEBVTT'), null);
    assert.equal(n.probeManifestNative('#EXTM3U\\n#EXT-X-ENDLIST', 'https://a.test/m.m3u8'), null);
    assert.equal(n.parseStreamMetaNative('4K', 'HDR'), null);
    assert.equal(n.extractMediaUrlsNative('<html/>', 'https://a.test/'), null);
    assert.equal(n.parseStremioStreamsBatchNative('[]', 'addon.test', 10), null);
    assert.equal(n.scoreRankStreamsNative('[]', '{}'), null);
    assert.equal(n.fuzzyScoreBatchNative('a', ['a'], 5), null);
    assert.equal(n.loadSearchCorpusNative('c', '["a"]'), null);
    assert.equal(n.querySearchCorpusNative('c', 'a', 5), null);
    assert.equal(n.clearSearchCorpusNative('c'), false);
    assert.equal(n.matchDebridCloudBatchNative('[]', 'Test'), null);
    console.log('OK_34_FALLBACKS');
  `;
  for (const envKey of ['EASYPLAY_DISABLE_NATIVE', 'FAST_ANYTHING_DISABLE']) {
    const res = spawnSync(process.execPath, ['-e', script], {
      env: { ...process.env, [envKey]: '1' },
      encoding: 'utf8'
    });
    assert.equal(res.status, 0, `${envKey}=1 failed: ${res.stderr}`);
    assert.equal(res.stdout.trim(), 'OK_34_FALLBACKS');
  }
});

test('Op #28 parseStremioStreamsBatchNative & Op #29 scoreRankStreamsNative full parity', () => {
  const streamsPayload = JSON.stringify({
    streams: [
      { url: 'javascript:alert(1)', name: 'XSS 4K', title: '2160p' },
      { url: 'https://cdn.example/720.mp4', name: '720p', title: 'Show.720p.WEB-DL.AAC 1.2 GB 15 seeds' },
      {
        url: 'https://download.real-debrid.com/d/xyz/movie-4k.mkv',
        name: '[RD+] Torrentio 4K',
        title: 'Dune.2160p.REMUX.DV.HEVC.Atmos.English\n👤 142 💾 64.5 GB',
        behaviorHints: {
          proxyHeaders: {
            request: {
              Referer: 'https://ref.test/',
              Host: 'evil.host',
              'X-Bad': 'line1\r\nline2',
              'User-Agent': 'EasyPlay/3.2'
            }
          }
        }
      },
      { url: 'https://download.real-debrid.com/d/xyz/movie-4k.mkv', name: 'Dup', title: '2160p' },
      {
        url: 'https://cdn.torbox.app/movie-1080.mkv',
        name: '[TB+] Comet 1080p',
        description: 'Dune.1080p.WEB-DL.HDR10+.AV1.DDP.Hindi 5.5 GB 🌱 90'
      }
    ]
  });

  const batchJson = parseStremioStreamsBatchNative(streamsPayload, 'torrentio.strem.fun', 2);
  if (!isNativeLoaded()) {
    assert.equal(batchJson, null);
    assert.equal(scoreRankStreamsNative('[]', '{}'), null);
    return;
  }

  assert.ok(batchJson !== null);
  const items = JSON.parse(batchJson) as NativeParsedStremioStream[];
  assert.equal(items.length, 2);
  assert.equal(items[0].url, 'https://download.real-debrid.com/d/xyz/movie-4k.mkv');
  assert.equal(items[0].quality, '4K');
  assert.equal(items[0].qualityRank, 2160);
  assert.equal(items[0].hdr, 'DV');
  assert.equal(items[0].codec, 'HEVC');
  assert.equal(items[0].audio, 'Atmos');
  assert.equal(items[0].source, 'REMUX');
  assert.equal(items[0].seeders, 142);
  assert.equal(items[0].isDebrid, true);
  assert.equal(items[0].debridProvider, 'realdebrid');
  assert.equal(items[0].isCached, true);
  assert.equal(items[0].isDolbyVision, true);
  assert.deepEqual(items[0].headers, { referer: 'https://ref.test/', 'user-agent': 'EasyPlay/3.2' });

  assert.equal(items[1].url, 'https://cdn.torbox.app/movie-1080.mkv');
  assert.equal(items[1].quality, '1080p');
  assert.equal(items[1].qualityRank, 1080);
  assert.equal(items[1].debridProvider, 'torbox');
  assert.equal(items[1].isDolbyVision, false);

  // Op #29 exact parity with @easyplay/core scoreStreamForProfile
  const coreCandidates = [
    {
      url: 'https://cdn.example/movie-4k.mkv',
      label: '[RD+] Movie.2160p.REMUX.HDR.Atmos',
      qualityHeight: 2160,
      meta: { hdr: 'HDR' as const, source: 'REMUX' as const, audio: 'Atmos' as const, cached: true }
    },
    {
      url: 'https://cdn.example/movie-1080.mkv',
      label: '[RD+] Movie.1080p.WEB-DL',
      qualityHeight: 1080,
      meta: { source: 'WEB-DL' as const, cached: true }
    },
    {
      url: 'https://cdn.example/it-plain.mkv',
      label: 'It.2017.1080p.WEB-DL.mkv',
      qualityHeight: 1080
    },
    {
      url: 'https://cdn.example/it-italian.mkv',
      label: 'It.2017.1080p.WEB-DL.Italian.mkv',
      qualityHeight: 1080
    },
    {
      url: 'https://cdn.example/explicit-clean.mkv',
      label: 'Movie.2160p.DV.HEVC.Atmos.50 GB',
      qualityHeight: 1080,
      meta: { source: 'WEB-DL' as const }
    },
    {
      url: 'https://cdn.example/plain-720.mkv',
      label: 'Movie.720p.mkv',
      qualityHeight: 720,
      meta: {}
    }
  ];

  const profiles = [
    { maxResolution: 2160, preferHdr: true, avoidDolbyVision: false, preferCached: true, preferDebrid: true },
    { maxResolution: 1080, preferHdr: true, avoidDolbyVision: true, preferCached: true, preferDebrid: true, maxSizeGb: 10 },
    { maxResolution: 2160, preferredAudio: 'it', preferHdr: false }
  ];
  for (const prof of profiles) {
    const rawRanked = scoreRankStreamsNative(JSON.stringify(coreCandidates), JSON.stringify(prof));
    assert.ok(rawRanked !== null);
    const ranked = JSON.parse(rawRanked) as NativeRankedStream[];
    assert.equal(ranked.length, coreCandidates.length);
    for (const r of ranked) {
      const jsScore = scoreStreamForProfile(coreCandidates[r.index], prof as never);
      assert.equal(r.score, jsScore, `score mismatch for idx=${r.index} prof=${JSON.stringify(prof)}`);
    }
    // Verify sort order matches JS racer.ts: score DESC, index ASC
    const jsExpectedOrder = coreCandidates
      .map((c, idx) => ({ idx, score: scoreStreamForProfile(c, prof as never) }))
      .sort((a, b) => b.score - a.score || a.idx - b.idx)
      .map((x) => x.idx);
    assert.deepEqual(
      ranked.map((r) => r.index),
      jsExpectedOrder,
      `order mismatch for prof=${JSON.stringify(prof)}`
    );
    for (let i = 1; i < ranked.length; i++) {
      const a = ranked[i - 1];
      const b = ranked[i];
      if (a.score !== b.score) {
        assert.ok(a.score > b.score);
      } else {
        assert.ok(a.index < b.index);
      }
    }
  }
});

test('Op #30 rewriteAndExtractM3u8Native, Op #31 epgChannelIdsNative, Op #32 estimateOffsetFromVttNative & extended ops', () => {
  const m3u8 = [
    '#EXTM3U',
    '#EXT-X-VERSION:7',
    '#EXT-X-MAP:uri="init/head.mp4"',
    '#EXTINF:4.0,',
    'seg_1.m4s?t=1',
    '#EXTINF:6.0,',
    'https://other.cdn.net/seg_2.m4s',
    '#EXT-X-ENDLIST'
  ].join('\r\n');
  const baseUrl = 'https://cdn.example.com/vod/play.m3u8';
  const jsRewritten = rewriteM3u8Js(m3u8, baseUrl, 'UA', 'https://ref.test/', '', '', 'sid=1');

  const vtt = '\uFEFFWEBVTT\n\n00:00:10.000 --> 00:00:18.000\nLine 1\n\n00:00:30.000 --> 00:00:38.000\nLine 2\n';
  const pcm = makeFreqPcm(
    [
      { from: 5, to: 13, freq: 75, amp: 0.9 },
      { from: 22, to: 30, freq: 950, amp: 0.14 },
      { from: 42, to: 50, freq: 950, amp: 0.14 }
    ],
    60
  );
  const expectedAdv = estimateOffsetAdvancedJs(pcm, parseVttCuesJs(vtt), 45);
  assert.ok(Math.abs(expectedAdv.offset - 12) <= 0.1);

  if (!isNativeLoaded()) {
    assert.equal(rewriteAndExtractM3u8Native(m3u8, baseUrl, 'cdn.example.com', '&ref=a', '&ref=a&ck=1', 5), null);
    assert.equal(epgChannelIdsNative('p1', 10), null);
    assert.equal(estimateOffsetFromVttNative(pcm, vtt, 45), null);
    return;
  }

  // Op #30: fused rewrite + extract (including lowercase uri="...")
  const tailNoCk = '&ua=UA&ref=https%3A%2F%2Fref.test%2F';
  const tailWithCk = `${tailNoCk}&ck=sid%3D1`;
  const extracted = rewriteAndExtractM3u8Native(m3u8, baseUrl, 'cdn.example.com', tailNoCk, tailWithCk, 10);
  assert.ok(extracted !== null);
  assert.equal(extracted.initUrl, 'https://cdn.example.com/vod/init/head.mp4');
  assert.deepEqual(extracted.segUrls, [
    'https://cdn.example.com/vod/seg_1.m4s?t=1',
    'https://other.cdn.net/seg_2.m4s'
  ]);
  assert.equal(extracted.avgDurMs, 5000);
  assert.equal(extracted.isVod, true);
  assert.equal(extracted.isMaster, false);
  // Lowercase uri="..." rewritten identically to rewriteM3u8Native
  assert.equal(
    extracted.rewritten,
    rewriteM3u8Native(m3u8, baseUrl, 'cdn.example.com', tailNoCk, tailWithCk)
  );
  assert.ok(extracted.rewritten.includes('URI="/api/proxy?url=https%3A%2F%2Fcdn.example.com%2Fvod%2Finit%2Fhead.mp4'));
  assert.equal(jsRewritten, extracted.rewritten);

  // Op #31: epgChannelIdsNative
  const epgPid = 'parity-v33-epg';
  try {
    const xml = '<tv><programme start="20240101120000 +0000" stop="20240101130000 +0000" channel="ch.a"><title>A</title></programme><programme start="20240101120000 +0000" stop="20240101130000 +0000" channel="ch.b"><title>B</title></programme><programme start="20240101120000 +0000" stop="20240101130000 +0000" channel="ch.c"><title>C</title></programme></tv>';
    const loaded = loadEpgXmltvNative(epgPid, xml);
    assert.deepEqual(loaded, { count: 3, channels: 3 });
    assert.deepEqual(epgChannelIdsNative(epgPid, 2), ['ch.a', 'ch.b']);
    assert.deepEqual(epgChannelIdsNative(epgPid), ['ch.a', 'ch.b', 'ch.c']);
    assert.deepEqual(epgChannelIdsNative(epgPid, 0), []);
    assert.ok((epgTotalCountNative() ?? 0) >= 3);
    assert.ok(epgNowNextNative(epgPid, 'CH.A', Date.parse('2024-01-01T12:30:00Z'))?.now?.title === 'A');
    assert.equal(epgSearchNative(epgPid, 'B', 5)?.length, 1);
    assert.ok(epgWindowNative(epgPid, ['ch.a'], Date.parse('2024-01-01T11:00:00Z'), Date.parse('2024-01-01T14:00:00Z'))?.['ch.a']?.length === 1);
    assert.equal(parseXmltv(xml).length, 3);
  } finally {
    clearEpgPlaylistNative(epgPid);
  }

  // Op #32: estimateOffsetFromVttNative exact parity with estimateOffsetAdvancedNative & JS
  const fused = estimateOffsetFromVttNative(pcm, vtt, 45);
  assert.deepEqual(fused, expectedAdv);
  assert.deepEqual(estimateOffsetAdvancedNative(pcm, parseVttNative(vtt)!, 45), expectedAdv);
  assert.deepEqual(estimateOffsetNative(pcm, parseVttNative(vtt)!, 45), estimateOffsetJs(pcm, parseVttCuesJs(vtt), 45));

  // Extended queryIptvChannelsNative with healthMask (Buffer & Uint8Array) + healthMode 0..3
  const chPid = 'parity-v33-iptv-health';
  try {
    const channels = [
      { name: 'ESPN 1', group: 'Sports', language: 'English', country: 'US' },
      { name: 'ESPN 2', group: 'Sports', language: 'English', country: 'US' },
      { name: 'ESPN 3', group: 'Sports', language: 'English', country: 'US' },
      { name: 'BBC News', group: 'News', language: 'English', country: 'GB' }
    ];
    assert.equal(loadIptvChannelsNative(chPid, JSON.stringify(channels)), 4);
    const maskU8 = new Uint8Array([1, 2, 0, 2]);
    assert.deepEqual(queryIptvChannelsNative(chPid, { healthMask: maskU8, healthMode: 0 }), { total: 4, indices: [0, 1, 2, 3] });
    assert.deepEqual(queryIptvChannelsNative(chPid, { healthMask: maskU8, healthMode: 1 }), { total: 2, indices: [0, 2] });
    assert.deepEqual(queryIptvChannelsNative(chPid, { healthMask: Buffer.from(maskU8), healthMode: 2 }), { total: 1, indices: [0] });
    assert.deepEqual(queryIptvChannelsNative(chPid, { healthMask: Buffer.from(maskU8), healthMode: 3 }), { total: 2, indices: [1, 3] });
    assert.deepEqual(queryIptvChannelsNative(chPid, { q: 'espn', group: 'Sports', healthMask: maskU8, healthMode: 1 }), { total: 2, indices: [0, 2] });
  } finally {
    clearIptvChannelsNative(chPid);
  }

  // Extended loadBlocklistNative with minDomains guard
  assert.equal(loadBlocklistNative('keep1.parity.test\nkeep2.parity.test\nkeep3.parity.test\n'), 3);
  assert.equal(loadBlocklistNative('short.parity.test\n', 5), 0);
  assert.equal(blocklistSizeNative(), 3);
  assert.equal(isHostBlockedNative('sub.keep1.parity.test'), true);
  assert.equal(isHostBlockedNative('short.parity.test'), false);

  // Hardened unpackPngTsNative: multi-iTXt bomb rejection + valid TS parity
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0);
  ihdr.writeUInt32BE(1, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const smallZ = deflateSync(Buffer.from('AAAA'));
  const bombChunks: Buffer[] = [PNG_SIG, pngChunk('IHDR', ihdr)];
  for (let i = 0; i < 65; i++) {
    bombChunks.push(pngChunk('iTXt', Buffer.concat([Buffer.from(`k${i}`), Buffer.from([0, 1, 0, 0, 0]), smallZ])));
  }
  bombChunks.push(pngChunk('IEND', Buffer.alloc(0)));
  assert.equal(unpackPngTsNative(Buffer.concat(bombChunks)), null);

  const ts = makeTs(3);
  const b64 = ts.toString('base64');
  const validItxtPng = Buffer.concat([
    PNG_SIG,
    pngChunk('IHDR', ihdr),
    pngChunk('iTXt', Buffer.concat([Buffer.from('ts0'), Buffer.from([0, 0, 0, 0, 0]), Buffer.from(b64)])),
    pngChunk('IEND', Buffer.alloc(0))
  ]);
  assert.equal(unpackPngTsNative(validItxtPng)?.equals(unpackPngTsJs(validItxtPng)!), true);

  // Remaining op smoke/parity checks
  const mpd = '<MPD><BaseURL>https://cdn.test/d/</BaseURL><SegmentTemplate media="seg_$Number$.m4s" /></MPD>';
  assert.equal(
    rewriteMpdNative(mpd, 'https://cdn.test/m.mpd', 'cdn.test', '', ''),
    rewriteMpdJs(mpd, 'https://cdn.test/m.mpd', '', '')
  );
  assert.equal(parseM3uNative('#EXTM3U\n#EXTINF:-1,Test\nhttps://a.test/1.m3u8\n')?.length, parseM3U('#EXTM3U\n#EXTINF:-1,Test\nhttps://a.test/1.m3u8\n').length);
  const srt = '1\n00:00:01,000 --> 00:00:02,000\nHi\n';
  assert.equal(srtToVttNative(srt), srtToVtt(srt));
  const ass = '[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,Hi\n';
  assert.equal(assToVttNative(ass), assToVtt(ass));
  assert.deepEqual(parseStreamMetaNative('[RD+] 4K', 'HDR10+ HEVC Atmos'), parseStreamMeta('[RD+] 4K', 'HDR10+ HEVC Atmos'));
  assert.deepEqual(
    extractMediaUrlsNative('<video src="https://cdn.test/a.m3u8"></video>', 'https://cdn.test/'),
    extractMediaUrlsFromHtml('<video src="https://cdn.test/a.m3u8"></video>', 'https://cdn.test/')
  );
  assert.equal(fuzzyScoreBatchNative('dune', ['Dune', 'Other'], 5)?.[0]?.index, 0);
  const cid = 'parity-v33-corpus';
  try {
    assert.equal(loadSearchCorpusNative(cid, '["Dune","Batman"]'), 2);
    assert.equal(querySearchCorpusNative(cid, 'dune', 5)?.[0]?.index, 0);
  } finally {
    assert.equal(clearSearchCorpusNative(cid), true);
  }
});

test('Op #33 probeManifestNative & trailer filters maintain full Rust/JS parity', () => {
  const cases: Array<[string, string]> = [
    [
      '#EXTM3U\n#ext-x-stream-inf:BANDWIDTH=2800000,RESOLUTION=1920x1080\n1080/p.m3u8\n#EXT-X-STREAM-INF:AVERAGE-BANDWIDTH=6100000,CODECS="hev1.1.6.L153.B0",RESOLUTION=3840x1600\n4k/p.m3u8\n',
      'https://cdn.example/v/master.m3u8'
    ],
    [
      '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=6000000,CODECS="av01.0.12M.08"\nuhd.m3u8\n',
      'https://cdn.example/master.m3u8'
    ],
    [
      '#EXTM3U\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXTINF:5.5,\ns0.ts\n#EXTINF:4.5,\ns1.ts\n#EXT-X-ENDLIST\n',
      'https://cdn.example/vod.m3u8'
    ],
    [
      '<?xml version="1.0"?><MPD type="static" mediaPresentationDuration="PT1H30M15.5S"><Period><AdaptationSet><Representation width="2560" height="1080" bandwidth="8500000"/></AdaptationSet></Period></MPD>',
      'https://cdn.example/manifest.mpd'
    ],
    ['<html><body>Not a manifest</body></html>', 'https://cdn.example/bad']
  ];

  for (const [text, base] of cases) {
    const js = parseManifestProbeJs(text, base);
    const nat = probeManifestNative(text, base);
    if (!isNativeLoaded()) {
      assert.equal(nat, null);
      continue;
    }
    assert.deepEqual(nat, js);
  }

  // Trailer/promo filter parity on HTML extraction + Stremio batch parser
  const trailerHtml =
    '<video src="https://cdn.example.com/clips/movie-trailer.mp4"></video>' +
    '<video src="https://www.youtube.com/embed/abc123"></video>' +
    '<source src="https://cdn.example.com/feature/master.m3u8">';
  const jsUrls = extractMediaUrlsFromHtml(trailerHtml, 'https://site.example/');
  assert.deepEqual(jsUrls, ['https://cdn.example.com/feature/master.m3u8']);
  if (isNativeLoaded()) {
    assert.deepEqual(extractMediaUrlsNative(trailerHtml, 'https://site.example/'), jsUrls);
    const batchJson = parseStremioStreamsBatchNative(
      JSON.stringify({
        streams: [
          { url: 'https://cdn.example.com/t.mp4', name: 'Teaser 4K', title: 'Movie' },
          { url: 'https://cdn.example.com/s.mkv', name: 'Stream 4K', behaviorHints: { filename: 'Movie.Sample.2160p.mkv' } },
          { url: 'https://cdn.example.com/ok.mkv', name: 'Stream 4K', title: 'Movie.2160p.WEB-DL' }
        ]
      }),
      'addon.example',
      10
    );
    const parsed = JSON.parse(batchJson!) as NativeParsedStremioStream[];
    assert.deepEqual(parsed.map((r) => r.url), ['https://cdn.example.com/ok.mkv']);
  }
});
