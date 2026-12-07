import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { deflateSync } from 'node:zlib';
import { getNativeAddon, getNativeAddonPath, isNativeLoaded } from '../src/native';
import { unpackPngTs, unpackPngTsJs } from '../src/unpng';
import { estimateOffset, estimateOffsetJs, type Cue } from '../src/subsync';
import { rewriteM3u8, rewriteM3u8Js } from '../src/proxy';
import { Blocklist } from '../src/hagezi';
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
