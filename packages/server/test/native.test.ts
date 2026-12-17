import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { deflateSync } from 'node:zlib';
import {
  clearSearchCorpusNative,
  getNativeAddon,
  getNativeAddonPath,
  getNativeOps,
  isNativeLoaded,
  loadSearchCorpusNative,
  probeManifestNative,
  querySearchCorpusNative,
  type NativeFuzzyMatch
} from '../src/native';
import { clearCatalogSearchCorpora, searchCatalogTitles } from '../src/catalog';
import { unpackPngTs, unpackPngTsJs } from '../src/unpng';
import {
  estimateOffset,
  estimateOffsetJs,
  estimateOffsetAdvanced,
  estimateOffsetAdvancedJs,
  parseVttCues,
  parseVttCuesJs,
  type Cue
} from '../src/subsync';
import { rewriteM3u8, rewriteM3u8Js, rewriteMpd, rewriteMpdJs } from '../src/proxy';
import { Blocklist } from '../src/hagezi';
import {
  parseM3U,
  parseXmltv,
  srtToVtt,
  assToVtt,
  parseStreamMeta,
  extractMediaUrlsFromHtml
} from '@easyplay/core';
import * as fs from 'node:fs';
import * as os from 'node:os';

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

function buildFilteredPng(colorType: number, bpp: number, payload: Buffer): Buffer {
  const width = 16;
  const stride = width * bpp;
  const height = Math.ceil((payload.length + 7) / stride);
  const pix = Buffer.alloc(height * stride, 0x33);
  payload.copy(pix, 5);

  const scanlines = Buffer.alloc(height * (stride + 1));
  const paeth = (a: number, b: number, c: number): number => {
    const p = a + b - c;
    const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };
  for (let y = 0; y < height; y++) {
    const filter = y % 5;
    scanlines[y * (stride + 1)] = filter;
    for (let x = 0; x < stride; x++) {
      const cur = pix[y * stride + x];
      const a = x >= bpp ? pix[y * stride + x - bpp] : 0;
      const b = y > 0 ? pix[(y - 1) * stride + x] : 0;
      const c = x >= bpp && y > 0 ? pix[(y - 1) * stride + x - bpp] : 0;
      const pred = filter === 1 ? a : filter === 2 ? b : filter === 3 ? (a + b) >> 1 : filter === 4 ? paeth(a, b, c) : 0;
      scanlines[y * (stride + 1) + 1 + x] = (cur - pred) & 0xff;
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = colorType;
  return Buffer.concat([
    PNG_SIG,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(scanlines)),
    pngChunk('IEND', Buffer.alloc(0))
  ]);
}

function makePcm(bursts: Array<{ from: number; to: number }>, totalSeconds = 60): Buffer {
  const rate = 8000;
  const samples = totalSeconds * rate;
  const pcm = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) {
    const t = i / rate;
    const talking = bursts.some((b) => t >= b.from && t <= b.to);
    const val = talking ? Math.round(Math.sin(t * 2 * Math.PI * 220) * 0.4 * 32767) : 0;
    pcm.writeInt16LE(val, i * 2);
  }
  return pcm;
}

test('native addon loads automatically when compiled binary exists and respects disable flags', () => {
  const expectedBin = path.join(
    __dirname,
    '..',
    'native',
    `easyplay-native.${process.platform}-${process.arch}.node`
  );
  const disabled = process.env.EASYPLAY_DISABLE_NATIVE === '1' || process.env.FAST_ANYTHING_DISABLE === '1';
  if (existsSync(expectedBin) && !disabled) {
    assert.equal(isNativeLoaded(), true);
    assert.equal(getNativeAddonPath(), expectedBin);
    assert.ok(getNativeAddon());
  } else if (disabled) {
    assert.equal(isNativeLoaded(), false);
  }

  // Verify both disable flags cleanly force pure JS in an isolated child process
  const nativeModPath = path.join(__dirname, '..', 'src', 'native.js');
  for (const envKey of ['EASYPLAY_DISABLE_NATIVE', 'FAST_ANYTHING_DISABLE']) {
    const res = spawnSync(
      process.execPath,
      ['-e', `const n = require(${JSON.stringify(nativeModPath)}); console.log(String(n.isNativeLoaded()));`],
      { env: { ...process.env, [envKey]: '1' }, encoding: 'utf8' }
    );
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout.trim(), 'false', `${envKey}=1 should disable native addon`);
  }
});

test('unpackPngTs matches pure JS across color types, iTXt chunks, and invalid inputs', () => {
  const ts = makeTs(5);
  const cases: Buffer[] = [
    buildFilteredPng(0, 1, ts),
    buildFilteredPng(2, 3, ts),
    buildFilteredPng(4, 2, ts),
    buildFilteredPng(6, 4, ts),
    Buffer.from('not a png'),
    Buffer.concat([PNG_SIG, pngChunk('IHDR', Buffer.alloc(13)), pngChunk('IEND', Buffer.alloc(0))])
  ];

  // Add sorted compressed + plain iTXt PNG case
  const b64 = ts.toString('base64');
  const half = Math.floor(b64.length / 2);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0);
  ihdr.writeUInt32BE(1, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  cases.push(
    Buffer.concat([
      PNG_SIG,
      pngChunk('IHDR', ihdr),
      pngChunk('iTXt', Buffer.concat([Buffer.from('b_2'), Buffer.from([0, 1, 0, 0, 0]), deflateSync(Buffer.from(b64.slice(half)))])),
      pngChunk('iTXt', Buffer.concat([Buffer.from('a_1'), Buffer.from([0, 0, 0, 0, 0]), Buffer.from(b64.slice(0, half))])),
      pngChunk('IDAT', deflateSync(Buffer.from([0, 1, 2, 3, 4]))),
      pngChunk('IEND', Buffer.alloc(0))
    ])
  );

  for (const input of cases) {
    const got = unpackPngTs(input);
    const expected = unpackPngTsJs(input);
    if (expected === null) {
      assert.equal(got, null);
    } else {
      assert.ok(got);
      assert.equal(got.equals(expected), true);
    }
  }
});

test('estimateOffset matches pure JS across shifts, silence, and edge maxShiftSec values', () => {
  const pcmShifted = makePcm([{ from: 22, to: 30 }, { from: 42, to: 50 }], 60);
  const pcmSilent = Buffer.alloc(8000 * 2 * 20);
  const cues: Cue[] = [{ start: 10, end: 18 }, { start: 30, end: 38 }];

  const scenarios: Array<[Buffer, Cue[], number | undefined]> = [
    [pcmShifted, cues, undefined],
    [pcmShifted, [{ start: 22, end: 30 }, { start: 42, end: 50 }], 30],
    [pcmShifted, [{ start: 30, end: 38 }, { start: 50, end: 58 }], 20],
    [pcmShifted, cues, 15.5],
    [pcmShifted, cues, 0],
    [pcmShifted, cues, -5],
    [pcmShifted, cues, Number.NaN],
    [pcmShifted, [{ start: Number.NaN, end: 10 }, ...cues], 25],
    [pcmSilent, cues, undefined],
    [pcmShifted, [], undefined]
  ];

  for (const [pcm, cueList, maxShift] of scenarios) {
    const got = estimateOffset(pcm, cueList, maxShift);
    const expected = estimateOffsetJs(pcm, cueList, maxShift);
    assert.deepEqual(got, expected);
  }
});

test('rewriteM3u8 matches pure JS across relative URLs, URI attributes, cross-host cookies, and CRLF', () => {
  const m3u8 = [
    '#EXTM3U',
    '#EXT-X-VERSION:6',
    '#EXT-X-KEY:METHOD=AES-128,URI="keys/enc.key?v=1",IV=0x0001',
    '#EXT-X-MAP:URI="../init/init.mp4"',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="EN",URI="https://other-cdn.example.com/audio/en.m3u8"',
    '#EXT-X-KEY:METHOD=NONE,URI="data:text/plain;base64,AAAA"',
    '#EXTINF:4.0,',
    'seg_0001.ts?token=abc&x=1',
    '#EXTINF:4.0,',
    '/abs/seg_0002.ts',
    '#EXTINF:4.0,',
    'https://other-cdn.example.com/live/seg_0003.ts',
    '',
    '#EXT-X-ENDLIST'
  ].join('\r\n');

  const baseUrl = 'https://cdn.example.com/hls/v1/master.m3u8?auth=1';
  const got = rewriteM3u8(m3u8, baseUrl, 'EasyPlay/2.9', 'https://ref.example/', 'https://ref.example', '1234', 'sid=secret');
  const expected = rewriteM3u8Js(m3u8, baseUrl, 'EasyPlay/2.9', 'https://ref.example/', 'https://ref.example', '1234', 'sid=secret');
  assert.equal(got, expected);
  // Cross-host cookie stripping verified explicitly
  assert.ok(got.includes('ck=sid%3Dsecret'), 'same-host segment keeps cookie');
  const otherLine = got.split('\n').find((l) => l.includes('other-cdn.example.com%2Flive%2Fseg_0003.ts'));
  assert.ok(otherLine, 'cross-host segment present');
  assert.equal(otherLine.includes('ck='), false, 'cross-host segment must strip cookie');
  assert.ok(got.includes('URI="data:text/plain;base64,AAAA"'), 'non-HTTP URI untouched');
});

test('Blocklist matches exact, subdomain, case-insensitive, and non-blocked hosts across native/JS', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'easyplay-bl-test-'));
  try {
    fs.writeFileSync(path.join(tmp, 'blocklist.txt'), '# comment\nads.tracker.example\nPOPUP.BAD.TEST\n');
    const noopLog = { info: () => undefined, debug: () => undefined, warn: () => undefined, error: () => undefined } as never;
    const bl = new Blocklist(tmp, {} as never, noopLog);
    assert.ok(bl.size() >= 2);
    assert.equal(bl.blocked('ads.tracker.example'), true);
    assert.equal(bl.blocked('sub.ads.tracker.example'), true);
    assert.equal(bl.blocked('SUB.POPUP.BAD.TEST.'), true);
    assert.equal(bl.blocked('good.tracker.example'), false);
    assert.equal(bl.blocked('notads.tracker.example'), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('getNativeOps exposes all 34 v3.9.0 Rust N-API exports when native binary is loaded', () => {
  const ops = getNativeOps();
  if (!isNativeLoaded()) {
    assert.deepEqual(ops, []);
    return;
  }
  const expectedOps = [
    'assToVttNative',
    'blocklistSizeNative',
    'clearEpgPlaylistNative',
    'clearIptvChannelsNative',
    'clearSearchCorpusNative',
    'epgChannelIdsNative',
    'epgNowNextNative',
    'epgSearchNative',
    'epgTotalCountNative',
    'epgWindowNative',
    'estimateOffset',
    'estimateOffsetAdvanced',
    'estimateOffsetFromVttNative',
    'extractMediaUrlsNative',
    'fuzzyScoreBatchNative',
    'isHostBlockedNative',
    'loadBlocklistNative',
    'loadEpgXmltvNative',
    'loadIptvChannelsNative',
    'loadSearchCorpusNative',
    'matchDebridCloudBatchNative',
    'parseM3uNative',
    'parseStreamMetaNative',
    'parseStremioStreamsBatchNative',
    'parseVttNative',
    'probeManifestNative',
    'queryIptvChannelsNative',
    'querySearchCorpusNative',
    'rewriteAndExtractM3u8Native',
    'rewriteM3u8Native',
    'rewriteMpdNative',
    'scoreRankStreamsNative',
    'srtToVttNative',
    'unpackPngTs'
  ];
  assert.equal(expectedOps.length, 34);
  assert.equal(ops.length, 34, `expected exactly 34 native exports, got ${ops.length}: ${ops.join(', ')}`);
  for (const op of expectedOps) {
    assert.ok(ops.includes(op), `missing native export: ${op} (got: ${ops.join(', ')})`);
  }
});

test('rewriteMpd matches pure JS across BaseURL stripping, DASH templates, attributes, and cross-host cookies', () => {
  const mpds = [
    `<?xml version="1.0" encoding="UTF-8"?>
<MPD type="static" mediaPresentationDuration="PT60S">
  <BaseURL>https://cdn.example.com/dash/v2/</BaseURL>
  <Period>
    <AdaptationSet mimeType="video/mp4">
      <SegmentTemplate initialization="init_$RepresentationID$.mp4" media="chunk_$RepresentationID$_$Number%05d$.m4s?tok=a&amp;b=1" />
      <Representation id="1080p">
        <BaseURL>https://other.cdn.net/video/1080.mp4</BaseURL>
        <SegmentBase sourceURL = "https://cdn.example.com/alt/index.mp4" />
      </Representation>
    </AdaptationSet>
    <AdaptationSet xlink:href="../sub/subs.mpd" />
  </Period>
</MPD>`,
    `<MPD><BaseURL serviceLocation="a">media.mp4?x=1&amp;y=2</BaseURL><SegmentTemplate initialization="data:video/mp4;base64,AA" media="/api/proxy?url=already" sourceURL="#frag" xlink:href="   " /></MPD>`,
    `<MPD><baseurl>https://CDN.Example.COM:443/root</baseurl><SegmentTemplate media="seg_$Time$.m4s" /></MPD>`,
    `<MPD><BaseURL>ftp://invalid.scheme/dir/</BaseURL><SegmentTemplate media="rel/seg.m4s" /></MPD>`
  ];

  const baseUrl = 'https://cdn.example.com/live/manifest.mpd?auth=1';
  for (const mpd of mpds) {
    const got = rewriteMpd(mpd, baseUrl, 'EasyPlay/3.0', 'https://ref.example/', 'https://ref.example', '4321', 'sid=secret');
    const expected = rewriteMpdJs(mpd, baseUrl, 'EasyPlay/3.0', 'https://ref.example/', 'https://ref.example', '4321', 'sid=secret');
    assert.equal(got, expected);
  }
});

test('parseM3uNative matches pure-JS parseM3U across attributes, quoted commas, CRLF, and EXTVLCOPT', () => {
  const addon = getNativeAddon();
  const samples = [
    [
      '#EXTM3U',
      '#EXTINF:-1 tvg-id="ch1" tvg-name="BBC, World" tvg-logo="https://img.test/1.png" group-title="News" tvg-country="GB" tvg-language="English",BBC World, Live 24/7',
      '#EXTVLCOPT:http-user-agent=CustomUA/3.0',
      '#EXTVLCOPT:http-referrer=https://ref.test/page',
      'https://cdn.test/live/bbc.m3u8',
      '#EXTINF:-1 tvg-id="" group-title="Sports",ESPN HD',
      '#EXTVLCOPT:http-referer=https://single-r.test/',
      'https://cdn.test/live/espn.ts',
      '#EXTINF:-1 group-title="Orphan",Dropped Because Next Is EXTINF',
      '#EXTINF:-1 group-title="Movies"',
      'https://cdn.test/movies/no-comma.m3u8',
      ''
    ].join('\r\n'),
    '#EXTM3U\n#EXTINF:0,Plain Name\nhttp://a/b.m3u8\n',
    ''
  ];

  for (const sample of samples) {
    const js = parseM3U(sample);
    if (addon?.parseM3uNative) {
      const nat = addon.parseM3uNative(sample);
      assert.equal(nat.length, js.length);
      for (let i = 0; i < js.length; i++) {
        assert.equal(nat[i].name, js[i].name);
        assert.equal(nat[i].url, js[i].url);
        assert.equal(nat[i].logo, js[i].logo);
        assert.equal(nat[i].group, js[i].group);
        assert.equal(nat[i].language, js[i].language);
        assert.equal(nat[i].country, js[i].country);
        assert.equal(nat[i].epgId, js[i].epgId);
        assert.equal(nat[i].epgName, js[i].epgName);
        assert.equal(nat[i].userAgent, js[i].userAgent);
        assert.equal(nat[i].referrer, js[i].referrer);
      }
    }
  }
});

test('Off-V8-heap XMLTV EPG engine matches pure-JS parseXmltv and binary-search queries', () => {
  const addon = getNativeAddon();
  const xml = `<tv>
<programme start="20240101120000 +0000" stop="20240101130000 +0000" channel="news.tv">
  <title><![CDATA[Midday &amp; News]]></title><desc>World &lt;headlines&gt; &amp; weather</desc>
</programme>
<programme channel="news.tv" clumpidx="0/1" start="20240101130000 +0000">
  <title lang="en">Afternoon Report</title>
</programme>
<programme start="20240101140000 +0530" stop="20240101153000 +0530" channel="sports.tv">
  <title>Cricket Live</title><desc>Match day coverage</desc>
</programme>
<programme start="20240229233000 -0200" stop="20240301010000 -0200" channel="cinema.tv">
  <title>Midnight Cinema</title>
</programme>
</tv>`;

  const jsProgs = parseXmltv(xml);
  assert.equal(jsProgs.length, 4);

  if (!addon?.loadEpgXmltvNative) return;
  const pid = 'native-parity-test-epg';
  const loaded = addon.loadEpgXmltvNative(pid, xml);
  assert.equal(loaded.count, jsProgs.length);
  assert.equal(loaded.channels, 3);
  assert.ok((addon.epgTotalCountNative?.() ?? 0) >= 4);

  const tMid = Date.parse('2024-01-01T12:30:00.000Z');
  const nn = addon.epgNowNextNative!(pid, 'NEWS.TV', tMid);
  assert.deepEqual(nn.now, jsProgs[0]);
  assert.deepEqual(nn.next, {
    channelId: jsProgs[1].channelId,
    start: jsProgs[1].start,
    stop: jsProgs[1].stop,
    title: jsProgs[1].title
  });

  const win = addon.epgWindowNative!(
    pid,
    ['news.tv', 'SPORTS.TV', 'cinema.tv', 'missing.tv'],
    Date.parse('2024-01-01T08:00:00.000Z'),
    Date.parse('2024-03-02T00:00:00.000Z')
  );
  assert.equal(win['news.tv']?.length, 2);
  assert.equal(win['SPORTS.TV']?.length, 1);
  assert.equal(win['SPORTS.TV']![0].start, jsProgs[2].start);
  assert.equal(win['SPORTS.TV']![0].stop, jsProgs[2].stop);
  assert.equal(win['cinema.tv']![0].start, jsProgs[3].start);
  assert.equal(win['cinema.tv']![0].stop, jsProgs[3].stop);
  assert.equal(win['missing.tv'], undefined);

  const hits = addon.epgSearchNative!(pid, 'COVERAGE', 10);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].title, 'Cricket Live');

  addon.clearEpgPlaylistNative!(pid);
  const afterClear = addon.epgNowNextNative!(pid, 'news.tv', tMid);
  assert.equal(afterClear.now, undefined);
  assert.equal(afterClear.next, undefined);

  // Overlapping intervals with different stop times ([11:30..12:30] + [11:30..12:00] queried at 12:15)
  const overlapXml = `<tv>
<programme start="20240101113000 +0000" stop="20240101123000 +0000" channel="ov.tv"><title>Long Show</title></programme>
<programme start="20240101113000 +0000" stop="20240101120000 +0000" channel="ov.tv"><title>Short Clip</title></programme>
<programme start="20240101123000 +0000" stop="20240101130000 +0000" channel="ov.tv"><title>Next Show</title></programme>
</tv>`;
  const ovPid = 'native-overlap-test-epg';
  addon.loadEpgXmltvNative(ovPid, overlapXml);
  const ovRes = addon.epgNowNextNative!(ovPid, 'OV.TV', Date.parse('2024-01-01T12:15:00.000Z'));
  assert.equal(ovRes.now?.title, 'Long Show');
  assert.equal(ovRes.next?.title, 'Next Show');
  addon.clearEpgPlaylistNative!(ovPid);
});

test('srtToVttNative and assToVttNative match pure-JS srtToVtt and assToVtt identically', () => {
  const addon = getNativeAddon();
  const srtCases = [
    '\uFEFF1\r\n00:00:01,000 --> 00:00:03,500\r\nHello there\r\n\r\n2\r\n00:00:04,000 --> 00:00:06,250\r\n42\r\n\r\n\r\n\r\n3\r\n00:00:07,000 --> 00:00:08,000\r\n1999\r\n',
    '1\r00:00:01,000 --> 00:00:02,000\rBare CR line',
    '   12   \n00:01:02,345 --> 00:01:05,678\nInline 00:01:02,345 ts\n',
    ''
  ];
  for (const s of srtCases) {
    const js = srtToVtt(s);
    if (addon?.srtToVttNative) {
      assert.equal(addon.srtToVttNative(s), js);
    }
  }

  const assCases = [
    `[Script Info]\r\nScriptType: v4.00+\r\n\r\n[Events]\r\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\r\nDialogue: 0,0:00:01.50,0:00:03.25,Default,,0,0,0,,{\\i1}Hello,{\\i0}\\hworld\r\nDialogue: 0,0:00:04.00,0:00:05.00,Default,,0,0,0,,Line1\\N\\N{\\an8}\\nLine2\r\n`,
    `\uFEFF[Events]\nFormat: Text, End, Start\nDialogue: {\\b1}Swapped, with comma,0:01:05.5,0:01:02.125\n[Other]\nDialogue: 0,0:02:00.00,0:02:02.00,Default,,0,0,0,,Unclosed {brace\n`,
    'Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,{\\pos(1,2)}\n',
    ''
  ];
  for (const a of assCases) {
    const js = assToVtt(a);
    if (addon?.assToVttNative) {
      assert.equal(addon.assToVttNative(a), js);
    }
  }
});

test('parseStreamMetaNative and extractMediaUrlsNative match pure-JS implementations', () => {
  const addon = getNativeAddon();
  const metaCases: Array<[string, string, string | undefined]> = [
    [
      '[RD+] Torrentio 4K',
      'Dune.Part.Two.2024.2160p.REMUX.DV.HEVC.TrueHD.Atmos.7.1.Dual Audio.Hindi.English\n👤 142 💾 64.5 GB',
      'https://debrid.example/movie.mkv'
    ],
    ['⚡ Comet 1080p', 'Movie.1080p.WEB-DL.HDR10+.AV1.DDP.5.1 2.4GB 🌱 88', undefined],
    ['MediaFusion 720p', 'Show.S01E01.720p.Blu-Ray.DTS-HD.MA.x264.Japanese.English 950 MB 25 seeds', 'https://cdn.test/a.mp4'],
    ['SD Rip', 'Clip.480p.HDTV.AAC.2.0.Spanish.French.German.Korean.Arabic 420 MiB', undefined],
    ['Minimal', 'plain stream', 'https://example.com/live.m3u8']
  ];

  for (const [name, title, url] of metaCases) {
    const js = parseStreamMeta(name, title, url);
    if (addon?.parseStreamMetaNative) {
      const nat = addon.parseStreamMetaNative(name, title, url);
      assert.equal(nat.resolution, js.resolution);
      assert.equal(nat.height, js.height);
      assert.equal(nat.hdr, js.hdr);
      assert.equal(nat.audio, js.audio);
      assert.equal(nat.codec, js.codec);
      assert.equal(nat.source, js.source);
      assert.equal(nat.cached, js.cached);
      assert.equal(nat.sizeBytes, js.sizeBytes);
      assert.equal(nat.seeders, js.seeders);
      assert.deepEqual(nat.languages, js.languages);
      assert.equal(nat.score, js.score);
    }
  }

  const packed = `eval(function(p,a,c,k,e,d){e=function(c){return c};while(c--)if(k[c])p=p.replace(new RegExp('\\\\b'+e(c)+'\\\\b','g'),k[c]);return p}('0 1="2://3.4/5/6.7";',8,8,'var|src|https|cdn|packed|v|master|m3u8'.split('|'),0,{}))`;
  const encUrl = encodeURIComponent('https://cdn.enc.test/stream/hd.m3u8?tok=abc');
  const b64 = Buffer.from('https://cdn.b64.test/live/index.m3u8', 'utf8').toString('base64');
  const html = `
    <script>${packed}</script>
    <script>
      var u = "${encUrl}";
      var s = atob("${b64}");
      var j = {"file":"https:\\/\\/cdn.json.test\\/hls\\/play"};
      var r = "/rel/live.mpd?k=1";
      var m = "https://cdn.mkv.test/video/movie.mkv";
    </script>
    <video data-src="./clip.mp4"></video>
    <iframe srcdoc="&lt;video src=&quot;https://cdn.srcdoc.test/clip.mp4&quot;&gt;&lt;/video&gt;"></iframe>
  `;
  const jsUrls = new Set(extractMediaUrlsFromHtml(html, 'https://origin.test/watch/1'));
  if (addon?.extractMediaUrlsNative) {
    const natUrls = new Set(addon.extractMediaUrlsNative(html, 'https://origin.test/watch/1'));
    assert.deepEqual([...natUrls].sort(), [...jsUrls].sort());
  }
});

test('estimateOffsetAdvanced matches pure JS across LFE explosions, PAL/NTSC drift, and silence', () => {
  const makeFreqPcm = (bursts: Array<{ from: number; to: number; freq: number; amp: number }>, totalSeconds: number): Buffer => {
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
  };

  // Scenario 1: Heavy +18 dB LFE explosions at wrong timestamps + quieter voice-band speech shifted +12s
  const pcmAction = makeFreqPcm(
    [
      { from: 5, to: 13, freq: 75, amp: 0.9 },
      { from: 25, to: 33, freq: 90, amp: 0.9 },
      { from: 22, to: 30, freq: 950, amp: 0.12 },
      { from: 42, to: 50, freq: 950, amp: 0.12 }
    ],
    60
  );
  const cues1: Cue[] = [{ start: 10, end: 18 }, { start: 30, end: 38 }];
  const advAction = estimateOffsetAdvanced(pcmAction, cues1, 45);
  const advActionJs = estimateOffsetAdvancedJs(pcmAction, cues1, 45);
  assert.deepEqual(advAction, advActionJs);
  assert.ok(Math.abs(advAction.offset - 12) <= 0.1, `expected +12s despite LFE explosions, got ${JSON.stringify(advAction)}`);
  assert.equal(advAction.driftRatio, 1);

  // Scenario 2: PAL/NTSC 25/23.976 drift + 3.0s offset
  const ratio = 25 / 23.976023976023978;
  const cues2: Cue[] = [
    { start: 10, end: 14 },
    { start: 25, end: 29 },
    { start: 45, end: 49 },
    { start: 65, end: 69 },
    { start: 85, end: 89 },
    { start: 100, end: 104 }
  ];
  const pcmDrift = makeFreqPcm(
    cues2.map((c) => ({ from: c.start * ratio + 3, to: c.end * ratio + 3, freq: 1000, amp: 0.35 })),
    120
  );
  const advDrift = estimateOffsetAdvanced(pcmDrift, cues2, 30);
  const advDriftJs = estimateOffsetAdvancedJs(pcmDrift, cues2, 30);
  assert.deepEqual(advDrift, advDriftJs);
  assert.ok(Math.abs((advDrift.driftRatio ?? 1) - ratio) < 0.001, `expected PAL/NTSC drift, got ${JSON.stringify(advDrift)}`);
  assert.ok(Math.abs(advDrift.offset - 3) <= 0.1, `expected +3s offset, got ${JSON.stringify(advDrift)}`);

  // Scenario 3: Silence
  const pcmSilent = Buffer.alloc(8000 * 2 * 20);
  assert.deepEqual(estimateOffsetAdvanced(pcmSilent, cues1, 30), estimateOffsetAdvancedJs(pcmSilent, cues1, 30));
  assert.equal(estimateOffsetAdvanced(pcmSilent, cues1, 30).score, 0);
});

test('v3.1 FastAnything new ops: parseVttNative, IPTV Channel Arena, and fuzzyScoreBatchNative parity', () => {
  const addon = getNativeAddon();

  // 1. WebVTT cue parser parity (BOM, NOTE/STYLE blocks, HH:MM:SS.mmm & MM:SS,mmm, settings, invalid end<=start)
  const vttSample = [
    '\uFEFFWEBVTT',
    '',
    'NOTE ignored comment block',
    '00:00:01.000 --> 00:00:02.000',
    '',
    'STYLE',
    '::cue { color: white; }',
    '',
    '00:00:01.250 --> 00:00:03.750 align:start position:10%',
    'First line',
    '',
    '01:15,500 --> 01:18,000',
    'Short mm:ss cue with commas',
    '',
    '00:05:00.000 --> 00:04:59.000',
    'Reversed timestamps must be dropped',
    '',
    '01:02:03.400 --> 01:02:05.900',
    'Hour cue'
  ].join('\r\n');

  const jsCues = parseVttCuesJs(vttSample);
  const activeCues = parseVttCues(vttSample);
  assert.equal(jsCues.length, 3);
  assert.deepEqual(activeCues, jsCues);
  if (addon?.parseVttNative) {
    assert.deepEqual(addon.parseVttNative(vttSample), jsCues);
  }

  // 2. Off-V8-heap IPTV Channel Arena parity
  if (addon?.loadIptvChannelsNative && addon?.queryIptvChannelsNative && addon?.clearIptvChannelsNative) {
    const chs = [
      { name: 'ESPN 4K Sports', group: 'Sports;Live', language: 'English', country: 'US' },
      { name: 'BBC World News', group: 'News', language: 'English', country: 'UK' },
      { name: 'Star Sports Hindi HD', group: 'Sports', language: 'Hindi', country: 'IN' },
      { name: 'Sky Sports 4K UHD', group: 'Sports', language: 'English', country: 'UK' },
      { name: 'München Cinema 4K', group: 'Movies', language: 'German', country: 'DE' }
    ];
    const pid = 'v31-arena-test';
    const loaded = addon.loadIptvChannelsNative(pid, JSON.stringify(chs));
    assert.equal(loaded, 5);

    const q1 = addon.queryIptvChannelsNative(pid, '4k', 'Sports', 'English', '', 0, 10);
    assert.equal(q1.total, 2);
    assert.deepEqual(q1.indices, [0, 3]);

    const q2 = addon.queryIptvChannelsNative(pid, 'sports', '', 'Hindi', 'IN', 0, 10);
    assert.equal(q2.total, 1);
    assert.deepEqual(q2.indices, [2]);

    const q3 = addon.queryIptvChannelsNative(pid, 'münchen', 'Movies', '', 'DE', 0, 10);
    assert.equal(q3.total, 1);
    assert.deepEqual(q3.indices, [4]);

    addon.clearIptvChannelsNative(pid);
    const afterClear = addon.queryIptvChannelsNative(pid, '', '', '', '', 0, 10);
    assert.equal(afterClear.total, 0);
    assert.deepEqual(afterClear.indices, []);
  }

  // 3. Fuzzy batch scorer
  if (addon?.fuzzyScoreBatchNative) {
    const candidates = [
      'Breaking Bad',
      'The Batman (2022)',
      'Dune: Part Two 4K HDR',
      'Dune (1984)',
      'Interstellar 4K IMAX'
    ];
    const hits = addon.fuzzyScoreBatchNative('dune 4k', candidates, 5);
    assert.ok(hits.length >= 1);
    assert.equal(hits[0].index, 2, 'Exact multi-token match Dune 4K must rank #1');
    assert.ok(hits[0].score > 0);
  }
});

const isWordSepByte = (b: number): boolean =>
  b <= 0x20 ||
  b === 45 || b === 95 || b === 46 || b === 47 || b === 58 ||
  b === 40 || b === 41 || b === 91 || b === 93 || b === 124 ||
  b === 44 || b === 38 || b === 43 || b === 39 || b === 34;

const UNICODE_ALNUM_RE = /[\p{L}\p{N}]/u;

function findWordBoundaryBytesJs(hay: Buffer, needle: Buffer): number {
  if (needle.length === 0) return 0;
  if (needle.length > hay.length) return -1;
  let start = 0;
  while (start <= hay.length - needle.length) {
    const at = hay.indexOf(needle, start);
    if (at < 0) return -1;
    if (at === 0 || isWordSepByte(hay[at - 1])) return at;
    start = at + 1;
  }
  return -1;
}

function scoreSubsequenceAsciiJs(hay: Buffer, tok: Buffer): [number, number] | null {
  if (tok.length === 0 || tok.length > hay.length) return null;
  let scan = 0;
  let firstPos = 0;
  let prevPos = -1;
  let consecutive = 0;
  let boundaryHits = 0;
  let gaps = 0;
  for (let ti = 0; ti < tok.length; ti++) {
    const at = hay.indexOf(tok[ti], scan);
    if (at < 0) return null;
    if (ti === 0) firstPos = at;
    else if (at === prevPos + 1) consecutive += 1;
    else gaps += at - prevPos - 1;
    if (at === 0 || isWordSepByte(hay[at - 1])) boundaryHits += 1;
    prevPos = at;
    scan = at + 1;
  }
  const raw = 20 + consecutive * 8 + boundaryHits * 10 - Math.min(gaps, 40) * 0.5;
  return [Math.max(5, Math.min(55, raw)), firstPos];
}

function scoreTokenAsciiJs(cb: Buffer, tok: Buffer): [number, number] | null {
  const tlen = tok.length;
  if (tlen === 0) return [0, 0];
  if (cb.length < tlen) return null;
  if (cb.subarray(0, tlen).equals(tok)) {
    const whole = cb.length === tlen || isWordSepByte(cb[tlen]);
    return [whole ? 150 : 120, 0];
  }
  const wb = findWordBoundaryBytesJs(cb, tok);
  if (wb >= 0) {
    const whole = wb + tlen === cb.length || isWordSepByte(cb[wb + tlen]);
    return [(whole ? 120 : 100) - Math.min(wb, 60) * 0.25, wb];
  }
  const sub = cb.indexOf(tok);
  if (sub >= 0) {
    return [70 - Math.min(sub, 60) * 0.25, sub];
  }
  return scoreSubsequenceAsciiJs(cb, tok);
}

function scoreCandidateAsciiJs(cb: Buffer, fullQ: Buffer, tokens: Buffer[]): number | null {
  if (cb.length === 0) return null;
  let tokenSum = 0;
  let prevPos = -1;
  let inOrder = true;
  for (const tok of tokens) {
    const res = scoreTokenAsciiJs(cb, tok);
    if (!res) return null;
    tokenSum += res[0];
    if (prevPos >= 0 && res[1] < prevPos) inOrder = false;
    prevPos = res[1];
  }
  let fullBonus = 0;
  if (cb.equals(fullQ)) {
    fullBonus = 1000;
  } else if (cb.length >= fullQ.length && cb.subarray(0, fullQ.length).equals(fullQ)) {
    fullBonus = 500;
  } else {
    const wb = findWordBoundaryBytesJs(cb, fullQ);
    if (wb >= 0) fullBonus = 350 - Math.min(wb, 80) * 0.5;
    else {
      const sub = cb.indexOf(fullQ);
      if (sub >= 0) fullBonus = 250 - Math.min(sub, 80) * 0.5;
    }
  }
  const orderBonus = tokens.length > 1 && inOrder ? 15 : 0;
  const conciseBonus = 20 / (1 + Math.max(0, cb.length - fullQ.length) * 0.05);
  return fullBonus + tokenSum + orderBonus + conciseBonus;
}

function isUnicodeBoundaryBeforeJs(s: string, jsIdx: number): boolean {
  if (jsIdx <= 0) return true;
  const prev = Array.from(s.slice(0, jsIdx)).pop();
  return !prev || !UNICODE_ALNUM_RE.test(prev);
}

function isUnicodeBoundaryAfterJs(s: string, jsEnd: number): boolean {
  if (jsEnd >= s.length) return true;
  const next = Array.from(s.slice(jsEnd))[0];
  return !next || !UNICODE_ALNUM_RE.test(next);
}

function findWordBoundaryStrJs(hay: string, needle: string): number {
  if (!needle) return 0;
  let start = 0;
  while (start <= hay.length - needle.length) {
    const at = hay.indexOf(needle, start);
    if (at < 0) return -1;
    if (isUnicodeBoundaryBeforeJs(hay, at)) return at;
    start = at + 1;
  }
  return -1;
}

function scoreSubsequenceUnicodeJs(hay: string, tok: string): [number, number] | null {
  const hChars = Array.from(hay);
  const tChars = Array.from(tok);
  const byteOffsets: number[] = new Array(hChars.length);
  let byteOff = 0;
  for (let i = 0; i < hChars.length; i++) {
    byteOffsets[i] = byteOff;
    byteOff += Buffer.byteLength(hChars[i], 'utf8');
  }
  let hIdx = 0;
  let firstBytePos = 0;
  let prevCi = -1;
  let consecutive = 0;
  let boundaryHits = 0;
  let gaps = 0;
  for (let ti = 0; ti < tChars.length; ti++) {
    let found = -1;
    while (hIdx < hChars.length) {
      if (hChars[hIdx] === tChars[ti]) {
        found = hIdx;
        hIdx += 1;
        break;
      }
      hIdx += 1;
    }
    if (found < 0) return null;
    if (ti === 0) firstBytePos = byteOffsets[found];
    else if (found === prevCi + 1) consecutive += 1;
    else gaps += found - prevCi - 1;
    if (found === 0 || !UNICODE_ALNUM_RE.test(hChars[found - 1])) boundaryHits += 1;
    prevCi = found;
  }
  const raw = 20 + consecutive * 8 + boundaryHits * 10 - Math.min(gaps, 40) * 0.5;
  return [Math.max(5, Math.min(55, raw)), firstBytePos];
}

function scoreTokenUnicodeJs(cand: string, tok: string): [number, number] | null {
  if (!tok) return [0, 0];
  if (cand.startsWith(tok)) {
    const whole = isUnicodeBoundaryAfterJs(cand, tok.length);
    return [whole ? 150 : 120, 0];
  }
  const wb = findWordBoundaryStrJs(cand, tok);
  if (wb >= 0) {
    const whole = isUnicodeBoundaryAfterJs(cand, wb + tok.length);
    const bytePos = Buffer.byteLength(cand.slice(0, wb), 'utf8');
    return [(whole ? 120 : 100) - Math.min(bytePos, 60) * 0.25, bytePos];
  }
  const sub = cand.indexOf(tok);
  if (sub >= 0) {
    const bytePos = Buffer.byteLength(cand.slice(0, sub), 'utf8');
    return [70 - Math.min(bytePos, 60) * 0.25, bytePos];
  }
  return scoreSubsequenceUnicodeJs(cand, tok);
}

function scoreCandidateUnicodeJs(cand: string, fullQ: string, tokens: string[]): number | null {
  if (!cand) return null;
  let tokenSum = 0;
  let prevPos = -1;
  let inOrder = true;
  for (const tok of tokens) {
    const res = scoreTokenUnicodeJs(cand, tok);
    if (!res) return null;
    tokenSum += res[0];
    if (prevPos >= 0 && res[1] < prevPos) inOrder = false;
    prevPos = res[1];
  }
  let fullBonus = 0;
  if (cand === fullQ) {
    fullBonus = 1000;
  } else if (cand.startsWith(fullQ)) {
    fullBonus = 500;
  } else {
    const wb = findWordBoundaryStrJs(cand, fullQ);
    if (wb >= 0) {
      const bytePos = Buffer.byteLength(cand.slice(0, wb), 'utf8');
      fullBonus = 350 - Math.min(bytePos, 80) * 0.5;
    } else {
      const sub = cand.indexOf(fullQ);
      if (sub >= 0) {
        const bytePos = Buffer.byteLength(cand.slice(0, sub), 'utf8');
        fullBonus = 250 - Math.min(bytePos, 80) * 0.5;
      }
    }
  }
  const orderBonus = tokens.length > 1 && inOrder ? 15 : 0;
  const candBytes = Buffer.byteLength(cand, 'utf8');
  const qBytes = Buffer.byteLength(fullQ, 'utf8');
  const conciseBonus = 20 / (1 + Math.max(0, candBytes - qBytes) * 0.05);
  return fullBonus + tokenSum + orderBonus + conciseBonus;
}

/** Pure-JS reference scorer matching Rust fuzzyScoreBatchNative / querySearchCorpusNative. */
function fuzzyScoreBatchJs(query: string, candidates: readonly string[], limit?: number): NativeFuzzyMatch[] {
  const cap = limit === 0 ? 0 : Math.min(limit ?? 50, candidates.length);
  if (cap === 0) return [];
  const trimmed = query.trim();
  if (!trimmed) return [];

  const matches: NativeFuzzyMatch[] = [];
  if (/^[\x00-\x7f]*$/.test(trimmed)) {
    const rawTokens = trimmed.split(/[ \t\n\r\f]+/).filter(Boolean).map((t) => t.toLowerCase());
    if (!rawTokens.length) return [];
    const fullQ = Buffer.from(rawTokens.join(' '), 'utf8');
    const tokens = rawTokens.map((t) => Buffer.from(t, 'utf8'));
    for (let idx = 0; idx < candidates.length; idx++) {
      const s = candidates[idx].trim();
      if (!s) continue;
      const cb = Buffer.from(s, 'utf8');
      for (let k = 0; k < cb.length; k++) {
        if (cb[k] >= 65 && cb[k] <= 90) cb[k] += 32;
      }
      const score = scoreCandidateAsciiJs(cb, fullQ, tokens);
      if (score !== null) matches.push({ index: idx, score });
    }
  } else {
    const rawTokens = trimmed.toLowerCase().split(/\s+/).filter(Boolean);
    if (!rawTokens.length) return [];
    const fullQ = rawTokens.join(' ');
    const tokens = fullQ.split(' ');
    for (let idx = 0; idx < candidates.length; idx++) {
      const s = candidates[idx].trim();
      if (!s) continue;
      const score = scoreCandidateUnicodeJs(s.toLowerCase(), fullQ, tokens);
      if (score !== null) matches.push({ index: idx, score });
    }
  }
  matches.sort((a, b) => b.score - a.score || a.index - b.index);
  return matches.slice(0, cap);
}

function assertFuzzyMatchesEqual(actual: NativeFuzzyMatch[], expected: NativeFuzzyMatch[], ctx: string): void {
  assert.equal(actual.length, expected.length, `${ctx}: length mismatch (${actual.length} vs ${expected.length})`);
  for (let i = 0; i < expected.length; i++) {
    assert.equal(actual[i].index, expected[i].index, `${ctx}: index[${i}] mismatch`);
    assert.ok(
      Math.abs(actual[i].score - expected[i].score) < 1e-9,
      `${ctx}: score[${i}] mismatch (${actual[i].score} vs ${expected[i].score})`
    );
  }
}

interface FuzzIptvChannel {
  name: string;
  group: string;
  language: string;
  country: string;
}

/** Pure-JS reference filter matching Rust queryIptvChannelsNative inverted facet + multi-token semantics. */
function queryIptvChannelsJs(
  channels: readonly FuzzIptvChannel[],
  query: string,
  group: string,
  language: string,
  country: string,
  offset: number,
  limit: number
): { total: number; indices: number[] } {
  const gLower = group.trim().toLowerCase();
  const lLower = language.trim().toLowerCase();
  const cLower = country.trim().toLowerCase();
  const qLower = query.trim().toLowerCase();
  const qTokens = qLower ? qLower.split(/\s+/) : [];
  const off = Number.isFinite(offset) && offset > 0 ? Math.floor(offset) : 0;
  const lim = Number.isFinite(limit) && limit > 0 ? Math.min(Math.floor(limit), channels.length) : 0;

  const facetMatch = (field: string, target: string): boolean => {
    if (!target) return true;
    const low = field.toLowerCase();
    if (!low) return false;
    if (low === target) return true;
    if (low.includes(';')) return low.split(';').some((part) => part.trim() === target);
    return false;
  };

  const matched: number[] = [];
  for (let i = 0; i < channels.length; i++) {
    const ch = channels[i];
    if (!facetMatch(ch.group, gLower)) continue;
    if (!facetMatch(ch.language, lLower)) continue;
    if (!facetMatch(ch.country, cLower)) continue;
    if (qTokens.length > 0) {
      const nameLower = ch.name.toLowerCase();
      let ok = true;
      for (const tok of qTokens) {
        if (!nameLower.includes(tok)) {
          ok = false;
          break;
        }
      }
      if (!ok) continue;
    }
    matched.push(i);
  }
  return {
    total: matched.length,
    indices: lim > 0 ? matched.slice(off, off + lim) : []
  };
}

test('v3.2 Off-V8-heap SearchCorpus native ops match pure-JS fuzzy search and degrade cleanly when disabled', () => {
  const candidates = [
    'Dune',
    'Dune: Part Two 4K HDR',
    'The Dune Chronicles',
    'Dune (1984)',
    'Dark Universe Exploration',
    'Breaking Bad',
    'The Batman (2022)',
    'München Cinema 4K',
    '東京物語 Tokyo Story',
    'Café Society 1080p',
    'Interstellar 4K IMAX',
    'Spider-Man: Across the Spider-Verse'
  ];

  // Pure-JS reference sanity checks (always executed even when native binary is absent)
  const jsDune = fuzzyScoreBatchJs('dune', candidates, 10);
  assert.equal(jsDune[0]?.index, 0, 'Exact match Dune must rank #1');
  assert.equal(jsDune[1]?.index, 3, 'Shorter prefix Dune (1984) must rank ahead of longer prefix');
  assert.ok(jsDune.some((h) => h.index === 4), 'Subsequence match Dark Universe Exploration must be recalled');

  // High-level catalog search wrapper works cleanly in both native & JS modes
  const catTitles = candidates.map((name, i) => ({
    id: `tt${1000 + i}`,
    tmdb: String(1000 + i),
    type: 'movie' as const,
    name,
    year: '2024',
    released: '2024-01-01',
    rating: '8.0',
    poster: '',
    background: '',
    overview: '',
    runtime: '120',
    genres: 'Sci-Fi',
    trailer: '',
    anime: false,
    episodes: []
  }));
  const catHits = searchCatalogTitles(catTitles, 'dune 4k', 5);
  assert.ok(catHits.length >= 1);
  assert.equal(catHits[0].name, 'Dune: Part Two 4K HDR');
  clearCatalogSearchCorpora();

  if (!isNativeLoaded()) {
    assert.equal(loadSearchCorpusNative('disabled-test', JSON.stringify(candidates)), null);
    assert.equal(querySearchCorpusNative('disabled-test', 'dune', 10), null);
    assert.equal(clearSearchCorpusNative('disabled-test'), false);
    return;
  }

  const addon = getNativeAddon()!;
  const cid = 'v32-search-corpus-unit';
  const objCid = 'v32-search-corpus-objects';
  try {
    // 1. String array corpus: exact parity with both fuzzyScoreBatchNative and pure-JS fuzzyScoreBatchJs
    assert.equal(loadSearchCorpusNative(cid, JSON.stringify(candidates)), candidates.length);
    const queries: Array<[string, number | undefined]> = [
      ['dune', 10],
      ['dune 4k', 5],
      ['4k dune', 5],
      ['dne', 10],
      ['spider verse', 5],
      ['münchen', 5],
      ['東京', 5],
      ['café', 5],
      ['   ', 5],
      ['dune', 0],
      ['dune', 2],
      ['zzzznotfound', 10]
    ];
    for (const [q, lim] of queries) {
      const fromCorpus = querySearchCorpusNative(cid, q, lim)!;
      const fromJs = fuzzyScoreBatchJs(q, candidates, lim);
      assertFuzzyMatchesEqual(fromCorpus, fromJs, `corpus vs JS for q=${JSON.stringify(q)} lim=${lim}`);
      if (addon.fuzzyScoreBatchNative) {
        const fromBatch = addon.fuzzyScoreBatchNative(q, candidates, lim);
        assertFuzzyMatchesEqual(fromCorpus, fromBatch, `corpus vs batch for q=${JSON.stringify(q)} lim=${lim}`);
      }
    }

    // 2. Object array corpus: field priority "text" > "title" > "name"
    const objects = [
      { name: 'Ignored Name', title: 'Ignored Title', text: 'Priority Text Alpha' },
      { name: 'Ignored Name', title: 'Priority Title Beta' },
      { name: 'Priority Name Gamma' }
    ];
    const objStrings = ['Priority Text Alpha', 'Priority Title Beta', 'Priority Name Gamma'];
    assert.equal(loadSearchCorpusNative(objCid, JSON.stringify(objects)), 3);
    assertFuzzyMatchesEqual(
      querySearchCorpusNative(objCid, 'priority beta', 5)!,
      fuzzyScoreBatchJs('priority beta', objStrings, 5),
      'object corpus priority'
    );

    // 3. Overwrite, malformed JSON, and clear semantics
    assert.equal(loadSearchCorpusNative(cid, '["Fresh Title Only"]'), 1);
    assert.equal(querySearchCorpusNative(cid, 'dune', 5)!.length, 0);
    assert.equal(querySearchCorpusNative(cid, 'fresh', 5)!.length, 1);

    assert.equal(loadSearchCorpusNative(cid, ''), 0);
    assert.equal(loadSearchCorpusNative(cid, 'not-json'), 0);
    assert.deepEqual(querySearchCorpusNative(cid, 'fresh', 5), []);

    assert.equal(clearSearchCorpusNative(cid), true);
    assert.equal(clearSearchCorpusNative(cid), false);
  } finally {
    clearSearchCorpusNative(cid);
    clearSearchCorpusNative(objCid);
  }
});

test('v3.2 Randomized Rust-vs-JS parity fuzz suite (scales cleanly to 50,000+ cases at EASYPLAY_FUZZ_SCALE=50)', () => {
  const addon = getNativeAddon();
  const scale = Math.max(1, Math.min(50, Number(process.env.EASYPLAY_FUZZ_SCALE ?? 1) || 1));
  const cases = 120 * scale; // 9 ops/iter => 1,080 cases locally, 54,000 cases at EASYPLAY_FUZZ_SCALE=50

  let seed = 0x51a7f319;
  const rand = (): number => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
  const pick = <T,>(arr: readonly T[]): T => arr[Math.floor(rand() * arr.length)]!;

  const words = ['Dune', '2160p', '1080p', '720p', 'HEVC', 'AV1', 'HDR10+', 'DV', 'Atmos', 'REMUX', 'BluRay', 'WEB-DL', 'Hindi', 'English', 'Japanese', '⚡', '64.5 GB', '420 MB', 'München', '東京', 'café'];
  const exts = ['.m3u8', '.mpd', '.ts', '.mp4', '.mkv'];
  const iptvGroups = ['Sports', 'Sports;Live', 'News', 'News;World', 'Movies;4K', 'Documentary', 'Anime;Kids'];
  const iptvGroupQueries = ['', 'Sports', 'Live', 'News', 'World', '4K', 'Movies', 'Documentary', 'MissingGroup'];
  const iptvLangs = ['English', 'Spanish', 'Hindi', 'German', 'Japanese', 'English;French'];
  const iptvLangQueries = ['', 'English', 'Spanish', 'Hindi', 'German', 'French', 'Japanese'];
  const iptvCountries = ['US', 'UK', 'IN', 'DE', 'JP', 'FR'];
  const iptvCountryQueries = ['', 'US', 'UK', 'IN', 'DE', 'JP', 'ZZ'];
  const corpusWords = ['Dune', 'Matrix', 'Batman', 'Interstellar', 'Breaking', 'Bad', 'Galaxy', 'Cinema', 'Chronicles', '4K', 'HDR', 'IMAX', 'Reloaded', 'Part', 'Two', 'München', '東京', 'Café'];

  // >= 256 items so Rust activates both inverted facet/bigram indexes AND bitmask fallback paths
  const fuzzIptvChannels: FuzzIptvChannel[] = Array.from({ length: 320 }, (_, idx) => ({
    name: `${pick(corpusWords)} ${pick(['HD', '4K', 'UHD', 'Live', 'Plus'])} Channel ${idx} ${idx % 17 === 0 ? 'München' : ''}`.trim(),
    group: pick(iptvGroups),
    language: pick(iptvLangs),
    country: pick(iptvCountries)
  }));
  const fuzzCorpusItems: string[] = Array.from({ length: 320 }, (_, idx) =>
    `${pick(corpusWords)} ${pick(corpusWords)} ${idx % 5 === 0 ? `(${1990 + (idx % 36)})` : pick(['4K', 'HDR', 'Remux', 'Director Cut'])} #${idx}`
  );

  const fuzzIptvPid = 'v32-fuzz-iptv-arena';
  const fuzzCorpusId = 'v32-fuzz-search-corpus';
  if (addon?.loadIptvChannelsNative) {
    assert.equal(addon.loadIptvChannelsNative(fuzzIptvPid, JSON.stringify(fuzzIptvChannels)), fuzzIptvChannels.length);
  }
  if (addon?.loadSearchCorpusNative) {
    assert.equal(addon.loadSearchCorpusNative(fuzzCorpusId, JSON.stringify(fuzzCorpusItems)), fuzzCorpusItems.length);
  }

  let totalCases = 0;
  try {
    for (let i = 0; i < cases; i++) {
      // 1. HLS rewrite parity
      const segName = `seg_${i}_${pick(['a', 'b', 'c'])}${pick(exts)}?k=${i}&v=${i % 5}`;
      const hls = `#EXTM3U\n#EXT-X-MAP:URI="init_${i}.mp4"\n#EXTINF:4.0,\n${segName}\n#EXT-X-ENDLIST\n`;
      assert.equal(
        rewriteM3u8(hls, 'https://cdn.fuzz.test/hls/master.m3u8', 'UA', 'https://ref.test/', '', '', 'c=1'),
        rewriteM3u8Js(hls, 'https://cdn.fuzz.test/hls/master.m3u8', 'UA', 'https://ref.test/', '', '', 'c=1')
      );
      totalCases += 1;

      // 2. MPD rewrite parity
      const mpd = `<MPD><BaseURL>https://cdn.fuzz.test/d${i}/</BaseURL><SegmentTemplate initialization="init_$RepresentationID$.mp4" media="c_${i}_$Number$.m4s?a=1&amp;b=2" /></MPD>`;
      assert.equal(
        rewriteMpd(mpd, 'https://cdn.fuzz.test/dash/m.mpd', 'UA', 'https://ref.test/'),
        rewriteMpdJs(mpd, 'https://cdn.fuzz.test/dash/m.mpd', 'UA', 'https://ref.test/')
      );
      totalCases += 1;

      // 3. SRT -> VTT & VTT parse parity
      const sec = i % 50;
      const srt = `${i + 1}\r\n00:00:${String(sec).padStart(2, '0')},100 --> 00:00:${String(sec + 2).padStart(2, '0')},400\r\n${pick(words)} ${pick(words)}\r\n`;
      const vttJs = srtToVtt(srt);
      if (addon?.srtToVttNative) assert.equal(addon.srtToVttNative(srt), vttJs);
      totalCases += 1;
      const cuesJs = parseVttCuesJs(vttJs);
      assert.deepEqual(parseVttCues(vttJs), cuesJs);
      totalCases += 1;

      // 4. ASS -> VTT parity
      const ass = `[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:${String(sec).padStart(2, '0')}.10,0:00:${String(sec + 2).padStart(2, '0')}.40,Default,,0,0,0,,{\\i1}${pick(words)}\\N${pick(words)}{\\i0}\n`;
      if (addon?.assToVttNative) assert.equal(addon.assToVttNative(ass), assToVtt(ass));
      totalCases += 1;

      // 5. StreamMeta parity
      const sName = `${pick(['[RD+]', 'Comet', 'MediaFusion'])} ${pick(words)}`;
      const sTitle = `${pick(words)}.${pick(words)}.${pick(words)}.${pick(words)} ${pick(words)}`;
      if (addon?.parseStreamMetaNative) {
        assert.deepEqual(addon.parseStreamMetaNative(sName, sTitle, `https://cdn.fuzz.test/${segName}`), parseStreamMeta(sName, sTitle, `https://cdn.fuzz.test/${segName}`));
      }
      totalCases += 1;

      // 6. M3U parity
      const m3u = `#EXTM3U\n#EXTINF:-1 tvg-id="id${i}" group-title="${pick(['Sports', 'News', 'Movies'])}",${pick(words)} CH ${i}\nhttps://iptv.fuzz.test/${i}.m3u8\n`;
      if (addon?.parseM3uNative) {
        const natM = addon.parseM3uNative(m3u);
        const jsM = parseM3U(m3u);
        assert.equal(natM.length, jsM.length);
        assert.equal(natM[0]?.name, jsM[0]?.name);
        assert.equal(natM[0]?.url, jsM[0]?.url);
      }
      totalCases += 1;

      // 7. IPTV inverted facet + bigram query parity
      const qCh = pick(['', '4k', 'hd', 'dune', 'matrix live', 'münchen', 'channel', '東京', 'zznope']);
      const gCh = pick(iptvGroupQueries);
      const lCh = pick(iptvLangQueries);
      const cCh = pick(iptvCountryQueries);
      const offCh = pick([0, 1, 5, 25]);
      const limCh = pick([0, 5, 20, 50]);
      const expectedIptv = queryIptvChannelsJs(fuzzIptvChannels, qCh, gCh, lCh, cCh, offCh, limCh);
      if (addon?.queryIptvChannelsNative) {
        const natIptv = addon.queryIptvChannelsNative(fuzzIptvPid, qCh, gCh, lCh, cCh, offCh, limCh);
        assert.equal(natIptv.total, expectedIptv.total, `IPTV fuzz total mismatch at iter ${i}`);
        assert.deepEqual(natIptv.indices, expectedIptv.indices, `IPTV fuzz indices mismatch at iter ${i}`);
      }
      totalCases += 1;

      // 8. Off-heap SearchCorpus query parity (bigram + bitmask subsequence recall vs pure-JS)
      const qCorpus =
        i % 5 === 0
          ? `${pick(corpusWords)} ${pick(corpusWords)}`
          : i % 7 === 0
            ? pick(['dne', 'mtrx', 'btmn', 'brk', 'glxy', 'münchen', '東京', 'café'])
            : pick(corpusWords);
      const limCorpus = pick([0, 1, 5, 15, 30]);
      const expectedCorpus = fuzzyScoreBatchJs(qCorpus, fuzzCorpusItems, limCorpus);
      if (addon?.querySearchCorpusNative) {
        const natCorpus = addon.querySearchCorpusNative(fuzzCorpusId, qCorpus, limCorpus);
        assertFuzzyMatchesEqual(natCorpus, expectedCorpus, `SearchCorpus fuzz iter ${i} q=${qCorpus}`);
        if (i % 10 === 0 && addon.fuzzyScoreBatchNative) {
          assertFuzzyMatchesEqual(natCorpus, addon.fuzzyScoreBatchNative(qCorpus, fuzzCorpusItems, limCorpus), `SearchCorpus vs batch iter ${i}`);
        }
      }
      totalCases += 1;
    }
    assert.ok(totalCases >= 1000 * scale, `expected >= ${1000 * scale} fuzz cases, ran ${totalCases}`);
  } finally {
    addon?.clearIptvChannelsNative?.(fuzzIptvPid);
    addon?.clearSearchCorpusNative?.(fuzzCorpusId);
  }
});

test('Op #33 probeManifestNative wrapper degrades cleanly when unloaded and matches manifest probes when loaded', () => {
  const master = '#EXTM3U\n#EXT-X-STREAM-INF:AVERAGE-BANDWIDTH=6100000,CODECS="hvc1.1.6.L153.B0",RESOLUTION=3840x1600\n4k/index.m3u8\n';
  const res = probeManifestNative(master, 'https://cdn.example/v/master.m3u8');
  if (!isNativeLoaded()) {
    assert.equal(res, null);
    return;
  }
  assert.ok(res !== null);
  assert.equal(res.kind, 'hls');
  assert.equal(res.isMaster, true);
  assert.equal(res.maxHeight, 2160);
  assert.equal(res.maxWidth, 3840);
  assert.equal(res.bandwidth, 6_100_000);
  assert.equal(res.bestVariantUrl, 'https://cdn.example/v/4k/index.m3u8');
});
