import type { Request, Response } from 'express';
import type { Readable } from 'node:stream';
import { ByteLruCache } from './cache';
import { abortableDelay, applyCorsHeaders, CORS_EXPOSE_HEADERS, setBoundedMap, type Dispatcher, type Logger } from './util';
import { findTsSyncOffset, isImageStreamUrl, isIsoBmffBytes, isPngBytes, unpackPngTs, UNPNG_MAX_BYTES } from './unpng';
import { SsrfError, isBlockedProxyTarget, isLoopbackUrl } from './ssrf';
import {
  HTTP_RE,
  M3U8_EXT_RE,
  MPD_DYN_RE,
  MPD_EXT_RE,
  MPD_HEAD_RE,
  MPD_TAG_RE,
  NEXT_SEG_MAX,
  extractDashPrimeUrls,
  extractHlsKeyUrls,
  deriveOrigin,
  hostOfUrl,
  makeChildHeaders,
  pickDefaultHlsAudioUrl,
  pickPeakHlsVariant,
  rewriteAndExtractM3u8,
  rewriteAndExtractM3u8Js,
  rewriteM3u8,
  rewriteM3u8Js,
  rewriteMpd,
  rewriteMpdJs,
  sameHostCookie,
  sortHlsMasterHighestFirst,
  sortMpdHighestFirst,
  type ReqMeta
} from './proxy/manifests';
import {
  BYTES_PREFIX_RE,
  applyProxySecurityHeaders,
  buildReqHeaders,
  discardBody,
  isLoopbackClient,
  isRangedBinaryEligible,
  metaFromHeaders,
  parseContentRange,
  proxyStreamRequest,
  readNodeCapped,
  readNodePrefix,
  resolveProxyAcceptRanges,
  sanitizeProxyContentType,
  sendRangePayload,
  unpackSegIfPng,
  waitWithSignal,
  type SegEntry
} from './proxy/upstream';
import {
  RANGE_CHUNK_SIZE,
  RANGE_MIN_FILE_BYTES,
  RANGE_PREFETCH_CHUNKS,
  RangeRing,
  chunkKeyOf
} from './proxy/range-ring';
import { parseByteRange } from './util';

export {
  isBlockedProxyTarget,
  sortHlsMasterHighestFirst,
  pickDefaultHlsAudioUrl,
  sortMpdHighestFirst,
  extractDashPrimeUrls,
  rewriteM3u8,
  rewriteM3u8Js,
  rewriteAndExtractM3u8Js,
  rewriteMpd,
  rewriteMpdJs,
  resolveProxyAcceptRanges
};

/**
 * Streaming proxy: relays media URLs (Range, Referer/UA/Cookie), unpacks
 * PNG-disguised MPEG-TS streams (`unpng`), rewrites HLS/DASH manifests, and
 * prewarms/prefetches upcoming VOD segments into bounded RAM caches.
 */

const M3U8_MAX_BYTES = 4 * 1024 * 1024;
const MANIFEST_CACHE_TTL = 120_000;
const MANIFEST_CACHE_MAX = 64;
const MANIFEST_CACHE_MAX_BYTES = 24 * 1024 * 1024;
const PREWARM_INFLIGHT_MAX = 24;
const PREWARM_MAX_DEPTH = 2;
const SEG_CACHE_TTL = 180_000;
const SEG_CACHE_MAX_ITEMS = 28;
const SEG_CACHE_MAX_BYTES = 128 * 1024 * 1024;
const SEG_MAX_SINGLE = 28 * 1024 * 1024;
const HEAD_RANGE_RE = /^bytes\s+0-0\/(\d+)$/i;
const M3U8_HEAD_RE = /^\s*#EXTM3U/;
const IMMUTABLE_SEG_RE = /\.(ts|m4s|mp4|m4v|aac|m4a|vtt|srt)(\?|#|$)/i;
const VIDEO_MP2T_RE = /^video\/mp2t/i;
const LIVE_PREWARM_MANIFEST_TTL = 3_000;
const PREWARM_TIMEOUT_MS = 6_000;

interface ManifestEntry {
  body: string;
  bytes: number;
  contentType: string;
  pin?: string;
  prewarmed?: boolean;
}

export interface ProxyStats {
  hits: number;
  misses: number;
  hitRate: number;
  segCacheBytes: number;
  rangeCacheBytes: number;
  rangeHits: number;
  rangeCoalesced: number;
  prewarmHits: number;
}

export type ProxyHandler = ((req: Request, res: Response) => Promise<void>) & {
  prewarm: (targetUrl: string, reqHeaders?: Record<string, string>, pin?: string, opts?: { allowLoopback?: boolean }) => void;
  prewarmStream: (url: string, headers?: Record<string, string>, pin?: string, opts?: { allowLoopback?: boolean }) => Promise<boolean>;
  seedManifest: (targetUrl: string, rawText: string, reqHeaders?: Record<string, string>, pin?: string, opts?: { allowLoopback?: boolean }) => void;
  stats: () => ProxyStats;
};

/** dispatcherFor lets a site opt out of WARP (per-host rule). */
export function proxyHandler(log: Logger, dispatcherFor?: (host: string) => Dispatcher | undefined): ProxyHandler {
  const manifestCache = new ByteLruCache<ManifestEntry>({
    maxItems: MANIFEST_CACHE_MAX,
    maxBytes: MANIFEST_CACHE_MAX_BYTES,
    ttlMs: MANIFEST_CACHE_TTL,
    maxSingleBytes: M3U8_MAX_BYTES
  });
  const manifestInflight = new Map<string, Promise<{ body: string; contentType: string; status: number; pin: string } | null>>();
  const segCache = new ByteLruCache<SegEntry>({
    maxItems: SEG_CACHE_MAX_ITEMS,
    maxBytes: SEG_CACHE_MAX_BYTES,
    ttlMs: SEG_CACHE_TTL,
    maxSingleBytes: SEG_MAX_SINGLE
  });
  const segInflight = new Map<string, Promise<SegEntry | null>>();
  const nextSegMap = new Map<string, { url: string; meta: ReqMeta; durMs: number }>();
  const prewarmInflight = new Map<string, Promise<boolean>>();
  const prewarmManifestReady = new Map<string, { promise: Promise<void>; resolve: () => void }>();
  const ring = new RangeRing(dispatcherFor);

  let proxyHits = 0;
  let proxyMisses = 0;
  let avgSegFetchMs = 0;

  const metaKeyOf = (u: string, m: ReqMeta): string => `${u}\0${m.ua}\0${m.ref}\0${m.origin}\0${m.ck}`;
  const seedKeyOf = (u: string, ck: string): string => `seed:${u}\0${ck}`;

  const putManifestCache = (
    key: string, body: string, contentType: string, opts?: { ttlMs?: number; prewarmed?: boolean; pin?: string }
  ): void => {
    const bytes = Buffer.byteLength(body);
    manifestCache.set(
      key,
      { body, bytes, contentType, ...(opts?.pin ? { pin: opts.pin } : {}), ...(opts?.prewarmed ? { prewarmed: true } : {}) },
      bytes,
      opts?.ttlMs ?? MANIFEST_CACHE_TTL
    );
  };

  const prefetchSegment = (
    segUrl: string, m: ReqMeta, allowLoopback = false, opts?: { prewarmed?: boolean; signal?: AbortSignal }
  ): Promise<SegEntry | null> => {
    const key = metaKeyOf(segUrl, m);
    const cached = segCache.get(key);
    if (cached) return Promise.resolve(cached);
    const existing = segInflight.get(key);
    if (existing) return opts?.signal ? waitWithSignal(existing, opts.signal) : existing;
    if (opts?.signal?.aborted || !hostOfUrl(segUrl) || isBlockedProxyTarget(segUrl, { allowLoopback })) {
      return Promise.resolve(null);
    }
    const runSeg = async (): Promise<SegEntry | null> => {
      let activeSegBody: Readable | null = null;
      const onAbort = (): void => { if (activeSegBody) discardBody(activeSegBody); };
      opts?.signal?.addEventListener('abort', onAbort, { once: true });
      try {
        const t0 = Date.now();
        const upstream = await proxyStreamRequest(segUrl, {
          headers: buildReqHeaders(m),
          timeoutMs: opts?.signal ? PREWARM_TIMEOUT_MS : 12_000,
          bodyTimeoutMs: 15_000,
          signal: opts?.signal,
          allowLoopback,
          dispatcherFor
        });
        activeSegBody = upstream.body;
        const clen = Number(upstream.headers['content-length'] ?? 0) || 0;
        if (upstream.status >= 400 || clen > SEG_MAX_SINGLE) { discardBody(upstream.body); return null; }
        const buf = await readNodeCapped(upstream.body, SEG_MAX_SINGLE);
        if (opts?.signal?.aborted || !buf || !buf.length) return null;
        const fetchMs = Math.max(1, Date.now() - t0);
        avgSegFetchMs = avgSegFetchMs > 0 ? avgSegFetchMs * 0.7 + fetchMs * 0.3 : fetchMs;
        const entry = unpackSegIfPng(segUrl, (upstream.headers['content-type'] ?? '').toLowerCase(), buf, upstream.headers['content-type'], opts?.prewarmed);
        segCache.set(key, entry, entry.body.length);
        return entry;
      } catch {
        return null;
      } finally {
        opts?.signal?.removeEventListener('abort', onAbort);
        if (activeSegBody && !activeSegBody.destroyed && !activeSegBody.readableEnded) discardBody(activeSegBody);
      }
    };
    const job = runSeg().finally(() => { if (segInflight.get(key) === job) segInflight.delete(key); });
    segInflight.set(key, job);
    return job;
  };

  const adaptiveLookaheadDepth = (durMs: number): number => {
    if (avgSegFetchMs <= 0) return 4;
    const ratio = avgSegFetchMs / Math.max(1000, durMs);
    return ratio < 0.15 ? 3 : ratio < 0.35 ? 4 : ratio < 0.65 ? 5 : 6;
  };

  const triggerLookahead = (key: string, allowLoopback = false): void => {
    let cur = nextSegMap.get(key);
    if (!cur) return;
    const depth = adaptiveLookaheadDepth(cur.durMs);
    for (let i = 0; i < depth && cur; i++) {
      void prefetchSegment(cur.url, cur.meta, allowLoopback);
      cur = nextSegMap.get(metaKeyOf(cur.url, cur.meta));
    }
  };

  const primeExtractedSegments = (
    extracted: { initUrl: string | null; segUrls: string[]; avgDurMs: number; keyUrls?: string[] },
    finalUrl: string, m: ReqMeta, count = 3, allowLoopback = false,
    opts?: { prewarmed?: boolean; signal?: AbortSignal; isLive?: boolean }
  ): Promise<void> => {
    const { initUrl, segUrls, avgDurMs, keyUrls } = extracted;
    const baseHost = hostOfUrl(finalUrl);
    const metaCache = new Map<string, ReqMeta>();
    const metaFor = (u: string): ReqMeta => {
      let mm = metaCache.get(u);
      if (!mm) {
        mm = { ...m, ck: sameHostCookie(u, baseHost, m.ck) };
        metaCache.set(u, mm);
      }
      return mm;
    };
    const limit = Math.min(segUrls.length - 1, NEXT_SEG_MAX);
    for (let i = 0; i < limit; i++) {
      setBoundedMap(nextSegMap, metaKeyOf(segUrls[i], metaFor(segUrls[i])), { url: segUrls[i + 1], meta: metaFor(segUrls[i + 1]), durMs: avgDurMs }, NEXT_SEG_MAX);
    }
    const criticalTasks: Array<Promise<SegEntry | null>> = [];
    if (keyUrls?.length) for (const ku of keyUrls) criticalTasks.push(prefetchSegment(ku, metaFor(ku), allowLoopback, opts));
    if (initUrl) criticalTasks.push(prefetchSegment(initUrl, metaFor(initUrl), allowLoopback, opts));
    const initialCount = Math.max(count, adaptiveLookaheadDepth(avgDurMs));
    const toPrime = opts?.isLive
      ? segUrls.slice(Math.max(0, segUrls.length - Math.min(3, Math.max(1, count))))
      : segUrls.slice(0, Math.min(initialCount, segUrls.length));
    for (let i = 0; i < toPrime.length; i++) {
      const segTask = prefetchSegment(toPrime[i], metaFor(toPrime[i]), allowLoopback, i === 0 ? opts : opts?.prewarmed ? { prewarmed: true } : undefined);
      if (i === 0) criticalTasks.push(segTask);
    }
    return criticalTasks.length ? Promise.allSettled(criticalTasks).then(() => undefined) : Promise.resolve();
  };

  const primeDashUrls = (rawMpd: string, finalUrl: string, m: ReqMeta, allowLoopback = false, opts?: { prewarmed?: boolean; signal?: AbortSignal }): Promise<void> => {
    const primeUrls = extractDashPrimeUrls(rawMpd, finalUrl);
    if (!primeUrls.length) return Promise.resolve();
    const baseHost = hostOfUrl(finalUrl);
    const metaFor = (u: string): ReqMeta => ({ ...m, ck: sameHostCookie(u, baseHost, m.ck) });
    return Promise.allSettled(primeUrls.map((u) => prefetchSegment(u, metaFor(u), allowLoopback, opts))).then(() => undefined);
  };

  const prewarmHlsMasterChildren = (
    rawText: string, finalUrl: string, excludeUrl: string, m: ReqMeta, pin: string, depth: number, allowLoopback: boolean, signal?: AbortSignal
  ): Promise<boolean> => {
    const bestVar = pickPeakHlsVariant(rawText, finalUrl);
    const audioUrl = pickDefaultHlsAudioUrl(rawText, finalUrl, bestVar?.audioGroup ?? '');
    const baseHost = hostOfUrl(finalUrl);
    const tasks: Array<Promise<unknown>> = [];
    if (bestVar?.url && bestVar.url !== excludeUrl) {
      tasks.push(prewarmStreamInternal(bestVar.url, makeChildHeaders(m, baseHost, bestVar.url), pin, depth, signal, allowLoopback));
    }
    if (audioUrl && audioUrl !== excludeUrl && audioUrl !== bestVar?.url) {
      tasks.push(prewarmStreamInternal(audioUrl, makeChildHeaders(m, baseHost, audioUrl), pin, depth, signal, allowLoopback));
    }
    return tasks.length ? Promise.allSettled(tasks).then(() => true) : Promise.resolve(true);
  };

  const cacheAndPrimeManifest = (
    targetUrl: string, finalUrl: string, rawText: string, m: ReqMeta, pin: string, alsoSeedKey: boolean,
    depth: number, allowLoopback = false, prewarmed = false, signal?: AbortSignal, onManifestCached?: () => void
  ): Promise<boolean> => {
    const clean = rawText.replace(/^\uFEFF/, '');
    const cacheKey = metaKeyOf(targetUrl, m);
    const seedKey = alsoSeedKey ? seedKeyOf(targetUrl, m.ck) : '';
    const childAllowLoopback = allowLoopback && isLoopbackUrl(targetUrl) && isLoopbackUrl(finalUrl);
    if (M3U8_HEAD_RE.test(clean)) {
      const combined = rewriteAndExtractM3u8(rawText, finalUrl, m.ua, m.ref, m.origin, pin, m.ck);
      const keyUrls = extractHlsKeyUrls(rawText, finalUrl);
      const rewrittenText = combined.isMaster ? sortHlsMasterHighestFirst(combined.rewritten) : combined.rewritten;
      const cacheOpts = combined.isVod || combined.isMaster
        ? { prewarmed, pin }
        : prewarmed
          ? { ttlMs: LIVE_PREWARM_MANIFEST_TTL, prewarmed: true, pin }
          : null;
      if (cacheOpts) {
        putManifestCache(cacheKey, rewrittenText, 'application/vnd.apple.mpegurl; charset=utf-8', cacheOpts);
        if (seedKey) putManifestCache(seedKey, rewrittenText, 'application/vnd.apple.mpegurl; charset=utf-8', cacheOpts);
      }
      onManifestCached?.();
      if (combined.isVod) return primeExtractedSegments({ ...combined, keyUrls }, finalUrl, m, 3, childAllowLoopback, { prewarmed, signal }).then(() => true);
      if (combined.isMaster) return prewarmHlsMasterChildren(rawText, finalUrl, targetUrl, m, pin, depth + 1, childAllowLoopback, signal);
      if (prewarmed) return primeExtractedSegments({ ...combined, keyUrls }, finalUrl, m, 3, childAllowLoopback, { prewarmed: true, signal, isLive: true }).then(() => true);
      return Promise.resolve(Boolean(cacheOpts));
    }
    if (MPD_TAG_RE.test(clean)) {
      const isDynamic = MPD_DYN_RE.test(clean);
      const cacheOpts = !isDynamic
        ? { prewarmed, pin }
        : prewarmed
          ? { ttlMs: LIVE_PREWARM_MANIFEST_TTL, prewarmed: true, pin }
          : null;
      if (cacheOpts) {
        const rewrittenMpd = sortMpdHighestFirst(rewriteMpd(rawText, finalUrl, m.ua, m.ref, m.origin, pin, m.ck));
        putManifestCache(cacheKey, rewrittenMpd, 'application/dash+xml; charset=utf-8', cacheOpts);
        if (seedKey) putManifestCache(seedKey, rewrittenMpd, 'application/dash+xml; charset=utf-8', cacheOpts);
        onManifestCached?.();
        if (!isDynamic) return primeDashUrls(rawText, finalUrl, m, childAllowLoopback, { prewarmed, signal }).then(() => true);
        return Promise.resolve(true);
      }
    }
    onManifestCached?.();
    return Promise.resolve(false);
  };

  const prewarmStreamInternal = (
    targetUrl: string, reqHeaders: Record<string, string> = {}, pin = '', depth = 0, parentSignal?: AbortSignal, allowLoopback = false
  ): Promise<boolean> => {
    if (depth > PREWARM_MAX_DEPTH || !HTTP_RE.test(targetUrl) || isBlockedProxyTarget(targetUrl, { allowLoopback }) || !hostOfUrl(targetUrl)) {
      return Promise.resolve(false);
    }
    const m = metaFromHeaders(reqHeaders);
    const cacheKey = metaKeyOf(targetUrl, m);
    const segKey = cacheKey;
    const chunk0Key = chunkKeyOf(segKey, 0);

    const existingManifest = manifestCache.get(cacheKey);
    if ((existingManifest && (!pin || existingManifest.pin === pin)) || (ring.getMeta(segKey) && ring.chunks.get(chunk0Key)) || segCache.get(segKey)) {
      return Promise.resolve(true);
    }
    const activeWarm = prewarmInflight.get(cacheKey);
    if (activeWarm) return activeWarm;
    if (prewarmInflight.size >= PREWARM_INFLIGHT_MAX || parentSignal?.aborted) return Promise.resolve(false);

    const isManifestUrl = M3U8_EXT_RE.test(targetUrl) || MPD_EXT_RE.test(targetUrl);
    let resolveManifestReady!: () => void;
    const manifestReadyEntry = {
      promise: new Promise<void>((r) => { resolveManifestReady = r; }),
      resolve: () => { resolveManifestReady(); }
    };
    prewarmManifestReady.set(cacheKey, manifestReadyEntry);

    const runPrewarm = async (): Promise<boolean> => {
      const ac = new AbortController();
      let activeBody: Readable | null = null;
      const onAbort = (): void => { if (activeBody) discardBody(activeBody); };
      const onParentAbort = (): void => ac.abort();
      ac.signal.addEventListener('abort', onAbort, { once: true });
      if (parentSignal) {
        if (parentSignal.aborted) ac.abort();
        else parentSignal.addEventListener('abort', onParentAbort, { once: true });
      }
      const timer = setTimeout(() => ac.abort(), PREWARM_TIMEOUT_MS);
      timer.unref?.();

      try {
        if (ac.signal.aborted) return false;
        if (isManifestUrl) {
          const upstream = await proxyStreamRequest(targetUrl, { headers: buildReqHeaders(m), timeoutMs: PREWARM_TIMEOUT_MS, signal: ac.signal, allowLoopback, dispatcherFor });
          activeBody = upstream.body;
          if (upstream.status >= 400) { discardBody(upstream.body); return false; }
          const ctype = (upstream.headers['content-type'] ?? '').toLowerCase();
          const finalUrl = upstream.url && HTTP_RE.test(upstream.url) ? upstream.url : targetUrl;
          const { buf: firstBuf, ended: prefixEnded } = await readNodePrefix(upstream.body, 8);
          if (ac.signal.aborted || !firstBuf.length) return false;
          const headText = firstBuf.subarray(0, Math.min(firstBuf.length, 64)).toString('utf8').replace(/^\uFEFF/, '').trimStart();
          const looksManifest =
            ctype.includes('mpegurl') || ctype.includes('dash+xml') || M3U8_EXT_RE.test(targetUrl) ||
            M3U8_EXT_RE.test(finalUrl) || MPD_EXT_RE.test(targetUrl) || MPD_EXT_RE.test(finalUrl) ||
            headText.startsWith('#EXTM3U') || MPD_HEAD_RE.test(headText);
          if (!looksManifest) { discardBody(upstream.body); return false; }
          const buf = await readNodeCapped(upstream.body, M3U8_MAX_BYTES, firstBuf, prefixEnded);
          if (ac.signal.aborted || !buf || !buf.length) return false;
          return await cacheAndPrimeManifest(targetUrl, finalUrl, buf.toString('utf8'), m, pin, true, depth, allowLoopback, true, ac.signal, manifestReadyEntry.resolve);
        }

        const existingRange = ring.inflight.get(chunk0Key);
        if (existingRange) {
          ring.rangeCoalesced += 1;
          existingRange.background = true;
          const buf = await waitWithSignal(existingRange.promise, ac.signal);
          if (buf && buf.length > 0) {
            const curChunk = ring.chunks.peek(chunk0Key);
            if (curChunk) curChunk.prewarmed = true;
            const curMeta = ring.meta.get(segKey);
            if (curMeta) curMeta.prewarmed = true;
            return true;
          }
          return false;
        }

        let manifestWarmed = false, segWarmed = false;
        let resolveMetaReady!: () => void;
        const metaReadyPromise = new Promise<void>((r) => { resolveMetaReady = r; });
        const runChunk0 = async (): Promise<Buffer | null> => {
          try {
            const upstream = await proxyStreamRequest(targetUrl, {
              method: 'GET',
              headers: buildReqHeaders(m, `bytes=0-${RANGE_CHUNK_SIZE - 1}`),
              timeoutMs: PREWARM_TIMEOUT_MS,
              signal: ac.signal,
              allowLoopback,
              dispatcherFor
            });
            activeBody = upstream.body;
            if (upstream.status >= 400) { discardBody(upstream.body); resolveMetaReady(); return null; }
            const ctype = (upstream.headers['content-type'] ?? '').toLowerCase();
            const finalUrl = upstream.url && HTTP_RE.test(upstream.url) ? upstream.url : targetUrl;
            const { buf: firstBuf, ended: prefixEnded } = await readNodePrefix(upstream.body, 8);
            if (ac.signal.aborted || !firstBuf.length) { resolveMetaReady(); return null; }
            const headText = firstBuf.subarray(0, Math.min(firstBuf.length, 64)).toString('utf8').replace(/^\uFEFF/, '').trimStart();
            const looksM3u8 = ctype.includes('mpegurl') || M3U8_EXT_RE.test(finalUrl) || headText.startsWith('#EXTM3U');
            const looksMpd = !looksM3u8 && (ctype.includes('dash+xml') || MPD_EXT_RE.test(finalUrl) || MPD_HEAD_RE.test(headText));

            if (looksM3u8 || looksMpd) {
              const cr = upstream.status === 206 ? parseContentRange(upstream.headers['content-range']) : null;
              if (upstream.status === 200 || (cr && cr.start === 0 && cr.end === cr.total - 1)) {
                const full = await readNodeCapped(upstream.body, M3U8_MAX_BYTES, firstBuf, prefixEnded);
                if (!ac.signal.aborted && full && full.length) {
                  manifestWarmed = await cacheAndPrimeManifest(targetUrl, finalUrl, full.toString('utf8'), m, pin, true, depth, allowLoopback, true, ac.signal, manifestReadyEntry.resolve);
                }
              } else {
                discardBody(upstream.body);
                manifestReadyEntry.resolve();
              }
              resolveMetaReady();
              return null;
            }
            manifestReadyEntry.resolve();

            if (upstream.status === 206) {
              const cr = parseContentRange(upstream.headers['content-range']);
              if (!cr || cr.start !== 0) { discardBody(upstream.body); resolveMetaReady(); return null; }
              const expectedLen = cr.end - cr.start + 1;
              if (expectedLen <= 0 || expectedLen > RANGE_CHUNK_SIZE || (cr.end !== RANGE_CHUNK_SIZE - 1 && cr.end !== cr.total - 1)) {
                discardBody(upstream.body);
                resolveMetaReady();
                return null;
              }
              const ar = (upstream.headers['accept-ranges'] ?? 'bytes').toLowerCase();
              ring.putMeta(segKey, {
                totalSize: cr.total,
                contentType: sanitizeProxyContentType(upstream.headers['content-type']).contentType,
                acceptRanges: ar !== 'none',
                at: Date.now(),
                prewarmed: true,
                finalUrl
              });
              resolveMetaReady();
              const chunkAllowLoopback = allowLoopback && isLoopbackUrl(targetUrl) && isLoopbackUrl(finalUrl);
              // Fire trailing MP4/MKV moov/Cues tail prefetch concurrently with chunk 0 so 4K seeks never stall
              if (firstBuf && firstBuf.length >= 64) {
                ring.maybePrefetchMp4Tail(segKey, finalUrl, m, cr.total, firstBuf, chunkAllowLoopback);
              }
              const buf = await readNodeCapped(upstream.body, expectedLen, firstBuf, prefixEnded);
              if (ac.signal.aborted || !buf || buf.length !== expectedLen) return null;
              ring.putChunk(chunk0Key, buf, true);
              ring.prefetchAhead(segKey, finalUrl, m, 1, cr.total, 2, chunkAllowLoopback);
              ring.maybePrefetchMp4Tail(segKey, finalUrl, m, cr.total, buf, chunkAllowLoopback);
              return buf;
            }

            resolveMetaReady();
            if (upstream.status === 200) {
              const clen = Number(upstream.headers['content-length'] ?? 0) || 0;
              if (clen > RANGE_CHUNK_SIZE) { discardBody(upstream.body); return null; }
              const buf = await readNodeCapped(upstream.body, RANGE_CHUNK_SIZE, firstBuf, prefixEnded);
              if (ac.signal.aborted || !buf || !buf.length) return null;
              const entry = unpackSegIfPng(targetUrl, ctype, buf, upstream.headers['content-type'], true);
              segCache.set(segKey, entry, entry.body.length);
              segWarmed = true;
              return null;
            }
            discardBody(upstream.body);
            return null;
          } catch { return null; } finally { resolveMetaReady(); }
        };

        let chunk0Entry!: { promise: Promise<Buffer | null>; ac: AbortController; waiters: number; background: boolean; metaReady: Promise<void>; resolveMeta: () => void };
        const chunk0Job = runChunk0().finally(() => {
          resolveMetaReady();
          if (ring.inflight.get(chunk0Key) === chunk0Entry) ring.inflight.delete(chunk0Key);
        });
        chunk0Entry = { promise: chunk0Job, ac, waiters: 0, background: true, metaReady: metaReadyPromise, resolveMeta: resolveMetaReady };
        ring.inflight.set(chunk0Key, chunk0Entry);
        const chunk0Buf = await chunk0Job;
        return Boolean((chunk0Buf && chunk0Buf.length > 0) || manifestWarmed || segWarmed);
      } catch {
        return false;
      } finally {
        manifestReadyEntry.resolve();
        clearTimeout(timer);
        ac.signal.removeEventListener('abort', onAbort);
        parentSignal?.removeEventListener('abort', onParentAbort);
        if (activeBody && !activeBody.destroyed && !activeBody.readableEnded) { discardBody(activeBody); activeBody = null; }
      }
    };

    const job = runPrewarm().finally(() => {
      manifestReadyEntry.resolve();
      if (prewarmInflight.get(cacheKey) === job) prewarmInflight.delete(cacheKey);
      if (prewarmManifestReady.get(cacheKey) === manifestReadyEntry) prewarmManifestReady.delete(cacheKey);
    });
    prewarmInflight.set(cacheKey, job);
    return job;
  };

  const prewarmStream = (url: string, headers: Record<string, string> = {}, pin = '', opts?: { allowLoopback?: boolean }): Promise<boolean> =>
    prewarmStreamInternal(url, headers, pin, 0, undefined, Boolean(opts?.allowLoopback));

  const prewarm = (targetUrl: string, reqHeaders: Record<string, string> = {}, pin = '', opts?: { allowLoopback?: boolean }): void => {
    void prewarmStreamInternal(targetUrl, reqHeaders, pin, 0, undefined, Boolean(opts?.allowLoopback));
  };

  const seedManifest = (targetUrl: string, rawText: string, reqHeaders: Record<string, string> = {}, pin = '', opts?: { allowLoopback?: boolean }): void => {
    const allowLoopback = Boolean(opts?.allowLoopback);
    if (!HTTP_RE.test(targetUrl) || !rawText || rawText.length > M3U8_MAX_BYTES || isBlockedProxyTarget(targetUrl, { allowLoopback })) return;
    void cacheAndPrimeManifest(targetUrl, targetUrl, rawText, metaFromHeaders(reqHeaders), pin, true, 0, allowLoopback, true);
  };

  const handler = async (req: Request, res: Response): Promise<void> => {
    applyCorsHeaders(req, res);
    applyProxySecurityHeaders(res);
    const target = String(req.query.url ?? '');
    if (!HTTP_RE.test(target)) { res.status(400).json({ error: 'missing or invalid url' }); return; }
    const allowLoopback = isLoopbackClient(req);
    const blockedReason = isBlockedProxyTarget(target, { allowLoopback });
    if (blockedReason) { res.status(403).json({ error: blockedReason }); return; }

    const isHead = req.method === 'HEAD';
    const ref = String(req.query.ref ?? req.query.referer ?? '');
    const m: ReqMeta = { ua: String(req.query.ua ?? req.query.UA ?? ''), ref, origin: deriveOrigin(String(req.query.origin ?? ''), ref), ck: String(req.query.ck ?? '') };
    const pin = String(req.query.pin ?? '');
    const cacheKey = metaKeyOf(target, m);
    const segKey = cacheKey;
    const childAllowLoopback = allowLoopback && isLoopbackUrl(target);
    const recordRangeStat = (fromCache: boolean, prewarmed: boolean): void => {
      if (fromCache) { proxyHits += 1; ring.rangeHits += 1; if (prewarmed) ring.prewarmHits += 1; }
      else proxyMisses += 1;
    };

    if (req.method === 'GET' || isHead) {
      const seedKey = seedKeyOf(target, m.ck);
      const sendManifest = (status: number, body: string, contentType: string): void => {
        res.status(status).setHeader('access-control-allow-origin', '*').setHeader('access-control-expose-headers', CORS_EXPOSE_HEADERS)
          .setHeader('cache-control', 'no-store').setHeader('content-type', contentType).setHeader('content-length', String(Buffer.byteLength(body)));
        if (isHead) res.end();
        else res.send(body);
      };
      const tryServeCachedManifest = (): boolean => {
        if (res.destroyed || res.writableEnded) return true;
        const primary = manifestCache.get(cacheKey);
        const seeded = (!primary || (pin && primary.pin !== pin))
          ? (manifestCache.get(seedKey) ?? (m.ck ? manifestCache.get(seedKeyOf(target, '')) : undefined))
          : undefined;
        const hit = primary && (!pin || primary.pin === pin) ? primary : seeded && (!pin || seeded.pin === pin) ? seeded : undefined;
        if (!hit) return false;
        proxyHits += 1;
        if (hit.prewarmed) ring.prewarmHits += 1;
        sendManifest(200, hit.body, hit.contentType);
        return true;
      };
      if (tryServeCachedManifest()) return;
      if (!req.header('range')) {
        const pendingWarmReady = prewarmManifestReady.get(cacheKey);
        if (pendingWarmReady) {
          await pendingWarmReady.promise.catch(() => undefined);
          if (tryServeCachedManifest()) return;
        }
      }
      const pendingManifest = manifestInflight.get(cacheKey);
      if (pendingManifest) {
        const coalesced = await pendingManifest.catch(() => null);
        if (res.destroyed || res.writableEnded) return;
        if (coalesced && (!pin || coalesced.pin === pin || coalesced.status >= 400)) {
          proxyHits += 1;
          sendManifest(coalesced.status, coalesced.body, coalesced.contentType);
          return;
        }
      }
      if (tryServeCachedManifest()) return;

      let segHit: SegEntry | null = segCache.get(segKey) ?? null;
      if (!segHit && !isHead) {
        const pending = segInflight.get(segKey);
        if (pending) segHit = await pending;
      }
      if (res.destroyed || res.writableEnded) return;
      if (segHit) {
        proxyHits += 1;
        if (segHit.prewarmed) ring.prewarmHits += 1;
        if (!isHead) triggerLookahead(segKey, childAllowLoopback);
        sendRangePayload(res, segHit.body, segHit.contentType, req.header('range'), 'private, max-age=300', isHead);
        return;
      }

      if (isHead) {
        const rMeta = await ring.awaitMeta(segKey, res);
        if (res.destroyed || res.writableEnded) return;
        if (rMeta && rMeta.totalSize > 0) {
          const safeHeadCt = sanitizeProxyContentType(rMeta.contentType, { isDashMpd: MPD_EXT_RE.test(target) });
          res.status(200).setHeader('access-control-allow-origin', '*').setHeader('access-control-expose-headers', CORS_EXPOSE_HEADERS)
            .setHeader('accept-ranges', rMeta.acceptRanges ? 'bytes' : 'none').setHeader('cache-control', 'private, max-age=300')
            .setHeader('content-type', safeHeadCt.contentType).setHeader('content-length', String(rMeta.totalSize));
          if (safeHeadCt.attachment) res.setHeader('content-disposition', 'attachment');
          res.end();
          return;
        }
      }

      const incomingRange = req.header('range');
      if (!isHead && incomingRange && BYTES_PREFIX_RE.test(incomingRange.trim())) {
        const rMeta = await ring.awaitMeta(segKey, res);
        if (res.destroyed || res.writableEnded) return;
        if (rMeta && rMeta.acceptRanges && (rMeta.totalSize >= RANGE_MIN_FILE_BYTES || rMeta.prewarmed)) {
          const slice = parseByteRange(incomingRange, rMeta.totalSize);
          if (!slice) {
            res.status(416).setHeader('access-control-allow-origin', '*').setHeader('access-control-expose-headers', CORS_EXPOSE_HEADERS)
              .setHeader('content-range', `bytes */${rMeta.totalSize}`).end();
            return;
          }
          const rangeAc = new AbortController();
          const onRangeClose = (): void => { if (!res.writableEnded) rangeAc.abort(); };
          res.on('close', onRangeClose);
          try {
            const startChunk = Math.floor(slice.start / RANGE_CHUNK_SIZE);
            const endChunk = Math.floor(slice.end / RANGE_CHUNK_SIZE);
            const chunkTarget = rMeta.finalUrl || target;
            const chunkAllowLoopback = childAllowLoopback && isLoopbackUrl(chunkTarget);
            const firstPromise = ring.fetchChunk(segKey, chunkTarget, m, startChunk, rMeta.totalSize, chunkAllowLoopback, rangeAc.signal);
            ring.prefetchAhead(segKey, chunkTarget, m, startChunk + 1, rMeta.totalSize, RANGE_PREFETCH_CHUNKS, chunkAllowLoopback);
            const firstRes = await firstPromise;
            if (res.destroyed || res.writableEnded || rangeAc.signal.aborted) return;
            if (firstRes) {
              if (startChunk === 0) ring.maybePrefetchMp4Tail(segKey, chunkTarget, m, rMeta.totalSize, firstRes.buf, chunkAllowLoopback);
              recordRangeStat(firstRes.source !== 'origin', firstRes.prewarmed);
              res.off('close', onRangeClose);
              await ring.streamChunks({
                res, status: 206, streamKey: segKey, target: chunkTarget, m, rMeta, startChunk, endChunk,
                sliceStart: slice.start, sliceEnd: slice.end, firstChunkBuf: firstRes.buf, allowLoopback: chunkAllowLoopback, onStat: recordRangeStat
              });
              return;
            }
          } finally { res.off('close', onRangeClose); }
        }
      } else if (!incomingRange) {
        const rMeta = await ring.awaitMeta(segKey, res);
        if (res.destroyed || res.writableEnded) return;
        if (rMeta && rMeta.prewarmed && rMeta.totalSize <= RANGE_CHUNK_SIZE) {
          const c0 = ring.chunks.get(chunkKeyOf(segKey, 0));
          if (c0 && c0.body.length === rMeta.totalSize) {
            recordRangeStat(true, Boolean(c0.prewarmed));
            sendRangePayload(res, c0.body, rMeta.contentType, undefined, 'private, max-age=300', isHead);
            return;
          }
        } else if (!isHead && rMeta && rMeta.acceptRanges && rMeta.totalSize > RANGE_CHUNK_SIZE) {
          const c0 = ring.chunks.get(chunkKeyOf(segKey, 0));
          if (c0 && c0.body.length === RANGE_CHUNK_SIZE) {
            recordRangeStat(true, Boolean(c0.prewarmed));
            const endChunk = Math.floor((rMeta.totalSize - 1) / RANGE_CHUNK_SIZE);
            const chunkTarget = rMeta.finalUrl || target;
            const chunkAllowLoopback = childAllowLoopback && isLoopbackUrl(chunkTarget);
            ring.prefetchAhead(segKey, chunkTarget, m, 1, rMeta.totalSize, RANGE_PREFETCH_CHUNKS, chunkAllowLoopback);
            await ring.streamChunks({
              res, status: 200, streamKey: segKey, target: chunkTarget, m, rMeta, startChunk: 0, endChunk,
              sliceStart: 0, sliceEnd: rMeta.totalSize - 1, firstChunkBuf: c0.body, allowLoopback: chunkAllowLoopback, onStat: recordRangeStat
            });
            return;
          }
        }
      }
    }

    if (!isHead) proxyMisses += 1;

    const clientRange = req.header('range');
    const maybeImage = isImageStreamUrl(target);
    const headers = buildReqHeaders(m, clientRange && !maybeImage ? clientRange : undefined);
    const ac = new AbortController();
    let activeBody: Readable | null = null;
    const onResClose = (): void => { if (!res.writableEnded) { ac.abort(); if (activeBody) discardBody(activeBody); } };
    res.on('close', onResClose);
    res.socket?.setNoDelay(true);

    try {
      const fetchUpstream = async (reqHeaders: Record<string, string>, method: 'GET' | 'HEAD' = 'GET') => {
        const maxAttempts = req.method === 'GET' || isHead ? 3 : 1;
        const backoffs = [110, 260];
        for (let attempt = 0; ; attempt++) {
          try {
            const resUp = await proxyStreamRequest(target, { method, headers: reqHeaders, timeoutMs: 15000, signal: ac.signal, allowLoopback, dispatcherFor });
            const retryable = resUp.status === 429 || resUp.status === 500 || resUp.status === 502 || resUp.status === 503 || resUp.status === 504;
            if (attempt + 1 < maxAttempts && retryable) {
              discardBody(resUp.body);
              await abortableDelay(backoffs[attempt] ?? 250, ac.signal).promise;
              if (ac.signal.aborted) return resUp;
              continue;
            }
            return resUp;
          } catch (err) {
            if (err instanceof SsrfError) throw err;
            if (attempt + 1 < maxAttempts && !ac.signal.aborted) {
              await abortableDelay(backoffs[attempt] ?? 250, ac.signal).promise;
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
          discardBody(headUp.body);
          usedRangeFallback = !headers.range;
          headUp = await fetchUpstream(headers.range ? headers : { ...headers, range: 'bytes=0-0' }, 'GET');
        }
        discardBody(headUp.body);
        if (ac.signal.aborted || res.destroyed || res.writableEnded) return;
        const cr = headUp.headers['content-range'];
        const fallbackMatch = usedRangeFallback && headUp.status === 206 && cr ? HEAD_RANGE_RE.exec(cr.trim()) : null;
        res.status(fallbackMatch ? 200 : headUp.status).setHeader('access-control-allow-origin', '*').setHeader('access-control-expose-headers', CORS_EXPOSE_HEADERS)
          .setHeader('accept-ranges', resolveProxyAcceptRanges(fallbackMatch ? 206 : headUp.status, headers.range, headUp.headers['accept-ranges'], cr, fallbackMatch ? fallbackMatch[1] : headUp.headers['content-length']));
        const ct = headUp.headers['content-type'];
        if (ct) {
          const safeHeadCt = sanitizeProxyContentType(ct, { isDashMpd: MPD_EXT_RE.test(target) });
          res.setHeader('content-type', safeHeadCt.contentType);
          if (safeHeadCt.attachment) res.setHeader('content-disposition', 'attachment');
        }
        if (fallbackMatch) res.setHeader('content-length', fallbackMatch[1]);
        else for (const h of ['content-length', 'content-range']) { const v = headUp.headers[h]; if (v) res.setHeader(h, v); }
        res.end();
        return;
      }

      const isManifestCandidate = req.method === 'GET' && !clientRange && (M3U8_EXT_RE.test(target) || MPD_EXT_RE.test(target));
      let resolveManifestInflight: ((v: { body: string; contentType: string; status: number; pin: string } | null) => void) | null = null;
      let manifestPromise: Promise<{ body: string; contentType: string; status: number; pin: string } | null> | null = null;
      if (isManifestCandidate && !manifestInflight.has(cacheKey)) {
        manifestPromise = new Promise((r) => { resolveManifestInflight = r; });
        manifestInflight.set(cacheKey, manifestPromise);
      }
      const finishManifestInflight = (val: { body: string; contentType: string; status: number; pin: string } | null): void => {
        if (resolveManifestInflight) {
          const fn = resolveManifestInflight;
          resolveManifestInflight = null;
          if (manifestInflight.get(cacheKey) === manifestPromise) manifestInflight.delete(cacheKey);
          fn(val);
        }
      };

      try {
        let upstream = await fetchUpstream(headers, 'GET');
        let ctype = (upstream.headers['content-type'] ?? '').toLowerCase();
        if (upstream.status === 206 && ctype.startsWith('image/') && !ctype.includes('svg') && headers.range) {
          discardBody(upstream.body);
          const retryHeaders = { ...headers };
          delete retryHeaders.range;
          upstream = await proxyStreamRequest(target, { headers: retryHeaders, timeoutMs: 15000, signal: ac.signal, allowLoopback, dispatcherFor });
          ctype = (upstream.headers['content-type'] ?? '').toLowerCase();
        }
        activeBody = upstream.body;
        if (ac.signal.aborted || res.destroyed || res.writableEnded) { discardBody(upstream.body); return; }

        const { buf: firstBuf, ended: prefixEnded } = await readNodePrefix(upstream.body, 8);
        if (ac.signal.aborted || res.destroyed || res.writableEnded) return;
        if (!firstBuf.length) { res.status(upstream.status).setHeader('access-control-allow-origin', '*').end(); return; }
        const finalUrl = upstream.url && HTTP_RE.test(upstream.url) ? upstream.url : target;
        const headText = firstBuf.subarray(0, Math.min(firstBuf.length, 64)).toString('utf8').replace(/^\uFEFF/, '').trimStart();
        const looksM3u8 = upstream.status < 400 && (ctype.includes('mpegurl') || M3U8_EXT_RE.test(target) || M3U8_EXT_RE.test(finalUrl) || headText.startsWith('#EXTM3U'));
        const looksMpd = !looksM3u8 && upstream.status < 400 && (ctype.includes('dash+xml') || MPD_EXT_RE.test(target) || MPD_EXT_RE.test(finalUrl) || MPD_HEAD_RE.test(headText));

        if (looksMpd || looksM3u8) {
          const full = await readNodeCapped(upstream.body, M3U8_MAX_BYTES, firstBuf, prefixEnded);
          if (ac.signal.aborted || res.destroyed || res.writableEnded) return;
          if (full === null) { res.status(502).json({ error: looksMpd ? 'proxied manifest too large' : 'proxied playlist too large' }); return; }
          const rawText = full.toString('utf8');
          const outType = looksMpd ? 'application/dash+xml; charset=utf-8' : 'application/vnd.apple.mpegurl; charset=utf-8';
          let rewritten: string;
          const manifestChildAllowLoopback = childAllowLoopback && isLoopbackUrl(finalUrl);
          if (looksMpd) {
            rewritten = sortMpdHighestFirst(rewriteMpd(rawText, finalUrl, m.ua, m.ref, m.origin, pin, m.ck));
            if (req.method === 'GET' && !MPD_DYN_RE.test(rawText)) {
              putManifestCache(cacheKey, rewritten, outType, { pin });
              void primeDashUrls(rawText, finalUrl, m, manifestChildAllowLoopback);
            }
          } else {
            const combined = rewriteAndExtractM3u8(rawText, finalUrl, m.ua, m.ref, m.origin, pin, m.ck);
            const keyUrls = extractHlsKeyUrls(rawText, finalUrl);
            rewritten = combined.isMaster ? sortHlsMasterHighestFirst(combined.rewritten) : combined.rewritten;
            if (req.method === 'GET') {
              if (combined.isVod || combined.isMaster) putManifestCache(cacheKey, rewritten, outType, { pin });
              if (combined.isVod) void primeExtractedSegments({ ...combined, keyUrls }, finalUrl, m, 4, manifestChildAllowLoopback);
              else if (combined.isMaster) void prewarmHlsMasterChildren(rawText, finalUrl, target, m, pin, 1, manifestChildAllowLoopback);
            }
          }
          finishManifestInflight({ body: rewritten, contentType: outType, status: upstream.status, pin });
          res.status(upstream.status).setHeader('access-control-allow-origin', '*').setHeader('access-control-expose-headers', CORS_EXPOSE_HEADERS)
            .setHeader('cache-control', 'no-store').setHeader('content-type', outType).setHeader('content-length', String(Buffer.byteLength(rewritten))).send(rewritten);
          return;
        }
        finishManifestInflight(null);

        const looksPng = (ctype.startsWith('image/') && !ctype.includes('svg')) || maybeImage || isPngBytes(firstBuf);
        if (looksPng && upstream.status < 400) {
          triggerLookahead(segKey, childAllowLoopback);
          const full = await readNodeCapped(upstream.body, UNPNG_MAX_BYTES, firstBuf, prefixEnded);
          if (ac.signal.aborted || res.destroyed || res.writableEnded) return;
          if (full === null) { res.status(502).json({ error: 'proxied image payload too large' }); return; }
          let ts = isPngBytes(full) ? unpackPngTs(full) : null;
          if (!ts && !isIsoBmffBytes(full)) {
            const off = findTsSyncOffset(full);
            if (off > 0) ts = full.subarray(off);
          }
          if (ts) { sendRangePayload(res, ts, 'video/mp2t', clientRange, null, false); return; }
          const safeImgCt = sanitizeProxyContentType(upstream.headers['content-type']);
          res.status(upstream.status).setHeader('access-control-allow-origin', '*').setHeader('access-control-expose-headers', CORS_EXPOSE_HEADERS)
            .setHeader('content-type', safeImgCt.contentType).setHeader('content-length', String(full.length));
          if (safeImgCt.attachment) res.setHeader('content-disposition', 'attachment');
          res.end(full);
          return;
        }

        if (
          upstream.status === 200 && !clientRange &&
          firstBuf.length > 0 && firstBuf[0] !== 0x47 && !isIsoBmffBytes(firstBuf) &&
          /\.ts(\?|#|$)/i.test(target) &&
          (VIDEO_MP2T_RE.test(ctype) || !ctype || /octet-stream|text\/plain|text\/html/i.test(ctype))
        ) {
          const full = await readNodeCapped(upstream.body, UNPNG_MAX_BYTES, firstBuf, prefixEnded);
          if (ac.signal.aborted || res.destroyed || res.writableEnded) return;
          if (full === null) { res.status(502).json({ error: 'proxied segment too large' }); return; }
          const off = findTsSyncOffset(full);
          const payload = off > 0 ? full.subarray(off) : full;
          sendRangePayload(res, payload, off > 0 ? 'video/mp2t' : sanitizeProxyContentType(upstream.headers['content-type']).contentType, clientRange, 'private, max-age=300', false);
          return;
        }

        const isImmutableSegment = (upstream.status === 200 || upstream.status === 206) && (IMMUTABLE_SEG_RE.test(target) || VIDEO_MP2T_RE.test(ctype));
        if (isImmutableSegment) triggerLookahead(segKey, childAllowLoopback);

        if (upstream.status === 206 && isRangedBinaryEligible(target, ctype, maybeImage)) {
          const cr = parseContentRange(upstream.headers['content-range']);
          const ar = (upstream.headers['accept-ranges'] ?? 'bytes').toLowerCase();
          if (cr && cr.total >= RANGE_MIN_FILE_BYTES && ar !== 'none') {
            const chunkAllowLoopback = childAllowLoopback && isLoopbackUrl(finalUrl);
            ring.putMeta(segKey, { totalSize: cr.total, contentType: sanitizeProxyContentType(upstream.headers['content-type']).contentType, acceptRanges: true, at: Date.now(), finalUrl });
            const isOpenEndedRange = Boolean(clientRange && /^bytes=\d+-$/i.test(clientRange.trim()));
            if (!isOpenEndedRange && cr.end < cr.total - 1) {
              const curChunk = Math.floor(cr.start / RANGE_CHUNK_SIZE);
              const spanLen = cr.end - cr.start + 1;
              ring.prefetchAhead(segKey, finalUrl, m, spanLen < RANGE_CHUNK_SIZE ? curChunk : curChunk + 1, cr.total, RANGE_PREFETCH_CHUNKS, chunkAllowLoopback);
            }
          }
        }

        res.status(upstream.status).setHeader('access-control-allow-origin', '*').setHeader('access-control-expose-headers', CORS_EXPOSE_HEADERS)
          .setHeader('accept-ranges', resolveProxyAcceptRanges(upstream.status, clientRange, upstream.headers['accept-ranges'], upstream.headers['content-range'], upstream.headers['content-length']))
          .setHeader('cache-control', isImmutableSegment ? 'private, max-age=300' : 'no-store');
        const safeStreamCt = sanitizeProxyContentType(upstream.headers['content-type']);
        if (upstream.headers['content-type']) {
          res.setHeader('content-type', safeStreamCt.contentType);
          if (safeStreamCt.attachment) res.setHeader('content-disposition', 'attachment');
        }
        for (const h of ['content-length', 'content-range']) { const v = upstream.headers[h]; if (v) res.setHeader(h, v); }
        res.socket?.setNoDelay?.(true);
        res.flushHeaders();

        if (res.writableEnded || ac.signal.aborted) { discardBody(upstream.body); return; }
        if (prefixEnded) { res.end(firstBuf); return; }
        res.write(firstBuf);
        await new Promise<void>((resolve) => {
          const body = upstream.body;
          const done = (): void => { body.off('error', onErr); res.off('finish', done); res.off('close', done); body.unpipe(res); resolve(); };
          const onErr = (err: Error): void => { log.debug({ err }, 'proxy stream error'); if (!res.writableEnded) res.end(); done(); };
          body.once('error', onErr);
          res.once('finish', done);
          res.once('close', done);
          body.pipe(res);
        });
      } finally {
        finishManifestInflight(null);
      }
    } catch (err) {
      if (err instanceof SsrfError) {
        if (!res.headersSent) res.status(403).json({ error: err.message });
        else if (!res.writableEnded) res.end();
        return;
      }
      if (ac.signal.aborted) { if (!res.writableEnded) res.end(); return; }
      log.warn({ err, target }, 'proxy request failed');
      if (!res.headersSent) res.status(502).json({ error: 'upstream failed' });
      else res.end();
    } finally {
      res.off('close', onResClose);
      if (activeBody) {
        if (!activeBody.destroyed && !activeBody.readableEnded) discardBody(activeBody);
        activeBody = null;
      }
    }
  };

  const stats = (): ProxyStats => {
    const total = proxyHits + proxyMisses;
    return {
      hits: proxyHits,
      misses: proxyMisses,
      hitRate: total > 0 ? Number((proxyHits / total).toFixed(4)) : 0,
      segCacheBytes: segCache.bytes,
      rangeCacheBytes: ring.chunks.bytes,
      rangeHits: ring.rangeHits,
      rangeCoalesced: ring.rangeCoalesced,
      prewarmHits: ring.prewarmHits
    };
  };

  return Object.assign(handler, { prewarm, prewarmStream, seedManifest, stats });
}
