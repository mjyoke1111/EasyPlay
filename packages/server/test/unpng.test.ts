import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { deflateSync } from 'node:zlib';
import { Agent } from 'undici';
import { createLogger } from '../src/util';
import { unpackPngTs, isPngBytes, findTsSyncOffset, isIsoBmffBytes } from '../src/unpng';
import { proxyHandler } from '../src/proxy';

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let b = 0; b < 8; b++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 4, 'latin1');
  const crcInput = Buffer.concat([head.subarray(4), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([head, data, crc]);
}

function buildPng(opts: {
  width: number;
  height: number;
  colorType: number;
  scanlines: Buffer;
  itxt?: Array<{ keyword: string; text: string; compressed?: boolean }>;
}): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(opts.width, 0);
  ihdr.writeUInt32BE(opts.height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = opts.colorType;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0; // non-interlaced

  const chunks: Buffer[] = [PNG_SIG, pngChunk('IHDR', ihdr)];
  for (const item of opts.itxt ?? []) {
    const kw = Buffer.from(item.keyword, 'latin1');
    const raw = Buffer.from(item.text, 'utf8');
    const body = item.compressed ? deflateSync(raw) : raw;
    chunks.push(
      pngChunk(
        'iTXt',
        Buffer.concat([kw, Buffer.from([0, item.compressed ? 1 : 0, 0, 0, 0]), body])
      )
    );
  }
  chunks.push(pngChunk('IDAT', deflateSync(opts.scanlines)));
  chunks.push(pngChunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(chunks);
}

function makeTsPayload(packets = 4): Buffer {
  const buf = Buffer.alloc(packets * 188, 0xff);
  for (let p = 0; p < packets; p++) {
    const off = p * 188;
    buf[off] = 0x47;
    buf[off + 1] = 0x40;
    buf[off + 2] = (p + 1) & 0xff;
    buf[off + 3] = 0x10 | (p & 0x0f);
  }
  return buf;
}

function encodeScanlinesFilterMix(pix: Buffer, width: number, height: number, bpp: number): Buffer {
  const stride = width * bpp;
  const out = Buffer.alloc(height * (stride + 1));
  const paeth = (a: number, b: number, c: number): number => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };
  for (let y = 0; y < height; y++) {
    const filter = y % 5; // exercise all PNG filters 0..4
    const rowOff = y * (stride + 1);
    const srcOff = y * stride;
    out[rowOff] = filter;
    for (let x = 0; x < stride; x++) {
      const cur = pix[srcOff + x];
      const a = x >= bpp ? pix[srcOff + x - bpp] : 0;
      const b = y > 0 ? pix[srcOff - stride + x] : 0;
      const c = x >= bpp && y > 0 ? pix[srcOff - stride + x - bpp] : 0;
      let pred = 0;
      if (filter === 1) pred = a;
      else if (filter === 2) pred = b;
      else if (filter === 3) pred = (a + b) >> 1;
      else if (filter === 4) pred = paeth(a, b, c);
      out[rowOff + 1 + x] = (cur - pred) & 0xff;
    }
  }
  return out;
}

test('unpackPngTs extracts MPEG-TS from sorted compressed/plain iTXt chunks', () => {
  const ts = makeTsPayload(4);
  const b64 = ts.toString('base64');
  const half = Math.floor(b64.length / 2);
  const scan = Buffer.from([0, 10, 20, 30, 40]); // 1x1 RGBA dummy image
  const png = buildPng({
    width: 1,
    height: 1,
    colorType: 6,
    scanlines: scan,
    itxt: [
      { keyword: 'z_part2', text: ` ${b64.slice(half)}\n`, compressed: true },
      { keyword: 'a_part1', text: b64.slice(0, half), compressed: false }
    ]
  });
  assert.equal(isPngBytes(png), true);
  const unpacked = unpackPngTs(png);
  assert.ok(unpacked);
  assert.equal(unpacked.equals(ts), true);
});

test('unpackPngTs extracts and trims MPEG-TS from filtered 8-bit RGB pixel scanlines', () => {
  const ts = makeTsPayload(4);
  const lead = Buffer.from([0x11, 0x22, 0x33, 0x44, 0x55]);
  const bpp = 3;
  const width = 16;
  const stride = width * bpp;
  const height = Math.ceil((lead.length + ts.length + 12) / stride);
  const pix = Buffer.alloc(height * stride, 0xaa);
  lead.copy(pix, 0);
  ts.copy(pix, lead.length);

  const scanlines = encodeScanlinesFilterMix(pix, width, height, bpp);
  const png = buildPng({ width, height, colorType: 2, scanlines });
  const unpacked = unpackPngTs(png);
  assert.ok(unpacked);
  assert.equal(unpacked.equals(ts), true);
});

test('unpackPngTs returns null for ordinary PNG images', () => {
  const png = buildPng({
    width: 2,
    height: 2,
    colorType: 6,
    scanlines: Buffer.alloc(2 * (2 * 4 + 1), 0)
  });
  assert.equal(unpackPngTs(png), null);
});

test('proxy rewrites m3u8 segments and unpacks PNG-TS to video/mp2t with Range support', async () => {
  const ts = makeTsPayload(4);
  const bpp = 4;
  const width = 16;
  const height = Math.ceil(ts.length / (width * bpp));
  const pix = Buffer.alloc(height * width * bpp, 0);
  ts.copy(pix, 0);
  const png = buildPng({
    width,
    height,
    colorType: 6,
    scanlines: encodeScanlinesFilterMix(pix, width, height, bpp)
  });

  const up = http.createServer((req, res) => {
    if (req.url === '/live.m3u8') {
      res.setHeader('content-type', 'application/vnd.apple.mpegurl');
      res.end('#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2.0,\nhttp://127.0.0.1:' + upPort + '/seg/frame.png\n#EXT-X-ENDLIST\n');
      return;
    }
    if (req.url === '/seg/frame.png') {
      res.setHeader('content-type', 'image/png');
      res.end(png);
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => up.listen(0, '127.0.0.1', resolve));
  const upPort = (up.address() as { port: number }).port;

  const app = express();
  const dispatcher = new Agent();
  app.get('/api/proxy', proxyHandler(createLogger('proxy-test'), () => dispatcher));
  const proxySrv = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => proxySrv.once('listening', resolve));
  const pPort = (proxySrv.address() as { port: number }).port;

  try {
    const m3uRes = await fetch(`http://127.0.0.1:${pPort}/api/proxy?url=${encodeURIComponent(`http://127.0.0.1:${upPort}/live.m3u8`)}`);
    assert.equal(m3uRes.status, 200);
    const playlist = await m3uRes.text();
    assert.match(playlist, /\/api\/proxy\?url=http%3A%2F%2F127\.0\.0\.1%3A\d+%2Fseg%2Fframe\.png/);

    const segPath = playlist.split('\n').find((l) => l.startsWith('/api/proxy?'))!;
    const segRes = await fetch(`http://127.0.0.1:${pPort}${segPath}`);
    assert.equal(segRes.status, 200);
    assert.equal(segRes.headers.get('content-type'), 'video/mp2t');
    const got = Buffer.from(await segRes.arrayBuffer());
    assert.equal(got.equals(ts), true);

    const rangeRes = await fetch(`http://127.0.0.1:${pPort}${segPath}`, {
      headers: { range: 'bytes=0-187' }
    });
    assert.equal(rangeRes.status, 206);
    assert.equal(rangeRes.headers.get('content-range'), `bytes 0-187/${ts.length}`);
    const slice = Buffer.from(await rangeRes.arrayBuffer());
    assert.equal(slice.equals(ts.subarray(0, 188)), true);
  } finally {
    proxySrv.close();
    up.close();
  }
});

test('findTsSyncOffset trims JPEG/junk prefixes before MPEG-TS and leaves clean or fMP4 payloads alone', () => {
  const junk = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x47, 0x01]);
  const ts = Buffer.alloc(188 * 4);
  for (let p = 0; p < 4; p++) ts[p * 188] = 0x47;
  assert.equal(findTsSyncOffset(Buffer.concat([junk, ts])), junk.length);
  assert.equal(findTsSyncOffset(ts), 0);
  assert.equal(findTsSyncOffset(Buffer.from('<html>blocked</html>')), -1);
  const fmp4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('styp'), Buffer.alloc(16)]);
  assert.equal(isIsoBmffBytes(fmp4), true);
  assert.equal(isIsoBmffBytes(ts), false);
});
