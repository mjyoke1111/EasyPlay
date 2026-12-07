import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { deflateSync } from 'node:zlib';
import { getNativeAddon, getNativeAddonPath, getNativeOps, isNativeLoaded } from '../src/native';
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

test('getNativeOps exposes all 19 v3.0.0 Rust N-API exports when native binary is loaded', () => {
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
    'epgNowNextNative',
    'epgSearchNative',
    'epgTotalCountNative',
    'epgWindowNative',
    'estimateOffset',
    'estimateOffsetAdvanced',
    'extractMediaUrlsNative',
    'fuzzyScoreBatchNative',
    'isHostBlockedNative',
    'loadBlocklistNative',
    'loadEpgXmltvNative',
    'loadIptvChannelsNative',
    'parseM3uNative',
    'parseStreamMetaNative',
    'parseVttNative',
    'queryIptvChannelsNative',
    'rewriteM3u8Native',
    'rewriteMpdNative',
    'srtToVttNative',
    'unpackPngTs'
  ];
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

test('v3.1 Randomized Rust-vs-JS parity fuzz suite (scales with EASYPLAY_FUZZ_SCALE)', () => {
  const addon = getNativeAddon();
  const scale = Math.max(1, Math.min(50, Number(process.env.EASYPLAY_FUZZ_SCALE ?? 1) || 1));
  const cases = 100 * scale; // 100 per op locally (~1,000 total), 2,000 per op on Colab (20,000 total!)

  let seed = 0x51a7f319;
  const rand = (): number => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
  const pick = <T,>(arr: readonly T[]): T => arr[Math.floor(rand() * arr.length)]!;

  const words = ['Dune', '2160p', '1080p', '720p', 'HEVC', 'AV1', 'HDR10+', 'DV', 'Atmos', 'REMUX', 'BluRay', 'WEB-DL', 'Hindi', 'English', 'Japanese', '⚡', '64.5 GB', '420 MB', 'München', '東京', 'café'];
  const exts = ['.m3u8', '.mpd', '.ts', '.mp4', '.mkv'];

  for (let i = 0; i < cases; i++) {
    // 1. HLS rewrite parity
    const segName = `seg_${i}_${pick(['a', 'b', 'c'])}${pick(exts)}?k=${i}&v=${i % 5}`;
    const hls = `#EXTM3U\n#EXT-X-MAP:URI="init_${i}.mp4"\n#EXTINF:4.0,\n${segName}\n#EXT-X-ENDLIST\n`;
    assert.equal(
      rewriteM3u8(hls, 'https://cdn.fuzz.test/hls/master.m3u8', 'UA', 'https://ref.test/', '', '', 'c=1'),
      rewriteM3u8Js(hls, 'https://cdn.fuzz.test/hls/master.m3u8', 'UA', 'https://ref.test/', '', '', 'c=1')
    );

    // 2. MPD rewrite parity
    const mpd = `<MPD><BaseURL>https://cdn.fuzz.test/d${i}/</BaseURL><SegmentTemplate initialization="init_$RepresentationID$.mp4" media="c_${i}_$Number$.m4s?a=1&amp;b=2" /></MPD>`;
    assert.equal(
      rewriteMpd(mpd, 'https://cdn.fuzz.test/dash/m.mpd', 'UA', 'https://ref.test/'),
      rewriteMpdJs(mpd, 'https://cdn.fuzz.test/dash/m.mpd', 'UA', 'https://ref.test/')
    );

    // 3. SRT -> VTT & VTT parse parity
    const sec = i % 50;
    const srt = `${i + 1}\r\n00:00:${String(sec).padStart(2, '0')},100 --> 00:00:${String(sec + 2).padStart(2, '0')},400\r\n${pick(words)} ${pick(words)}\r\n`;
    const vttJs = srtToVtt(srt);
    if (addon?.srtToVttNative) assert.equal(addon.srtToVttNative(srt), vttJs);
    const cuesJs = parseVttCuesJs(vttJs);
    assert.deepEqual(parseVttCues(vttJs), cuesJs);

    // 4. ASS -> VTT parity
    const ass = `[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:${String(sec).padStart(2, '0')}.10,0:00:${String(sec + 2).padStart(2, '0')}.40,Default,,0,0,0,,{\\i1}${pick(words)}\\N${pick(words)}{\\i0}\n`;
    if (addon?.assToVttNative) assert.equal(addon.assToVttNative(ass), assToVtt(ass));

    // 5. StreamMeta parity
    const sName = `${pick(['[RD+]', 'Comet', 'MediaFusion'])} ${pick(words)}`;
    const sTitle = `${pick(words)}.${pick(words)}.${pick(words)}.${pick(words)} ${pick(words)}`;
    if (addon?.parseStreamMetaNative) {
      assert.deepEqual(addon.parseStreamMetaNative(sName, sTitle, `https://cdn.fuzz.test/${segName}`), parseStreamMeta(sName, sTitle, `https://cdn.fuzz.test/${segName}`));
    }

    // 6. M3U parity
    const m3u = `#EXTM3U\n#EXTINF:-1 tvg-id="id${i}" group-title="${pick(['Sports', 'News', 'Movies'])}",${pick(words)} CH ${i}\nhttps://iptv.fuzz.test/${i}.m3u8\n`;
    if (addon?.parseM3uNative) {
      const natM = addon.parseM3uNative(m3u);
      const jsM = parseM3U(m3u);
      assert.equal(natM.length, jsM.length);
      assert.equal(natM[0]?.name, jsM[0]?.name);
      assert.equal(natM[0]?.url, jsM[0]?.url);
    }
  }
});
