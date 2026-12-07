import type { Request, Response, NextFunction } from 'express';
import { createHash } from 'node:crypto';
import * as zlib from 'node:zlib';

const MIN_COMPRESS_BYTES = 512;
const MAX_BUFFER_BYTES = 8 * 1024 * 1024;
const IMMUTABLE_MAX_ITEMS = 64;
const IMMUTABLE_MAX_BYTES = 12 * 1024 * 1024;

const COMPRESSIBLE_RE = /^(text\/|application\/(?:json|javascript|ecmascript|xml|manifest\+json|vnd\.apple\.mpegurl|dash\+xml)|image\/svg\+xml)/i;
const INCOMPRESSIBLE_RE = /^(?:video\/|audio\/|image\/(?!svg\+xml)|application\/(?:zip|gzip|x-gzip|x-bzip2|x-xz|zstd|octet-stream|wasm|pdf)|font\/woff)/i;
const BR_RE = /\bbr\b/;
const BR_ZERO_RE = /\bbr\s*;\s*q=0(?:\.0+)?\b/;
const GZIP_RE = /\bgzip\b/;
const GZIP_ZERO_RE = /\bgzip\s*;\s*q=0(?:\.0+)?\b/;
const NO_TRANSFORM_RE = /no-transform/i;
const IMMUTABLE_RE = /\bimmutable\b/i;
const BROTLI_OPTS = { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } };

function isCompressibleType(ct: string): boolean {
  const clean = ct.trim();
  return Boolean(clean) && !INCOMPRESSIBLE_RE.test(clean) && COMPRESSIBLE_RE.test(clean);
}

function appendVaryAcceptEncoding(res: Response): void {
  const vary = res.getHeader('vary');
  if (!vary) {
    res.setHeader('Vary', 'Accept-Encoding');
    return;
  }
  const str = Array.isArray(vary) ? vary.join(', ') : String(vary);
  if (!/\baccept-encoding\b/i.test(str)) {
    res.setHeader('Vary', str ? `${str}, Accept-Encoding` : 'Accept-Encoding');
  }
}

interface ImmutableEntry {
  body: Buffer;
  etag: string;
}

const immutableCache = new Map<string, ImmutableEntry>();
let immutableBytes = 0;

function putImmutableCache(key: string, entry: ImmutableEntry): void {
  if (entry.body.length > 4 * 1024 * 1024) return;
  const prev = immutableCache.get(key);
  if (prev) { immutableBytes -= prev.body.length; immutableCache.delete(key); }
  while (immutableCache.size >= IMMUTABLE_MAX_ITEMS || immutableBytes + entry.body.length > IMMUTABLE_MAX_BYTES) {
    const oldest = immutableCache.keys().next().value;
    if (!oldest) break;
    const old = immutableCache.get(oldest);
    immutableCache.delete(oldest);
    if (old) immutableBytes -= old.body.length;
  }
  immutableCache.set(key, entry);
  immutableBytes += entry.body.length;
}

const shouldSkipPath = (p: string): boolean =>
  p.startsWith('/api/proxy') ||
  p.startsWith('/api/local/stream/') ||
  p.includes('/frame') ||
  (p.startsWith('/api/downloads/') && p.endsWith('/file'));

export function pickEncoding(accept: string | undefined): 'br' | 'gzip' | null {
  if (!accept) return null;
  const lower = accept.toLowerCase();
  if (BR_RE.test(lower) && !BR_ZERO_RE.test(lower)) return 'br';
  if (GZIP_RE.test(lower) && !GZIP_ZERO_RE.test(lower)) return 'gzip';
  return null;
}

export interface PrecompressedEntry {
  raw: Buffer;
  gzip: Buffer | null;
  br: Buffer | null;
  etag: string;
  contentType: string;
  at: number;
  totalBytes: number;
  compressedBytes: number;
}

function etagMatches(ifNoneMatch: string | undefined, etag: string): boolean {
  if (!ifNoneMatch) return false;
  const trimmed = ifNoneMatch.trim();
  if (trimmed === '*') return true;
  const norm = (s: string): string => s.trim().replace(/^W\//i, '');
  const target = norm(etag);
  for (const part of trimmed.split(',')) {
    if (norm(part) === target) return true;
  }
  return false;
}

/** Serialize and pre-compress a payload ONCE into raw + Brotli + Gzip buffers with ETag. */
export function buildPrecompressed(
  payload: unknown,
  contentType = 'application/json; charset=utf-8'
): PrecompressedEntry {
  const raw = Buffer.isBuffer(payload)
    ? payload
    : Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(payload), 'utf8');
  let br: Buffer | null = null;
  let gzip: Buffer | null = null;
  if (raw.length >= MIN_COMPRESS_BYTES && isCompressibleType(contentType)) {
    try {
      const cBr = zlib.brotliCompressSync(raw, BROTLI_OPTS);
      if (cBr.length < raw.length) br = cBr;
    } catch { /* ignore */ }
    try {
      const cGz = zlib.gzipSync(raw, { level: 6 });
      if (cGz.length < raw.length) gzip = cGz;
    } catch { /* ignore */ }
  }
  const etag = `W/"${createHash('sha1').update(raw).digest('hex').slice(0, 16)}"`;
  const compressedBytes = (br?.length ?? 0) + (gzip?.length ?? 0);
  return {
    raw,
    gzip,
    br,
    etag,
    contentType,
    at: Date.now(),
    totalBytes: raw.length + compressedBytes,
    compressedBytes
  };
}

/** Zero-copy serve a PrecompressedEntry with ETag 304 and pre-compressed br/gzip Buffer selection. */
export function sendPrecompressed(
  req: Request,
  res: Response,
  entry: PrecompressedEntry,
  cacheControl?: string
): void {
  (res.locals as Record<string, unknown>).__epPrecompressed = true;
  if (cacheControl) res.setHeader('Cache-Control', cacheControl);
  res.setHeader('ETag', entry.etag);
  appendVaryAcceptEncoding(res);
  if (etagMatches(req.header('if-none-match'), entry.etag)) {
    res.status(304).end();
    return;
  }
  res.setHeader('Content-Type', entry.contentType);
  const enc = req.method === 'HEAD' ? null : pickEncoding(req.header('accept-encoding'));
  if (enc === 'br' && entry.br) {
    res.setHeader('Content-Encoding', 'br');
    res.setHeader('Content-Length', String(entry.br.length));
    res.status(200).end(entry.br);
    return;
  }
  if (enc === 'gzip' && entry.gzip) {
    res.setHeader('Content-Encoding', 'gzip');
    res.setHeader('Content-Length', String(entry.gzip.length));
    res.status(200).end(entry.gzip);
    return;
  }
  res.setHeader('Content-Length', String(entry.raw.length));
  if (req.method === 'HEAD') res.status(200).end();
  else res.status(200).end(entry.raw);
}

/** Bounded LRU cache of pre-serialized, pre-compressed HTTP responses (raw + br + gzip + ETag). */
export class PrecompressedCache {
  private readonly map = new Map<string, { rev?: string; entry: PrecompressedEntry }>();
  private readonly maxItems: number;
  private readonly maxBytes: number;
  private readonly ttlMs: number;
  private totalBytes = 0;
  private compBytes = 0;

  constructor(
    maxItems = 48,
    maxBytes = 16 * 1024 * 1024,
    ttlMs = 60_000
  ) {
    this.maxItems = Math.max(0, Math.floor(maxItems));
    this.maxBytes = Math.max(0, Math.floor(maxBytes));
    this.ttlMs = Math.max(0, Math.floor(ttlMs));
  }

  pruneExpired(now = Date.now()): number {
    if (this.ttlMs <= 0 || this.map.size === 0) return 0;
    let removed = 0;
    for (const [k, v] of this.map) {
      if (now - v.entry.at >= this.ttlMs) {
        this.delete(k);
        removed += 1;
      }
    }
    return removed;
  }

  get(key: string, expectedRev?: string): PrecompressedEntry | null {
    const hit = this.map.get(key);
    if (!hit) return null;
    if ((expectedRev !== undefined && hit.rev !== expectedRev) || (this.ttlMs > 0 && Date.now() - hit.entry.at >= this.ttlMs)) {
      this.delete(key);
      return null;
    }
    this.map.delete(key);
    this.map.set(key, hit);
    return hit.entry;
  }

  set(key: string, payload: unknown, opts?: { rev?: string; contentType?: string }): PrecompressedEntry {
    const entry = buildPrecompressed(payload, opts?.contentType);
    this.delete(key);
    if (this.maxItems <= 0 || this.maxBytes <= 0 || entry.totalBytes > this.maxBytes) {
      return entry;
    }
    if (this.ttlMs > 0 && (this.map.size >= this.maxItems || this.totalBytes + entry.totalBytes > this.maxBytes)) {
      this.pruneExpired(entry.at);
    }
    while (this.map.size >= this.maxItems || this.totalBytes + entry.totalBytes > this.maxBytes) {
      const oldest = this.map.keys().next().value;
      if (oldest === undefined) break;
      this.delete(oldest);
    }
    this.map.set(key, { rev: opts?.rev, entry });
    this.totalBytes += entry.totalBytes;
    this.compBytes += entry.compressedBytes;
    return entry;
  }

  delete(key: string): void {
    const prev = this.map.get(key);
    if (!prev) return;
    this.map.delete(key);
    this.totalBytes = Math.max(0, this.totalBytes - prev.entry.totalBytes);
    this.compBytes = Math.max(0, this.compBytes - prev.entry.compressedBytes);
  }

  clear(): void {
    this.map.clear();
    this.totalBytes = 0;
    this.compBytes = 0;
  }

  stats(): { cachedKeys: number; compressedBytes: number; totalBytes: number } {
    return { cachedKeys: this.map.size, compressedBytes: this.compBytes, totalBytes: this.totalBytes };
  }
}

function toBuf(chunk: unknown, enc: unknown): Buffer {
  return Buffer.isBuffer(chunk)
    ? chunk
    : Buffer.from(String(chunk ?? ''), typeof enc === 'string' ? (enc as BufferEncoding) : 'utf8');
}

function sendCompressed(
  res: Response,
  encoding: 'br' | 'gzip',
  body: Buffer,
  origEnd: (...a: unknown[]) => Response,
  doneCb?: () => void
): Response {
  res.removeHeader('content-length');
  res.removeHeader('accept-ranges');
  const etag = res.getHeader('etag');
  if (typeof etag === 'string' && !etag.startsWith('W/')) res.setHeader('ETag', `W/${etag}`);
  res.setHeader('Content-Encoding', encoding);
  res.setHeader('Content-Length', String(body.length));
  appendVaryAcceptEncoding(res);
  return doneCb ? origEnd(body, doneCb) : origEnd(body);
}

function compressBuf(buf: Buffer, encoding: 'br' | 'gzip', cb: (err: Error | null, out?: Buffer) => void): void {
  if (buf.length < 64 * 1024) {
    try {
      cb(null, encoding === 'br' ? zlib.brotliCompressSync(buf, BROTLI_OPTS) : zlib.gzipSync(buf, { level: 6 }));
    } catch (err) {
      cb(err as Error);
    }
    return;
  }
  if (encoding === 'br') zlib.brotliCompress(buf, BROTLI_OPTS, cb);
  else zlib.gzip(buf, { level: 6 }, cb);
}

/** Zero-dependency br/gzip compression middleware for JSON and static text/JS/CSS. */
export function compressionMiddleware() {
  return (req: Request, res: Response, next: NextFunction): void => {
    const encoding = req.method === 'HEAD' || shouldSkipPath(req.path) ? null : pickEncoding(req.header('accept-encoding'));
    if (!encoding) { next(); return; }

    const origWrite = res.write.bind(res) as (...args: unknown[]) => boolean;
    const origEnd = res.end.bind(res) as (...args: unknown[]) => Response;
    let passthrough = false;
    let decided = false;
    const chunks: Buffer[] = [];
    let bufferedBytes = 0;

    const canBuffer = (): boolean => {
      if (passthrough) return false;
      if (decided) return true;
      decided = true;
      const badStatus = res.statusCode < 200 || res.statusCode === 204 || res.statusCode === 206 || res.statusCode === 304;
      const cc = String(res.getHeader('cache-control') ?? '');
      const ct = String(res.getHeader('content-type') ?? '').trim();
      if (
        res.headersSent ||
        badStatus ||
        res.getHeader('content-encoding') ||
        res.getHeader('content-range') ||
        (res.locals as Record<string, unknown>).__epPrecompressed ||
        NO_TRANSFORM_RE.test(cc) ||
        !isCompressibleType(ct)
      ) {
        passthrough = true;
        return false;
      }
      return true;
    };

    res.write = ((chunk: unknown, enc?: unknown, cb?: unknown): boolean => {
      if (!canBuffer()) return origWrite(chunk, enc, cb);
      const buf = toBuf(chunk, enc);
      if (bufferedBytes + buf.length > MAX_BUFFER_BYTES) {
        passthrough = true;
        for (const c of chunks) origWrite(c);
        chunks.length = 0;
        bufferedBytes = 0;
        return origWrite(chunk, enc, cb);
      }
      chunks.push(buf);
      bufferedBytes += buf.length;
      if (typeof enc === 'function') (enc as () => void)();
      else if (typeof cb === 'function') (cb as () => void)();
      return true;
    }) as Response['write'];

    res.end = ((chunk?: unknown, enc?: unknown, cb?: unknown): Response => {
      const doneCb = (typeof chunk === 'function' ? chunk : typeof enc === 'function' ? enc : typeof cb === 'function' ? cb : undefined) as (() => void) | undefined;
      if (chunk !== undefined && chunk !== null && typeof chunk !== 'function') {
        if (!canBuffer()) return origEnd(chunk, enc, cb);
        const buf = toBuf(chunk, enc);
        if (bufferedBytes + buf.length > MAX_BUFFER_BYTES) {
          passthrough = true;
          for (const c of chunks) origWrite(c);
          chunks.length = 0;
          bufferedBytes = 0;
          return origEnd(chunk, enc, cb);
        }
        chunks.push(buf);
        bufferedBytes += buf.length;
      } else if (!canBuffer() || bufferedBytes === 0) {
        return origEnd(chunk, enc, cb);
      }

      const raw = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, bufferedBytes);
      chunks.length = 0;
      bufferedBytes = 0;
      if (raw.length < MIN_COMPRESS_BYTES) {
        appendVaryAcceptEncoding(res);
        return doneCb ? origEnd(raw, doneCb) : origEnd(raw);
      }

      const rawEtag = String(res.getHeader('etag') ?? '');
      const weakEtag = rawEtag ? (rawEtag.startsWith('W/') ? rawEtag : `W/${rawEtag}`) : '';
      const cacheKey = weakEtag && IMMUTABLE_RE.test(String(res.getHeader('cache-control') ?? '')) ? `${req.path}\0${encoding}` : '';
      const cached = cacheKey ? immutableCache.get(cacheKey) : undefined;
      if (cached && cached.etag === weakEtag) {
        immutableCache.delete(cacheKey);
        immutableCache.set(cacheKey, cached);
        return sendCompressed(res, encoding, cached.body, origEnd, doneCb);
      }

      compressBuf(raw, encoding, (err, compressed) => {
        if (res.destroyed || res.writableEnded) return;
        if (err || !compressed || compressed.length >= raw.length) {
          appendVaryAcceptEncoding(res);
          if (doneCb) origEnd(raw, doneCb);
          else origEnd(raw);
          return;
        }
        if (cacheKey) putImmutableCache(cacheKey, { body: compressed, etag: weakEtag });
        sendCompressed(res, encoding, compressed, origEnd, doneCb);
      });
      return res;
    }) as Response['end'];

    next();
  };
}
