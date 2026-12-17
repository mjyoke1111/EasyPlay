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

async function axiosRawRequest(
  cfg: Record<string, unknown>
): Promise<{ status: number; statusText: string; headers: Record<string, string>; bodyBase64: string }> {
  const base = typeof cfg.baseURL === 'string' ? cfg.baseURL : '';
  let url = typeof cfg.url === 'string' ? cfg.url : '';
  if (base && url && !/^https?:\/\//i.test(url)) {
    url = `${base.replace(/\/+$/, '')}/${url.replace(/^\/+/, '')}`;
  }
  if (cfg.params && typeof cfg.params === 'object' && !Array.isArray(cfg.params)) {
    const u = new URL(url);
    for (const [k, v] of Object.entries(cfg.params as Record<string, unknown>)) {
      if (v !== undefined && v !== null) u.searchParams.set(k, String(v));
    }
    url = u.toString();
  }
  const headers = normalizeHeaders(cfg.headers);
  const body = typeof cfg.body === 'string' ? cfg.body : undefined;
  const reply = await hostFetchRaw(url, {
    method: typeof cfg.method === 'string' ? cfg.method : 'GET',
    headers,
    body,
    timeoutMs: typeof cfg.timeout === 'number' && Number.isFinite(cfg.timeout) ? cfg.timeout : undefined
  });
  return {
    status: reply.status,
    statusText: reply.statusText,
    headers: reply.headers,
    bodyBase64: reply.bodyBase64
  };
}

function preprocessPluginCode(code: string): string {
  return code
    .replace(/^\s*import\s+\*\s+as\s+([A-Za-z_$][\w$]*)\s+from\s+['"]([^'"]+)['"]\s*;?/gm, 'const $1 = require("$2");')
    .replace(/^\s*import\s+([A-Za-z_$][\w$]*)\s+from\s+['"]([^'"]+)['"]\s*;?/gm, 'const $1 = require("$2");')
    .replace(/^\s*import\s+\{([^}]+)\}\s+from\s+['"]([^'"]+)['"]\s*;?/gm, 'const {$1} = require("$2");')
    .replace(/^\s*export\s+default\s+async\s+function\s+([A-Za-z_$][\w$]*)/gm, 'var $1 = module.exports = async function $1')
    .replace(/^\s*export\s+default\s+function\s+([A-Za-z_$][\w$]*)/gm, 'var $1 = module.exports = function $1')
    .replace(/^\s*export\s+default\s+/gm, 'module.exports = ')
    .replace(/^\s*export\s+(async\s+function|function|const|let|var)\s+/gm, '$1 ');
}

function okEnv(value: unknown): string {
  return JSON.stringify({ ok: true, value });
}

function errEnv(err: unknown): string {
  return JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) });
}

function runInHardenedVm(payload: WorkerPayload): Promise<unknown> {
  const sandbox = Object.create(null) as Record<string, unknown>;
  const ctx = vm.createContext(sandbox, {
    name: 'nuvio-plugin-sandbox',
    codeGeneration: { strings: false, wasm: false }
  });

  const activeHostTimers = new Map<number, { timer: ReturnType<typeof setTimeout>; resolve: (val: string) => void }>();

  const hostOps = Object.freeze({
    fetchJson: async (url: unknown, initJson: unknown): Promise<string> => {
      try {
        if (typeof url !== 'string') return errEnv('fetch url must be a string');
        const init =
          typeof initJson === 'string' && initJson
            ? (JSON.parse(initJson) as { method?: string; headers?: Record<string, string>; body?: string; timeout?: number })
            : undefined;
        const reply = await hostFetchRaw(url, {
          method: typeof init?.method === 'string' ? init.method : undefined,
          headers: init?.headers && typeof init.headers === 'object' ? init.headers : undefined,
          body: typeof init?.body === 'string' ? init.body : undefined,
          timeoutMs: typeof init?.timeout === 'number' && Number.isFinite(init.timeout) ? init.timeout : undefined
        });
        return okEnv(reply);
      } catch (err) {
        return errEnv(err);
      }
    },
    axiosJson: async (argsJson: unknown): Promise<string> => {
      try {
        if (typeof argsJson !== 'string') return errEnv('Invalid axios arguments');
        const args = JSON.parse(argsJson) as { cfg?: Record<string, unknown> };
        if (!args || typeof args !== 'object') return errEnv('Invalid axios config');
        return okEnv(await axiosRawRequest(args.cfg && typeof args.cfg === 'object' ? args.cfg : {}));
      } catch (err) {
        return errEnv(err);
      }
    },
    cryptoHash: (algo: unknown, msgB64: unknown, keyB64?: unknown): string => {
      try {
        if (typeof algo !== 'string' || typeof msgB64 !== 'string' || (keyB64 !== undefined && typeof keyB64 !== 'string')) {
          return errEnv('Invalid hash input');
        }
        const msg = Buffer.from(msgB64, 'base64');
        const digest =
          keyB64 !== undefined
            ? crypto.createHmac(algo, Buffer.from(keyB64, 'base64')).update(msg).digest('base64')
            : crypto.createHash(algo).update(msg).digest('base64');
        return okEnv(digest);
      } catch (err) {
        return errEnv(err);
      }
    },
    cryptoPbkdf2: (passB64: unknown, saltB64: unknown, iter: unknown, keyBytes: unknown): string => {
      try {
        if (typeof passB64 !== 'string' || typeof saltB64 !== 'string') {
          return errEnv('Invalid PBKDF2 input');
        }
        if (typeof iter !== 'number' || !Number.isFinite(iter) || typeof keyBytes !== 'number' || !Number.isFinite(keyBytes)) {
          return errEnv('Invalid PBKDF2 numeric parameters');
        }
        const safeIter = Math.min(1_000_000, Math.max(1, Math.trunc(iter)));
        const safeKeyLen = Math.min(1024, Math.max(1, Math.trunc(keyBytes)));
        const derived = crypto
          .pbkdf2Sync(Buffer.from(passB64, 'base64'), Buffer.from(saltB64, 'base64'), safeIter, safeKeyLen, 'sha1')
          .toString('base64');
        return okEnv(derived);
      } catch (err) {
        return errEnv(err);
      }
    },
    cryptoAesEncrypt: (plainB64: unknown, keyOrPassJson: unknown, cfgJson: unknown): string => {
      try {
        if (typeof plainB64 !== 'string' || typeof keyOrPassJson !== 'string' || (cfgJson !== undefined && typeof cfgJson !== 'string')) {
          return errEnv('Invalid AES encrypt input');
        }
        const kp = JSON.parse(keyOrPassJson) as { isStr?: unknown; val?: unknown };
        if (!kp || typeof kp !== 'object' || typeof kp.isStr !== 'boolean' || typeof kp.val !== 'string') {
          return errEnv('Invalid AES key/passphrase');
        }
        const cfg = cfgJson ? (JSON.parse(cfgJson) as { ivB64?: unknown; mode?: unknown; padding?: unknown }) : {};
        return okEnv(
          aesEncrypt(
            Buffer.from(plainB64, 'base64'),
            { isStr: kp.isStr, val: kp.val },
            {
              ivB64: typeof cfg?.ivB64 === 'string' ? cfg.ivB64 : undefined,
              mode: typeof cfg?.mode === 'string' ? cfg.mode : undefined,
              padding: typeof cfg?.padding === 'string' ? cfg.padding : undefined
            }
          )
        );
      } catch (err) {
        return errEnv(err);
      }
    },
    cryptoAesDecrypt: (inputB64: unknown, keyOrPassJson: unknown, cfgJson: unknown): string => {
      try {
        if (typeof inputB64 !== 'string' || typeof keyOrPassJson !== 'string' || (cfgJson !== undefined && typeof cfgJson !== 'string')) {
          return errEnv('Invalid AES decrypt input');
        }
        const kp = JSON.parse(keyOrPassJson) as { isStr?: unknown; val?: unknown };
        if (!kp || typeof kp !== 'object' || typeof kp.isStr !== 'boolean' || typeof kp.val !== 'string') {
          return errEnv('Invalid AES key/passphrase');
        }
        const cfg = cfgJson ? (JSON.parse(cfgJson) as { ivB64?: unknown; mode?: unknown; padding?: unknown }) : {};
        return okEnv(
          aesDecrypt(
            inputB64,
            { isStr: kp.isStr, val: kp.val },
            {
              ivB64: typeof cfg?.ivB64 === 'string' ? cfg.ivB64 : undefined,
              mode: typeof cfg?.mode === 'string' ? cfg.mode : undefined,
              padding: typeof cfg?.padding === 'string' ? cfg.padding : undefined
            }
          ).toString('base64')
        );
      } catch (err) {
        return errEnv(err);
      }
    },
    cheerioQuery: (html: unknown, opJson: unknown): string => {
      try {
        if (typeof html !== 'string' || typeof opJson !== 'string') return errEnv('Invalid HTML query input');
        const op = JSON.parse(opJson) as { sel?: unknown; method?: unknown };
        if (!op || typeof op !== 'object') return errEnv('Invalid HTML query op');
        const sel = typeof op.sel === 'string' ? op.sel : undefined;
        return okEnv(op.method === 'snapshot' ? queryMiniHtml(html, sel) : []);
      } catch (err) {
        return errEnv(err);
      }
    },
    b64ToUtf8: (b64: unknown): string => {
      try {
        if (typeof b64 !== 'string') return errEnv('Expected base64 string');
        return okEnv(Buffer.from(b64, 'base64').toString('utf8'));
      } catch (err) {
        return errEnv(err);
      }
    },
    utf8ToB64: (s: unknown): string => {
      try {
        if (typeof s !== 'string') return errEnv('Expected utf8 string');
        return okEnv(Buffer.from(s, 'utf8').toString('base64'));
      } catch (err) {
        return errEnv(err);
      }
    },
    b64ToHex: (b64: unknown): string => {
      try {
        if (typeof b64 !== 'string') return errEnv('Expected base64 string');
        return okEnv(Buffer.from(b64, 'base64').toString('hex'));
      } catch (err) {
        return errEnv(err);
      }
    },
    hexToB64: (h: unknown): string => {
      try {
        if (typeof h !== 'string') return errEnv('Expected hex string');
        return okEnv(Buffer.from(h.replace(/\s+/g, ''), 'hex').toString('base64'));
      } catch (err) {
        return errEnv(err);
      }
    },
    b64ToBin: (b64: unknown): string => {
      try {
        if (typeof b64 !== 'string') return errEnv('Expected base64 string');
        return okEnv(Buffer.from(b64, 'base64').toString('binary'));
      } catch (err) {
        return errEnv(err);
      }
    },
    binToB64: (s: unknown): string => {
      try {
        if (typeof s !== 'string') return errEnv('Expected binary string');
        return okEnv(Buffer.from(s, 'binary').toString('base64'));
      } catch (err) {
        return errEnv(err);
      }
    },
    parseUrl: (raw: unknown, base?: unknown): string => {
      try {
        if (typeof raw !== 'string' || (base !== undefined && typeof base !== 'string')) {
          return errEnv('Invalid URL input');
        }
        const u = base ? new URL(raw, base) : new URL(raw);
        return okEnv({
          href: u.href, protocol: u.protocol, host: u.host, hostname: u.hostname,
          port: u.port, pathname: u.pathname, search: u.search, hash: u.hash, origin: u.origin,
          params: [...u.searchParams.entries()]
        });
      } catch (err) {
        return errEnv(err);
      }
    },
    delay: async (ms: unknown, timerId?: unknown): Promise<string> => {
      try {
        if (
          typeof ms === 'symbol' ||
          typeof ms === 'bigint' ||
          typeof ms === 'function' ||
          (typeof ms === 'object' && ms !== null)
        ) {
          return errEnv('Invalid delay argument');
        }
        const parsed = ms === undefined || ms === null ? 0 : Number(ms);
        if (!Number.isFinite(parsed)) {
          return errEnv('Invalid delay duration');
        }
        const clamped = Math.min(Math.max(0, Math.trunc(parsed)), 3000);
        const tid = typeof timerId === 'number' && Number.isInteger(timerId) && timerId > 0 ? timerId : 0;
        const fired = await new Promise<boolean>((resolve) => {
          const resolveDone = (val: string): void => {
            if (tid) activeHostTimers.delete(tid);
            resolve(val === '1');
          };
          const timer = setTimeout(() => resolveDone('1'), clamped);
          timer.unref?.();
          if (tid) {
            const prev = activeHostTimers.get(tid);
            if (prev) {
              clearTimeout(prev.timer);
              prev.resolve('0');
            }
            activeHostTimers.set(tid, { timer, resolve: resolveDone });
          }
        });
        return okEnv(fired);
      } catch (err) {
        return errEnv(err);
      }
    },
    clearDelay: (timerId: unknown): string => {
      try {
        if (typeof timerId !== 'number' || !Number.isInteger(timerId) || timerId <= 0) {
          return okEnv(false);
        }
        const entry = activeHostTimers.get(timerId);
        if (!entry) return okEnv(false);
        clearTimeout(entry.timer);
        activeHostTimers.delete(timerId);
        entry.resolve('0');
        return okEnv(true);
      } catch (err) {
        return errEnv(err);
      }
    }
  });

  const bootstrapSrc = `(function(__ops) {
    'use strict';
    const _Error = Error;
    const _TypeError = TypeError;
    const _String = String;
    const _Number = Number;
    const _JSON_parse = JSON.parse;
    const _JSON_stringify = JSON.stringify;
    const _Uint8Array = Uint8Array;
    const _Promise = Promise;
    const _err = (e) => {
      const msg = e && typeof e === 'object' && 'message' in e ? _String(e.message) : _String(e);
      return new _Error(msg);
    };
    const _unwrap = (raw) => {
      let env;
      try { env = _JSON_parse(raw); } catch (e) { throw _err(e); }
      if (!env || typeof env !== 'object') throw new _Error('Host operation failed');
      if (!env.ok) throw new _Error(_String(env.error || 'Host operation failed'));
      return env.value;
    };
    const _callSync = (fn) => {
      let raw;
      try { raw = fn(); } catch (e) { throw _err(e); }
      return _unwrap(raw);
    };
    const _callAsync = async (fn) => {
      let raw;
      try { raw = await fn(); } catch (e) { throw _err(e); }
      return _unwrap(raw);
    };
    const atob = (s) => _callSync(() => __ops.b64ToBin(_String(s ?? '')));
    const btoa = (s) => _callSync(() => __ops.binToB64(_String(s ?? '')));

    class Headers {
      constructor(init) {
        this._m = new Map();
        if (init && typeof init === 'object') {
          for (const k of Object.keys(init)) this._m.set(k.toLowerCase(), _String(init[k]));
        }
      }
      get(k) { return this._m.get(_String(k).toLowerCase()) ?? null; }
      has(k) { return this._m.has(_String(k).toLowerCase()); }
      set(k, v) { this._m.set(_String(k).toLowerCase(), _String(v)); }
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
          for (const pair of init) if (Array.isArray(pair) && pair.length >= 2) this._list.push([_String(pair[0]), _String(pair[1])]);
        } else if (init && typeof init === 'object') {
          for (const k of Object.keys(init)) this._list.push([k, _String(init[k])]);
        }
      }
      get(k) { const f = this._list.find((p) => p[0] === _String(k)); return f ? f[1] : null; }
      getAll(k) { return this._list.filter((p) => p[0] === _String(k)).map((p) => p[1]); }
      has(k) { return this._list.some((p) => p[0] === _String(k)); }
      append(k, v) { this._list.push([_String(k), _String(v)]); }
      set(k, v) { this.delete(k); this._list.push([_String(k), _String(v)]); }
      delete(k) { this._list = this._list.filter((p) => p[0] !== _String(k)); }
      entries() { return this._list[Symbol.iterator](); }
      toString() { return this._list.map(([k, v]) => encodeURIComponent(k) + '=' + encodeURIComponent(v)).join('&'); }
    }

    class URL {
      constructor(raw, base) {
        const parsed = _callSync(() => __ops.parseUrl(_String(raw), base !== undefined ? _String(base) : undefined));
        this.protocol = parsed.protocol; this.host = parsed.host; this.hostname = parsed.hostname;
        this.port = parsed.port; this.pathname = parsed.pathname; this.hash = parsed.hash;
        this.origin = parsed.origin; this.searchParams = new URLSearchParams(parsed.params);
      }
      get search() { const s = this.searchParams.toString(); return s ? '?' + s : ''; }
      get href() { return this.origin + this.pathname + this.search + this.hash; }
      toString() { return this.href; }
    }

    async function fetch(input, init) {
      const url = typeof input === 'string' ? input : _String(input && input.url || '');
      const hdrs = {};
      if (init && init.headers) {
        if (typeof init.headers.forEach === 'function') init.headers.forEach((v, k) => { hdrs[_String(k)] = _String(v); });
        else if (typeof init.headers === 'object') for (const k of Object.keys(init.headers)) hdrs[k] = _String(init.headers[k]);
      }
      let body;
      if (init && init.body !== undefined && init.body !== null) {
        body = typeof init.body === 'string' ? init.body : (init.body instanceof URLSearchParams ? init.body.toString() : _JSON_stringify(init.body));
      }
      const res = await _callAsync(() => __ops.fetchJson(url, _JSON_stringify({ method: init && init.method, headers: hdrs, body, timeout: init && init.timeout })));
      const b64 = _String(res.bodyBase64 || '');
      return {
        ok: Boolean(res.ok), status: _Number(res.status) || 0, statusText: _String(res.statusText || ''),
        url: _String(res.url || url), headers: new Headers(res.headers || {}),
        text: async () => _callSync(() => __ops.b64ToUtf8(b64)),
        json: async () => _JSON_parse(_callSync(() => __ops.b64ToUtf8(b64))),
        arrayBuffer: async () => {
          const bin = _callSync(() => __ops.b64ToBin(b64));
          const bytes = new _Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
          return bytes.buffer;
        }
      };
    }

    function makeAxios(defaults) {
      const defs = defaults || {};
      async function request(urlOrCfg, maybeCfg) {
        const cfg = typeof urlOrCfg === 'string' ? Object.assign({}, maybeCfg || {}, { url: urlOrCfg }) : Object.assign({}, urlOrCfg || {});
        const mergedHeaders = Object.assign({}, defs.headers || {}, cfg.headers || {});
        const merged = Object.assign({}, defs, cfg, { headers: mergedHeaders });
        let body;
        if (merged.data !== undefined && merged.data !== null) {
          if (typeof merged.data === 'string') {
            body = merged.data;
          } else if (merged.data instanceof URLSearchParams) {
            body = merged.data.toString();
            if (!Object.keys(mergedHeaders).some((k) => k.toLowerCase() === 'content-type')) {
              mergedHeaders['content-type'] = 'application/x-www-form-urlencoded';
            }
          } else {
            body = _JSON_stringify(merged.data);
            if (!Object.keys(mergedHeaders).some((k) => k.toLowerCase() === 'content-type')) {
              mergedHeaders['content-type'] = 'application/json';
            }
          }
        }
        const wireCfg = {
          baseURL: merged.baseURL,
          url: merged.url,
          method: merged.method,
          params: merged.params,
          headers: mergedHeaders,
          body,
          timeout: merged.timeout
        };
        const rawReply = await _callAsync(() => __ops.axiosJson(_JSON_stringify({ cfg: wireCfg })));
        const b64 = _String(rawReply.bodyBase64 || '');
        const respType = _String(merged.responseType ?? '').toLowerCase();
        let data;
        if (respType === 'arraybuffer') {
          const bin = _callSync(() => __ops.b64ToBin(b64));
          const bytes = new _Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
          data = bytes.buffer;
        } else {
          const txt = _callSync(() => __ops.b64ToUtf8(b64));
          if (respType === 'text') {
            data = txt;
          } else {
            const hdrs = rawReply.headers || {};
            const ct = _String(hdrs['content-type'] ?? '').toLowerCase();
            if (respType === 'json' || ct.includes('application/json') || ct.includes('+json')) {
              try { data = _JSON_parse(txt); } catch { data = txt; }
            } else {
              try {
                const trimmed = txt.trimStart();
                data = (trimmed.startsWith('{') || trimmed.startsWith('[')) ? _JSON_parse(txt) : txt;
              } catch {
                data = txt;
              }
            }
          }
        }
        const response = {
          status: _Number(rawReply.status) || 0,
          statusText: _String(rawReply.statusText || ''),
          headers: rawReply.headers || {},
          data
        };
        const validateStatus = typeof merged.validateStatus === 'function'
          ? merged.validateStatus
          : (s) => s >= 200 && s < 300;
        if (!validateStatus(response.status)) {
          const err = new _Error('Request failed with status code ' + response.status);
          err.response = response;
          throw err;
        }
        return response;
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
            const found = _callSync(() => __ops.cheerioQuery(it.html || '', _JSON_stringify({ sel: _String(q), method: 'snapshot' })));
            for (const x of found) merged.push(x);
          }
          return wrap(merged);
        },
        attr(name) { return items[0] ? (name ? items[0].attrs[_String(name).toLowerCase()] : Object.assign({}, items[0].attrs)) : undefined; },
        data(name) {
          if (!items[0]) return undefined;
          if (!name) {
            const o = {};
            for (const k of Object.keys(items[0].attrs)) if (k.startsWith('data-')) o[k.slice(5)] = items[0].attrs[k];
            return o;
          }
          return items[0].attrs['data-' + _String(name).toLowerCase()];
        },
        text() { return items.map((x) => x.text || '').join(''); },
        html() { return items[0] ? items[0].html : null; },
        val() { return (items[0] && items[0].attrs && items[0].attrs.value) || ''; },
        hasClass(c) { return Boolean(items[0] && _String(items[0].attrs.class || '').split(/\\s+/).includes(_String(c))); },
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
        const src = _String(html ?? '');
        const $ = function(selector, ctxEl) {
          if (typeof selector === 'string') {
            const base = ctxEl && typeof ctxEl.html === 'function' ? (ctxEl.html() || '') : (ctxEl && typeof ctxEl.html === 'string' ? ctxEl.html : src);
            return makeSelection(_callSync(() => __ops.cheerioQuery(base, _JSON_stringify({ sel: selector, method: 'snapshot' }))), src);
          }
          return selector && typeof selector === 'object' && 'attrs' in selector ? makeSelection([selector], src) : makeSelection([], src);
        };
        $.html = () => src;
        return $;
      }
    };

    class WordArray {
      constructor(b64) { this._b64 = _String(b64 || ''); }
      toString(encoder) { return encoder && typeof encoder.stringify === 'function' ? encoder.stringify(this) : _callSync(() => __ops.b64ToHex(this._b64)); }
    }
    const enc = {
      Utf8: { parse: (s) => new WordArray(_callSync(() => __ops.utf8ToB64(_String(s ?? '')))), stringify: (wa) => _callSync(() => __ops.b64ToUtf8(wa._b64)) },
      Hex: { parse: (s) => new WordArray(_callSync(() => __ops.hexToB64(_String(s ?? '')))), stringify: (wa) => _callSync(() => __ops.b64ToHex(wa._b64)) },
      Base64: { parse: (s) => new WordArray(_String(s ?? '')), stringify: (wa) => wa._b64 },
      Latin1: { parse: (s) => new WordArray(_callSync(() => __ops.binToB64(_String(s ?? '')))), stringify: (wa) => _callSync(() => __ops.b64ToBin(wa._b64)) }
    };
    const toB64 = (v) => (v instanceof WordArray ? v._b64 : _callSync(() => __ops.utf8ToB64(_String(v ?? ''))));
    const CryptoJS = {
      enc, mode: { CBC: 'cbc', ECB: 'ecb', CFB: 'cfb', OFB: 'ofb', CTR: 'ctr' }, pad: { Pkcs7: 'pkcs7', ZeroPadding: 'zero', NoPadding: 'none' },
      MD5: (m) => new WordArray(_callSync(() => __ops.cryptoHash('md5', toB64(m)))),
      SHA1: (m) => new WordArray(_callSync(() => __ops.cryptoHash('sha1', toB64(m)))),
      SHA256: (m) => new WordArray(_callSync(() => __ops.cryptoHash('sha256', toB64(m)))),
      SHA512: (m) => new WordArray(_callSync(() => __ops.cryptoHash('sha512', toB64(m)))),
      HmacMD5: (m, k) => new WordArray(_callSync(() => __ops.cryptoHash('md5', toB64(m), toB64(k)))),
      HmacSHA1: (m, k) => new WordArray(_callSync(() => __ops.cryptoHash('sha1', toB64(m), toB64(k)))),
      HmacSHA256: (m, k) => new WordArray(_callSync(() => __ops.cryptoHash('sha256', toB64(m), toB64(k)))),
      HmacSHA512: (m, k) => new WordArray(_callSync(() => __ops.cryptoHash('sha512', toB64(m), toB64(k)))),
      PBKDF2: (p, s, cfg) => {
        const iter = cfg && cfg.iterations !== undefined ? _Number(cfg.iterations) : 1;
        const ks = cfg && cfg.keySize !== undefined ? _Number(cfg.keySize) : 4;
        return new WordArray(_callSync(() => __ops.cryptoPbkdf2(toB64(p), toB64(s), iter, ks * 4)));
      },
      AES: {
        encrypt: (msg, kp, cfg) => {
          const kpArg = typeof kp === 'string' ? { isStr: true, val: kp } : { isStr: false, val: toB64(kp) };
          const c = cfg ? { ivB64: cfg.iv ? toB64(cfg.iv) : undefined, mode: cfg.mode, padding: cfg.padding } : {};
          const r = _callSync(() => __ops.cryptoAesEncrypt(toB64(msg), _JSON_stringify(kpArg), _JSON_stringify(c)));
          const ct = new WordArray(r.ctB64);
          return { ciphertext: ct, toString: (fmt) => (fmt ? fmt.stringify(ct) : r.str) };
        },
        decrypt: (inp, kp, cfg) => {
          const inB64 = typeof inp === 'string' ? inp : (inp && inp.ciphertext ? toB64(inp.ciphertext) : toB64(inp));
          const kpArg = typeof kp === 'string' ? { isStr: true, val: kp } : { isStr: false, val: toB64(kp) };
          const c = cfg ? { ivB64: cfg.iv ? toB64(cfg.iv) : undefined, mode: cfg.mode, padding: cfg.padding } : {};
          return new WordArray(_callSync(() => __ops.cryptoAesDecrypt(inB64, _JSON_stringify(kpArg), _JSON_stringify(c))));
        }
      }
    };

    const require = function(modName) {
      const clean = _String(modName ?? '').trim().toLowerCase();
      if (clean === 'axios') return axios;
      if (clean === 'cheerio') return cheerio;
      if (clean === 'crypto-js' || clean === 'cryptojs') return CryptoJS;
      if (clean === 'querystring' || clean === 'node:querystring') {
        return {
          stringify: (o) => new URLSearchParams(o || {}).toString(),
          parse: (s) => { const p = new URLSearchParams(_String(s || '')); const o = {}; for (const [k, v] of p.entries()) o[k] = v; return o; }
        };
      }
      throw new _Error('Module not permitted in plugin sandbox: ' + _String(modName));
    };

    const console = { log() {}, info() {}, warn() {}, error() {}, debug() {} };
    const activeTimers = new Set();
    let nextTimerId = 1;
    const setTimeout = (fn, ms, ...args) => {
      if (typeof ms === 'symbol' || typeof ms === 'bigint') {
        throw new _TypeError('Invalid delay argument');
      }
      const delayMs = ms === undefined || ms === null ? 0 : _Number(ms);
      const id = nextTimerId++;
      activeTimers.add(id);
      _Promise.resolve().then(async () => {
        try {
          const fired = await _callAsync(() => __ops.delay(delayMs, id));
          if (!fired || !activeTimers.delete(id)) return;
          if (typeof fn === 'function') {
            try { fn(...args); } catch {}
          }
        } catch {
          activeTimers.delete(id);
        }
      });
      return id;
    };
    const clearTimeout = (id) => {
      if (typeof id === 'symbol' || typeof id === 'bigint') return;
      const numId = _Number(id);
      if (!activeTimers.delete(numId)) return;
      try { _callSync(() => __ops.clearDelay(numId)); } catch {}
    };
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

  return invokeFn(argsJson)
    .then((jsonStr) => JSON.parse(jsonStr))
    .finally(() => {
      for (const entry of activeHostTimers.values()) {
        clearTimeout(entry.timer);
      }
      activeHostTimers.clear();
    });
}

runInHardenedVm(workerData as WorkerPayload)
  .then((safeStreams) => port!.postMessage({ type: 'done', streams: Array.isArray(safeStreams) ? safeStreams : [] }))
  .catch((err) => port!.postMessage({ type: 'error', error: err instanceof Error ? err.message : String(err) }));
