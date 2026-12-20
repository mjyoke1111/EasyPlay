import type { Response } from 'express';
import { ByteLruCache } from '../cache';
import { isIsoBmffBytes } from '../unpng';
import { CORS_EXPOSE_HEADERS, setBoundedMap, type Dispatcher } from '../util';
import { hostOfUrl, type ReqMeta } from './manifests';
import {
  buildReqHeaders,
  discardBody,
  parseContentRange,
  proxyStreamRequest,
  readNodeCapped,
  sanitizeProxyContentType,
  waitWithSignal
} from './upstream';

export const RANGE_CHUNK_SIZE = 2 * 1024 * 1024;
export const RANGE_MIN_FILE_BYTES = 4 * 1024 * 1024;
export const RANGE_PREFETCH_CHUNKS = 6;
const RANGE_CACHE_MAX_BYTES = 96 * 1024 * 1024;
const RANGE_CACHE_TTL_MS = 120_000;
const RANGE_META_MAX = 64;
const RANGE_INFLIGHT_MAX = 16;
const MOOV_ATOM_BYTES = Buffer.from('moov', 'ascii');

export interface RangeMeta {
  totalSize: number;
  contentType: string;
  acceptRanges: boolean;
  at: number;
  prewarmed?: boolean;
  finalUrl?: string;
}

export interface RangeChunkEntry {
  body: Buffer;
  at: number;
  prewarmed?: boolean;
}

export type InflightChunk = {
  promise: Promise<Buffer | null>;
  ac: AbortController;
  waiters: number;
  background: boolean;
  metaReady?: Promise<void>;
  resolveMeta?: () => void;
};

export const chunkKeyOf = (streamKey: string, chunkIdx: number): string => `${streamKey}#${chunkIdx}`;

export class RangeRing {
  readonly meta = new Map<string, RangeMeta>();
  readonly chunks = new ByteLruCache<RangeChunkEntry>({
    maxItems: 1024,
    maxBytes: RANGE_CACHE_MAX_BYTES,
    ttlMs: RANGE_CACHE_TTL_MS,
    maxSingleBytes: RANGE_CHUNK_SIZE
  });
  readonly inflight = new Map<string, InflightChunk>();
  rangeHits = 0;
  rangeCoalesced = 0;
  prewarmHits = 0;

  constructor(private readonly dispatcherFor?: (host: string) => Dispatcher | undefined) {}

  putMeta(streamKey: string, meta: RangeMeta): void {
    setBoundedMap(this.meta, streamKey, meta, RANGE_META_MAX);
  }

  getMeta(streamKey: string): RangeMeta | null {
    const hit = this.meta.get(streamKey);
    if (!hit) return null;
    if (Date.now() - hit.at >= RANGE_CACHE_TTL_MS) {
      this.meta.delete(streamKey);
      return null;
    }
    return hit;
  }

  async awaitMeta(streamKey: string, res: Response): Promise<RangeMeta | null> {
    const immediate = this.getMeta(streamKey);
    if (immediate) return immediate;
    const pendingChunk0 = this.inflight.get(chunkKeyOf(streamKey, 0));
    if (!pendingChunk0) return null;
    await (pendingChunk0.metaReady ?? pendingChunk0.promise).catch(() => undefined);
    if (res.destroyed || res.writableEnded) return null;
    return this.getMeta(streamKey);
  }

  putChunk(key: string, body: Buffer, prewarmed = false): void {
    if (!body.length) return;
    this.chunks.set(key, { body, at: Date.now(), ...(prewarmed ? { prewarmed: true } : {}) }, body.length);
  }

  async fetchChunk(
    streamKey: string,
    target: string,
    m: ReqMeta,
    chunkIdx: number,
    totalSize: number,
    allowLoopback = false,
    signal?: AbortSignal,
    background = false
  ): Promise<{ buf: Buffer; source: 'cache' | 'coalesced' | 'origin'; prewarmed: boolean } | null> {
    const start = chunkIdx * RANGE_CHUNK_SIZE;
    const end = Math.min(totalSize - 1, start + RANGE_CHUNK_SIZE - 1);
    const expectedLen = end - start + 1;
    if (chunkIdx < 0 || start >= totalSize || expectedLen <= 0 || signal?.aborted) return null;

    const key = chunkKeyOf(streamKey, chunkIdx);
    const cached = this.chunks.get(key);
    if (cached) return { buf: cached.body, source: 'cache', prewarmed: Boolean(cached.prewarmed) };

    const awaitEntry = (entry: InflightChunk, source: 'coalesced' | 'origin') => {
      if (!signal) {
        return entry.promise.then((buf) => (buf ? { buf, source, prewarmed: Boolean(this.chunks.peek(key)?.prewarmed) } : null));
      }
      entry.waiters += 1;
      const onAbort = (): void => {
        entry.waiters = Math.max(0, entry.waiters - 1);
        if (entry.waiters === 0 && !entry.background) entry.ac.abort();
      };
      signal.addEventListener('abort', onAbort, { once: true });
      return waitWithSignal(entry.promise, signal).then((buf) => {
        signal.removeEventListener('abort', onAbort);
        if (!signal.aborted) entry.waiters = Math.max(0, entry.waiters - 1);
        return buf ? { buf, source, prewarmed: Boolean(this.chunks.peek(key)?.prewarmed) } : null;
      });
    };

    const existing = this.inflight.get(key);
    if (existing) {
      this.rangeCoalesced += 1;
      if (background) existing.background = true;
      return awaitEntry(existing, 'coalesced');
    }

    const chunkAc = new AbortController();
    const job = (async (): Promise<Buffer | null> => {
      try {
        if (!hostOfUrl(target)) return null;
        const upstream = await proxyStreamRequest(target, {
          method: 'GET',
          headers: buildReqHeaders(m, `bytes=${start}-${end}`),
          timeoutMs: 15_000,
          bodyTimeoutMs: 15_000,
          signal: chunkAc.signal,
          allowLoopback,
          dispatcherFor: this.dispatcherFor
        });
        if (upstream.status !== 206) {
          discardBody(upstream.body);
          if (upstream.status === 200 || upstream.status === 416) this.meta.delete(streamKey);
          return null;
        }
        const cr = parseContentRange(upstream.headers['content-range']);
        if (!cr || cr.start !== start || cr.end !== end || cr.total !== totalSize) {
          discardBody(upstream.body);
          this.meta.delete(streamKey);
          return null;
        }
        const buf = await readNodeCapped(upstream.body, expectedLen);
        if (!buf || buf.length !== expectedLen) return null;
        this.putChunk(key, buf, false);
        return buf;
      } catch {
        return null;
      } finally {
        this.inflight.delete(key);
      }
    })();
    const entry: InflightChunk = { promise: job, ac: chunkAc, waiters: 0, background };
    this.inflight.set(key, entry);
    return awaitEntry(entry, 'origin');
  }

  prefetchAhead(
    streamKey: string,
    target: string,
    m: ReqMeta,
    startChunk: number,
    totalSize: number,
    count = RANGE_PREFETCH_CHUNKS,
    allowLoopback = false
  ): void {
    const maxChunk = Math.floor((totalSize - 1) / RANGE_CHUNK_SIZE);
    for (let i = 0; i < count; i++) {
      const idx = startChunk + i;
      if (idx < 0 || idx > maxChunk) break;
      const key = chunkKeyOf(streamKey, idx);
      if (this.chunks.get(key) || this.inflight.has(key)) continue;
      if (this.inflight.size >= RANGE_INFLIGHT_MAX) break;
      void this.fetchChunk(streamKey, target, m, idx, totalSize, allowLoopback, undefined, true).catch(() => undefined);
    }
  }

  maybePrefetchMp4Tail(streamKey: string, target: string, m: ReqMeta, totalSize: number, chunk0Buf: Buffer, allowLoopback: boolean): void {
    const isEbml =
      chunk0Buf.length >= 4 &&
      chunk0Buf[0] === 0x1a &&
      chunk0Buf[1] === 0x45 &&
      chunk0Buf[2] === 0xdf &&
      chunk0Buf[3] === 0xa3;
    if (totalSize > RANGE_CHUNK_SIZE * 2 && ((isIsoBmffBytes(chunk0Buf) && chunk0Buf.indexOf(MOOV_ATOM_BYTES) < 0) || isEbml)) {
      const tailChunk = Math.floor((totalSize - 1) / RANGE_CHUNK_SIZE);
      this.prefetchAhead(streamKey, target, m, tailChunk, totalSize, 1, allowLoopback);
    }
  }

  async streamChunks(opts: {
    res: Response;
    status: 200 | 206;
    streamKey: string;
    target: string;
    m: ReqMeta;
    rMeta: RangeMeta;
    startChunk: number;
    endChunk: number;
    sliceStart: number;
    sliceEnd: number;
    firstChunkBuf: Buffer;
    allowLoopback: boolean;
    onStat: (fromCache: boolean, prewarmed: boolean) => void;
  }): Promise<void> {
    const { res, status, streamKey, target, m, rMeta, startChunk, endChunk, sliceStart, sliceEnd, firstChunkBuf, allowLoopback, onStat } = opts;
    const ac = new AbortController();
    const onClose = (): void => { if (!res.writableEnded) ac.abort(); };
    res.on('close', onClose);
    try {
      const safeCt = sanitizeProxyContentType(rMeta.contentType);
      res.socket?.setNoDelay?.(true);
      res
        .status(status)
        .setHeader('access-control-allow-origin', '*')
        .setHeader('access-control-expose-headers', CORS_EXPOSE_HEADERS)
        .setHeader('accept-ranges', 'bytes')
        .setHeader('cache-control', 'private, max-age=300')
        .setHeader('content-type', safeCt.contentType)
        .setHeader('content-length', String(status === 200 ? rMeta.totalSize : sliceEnd - sliceStart + 1));
      if (status === 206) res.setHeader('content-range', `bytes ${sliceStart}-${sliceEnd}/${rMeta.totalSize}`);
      if (safeCt.attachment) res.setHeader('content-disposition', 'attachment');

      for (let c = startChunk; c <= endChunk; c++) {
        if (ac.signal.aborted || res.destroyed || res.writableEnded) break;
        let chunkBuf: Buffer | null;
        if (c === startChunk) {
          chunkBuf = firstChunkBuf;
        } else {
          this.prefetchAhead(streamKey, target, m, c + 1, rMeta.totalSize, RANGE_PREFETCH_CHUNKS, allowLoopback);
          const cr = await this.fetchChunk(streamKey, target, m, c, rMeta.totalSize, allowLoopback, ac.signal);
          if (ac.signal.aborted || res.destroyed || res.writableEnded) break;
          chunkBuf = cr?.buf ?? null;
          if (cr && status === 206) onStat(cr.source !== 'origin', cr.prewarmed);
        }
        if (!chunkBuf) {
          if (!res.writableEnded) res.end();
          return;
        }
        const chunkOrigin = c * RANGE_CHUNK_SIZE;
        const localStart = status === 200 ? 0 : Math.max(0, sliceStart - chunkOrigin);
        const localEnd = status === 200 ? chunkBuf.length : Math.min(chunkBuf.length, sliceEnd - chunkOrigin + 1);
        const part = localStart === 0 && localEnd === chunkBuf.length ? chunkBuf : chunkBuf.subarray(localStart, localEnd);
        if (c === endChunk) {
          res.end(part);
          return;
        }
        if (!res.write(part)) {
          await new Promise<void>((resolve) => {
            const done = (): void => { res.off('drain', done); res.off('close', done); resolve(); };
            res.once('drain', done);
            res.once('close', done);
          });
        }
      }
      if (!res.writableEnded) res.end();
    } finally {
      res.off('close', onClose);
    }
  }
}
