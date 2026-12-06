import type { Request, Response } from 'express';
import { parseHlsMaster, pickBestHlsVariant } from '@easyplay/core';
import { applyCorsHeaders, CORS_EXPOSE_HEADERS, streamRequest } from './util';
import type { Dispatcher, Logger } from './util';
import { isImageStreamUrl, isPngBytes, unpackPngTs, UNPNG_MAX_BYTES } from './unpng';

/**
 * Streaming proxy: relays media URLs (Range, Referer/UA/Cookie), unpacks
 * PNG-disguised MPEG-TS streams (`unpng`), rewrites HLS/DASH manifests, and
 * prewarms/prefetches upcoming VOD segments into bounded RAM caches.
 */

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const M3U8_MAX_BYTES = 4 * 1024 * 1024;
const MANIFEST_CACHE_TTL = 60_000;
const MANIFEST_CACHE_MAX = 64;
const MANIFEST_CACHE_MAX_BYTES = 24 * 1024 * 1024;
const PREWARM_INFLIGHT_MAX = 16;
const PREWARM_MAX_DEPTH = 2;
const SEG_CACHE_TTL = 30_000;
const SEG_CACHE_MAX_ITEMS = 10;
const SEG_CACHE_MAX_BYTES = 36 * 1024 * 1024;
const SEG_MAX_SINGLE = 6 * 1024 * 1024;
const NEXT_SEG_MAX = 512;

const HTTP_RE = /^https?:\/\//i;
const LINE_SPLIT_RE = /\r?\n/;
const EXT_X_MAP_RE = /^#EXT-X-MAP:/i;
const URI_ATTR_RE = /URI="([^"]+)"/i;
const URI_ATTR_G_RE = /URI="([^"]+)"/gi;
const BASE_URL_RE = /<BaseURL\b[^>]*>([^<]+)<\/BaseURL>/i;
const BASE_URL_G_RE = /<BaseURL\b([^>]*)>([^<]+)<\/BaseURL>/gi;
const DASH_TMPL_RE = /\$[A-Za-z0-9_%-]+\$/g;
const DASH_ATTR_RE = /\b(initialization|media|sourceURL|xlink:href)\s*=\s*"([^"]+)"/gi;
const AMP_RE = /&amp;/gi;
const DATA_RE = /^data:/i;
const RANGE_RE = /^bytes=(\d*)-(\d*)$/i;
const BYTES_PREFIX_RE = /^bytes=/i;
const M3U8_EXT_RE = /\.m3u8(\?|#|$)/i;
const MPD_EXT_RE = /\.mpd(\?|#|$)/i;
const MPD_TAG_RE = /<MPD\b/i;
const MPD_DYN_RE = /type\s*=\s*"dynamic"|minimumUpdatePeriod\s*=/i;
const MPD_HEAD_RE = /^<\?xml[\s\S]*?<MPD\b|^<MPD\b/i;
const HLS_CACHEABLE_RE = /#EXT-X-(?:ENDLIST|STREAM-INF)\b/i;
const HLS_ENDLIST_RE = /#EXT-X-ENDLIST\b/i;
const HLS_MASTER_RE = /#EXT-X-STREAM-INF\b/i;
const HEAD_RANGE_RE = /^bytes\s+0-0\/(\d+)$/i;
const IMMUTABLE_SEG_RE = /\.(ts|m4s|mp4|m4v|aac|m4a|vtt|srt)(\?|#|$)/i;
const VIDEO_MP2T_RE = /^video\/mp2t/i;

interface SegEntry {
  body: Buffer;
  contentType: string;
  at: number;
}

interface ReqMeta {
  ua: string;
  ref: string;
  origin: string;
  ck: string;
}

function hostOfUrl(u: string): string {
  try {
    return new URL(u).hostname.toLowerCase();
  } catch {
    return '';
  }
}

function resolveAbsUrl(raw: string, baseUrl: string): string | null {
  try {
    const abs = new URL(raw, baseUrl).toString();
    return HTTP_RE.test(abs) ? abs : null;
  } catch {
    return null;
  }
}

function sameHostCookie(targetUrl: string, baseHost: string, ck: string): string {
  return ck && baseHost && hostOfUrl(targetUrl) === baseHost ? ck : '';
}

function deriveOrigin(origin: string, ref: string): string {
  if (origin || !ref) return origin;
  try {
    return new URL(ref).origin;
  } catch {
    return '';
  }
}

function buildReqHeaders(m: ReqMeta, range?: string): Record<string, string> {
  const h: Record<string, string> = {};
  if (range) h.range = range;
  if (m.ua) h['user-agent'] = m.ua;
  if (m.ref) h.referer = m.ref;
  if (m.origin) h.origin = m.origin;
  if (m.ck) h.cookie = m.ck;
  return h;
}

function proxyTail(ua: string, ref: string, origin = '', pin = '', ck = ''): string {
  const p = new URLSearchParams();
  if (ua) p.set('ua', ua);
  if (ref) p.set('ref', ref);
  if (origin) p.set('origin', origin);
  if (pin) p.set('pin', pin);
  if (ck) p.set('ck', ck);
  const s = p.toString();
  return s ? `&${s}` : '';
}

function extractVodSegments(rawText: string, baseUrl: string): { initUrl: string | null; segUrls: string[] } {
  let initUrl: string | null = null;
  const segUrls: string[] = [];
  for (const rawLine of rawText.split(LINE_SPLIT_RE)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.charCodeAt(0) === 35 /* # */) {
      if (!initUrl && EXT_X_MAP_RE.test(line)) {
        const m = URI_ATTR_RE.exec(line);
        if (m) initUrl = resolveAbsUrl(m[1], baseUrl);
      }
      continue;
    }
    const abs = resolveAbsUrl(line, baseUrl);
    if (abs) segUrls.push(abs);
  }
  return { initUrl, segUrls };
}

function rewriteM3u8(text: string, baseUrl: string, ua: string, ref: string, origin = '', pin = '', ck = ''): string {
  const baseHost = hostOfUrl(baseUrl);
  const tailNoCk = proxyTail(ua, ref, origin, pin);
  const tailWithCk = ck ? proxyTail(ua, ref, origin, pin, ck) : tailNoCk;
  const resolveAbs = (raw: string): string => {
    try {
      const u = new URL(raw, baseUrl);
      const href = u.toString();
      if (!HTTP_RE.test(href)) return raw;
      const tail = ck && baseHost && u.hostname.toLowerCase() === baseHost ? tailWithCk : tailNoCk;
      return `/api/proxy?url=${encodeURIComponent(href)}${tail}`;
    } catch {
      return raw;
    }
  };
  const lines = text.split(LINE_SPLIT_RE);
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    if (trimmed.charCodeAt(0) === 35 /* # */) {
      if (trimmed.includes('URI="')) {
        lines[i] = lines[i].replace(URI_ATTR_G_RE, (_m, uri: string) => `URI="${resolveAbs(uri)}"`);
      }
    } else {
      lines[i] = resolveAbs(trimmed);
    }
  }
  return lines.join('\n');
}

export function rewriteMpd(
  text: string,
  baseUrl: string,
  ua: string,
  ref: string,
  origin = '',
  pin = '',
  ck = ''
): string {
  const baseHost = hostOfUrl(baseUrl);
  const tailNoCk = proxyTail(ua, ref, origin, pin);
  const tailWithCk = ck ? proxyTail(ua, ref, origin, pin, ck) : tailNoCk;
  let effectiveBase = baseUrl;
  const firstBase = BASE_URL_RE.exec(text);
  if (firstBase) {
    const absBase = resolveAbsUrl(firstBase[1].trim().replace(AMP_RE, '&'), baseUrl);
    if (absBase) effectiveBase = absBase;
  }

  const proxyDashUrl = (raw: string, baseForUrl: string): string => {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('/api/proxy') || trimmed.startsWith('#') || DATA_RE.test(trimmed)) return raw;
    const tokens: string[] = [];
    const masked = trimmed.replace(AMP_RE, '&').replace(DASH_TMPL_RE, (m) => {
      const id = `EPDASHTMPL${tokens.length}EP`;
      tokens.push(m);
      return id;
    });
    const abs = resolveAbsUrl(masked, baseForUrl);
    if (!abs) return raw;
    const tail = ck && baseHost && hostOfUrl(abs) === baseHost ? tailWithCk : tailNoCk;
    let proxied = `/api/proxy?url=${encodeURIComponent(abs)}${tail}`;
    for (let i = 0; i < tokens.length; i++) proxied = proxied.split(`EPDASHTMPL${i}EP`).join(tokens[i]);
    return proxied.replace(/&/g, '&amp;');
  };

  return text
    .replace(BASE_URL_G_RE, (full, attrs: string, inner: string) => {
      const resolved = resolveAbsUrl(inner.trim().replace(AMP_RE, '&'), baseUrl);
      if (!resolved) return full;
      return resolved.endsWith('/') ? '' : `<BaseURL${attrs}>${proxyDashUrl(inner, baseUrl)}</BaseURL>`;
    })
    .replace(DASH_ATTR_RE, (_m, attr: string, val: string) => `${attr}="${proxyDashUrl(val, effectiveBase)}"`);
}

function parseByteRange(rangeHeader: string | undefined, totalLength: number): { start: number; end: number } | null {
  if (!rangeHeader || totalLength <= 0) return null;
  const m = RANGE_RE.exec(rangeHeader.trim());
  if (!m || (!m[1] && !m[2])) return null;
  let start: number;
  let end: number;
  if (!m[1] && m[2]) {
    const suffix = Number(m[2]);
    if (!Number.isFinite(suffix) || suffix <= 0) return null;
    start = Math.max(0, totalLength - suffix);
    end = totalLength - 1;
  } else {
    start = Number(m[1]);
    end = m[2] ? Math.min(totalLength - 1, Number(m[2])) : totalLength - 1;
  }
  return Number.isFinite(start) && Number.isFinite(end) && start >= 0 && start <= end && start < totalLength
    ? { start, end }
    : null;
}

async function readReaderCapped(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  maxBytes: number,
  prefix?: Uint8Array
): Promise<Buffer | null> {
  const parts: Uint8Array[] = prefix ? [prefix] : [];
  let total = prefix?.length ?? 0;
  if (total > maxBytes) {
    await reader.cancel().catch(() => undefined);
    return null;
  }
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value || !value.length) continue;
    total += value.length;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    parts.push(value);
  }
  return parts.length === 1 && Buffer.isBuffer(parts[0]) ? parts[0] : Buffer.concat(parts, total);
}

function sendRangePayload(
  res: Response,
  body: Buffer,
  contentType: string,
  clientRange: string | undefined,
  cacheControl: string | null,
  isHead: boolean
): void {
  const slice = parseByteRange(clientRange, body.length);
  res.setHeader('access-control-allow-origin', '*');
  res.setHeader('access-control-expose-headers', CORS_EXPOSE_HEADERS);
  res.setHeader('accept-ranges', 'bytes');
  if (cacheControl) res.setHeader('cache-control', cacheControl);
  res.setHeader('content-type', contentType);
  if (clientRange && BYTES_PREFIX_RE.test(clientRange.trim()) && !slice) {
    res.status(416).setHeader('content-range', `bytes */${body.length}`).end();
    return;
  }
  if (slice) {
    const part = body.subarray(slice.start, slice.end + 1);
    res
      .status(206)
      .setHeader('content-range', `bytes ${slice.start}-${slice.end}/${body.length}`)
      .setHeader('content-length', String(part.length));
    if (isHead) res.end();
    else res.end(part);
    return;
  }
  res.status(200).setHeader('content-length', String(body.length));
  if (isHead) res.end();
  else res.end(body);
}

export type ProxyHandler = ((req: Request, res: Response) => Promise<void>) & {
  /** Pre-warm an HLS/DASH manifest (and top HLS variant + first 2 segments) into RAM before the Player opens. */
  prewarm: (targetUrl: string, reqHeaders?: Record<string, string>, pin?: string) => void;
  /** Seed manifestCache directly from a manifest body already downloaded by Chromium (0ms double-fetch elimination). */
  seedManifest: (targetUrl: string, rawText: string, reqHeaders?: Record<string, string>, pin?: string) => void;
};

/** dispatcherFor lets a site opt out of WARP (per-host rule). */
export function proxyHandler(log: Logger, dispatcherFor?: (host: string) => Dispatcher | undefined): ProxyHandler {
  const manifestCache = new Map<string, { body: string; bytes: number; contentType: string; at: number }>();
  let manifestCacheBytes = 0;
  const segCache = new Map<string, SegEntry>();
  let segCacheBytes = 0;
  const segInflight = new Map<string, Promise<SegEntry | null>>();
  const nextSegMap = new Map<string, { url: string; meta: ReqMeta }>();
  const prewarmInflight = new Set<string>();

  const segKeyOf = (u: string, m: ReqMeta): string => `${u}\0${m.ua}\0${m.ref}\0${m.origin}\0${m.ck}`;
  const manifestKeyOf = (u: string, m: ReqMeta, pin: string): string =>
    `${u}\0${m.ua}\0${m.ref}\0${m.origin}\0${pin}\0${m.ck}`;
  const seedKeyOf = (u: string, pin: string, ck: string): string => `seed:${u}\0${pin}\0${ck}`;

  const deleteManifestKey = (key: string): void => {
    const prev = manifestCache.get(key);
    if (!prev) return;
    manifestCacheBytes -= prev.bytes;
    manifestCache.delete(key);
  };

  const putManifestCache = (key: string, body: string, contentType: string): void => {
    const bytes = Buffer.byteLength(body);
    if (bytes > M3U8_MAX_BYTES) return;
    deleteManifestKey(key);
    while (manifestCache.size >= MANIFEST_CACHE_MAX || manifestCacheBytes + bytes > MANIFEST_CACHE_MAX_BYTES) {
      const oldest = manifestCache.keys().next().value;
      if (!oldest) break;
      deleteManifestKey(oldest);
    }
    manifestCache.set(key, { body, bytes, contentType, at: Date.now() });
    manifestCacheBytes += bytes;
  };

  const putSegCache = (key: string, entry: SegEntry): void => {
    if (entry.body.length > SEG_MAX_SINGLE) return;
    const prev = segCache.get(key);
    if (prev) {
      segCacheBytes -= prev.body.length;
      segCache.delete(key);
    }
    while (segCache.size >= SEG_CACHE_MAX_ITEMS || segCacheBytes + entry.body.length > SEG_CACHE_MAX_BYTES) {
      const oldest = segCache.keys().next().value;
      if (!oldest) break;
      const old = segCache.get(oldest);
      segCache.delete(oldest);
      if (old) segCacheBytes -= old.body.length;
    }
    segCache.set(key, entry);
    segCacheBytes += entry.body.length;
  };

  const getSegCache = (key: string): SegEntry | null => {
    const hit = segCache.get(key);
    if (!hit) return null;
    if (Date.now() - hit.at >= SEG_CACHE_TTL) {
      segCache.delete(key);
      segCacheBytes -= hit.body.length;
      return null;
    }
    segCache.delete(key);
    segCache.set(key, hit);
    return hit;
  };

  const prefetchSegment = (segUrl: string, m: ReqMeta): void => {
    const key = segKeyOf(segUrl, m);
    if (getSegCache(key) || segInflight.has(key)) return;
    const job = (async (): Promise<SegEntry | null> => {
      try {
        const host = hostOfUrl(segUrl);
        if (!host) return null;
        const upstream = await streamRequest(segUrl, {
          headers: buildReqHeaders(m),
          timeoutMs: 12_000,
          dispatcher: dispatcherFor?.(host)
        });
        const clen = Number(upstream.headers.get('content-length') ?? 0) || 0;
        if (upstream.status >= 400 || !upstream.body || clen > SEG_MAX_SINGLE) {
          await upstream.body?.cancel().catch(() => undefined);
          return null;
        }
        const buf = await readReaderCapped(upstream.body.getReader(), SEG_MAX_SINGLE);
        if (!buf || !buf.length) return null;
        const ctype = (upstream.headers.get('content-type') ?? '').toLowerCase();
        const maybeImg = isImageStreamUrl(segUrl) || ctype.startsWith('image/') || isPngBytes(buf);
        const ts = maybeImg && isPngBytes(buf) ? unpackPngTs(buf) : null;
        const entry: SegEntry = ts
          ? { body: ts, contentType: 'video/mp2t', at: Date.now() }
          : { body: buf, contentType: upstream.headers.get('content-type') ?? 'application/octet-stream', at: Date.now() };
        putSegCache(key, entry);
        return entry;
      } catch {
        return null;
      } finally {
        segInflight.delete(key);
      }
    })();
    segInflight.set(key, job);
    void job;
  };

  const triggerLookahead = (key: string): void => {
    let cur = nextSegMap.get(key);
    for (let i = 0; i < 3 && cur; i++) {
      prefetchSegment(cur.url, cur.meta);
      cur = nextSegMap.get(segKeyOf(cur.url, cur.meta));
    }
  };

  const primeVodSegments = (rawText: string, finalUrl: string, m: ReqMeta, count = 3): void => {
    const { initUrl, segUrls } = extractVodSegments(rawText, finalUrl);
    const baseHost = hostOfUrl(finalUrl);
    const metaFor = (u: string): ReqMeta => ({ ...m, ck: sameHostCookie(u, baseHost, m.ck) });
    for (let i = 0; i + 1 < segUrls.length; i++) {
      const k = segKeyOf(segUrls[i], metaFor(segUrls[i]));
      if (nextSegMap.size >= NEXT_SEG_MAX && !nextSegMap.has(k)) {
        const oldest = nextSegMap.keys().next().value;
        if (oldest) nextSegMap.delete(oldest);
      }
      nextSegMap.set(k, { url: segUrls[i + 1], meta: metaFor(segUrls[i + 1]) });
    }
    if (initUrl) prefetchSegment(initUrl, metaFor(initUrl));
    for (let i = 0; i < Math.min(count, segUrls.length); i++) prefetchSegment(segUrls[i], metaFor(segUrls[i]));
  };

  const cacheAndPrimeManifest = (
    targetUrl: string,
    finalUrl: string,
    rawText: string,
    m: ReqMeta,
    pin: string,
    alsoSeedKey: boolean,
    depth: number
  ): void => {
    const clean = rawText.replace(/^\uFEFF/, '');
    const cacheKey = manifestKeyOf(targetUrl, m, pin);
    const seedKey = alsoSeedKey ? seedKeyOf(targetUrl, pin, m.ck) : '';
    if (clean.trimStart().startsWith('#EXTM3U')) {
      const rewritten = rewriteM3u8(rawText, finalUrl, m.ua, m.ref, m.origin, pin, m.ck);
      if (HLS_CACHEABLE_RE.test(rawText)) {
        putManifestCache(cacheKey, rewritten, 'application/vnd.apple.mpegurl; charset=utf-8');
        if (seedKey) putManifestCache(seedKey, rewritten, 'application/vnd.apple.mpegurl; charset=utf-8');
      }
      if (HLS_ENDLIST_RE.test(rawText)) {
        primeVodSegments(rawText, finalUrl, m, 2);
      } else if (HLS_MASTER_RE.test(rawText)) {
        const bestVar = pickBestHlsVariant(parseHlsMaster(rawText, finalUrl));
        if (bestVar?.url && bestVar.url !== targetUrl) {
          const varCk = sameHostCookie(bestVar.url, hostOfUrl(finalUrl), m.ck);
          prewarm(
            bestVar.url,
            {
              ...(m.ua ? { 'user-agent': m.ua } : {}),
              ...(m.ref ? { referer: m.ref } : {}),
              ...(m.origin ? { origin: m.origin } : {}),
              ...(varCk ? { cookie: varCk } : {})
            },
            pin,
            depth + 1
          );
        }
      }
      return;
    }
    if (MPD_TAG_RE.test(clean) && !MPD_DYN_RE.test(clean)) {
      const rewrittenMpd = rewriteMpd(rawText, finalUrl, m.ua, m.ref, m.origin, pin, m.ck);
      putManifestCache(cacheKey, rewrittenMpd, 'application/dash+xml; charset=utf-8');
      if (seedKey) putManifestCache(seedKey, rewrittenMpd, 'application/dash+xml; charset=utf-8');
    }
  };

  const metaFromHeaders = (h: Record<string, string>): ReqMeta => {
    const ref = h.referer ?? '';
    return { ua: h['user-agent'] ?? '', ref, origin: deriveOrigin(h.origin ?? '', ref), ck: h.cookie ?? '' };
  };

  const prewarm = (targetUrl: string, reqHeaders: Record<string, string> = {}, pin = '', depth = 0): void => {
    if (depth > PREWARM_MAX_DEPTH || !HTTP_RE.test(targetUrl)) return;
    const m = metaFromHeaders(reqHeaders);
    const cacheKey = manifestKeyOf(targetUrl, m, pin);
    const existing = manifestCache.get(cacheKey);
    if (
      (existing && Date.now() - existing.at < MANIFEST_CACHE_TTL) ||
      prewarmInflight.has(cacheKey) ||
      prewarmInflight.size >= PREWARM_INFLIGHT_MAX
    ) {
      return;
    }
    prewarmInflight.add(cacheKey);
    void (async () => {
      try {
        const host = hostOfUrl(targetUrl);
        if (!host) return;
        const upstream = await streamRequest(targetUrl, {
          headers: buildReqHeaders(m),
          timeoutMs: 6000,
          dispatcher: dispatcherFor?.(host)
        });
        if (upstream.status >= 400 || !upstream.body) {
          await upstream.body?.cancel().catch(() => undefined);
          return;
        }
        const ctype = (upstream.headers.get('content-type') ?? '').toLowerCase();
        const finalUrl = upstream.url && HTTP_RE.test(upstream.url) ? upstream.url : targetUrl;
        const looksManifest =
          ctype.includes('mpegurl') ||
          ctype.includes('dash+xml') ||
          M3U8_EXT_RE.test(targetUrl) ||
          M3U8_EXT_RE.test(finalUrl) ||
          MPD_EXT_RE.test(targetUrl) ||
          MPD_EXT_RE.test(finalUrl);
        if (!looksManifest) {
          await upstream.body.cancel().catch(() => undefined);
          return;
        }
        const buf = await readReaderCapped(upstream.body.getReader(), M3U8_MAX_BYTES);
        if (buf && buf.length) cacheAndPrimeManifest(targetUrl, finalUrl, buf.toString('utf8'), m, pin, false, depth);
      } catch {
        /* pre-warm is best-effort */
      } finally {
        prewarmInflight.delete(cacheKey);
      }
    })();
  };

  const seedManifest = (
    targetUrl: string,
    rawText: string,
    reqHeaders: Record<string, string> = {},
    pin = ''
  ): void => {
    if (!HTTP_RE.test(targetUrl) || !rawText || rawText.length > M3U8_MAX_BYTES) return;
    cacheAndPrimeManifest(targetUrl, targetUrl, rawText, metaFromHeaders(reqHeaders), pin, true, 0);
  };

  const handler = async (req: Request, res: Response): Promise<void> => {
    applyCorsHeaders(req, res);
    const target = String(req.query.url ?? '');
    if (!HTTP_RE.test(target)) {
      res.status(400).json({ error: 'missing or invalid url' });
      return;
    }
    const isHead = req.method === 'HEAD';
    const ref = String(req.query.ref ?? req.query.referer ?? '');
    const m: ReqMeta = {
      ua: String(req.query.ua ?? req.query.UA ?? ''),
      ref,
      origin: deriveOrigin(String(req.query.origin ?? ''), ref),
      ck: String(req.query.ck ?? '')
    };
    const pin = String(req.query.pin ?? '');
    const cacheKey = manifestKeyOf(target, m, pin);
    const segKey = segKeyOf(target, m);

    if (req.method === 'GET' || isHead) {
      const seedKey = seedKeyOf(target, pin, m.ck);
      const hit = manifestCache.get(cacheKey) ?? manifestCache.get(seedKey);
      if (hit && Date.now() - hit.at < MANIFEST_CACHE_TTL) {
        res
          .status(200)
          .setHeader('access-control-allow-origin', '*')
          .setHeader('access-control-expose-headers', CORS_EXPOSE_HEADERS)
          .setHeader('cache-control', 'no-store')
          .setHeader('content-type', hit.contentType)
          .setHeader('content-length', String(hit.bytes));
        if (isHead) res.end();
        else res.send(hit.body);
        return;
      }
      if (hit) {
        deleteManifestKey(cacheKey);
        deleteManifestKey(seedKey);
      }

      let segHit = getSegCache(segKey);
      if (!segHit && !isHead) {
        const pending = segInflight.get(segKey);
        if (pending) segHit = await pending;
      }
      if (segHit) {
        if (!isHead) triggerLookahead(segKey);
        sendRangePayload(res, segHit.body, segHit.contentType, req.header('range'), 'private, max-age=300', isHead);
        return;
      }
    }

    const clientRange = req.header('range');
    const maybeImage = isImageStreamUrl(target);
    const headers = buildReqHeaders(m, clientRange && !maybeImage ? clientRange : undefined);
    const ac = new AbortController();
    let activeReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    res.on('close', () => {
      if (!res.writableEnded) {
        ac.abort();
        void activeReader?.cancel().catch(() => undefined);
      }
    });
    res.socket?.setNoDelay(true);

    try {
      const disp = dispatcherFor?.(hostOfUrl(target));
      const fetchUpstream = async (reqHeaders: Record<string, string>, method: 'GET' | 'HEAD' = 'GET') => {
        const maxAttempts = req.method === 'GET' || isHead ? 3 : 1;
        const backoffs = [110, 260];
        for (let attempt = 0; ; attempt++) {
          try {
            const resUp = await streamRequest(target, { method, headers: reqHeaders, timeoutMs: 15000, signal: ac.signal, dispatcher: disp });
            const retryable =
              resUp.status === 429 || resUp.status === 500 || resUp.status === 502 || resUp.status === 503 || resUp.status === 504;
            if (attempt + 1 < maxAttempts && retryable) {
              await resUp.body?.cancel().catch(() => undefined);
              await new Promise<void>((r) => setTimeout(r, backoffs[attempt] ?? 250));
              if (ac.signal.aborted) return resUp;
              continue;
            }
            return resUp;
          } catch (err) {
            if (attempt + 1 < maxAttempts && !ac.signal.aborted) {
              await new Promise<void>((r) => setTimeout(r, backoffs[attempt] ?? 250));
              if (!ac.signal.aborted) continue;
            }
            throw err;
          }
        }
      };

      if (isHead) {
        let headUp = await fetchUpstream(headers, 'HEAD');
        let usedRangeFallback = false;
        if (headUp.status === 405 || headUp.status === 501) {
          await headUp.body?.cancel().catch(() => undefined);
          usedRangeFallback = !headers.range;
          headUp = await fetchUpstream(headers.range ? headers : { ...headers, range: 'bytes=0-0' }, 'GET');
        }
        await headUp.body?.cancel().catch(() => undefined);
        const cr = headUp.headers.get('content-range');
        const fallbackMatch = usedRangeFallback && headUp.status === 206 && cr ? HEAD_RANGE_RE.exec(cr.trim()) : null;
        res.status(fallbackMatch ? 200 : headUp.status);
        res.setHeader('access-control-allow-origin', '*');
        res.setHeader('access-control-expose-headers', CORS_EXPOSE_HEADERS);
        res.setHeader('accept-ranges', headUp.headers.get('accept-ranges') ?? 'bytes');
        const ct = headUp.headers.get('content-type');
        if (ct) res.setHeader('content-type', ct);
        if (fallbackMatch) {
          res.setHeader('content-length', fallbackMatch[1]);
        } else {
          for (const h of ['content-length', 'content-range']) {
            const v = headUp.headers.get(h);
            if (v) res.setHeader(h, v);
          }
        }
        res.end();
        return;
      }

      let upstream = await fetchUpstream(headers, 'GET');
      let ctype = (upstream.headers.get('content-type') ?? '').toLowerCase();
      if (upstream.status === 206 && ctype.startsWith('image/') && headers.range) {
        await upstream.body?.cancel().catch(() => undefined);
        const retryHeaders = { ...headers };
        delete retryHeaders.range;
        upstream = await streamRequest(target, { headers: retryHeaders, timeoutMs: 15000, signal: ac.signal, dispatcher: disp });
        ctype = (upstream.headers.get('content-type') ?? '').toLowerCase();
      }
      if (!upstream.body) {
        res.status(upstream.status).setHeader('access-control-allow-origin', '*').end();
        return;
      }

      const reader = upstream.body.getReader();
      activeReader = reader;

      // Sniff >= 8 leading bytes to detect HLS/DASH manifests and PNG-disguised TS.
      const headChunks: Uint8Array[] = [];
      let headLen = 0;
      while (headLen < 8) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || !value.length) continue;
        headChunks.push(value);
        headLen += value.length;
      }
      if (!headLen) {
        res.status(upstream.status).setHeader('access-control-allow-origin', '*').end();
        return;
      }
      const firstBuf =
        headChunks.length === 1
          ? Buffer.isBuffer(headChunks[0])
            ? headChunks[0]
            : Buffer.from(headChunks[0].buffer, headChunks[0].byteOffset, headChunks[0].byteLength)
          : Buffer.concat(headChunks, headLen);
      const finalUrl = upstream.url && HTTP_RE.test(upstream.url) ? upstream.url : target;
      const headText = firstBuf.subarray(0, Math.min(firstBuf.length, 64)).toString('utf8').replace(/^\uFEFF/, '').trimStart();
      const looksM3u8 =
        upstream.status < 400 &&
        (ctype.includes('mpegurl') || M3U8_EXT_RE.test(target) || M3U8_EXT_RE.test(finalUrl) || headText.startsWith('#EXTM3U'));
      const looksMpd =
        !looksM3u8 &&
        upstream.status < 400 &&
        (ctype.includes('dash+xml') || MPD_EXT_RE.test(target) || MPD_EXT_RE.test(finalUrl) || MPD_HEAD_RE.test(headText));

      if (looksMpd || looksM3u8) {
        const full = await readReaderCapped(reader, M3U8_MAX_BYTES, firstBuf);
        if (full === null) {
          res.status(502).json({ error: looksMpd ? 'proxied manifest too large' : 'proxied playlist too large' });
          return;
        }
        const rawText = full.toString('utf8');
        const rewritten = looksMpd
          ? rewriteMpd(rawText, finalUrl, m.ua, m.ref, m.origin, pin, m.ck)
          : rewriteM3u8(rawText, finalUrl, m.ua, m.ref, m.origin, pin, m.ck);
        const outType = looksMpd ? 'application/dash+xml; charset=utf-8' : 'application/vnd.apple.mpegurl; charset=utf-8';
        if (req.method === 'GET') {
          if (looksMpd ? !MPD_DYN_RE.test(rawText) : HLS_CACHEABLE_RE.test(rawText)) {
            putManifestCache(cacheKey, rewritten, outType);
          }
          if (looksM3u8 && HLS_ENDLIST_RE.test(rawText)) primeVodSegments(rawText, finalUrl, m, 3);
        }
        res
          .status(upstream.status)
          .setHeader('access-control-allow-origin', '*')
          .setHeader('access-control-expose-headers', CORS_EXPOSE_HEADERS)
          .setHeader('cache-control', 'no-store')
          .setHeader('content-type', outType)
          .setHeader('content-length', String(Buffer.byteLength(rewritten)))
          .send(rewritten);
        return;
      }

      const looksPng = ctype.startsWith('image/') || maybeImage || (firstBuf.length >= 8 && firstBuf.subarray(0, 8).equals(PNG_SIG));
      if (looksPng && upstream.status < 400) {
        triggerLookahead(segKey);
        const full = await readReaderCapped(reader, UNPNG_MAX_BYTES, firstBuf);
        if (full === null) {
          res.status(502).json({ error: 'proxied image payload too large' });
          return;
        }
        const ts = isPngBytes(full) ? unpackPngTs(full) : null;
        if (ts) {
          sendRangePayload(res, ts, 'video/mp2t', clientRange, null, false);
          return;
        }
        res
          .status(upstream.status)
          .setHeader('access-control-allow-origin', '*')
          .setHeader('access-control-expose-headers', CORS_EXPOSE_HEADERS)
          .setHeader('content-type', upstream.headers.get('content-type') ?? 'application/octet-stream')
          .setHeader('content-length', String(full.length))
          .end(full);
        return;
      }

      const isImmutableSegment =
        (upstream.status === 200 || upstream.status === 206) && (IMMUTABLE_SEG_RE.test(target) || VIDEO_MP2T_RE.test(ctype));
      if (isImmutableSegment) triggerLookahead(segKey);
      res.status(upstream.status);
      res.setHeader('access-control-allow-origin', '*');
      res.setHeader('access-control-expose-headers', CORS_EXPOSE_HEADERS);
      res.setHeader('accept-ranges', upstream.headers.get('accept-ranges') ?? 'bytes');
      res.setHeader('cache-control', isImmutableSegment ? 'private, max-age=300' : 'no-store');
      for (const h of ['content-type', 'content-length', 'content-range']) {
        const v = upstream.headers.get(h);
        if (v) res.setHeader(h, v);
      }
      res.socket?.setNoDelay?.(true);
      res.flushHeaders();

      const waitDrain = (): Promise<void> =>
        new Promise<void>((resolve) => {
          const onDone = (): void => {
            res.off('drain', onDone);
            res.off('close', onDone);
            resolve();
          };
          res.once('drain', onDone);
          res.once('close', onDone);
        });

      if (!res.writableEnded && !ac.signal.aborted && firstBuf.length && !res.write(firstBuf)) {
        await waitDrain();
      }
      try {
        for (;;) {
          if (res.writableEnded || ac.signal.aborted) break;
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.length && !res.write(value)) {
            await waitDrain();
          }
        }
        if (!res.writableEnded) res.end();
      } catch (err) {
        log.debug({ err }, 'proxy stream error');
        if (!res.writableEnded) res.end();
      }
    } catch (err) {
      if (ac.signal.aborted) {
        if (!res.writableEnded) res.end();
        return;
      }
      log.warn({ err, target }, 'proxy request failed');
      if (!res.headersSent) res.status(502).json({ error: 'upstream failed' });
      else res.end();
    } finally {
      if (activeReader) {
        void activeReader.cancel().catch(() => undefined);
        activeReader = null;
      }
    }
  };
  return Object.assign(handler, { prewarm, seedManifest });
}
