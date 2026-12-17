import type { Request, Response, NextFunction } from 'express';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import * as dns from 'node:dns';
import * as os from 'node:os';
import pino from 'pino';
import { Agent, Dispatcher as UndiciDispatcher, ProxyAgent, fetch as undiciFetch, type Dispatcher } from 'undici';
import { connect as tcpConnect, type Socket } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import { Readable } from 'node:stream';
import {
  SsrfError,
  SAFE_DIRECT_MARKER,
  assertSafeUrl,
  assertSafeUrlAsync,
  createSafeDirectDispatcher,
  createSafeLookup,
  getSharedSafeDispatcher,
  hopSsrfOptions,
  isBlockedIp,
  isBlockedProxyTarget,
  isBlockedUrlTarget,
  isCrossHostOrDowngrade,
  isLoopbackUrl,
  resolveAndValidateHost,
  stripCrossHostAuthHeaders,
  type SsrfOptions
} from './ssrf';

export { SsrfError, isBlockedIp, isBlockedProxyTarget, isBlockedUrlTarget } from './ssrf';

try {
  dns.setDefaultResultOrder('ipv4first');
} catch { /* older Node without setDefaultResultOrder */ }

export const CORS_ALLOW_METHODS = 'GET, POST, PUT, PATCH, DELETE, OPTIONS, HEAD';
export const CORS_DEFAULT_ALLOW_HEADERS = 'Content-Type, Authorization, Range, X-Requested-With, X-EasyPlay-Pin';
export const CORS_EXPOSE_HEADERS = 'Content-Length, Content-Range, Accept-Ranges, Content-Type, ETag';

const DEFAULT_ALLOW_PARTS = CORS_DEFAULT_ALLOW_HEADERS.split(',').map((s) => s.trim());

/** Apply universal CORS + Private Network Access headers (Smart TVs, Capacitor, addons, browsers). */
export function applyCorsHeaders(req: Request, res: Response): void {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', CORS_ALLOW_METHODS);
  const reqHeaders = req.header('access-control-request-headers')?.trim();
  if (reqHeaders) {
    const merged: string[] = [];
    const seen = new Set<string>();
    for (const part of [...DEFAULT_ALLOW_PARTS, ...reqHeaders.split(',')]) {
      const clean = part.trim();
      const lower = clean.toLowerCase();
      if (!clean || seen.has(lower)) continue;
      seen.add(lower);
      merged.push(clean);
    }
    res.setHeader('Access-Control-Allow-Headers', merged.join(', '));
  } else {
    res.setHeader('Access-Control-Allow-Headers', CORS_DEFAULT_ALLOW_HEADERS);
  }
  res.setHeader('Access-Control-Expose-Headers', CORS_EXPOSE_HEADERS);
  res.setHeader('Access-Control-Max-Age', '86400');
  const pnaReq = req.header('access-control-request-private-network');
  if (req.method === 'OPTIONS' || pnaReq?.trim().toLowerCase() === 'true') {
    res.setHeader('Access-Control-Allow-Private-Network', 'true');
  }
}

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export type Logger = pino.Logger;
export type { Dispatcher } from 'undici';

const WARM_AGENT_OPTS = {
  connections: 64,
  pipelining: 1,
  allowH2: true,
  keepAliveTimeout: 60_000,
  keepAliveMaxTimeout: 120_000,
  connectTimeout: 10_000,
  autoSelectFamily: false
} as const;

export function createDirectDispatcher(opts?: SsrfOptions): Dispatcher {
  return createSafeDirectDispatcher(opts);
}

/** Hot-swappable undici Dispatcher wrapper for live WARP / proxy switching. */
export class MutableDispatcher extends UndiciDispatcher {
  constructor(private inner: Dispatcher) {
    super();
  }

  isSafeDirect(): boolean {
    return Boolean((this.inner as unknown as Record<symbol, unknown>)[SAFE_DIRECT_MARKER]);
  }

  set(next: Dispatcher): void {
    const prev = this.inner;
    this.inner = next;
    if (prev && prev !== next) void prev.close().catch(() => undefined);
  }

  dispatch(options: UndiciDispatcher.DispatchOptions, handler: UndiciDispatcher.DispatchHandler): boolean {
    return this.inner.dispatch(options, handler);
  }

  override close(): Promise<void>;
  override close(callback: () => void): void;
  override close(callback?: () => void): Promise<void> | void {
    return callback ? this.inner.close(callback) : this.inner.close();
  }

  override destroy(): Promise<void>;
  override destroy(err: Error | null): Promise<void>;
  override destroy(callback: () => void): void;
  override destroy(err: Error | null, callback: () => void): void;
  override destroy(errOrCb?: Error | null | (() => void), cb?: () => void): Promise<void> | void {
    if (typeof errOrCb === 'function') return this.inner.destroy(errOrCb);
    return cb ? this.inner.destroy(errOrCb ?? null, cb) : this.inner.destroy(errOrCb ?? null);
  }
}

export function isSafeDirectDispatcher(d?: Dispatcher): boolean {
  if (!d) return true;
  if (d instanceof MutableDispatcher) return d.isSafeDirect();
  return Boolean((d as unknown as Record<symbol, unknown>)[SAFE_DIRECT_MARKER]);
}

function unwrapSsrfError(err: unknown): never {
  if (err instanceof SsrfError) throw err;
  const cause = (err as { cause?: unknown } | null)?.cause;
  if (cause instanceof SsrfError) throw cause;
  throw err;
}

export function createLogger(name: string): Logger {
  return pino({ level: process.env.EASYPLAY_LOG_LEVEL ?? 'info', base: { svc: name } });
}

export interface FetchOpts {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  bodyTimeoutMs?: number;
  dispatcher?: Dispatcher;
  signal?: AbortSignal;
  allowLoopback?: boolean;
  allowPrivate?: boolean;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const RANGE_HEADER_RE = /^bytes=(\d*)-(\d*)$/i;

export interface SafeRedirectHopContext {
  current: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
  dispatcher: Dispatcher | undefined;
}

export interface SafeRedirectHopResult<R> {
  status: number;
  location?: string | null;
  discard: () => Promise<void> | void;
  result: (finalUrl: string) => R;
}

/** Shared SSRF + DNS-rebinding-safe HTTP redirect loop (max 5 hops, strips auth headers across hosts/downgrades). */
export async function withSafeRedirects<R>(
  url: string,
  opts: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    allowLoopback?: boolean;
    allowPrivate?: boolean;
    dispatcher?: Dispatcher;
    dispatcherFor?: (host: string) => Dispatcher | undefined;
    convert301PostToGet?: boolean;
  },
  executeHop: (ctx: SafeRedirectHopContext) => Promise<SafeRedirectHopResult<R>>
): Promise<R> {
  const initialSsrf: SsrfOptions = { allowLoopback: opts.allowLoopback, allowPrivate: opts.allowPrivate };
  assertSafeUrl(url, initialSsrf);
  let curAllowLoopback = Boolean(initialSsrf.allowLoopback && isLoopbackUrl(url));

  let current = url.trim();
  let method = (opts.method ?? 'GET').toUpperCase();
  let reqBody = opts.body;
  const reqHeaders: Record<string, string> = { ...(opts.headers ?? {}) };

  for (let hop = 0; hop <= 5; hop++) {
    const hopOpts: SsrfOptions =
      hop === 0
        ? initialSsrf
        : { allowLoopback: curAllowLoopback, allowPrivate: initialSsrf.allowPrivate, allowEnvOverride: false };
    if (hop > 0) assertSafeUrl(current, hopOpts);
    let curHost = '';
    if (opts.dispatcherFor) {
      try { curHost = new URL(current).hostname.toLowerCase(); } catch { /* ignore */ }
    }
    const rawDisp = opts.dispatcherFor ? opts.dispatcherFor(curHost) : opts.dispatcher;
    const useSafeDirect = isSafeDirectDispatcher(rawDisp);
    if (!useSafeDirect) await assertSafeUrlAsync(current, hopOpts);
    const dispatcher = useSafeDirect ? getSharedSafeDispatcher(hopOpts) : rawDisp;

    let hopRes: SafeRedirectHopResult<R>;
    try {
      hopRes = await executeHop({ current, method, headers: { ...reqHeaders }, body: reqBody, dispatcher });
    } catch (err) {
      unwrapSsrfError(err);
    }

    if (hopRes.location && REDIRECT_STATUSES.has(hopRes.status)) {
      if (hop >= 5) {
        await hopRes.discard();
        throw new Error('too many redirects');
      }
      let nextUrl: string;
      try {
        nextUrl = new URL(hopRes.location, current).toString();
      } catch {
        return hopRes.result(current);
      }
      await hopRes.discard();
      curAllowLoopback = curAllowLoopback && isLoopbackUrl(nextUrl);
      assertSafeUrl(nextUrl, { allowLoopback: curAllowLoopback, allowPrivate: initialSsrf.allowPrivate, allowEnvOverride: false });
      if (isCrossHostOrDowngrade(current, nextUrl)) stripCrossHostAuthHeaders(reqHeaders);
      if (
        (hopRes.status === 303 && method !== 'HEAD') ||
        (opts.convert301PostToGet && (hopRes.status === 301 || hopRes.status === 302) && method === 'POST')
      ) {
        method = 'GET';
        reqBody = undefined;
      }
      current = nextUrl;
      continue;
    }
    return hopRes.result(current);
  }
  throw new Error('too many redirects');
}

export interface ReadStreamOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  deadlineMs?: number;
}

const DEFAULT_STREAM_BODY_IDLE_MS = 60_000;
const streamMetaMap = new WeakMap<ReadableStream<Uint8Array>, { signal: AbortSignal; deadlineMs?: number }>();

function toAbortError(reason: unknown, fallback = 'stream aborted'): Error {
  if (reason instanceof Error) return reason;
  if (reason !== undefined && reason !== null && reason !== '') return new Error(String(reason));
  return new Error(fallback);
}

type StreamReadResult = Awaited<ReturnType<ReadableStreamDefaultReader<Uint8Array>['read']>>;

function readNextWithAbort(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal?: AbortSignal,
  deadlineMs?: number
): Promise<StreamReadResult> {
  if (signal?.aborted) {
    return Promise.reject(toAbortError(signal.reason, 'stream read aborted'));
  }
  if (deadlineMs !== undefined && Date.now() >= deadlineMs) {
    return Promise.reject(new Error('stream read timeout'));
  }
  if (!signal && deadlineMs === undefined) {
    return reader.read();
  }
  return new Promise<StreamReadResult>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const onAbort = (): void => finish(undefined, toAbortError(signal?.reason, 'stream read aborted'));
    const finish = (val?: StreamReadResult, err?: unknown): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      if (err !== undefined) reject(err);
      else resolve(val as StreamReadResult);
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    if (deadlineMs !== undefined) {
      const rem = Math.max(0, deadlineMs - Date.now());
      timer = setTimeout(() => finish(undefined, new Error('stream read timeout')), rem);
    }
    reader.read().then(
      (res) => finish(res),
      (err) => finish(undefined, err)
    );
  });
}

/** Read a WHATWG ReadableStream up to `maxBytes` (either truncating cleanly or throwing), honoring abort/deadline. */
export async function readStreamBounded(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
  mode: 'truncate' | 'throw' = 'truncate',
  opts?: ReadStreamOptions
): Promise<Buffer> {
  if (!body) return Buffer.alloc(0);
  const meta = streamMetaMap.get(body);
  const combinedSignal =
    opts?.signal && meta?.signal
      ? typeof AbortSignal.any === 'function'
        ? AbortSignal.any([opts.signal, meta.signal])
        : opts.signal
      : (opts?.signal ?? meta?.signal);
  const deadlineMs =
    opts?.deadlineMs ??
    (opts?.timeoutMs && opts.timeoutMs > 0 ? Date.now() + opts.timeoutMs : meta?.deadlineMs);

  const reader = body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  let reachedEof = false;
  try {
    while (mode === 'throw' || total < maxBytes) {
      const { done, value } = await readNextWithAbort(reader, combinedSignal, deadlineMs);
      if (done) {
        reachedEof = true;
        break;
      }
      if (!value || !value.byteLength) continue;
      if (mode === 'throw') {
        total += value.byteLength;
        if (total > maxBytes) {
          throw new Error(`download body exceeds ${maxBytes} byte limit`);
        }
        chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
      } else {
        const room = maxBytes - total;
        const len = Math.min(value.byteLength, room);
        chunks.push(Buffer.from(value.buffer, value.byteOffset, len));
        total += len;
      }
    }
  } finally {
    if (!reachedEof) await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  return chunks.length === 0 ? Buffer.alloc(0) : chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total);
}

/** Bounded SSRF-safe HTTP fetch with manual redirect validation (max 5 hops) and cross-host credential stripping. */
export async function fetchBuffer(
  url: string,
  opts: FetchOpts = {},
  maxBytes = 16 * 1024 * 1024
): Promise<{ status: number; headers: Record<string, string>; body: Buffer; finalUrl: string }> {
  const timeoutSignal = AbortSignal.timeout(opts.timeoutMs ?? 20000);
  const signal = opts.signal
    ? typeof AbortSignal.any === 'function'
      ? AbortSignal.any([opts.signal, timeoutSignal])
      : opts.signal
    : timeoutSignal;

  const { res, finalUrl } = await withSafeRedirects(
    url,
    { ...opts, convert301PostToGet: true },
    async ({ current, method, headers, body, dispatcher }) => {
      const r = await undiciFetch(current, { method, headers, body, dispatcher, redirect: 'manual', signal });
      return {
        status: r.status,
        location: r.headers.get('location'),
        discard: () => r.body?.cancel().catch(() => undefined),
        result: (fu) => ({ res: r, finalUrl: fu })
      };
    }
  );
  const body = await readStreamBounded(res.body, maxBytes, 'truncate', { signal });
  const headers: Record<string, string> = {};
  res.headers.forEach((v, k) => { headers[k] = v; });
  return { status: res.status, headers, body, finalUrl };
}

export function warpOff(
  host: string,
  rules?: Record<string, { warp?: boolean; adblock?: boolean; nativePlayer?: boolean }>
): boolean {
  const clean = host.trim().toLowerCase();
  return Boolean(clean && rules?.[clean]?.warp === false);
}

/** Streaming request keeping parent signal + body-read timeout active until res.body completes or cancels. */
export async function streamRequest(
  url: string,
  opts: FetchOpts = {}
): Promise<{
  status: number;
  url: string;
  headers: Headers;
  body: ReadableStream<Uint8Array> | null;
  signal?: AbortSignal;
  deadlineMs?: number;
}> {
  const ac = new AbortController();
  const onParentAbort = (): void => ac.abort(opts.signal?.reason);
  if (opts.signal) {
    if (opts.signal.aborted) ac.abort(opts.signal.reason);
    else opts.signal.addEventListener('abort', onParentAbort, { once: true });
  }
  const headerTimer = opts.timeoutMs && opts.timeoutMs > 0
    ? setTimeout(() => ac.abort(new Error(`upstream header timeout (${opts.timeoutMs}ms)`)), opts.timeoutMs)
    : null;

  let res: { status: number; url: string; headers: Headers; body: ReadableStream<Uint8Array> | null };
  try {
    res = await withSafeRedirects(
      url,
      opts,
      async ({ current, method, headers, body, dispatcher }) => {
        const r = await undiciFetch(current, { method, headers, body, dispatcher, redirect: 'manual', signal: ac.signal });
        return {
          status: r.status,
          location: r.headers.get('location'),
          discard: () => r.body?.cancel().catch(() => undefined),
          result: (fu) => ({ status: r.status, url: fu, headers: r.headers, body: r.body })
        };
      }
    );
  } catch (err) {
    if (headerTimer) clearTimeout(headerTimer);
    if (opts.signal) opts.signal.removeEventListener('abort', onParentAbort);
    throw err;
  }

  if (headerTimer) clearTimeout(headerTimer);
  const rawBody = res.body;
  if (!rawBody) {
    if (opts.signal) opts.signal.removeEventListener('abort', onParentAbort);
    return { ...res, signal: ac.signal };
  }
  if (ac.signal.aborted) {
    if (opts.signal) opts.signal.removeEventListener('abort', onParentAbort);
    void rawBody.cancel().catch(() => undefined);
    throw toAbortError(ac.signal.reason, 'stream aborted');
  }

  const bodyTimeoutMs =
    opts.bodyTimeoutMs !== undefined
      ? (opts.bodyTimeoutMs > 0 ? opts.bodyTimeoutMs : 0)
      : (opts.timeoutMs && opts.timeoutMs > 0 ? opts.timeoutMs : 0);
  const deadlineMs = bodyTimeoutMs > 0 ? Date.now() + bodyTimeoutMs : undefined;
  const idleMs = bodyTimeoutMs > 0 ? 0 : DEFAULT_STREAM_BODY_IDLE_MS;

  const origReader = rawBody.getReader();
  let finished = false;
  let bodyTimer: ReturnType<typeof setTimeout> | null = null;
  let onAcAbort: (() => void) | null = null;

  const cleanup = (): void => {
    if (finished) return;
    finished = true;
    if (bodyTimer) {
      clearTimeout(bodyTimer);
      bodyTimer = null;
    }
    if (opts.signal) opts.signal.removeEventListener('abort', onParentAbort);
    if (onAcAbort) {
      ac.signal.removeEventListener('abort', onAcAbort);
      onAcAbort = null;
    }
  };

  const armIdleTimer = (): void => {
    if (finished || idleMs <= 0) return;
    if (bodyTimer) clearTimeout(bodyTimer);
    bodyTimer = setTimeout(() => ac.abort(new Error(`upstream body idle timeout (${idleMs}ms)`)), idleMs);
  };

  const wrappedBody = new ReadableStream<Uint8Array>({
    start(controller) {
      onAcAbort = () => {
        const reason = toAbortError(ac.signal.reason, 'stream aborted');
        cleanup();
        try { controller.error(reason); } catch { /* already closed/errored */ }
        void origReader.cancel(reason).catch(() => undefined);
      };
      if (ac.signal.aborted) {
        onAcAbort();
        return;
      }
      ac.signal.addEventListener('abort', onAcAbort, { once: true });
      if (deadlineMs !== undefined) {
        bodyTimer = setTimeout(
          () => ac.abort(new Error(`upstream body timeout (${bodyTimeoutMs}ms)`)),
          Math.max(1, bodyTimeoutMs)
        );
      } else {
        armIdleTimer();
      }
    },
    async pull(controller) {
      if (finished) return;
      try {
        for (;;) {
          const { done, value } = await origReader.read();
          if (finished) return;
          if (done) {
            cleanup();
            try { controller.close(); } catch { /* ignore */ }
            return;
          }
          if (idleMs > 0) armIdleTimer();
          if (value && value.byteLength > 0) {
            controller.enqueue(value);
            return;
          }
        }
      } catch (err) {
        cleanup();
        try { controller.error(err); } catch { /* ignore */ }
      }
    },
    cancel(reason) {
      cleanup();
      void origReader.cancel(reason).catch(() => undefined);
    }
  });

  streamMetaMap.set(wrappedBody, { signal: ac.signal, deadlineMs });
  return { ...res, body: wrappedBody, signal: ac.signal, deadlineMs };
}

export function withTimeoutFallback<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise<T>((resolve) => {
    let settled = false;
    const finish = (val: T): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(val);
    };
    const timer = setTimeout(() => finish(fallback), ms);
    timer.unref?.();
    p.then(finish, () => finish(fallback));
  });
}

export function abortableDelay(ms: number, signal?: AbortSignal): { promise: Promise<void>; cancel: () => void } {
  if (signal?.aborted) return { promise: Promise.resolve(), cancel: () => undefined };
  let cancel = (): void => undefined;
  const promise = new Promise<void>((resolve) => {
    let done = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = (): void => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', finish);
      resolve();
    };
    cancel = finish;
    timer = setTimeout(finish, Math.max(0, Number.isFinite(ms) ? ms : 0));
    timer.unref?.();
    signal?.addEventListener('abort', finish, { once: true });
  });
  return { promise, cancel };
}

export function timingSafeStringEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  return ba.length > 0 && ba.length === bb.length && timingSafeEqual(ba, bb);
}

export const SHORT_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export function normalizeShortCode(raw: unknown, maxLen?: number): string {
  const clean = String(raw ?? '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  return maxLen && maxLen > 0 ? clean.slice(0, maxLen) : clean;
}

export function generateShortCode(len = 6): string {
  const bytes = randomBytes(len);
  let out = '';
  for (let i = 0; i < len; i++) out += SHORT_CODE_ALPHABET[bytes[i] & 31];
  return out;
}

export function setBoundedMap<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  if (map.has(key)) map.delete(key);
  while (map.size >= max) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
  map.set(key, value);
}

export function parseByteRange(rangeHeader: string | undefined, totalLength: number): { start: number; end: number } | null {
  if (!rangeHeader || totalLength <= 0) return null;
  const m = RANGE_HEADER_RE.exec(rangeHeader.trim());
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

/* -------------------------------------------------------------------------- SOCKS5 */

const SOCKS5_MAX_HANDSHAKE_BYTES = 1024;

export async function socksConnect(
  proxy: { host: string; port: number; user?: string; pass?: string },
  target: { host: string; port: number },
  timeoutMs: number
): Promise<Socket> {
  const userBuf = proxy.user ? Buffer.from(proxy.user, 'utf8') : null;
  const passBuf = proxy.user ? Buffer.from(proxy.pass ?? '', 'utf8') : null;
  if (userBuf && userBuf.length > 255) throw new Error('socks: username exceeds 255 bytes');
  if (passBuf && passBuf.length > 255) throw new Error('socks: password exceeds 255 bytes');
  const hostBuf = Buffer.from(String(target.host ?? ''), 'utf8');
  if (hostBuf.length === 0 || hostBuf.length > 255) throw new Error('socks: target host length invalid');
  if (!Number.isInteger(target.port) || target.port < 1 || target.port > 65535) {
    throw new Error('socks: target port invalid');
  }

  const resolved = await resolveAndValidateHost(proxy.host, {
    allowLoopback: true,
    allowPrivate: true,
    allowEnvOverride: false
  });
  const targetIp = resolved[0];
  const socket = tcpConnect({ host: targetIp.address, family: targetIp.family, port: proxy.port });
  await new Promise<void>((resolve, reject) => {
    const done = (err?: Error): void => {
      socket.off('connect', onConnect);
      socket.off('error', onError);
      socket.off('timeout', onTimeout);
      if (err) reject(err);
      else resolve();
    };
    const onConnect = (): void => done();
    const onError = (err: Error): void => done(err);
    const onTimeout = (): void => { socket.destroy(); done(new Error('socks connect timeout')); };
    socket.once('connect', onConnect);
    socket.once('error', onError);
    socket.setTimeout(timeoutMs, onTimeout);
  });

  let recvBuf: Buffer = Buffer.alloc(0);
  let sockErr: Error | null = null;
  let sockEnded = false;
  let waiter: { n: number; resolve: (b: Buffer) => void; reject: (e: Error) => void } | null = null;

  const pump = (): void => {
    if (!waiter) return;
    if (recvBuf.length >= waiter.n) {
      const w = waiter;
      waiter = null;
      const out = recvBuf.subarray(0, w.n);
      recvBuf = recvBuf.subarray(w.n);
      w.resolve(out);
    } else if (sockErr || sockEnded) {
      const w = waiter;
      waiter = null;
      w.reject(sockErr ?? new Error('socks: unexpected EOF'));
    }
  };
  const onData = (chunk: Buffer): void => {
    if (recvBuf.length + chunk.length > SOCKS5_MAX_HANDSHAKE_BYTES) {
      sockErr = new Error('socks: handshake buffer overflow');
      socket.destroy();
      pump();
      return;
    }
    recvBuf = recvBuf.length ? Buffer.concat([recvBuf, chunk]) : chunk;
    pump();
  };
  const onErr = (err: Error): void => { sockErr = err; pump(); };
  const onEnd = (): void => { sockEnded = true; pump(); };
  const onTimeout = (): void => { sockErr = new Error('socks handshake timeout'); socket.destroy(); pump(); };
  socket.on('data', onData);
  socket.once('error', onErr);
  socket.once('close', onEnd);
  socket.once('end', onEnd);
  socket.setTimeout(timeoutMs, onTimeout);

  const read = (n: number): Promise<Buffer> => {
    if (n <= 0) return Promise.resolve(Buffer.alloc(0));
    if (recvBuf.length >= n) {
      const out = recvBuf.subarray(0, n);
      recvBuf = recvBuf.subarray(n);
      return Promise.resolve(out);
    }
    if (sockErr) return Promise.reject(sockErr);
    if (sockEnded) return Promise.reject(new Error('socks: unexpected EOF'));
    return new Promise((resolve, reject) => { waiter = { n, resolve, reject }; });
  };

  try {
    const hasAuth = Boolean(userBuf);
    socket.write(Buffer.from([0x05, hasAuth ? 0x02 : 0x01, 0x00, ...(hasAuth ? [0x02] : [])]));
    const method = await read(2);
    if (method[0] !== 0x05) throw new Error('socks: bad version');
    if (method[1] === 0x02 && userBuf && passBuf) {
      socket.write(Buffer.concat([Buffer.from([0x01, userBuf.length]), userBuf, Buffer.from([passBuf.length]), passBuf]));
      if ((await read(2))[1] !== 0x00) throw new Error('socks: auth failed');
    } else if (method[1] !== 0x00) {
      throw new Error('socks: no acceptable auth method');
    }

    const portBuf = Buffer.alloc(2);
    portBuf.writeUInt16BE(target.port);
    socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x03, hostBuf.length]), hostBuf, portBuf]));
    const head = await read(4);
    if (head[1] !== 0x00) throw new Error(`socks: connect failed (reply ${head[1]})`);
    if (head[3] === 0x01) await read(6);
    else if (head[3] === 0x03) await read((await read(1))[0] + 2);
    else if (head[3] === 0x04) await read(18);
  } catch (err) {
    socket.destroy();
    throw err;
  } finally {
    socket.setTimeout(0);
    socket.off('timeout', onTimeout);
    socket.off('data', onData);
    socket.off('error', onErr);
    socket.off('close', onEnd);
    socket.off('end', onEnd);
  }
  if (recvBuf.length > 0) socket.unshift(recvBuf);
  return socket;
}

export function validateProxyUrl(raw: unknown): { ok: true; url: string; isSocks: boolean } | { ok: false; error: string } {
  if (typeof raw !== 'string') return { ok: false, error: 'proxyUrl must be a string' };
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, url: '', isSocks: false };
  if (/[\r\n\0]/.test(trimmed)) return { ok: false, error: 'proxyUrl contains control characters' };
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'proxyUrl is not a valid URL' };
  }
  const proto = parsed.protocol.toLowerCase();
  const isSocks = proto === 'socks:' || proto === 'socks5:' || proto === 'socks5h:';
  if (!isSocks && proto !== 'http:' && proto !== 'https:') {
    return { ok: false, error: `unsupported proxy scheme (${parsed.protocol}); use http, https, or socks5` };
  }
  if (!parsed.hostname) return { ok: false, error: 'proxyUrl missing hostname' };
  if ((parsed.pathname && parsed.pathname !== '/') || parsed.search || parsed.hash) {
    return { ok: false, error: 'proxyUrl must not contain a path, query, or hash' };
  }
  if (parsed.port) {
    const port = Number(parsed.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return { ok: false, error: 'proxyUrl port must be between 1 and 65535' };
    }
  }
  if (isSocks) {
    let user = '';
    let pass = '';
    try {
      user = parsed.username ? decodeURIComponent(parsed.username) : '';
      pass = parsed.password ? decodeURIComponent(parsed.password) : '';
    } catch {
      return { ok: false, error: 'proxyUrl contains malformed percent-encoding' };
    }
    if (Buffer.byteLength(user, 'utf8') > 255 || Buffer.byteLength(pass, 'utf8') > 255) {
      return { ok: false, error: 'socks credentials exceed 255 bytes' };
    }
  }
  const blocked = isBlockedUrlTarget(`http://${parsed.host}/`, {
    allowLoopback: true,
    allowPrivate: true,
    allowEnvOverride: false
  });
  if (blocked) return { ok: false, error: `proxyUrl target blocked: ${blocked}` };
  return { ok: true, url: trimmed, isSocks };
}

export function socksDispatcher(proxyUrl: string): Dispatcher {
  const checked = validateProxyUrl(proxyUrl);
  if (!checked.ok || !checked.url || !checked.isSocks) {
    throw new SsrfError(checked.ok ? 'invalid SOCKS proxy URL' : checked.error);
  }
  const u = new URL(checked.url);
  const port = u.port ? Number(u.port) : 1080;
  const proxy = {
    host: u.hostname,
    port,
    user: u.username ? decodeURIComponent(u.username) : undefined,
    pass: u.password ? decodeURIComponent(u.password) : undefined
  };
  return new Agent({
    ...WARM_AGENT_OPTS,
    allowH2: false,
    connect: (opts, callback) => {
      const host = String(opts.host ?? opts.servername ?? opts.hostname);
      const targetPort = Number(opts.port ?? (opts.protocol === 'https:' ? 443 : 80));
      const hostLiteral = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
      const blocked = isBlockedUrlTarget(`http://${hostLiteral}:${targetPort}`, { allowLoopback: false, allowPrivate: false });
      if (blocked) {
        callback(new SsrfError(blocked), null);
        return;
      }
      socksConnect(proxy, { host, port: targetPort }, 15000)
        .then((raw) => {
          if (raw.destroyed) return callback(new Error('socks: socket destroyed'), null);
          if (String(opts.protocol) === 'https:') {
            const sock = tlsConnect({ socket: raw, servername: host });
            sock.once('secureConnect', () => callback(null, sock));
            sock.once('error', (err) => callback(err, null));
          } else {
            callback(null, raw);
          }
        })
        .catch((err: Error) => callback(err, null));
    }
  });
}

export async function buildDispatcher(proxyUrl?: string, warpCli?: boolean): Promise<Dispatcher> {
  if (proxyUrl) {
    const checked = validateProxyUrl(proxyUrl);
    if (!checked.ok) throw new SsrfError(checked.error);
    if (checked.url) {
      if (checked.isSocks) return socksDispatcher(checked.url);
      const proxyLookup = createSafeLookup({ allowLoopback: true, allowPrivate: true, allowEnvOverride: false });
      return new ProxyAgent({
        uri: checked.url,
        ...WARM_AGENT_OPTS,
        connect: { autoSelectFamily: false, lookup: proxyLookup },
        proxyTls: { autoSelectFamily: false, lookup: proxyLookup }
      });
    }
  }
  if (warpCli && (await tcpReachable('127.0.0.1', 40000, 800))) {
    return socksDispatcher('socks5://127.0.0.1:40000');
  }
  return createDirectDispatcher();
}

export function tcpReachable(host: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = tcpConnect({ host, port }, () => { sock.destroy(); resolve(true); });
    sock.setTimeout(timeoutMs, () => { sock.destroy(); resolve(false); });
    sock.on('error', () => resolve(false));
  });
}

export function ah(fn: (req: Request, res: Response) => Promise<unknown>) {
  return (req: Request, res: Response, next: NextFunction) => { fn(req, res).catch(next); };
}

/* -------------------------------------------------------------------------- LAN IPs */

const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const VIRTUAL_IFACE_RE =
  /^(docker\d*|br-[0-9a-f]+|veth|virbr|vmnet|vboxnet|cni\d*|flannel|calico|weave|kube|podman|nerdctl|lxc|lxd|incus|lo\d*|tun\d*|tap\d*|utun\d*|wg\d*|tailscale\d*|ts\d*|zt\w*|ppp\d*|awdl\d*|llw\d*|anpi\d*|bridge\d*)|vethernet\s*\((?:wsl|default switch|docker|nat)|hyper-v|virtualbox|vmware|loopback|npcap|tailscale|zerotier|wireguard/i;
const PHYSICAL_IFACE_RE = /^(en\d+|eth\d+|wlan\d+|wlp\w+|enp\w+|eno\w+|ens\w+|wi-?fi|ethernet)/i;

function lanScore(ip: string, isPhys: boolean): number {
  if (ip.startsWith('192.168.')) return isPhys ? 0 : 15;
  if (ip.startsWith('10.')) return isPhys ? 5 : 20;
  const m = /^172\.(\d+)\./.exec(ip);
  if (m && Number(m[1]) >= 16 && Number(m[1]) <= 31 && Number(m[1]) !== 17) return isPhys ? 10 : 25;
  return isPhys ? 30 : 40;
}

function isExcludedIpv4(ip: string): boolean {
  if (!IPV4_RE.test(ip)) return true;
  if (ip === '0.0.0.0' || ip.startsWith('127.') || ip.startsWith('169.254.') || ip.startsWith('172.17.')) return true;
  const m = /^100\.(\d+)\./.exec(ip);
  return Boolean(m && Number(m[1]) >= 64 && Number(m[1]) <= 127);
}

/** Filter and prioritize reachable LAN IPv4 addresses for Smart TVs & addons. */
export function selectLanAddresses(
  ifaces: NodeJS.Dict<os.NetworkInterfaceInfo[]>,
  overrideIp = ''
): string[] {
  const candidates: Array<{ ip: string; score: number }> = [];
  const seen = new Set<string>();

  const cleanOverride = overrideIp.trim();
  if (cleanOverride && IPV4_RE.test(cleanOverride) && !cleanOverride.startsWith('127.')) {
    seen.add(cleanOverride);
    candidates.push({ ip: cleanOverride, score: -1 });
  }

  for (const [name, list] of Object.entries(ifaces)) {
    if (!list || VIRTUAL_IFACE_RE.test(name)) continue;
    const isPhys = PHYSICAL_IFACE_RE.test(name);
    for (const ni of list) {
      const fam = String(ni.family);
      if ((fam !== 'IPv4' && fam !== '4') || ni.internal) continue;
      if (isExcludedIpv4(ni.address) || seen.has(ni.address)) continue;
      seen.add(ni.address);
      candidates.push({ ip: ni.address, score: lanScore(ni.address, isPhys) });
    }
  }

  candidates.sort((a, b) => a.score - b.score || a.ip.localeCompare(b.ip));
  return candidates.map((c) => c.ip);
}

export function lanAddresses(): string[] {
  return selectLanAddresses(os.networkInterfaces(), process.env.EASYPLAY_LAN_IP ?? '');
}
