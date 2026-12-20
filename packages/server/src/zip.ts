import * as zlib from 'node:zlib';
import { pickBestSubtitleEntry } from '@easyplay/core';

/** Minimal Central-Directory ZIP reader for subtitle archives with bomb guards. */
export interface ZipEntry {
  name: string;
  data: Buffer;
}

const EOCD = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;
const SUB_RE = /\.(srt|vtt|ass|ssa|sub|ttml|dfxp)$/i;
const VTT_RE = /\.vtt$/i;
const SRT_RE = /\.srt$/i;
export const ZIP_MAX_ENTRY_BYTES = 4 * 1024 * 1024;
export const ZIP_MAX_TOTAL_BYTES = 16 * 1024 * 1024;
export const ZIP_MAX_ENTRY_ATTEMPTS = 16;
const ASYNC_INFLATE_THRESHOLD = 64 * 1024;

interface ZipHeader {
  name: string;
  method: number;
  start: number;
  compSize: number;
}

function scanSubtitleHeaders(buf: Buffer): ZipHeader[] {
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0 && i > buf.length - 66_000; i--) {
    if (buf.readUInt32LE(i) === EOCD) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('not a zip file');
  const count = buf.readUInt16LE(eocd + 10);
  let ptr = buf.readUInt32LE(eocd + 16);

  const headers: ZipHeader[] = [];
  for (let n = 0; n < count; n++) {
    if (ptr + 46 > buf.length || buf.readUInt32LE(ptr) !== CENTRAL) break;
    const method = buf.readUInt16LE(ptr + 10);
    const compSize = buf.readUInt32LE(ptr + 20);
    const uncompSize = buf.readUInt32LE(ptr + 24);
    const nameLen = buf.readUInt16LE(ptr + 28);
    const extraLen = buf.readUInt16LE(ptr + 30);
    const commentLen = buf.readUInt16LE(ptr + 32);
    const localOff = buf.readUInt32LE(ptr + 42);
    const nextPtr = ptr + 46 + nameLen + extraLen + commentLen;
    if (nextPtr > buf.length) break;
    const name = buf.subarray(ptr + 46, ptr + 46 + nameLen).toString('utf8');
    ptr = nextPtr;

    if (!SUB_RE.test(name) || (method !== 0 && method !== 8) || uncompSize > ZIP_MAX_ENTRY_BYTES) continue;
    if (localOff + 30 > buf.length || buf.readUInt32LE(localOff) !== LOCAL) continue;
    const start = localOff + 30 + buf.readUInt16LE(localOff + 26) + buf.readUInt16LE(localOff + 28);
    if (start > buf.length || compSize > buf.length - start) continue;
    if (method === 0 && compSize > ZIP_MAX_ENTRY_BYTES) continue;
    headers.push({ name, method, start, compSize });
  }
  return headers;
}

function inflateHeader(buf: Buffer, h: ZipHeader, maxOutputLength = ZIP_MAX_ENTRY_BYTES): Buffer {
  const cap = Math.min(ZIP_MAX_ENTRY_BYTES, maxOutputLength);
  const raw = buf.subarray(h.start, h.start + h.compSize);
  if (h.method === 0) {
    if (raw.length > cap) throw new Error('zip entry exceeds size limit');
    return Buffer.from(raw);
  }
  return zlib.inflateRawSync(raw, { maxOutputLength: cap });
}

function inflateHeaderAsync(buf: Buffer, h: ZipHeader, maxOutputLength = ZIP_MAX_ENTRY_BYTES): Promise<Buffer> {
  const cap = Math.min(ZIP_MAX_ENTRY_BYTES, maxOutputLength);
  if (h.method === 0 || h.compSize <= ASYNC_INFLATE_THRESHOLD) {
    return Promise.resolve().then(() => inflateHeader(buf, h, cap));
  }
  const raw = buf.subarray(h.start, h.start + h.compSize);
  return new Promise<Buffer>((resolve, reject) => {
    zlib.inflateRaw(raw, { maxOutputLength: cap }, (err, res) => {
      if (err) reject(err);
      else resolve(res);
    });
  });
}

export function unzip(buf: Buffer): ZipEntry[] {
  const out: ZipEntry[] = [];
  let total = 0;
  let attempts = 0;
  for (const h of scanSubtitleHeaders(buf)) {
    if (attempts >= ZIP_MAX_ENTRY_ATTEMPTS || total >= ZIP_MAX_TOTAL_BYTES) break;
    attempts += 1;
    const remaining = Math.min(ZIP_MAX_ENTRY_BYTES, ZIP_MAX_TOTAL_BYTES - total);
    try {
      const data = inflateHeader(buf, h, remaining);
      total += data.length;
      out.push({ name: h.name, data });
    } catch {
      total += remaining;
    }
  }
  return out;
}

const rank = (name: string): number => (VTT_RE.test(name) ? 0 : SRT_RE.test(name) ? 1 : 2);

function bestSubtitleHeaders(buf: Buffer, hint?: { season?: number; episode?: number; absEp?: number }): ZipHeader[] {
  try {
    const headers = scanSubtitleHeaders(buf);
    if (headers.length > 1) {
      if (hint && typeof hint.episode === 'number' && hint.episode >= 0) {
        const picked = pickBestSubtitleEntry(headers.map((h) => h.name), hint.season, hint.episode, hint.absEp);
        if (picked) {
          headers.sort((a, b) => (a.name === picked ? -1 : b.name === picked ? 1 : rank(a.name) - rank(b.name)));
          return headers;
        }
      }
      headers.sort((a, b) => rank(a.name) - rank(b.name));
    }
    return headers;
  } catch {
    return [];
  }
}

/** Best subtitle entry in the archive (.vtt > .srt > .ass/.ssa), inflated lazily with bounded attempts & cumulative byte cap. */
export function firstSubtitleEntry(buf: Buffer, hint?: { season?: number; episode?: number; absEp?: number }): ZipEntry | null {
  let attempts = 0;
  let total = 0;
  for (const h of bestSubtitleHeaders(buf, hint)) {
    if (attempts >= ZIP_MAX_ENTRY_ATTEMPTS || total >= ZIP_MAX_TOTAL_BYTES) break;
    attempts += 1;
    const remaining = Math.min(ZIP_MAX_ENTRY_BYTES, ZIP_MAX_TOTAL_BYTES - total);
    try {
      return { name: h.name, data: inflateHeader(buf, h, remaining) };
    } catch {
      total += remaining;
    }
  }
  return null;
}

/** Async version of firstSubtitleEntry off-loading large (>64 KB compressed) inflates to libuv threadpool. */
export async function firstSubtitleEntryAsync(buf: Buffer, hint?: { season?: number; episode?: number; absEp?: number }): Promise<ZipEntry | null> {
  let attempts = 0;
  let total = 0;
  for (const h of bestSubtitleHeaders(buf, hint)) {
    if (attempts >= ZIP_MAX_ENTRY_ATTEMPTS || total >= ZIP_MAX_TOTAL_BYTES) break;
    attempts += 1;
    const remaining = Math.min(ZIP_MAX_ENTRY_BYTES, ZIP_MAX_TOTAL_BYTES - total);
    try {
      return { name: h.name, data: await inflateHeaderAsync(buf, h, remaining) };
    } catch {
      total += remaining;
    }
  }
  return null;
}

export function firstSubtitleText(buf: Buffer): string | null {
  return firstSubtitleEntry(buf)?.data.toString('utf8') ?? null;
}
