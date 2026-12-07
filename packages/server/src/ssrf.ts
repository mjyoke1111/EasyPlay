import * as dns from 'node:dns';
import { isIP } from 'node:net';
import { Agent, type Dispatcher } from 'undici';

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

const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const CTRL_CHARS_RE = /[\r\n\0]/;
const SAFE_HOST_RE =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*|\[[0-9a-f:]+\])(?::(\d{1,5}))?$/i;

const BLOCKED_METADATA_HOSTS = new Set([
  'metadata.google.internal',
  'metadata.goog',
  'metadata',
  'instance-data',
  'instance-data.ec2.internal'
]);

const LOOPBACK_HOSTS = new Set(['localhost', 'ip6-localhost', 'ip6-loopback']);

const PROXY_FWD_HEADERS = [
  'x-forwarded-for',
  'forwarded',
  'x-real-ip',
  'cf-connecting-ip',
  'true-client-ip',
  'x-forwarded-host',
  'x-forwarded-proto'
] as const;

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function isSafeKey(key: unknown, maxLen = 256): key is string {
  return typeof key === 'string' && key.length > 0 && key.length <= maxLen && !FORBIDDEN_KEYS.has(key);
}

function normalizeRawHost(raw: string): string {
  let h = String(raw ?? '').trim().toLowerCase();
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1);
  const zoneIdx = h.indexOf('%');
  if (zoneIdx >= 0) h = h.slice(0, zoneIdx);
  while (h.endsWith('.')) h = h.slice(0, -1);
  return h;
}

/** Expand any valid IPv6 literal (including embedded IPv4 dotted suffix) into 8 16-bit words. */
export function expandIpv6(raw: string): number[] | null {
  let addr = normalizeRawHost(raw);
  if (!addr) return null;
  const lastColon = addr.lastIndexOf(':');
  if (lastColon >= 0 && addr.includes('.')) {
    const tail = addr.slice(lastColon + 1);
    if (!IPV4_RE.test(tail)) return null;
    const octets = tail.split('.').map(Number);
    if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    addr = `${addr.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = addr.split('::');
  if (halves.length > 2) return null;
  let groups: string[];
  if (halves.length === 2) {
    const left = halves[0] ? halves[0].split(':') : [];
    const right = halves[1] ? halves[1].split(':') : [];
    const missing = 8 - left.length - right.length;
    if (missing < 1) return null;
    groups = [...left, ...new Array<string>(missing).fill('0'), ...right];
  } else {
    groups = addr.split(':');
    if (groups.length !== 8) return null;
  }
  const out: number[] = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/i.test(g)) return null;
    out.push(parseInt(g, 16));
  }
  return out;
}

function checkIpv4Octets(octets: number[], opts: { allowLoopback: boolean; allowPrivate: boolean }): string | null {
  if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return 'invalid IPv4 address';
  }
  const [a, b] = octets;
  if (a === 0) return 'unspecified address is blocked';
  if (a === 169 && b === 254) return 'link-local/cloud metadata address is blocked';
  if (a >= 224) return 'multicast or reserved address is blocked';
  if (a === 127) return opts.allowLoopback ? null : 'loopback address is blocked';
  if (
    a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127)
  ) {
    return opts.allowPrivate ? null : 'private network address is blocked';
  }
  return null;
}

function effectiveOpts(opts?: SsrfOptions): { allowLoopback: boolean; allowPrivate: boolean } {
  const envLoopback = opts?.allowEnvOverride !== false && process.env.EASYPLAY_ALLOW_LOOPBACK_PROXY === '1';
  const envPrivate = opts?.allowEnvOverride !== false && process.env.EASYPLAY_ALLOW_PRIVATE_PROXY === '1';
  return {
    allowLoopback: Boolean(opts?.allowLoopback || envLoopback),
    allowPrivate: Boolean(opts?.allowPrivate || envPrivate)
  };
}

/**
 * Unified IPv4/IPv6 SSRF IP validator.
 * Always blocks unspecified (`0/8`, `::`), link-local / cloud IMDS (`169.254/16`, `fe80::/10`, `fd00:ec2::/32`),
 * NAT64 (`64:ff9b::/96`), multicast/reserved (`224+/4`, `ff00::/8`), and embedded IPv4-mapped/compatible forms.
 * Blocks loopback (`127/8`, `::1`) unless `allowLoopback: true`, and RFC1918/CGNAT/ULA unless `allowPrivate: true`.
 */
export function isBlockedIp(ip: string, opts?: SsrfOptions): string | null {
  const eff = effectiveOpts(opts);
  const raw = normalizeRawHost(ip);
  if (!raw) return 'invalid IP address';

  if (IPV4_RE.test(raw)) {
    return checkIpv4Octets(raw.split('.').map(Number), eff);
  }

  if (raw.includes(':')) {
    const w = expandIpv6(raw);
    if (!w) return 'invalid IPv6 address';
    if (w.every((x) => x === 0)) return 'unspecified address is blocked';
    // Multicast ff00::/8
    if ((w[0] & 0xff00) === 0xff00) return 'multicast IPv6 address is blocked';
    // Link-local fe80::/10 (covers fe80:: through febf:: including fe90::–febf::)
    if ((w[0] & 0xffc0) === 0xfe80) return 'link-local IPv6 address is blocked';
    // Deprecated site-local fec0::/10
    if ((w[0] & 0xffc0) === 0xfec0) return 'site-local IPv6 address is blocked';
    // AWS IPv6 IMDS (fd00:ec2::/32 including fd00:ec2::254) — ALWAYS blocked even if allowPrivate is set
    if (w[0] === 0xfd00 && w[1] === 0x0ec2) return 'cloud metadata address is blocked';
    // NAT64 well-known (64:ff9b::/96) and local-use (64:ff9b:1::/48) — ALWAYS blocked
    if (
      (w[0] === 0x0064 && w[1] === 0xff9b && w[2] === 0 && w[3] === 0 && w[4] === 0 && w[5] === 0) ||
      (w[0] === 0x0064 && w[1] === 0xff9b && w[2] === 0x0001)
    ) {
      return 'NAT64 address is blocked';
    }
    // Unique-local IPv6 fc00::/7 (fc00::–fdff::)
    if ((w[0] & 0xfe00) === 0xfc00) {
      return eff.allowPrivate ? null : 'unique-local IPv6 address is blocked';
    }
    const zeroPrefix5 = w[0] === 0 && w[1] === 0 && w[2] === 0 && w[3] === 0 && w[4] === 0;
    // IPv4-mapped IPv6 (::ffff:0:0/96 — both dotted and hex like ::ffff:a9fe:a9fe)
    if (zeroPrefix5 && w[5] === 0xffff) {
      return checkIpv4Octets([(w[6] >> 8) & 0xff, w[6] & 0xff, (w[7] >> 8) & 0xff, w[7] & 0xff], eff);
    }
    // IPv4-translated SIIT (::ffff:0:0:0/96)
    if (w[0] === 0 && w[1] === 0 && w[2] === 0 && w[3] === 0 && w[4] === 0xffff && w[5] === 0) {
      return checkIpv4Octets([(w[6] >> 8) & 0xff, w[6] & 0xff, (w[7] >> 8) & 0xff, w[7] & 0xff], eff);
    }
    // IPv6 loopback (::1)
    if (zeroPrefix5 && w[5] === 0 && w[6] === 0 && w[7] === 1) {
      return eff.allowLoopback ? null : 'loopback address is blocked';
    }
    // Deprecated IPv4-compatible IPv6 (::a.b.c.d e.g. ::169.254.169.254)
    if (zeroPrefix5 && w[5] === 0 && (w[6] !== 0 || w[7] > 1)) {
      return checkIpv4Octets([(w[6] >> 8) & 0xff, w[6] & 0xff, (w[7] >> 8) & 0xff, w[7] & 0xff], eff);
    }
    // 6to4 (2002::/16) — validate embedded IPv4
    if (w[0] === 0x2002) {
      return checkIpv4Octets([(w[1] >> 8) & 0xff, w[1] & 0xff, (w[2] >> 8) & 0xff, w[2] & 0xff], eff);
    }
    return null;
  }

  // Handle non-canonical numeric IPv4 forms (decimal, hex, octal, short) via WHATWG URL normalization
  try {
    const normalized = new URL(`http://${raw}`).hostname;
    if (IPV4_RE.test(normalized)) {
      return checkIpv4Octets(normalized.split('.').map(Number), eff);
    }
  } catch {
    /* not a numeric IPv4 literal */
  }
  return 'invalid IP address';
}

export function isLoopbackHostname(rawHost: string): boolean {
  const h = normalizeRawHost(rawHost);
  if (!h) return false;
  if (LOOPBACK_HOSTS.has(h) || h.endsWith('.localhost')) return true;
  if (IPV4_RE.test(h)) return h.startsWith('127.');
  if (h.includes(':')) {
    const w = expandIpv6(h);
    if (!w) return false;
    const z5 = w[0] === 0 && w[1] === 0 && w[2] === 0 && w[3] === 0 && w[4] === 0;
    if (z5 && w[5] === 0 && w[6] === 0 && w[7] === 1) return true;
    if (z5 && w[5] === 0xffff && ((w[6] >> 8) & 0xff) === 127) return true;
    if (z5 && w[5] === 0 && ((w[6] >> 8) & 0xff) === 127) return true;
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
export function isBlockedUrlTarget(urlStr: string, opts?: SsrfOptions): string | null {
  if (typeof urlStr !== 'string') return 'invalid URL';
  const trimmed = urlStr.trim();
  if (!trimmed || CTRL_CHARS_RE.test(trimmed)) return 'invalid URL';
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return 'invalid URL';
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return `only http(s) URLs are allowed (${parsed.protocol})`;
  }
  const host = normalizeRawHost(parsed.hostname);
  if (!host) return 'missing hostname';

  const eff = effectiveOpts(opts);

  if (
    BLOCKED_METADATA_HOSTS.has(host) ||
    host.endsWith('.metadata.google.internal') ||
    host.endsWith('.metadata.goog')
  ) {
    return 'cloud metadata host is blocked';
  }

  if (LOOPBACK_HOSTS.has(host) || host.endsWith('.localhost')) {
    return eff.allowLoopback ? null : 'loopback host is blocked';
  }

  if (IPV4_RE.test(host) || host.includes(':') || isIP(host) !== 0) {
    return isBlockedIp(host, { ...eff, allowEnvOverride: false });
  }

  // Guard against bare numeric labels or malformed IPv4-like hostnames
  if (/^(?:0x[0-9a-f]+|\d+)$/i.test(host)) {
    return isBlockedIp(host, { ...eff, allowEnvOverride: false });
  }

  return null;
}

export const isBlockedProxyTarget = isBlockedUrlTarget;

export function assertSafeUrl(urlStr: string, opts?: SsrfOptions): URL {
  const blocked = isBlockedUrlTarget(urlStr, opts);
  if (blocked) throw new SsrfError(blocked);
  return new URL(urlStr.trim());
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
  const eff = effectiveOpts(opts);
  const clean = normalizeRawHost(hostname);
  if (!clean) throw new SsrfError('missing hostname');

  if (
    BLOCKED_METADATA_HOSTS.has(clean) ||
    clean.endsWith('.metadata.google.internal') ||
    clean.endsWith('.metadata.goog')
  ) {
    throw new SsrfError('cloud metadata host is blocked');
  }
  if (LOOPBACK_HOSTS.has(clean) || clean.endsWith('.localhost')) {
    if (!eff.allowLoopback) throw new SsrfError('loopback host is blocked');
    return [{ address: '127.0.0.1', family: 4 }];
  }

  const ipVer = isIP(clean);
  if (ipVer === 4 || ipVer === 6) {
    const blocked = isBlockedIp(clean, { ...eff, allowEnvOverride: false });
    if (blocked) throw new SsrfError(blocked);
    return [{ address: clean, family: ipVer }];
  }

  const addresses = await resolveHostnameCached(clean);
  if (!addresses.length) throw new SsrfError(`DNS resolution returned no addresses for ${clean}`);
  for (const addr of addresses) {
    const blocked = isBlockedIp(addr.address, { ...eff, allowEnvOverride: false });
    if (blocked) throw new SsrfError(`resolved IP blocked (${blocked})`);
  }
  return addresses;
}

/** Validate both the URL string AND DNS resolution of its host against SSRF policy. */
export async function assertSafeUrlAsync(urlStr: string, opts?: SsrfOptions): Promise<URL> {
  const parsed = assertSafeUrl(urlStr, opts);
  const host = normalizeRawHost(parsed.hostname);
  const ipVer = isIP(host);
  if (ipVer === 0 && !LOOPBACK_HOSTS.has(host) && !host.endsWith('.localhost')) {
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
let sharedPrivateAgent: Dispatcher | null = null;

/** Lazily created shared Undici dispatchers pinned to DNS-rebinding-proof lookup hooks. */
export function getSharedSafeDispatcher(opts?: SsrfOptions): Dispatcher {
  const eff = effectiveOpts(opts);
  if (eff.allowPrivate) {
    return (sharedPrivateAgent ??= createSafeDirectDispatcher({ allowLoopback: eff.allowLoopback, allowPrivate: true, allowEnvOverride: false }));
  }
  if (eff.allowLoopback) {
    return (sharedLoopbackAgent ??= createSafeDirectDispatcher({ allowLoopback: true, allowPrivate: false, allowEnvOverride: false }));
  }
  return (sharedStrictAgent ??= createSafeDirectDispatcher({ allowLoopback: false, allowPrivate: false, allowEnvOverride: false }));
}

export function clearDnsCache(): void {
  dnsCache.clear();
  dnsInflight.clear();
}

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
  const eff = effectiveOpts(opts);
  return {
    allowLoopback: eff.allowLoopback && isLoopbackUrl(initialUrl),
    allowPrivate: eff.allowPrivate,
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
  const v = req.headers?.[name] ?? req.header?.(name);
  if (Array.isArray(v)) return String(v[0] ?? '').trim();
  return v == null ? '' : String(v).trim();
}

function extractPortFromHostHeader(hostHeader: string): string {
  const clean = hostHeader.trim();
  if (!clean) return '';
  if (clean.startsWith('[')) {
    const close = clean.indexOf(']');
    if (close < 0) return '';
    const rest = clean.slice(close + 1);
    return rest.startsWith(':') ? rest.slice(1) : '';
  }
  const colon = clean.lastIndexOf(':');
  return colon >= 0 ? clean.slice(colon + 1) : '';
}

/**
 * Hardened direct-loopback request verification (H1):
 * - Socket must be loopback (`127.x.x.x` or `::1`)
 * - No proxy forwarding headers (`X-Forwarded-*`, `Forwarded`, `X-Real-IP`, `CF-Connecting-IP`, `True-Client-IP`)
 * - `Sec-Fetch-Site` must be absent, `same-origin`, or `none` (rejects `cross-site`, `same-site`, etc.)
 * - Any non-empty `Origin` (including opaque `Origin: null` and `file://`!) is rejected UNLESS it is a valid
 *   `http(s)` loopback origin matching the server's own loopback port when `Host` is present.
 */
export function isDirectLoopbackRequest(req: {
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
    const hostHdr = readReqHeader(req, 'host');
    if (hostHdr) {
      const expectedPort = extractPortFromHostHeader(hostHdr);
      const originPort = parsed.port || (parsed.protocol === 'https:' ? '443' : '80');
      const hostPort = expectedPort || '80';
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
