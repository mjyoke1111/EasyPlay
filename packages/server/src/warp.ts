import * as fs from 'node:fs';
import * as path from 'node:path';
import * as https from 'node:https';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { gunzipSync } from 'node:zlib';
import { connect as tcpConnect, isIP } from 'node:net';
import { Agent, type Dispatcher } from 'undici';
import { WARP_REGIONS, type AppSettings } from '@easyplay/core';
import { buildDispatcher, createDirectDispatcher, fetchBuffer, socksDispatcher, validateProxyUrl, type Logger } from './util';
import { isBlockedIp } from './ssrf';

const REG_URL = 'https://api.cloudflareclient.com/v0a4005/reg';
export const WIREPROXY_VERSION = 'v1.0.9';
export const WIREPROXY_MAX_TAR_BYTES = 32 * 1024 * 1024;
export const WIREPROXY_SHA256: Readonly<Record<string, string>> = Object.freeze({
  'wireproxy_darwin_all.tar.gz': '9c589072882befeea8ac54ec371e3d598747a05b4ca3034158b2e95837c3d647',
  'wireproxy_darwin_amd64.tar.gz': 'd2adda30009fc8619b7a126507c43e63b40a7fa941a57163863ef6b4e6b8e93c',
  'wireproxy_darwin_arm64.tar.gz': '70443bb18c6313888e75a1105e206ce100a7262eb4bce039f6004fd2856b16b3',
  'wireproxy_linux_386.tar.gz': 'dceb0491fa74bfd2d8f59f8da48bbbd1d393d9c8b6462db17005086d441b0e42',
  'wireproxy_linux_amd64.tar.gz': 'beea2016a34e24762d539d7ff727188ab6709e58072d7a69085c5d4f0ae665dc',
  'wireproxy_linux_arm.tar.gz': '0561731cc23607fdf2480f3ae86b9c130f9171248669c6bbbeb8d7e3ed49f8b1',
  'wireproxy_linux_arm64.tar.gz': '5fdf917567e690369aadfc3422397633848f758f726de2132de187e3d4fe0213',
  'wireproxy_linux_mips.tar.gz': 'a3f52ee6f9a07e1ff06c0bd95d67f2fbf6dec96c2e12f7d43c680b2620a31403',
  'wireproxy_linux_mipsle.tar.gz': 'dd8ca8c0646556574dfe831d884cd1e1313296b6bed13efdd64b0a438b70667c',
  'wireproxy_linux_riscv64.tar.gz': '2205834af1004e52144347b3ed5926255a8e49d6f9b67dd3ee1b84f557d28a38',
  'wireproxy_linux_s390x.tar.gz': '1631fd4e6f9466935af4b74e3f52703ecdc74b7a386dba7e16f2c9dd871d5a6e',
  'wireproxy_windows_386.tar.gz': '9d027721965bf2a5fad51303ad071f0f66e14bd09ba86469733751b7cb402c70',
  'wireproxy_windows_amd64.tar.gz': 'f6697154a176a52a7544bd31e2d8d4b328e37c0cedcdff547c0f7c5b5f5545b7'
});

/** Fail-closed SHA-256 verification for pinned wireproxy release assets (C5). */
export function verifyWireproxySha256(assetName: string, buf: Buffer): void {
  if (process.env.EASYPLAY_WARP_ALLOW_UNPINNED === '1') return;
  const expected = WIREPROXY_SHA256[assetName];
  if (!expected) {
    throw new Error(`wireproxy SHA-256 pin missing for ${assetName} (${WIREPROXY_VERSION})`);
  }
  const actual = createHash('sha256').update(buf).digest('hex');
  if (actual !== expected) {
    throw new Error(`wireproxy SHA-256 mismatch for ${assetName}: expected ${expected}, got ${actual}`);
  }
}
const SOCKS_HOST = '127.0.0.1';
const SOCKS_PORT = 40000;
const SOCKS_URL = `socks5://${SOCKS_HOST}:${SOCKS_PORT}`;
const HTTP_PORT = 40001;
const HTTP_URL = `http://${SOCKS_HOST}:${HTTP_PORT}`;
const WARP_ENDPOINTS = [
  'engage.cloudflareclient.com:2408', '162.159.192.1:2408', '162.159.192.1:500',
  '162.159.192.1:1701', '162.159.192.1:4500', '162.159.192.1:894',
  '162.159.193.1:854', '162.159.195.1:2408', '162.159.195.1:908'
];
const PORT_WAIT_MS = 18000;

type RouteState = 'auto' | 'configured' | 'working' | 'failed' | 'unavailable';

interface WarpRegResponse {
  id?: string;
  account?: { id?: string };
  config?: {
    peers?: Array<{ public_key?: string; endpoint?: { host?: string } }>;
    addresses?: { v4?: string; v6?: string };
    interface?: { addresses?: { v4?: string; v6?: string } };
  };
}

export interface WarpStatus {
  running: boolean;
  paired: boolean;
  socksUrl: string;
  httpUrl?: string;
  warpRegion: NonNullable<AppSettings['warpRegion']>;
  routeState: RouteState;
}

export interface WarpStartResult {
  ok: boolean;
  already: boolean;
}

/** Bundled Cloudflare WARP tunnel backed by wireproxy (SOCKS5 :40000 + HTTP :40001). */
export class WarpService {
  private readonly dir: string;
  private child: ChildProcess | null = null;
  private running = false;
  dns = '';
  private route: Pick<WarpStatus, 'warpRegion' | 'routeState'> = { warpRegion: 'auto', routeState: 'auto' };

  constructor(
    dataDir: string,
    private readonly log: Logger,
    private readonly appVersion = '1.0.0',
    private readonly onFailed?: (info: { code: number | null; signal: string | null; message: string }) => void
  ) {
    this.dir = path.join(dataDir, 'warp');
    fs.mkdirSync(this.dir, { recursive: true });
  }

  get confPath(): string { return path.join(this.dir, 'warp.conf'); }
  get binaryPath(): string { return path.join(this.dir, process.platform === 'win32' ? 'wireproxy.exe' : 'wireproxy'); }
  get endpointPath(): string { return path.join(this.dir, 'endpoint.txt'); }

  diagHeader(): string {
    let bytes = 0;
    let execBit = false;
    try {
      const st = fs.statSync(this.binaryPath);
      bytes = st.size;
      execBit = process.platform === 'win32' || Boolean(st.mode & 0o111);
    } catch { /* binary not downloaded yet */ }
    return `easyPLAY v${this.appVersion} · ${process.platform}/${process.arch} · node ${process.version} · binary=${bytes}B exec=${execBit}`;
  }

  status(): WarpStatus {
    return {
      running: this.running,
      paired: fs.existsSync(this.confPath),
      socksUrl: SOCKS_URL,
      httpUrl: HTTP_URL,
      ...this.route
    };
  }

  /** Regional routes are independent server proxies, never WireGuard peers. */
  async dispatcher({ warpRegion = 'auto', warpRoutes, proxyUrl, warpCli }: AppSettings): Promise<Dispatcher> {
    this.route = { warpRegion, routeState: 'auto' };
    const route = this.route;
    if (warpRegion === 'auto') {
      try { return await buildDispatcher(proxyUrl, warpCli || this.running); }
      catch {
        this.log.warn('invalid saved proxyUrl; falling back to direct dispatcher');
        return createDirectDispatcher();
      }
    }
    const known = WARP_REGIONS.includes(warpRegion);
    const report = (state: RouteState): void => {
      if (route !== this.route || route.routeState === state) return;
      route.routeState = state;
      const message = `${known ? warpRegion : 'unknown'} proxy route: ${state} (no fallback)`;
      try { fs.appendFileSync(path.join(this.dir, 'warp.log'), `[${new Date().toISOString()}] ${message}\n`); }
      catch { this.log.warn(message); }
    };
    const checked = validateProxyUrl(known && warpRoutes?.[warpRegion]);
    if (!checked.ok || !checked.url) {
      // A stale or hand-edited settings file must not turn into direct traffic.
      report('unavailable');
      return new Agent({ connect: (_opts, cb) => cb(new Error('Regional proxy route unavailable'), null) });
    }
    const proxy = await buildDispatcher(checked.url);
    report('configured');
    return proxy.compose((dispatch) => (opts, handler) => {
      const { onResponseStart, onResponseError } = handler;
      handler.onResponseStart = function (controller, status, headers, message) {
        report(status === 407 || status === 502 || status === 503 || status === 504 ? 'failed' : 'working');
        onResponseStart?.call(this, controller, status, headers, message);
      };
      handler.onResponseError = function (controller, err) {
        // A refused CONNECT can also be named AbortError. Ignore only caller cancellations.
        if (!controller?.aborted) report('failed');
        onResponseError?.call(this, controller, err);
      };
      return dispatch(opts, handler);
    });
  }

  private async resolveApiIp(): Promise<string> {
    try {
      const doh = await fetchBuffer(
        'https://1.1.1.1/dns-query?name=api.cloudflareclient.com&type=A',
        { headers: { accept: 'application/dns-json' }, timeoutMs: 5000 },
        64 * 1024
      );
      if (doh.status === 200) {
        const parsed = JSON.parse(doh.body.toString('utf8')) as { Answer?: Array<{ type?: number; data?: string }> };
        const a = parsed.Answer?.find((x) => x.type === 1 && x.data)?.data;
        if (a && isIP(a) === 4 && !isBlockedIp(a, { allowLoopback: false, allowPrivate: false })) return a;
      }
    } catch { /* fall through to Cloudflare anycast IP */ }
    return '162.159.192.1';
  }

  private postRegViaIp(ip: string, headers: Record<string, string>, payload: string): Promise<{ status: number; body: Buffer }> {
    return new Promise((resolve, reject) => {
      const req = https.request(
        {
          host: ip,
          port: 443,
          path: '/v0a4005/reg',
          method: 'POST',
          servername: 'api.cloudflareclient.com',
          headers: { ...headers, host: 'api.cloudflareclient.com', 'content-length': String(Buffer.byteLength(payload)) },
          timeout: 20000
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c) => chunks.push(Buffer.from(c)));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks) }));
        }
      );
      req.on('timeout', () => req.destroy(new Error('WARP direct-IP registration timeout')));
      req.on('error', reject);
      req.end(payload);
    });
  }

  async registerAccount(): Promise<WarpStatus> {
    const { publicKey, privateKey } = generateKeyPairSync('x25519');
    const privRaw = privateKey.export({ type: 'pkcs8', format: 'der' }).subarray(16);
    const pubRaw = publicKey.export({ type: 'spki', format: 'der' }).subarray(12);
    const regHeaders = {
      'content-type': 'application/json; charset=UTF-8',
      'user-agent': 'okhttp/3.12.1',
      'cf-client-version': 'a-6.30-3596'
    };
    const payload = JSON.stringify({
      key: Buffer.from(pubRaw).toString('base64'),
      install_id: '', fcm_token: '', warp_enabled: true,
      tos: new Date().toISOString(), type: 'Android', model: 'PC', locale: 'en_US'
    });
    let res: { status: number; body: Buffer };
    try {
      res = await fetchBuffer(REG_URL, { method: 'POST', headers: regHeaders, body: payload, timeoutMs: 18000 });
    } catch {
      res = await this.postRegViaIp(await this.resolveApiIp(), regHeaders, payload);
    }
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`WARP registration failed: HTTP ${res.status} ${res.body.toString('utf8').slice(0, 200)}`);
    }
    const o = JSON.parse(res.body.toString('utf8')) as WarpRegResponse;
    const serverKey = o.config?.peers?.[0]?.public_key;
    const v4 = o.config?.interface?.addresses?.v4 ?? o.config?.addresses?.v4;
    const v6 = o.config?.interface?.addresses?.v6 ?? o.config?.addresses?.v6;
    if (!serverKey || !v4) {
      throw new Error('WARP registration response missing config.peers[0].public_key / interface.addresses.v4');
    }
    let savedEndpoint = '';
    try { savedEndpoint = fs.readFileSync(this.endpointPath, 'utf8').trim(); } catch { /* first pair */ }
    const rawDns = this.dns.trim();
    const safeDns = isIP(rawDns) ? rawDns : '1.1.1.1';
    const conf = [
      '[Interface]',
      `PrivateKey = ${Buffer.from(privRaw).toString('base64')}`,
      `Address = ${v4.includes('/') ? v4 : `${v4}/32`}`,
      'MTU = 1280',
      `DNS = ${safeDns}`,
      '[Peer]',
      `PublicKey = ${serverKey}`,
      'AllowedIPs = 0.0.0.0/0',
      `Endpoint = ${WARP_ENDPOINTS.includes(savedEndpoint) ? savedEndpoint : o.config?.peers?.[0]?.endpoint?.host || WARP_ENDPOINTS[0]}`,
      '[Socks5]',
      `BindAddress = ${SOCKS_HOST}:${SOCKS_PORT}`,
      '[http]',
      `BindAddress = ${SOCKS_HOST}:${HTTP_PORT}`,
      ''
    ].join('\n');
    fs.writeFileSync(this.confPath, conf, { mode: 0o600 });
    this.log.info({ v4, v6, account: o.account?.id ?? o.id }, 'warp device registered');
    return this.status();
  }

  async ensureBinary(): Promise<void> {
    if (fs.existsSync(this.binaryPath)) return;
    const os = process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'darwin' : 'linux';
    const arch = process.arch === 'x64' ? 'amd64' : process.arch === 'arm64' ? 'arm64' : process.arch;
    const want = `wireproxy_${os}_${arch}.tar.gz`;
    if (!WIREPROXY_SHA256[want] && process.env.EASYPLAY_WARP_ALLOW_UNPINNED !== '1') {
      throw new Error(`no pinned wireproxy release asset for ${os}/${arch} (wanted ${want})`);
    }
    const downloadUrl = `https://github.com/pufferffish/wireproxy/releases/download/${WIREPROXY_VERSION}/${want}`;
    this.log.info({ asset: want, version: WIREPROXY_VERSION }, 'downloading pinned wireproxy');
    const tgz = await fetchBuffer(
      downloadUrl,
      { headers: { 'user-agent': `EasyPlay/${this.appVersion}` }, timeoutMs: 120000 },
      WIREPROXY_MAX_TAR_BYTES
    );
    if (tgz.status !== 200) throw new Error(`wireproxy download: HTTP ${tgz.status}`);
    verifyWireproxySha256(want, tgz.body);
    const exe = extractWireproxy(tgz.body);
    fs.writeFileSync(this.binaryPath, exe);
    if (process.platform !== 'win32') fs.chmodSync(this.binaryPath, 0o755);
    this.log.info({ bytes: exe.length, path: this.binaryPath, version: WIREPROXY_VERSION }, 'wireproxy installed');
  }

  private ensureHttpSectionInConf(): void {
    try {
      const text = fs.readFileSync(this.confPath, 'utf8');
      if (!/^\[http\]/im.test(text)) {
        fs.writeFileSync(this.confPath, `${text.trimEnd()}\n\n[http]\nBindAddress = ${SOCKS_HOST}:${HTTP_PORT}\n`, { mode: 0o600 });
      }
    } catch { /* ignore */ }
  }

  private setConfEndpoint(endpoint: string): void {
    try {
      const text = fs.readFileSync(this.confPath, 'utf8');
      const next = /^Endpoint\s*=.*$/im.test(text)
        ? text.replace(/^Endpoint\s*=.*$/im, `Endpoint = ${endpoint}`)
        : text.replace(/(\[Peer\][^\[]*)/i, `$1Endpoint = ${endpoint}\n`);
      fs.writeFileSync(this.confPath, next, { mode: 0o600 });
    } catch { /* ignore */ }
  }

  private async verifyTrace(): Promise<boolean> {
    const disp = socksDispatcher(SOCKS_URL);
    try {
      const r = await fetchBuffer('https://www.cloudflare.com/cdn-cgi/trace', { dispatcher: disp, timeoutMs: 6000 }, 32 * 1024);
      return r.status === 200 && /\bwarp=(on|plus)\b/i.test(r.body.toString('utf8'));
    } catch {
      return false;
    } finally {
      void disp.close().catch(() => undefined);
    }
  }

  private spawnWireproxy(): Promise<boolean> {
    const logFd = fs.openSync(path.join(this.dir, 'warp.log'), 'a');
    fs.writeSync(logFd, `\n[${new Date().toISOString()}] starting ${path.basename(this.binaryPath)} -c warp.conf (${this.diagHeader()})\n`);
    const child = spawn(this.binaryPath, ['-c', this.confPath], { stdio: ['pipe', logFd, logFd], windowsHide: true });
    child.stdin?.on('error', () => undefined);
    child.on('exit', (code, signal) => {
      const intentional = this.child !== child;
      try {
        fs.writeSync(logFd, `[${new Date().toISOString()}] exited code=${code ?? ''} signal=${signal ?? ''} (${this.diagHeader()})\n`);
        fs.closeSync(logFd);
      } catch { /* fd already closed */ }
      if (!intentional) {
        this.child = null;
        this.running = false;
        this.onFailed?.({
          code,
          signal: signal ? String(signal) : null,
          message: `WARP stopped (exit=${code ?? signal ?? 'unknown'}) · ${this.diagHeader()}`
        });
      }
    });
    child.on('error', (err) => {
      const intentional = this.child !== child;
      try { fs.writeSync(logFd, `[${new Date().toISOString()}] spawn error: ${String(err)} (${this.diagHeader()})\n`); } catch { /* ignore */ }
      if (!intentional) {
        this.child = null;
        this.running = false;
        this.onFailed?.({ code: null, signal: null, message: String(err) });
      }
    });
    this.child = child;
    return waitForPort(SOCKS_HOST, SOCKS_PORT, PORT_WAIT_MS);
  }

  /** TCP-connect race: resolves to the handshake latency in ms, or Infinity when unreachable. */
  private probeEndpoint(ep: string, timeoutMs = 1500): Promise<number> {
    return new Promise((resolve) => {
      const idx = ep.lastIndexOf(':');
      const host = idx > 0 ? ep.slice(0, idx) : ep;
      const port = Number(idx > 0 ? ep.slice(idx + 1) : 2408) || 2408;
      const t0 = Date.now();
      const sock = tcpConnect({ host, port });
      let done = false;
      const finish = (ok: boolean): void => {
        if (done) return;
        done = true;
        try { sock.destroy(); } catch { /* already closed */ }
        resolve(ok ? Date.now() - t0 : Number.POSITIVE_INFINITY);
      };
      sock.setTimeout(timeoutMs);
      sock.once('connect', () => finish(true));
      sock.once('timeout', () => finish(false));
      sock.once('error', () => finish(false));
    });
  }

  async start(): Promise<WarpStartResult> {
    if (this.running && this.child) return { ok: true, already: true };
    await this.ensureBinary();
    if (!fs.existsSync(this.confPath)) await this.registerAccount();
    this.ensureHttpSectionInConf();

    let preferred = '';
    try { preferred = fs.readFileSync(this.endpointPath, 'utf8').trim(); } catch { /* none yet */ }
    const candidates = WARP_ENDPOINTS.includes(preferred) ? [...new Set([preferred, ...WARP_ENDPOINTS])] : WARP_ENDPOINTS;
    // Probe every endpoint at once and try the fastest reachable ones first (worst case ~1.5s instead of ~1 min).
    const probed = await Promise.all(candidates.map(async (ep) => ({ ep, ms: await this.probeEndpoint(ep) })));
    const reachable = probed.filter((p) => Number.isFinite(p.ms)).sort((a, b) => a.ms - b.ms).map((p) => p.ep);
    const rest = candidates.filter((c) => !reachable.includes(c));
    const tryOrder = [...reachable, ...rest].slice(0, 6);

    for (let i = 0; i < tryOrder.length; i++) {
      const ep = tryOrder[i];
      this.setConfEndpoint(ep);
      if ((await this.spawnWireproxy()) && (await this.verifyTrace())) {
        try { fs.writeFileSync(this.endpointPath, ep); } catch { /* non-fatal */ }
        this.running = true;
        this.log.info({ socks: SOCKS_URL, http: HTTP_URL, endpoint: ep }, 'warp tunnel up');
        return { ok: true, already: false };
      }
      this.stop();
    }
    throw new Error(`wireproxy could not verify WARP tunnel on ${SOCKS_URL} — see warp/warp.log`);
  }

  logTail(lines = 80): string {
    const header = `[diag] ${this.diagHeader()}`;
    try {
      const tail = fs.readFileSync(path.join(this.dir, 'warp.log'), 'utf8').split(/\r?\n/).filter(Boolean).slice(-lines);
      if (!tail.length) return header;
      return tail[0] === header ? tail.join('\n') : `${header}\n${tail.join('\n')}`;
    } catch {
      return header;
    }
  }

  stop(): void {
    const child = this.child;
    this.child = null;
    this.running = false;
    if (!child) return;
    try { child.kill(); } catch { /* already gone */ }
    this.log.info('warp tunnel stopped');
  }
}

function waitForPort(host: string, port: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve) => {
    const attempt = (): void => {
      const sock = tcpConnect({ host, port }, () => { sock.destroy(); resolve(true); });
      sock.on('error', () => {
        sock.destroy();
        if (Date.now() >= deadline) resolve(false);
        else setTimeout(attempt, 300);
      });
    };
    attempt();
  });
}

export function extractWireproxy(tgz: Buffer): Buffer {
  const tar = gunzipSync(tgz, { maxOutputLength: WIREPROXY_MAX_TAR_BYTES });
  let off = 0;
  while (off + 512 <= tar.length) {
    const header = tar.subarray(off, off + 512);
    if (header.every((b) => b === 0)) break;
    const name = header.subarray(0, 100).toString('utf8').replace(/[\0].*$/, '');
    const size = parseInt(header.subarray(124, 136).toString('utf8').replace(/\0/g, ' ').trim(), 8);
    if (!Number.isFinite(size) || size < 0) throw new Error('corrupt tar entry size');
    const type = String.fromCharCode(header[156] ?? 0x30);
    const dataStart = off + 512;
    const dataEnd = dataStart + size;
    if (dataEnd > tar.length) throw new Error('truncated tar entry');
    if ((type === '0' || type === '\0') && /wireproxy/i.test(name)) return tar.subarray(dataStart, dataEnd);
    off = dataEnd + ((512 - (size % 512)) % 512);
  }
  throw new Error('wireproxy binary not found in release tarball');
}
