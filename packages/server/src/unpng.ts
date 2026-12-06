import { inflateSync } from 'node:zlib';
import { getNativeAddon } from './native';
export { isImageStreamUrl } from '@easyplay/core';

/** Unpack MPEG-TS streams hidden in PNG iTXt notes or 8-bit non-interlaced pixel scanlines. */
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const TS_PKT = 188;
const TS_SYNC = 0x47;
const BPP: Record<number, number> = { 0: 1, 2: 3, 4: 2, 6: 4 };
export const UNPNG_MAX_BYTES = 64 * 1024 * 1024;

export function isPngBytes(buf: Buffer): boolean {
  return buf.length >= PNG_SIG.length && buf.subarray(0, PNG_SIG.length).equals(PNG_SIG);
}

function findTsSync(buf: Buffer): number {
  for (let i = 0, limit = buf.length - TS_PKT * 2; i < limit; i++) {
    if (buf[i] === TS_SYNC && buf[i + TS_PKT] === TS_SYNC && buf[i + TS_PKT * 2] === TS_SYNC) return i;
  }
  for (let i = 0, limit = buf.length - TS_PKT; i < limit; i++) {
    if (buf[i] === TS_SYNC && buf[i + TS_PKT] === TS_SYNC) return i;
  }
  return -1;
}

function trimTs(buf: Buffer): Buffer | null {
  const start = findTsSync(buf);
  if (start < 0) return null;
  let end = buf.length - ((buf.length - start) % TS_PKT);
  while (end - TS_PKT >= start && buf[end - TS_PKT] !== TS_SYNC) end -= TS_PKT;
  return end > start ? buf.subarray(start, end) : null;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

function unfilterScanlines(raw: Buffer, width: number, height: number, bpp: number): Buffer | null {
  const stride = width * bpp;
  const rowSize = stride + 1;
  if (raw.length < height * rowSize) return null;
  const pix = Buffer.allocUnsafe(height * stride);
  for (let y = 0; y < height; y++) {
    const src = y * rowSize;
    const dst = y * stride;
    const filter = raw[src];
    if (filter > 4) return null;
    for (let x = 0; x < stride; x++) {
      const f = raw[src + 1 + x];
      const a = x >= bpp ? pix[dst + x - bpp] : 0;
      const b = y > 0 ? pix[dst - stride + x] : 0;
      const c = x >= bpp && y > 0 ? pix[dst - stride + x - bpp] : 0;
      pix[dst + x] =
        filter === 0 ? f :
        filter === 1 ? (f + a) & 0xff :
        filter === 2 ? (f + b) & 0xff :
        filter === 3 ? (f + ((a + b) >> 1)) & 0xff :
        (f + paeth(a, b, c)) & 0xff;
    }
  }
  return pix;
}

function parseItxt(data: Buffer): [string, string] | null {
  const kwEnd = data.indexOf(0);
  if (kwEnd <= 0 || kwEnd + 3 > data.length) return null;
  const langEnd = data.indexOf(0, kwEnd + 3);
  const transEnd = langEnd >= 0 ? data.indexOf(0, langEnd + 1) : -1;
  if (transEnd < 0) return null;
  const textBytes = data.subarray(transEnd + 1);
  try {
    const decoded = data[kwEnd + 1] === 1 ? inflateSync(textBytes, { maxOutputLength: UNPNG_MAX_BYTES }) : textBytes;
    return [data.subarray(0, kwEnd).toString('latin1'), decoded.toString('utf8')];
  } catch {
    return null;
  }
}

export function unpackPngTsJs(buf: Buffer): Buffer | null {
  if (!isPngBytes(buf) || buf.length > UNPNG_MAX_BYTES) return null;
  let width = 0, height = 0, bitDepth = 0, colorType = -1, interlace = -1;
  const idats: Buffer[] = [];
  const itxt: Array<[string, string]> = [];

  for (let pos = PNG_SIG.length; pos + 12 <= buf.length; ) {
    const len = buf.readUInt32BE(pos);
    const type = buf.subarray(pos + 4, pos + 8).toString('latin1');
    const dataEnd = pos + 8 + len;
    if (dataEnd + 4 > buf.length) break;
    const data = buf.subarray(pos + 8, dataEnd);
    if (type === 'IHDR' && len >= 13) {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === 'IDAT') {
      idats.push(data);
    } else if (type === 'iTXt') {
      const entry = parseItxt(data);
      if (entry) itxt.push(entry);
    } else if (type === 'IEND') {
      break;
    }
    pos = dataEnd + 4;
  }

  if (itxt.length) {
    itxt.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    const b64 = itxt.map((e) => e[1]).join('').replace(/\s+/g, '');
    if (b64.length >= 4) {
      try {
        const ts = trimTs(Buffer.from(b64, 'base64'));
        if (ts) return ts;
      } catch { /* fall through to pixel path */ }
    }
  }

  const bpp = BPP[colorType] ?? 0;
  if (width > 0 && height > 0 && bitDepth === 8 && interlace === 0 && bpp > 0 && idats.length) {
    const expected = height * (width * bpp + 1);
    if (!Number.isSafeInteger(expected) || expected <= 0 || expected > UNPNG_MAX_BYTES) return null;
    try {
      const inflated = inflateSync(Buffer.concat(idats), { maxOutputLength: UNPNG_MAX_BYTES });
      const pix = unfilterScanlines(inflated, width, height, bpp);
      if (pix) return trimTs(pix);
    } catch {
      return null;
    }
  }
  return null;
}

export function unpackPngTs(buf: Buffer): Buffer | null {
  const native = getNativeAddon();
  if (native && Buffer.isBuffer(buf)) {
    return native.unpackPngTs(buf);
  }
  return unpackPngTsJs(buf);
}
