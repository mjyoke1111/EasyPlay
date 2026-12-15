import * as vm from 'node:vm';
import * as crypto from 'node:crypto';
import { parentPort, workerData } from 'node:worker_threads';
import { aesDecrypt, aesEncrypt } from './nuvio-crypto';
import { queryMiniHtml } from './nuvio-html';

/**
 * Isolated Worker Thread sandbox for community Nuvio JavaScript scraper plugins.
 * Executes plugin code inside `node:vm` with `codeGeneration.strings = false`, zero Node built-ins,
 * host-guarded fetch/axios via `parentPort`, and VM-realm Cheerio/CryptoJS shims.
 */

interface WorkerPayload {
  code: string;
  tmdbId: string;
  mediaType: string;
  season?: number;
  episode?: number;
  userConfig?: Record<string, unknown>;
  timeoutMs: number;
}

interface FetchReply {
  type: 'fetchResult';
  id: number;
  ok: boolean;
  status: number;
  statusText: string;
  url: string;
  headers: Record<string, string>;
  bodyBase64: string;
  error?: string;
}

const port = parentPort;
if (!port) {
  throw new Error('nuvio-plugin-worker must be launched via worker_threads');
}

let nextReqId = 1;
const pendingFetches = new Map<number, { resolve: (r: FetchReply) => void; reject: (e: Error) => void }>();

port.on('message', (msg: unknown) => {
  if (!msg || typeof msg !== 'object') return;
  const r = msg as FetchReply;
  if (r.type === 'fetchResult' && typeof r.id === 'number') {
    const p = pendingFetches.get(r.id);
    if (!p) return;
    pendingFetches.delete(r.id);
    if (r.error) p.reject(new Error(r.error));
    else p.resolve(r);
  }
});

function hostFetchRaw(
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string; timeoutMs?: number }
): Promise<FetchReply> {
  return new Promise((resolve, reject) => {
    const id = nextReqId++;
    pendingFetches.set(id, { resolve, reject });
    port!.postMessage({
      type: 'fetch',
      id,
      url: String(url ?? ''),
      method: init?.method ? String(init.method).toUpperCase() : 'GET',
      headers: init?.headers && typeof init.headers === 'object' ? init.headers : {},
      body: init?.body !== undefined && init?.body !== null ? String(init.body) : undefined,
      timeoutMs: init?.timeoutMs
    });
  });
}

function normalizeHeaders(input: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!input || typeof input !== 'object') return out;
  if (typeof (input as { forEach?: unknown }).forEach === 'function') {
    (input as { forEach: (cb: (v: string, k: string) => void) => void }).forEach((v, k) => {
      out[String(k)] = String(v);
    });
    return out;
  }
  for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
    if (v !== undefined && v !== null) out[k] = String(v);
  }
  return out;
}

async function axiosRequest(
  cfg: Record<string, unknown>
): Promise<{ status: number; statusText: string; headers: Record<string, string>; data: unknown }> {
  const base = String(cfg.baseURL ?? '');
  let url = String(cfg.url ?? '');
  if (base && url && !/^https?:\/\//i.test(url)) {
    url = `${base.replace(/\/+$/, '')}/${url.replace(/^\/+/, '')}`;
  }
  if (cfg.params && typeof cfg.params === 'object') {
    const u = new URL(url);
    for (const [k, v] of Object.entries(cfg.params as Record<string, unknown>)) {
      if (v !== undefined && v !== null) u.searchParams.set(k, String(v));
    }
    url = u.toString();
  }
  const headers = normalizeHeaders(cfg.headers);
  let body: string | undefined;
  if (cfg.data !== undefined && cfg.data !== null) {
    if (typeof cfg.data === 'string') {
      body = cfg.data;
    } else if (cfg.data instanceof URLSearchParams) {
      body = cfg.data.toString();
      if (!Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) {
        headers['content-type'] = 'application/x-www-form-urlencoded';
      }
    } else {
      body = JSON.stringify(cfg.data);
      if (!Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) {
        headers['content-type'] = 'application/json';
      }
    }
  }
  const reply = await hostFetchRaw(url, {
    method: String(cfg.method ?? 'GET'),
    headers,
    body,
    timeoutMs: typeof cfg.timeout === 'number' ? cfg.timeout : undefined
  });
  const validateStatus =
    typeof cfg.validateStatus === 'function'
      ? (cfg.validateStatus as (s: number) => boolean)
      : (s: number) => s >= 200 && s < 300;
  const buf = Buffer.from(reply.bodyBase64 || '', 'base64');
  let data: unknown;
  const respType = String(cfg.responseType ?? '').toLowerCase();
  if (respType === 'arraybuffer') {
    data = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  } else if (respType === 'text') {
    data = buf.toString('utf8');
  } else {
    const txt = buf.toString('utf8');
    const ct = String(reply.headers['content-type'] ?? '').toLowerCase();
    if (respType === 'json' || ct.includes('application/json') || ct.includes('+json')) {
      try { data = JSON.parse(txt); } catch { data = txt; }
    } else {
      try {
        const trimmed = txt.trimStart();
        data = (trimmed.startsWith('{') || trimmed.startsWith('[')) ? JSON.parse(txt) : txt;
      } catch {
        data = txt;
      }
    }
  }
  const response = { status: reply.status, statusText: reply.statusText, headers: reply.headers, data };
  if (!validateStatus(reply.status)) {
    const err = new Error(`Request failed with status code ${reply.status}`) as Error & { response?: unknown };
    err.response = response;
    throw err;
  }
  return response;
}

function preprocessPluginCode(code: string): string {
  return code
    .replace(/^\s*import\s+\*\s+as\s+([A-Za-z_$][\w$]*)\s+from\s+['"]([^'"]+)['"]\s*;?/gm, 'const $1 = require("$2");')
    .replace(/^\s*import\s+([A-Za-z_$][\w$]*)\s+from\s+['"]([^'"]+)['"]\s*;?/gm, 'const $1 = require("$2");')
    .replace(/^\s*import\s+\{([^}]+)\}\s+from\s+['"]([^'"]+)['"]\s*;?/gm, 'const {$1} = require("$2");')
    .replace(/^\s*export\s+default\s+async\s+function\s+([A-Za-z_$][\w$]*)/gm, 'async function $1')
    .replace(/^\s*export\s+default\s+function\s+([A-Za-z_$][\w$]*)/gm, 'function $1')
    .replace(/^\s*export\s+default\s+/gm, 'module.exports = ')
    .replace(/^\s*export\s+(async\s+function|function|const|let|var)\s+/gm, '$1 ');
}

function runInHardenedVm(payload: WorkerPayload): Promise<unknown> {
  const sandbox = Object.create(null) as Record<string, unknown>;
  const ctx = vm.createContext(sandbox, {
    name: 'nuvio-plugin-sandbox',
    codeGeneration: { strings: false, wasm: false }
  });

  const hostOps = Object.freeze({
    fetchJson: async (url: string, initJson: string): Promise<string> => {
      const init = initJson ? (JSON.parse(initJson) as { method?: string; headers?: Record<string, string>; body?: string; timeout?: number }) : undefined;
      return JSON.stringify(await hostFetchRaw(url, {
        method: init?.method,
        headers: init?.headers,
        body: init?.body,
        timeoutMs: typeof init?.timeout === 'number' ? init.timeout : undefined
      }));
    },
    axiosJson: async (argsJson: string): Promise<string> => {
      const args = JSON.parse(argsJson) as { cfg?: Record<string, unknown> };
      return JSON.stringify(await axiosRequest(args.cfg ?? {}));
    },
    cryptoHash: (algo: string, msgB64: string, keyB64?: string): string => {
      const msg = Buffer.from(msgB64, 'base64');
      return keyB64 !== undefined
        ? crypto.createHmac(algo, Buffer.from(keyB64, 'base64')).update(msg).digest('base64')
        : crypto.createHash(algo).update(msg).digest('base64');
    },
    cryptoPbkdf2: (passB64: string, saltB64: string, iter: number, keyBytes: number): string =>
      crypto.pbkdf2Sync(Buffer.from(passB64, 'base64'), Buffer.from(saltB64, 'base64'), Math.min(100_000, Math.max(1, iter)), Math.min(256, Math.max(1, keyBytes)), 'sha1').toString('base64'),
    cryptoAesEncrypt: (plainB64: string, keyOrPassJson: string, cfgJson: string): string => {
      const kp = JSON.parse(keyOrPassJson) as { isStr: boolean; val: string };
      const cfg = cfgJson ? (JSON.parse(cfgJson) as { ivB64?: string; mode?: string; padding?: string }) : {};
      return JSON.stringify(aesEncrypt(Buffer.from(plainB64, 'base64'), kp, cfg));
    },
    cryptoAesDecrypt: (inputB64: string, keyOrPassJson: string, cfgJson: string): string => {
      const kp = JSON.parse(keyOrPassJson) as { isStr: boolean; val: string };
      const cfg = cfgJson ? (JSON.parse(cfgJson) as { ivB64?: string; mode?: string; padding?: string }) : {};
      return aesDecrypt(inputB64, kp, cfg).toString('base64');
    },
    cheerioQuery: (html: string, opJson: string): string => {
      const op = JSON.parse(opJson) as { sel?: string; method: string };
      return op.method === 'snapshot' ? JSON.stringify(queryMiniHtml(html, op.sel)) : '[]';
    },
    b64ToUtf8: (b64: string): string => Buffer.from(b64, 'base64').toString('utf8'),
    utf8ToB64: (s: string): string => Buffer.from(s, 'utf8').toString('base64'),
    b64ToHex: (b64: string): string => Buffer.from(b64, 'base64').toString('hex'),
    hexToB64: (h: string): string => Buffer.from(h.replace(/\s+/g, ''), 'hex').toString('base64'),
    b64ToBin: (b64: string): string => Buffer.from(b64, 'base64').toString('binary'),
    binToB64: (s: string): string => Buffer.from(s, 'binary').toString('base64'),
    parseUrl: (raw: string, base?: string): string => {
      const u = base ? new URL(raw, base) : new URL(raw);
      return JSON.stringify({
        href: u.href, protocol: u.protocol, host: u.host, hostname: u.hostname,
        port: u.port, pathname: u.pathname, search: u.search, hash: u.hash, origin: u.origin,
        params: [...u.searchParams.entries()]
      });
    },
    delay: (ms: number): Promise<void> => new Promise((r) => setTimeout(r, Math.min(Math.max(0, Number(ms) || 0), 3000)))
  });

  const bootstrapSrc = `(function(__ops) {
    'use strict';
    const _err = (e) => new Error(e && typeof e === 'object' && 'message' in e ? String(e.message) : String(e));
    const atob = (s) => __ops.b64ToBin(String(s ?? ''));
    const btoa = (s) => __ops.binToB64(String(s ?? ''));

    class Headers {
      constructor(init) {
        this._m = new Map();
        if (init && typeof init === 'object') {
          for (const k of Object.keys(init)) this._m.set(k.toLowerCase(), String(init[k]));
        }
      }
      get(k) { return this._m.get(String(k).toLowerCase()) ?? null; }
      has(k) { return this._m.has(String(k).toLowerCase()); }
      set(k, v) { this._m.set(String(k).toLowerCase(), String(v)); }
      entries() { return this._m.entries(); }
      forEach(cb) { this._m.forEach((v, k) => cb(v, k)); }
    }

    class URLSearchParams {
      constructor(init) {
        this._list = [];
        if (typeof init === 'string') {
          const s = init.startsWith('?') ? init.slice(1) : init;
          for (const part of s.split('&')) {
            if (!part) continue;
            const eq = part.indexOf('=');
            const k = decodeURIComponent((eq >= 0 ? part.slice(0, eq) : part).replace(/\\+/g, ' '));
            const v = decodeURIComponent((eq >= 0 ? part.slice(eq + 1) : '').replace(/\\+/g, ' '));
            this._list.push([k, v]);
          }
        } else if (Array.isArray(init)) {
          for (const pair of init) if (Array.isArray(pair) && pair.length >= 2) this._list.push([String(pair[0]), String(pair[1])]);
        } else if (init && typeof init === 'object') {
          for (const k of Object.keys(init)) this._list.push([k, String(init[k])]);
        }
      }
      get(k) { const f = this._list.find((p) => p[0] === String(k)); return f ? f[1] : null; }
      getAll(k) { return this._list.filter((p) => p[0] === String(k)).map((p) => p[1]); }
      has(k) { return this._list.some((p) => p[0] === String(k)); }
      append(k, v) { this._list.push([String(k), String(v)]); }
      set(k, v) { this.delete(k); this._list.push([String(k), String(v)]); }
      delete(k) { this._list = this._list.filter((p) => p[0] !== String(k)); }
      entries() { return this._list[Symbol.iterator](); }
      toString() { return this._list.map(([k, v]) => encodeURIComponent(k) + '=' + encodeURIComponent(v)).join('&'); }
    }

    class URL {
      constructor(raw, base) {
        let parsed;
        try { parsed = JSON.parse(__ops.parseUrl(String(raw), base !== undefined ? String(base) : undefined)); }
        catch (e) { throw _err(e); }
        this.protocol = parsed.protocol; this.host = parsed.host; this.hostname = parsed.hostname;
        this.port = parsed.port; this.pathname = parsed.pathname; this.hash = parsed.hash;
        this.origin = parsed.origin; this.searchParams = new URLSearchParams(parsed.params);
      }
      get search() { const s = this.searchParams.toString(); return s ? '?' + s : ''; }
      get href() { return this.origin + this.pathname + this.search + this.hash; }
      toString() { return this.href; }
    }

    async function fetch(input, init) {
      const url = typeof input === 'string' ? input : String(input && input.url || '');
      const hdrs = {};
      if (init && init.headers) {
        if (typeof init.headers.forEach === 'function') init.headers.forEach((v, k) => { hdrs[String(k)] = String(v); });
        else if (typeof init.headers === 'object') for (const k of Object.keys(init.headers)) hdrs[k] = String(init.headers[k]);
      }
      let body;
      if (init && init.body !== undefined && init.body !== null) {
        body = typeof init.body === 'string' ? init.body : (init.body instanceof URLSearchParams ? init.body.toString() : JSON.stringify(init.body));
      }
      let res;
      try {
        res = JSON.parse(await __ops.fetchJson(url, JSON.stringify({ method: init && init.method, headers: hdrs, body, timeout: init && init.timeout })));
      } catch (e) { throw _err(e); }
      const b64 = res.bodyBase64 || '';
      return {
        ok: Boolean(res.ok), status: Number(res.status) || 0, statusText: String(res.statusText || ''),
        url: String(res.url || url), headers: new Headers(res.headers || {}),
        text: async () => __ops.b64ToUtf8(b64),
        json: async () => JSON.parse(__ops.b64ToUtf8(b64))
      };
    }

    function makeAxios(defaults) {
      const defs = defaults || {};
      async function request(urlOrCfg, maybeCfg) {
        const cfg = typeof urlOrCfg === 'string' ? Object.assign({}, maybeCfg || {}, { url: urlOrCfg }) : Object.assign({}, urlOrCfg || {});
        const merged = Object.assign({}, defs, cfg, { headers: Object.assign({}, defs.headers || {}, cfg.headers || {}) });
        try { return JSON.parse(await __ops.axiosJson(JSON.stringify({ cfg: merged }))); }
        catch (e) { throw _err(e); }
      }
      const ax = function(a, b) { return request(a, b); };
      ax.request = request;
      for (const m of ['get', 'head', 'delete']) ax[m] = (u, c) => request(u, Object.assign({}, c || {}, { method: m.toUpperCase() }));
      for (const m of ['post', 'put', 'patch']) ax[m] = (u, d, c) => request(u, Object.assign({}, c || {}, { method: m.toUpperCase(), data: d }));
      ax.create = (next) => makeAxios(Object.assign({}, defs, next || {}, { headers: Object.assign({}, defs.headers || {}, (next && next.headers) || {}) }));
      return ax;
    }
    const axios = makeAxios();

    function makeSelection(items, rootHtml) {
      const wrap = (arr) => makeSelection(arr, rootHtml);
      const sel = {
        length: items.length,
        get(i) { return i === undefined ? items.slice() : items[i < 0 ? items.length + i : i]; },
        toArray() { return items.slice(); },
        find(q) {
          const merged = [];
          for (const it of items) {
            for (const x of JSON.parse(__ops.cheerioQuery(it.html || '', JSON.stringify({ sel: String(q), method: 'snapshot' })))) merged.push(x);
          }
          return wrap(merged);
        },
        attr(name) { return items[0] ? (name ? items[0].attrs[String(name).toLowerCase()] : Object.assign({}, items[0].attrs)) : undefined; },
        data(name) {
          if (!items[0]) return undefined;
          if (!name) {
            const o = {};
            for (const k of Object.keys(items[0].attrs)) if (k.startsWith('data-')) o[k.slice(5)] = items[0].attrs[k];
            return o;
          }
          return items[0].attrs['data-' + String(name).toLowerCase()];
        },
        text() { return items.map((x) => x.text || '').join(''); },
        html() { return items[0] ? items[0].html : null; },
        val() { return (items[0] && items[0].attrs && items[0].attrs.value) || ''; },
        hasClass(c) { return Boolean(items[0] && String(items[0].attrs.class || '').split(/\\s+/).includes(String(c))); },
        first() { return wrap(items.slice(0, 1)); },
        last() { return wrap(items.length ? [items[items.length - 1]] : []); },
        eq(i) { const idx = i < 0 ? items.length + i : i; return wrap(idx >= 0 && idx < items.length ? [items[idx]] : []); },
        each(cb) { for (let i = 0; i < items.length; i++) if (cb.call(items[i], i, items[i]) === false) break; return sel; },
        map(cb) {
          const out = [];
          for (let i = 0; i < items.length; i++) { const v = cb.call(items[i], i, items[i]); if (v !== undefined && v !== null) out.push(v); }
          return { get: () => out, toArray: () => out, length: out.length };
        }
      };
      for (let i = 0; i < items.length; i++) sel[i] = items[i];
      return sel;
    }
    const cheerio = {
      load(html) {
        const src = String(html ?? '');
        const $ = function(selector, ctxEl) {
          if (typeof selector === 'string') {
            const base = ctxEl && typeof ctxEl.html === 'function' ? (ctxEl.html() || '') : (ctxEl && typeof ctxEl.html === 'string' ? ctxEl.html : src);
            return makeSelection(JSON.parse(__ops.cheerioQuery(base, JSON.stringify({ sel: selector, method: 'snapshot' }))), src);
          }
          return selector && typeof selector === 'object' && 'attrs' in selector ? makeSelection([selector], src) : makeSelection([], src);
        };
        $.html = () => src;
        return $;
      }
    };

    class WordArray {
      constructor(b64) { this._b64 = String(b64 || ''); }
      toString(encoder) { return encoder && typeof encoder.stringify === 'function' ? encoder.stringify(this) : __ops.b64ToHex(this._b64); }
    }
    const enc = {
      Utf8: { parse: (s) => new WordArray(__ops.utf8ToB64(String(s ?? ''))), stringify: (wa) => __ops.b64ToUtf8(wa._b64) },
      Hex: { parse: (s) => new WordArray(__ops.hexToB64(String(s ?? ''))), stringify: (wa) => __ops.b64ToHex(wa._b64) },
      Base64: { parse: (s) => new WordArray(String(s ?? '')), stringify: (wa) => wa._b64 },
      Latin1: { parse: (s) => new WordArray(__ops.binToB64(String(s ?? ''))), stringify: (wa) => __ops.b64ToBin(wa._b64) }
    };
    const toB64 = (v) => (v instanceof WordArray ? v._b64 : __ops.utf8ToB64(String(v ?? '')));
    const CryptoJS = {
      enc, mode: { CBC: 'cbc', ECB: 'ecb', CFB: 'cfb', OFB: 'ofb', CTR: 'ctr' }, pad: { Pkcs7: 'pkcs7', ZeroPadding: 'zero', NoPadding: 'none' },
      MD5: (m) => new WordArray(__ops.cryptoHash('md5', toB64(m))),
      SHA1: (m) => new WordArray(__ops.cryptoHash('sha1', toB64(m))),
      SHA256: (m) => new WordArray(__ops.cryptoHash('sha256', toB64(m))),
      SHA512: (m) => new WordArray(__ops.cryptoHash('sha512', toB64(m))),
      HmacMD5: (m, k) => new WordArray(__ops.cryptoHash('md5', toB64(m), toB64(k))),
      HmacSHA1: (m, k) => new WordArray(__ops.cryptoHash('sha1', toB64(m), toB64(k))),
      HmacSHA256: (m, k) => new WordArray(__ops.cryptoHash('sha256', toB64(m), toB64(k))),
      HmacSHA512: (m, k) => new WordArray(__ops.cryptoHash('sha512', toB64(m), toB64(k))),
      PBKDF2: (p, s, cfg) => new WordArray(__ops.cryptoPbkdf2(toB64(p), toB64(s), (cfg && cfg.iterations) || 1, ((cfg && cfg.keySize) || 4) * 4)),
      AES: {
        encrypt: (msg, kp, cfg) => {
          try {
            const kpArg = typeof kp === 'string' ? { isStr: true, val: kp } : { isStr: false, val: toB64(kp) };
            const c = cfg ? { ivB64: cfg.iv ? toB64(cfg.iv) : undefined, mode: cfg.mode, padding: cfg.padding } : {};
            const r = JSON.parse(__ops.cryptoAesEncrypt(toB64(msg), JSON.stringify(kpArg), JSON.stringify(c)));
            const ct = new WordArray(r.ctB64);
            return { ciphertext: ct, toString: (fmt) => (fmt ? fmt.stringify(ct) : r.str) };
          } catch (e) { throw _err(e); }
        },
        decrypt: (inp, kp, cfg) => {
          try {
            const inB64 = typeof inp === 'string' ? inp : (inp && inp.ciphertext ? toB64(inp.ciphertext) : toB64(inp));
            const kpArg = typeof kp === 'string' ? { isStr: true, val: kp } : { isStr: false, val: toB64(kp) };
            const c = cfg ? { ivB64: cfg.iv ? toB64(cfg.iv) : undefined, mode: cfg.mode, padding: cfg.padding } : {};
            return new WordArray(__ops.cryptoAesDecrypt(inB64, JSON.stringify(kpArg), JSON.stringify(c)));
          } catch (e) { throw _err(e); }
        }
      }
    };

    const require = function(modName) {
      const clean = String(modName ?? '').trim().toLowerCase();
      if (clean === 'axios') return axios;
      if (clean === 'cheerio') return cheerio;
      if (clean === 'crypto-js' || clean === 'cryptojs') return CryptoJS;
      if (clean === 'querystring' || clean === 'node:querystring') {
        return {
          stringify: (o) => new URLSearchParams(o || {}).toString(),
          parse: (s) => { const p = new URLSearchParams(String(s || '')); const o = {}; for (const [k, v] of p.entries()) o[k] = v; return o; }
        };
      }
      throw new Error('Module not permitted in plugin sandbox: ' + String(modName));
    };

    const console = { log() {}, info() {}, warn() {}, error() {}, debug() {} };
    const setTimeout = (fn, ms) => { __ops.delay(ms).then(() => { try { fn(); } catch {} }); return 0; };
    const clearTimeout = () => undefined;
    const module = { exports: {} };
    Object.assign(globalThis, {
      module, exports: module.exports, require, fetch, Headers, URL, URLSearchParams,
      atob, btoa, console, setTimeout, clearTimeout, cheerio, CryptoJS, axios,
      self: globalThis, window: globalThis
    });
  })`;

  (vm.runInContext(bootstrapSrc, ctx) as (ops: typeof hostOps) => void)(hostOps);
  new vm.Script(preprocessPluginCode(payload.code), { filename: 'nuvio-plugin.js' })
    .runInContext(ctx, { timeout: Math.max(500, Math.min(payload.timeoutMs, 10_000)) });

  const argsJson = JSON.stringify([
    payload.tmdbId, payload.mediaType, payload.season ?? null, payload.episode ?? null, payload.userConfig ?? {}
  ]);
  const invokeFn = vm.runInContext(`(async function(argsStr) {
    const exp = globalThis.module && globalThis.module.exports;
    const fn =
      typeof exp === 'function' ? exp
      : (exp && typeof exp.getStreams === 'function') ? exp.getStreams
      : (exp && exp.default && typeof exp.default.getStreams === 'function') ? exp.default.getStreams
      : (exp && typeof exp.default === 'function') ? exp.default
      : (typeof globalThis.getStreams === 'function') ? globalThis.getStreams
      : null;
    if (!fn) return '[]';
    const res = await Promise.resolve(fn.apply(null, JSON.parse(argsStr)));
    const list = Array.isArray(res) ? res : (res && typeof res === 'object' && Array.isArray(res.streams) ? res.streams : []);
    return JSON.stringify(list.slice(0, 48));
  })`, ctx) as (a: string) => Promise<string>;

  return invokeFn(argsJson).then((jsonStr) => JSON.parse(jsonStr));
}

runInHardenedVm(workerData as WorkerPayload)
  .then((safeStreams) => port!.postMessage({ type: 'done', streams: Array.isArray(safeStreams) ? safeStreams : [] }))
  .catch((err) => port!.postMessage({ type: 'error', error: err instanceof Error ? err.message : String(err) }));
