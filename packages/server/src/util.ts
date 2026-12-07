import type { Request, Response, NextFunction } from 'express';
import * as dns from 'node:dns';
import * as os from 'node:os';
import pino from 'pino';
import { Agent, Dispatcher as UndiciDispatcher, ProxyAgent, fetch as undiciFetch, request as undiciRequest, type Dispatcher } from 'undici';
import { connect as tcpConnect, type Socket } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import { Readable } from 'node:stream';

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

const DNS_CACHE_TTL_MS = 60_000;
const DNS_CACHE_MAX = 512;
const IP_LITERAL_RE = /^(?:\d{1,3}(?:\.\d{1,3}){3}|[0-9a-f:]+)$/i;
const dnsCache = new Map<string, { address: string; family: number; expiresAt: number }>();

/** IPv4-first bounded DNS cache with 60s TTL to avoid repeated OS resolver latency on CDN media hosts. */
function cachedDnsLookup(
  hostname: string,
  options: dns.LookupOneOptions | dns.LookupAllOptions | dns.LookupOptions | number,
  callback: (...args: unknown[]) => void
): void {
  const opts = typeof options === 'number' ? { family: options } : (options ?? {});
  const wantAll = Boolean((opts as dns.LookupAllOptions).all);
  const key = hostname.trim().toLowerCase();
  if (!key || key === 'localhost' || IP_LITERAL_RE.test(key)) {
    (dns.lookup as (...a: unknown[]) => void)(hostname, options, callback);
    return;
  }
  const now = Date.now();
  const hit = dnsCache.get(key);
  if (hit && hit.expiresAt > now) {
    dnsCache.delete(key);
    dnsCache.set(key, hit);
    if (wantAll) callback(null, [{ address: hit.address, family: hit.family }]);
    else callback(null, hit.address, hit.family);
    return;
  }
  if (hit) dnsCache.delete(key);
  dns.lookup(hostname, { family: 4, all: false }, (err4, addr4, fam4) => {
    if (!err4 && addr4) {
      if (dnsCache.size >= DNS_CACHE_MAX) {
        const oldest = dnsCache.keys().next().value;
        if (oldest !== undefined) dnsCache.delete(oldest);
      }
      dnsCache.set(key, { address: addr4, family: fam4 || 4, expiresAt: Date.now() + DNS_CACHE_TTL_MS });
      if (wantAll) callback(null, [{ address: addr4, family: fam4 || 4 }]);
      else callback(null, addr4, fam4 || 4);
      return;
    }
    (dns.lookup as (...a: unknown[]) => void)(hostname, options, callback);
  });
}

const WARM_AGENT_OPTS = {
  connections: 64,
  pipelining: 1,
  allowH2: true,
  keepAliveTimeout: 60_000,
  keepAliveMaxTimeout: 120_000,
  connectTimeout: 10_000,
  autoSelectFamily: false
} as const;

export function createDirectDispatcher(): Dispatcher {
  return new Agent({
    ...WARM_AGENT_OPTS,
    connect: {
      autoSelectFamily: false,
      lookup: cachedDnsLookup as unknown as NonNullable<import('node:net').TcpNetConnectOpts['lookup']>
    }
  });
}

/** Hot-swappable undici Dispatcher wrapper for live WARP / proxy switching. */
export class MutableDispatcher extends UndiciDispatcher {
  constructor(private inner: Dispatcher) {
    super();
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

export function createLogger(name: string): Logger {
  return pino({ level: process.env.EASYPLAY_LOG_LEVEL ?? 'info', base: { svc: name } });
}

export interface FetchOpts {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  dispatcher?: Dispatcher;
  signal?: AbortSignal;
}

/** Bounded HTTP fetch returning status, lowercased headers, body Buffer, and finalUrl. */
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
  const res = await undiciFetch(url, {
    method: opts.method ?? 'GET',
    headers: opts.headers,
    body: opts.body,
    dispatcher: opts.dispatcher,
    redirect: 'follow',
    signal
  });
  const chunks: Buffer[] = [];
  let size = 0;
  let truncated = false;
  if (res.body) {
    const stream = Readable.fromWeb(res.body as Parameters<typeof Readable.fromWeb>[0]);
    try {
      for await (const chunk of stream) {
        const buf = chunk as Buffer;
        if ((size += buf.length) > maxBytes) {
          truncated = true;
          break;
        }
        chunks.push(buf);
      }
    } finally {
      if (truncated) stream.destroy();
    }
  }
  const headers: Record<string, string> = {};
  res.headers.forEach((v, k) => { headers[k] = v; });
  return { status: res.status, headers, body: Buffer.concat(chunks), finalUrl: res.url || url };
}

export function warpOff(
  host: string,
  rules?: Record<string, { warp?: boolean; adblock?: boolean; nativePlayer?: boolean }>
): boolean {
  const clean = host.trim().toLowerCase();
  return Boolean(clean && rules?.[clean]?.warp === false);
}

/** Raw Node Readable streaming request via undici.request() (zero WHATWG ReadableStream overhead). */
export async function rawStreamRequest(
  url: string,
  opts: FetchOpts = {}
): Promise<{ status: number; url: string; headers: Record<string, string>; body: Readable }> {
  let current = url;
  let method = (opts.method ?? 'GET').toUpperCase();
  const baseHeaders: Record<string, string> = { ...(opts.headers ?? {}) };
  const initialHost = (() => { try { return new URL(url).hostname.toLowerCase(); } catch { return ''; } })();

  for (let hop = 0; hop <= 5; hop++) {
    const reqHeaders = { ...baseHeaders };
    if (hop > 0) {
      const curHost = (() => { try { return new URL(current).hostname.toLowerCase(); } catch { return ''; } })();
      if (curHost && initialHost && curHost !== initialHost) {
        delete reqHeaders.cookie;
        delete reqHeaders.Cookie;
        delete reqHeaders.authorization;
        delete reqHeaders.Authorization;
      }
    }
    const res = await undiciRequest(current, {
      method: method as 'GET' | 'HEAD' | 'POST',
      headers: reqHeaders,
      dispatcher: opts.dispatcher,
      headersTimeout: opts.timeoutMs ?? 15000,
      bodyTimeout: 0,
      signal: opts.signal
    });
    const normHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(res.headers)) {
      if (v !== undefined) normHeaders[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : String(v);
    }
    const loc = normHeaders.location;
    if (
      hop < 5 &&
      loc &&
      (res.statusCode === 301 || res.statusCode === 302 || res.statusCode === 303 || res.statusCode === 307 || res.statusCode === 308)
    ) {
      res.body.on('error', () => undefined);
      res.body.resume();
      res.body.destroy();
      try {
        current = new URL(loc, current).toString();
      } catch {
        return { status: res.statusCode, url: current, headers: normHeaders, body: res.body };
      }
      if (res.statusCode === 303 && method !== 'HEAD') method = 'GET';
      continue;
    }
    return { status: res.statusCode, url: current, headers: normHeaders, body: res.body };
  }
  throw new Error('too many redirects');
}

/** Streaming request where timeoutMs applies only to upstream response headers. */
export async function streamRequest(
  url: string,
  opts: FetchOpts = {}
): Promise<{ status: number; url: string; headers: Headers; body: ReadableStream<Uint8Array> | null }> {
  const ac = new AbortController();
  const onParentAbort = (): void => ac.abort(opts.signal?.reason);
  if (opts.signal) {
    if (opts.signal.aborted) ac.abort(opts.signal.reason);
    else opts.signal.addEventListener('abort', onParentAbort, { once: true });
  }
  const timer = opts.timeoutMs && opts.timeoutMs > 0
    ? setTimeout(() => ac.abort(new Error(`upstream header timeout (${opts.timeoutMs}ms)`)), opts.timeoutMs)
    : null;
  try {
    return await undiciFetch(url, {
      method: opts.method ?? 'GET',
      headers: opts.headers,
      dispatcher: opts.dispatcher,
      redirect: 'follow',
      signal: ac.signal
    });
  } finally {
    if (timer) clearTimeout(timer);
    if (opts.signal) opts.signal.removeEventListener('abort', onParentAbort);
  }
}

/* -------------------------------------------------------------------------- SOCKS5 */

async function socksConnect(
  proxy: { host: string; port: number; user?: string; pass?: string },
  target: { host: string; port: number },
  timeoutMs: number
): Promise<Socket> {
  const socket = tcpConnect({ host: proxy.host, port: proxy.port });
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
  const onData = (chunk: Buffer): void => { recvBuf = recvBuf.length ? Buffer.concat([recvBuf, chunk]) : chunk; pump(); };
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
    const hasAuth = Boolean(proxy.user);
    socket.write(Buffer.from([0x05, hasAuth ? 0x02 : 0x01, 0x00, ...(hasAuth ? [0x02] : [])]));
    const method = await read(2);
    if (method[0] !== 0x05) throw new Error('socks: bad version');
    if (method[1] === 0x02 && hasAuth) {
      const user = Buffer.from(proxy.user!, 'utf8');
      const pass = Buffer.from(proxy.pass ?? '', 'utf8');
      socket.write(Buffer.concat([Buffer.from([0x01, user.length]), user, Buffer.from([pass.length]), pass]));
      if ((await read(2))[1] !== 0x00) throw new Error('socks: auth failed');
    } else if (method[1] !== 0x00) {
      throw new Error('socks: no acceptable auth method');
    }

    const hostBuf = Buffer.from(target.host, 'utf8');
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

export function socksDispatcher(proxyUrl: string): Dispatcher {
  const u = new URL(proxyUrl);
  const proxy = {
    host: u.hostname,
    port: Number(u.port || 1080),
    user: u.username ? decodeURIComponent(u.username) : undefined,
    pass: u.password ? decodeURIComponent(u.password) : undefined
  };
  return new Agent({
    ...WARM_AGENT_OPTS,
    allowH2: false,
    connect: (opts, callback) => {
      const host = String(opts.host ?? opts.servername ?? opts.hostname);
      const port = Number(opts.port ?? (opts.protocol === 'https:' ? 443 : 80));
      socksConnect(proxy, { host, port }, 15000)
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
    return proxyUrl.startsWith('socks')
      ? socksDispatcher(proxyUrl)
      : new ProxyAgent({ uri: proxyUrl, ...WARM_AGENT_OPTS });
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

/* -------------------------------------------------------------------------- SSRF Proxy Guard */

const BLOCKED_METADATA_HOSTS = new Set(['metadata.google.internal', 'metadata.goog']);

function expandIpv6(raw: string): number[] | null {
  let addr = raw.trim().toLowerCase();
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

function checkIpv4ProxyTarget(ipv4: string, allowLoopback: boolean): string | null {
  const octets = ipv4.split('.').map(Number);
  if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return 'invalid IPv4 address';
  }
  if (octets[0] === 0) return 'unspecified address is blocked';
  if (octets[0] === 169 && octets[1] === 254) return 'link-local/cloud metadata address is blocked';
  if (!allowLoopback && octets[0] === 127) return 'loopback address is blocked';
  return null;
}

/**
 * Guard server-side HTTP fetches against SSRF (non-HTTP schemes, unspecified/wildcard hosts,
 * cloud IMDS/link-local metadata endpoints, and loopback when caller is non-loopback).
 * Allows private RFC1918 LAN IPs (192.168.*, 10.*, 172.16-31.*) for local IPTV/media devices.
 */
export function isBlockedProxyTarget(urlStr: string, opts?: { allowLoopback?: boolean }): string | null {
  if (typeof urlStr !== 'string' || !urlStr.trim()) return 'invalid URL';
  let parsed: URL;
  try {
    parsed = new URL(urlStr.trim());
  } catch {
    return 'invalid URL';
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return 'only http(s) URLs are allowed';
  }
  let host = parsed.hostname.toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  const zoneIdx = host.indexOf('%');
  if (zoneIdx >= 0) host = host.slice(0, zoneIdx);
  host = host.replace(/\.+$/, '');
  if (!host) return 'missing hostname';

  const allowLoopback = Boolean(opts?.allowLoopback);

  if (BLOCKED_METADATA_HOSTS.has(host) || host.endsWith('.metadata.google.internal')) {
    return 'cloud metadata host is blocked';
  }

  if (IPV4_RE.test(host)) {
    return checkIpv4ProxyTarget(host, allowLoopback);
  }

  if (host.includes(':')) {
    const words = expandIpv6(host);
    if (!words) return 'invalid IPv6 address';
    if (words.every((w) => w === 0)) return 'unspecified address is blocked';
    // AWS IPv6 IMDS (fd00:ec2::254)
    if (
      words[0] === 0xfd00 &&
      words[1] === 0x0ec2 &&
      words[2] === 0 &&
      words[3] === 0 &&
      words[4] === 0 &&
      words[5] === 0 &&
      words[6] === 0 &&
      words[7] === 0x0254
    ) {
      return 'cloud metadata address is blocked';
    }
    const zeroPrefix = words[0] === 0 && words[1] === 0 && words[2] === 0 && words[3] === 0 && words[4] === 0;
    // IPv4-mapped IPv6 (::ffff:a.b.c.d)
    if (zeroPrefix && words[5] === 0xffff) {
      const mapped = `${(words[6] >> 8) & 0xff}.${words[6] & 0xff}.${(words[7] >> 8) & 0xff}.${words[7] & 0xff}`;
      return checkIpv4ProxyTarget(mapped, allowLoopback);
    }
    // IPv6 loopback (::1 / 0:0:0:0:0:0:0:1)
    if (zeroPrefix && words[5] === 0 && words[6] === 0 && words[7] === 1) {
      return allowLoopback ? null : 'loopback address is blocked';
    }
    // Deprecated IPv4-compatible IPv6 (::a.b.c.d)
    if (zeroPrefix && words[5] === 0 && words[6] !== 0) {
      const compat = `${(words[6] >> 8) & 0xff}.${words[6] & 0xff}.${(words[7] >> 8) & 0xff}.${words[7] & 0xff}`;
      return checkIpv4ProxyTarget(compat, allowLoopback);
    }
    return null;
  }

  if (!allowLoopback && (host === 'localhost' || host.endsWith('.localhost'))) {
    return 'loopback host is blocked';
  }

  return null;
}
