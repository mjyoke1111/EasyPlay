import * as zlib from 'node:zlib';

/** Minimal Central-Directory ZIP reader for subtitle archives with bomb guards. */
export interface ZipEntry {
  name: string;
  data: Buffer;
}

const EOCD = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;
const SUB_RE = /\.(srt|vtt|ass|ssa)$/i;
const VTT_RE = /\.vtt$/i;
const SRT_RE = /\.srt$/i;
export const ZIP_MAX_ENTRY_BYTES = 4 * 1024 * 1024;
const ZIP_MAX_TOTAL_BYTES = 16 * 1024 * 1024;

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

function inflateHeader(buf: Buffer, h: ZipHeader): Buffer {
  const raw = buf.subarray(h.start, h.start + h.compSize);
  if (h.method === 0) {
    if (raw.length > ZIP_MAX_ENTRY_BYTES) throw new Error('zip entry exceeds size limit');
    return Buffer.from(raw);
  }
  return zlib.inflateRawSync(raw, { maxOutputLength: ZIP_MAX_ENTRY_BYTES });
}

export function unzip(buf: Buffer): ZipEntry[] {
  const out: ZipEntry[] = [];
  let total = 0;
  for (const h of scanSubtitleHeaders(buf)) {
    try {
      const data = inflateHeader(buf, h);
      if (total + data.length > ZIP_MAX_TOTAL_BYTES) break;
      total += data.length;
      out.push({ name: h.name, data });
    } catch { /* skip corrupt or oversized entry */ }
  }
  return out;
}

const rank = (name: string): number => (VTT_RE.test(name) ? 0 : SRT_RE.test(name) ? 1 : 2);

/** Best subtitle entry in the archive (.vtt > .srt > .ass/.ssa), inflated lazily. */
export function firstSubtitleEntry(buf: Buffer): ZipEntry | null {
  let headers: ZipHeader[];
  try { headers = scanSubtitleHeaders(buf); }
  catch { return null; }
  if (!headers.length) return null;
  headers.sort((a, b) => rank(a.name) - rank(b.name));
  for (const h of headers) {
    try { return { name: h.name, data: inflateHeader(buf, h) }; }
    catch { /* try next candidate */ }
  }
  return null;
}

export function firstSubtitleText(buf: Buffer): string | null {
  return firstSubtitleEntry(buf)?.data.toString('utf8') ?? null;
}
