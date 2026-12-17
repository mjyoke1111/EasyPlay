import type { Request, Response } from 'express';
import type { Readable } from 'node:stream';
import { request as undiciRequest } from 'undici';
import { CORS_EXPOSE_HEADERS, parseByteRange, withSafeRedirects, type Dispatcher } from '../util';
import { findTsSyncOffset, isImageStreamUrl, isIsoBmffBytes, isPngBytes, unpackPngTs } from '../unpng';
import { isDirectLoopbackRequest } from '../ssrf';
import { M3U8_EXT_RE, MPD_EXT_RE, deriveOrigin, type ReqMeta } from './manifests';

const CONTENT_RANGE_RE = /^bytes\s+(\d+)-(\d+)\/(\d+)$/i;
export const BYTES_PREFIX_RE = /^bytes=/i;
const ACTIVE_DOC_MIME_RE =
  /^(?:text\/html|image\/svg\+xml|application\/xhtml\+xml|text\/xml|application\/xml|text\/javascript|application\/javascript|application\/x-javascript|application\/ecmascript|text\/ecmascript|text\/xsl|application\/xslt\+xml|application\/mathml\+xml|multipart\/x-mixed-replace)$/i;

export interface SegEntry {
  body: Buffer;
  contentType: string;
  at: number;
  prewarmed?: boolean;
}

export function isLoopbackClient(req: Request): boolean {
  return process.env.EASYPLAY_ALLOW_LOOPBACK_PROXY === '1' || isDirectLoopbackRequest(req);
}

export function applyProxySecurityHeaders(res: Response): void {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
}

export function sanitizeProxyContentType(
  rawContentType: string | undefined,
  opts?: { isDashMpd?: boolean }
): { contentType: string; attachment: boolean } {
  const ct = (rawContentType ?? '').trim();
  if (!ct) return { contentType: 'application/octet-stream', attachment: false };
  const mime = ct.split(';')[0].trim().toLowerCase();
  if (opts?.isDashMpd && (mime === 'application/dash+xml' || mime === 'application/xml' || mime === 'text/xml')) {
    return { contentType: 'application/dash+xml; charset=utf-8', attachment: false };
  }
  if (ACTIVE_DOC_MIME_RE.test(mime)) return { contentType: 'application/octet-stream', attachment: true };
  return { contentType: ct, attachment: false };
}

export function buildReqHeaders(m: ReqMeta, range?: string): Record<string, string> {
  const h: Record<string, string> = {};
  if (range) h.range = range;
  if (m.ua) h['user-agent'] = m.ua;
  if (m.ref) h.referer = m.ref;
  if (m.origin) h.origin = m.origin;
  if (m.ck) h.cookie = m.ck;
  return h;
}

export function metaFromHeaders(h: Record<string, string>): ReqMeta {
  let ua = '', ref = '', origin = '', ck = '';
  for (const [k, v] of Object.entries(h)) {
    if (typeof v !== 'string' || !v) continue;
    const lk = k.toLowerCase();
    if (lk === 'user-agent') ua = v;
    else if (lk === 'referer' || lk === 'referrer') ref = v;
    else if (lk === 'origin') origin = v;
    else if (lk === 'cookie') ck = v;
  }
  return { ua, ref, origin: deriveOrigin(origin, ref), ck };
}

export function isRangedBinaryEligible(target: string, ctype: string, maybeImage: boolean): boolean {
  return (
    !maybeImage &&
    !M3U8_EXT_RE.test(target) &&
    !MPD_EXT_RE.test(target) &&
    !ctype.includes('mpegurl') &&
    !ctype.includes('dash+xml') &&
    !ctype.startsWith('image/') &&
    !ctype.startsWith('text/html')
  );
}

export function unpackSegIfPng(targetUrl: string, ctype: string, buf: Buffer, rawContentType: string | undefined, prewarmed?: boolean): SegEntry {
  const maybeImg = isImageStreamUrl(targetUrl) || (ctype.startsWith('image/') && !ctype.includes('svg')) || isPngBytes(buf);
  let ts = maybeImg && isPngBytes(buf) ? unpackPngTs(buf) : null;
  if (!ts && !isIsoBmffBytes(buf) && buf.length > 0 && buf[0] !== 0x47) {
    const hasTsSignal =
      maybeImg ||
      /\.ts(\?|#|$)/i.test(targetUrl) ||
      /^video\/mp2t/i.test(ctype) ||
      ctype === 'application/octet-stream' ||
      !ctype;
    if (hasTsSignal) {
      const off = findTsSyncOffset(buf);
      if (
        off > 0 &&
        off + 376 < buf.length &&
        buf[off] === 0x47 &&
        buf[off + 188] === 0x47 &&
        buf[off + 376] === 0x47
      ) {
        ts = buf.subarray(off);
      }
    }
  }
  if (ts) {
    return { body: ts, contentType: 'video/mp2t', at: Date.now(), ...(prewarmed ? { prewarmed: true } : {}) };
  }
  return {
    body: buf,
    contentType: sanitizeProxyContentType(rawContentType).contentType,
    at: Date.now(),
    ...(prewarmed ? { prewarmed: true } : {})
  };
}

export function parseContentRange(header: string | undefined): { start: number; end: number; total: number } | null {
  if (!header) return null;
  const m = CONTENT_RANGE_RE.exec(header.trim());
  if (!m) return null;
  const start = Number(m[1]), end = Number(m[2]), total = Number(m[3]);
  if (!Number.isFinite(start) || !Number.isFinite(end) || !Number.isFinite(total)) return null;
  return start < 0 || end < start || total <= end ? null : { start, end, total };
}

export function discardBody(body: Readable): void {
  if (body.listenerCount('error') === 0) body.on('error', () => undefined);
  body.resume();
  if (!body.destroyed) body.destroy();
}

export function proxyStreamRequest(
  url: string,
  opts: {
    method?: 'GET' | 'HEAD' | 'POST';
    headers?: Record<string, string>;
    timeoutMs?: number;
    bodyTimeoutMs?: number;
    signal?: AbortSignal;
    allowLoopback?: boolean;
    dispatcherFor?: (host: string) => Dispatcher | undefined;
  } = {}
): Promise<{ status: number; url: string; headers: Record<string, string>; body: Readable }> {
  return withSafeRedirects(url, opts, async ({ current, method, headers, dispatcher }) => {
    const res = await undiciRequest(current, {
      method: method as 'GET' | 'HEAD' | 'POST',
      headers,
      dispatcher,
      headersTimeout: opts.timeoutMs ?? 15000,
      bodyTimeout: opts.bodyTimeoutMs ?? 0,
      signal: opts.signal
    });
    const normHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(res.headers)) {
      if (v !== undefined) normHeaders[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : String(v);
    }
    return {
      status: res.statusCode,
      location: normHeaders.location,
      discard: () => discardBody(res.body),
      result: (finalUrl) => ({ status: res.statusCode, url: finalUrl, headers: normHeaders, body: res.body })
    };
  });
}

export function readNodePrefix(body: Readable, minBytes: number): Promise<{ buf: Buffer; ended: boolean }> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let len = 0, settled = false;
    const cleanup = (): void => {
      body.off('data', onData);
      body.off('end', onEnd);
      body.off('error', onErr);
      body.off('close', onEnd);
    };
    const finish = (ended: boolean): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ buf: chunks.length === 0 ? Buffer.alloc(0) : chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, len), ended });
    };
    const onData = (chunk: Buffer | Uint8Array): void => {
      const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      if (b.length) { chunks.push(b); len += b.length; }
      if (len >= minBytes) { body.pause(); finish(false); }
    };
    const onEnd = (): void => finish(true);
    const onErr = (err: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    body.on('data', onData);
    body.once('end', onEnd);
    body.once('error', onErr);
    body.once('close', onEnd);
  });
}

export async function readNodeCapped(
  body: Readable, maxBytes: number, prefix?: Buffer, alreadyEnded = false
): Promise<Buffer | null> {
  const parts: Buffer[] = prefix && prefix.length ? [prefix] : [];
  let total = prefix?.length ?? 0;
  if (total > maxBytes) { discardBody(body); return null; }
  if (alreadyEnded || body.readableEnded) {
    return parts.length === 0 ? Buffer.alloc(0) : parts.length === 1 ? parts[0] : Buffer.concat(parts, total);
  }
  body.resume();
  try {
    for await (const raw of body) {
      const b = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as Uint8Array);
      if (!b.length) continue;
      if ((total += b.length) > maxBytes) { discardBody(body); return null; }
      parts.push(b);
    }
  } catch { return null; }
  return parts.length === 0 ? Buffer.alloc(0) : parts.length === 1 ? parts[0] : Buffer.concat(parts, total);
}

export function waitWithSignal<T>(p: Promise<T>, signal: AbortSignal): Promise<T | null> {
  if (signal.aborted) return Promise.resolve(null);
  return new Promise<T | null>((resolve) => {
    const onAbort = (): void => resolve(null);
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(
      (v) => { signal.removeEventListener('abort', onAbort); resolve(v); },
      () => { signal.removeEventListener('abort', onAbort); resolve(null); }
    );
  });
}

export function resolveProxyAcceptRanges(
  status: number,
  clientRange: string | undefined,
  upstreamAcceptRanges: string | undefined,
  contentRange: string | undefined,
  contentLength: string | number | undefined
): string {
  const ar = (upstreamAcceptRanges ?? '').trim().toLowerCase();
  if (ar === 'none') return 'none';
  if (status === 206 || Boolean(contentRange && contentRange.trim())) return 'bytes';
  if (clientRange && clientRange.trim() && status === 200) return 'none';
  if (ar === 'bytes') return 'bytes';
  const clNum = typeof contentLength === 'number' ? contentLength : Number(contentLength ?? -1);
  if (!Number.isFinite(clNum) || clNum <= 0) return 'none';
  return 'none';
}

export function sendRangePayload(
  res: Response,
  body: Buffer,
  contentType: string,
  clientRange: string | undefined,
  cacheControl: string | null,
  isHead: boolean
): void {
  const slice = parseByteRange(clientRange, body.length);
  const safeCt = sanitizeProxyContentType(contentType);
  applyProxySecurityHeaders(res);
  res.setHeader('access-control-allow-origin', '*');
  res.setHeader('access-control-expose-headers', CORS_EXPOSE_HEADERS);
  res.setHeader('accept-ranges', 'bytes');
  if (cacheControl) res.setHeader('cache-control', cacheControl);
  res.setHeader('content-type', safeCt.contentType);
  if (safeCt.attachment) res.setHeader('content-disposition', 'attachment');
  if (clientRange && BYTES_PREFIX_RE.test(clientRange.trim()) && !slice) {
    res.status(416).setHeader('content-range', `bytes */${body.length}`).end();
    return;
  }
  if (slice) {
    const part = body.subarray(slice.start, slice.end + 1);
    res.status(206).setHeader('content-range', `bytes ${slice.start}-${slice.end}/${body.length}`).setHeader('content-length', String(part.length));
    if (isHead) res.end();
    else res.end(part);
    return;
  }
  res.status(200).setHeader('content-length', String(body.length));
  if (isHead) res.end();
  else res.end(body);
}
