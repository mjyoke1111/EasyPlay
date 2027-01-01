import * as dns from 'node:dns';
import { isIP } from 'node:net';
import { Agent, type Dispatcher } from 'undici';
import {
  classifyHostname,
  classifyIp,
  expandIpv6,
  isLoopbackAliasHostname,
  isMetadataHostname,
  normalizeRawHost,
  parseCanonicalIpv4,
  type IpBlockPolicy
} from '@easyplay/core';

export { expandIpv6 };

export interface SsrfOptions {
  allowLoopback?: boolean;
  allowPrivate?: boolean;
  /** Set false to ignore EASYPLAY_ALLOW_LOOPBACK_PROXY env override (used in unit tests). */
  allowEnvOverride?: boolean;
}

export class SsrfError extends Error {
  readonly status = 403;
  readonly statusCode = 403;
  constructor(message: string) {
    super(message);
    this.name = 'SsrfError';
  }
}

const CTRL_CHARS_RE = /[\r\n\0]/;
const SAFE_HOST_RE =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*|\[[0-9a-f:]+\])(?::(\d{1,5}))?$/i;

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function isSafeKey(key: unknown, maxLen = 256): key is string {
  return typeof key === 'string' && key.length > 0 && key.length <= maxLen && !FORBIDDEN_KEYS.has(key);
}

const POLICIES: readonly IpBlockPolicy[] = [false, true].flatMap((allowLoopback) =>
  [false, true].map((allowPrivate) => Object.freeze({
    allowLoopback,
    allowPrivate,
    blockAllNat64: true,
    blockMulticast: true,
    blockSiteLocal: true,
    blockEc2Imds: true
  }))
);

function serverPolicy(opts?: SsrfOptions): IpBlockPolicy {
  const envOk = opts?.allowEnvOverride !== false;
  const allowLoopback = Boolean(opts?.allowLoopback || (envOk && process.env.EASYPLAY_ALLOW_LOOPBACK_PROXY === '1'));
  const allowPrivate = Boolean(opts?.allowPrivate || (envOk && process.env.EASYPLAY_ALLOW_PRIVATE_PROXY === '1'));
  return POLICIES[(allowLoopback ? 2 : 0) + (allowPrivate ? 1 : 0)];
}

/**
 * Unified IPv4/IPv6 SSRF IP validator.
 * Always blocks unspecified (`0/8`, `::`), link-local / cloud IMDS (`169.254/16`, `fe80::/10`, `fd00:ec2::/32`),
 * NAT64 (`64:ff9b::/96`), multicast/reserved (`224+/4`, `ff00::/8`), and embedded IPv4-mapped/compatible forms.
 * Blocks loopback (`127/8`, `::1`) unless `allowLoopback: true`, and RFC1918/CGNAT/ULA unless `allowPrivate: true`.
 */
export function isBlockedIp(ip: string, opts?: SsrfOptions): string | null {
  return classifyIp(ip, serverPolicy(opts));
}

export function isLoopbackHostname(rawHost: string): boolean {
  const h = normalizeRawHost(rawHost);
  if (!h) return false;
  if (isLoopbackAliasHostname(h)) return true;
  if (h.includes(':') || parseCanonicalIpv4(h)) {
    return classifyIp(h, { allowLoopback: false, allowPrivate: true }) === 'loopback address is blocked';
  }
  return false;
}

export function isLoopbackUrl(urlStr: string): boolean {
  try {
    return isLoopbackHostname(new URL(urlStr).hostname);
  } catch {
    return false;
  }
}

/**
 * Validate an outbound URL string against SSRF (scheme, control chars, cloud metadata hostnames,
 * literal IPv4/IPv6/decimal/hex/octal/mapped/NAT64/link-local/private/loopback).
 */
function checkUrlTarget(urlStr: string, opts?: SsrfOptions): { reason: string | null; parsed?: URL } {
  if (typeof urlStr !== 'string') return { reason: 'invalid URL' };
  const trimmed = urlStr.trim();
  if (!trimmed || CTRL_CHARS_RE.test(trimmed)) return { reason: 'invalid URL' };
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { reason: 'invalid URL' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { reason: `only http(s) URLs are allowed (${parsed.protocol})` };
  }
  const host = normalizeRawHost(parsed.hostname);
  if (!host) return { reason: 'missing hostname' };

  const policy = serverPolicy(opts);
  const hostReason = classifyHostname(host, policy);
  if (hostReason) return { reason: hostReason };
  if (host.includes(':') || isIP(host) !== 0) {
    return { reason: classifyIp(host, policy), parsed };
  }
  return { reason: null, parsed };
}

export function isBlockedUrlTarget(urlStr: string, opts?: SsrfOptions): string | null {
  return checkUrlTarget(urlStr, opts).reason;
}

export const isBlockedProxyTarget = isBlockedUrlTarget;

export function assertSafeUrl(urlStr: string, opts?: SsrfOptions): URL {
  const { reason, parsed } = checkUrlTarget(urlStr, opts);
  if (reason) throw new SsrfError(reason);
  return parsed!;
}

/* -------------------------------------------------------------------------- DNS-Rebinding-Proof Safe Lookup */

const DNS_CACHE_TTL_MS = 60_000;
const DNS_CACHE_MAX = 512;

interface DnsCacheEntry {
  addresses: dns.LookupAddress[];
  expiresAt: number;
}

const dnsCache = new Map<string, DnsCacheEntry>();
const dnsInflight = new Map<string, Promise<dns.LookupAddress[]>>();

function sortIpv4First(list: dns.LookupAddress[]): dns.LookupAddress[] {
  const v4: dns.LookupAddress[] = [];
  const v6: dns.LookupAddress[] = [];
  for (const a of list) {
    if (a.family === 4) v4.push(a);
    else v6.push(a);
  }
  return v4.length && v6.length ? [...v4, ...v6] : list;
}

async function resolveHostnameCached(hostname: string): Promise<dns.LookupAddress[]> {
  const key = normalizeRawHost(hostname);
  const now = Date.now();
  const hit = dnsCache.get(key);
  if (hit && hit.expiresAt > now) {
    dnsCache.delete(key);
    dnsCache.set(key, hit);
    return hit.addresses;
  }
  if (hit) dnsCache.delete(key);

  const pending = dnsInflight.get(key);
  if (pending) return pending;

  const job = dns.promises
    .lookup(hostname, { all: true, verbatim: false })
    .then((raw) => {
      const addresses = sortIpv4First(Array.isArray(raw) ? raw : []);
      if (addresses.length > 0) {
        if (dnsCache.size >= DNS_CACHE_MAX) {
          const oldest = dnsCache.keys().next().value;
          if (oldest !== undefined) dnsCache.delete(oldest);
        }
        dnsCache.set(key, { addresses, expiresAt: Date.now() + DNS_CACHE_TTL_MS });
      }
      return addresses;
    })
    .finally(() => {
      if (dnsInflight.get(key) === job) dnsInflight.delete(key);
    });

  dnsInflight.set(key, job);
  return job;
}

/** Resolve hostname via coalesced cache and assert EVERY returned IP passes SSRF policy. */
export async function resolveAndValidateHost(hostname: string, opts?: SsrfOptions): Promise<dns.LookupAddress[]> {
  const policy = serverPolicy(opts);
  const clean = normalizeRawHost(hostname);
  if (!clean) throw new SsrfError('missing hostname');

  if (isMetadataHostname(clean)) {
    throw new SsrfError('cloud metadata host is blocked');
  }
  if (isLoopbackAliasHostname(clean)) {
    if (!policy.allowLoopback) throw new SsrfError('loopback host is blocked');
    return [{ address: '127.0.0.1', family: 4 }];
  }

  const ipVer = isIP(clean);
  if (ipVer === 4 || ipVer === 6) {
    const blocked = classifyIp(clean, policy);
    if (blocked) throw new SsrfError(blocked);
    return [{ address: clean, family: ipVer }];
  }

  const addresses = await resolveHostnameCached(clean);
  if (!addresses.length) throw new SsrfError(`DNS resolution returned no addresses for ${clean}`);
  for (const addr of addresses) {
    const blocked = classifyIp(addr.address, policy);
    if (blocked) throw new SsrfError(`resolved IP blocked (${blocked})`);
  }
  return addresses;
}

/** Validate both the URL string AND DNS resolution of its host against SSRF policy. */
export async function assertSafeUrlAsync(urlStr: string, opts?: SsrfOptions): Promise<URL> {
  const parsed = assertSafeUrl(urlStr, opts);
  const host = normalizeRawHost(parsed.hostname);
  const ipVer = isIP(host);
  if (ipVer === 0 && !isLoopbackAliasHostname(host)) {
    await resolveAndValidateHost(host, opts);
  }
  return parsed;
}

/**
 * DNS-rebinding-proof Undici `connect.lookup` hook.
 * Resolves DNS with inflight coalescing + cache, validates EVERY returned IP via `isBlockedIp`,
 * and pins the validated IP directly to the socket connect.
 */
export function createSafeLookup(opts?: SsrfOptions): NonNullable<import('node:net').TcpNetConnectOpts['lookup']> {
  const lookupFn = (
    hostname: string,
    options: dns.LookupOneOptions | dns.LookupAllOptions | dns.LookupOptions | number,
    callback: (...args: unknown[]) => void
  ): void => {
    const parsedOpts = typeof options === 'number' ? { family: options } : (options ?? {});
    const wantAll = Boolean((parsedOpts as dns.LookupAllOptions).all);
    const reqFamily = Number((parsedOpts as dns.LookupOneOptions).family ?? 0) || 0;

    resolveAndValidateHost(hostname, opts).then(
      (addresses) => {
        const filtered = reqFamily === 4 || reqFamily === 6 ? addresses.filter((a) => a.family === reqFamily) : addresses;
        const chosen = filtered.length ? filtered : addresses;
        if (wantAll) {
          callback(null, chosen.map((a) => ({ address: a.address, family: a.family })));
        } else {
          callback(null, chosen[0].address, chosen[0].family);
        }
      },
      (err: Error) => callback(err)
    );
  };
  return lookupFn as unknown as NonNullable<import('node:net').TcpNetConnectOpts['lookup']>;
}

const SAFE_AGENT_OPTS = {
  connections: 64,
  pipelining: 1,
  allowH2: true,
  keepAliveTimeout: 60_000,
  keepAliveMaxTimeout: 120_000,
  connectTimeout: 10_000,
  autoSelectFamily: false
} as const;

export const SAFE_DIRECT_MARKER = Symbol('easyplay.safeDirectDispatcher');

export function createSafeDirectDispatcher(opts?: SsrfOptions): Dispatcher {
  const agent = new Agent({
    ...SAFE_AGENT_OPTS,
    connect: {
      autoSelectFamily: false,
      lookup: createSafeLookup(opts)
    }
  });
  (agent as unknown as Record<symbol, SsrfOptions>)[SAFE_DIRECT_MARKER] = opts ?? {};
  return agent;
}

let sharedStrictAgent: Dispatcher | null = null;
let sharedLoopbackAgent: Dispatcher | null = null;
let sharedPrivateNoLoopbackAgent: Dispatcher | null = null;
let sharedPrivateLoopbackAgent: Dispatcher | null = null;

/** Lazily created shared Undici dispatchers pinned to DNS-rebinding-proof lookup hooks. */
export function getSharedSafeDispatcher(opts?: SsrfOptions): Dispatcher {
  const policy = serverPolicy(opts);
  if (policy.allowPrivate) {
    if (policy.allowLoopback) {
      return (sharedPrivateLoopbackAgent ??= createSafeDirectDispatcher({ allowLoopback: true, allowPrivate: true, allowEnvOverride: false }));
    }
    return (sharedPrivateNoLoopbackAgent ??= createSafeDirectDispatcher({ allowLoopback: false, allowPrivate: true, allowEnvOverride: false }));
  }
  if (policy.allowLoopback) {
    return (sharedLoopbackAgent ??= createSafeDirectDispatcher({ allowLoopback: true, allowPrivate: false, allowEnvOverride: false }));
  }
  return (sharedStrictAgent ??= createSafeDirectDispatcher({ allowLoopback: false, allowPrivate: false, allowEnvOverride: false }));
}

const PROXY_FWD_HEADERS = [
  'x-forwarded-for',
  'forwarded',
  'x-real-ip',
  'cf-connecting-ip',
  'true-client-ip',
  'x-forwarded-host',
  'x-forwarded-proto'
] as const;

/* -------------------------------------------------------------------------- Redirect & Header Helpers */

export function stripCrossHostAuthHeaders(headers: Record<string, string>): void {
  for (const k of Object.keys(headers)) {
    const lower = k.toLowerCase();
    if (lower === 'cookie' || lower === 'authorization' || lower === 'proxy-authorization') {
      delete headers[k];
    }
  }
}

export function isCrossHostOrDowngrade(prevUrl: string, nextUrl: string): boolean {
  try {
    const prev = new URL(prevUrl);
    const next = new URL(nextUrl);
    if (prev.hostname.toLowerCase() !== next.hostname.toLowerCase()) return true;
    if (prev.port !== next.port) return true;
    if (prev.protocol === 'https:' && next.protocol === 'http:') return true;
    return false;
  } catch {
    return true;
  }
}

/**
 * Compute SSRF options for redirect hops: an external initial URL may NEVER redirect into loopback,
 * even if the caller is a direct loopback client.
 */
export function hopSsrfOptions(initialUrl: string, opts?: SsrfOptions): SsrfOptions {
  const eff = serverPolicy(opts);
  return {
    allowLoopback: Boolean(eff.allowLoopback && isLoopbackUrl(initialUrl)),
    allowPrivate: Boolean(eff.allowPrivate),
    allowEnvOverride: false
  };
}

/* -------------------------------------------------------------------------- Loopback / Origin / Host / Client IP */

export function isLoopbackAddress(addr?: string): boolean {
  const a = (addr ?? '').trim().toLowerCase();
  if (!a) return false;
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1' || a.startsWith('127.') || a.startsWith('::ffff:127.');
}

function readReqHeader(
  req: { headers?: Record<string, unknown>; header?: (name: string) => string | undefined },
  name: string
): string {
  const direct = req.headers?.[name];
  if (direct !== undefined) {
    if (Array.isArray(direct)) return String(direct[0] ?? '').trim();
    return direct == null ? '' : String(direct).trim();
  }
  if (req.header) {
    const hv = req.header(name);
    if (hv !== undefined) return String(hv).trim();
  }
  if (req.headers) {
    const lower = name.toLowerCase();
    for (const [k, v] of Object.entries(req.headers)) {
      if (k.toLowerCase() === lower) {
        if (Array.isArray(v)) return String(v[0] ?? '').trim();
        return v == null ? '' : String(v).trim();
      }
    }
  }
  return '';
}

function hasReqHeaderKey(
  req: { headers?: Record<string, unknown> },
  name: string
): boolean {
  if (!req.headers) return false;
  if (Object.prototype.hasOwnProperty.call(req.headers, name)) return true;
  const lower = name.toLowerCase();
  return Object.keys(req.headers).some((k) => k.toLowerCase() === lower);
}

/** Validate that a Host header represents an explicit loopback host (`localhost`, `127.0.0.1`, `[::1]`). */
export function parseLoopbackHostHeader(rawHost: string): { host: string; hostname: string; port: string } | null {
  const safe = validateHostHeader(rawHost);
  if (!safe) return null;
  let hostname = '';
  let port = '';
  if (safe.startsWith('[')) {
    const close = safe.indexOf(']');
    if (close < 0) return null;
    hostname = safe.slice(1, close).toLowerCase();
    const rest = safe.slice(close + 1);
    port = rest.startsWith(':') ? rest.slice(1) : '';
  } else {
    const colon = safe.lastIndexOf(':');
    hostname = (colon >= 0 ? safe.slice(0, colon) : safe).toLowerCase();
    port = colon >= 0 ? safe.slice(colon + 1) : '';
  }
  if (hostname !== 'localhost' && hostname !== '127.0.0.1' && hostname !== '::1') return null;
  return { host: safe, hostname, port };
}

/**
 * Hardened direct-loopback request verification (H1):
 * - Socket must be loopback (`127.x.x.x` or `::1`)
 * - No proxy forwarding headers (`X-Forwarded-*`, `Forwarded`, `X-Real-IP`, `CF-Connecting-IP`, `True-Client-IP`)
 * - `Sec-Fetch-Site` must be absent, `same-origin`, or `none` (rejects `cross-site`, `same-site`, etc.)
 * - `Host` (when present, or on any real HTTP request) must be a validated loopback host (`localhost`, `127.0.0.1`, `[::1]`)
 * - Any non-empty `Origin` (including opaque `Origin: null` and `file://`!) is rejected UNLESS it is a valid
 *   `http(s)` loopback origin matching the server's own loopback port when `Host` is present.
 */
export function isDirectLoopbackRequest(req: {
  httpVersion?: string;
  socket?: { remoteAddress?: string };
  headers?: Record<string, unknown>;
  header?: (name: string) => string | undefined;
}): boolean {
  if (!isLoopbackAddress(req.socket?.remoteAddress)) return false;
  for (const h of PROXY_FWD_HEADERS) {
    if (readReqHeader(req, h)) return false;
  }
  const sfs = readReqHeader(req, 'sec-fetch-site').toLowerCase();
  if (sfs && sfs !== 'same-origin' && sfs !== 'none') return false;

  const rawHostVal = req.headers?.host;
  if (Array.isArray(rawHostVal) && rawHostVal.length !== 1) return false;
  const hostHdr = readReqHeader(req, 'host');
  const parsedHost = hostHdr ? parseLoopbackHostHeader(hostHdr) : null;
  if (hostHdr) {
    if (!parsedHost) return false;
  } else if (hasReqHeaderKey(req, 'host') || typeof req.httpVersion === 'string') {
    return false;
  }

  const origin = readReqHeader(req, 'origin');
  if (origin) {
    let parsed: URL;
    try {
      parsed = new URL(origin);
    } catch {
      // Rejects opaque `Origin: null`, malformed origins, etc.
      return false;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const oHost = normalizeRawHost(parsed.hostname);
    if (oHost !== 'localhost' && oHost !== '127.0.0.1' && oHost !== '::1') return false;
    if (parsedHost) {
      const originPort = parsed.port || (parsed.protocol === 'https:' ? '443' : '80');
      const hostPort = parsedHost.port || '80';
      if (originPort !== hostPort) return false;
    }
  }
  return true;
}

/**
 * Safe client IP extraction (H2):
 * Only reads `X-Forwarded-For` when `process.env.TRUST_PROXY === '1'` (taking the rightmost non-loopback hop).
 * Otherwise always uses `req.socket.remoteAddress`.
 */
export function clientIpOf(req: {
  socket?: { remoteAddress?: string };
  headers?: Record<string, unknown>;
  header?: (name: string) => string | undefined;
}): string {
  const remote = String(req.socket?.remoteAddress ?? '').trim().toLowerCase();
  if (process.env.TRUST_PROXY === '1') {
    const xff = readReqHeader(req, 'x-forwarded-for');
    if (xff) {
      const hops = xff.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
      for (let i = hops.length - 1; i >= 0; i--) {
        if (!isLoopbackAddress(hops[i])) return hops[i];
      }
      if (hops.length > 0) return hops[hops.length - 1];
    }
  }
  return remote || 'unknown';
}

export function validateHostHeader(raw: string): string | null {
  const clean = String(raw ?? '').trim();
  if (!clean || clean.length > 255 || CTRL_CHARS_RE.test(clean)) return null;
  const m = SAFE_HOST_RE.exec(clean);
  if (!m) return null;
  if (m[1]) {
    const port = Number(m[1]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  }
  return clean;
}

/** Validate Host / X-Forwarded-Host against strict hostname:port regex; trust X-Forwarded-* only when TRUST_PROXY=1. */
export function resolveSafeOrigin(
  req: {
    protocol?: string;
    socket?: { remoteAddress?: string };
    headers?: Record<string, unknown>;
    header?: (name: string) => string | undefined;
  },
  fallbackPort = 8085
): string {
  const trustProxy = process.env.TRUST_PROXY === '1';
  const fwdProto = trustProxy ? readReqHeader(req, 'x-forwarded-proto').split(',')[0].trim().toLowerCase() : '';
  const proto = fwdProto === 'https' || req.protocol === 'https' ? 'https' : 'http';
  const fwdHost = trustProxy ? readReqHeader(req, 'x-forwarded-host').split(',')[0].trim() : '';
  const reqHost = readReqHeader(req, 'host').split(',')[0].trim();
  const safeHost = validateHostHeader(fwdHost) ?? validateHostHeader(reqHost) ?? `127.0.0.1:${fallbackPort}`;
  return `${proto}://${safeHost}`;
}

/* -------------------------------------------------------------------------- PIN Brute-Force Limiter (H2) */

interface PinRateState {
  failures: number[];
  lockedUntil: number;
  streak: number;
}

export class PinRateLimiter {
  private readonly states = new Map<string, PinRateState>();
  private readonly maxEntries = 1024;

  constructor(
    private readonly maxFailures = 5,
    private readonly windowMs = 5 * 60_000,
    private readonly baseLockMs = 15_000,
    private readonly maxLockMs = 15 * 60_000,
    private readonly now: () => number = () => Date.now()
  ) {}

  check(ip: string): { allowed: boolean; retryAfterSec: number } {
    const t = this.now();
    const st = this.states.get(ip);
    if (!st) return { allowed: true, retryAfterSec: 0 };
    if (st.lockedUntil > t) {
      return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((st.lockedUntil - t) / 1000)) };
    }
    return { allowed: true, retryAfterSec: 0 };
  }

  recordFailure(ip: string): { locked: boolean; retryAfterSec: number; attempts: number } {
    const t = this.now();
    const cutoff = t - this.windowMs;
    let st = this.states.get(ip);
    if (!st) {
      st = { failures: [], lockedUntil: 0, streak: 0 };
    } else {
      st.failures = st.failures.filter((ts) => ts > cutoff);
      this.states.delete(ip);
    }
    st.failures.push(t);
    st.streak += 1;

    if (st.failures.length >= this.maxFailures) {
      const exp = Math.min(8, Math.max(0, st.streak - this.maxFailures));
      const lockMs = Math.min(this.maxLockMs, this.baseLockMs * Math.pow(2, exp));
      st.lockedUntil = t + lockMs;
    }

    if (this.states.size >= this.maxEntries) {
      const oldest = this.states.keys().next().value;
      if (oldest !== undefined) this.states.delete(oldest);
    }
    this.states.set(ip, st);

    const locked = st.lockedUntil > t;
    return {
      locked,
      retryAfterSec: locked ? Math.max(1, Math.ceil((st.lockedUntil - t) / 1000)) : 0,
      attempts: st.failures.length
    };
  }

  recordSuccess(ip: string): void {
    this.states.delete(ip);
  }

  clear(): void {
    this.states.clear();
  }
}

/* -------------------------------------------------------------------------- Bounded Async Semaphore (M4) */

export class Semaphore {
  private active = 0;
  private readonly queue: Array<{ resolve: () => void; reject: (err: Error) => void }> = [];

  constructor(
    private readonly maxConcurrent: number,
    private readonly maxQueue = 32
  ) {}

  get inUse(): number {
    return this.active;
  }

  acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) return Promise.reject(new Error('aborted'));
    if (this.active < this.maxConcurrent) {
      this.active += 1;
      let released = false;
      return Promise.resolve(() => {
        if (released) return;
        released = true;
        this.release();
      });
    }
    if (this.queue.length >= this.maxQueue) {
      return Promise.reject(new Error('server busy: concurrency limit reached'));
    }
    return new Promise<() => void>((resolve, reject) => {
      const entry = {
        resolve: () => {
          signal?.removeEventListener('abort', onAbort);
          this.active += 1;
          let released = false;
          resolve(() => {
            if (released) return;
            released = true;
            this.release();
          });
        },
        reject: (err: Error) => {
          signal?.removeEventListener('abort', onAbort);
          reject(err);
        }
      };
      const onAbort = (): void => {
        const idx = this.queue.indexOf(entry);
        if (idx >= 0) this.queue.splice(idx, 1);
        reject(new Error('aborted'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.queue.push(entry);
    });
  }

  private release(): void {
    this.active = Math.max(0, this.active - 1);
    const next = this.queue.shift();
    if (next) next.resolve();
  }
}
