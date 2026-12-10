import { inflateSync } from 'node:zlib';
import { getNativeAddon } from './native';
export { isImageStreamUrl } from '@easyplay/core';

/** Unpack MPEG-TS streams hidden in PNG iTXt notes or 8-bit non-interlaced pixel scanlines. */
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const TS_PKT = 188;
const TS_SYNC = 0x47;
const BPP: Record<number, number> = { 0: 1, 2: 3, 4: 2, 6: 4 };
export const UNPNG_MAX_BYTES = 64 * 1024 * 1024;
export const UNPNG_MAX_INFLATED_BYTES = 32 * 1024 * 1024;
export const UNPNG_MAX_COMPRESSED_ITXT = 64;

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

function parseItxt(
  data: Buffer,
  remainingBytes: number
): { entry: [string, string]; bytes: number; compressed: boolean } | null {
  const kwEnd = data.indexOf(0);
  if (kwEnd <= 0 || kwEnd + 3 > data.length) return null;
  const langEnd = data.indexOf(0, kwEnd + 3);
  const transEnd = langEnd >= 0 ? data.indexOf(0, langEnd + 1) : -1;
  if (transEnd < 0) return null;
  const textBytes = data.subarray(transEnd + 1);
  const compressed = data[kwEnd + 1] === 1;
  if (remainingBytes <= 0) return null;
  try {
    if (!compressed) {
      if (textBytes.length > remainingBytes) return null;
      return {
        entry: [data.subarray(0, kwEnd).toString('latin1'), textBytes.toString('utf8')],
        bytes: textBytes.length,
        compressed: false
      };
    }
    const decoded = inflateSync(textBytes, { maxOutputLength: remainingBytes });
    return {
      entry: [data.subarray(0, kwEnd).toString('latin1'), decoded.toString('utf8')],
      bytes: decoded.length,
      compressed: true
    };
  } catch {
    return null;
  }
}

function countCompressedItxtChunks(buf: Buffer): number {
  let count = 0;
  for (let pos = PNG_SIG.length; pos + 12 <= buf.length; ) {
    const len = buf.readUInt32BE(pos);
    const type = buf.subarray(pos + 4, pos + 8).toString('latin1');
    const dataEnd = pos + 8 + len;
    if (dataEnd + 4 > buf.length) break;
    if (type === 'iTXt') {
      const data = buf.subarray(pos + 8, dataEnd);
      const kwEnd = data.indexOf(0);
      if (kwEnd > 0 && kwEnd + 1 < data.length && data[kwEnd + 1] === 1) {
        count += 1;
        if (count > UNPNG_MAX_COMPRESSED_ITXT) return count;
      }
    } else if (type === 'IEND') {
      break;
    }
    pos = dataEnd + 4;
  }
  return count;
}

export function unpackPngTsJs(buf: Buffer): Buffer | null {
  if (!isPngBytes(buf) || buf.length > UNPNG_MAX_BYTES) return null;
  let width = 0, height = 0, bitDepth = 0, colorType = -1, interlace = -1;
  const idats: Buffer[] = [];
  const itxt: Array<[string, string]> = [];
  let totalInflated = 0;
  let compressedItxtCount = 0;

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
      const kwEnd = data.indexOf(0);
      const isComp = kwEnd > 0 && kwEnd + 1 < data.length && data[kwEnd + 1] === 1;
      if (isComp) {
        compressedItxtCount += 1;
        if (compressedItxtCount > UNPNG_MAX_COMPRESSED_ITXT) return null;
      }
      const remaining = UNPNG_MAX_INFLATED_BYTES - totalInflated;
      if (remaining <= 0) return null;
      const parsed = parseItxt(data, remaining);
      if (!parsed) {
        if (isComp) return null;
      } else {
        totalInflated += parsed.bytes;
        if (totalInflated > UNPNG_MAX_INFLATED_BYTES) return null;
        itxt.push(parsed.entry);
      }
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
    const remaining = UNPNG_MAX_INFLATED_BYTES - totalInflated;
    const expected = height * (width * bpp + 1);
    if (!Number.isSafeInteger(expected) || expected <= 0 || expected > remaining) return null;
    try {
      const inflated = inflateSync(Buffer.concat(idats), { maxOutputLength: remaining });
      const pix = unfilterScanlines(inflated, width, height, bpp);
      if (pix) return trimTs(pix);
    } catch {
      return null;
    }
  }
  return null;
}

export function unpackPngTs(buf: Buffer): Buffer | null {
  if (!Buffer.isBuffer(buf) || !isPngBytes(buf) || buf.length > UNPNG_MAX_BYTES) return null;
  const compItxt = countCompressedItxtChunks(buf);
  if (compItxt > UNPNG_MAX_COMPRESSED_ITXT) return null;
  // Route multi-iTXt PNGs through JS cumulative inflation budget guard (H5)
  if (compItxt > 1) return unpackPngTsJs(buf);
  const native = getNativeAddon();
  if (native) {
    return native.unpackPngTs(buf);
  }
  return unpackPngTsJs(buf);
}

/** Bytes scanned for an MPEG-TS sync when a segment carries a fake/junk prefix. */
export const TS_SYNC_SCAN_BYTES = 256 * 1024;

/**
 * Offset of the first MPEG-TS packet boundary (0x47 every 188 bytes, 3+ packets or through the
 * end of the buffer), or -1. Recovers segments disguised behind JPEG/GIF/BMP headers or padding.
 */
export function findTsSyncOffset(buf: Buffer, maxScan = TS_SYNC_SCAN_BYTES): number {
  const limit = Math.min(buf.length, Math.max(0, maxScan));
  for (let i = 0; i < limit; i++) {
    if (buf[i] !== 0x47) continue;
    let packets = 0;
    let j = i;
    while (j < buf.length && buf[j] === 0x47 && packets < 4) { packets++; j += 188; }
    if (packets >= 3 || (packets >= 1 && j >= buf.length && buf.length - i >= 188)) return i;
  }
  return -1;
}

/** True when the leading bytes are an ISO-BMFF box (fMP4 segment) that must never be trimmed. */
export function isIsoBmffBytes(buf: Buffer): boolean {
  if (buf.length < 8) return false;
  const box = buf.toString('latin1', 4, 8);
  return box === 'ftyp' || box === 'styp' || box === 'moof' || box === 'moov' || box === 'sidx' || box === 'emsg';
}
