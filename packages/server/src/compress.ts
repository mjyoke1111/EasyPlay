import type { Request, Response, NextFunction } from 'express';
import * as zlib from 'node:zlib';

const MIN_COMPRESS_BYTES = 1024;
const MAX_BUFFER_BYTES = 8 * 1024 * 1024;
const IMMUTABLE_MAX_ITEMS = 64;
const IMMUTABLE_MAX_BYTES = 12 * 1024 * 1024;

const COMPRESSIBLE_RE = /^(text\/|application\/(?:json|javascript|ecmascript|xml|manifest\+json|vnd\.apple\.mpegurl)|image\/svg\+xml)/i;
const BR_RE = /\bbr\b/;
const BR_ZERO_RE = /\bbr\s*;\s*q=0(?:\.0+)?\b/;
const GZIP_RE = /\bgzip\b/;
const GZIP_ZERO_RE = /\bgzip\s*;\s*q=0(?:\.0+)?\b/;
const NO_TRANSFORM_RE = /no-transform/i;
const IMMUTABLE_RE = /\bimmutable\b/i;
const BROTLI_OPTS = { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } };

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
  p.startsWith('/api/proxy') || p.includes('/frame') || (p.startsWith('/api/downloads/') && p.endsWith('/file'));

function pickEncoding(accept: string | undefined): 'br' | 'gzip' | null {
  if (!accept) return null;
  const lower = accept.toLowerCase();
  if (BR_RE.test(lower) && !BR_ZERO_RE.test(lower)) return 'br';
  if (GZIP_RE.test(lower) && !GZIP_ZERO_RE.test(lower)) return 'gzip';
  return null;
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
  origWrite: (...a: unknown[]) => boolean,
  origEnd: (...a: unknown[]) => Response,
  doneCb?: () => void
): Response {
  res.removeHeader('content-length');
  res.removeHeader('accept-ranges');
  const etag = res.getHeader('etag');
  if (typeof etag === 'string' && !etag.startsWith('W/')) res.setHeader('ETag', `W/${etag}`);
  res.setHeader('Content-Encoding', encoding);
  res.setHeader('Content-Length', String(body.length));
  const vary = res.getHeader('vary');
  if (!vary) {
    res.setHeader('Vary', 'Accept-Encoding');
  } else {
    const str = Array.isArray(vary) ? vary.join(', ') : String(vary);
    if (!str.toLowerCase().includes('accept-encoding')) res.setHeader('Vary', `${str}, Accept-Encoding`);
  }
  origWrite(body);
  return origEnd(doneCb);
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
      if (res.headersSent || badStatus || res.getHeader('content-encoding') || NO_TRANSFORM_RE.test(cc) || !COMPRESSIBLE_RE.test(ct)) {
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
        chunks.push(buf);
        bufferedBytes += buf.length;
      } else if (!canBuffer() || bufferedBytes === 0) {
        return origEnd(chunk, enc, cb);
      }

      const raw = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, bufferedBytes);
      chunks.length = 0;
      if (raw.length < MIN_COMPRESS_BYTES) {
        origWrite(raw);
        return origEnd(doneCb);
      }

      const rawEtag = String(res.getHeader('etag') ?? '');
      const weakEtag = rawEtag ? (rawEtag.startsWith('W/') ? rawEtag : `W/${rawEtag}`) : '';
      const cacheKey = IMMUTABLE_RE.test(String(res.getHeader('cache-control') ?? '')) ? `${req.path}\0${encoding}` : '';
      const cached = cacheKey ? immutableCache.get(cacheKey) : undefined;
      if (cached && cached.etag === weakEtag) {
        return sendCompressed(res, encoding, cached.body, origWrite, origEnd, doneCb);
      }

      compressBuf(raw, encoding, (err, compressed) => {
        if (res.destroyed || res.writableEnded) return;
        if (err || !compressed || compressed.length >= raw.length) {
          origWrite(raw);
          origEnd(doneCb);
          return;
        }
        if (cacheKey) putImmutableCache(cacheKey, { body: compressed, etag: weakEtag });
        sendCompressed(res, encoding, compressed, origWrite, origEnd, doneCb);
      });
      return res;
    }) as Response['end'];

    next();
  };
}
