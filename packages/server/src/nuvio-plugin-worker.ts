import * as vm from 'node:vm';
import * as crypto from 'node:crypto';
import { parentPort, workerData } from 'node:worker_threads';

/**
 * Isolated Worker Thread sandbox for community Nuvio JavaScript scraper plugins.
 * - Executes plugin code inside a locked `node:vm` context with `codeGeneration.strings = false` (blocks eval/new Function/constructor escapes).
 * - Exposes zero Node built-ins (`process`, `fs`, `child_process`, `net`, `http`, etc. are unavailable).
 * - Routes all `fetch` and `axios` calls back to the host process via `parentPort` where SSRF, timeout, and size limits are enforced.
 * - Provides lightweight zero-dependency shims for `fetch`, `axios`, `cheerio`, and `crypto-js` used by real-world Nuvio scrapers.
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

class SandboxHeaders {
  private map = new Map<string, string>();
  constructor(init?: Record<string, string>) {
    if (init) {
      for (const [k, v] of Object.entries(init)) this.map.set(k.toLowerCase(), String(v));
    }
  }
  get(k: string): string | null { return this.map.get(String(k).toLowerCase()) ?? null; }
  has(k: string): boolean { return this.map.has(String(k).toLowerCase()); }
  set(k: string, v: string): void { this.map.set(String(k).toLowerCase(), String(v)); }
  entries(): IterableIterator<[string, string]> { return this.map.entries(); }
  forEach(cb: (v: string, k: string) => void): void { this.map.forEach((v, k) => cb(v, k)); }
}

async function sandboxFetch(
  input: string | { url?: string },
  init?: { method?: string; headers?: unknown; body?: unknown; timeout?: number }
): Promise<{
  ok: boolean;
  status: number;
  statusText: string;
  url: string;
  headers: SandboxHeaders;
  text: () => Promise<string>;
  json: () => Promise<unknown>;
  arrayBuffer: () => Promise<ArrayBuffer>;
}> {
  const url = typeof input === 'string' ? input : String(input?.url ?? '');
  const bodyStr =
    init?.body === undefined || init?.body === null
      ? undefined
      : typeof init.body === 'string'
        ? init.body
        : init.body instanceof URLSearchParams
          ? init.body.toString()
          : JSON.stringify(init.body);
  const res = await hostFetchRaw(url, {
    method: init?.method,
    headers: normalizeHeaders(init?.headers),
    body: bodyStr,
    timeoutMs: typeof init?.timeout === 'number' ? init.timeout : undefined
  });
  const buf = Buffer.from(res.bodyBase64 || '', 'base64');
  return {
    ok: res.ok,
    status: res.status,
    statusText: res.statusText,
    url: res.url,
    headers: new SandboxHeaders(res.headers),
    text: async () => buf.toString('utf8'),
    json: async () => JSON.parse(buf.toString('utf8')),
    arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)
  };
}

/* ---- Lightweight Axios-compatible shim backed by host-guarded fetch ---- */

function createAxiosInstance(defaults: { baseURL?: string; headers?: Record<string, string>; timeout?: number } = {}) {
  const request = async (
    urlOrConfig: string | Record<string, unknown>,
    maybeConfig?: Record<string, unknown>
  ): Promise<{ status: number; statusText: string; headers: Record<string, string>; data: unknown; config: Record<string, unknown> }> => {
    const cfg: Record<string, unknown> =
      typeof urlOrConfig === 'string'
        ? { ...(maybeConfig ?? {}), url: urlOrConfig }
        : { ...(urlOrConfig ?? {}) };
    const base = String(cfg.baseURL ?? defaults.baseURL ?? '');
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
    const headers: Record<string, string> = {
      ...(defaults.headers ?? {}),
      ...normalizeHeaders(cfg.headers)
    };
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
      timeoutMs: typeof cfg.timeout === 'number' ? cfg.timeout : defaults.timeout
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
    const response = { status: reply.status, statusText: reply.statusText, headers: reply.headers, data, config: cfg };
    if (!validateStatus(reply.status)) {
      const err = new Error(`Request failed with status code ${reply.status}`) as Error & { response?: unknown };
      err.response = response;
      throw err;
    }
    return response;
  };

  const fn = Object.assign(
    (urlOrConfig: string | Record<string, unknown>, maybeConfig?: Record<string, unknown>) => request(urlOrConfig, maybeConfig),
    {
      request,
      get: (url: string, cfg?: Record<string, unknown>) => request(url, { ...(cfg ?? {}), method: 'GET' }),
      head: (url: string, cfg?: Record<string, unknown>) => request(url, { ...(cfg ?? {}), method: 'HEAD' }),
      delete: (url: string, cfg?: Record<string, unknown>) => request(url, { ...(cfg ?? {}), method: 'DELETE' }),
      post: (url: string, data?: unknown, cfg?: Record<string, unknown>) => request(url, { ...(cfg ?? {}), method: 'POST', data }),
      put: (url: string, data?: unknown, cfg?: Record<string, unknown>) => request(url, { ...(cfg ?? {}), method: 'PUT', data }),
      patch: (url: string, data?: unknown, cfg?: Record<string, unknown>) => request(url, { ...(cfg ?? {}), method: 'PATCH', data }),
      create: (nextDefaults?: { baseURL?: string; headers?: Record<string, string>; timeout?: number }) =>
        createAxiosInstance({
          baseURL: nextDefaults?.baseURL ?? defaults.baseURL,
          timeout: nextDefaults?.timeout ?? defaults.timeout,
          headers: { ...(defaults.headers ?? {}), ...(nextDefaults?.headers ?? {}) }
        }),
      defaults
    }
  );
  return fn;
}

/* ---- Lightweight zero-dep Cheerio HTML DOM + CSS selector shim ---- */

interface MiniNode {
  type: 'root' | 'tag' | 'text';
  tag?: string;
  attrs: Record<string, string>;
  text?: string;
  children: MiniNode[];
  parent: MiniNode | null;
}

const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr'
]);
const HTML_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' '
};

function decodeEntities(s: string): string {
  return s.replace(/&(?:#(\d+)|#x([0-9a-f]+)|([a-z]+));/gi, (m, dec, hex, named) => {
    if (dec) return String.fromCodePoint(Number(dec));
    if (hex) return String.fromCodePoint(parseInt(hex, 16));
    return HTML_ENTITIES[String(named).toLowerCase()] ?? m;
  });
}

function parseMiniHtml(html: string): MiniNode {
  const root: MiniNode = { type: 'root', attrs: {}, children: [], parent: null };
  const stack: MiniNode[] = [root];
  const src = String(html ?? '');
  let i = 0;
  const n = src.length;
  const pushText = (t: string): void => {
    if (!t) return;
    const cur = stack[stack.length - 1];
    cur.children.push({ type: 'text', attrs: {}, text: decodeEntities(t), children: [], parent: cur });
  };
  while (i < n) {
    const lt = src.indexOf('<', i);
    if (lt < 0) {
      pushText(src.slice(i));
      break;
    }
    if (lt > i) pushText(src.slice(i, lt));
    if (src.startsWith('<!--', lt)) {
      const end = src.indexOf('-->', lt + 4);
      i = end < 0 ? n : end + 3;
      continue;
    }
    if (src.startsWith('<!', lt) || src.startsWith('<?', lt)) {
      const end = src.indexOf('>', lt + 2);
      i = end < 0 ? n : end + 1;
      continue;
    }
    const gt = src.indexOf('>', lt + 1);
    if (gt < 0) {
      pushText(src.slice(lt));
      break;
    }
    const rawTag = src.slice(lt + 1, gt).trim();
    i = gt + 1;
    if (!rawTag) continue;
    if (rawTag.startsWith('/')) {
      const closeTag = rawTag.slice(1).trim().toLowerCase().split(/\s/)[0];
      for (let k = stack.length - 1; k >= 1; k--) {
        if (stack[k].tag === closeTag) {
          stack.length = k;
          break;
        }
      }
      continue;
    }
    const selfClosing = rawTag.endsWith('/');
    const cleanTag = selfClosing ? rawTag.slice(0, -1).trim() : rawTag;
    const mTag = /^([a-zA-Z0-9:-]+)/.exec(cleanTag);
    if (!mTag) continue;
    const tag = mTag[1].toLowerCase();
    const attrStr = cleanTag.slice(mTag[0].length);
    const attrs: Record<string, string> = {};
    const attrRe = /([a-zA-Z0-9_:@-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
    let am: RegExpExecArray | null;
    while ((am = attrRe.exec(attrStr)) !== null) {
      const k = am[1].toLowerCase();
      const v = am[2] ?? am[3] ?? am[4] ?? '';
      attrs[k] = decodeEntities(v);
    }
    const parent = stack[stack.length - 1];
    const node: MiniNode = { type: 'tag', tag, attrs, children: [], parent };
    parent.children.push(node);
    if (!selfClosing && !VOID_TAGS.has(tag)) {
      if (tag === 'script' || tag === 'style') {
        const closeIdx = src.toLowerCase().indexOf(`</${tag}`, i);
        if (closeIdx >= 0) {
          node.children.push({ type: 'text', attrs: {}, text: src.slice(i, closeIdx), children: [], parent: node });
          const closeGt = src.indexOf('>', closeIdx);
          i = closeGt < 0 ? n : closeGt + 1;
        } else {
          node.children.push({ type: 'text', attrs: {}, text: src.slice(i), children: [], parent: node });
          i = n;
        }
      } else {
        stack.push(node);
      }
    }
  }
  return root;
}

function nodeText(node: MiniNode): string {
  if (node.type === 'text') return node.text ?? '';
  let out = '';
  for (const c of node.children) out += nodeText(c);
  return out;
}

function nodeOuterHtml(node: MiniNode): string {
  if (node.type === 'text') return node.text ?? '';
  const inner = node.children.map(nodeOuterHtml).join('');
  if (node.type === 'root' || !node.tag) return inner;
  const attrs = Object.entries(node.attrs).map(([k, v]) => ` ${k}="${v.replace(/"/g, '&quot;')}"`).join('');
  return VOID_TAGS.has(node.tag) ? `<${node.tag}${attrs}>` : `<${node.tag}${attrs}>${inner}</${node.tag}>`;
}

interface SimpleSelector {
  tag?: string;
  id?: string;
  classes: string[];
  attrs: Array<{ name: string; op?: string; val?: string }>;
  pseudo?: { name: string; arg?: string };
}

function parseSimpleSelector(raw: string): SimpleSelector {
  const sel: SimpleSelector = { classes: [], attrs: [] };
  let rest = raw.trim();
  const pseudoM = /:([a-z-]+)(?:\(([^)]*)\))?$/i.exec(rest);
  if (pseudoM) {
    sel.pseudo = { name: pseudoM[1].toLowerCase(), arg: pseudoM[2]?.trim() };
    rest = rest.slice(0, pseudoM.index);
  }
  rest = rest.replace(/\[([a-zA-Z0-9_:-]+)(?:\s*([*^$|~]?=)\s*(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/g, (_m, name, op, v1, v2, v3) => {
    sel.attrs.push({ name: String(name).toLowerCase(), op, val: v1 ?? v2 ?? v3 });
    return '';
  });
  const tagM = /^([a-zA-Z0-9*:-]+)/.exec(rest);
  if (tagM) {
    if (tagM[1] !== '*') sel.tag = tagM[1].toLowerCase();
    rest = rest.slice(tagM[0].length);
  }
  const partRe = /([#.])([a-zA-Z0-9_-]+)/g;
  let pm: RegExpExecArray | null;
  while ((pm = partRe.exec(rest)) !== null) {
    if (pm[1] === '#') sel.id = pm[2];
    else sel.classes.push(pm[2]);
  }
  return sel;
}

function matchesSimple(node: MiniNode, sel: SimpleSelector): boolean {
  if (node.type !== 'tag') return false;
  if (sel.tag && node.tag !== sel.tag) return false;
  if (sel.id && node.attrs.id !== sel.id) return false;
  if (sel.classes.length) {
    const cl = (node.attrs.class ?? '').split(/\s+/).filter(Boolean);
    for (const c of sel.classes) if (!cl.includes(c)) return false;
  }
  for (const a of sel.attrs) {
    const has = Object.prototype.hasOwnProperty.call(node.attrs, a.name);
    if (!has) return false;
    if (a.op && a.val !== undefined) {
      const cur = node.attrs[a.name] ?? '';
      if (a.op === '=' && cur !== a.val) return false;
      if (a.op === '*=' && !cur.includes(a.val)) return false;
      if (a.op === '^=' && !cur.startsWith(a.val)) return false;
      if (a.op === '$=' && !cur.endsWith(a.val)) return false;
      if (a.op === '~=' && !cur.split(/\s+/).includes(a.val)) return false;
      if (a.op === '|=' && cur !== a.val && !cur.startsWith(`${a.val}-`)) return false;
    }
  }
  return true;
}

function collectDescendants(node: MiniNode, out: MiniNode[]): void {
  for (const c of node.children) {
    if (c.type === 'tag') {
      out.push(c);
      collectDescendants(c, out);
    }
  }
}

function querySingleSelector(roots: MiniNode[], selector: string): MiniNode[] {
  const tokens: Array<{ combinator: ' ' | '>'; sel: SimpleSelector }> = [];
  const norm = selector.trim().replace(/\s*>\s*/g, ' > ');
  const parts = norm.split(/\s+/).filter(Boolean);
  let nextComb: ' ' | '>' = ' ';
  for (const p of parts) {
    if (p === '>') { nextComb = '>'; continue; }
    tokens.push({ combinator: nextComb, sel: parseSimpleSelector(p) });
    nextComb = ' ';
  }
  if (!tokens.length) return [];
  let current = roots;
  for (let idx = 0; idx < tokens.length; idx++) {
    const { combinator, sel } = tokens[idx];
    const next: MiniNode[] = [];
    const seen = new Set<MiniNode>();
    for (const r of current) {
      const pool: MiniNode[] = [];
      if (combinator === '>') {
        for (const c of r.children) if (c.type === 'tag') pool.push(c);
      } else {
        collectDescendants(r, pool);
      }
      for (const cand of pool) {
        if (!seen.has(cand) && matchesSimple(cand, sel)) {
          seen.add(cand);
          next.push(cand);
        }
      }
    }
    if (sel.pseudo) {
      if (sel.pseudo.name === 'first') current = next.slice(0, 1);
      else if (sel.pseudo.name === 'last') current = next.length ? [next[next.length - 1]] : [];
      else if (sel.pseudo.name === 'eq') {
        const i = Number(sel.pseudo.arg ?? -1);
        current = Number.isInteger(i) && i >= 0 && i < next.length ? [next[i]] : [];
      } else if (sel.pseudo.name === 'nth-child') {
        const n1 = Number(sel.pseudo.arg ?? 0);
        current = next.filter((el) => {
          const sibs = (el.parent?.children ?? []).filter((c) => c.type === 'tag');
          return sibs.indexOf(el) + 1 === n1;
        });
      } else {
        current = next;
      }
    } else {
      current = next;
    }
  }
  return current;
}

function querySelector(roots: MiniNode[], selector: string): MiniNode[] {
  const parts = selector.split(',').map((s) => s.trim()).filter(Boolean);
  const out: MiniNode[] = [];
  const seen = new Set<MiniNode>();
  for (const p of parts) {
    for (const node of querySingleSelector(roots, p)) {
      if (!seen.has(node)) {
        seen.add(node);
        out.push(node);
      }
    }
  }
  return out;
}

function createCheerioSelection(nodes: MiniNode[], root: MiniNode) {
  const wrap = (list: MiniNode[]) => createCheerioSelection(list, root);
  const selObj: Record<string | number, unknown> = {
    length: nodes.length,
    get: (i?: number) => (i === undefined ? [...nodes] : nodes[i < 0 ? nodes.length + i : i]),
    toArray: () => [...nodes],
    find: (q: string) => wrap(querySelector(nodes, q)),
    filter: (q: string | ((i: number, el: MiniNode) => boolean)) => {
      if (typeof q === 'function') return wrap(nodes.filter((el, i) => q(i, el)));
      const simple = parseSimpleSelector(q);
      return wrap(nodes.filter((el) => matchesSimple(el, simple)));
    },
    attr: (name?: string) => {
      const first = nodes[0];
      if (!first) return undefined;
      if (!name) return { ...first.attrs };
      return first.attrs[name.toLowerCase()];
    },
    data: (name?: string) => {
      const first = nodes[0];
      if (!first) return undefined;
      if (!name) {
        const out: Record<string, string> = {};
        for (const [k, v] of Object.entries(first.attrs)) {
          if (k.startsWith('data-')) out[k.slice(5)] = v;
        }
        return out;
      }
      return first.attrs[`data-${name.toLowerCase()}`];
    },
    text: () => nodes.map(nodeText).join(''),
    html: () => (nodes[0] ? nodes[0].children.map(nodeOuterHtml).join('') : null),
    val: () => nodes[0]?.attrs.value ?? '',
    hasClass: (c: string) => Boolean(nodes[0] && (nodes[0].attrs.class ?? '').split(/\s+/).includes(c)),
    first: () => wrap(nodes.slice(0, 1)),
    last: () => wrap(nodes.length ? [nodes[nodes.length - 1]] : []),
    eq: (i: number) => {
      const idx = i < 0 ? nodes.length + i : i;
      return wrap(idx >= 0 && idx < nodes.length ? [nodes[idx]] : []);
    },
    parent: () => wrap([...new Set(nodes.map((n) => n.parent).filter((p): p is MiniNode => Boolean(p && p.type === 'tag')))]),
    children: (q?: string) => {
      const kids = nodes.flatMap((n) => n.children.filter((c) => c.type === 'tag'));
      if (!q) return wrap(kids);
      const simple = parseSimpleSelector(q);
      return wrap(kids.filter((k) => matchesSimple(k, simple)));
    },
    next: () => {
      const out: MiniNode[] = [];
      for (const n of nodes) {
        const sibs = (n.parent?.children ?? []).filter((c) => c.type === 'tag');
        const idx = sibs.indexOf(n);
        if (idx >= 0 && idx + 1 < sibs.length) out.push(sibs[idx + 1]);
      }
      return wrap(out);
    },
    prev: () => {
      const out: MiniNode[] = [];
      for (const n of nodes) {
        const sibs = (n.parent?.children ?? []).filter((c) => c.type === 'tag');
        const idx = sibs.indexOf(n);
        if (idx > 0) out.push(sibs[idx - 1]);
      }
      return wrap(out);
    },
    each: (cb: (i: number, el: MiniNode) => unknown) => {
      for (let i = 0; i < nodes.length; i++) {
        if (cb.call(nodes[i], i, nodes[i]) === false) break;
      }
      return selObj;
    },
    map: (cb: (i: number, el: MiniNode) => unknown) => {
      const mapped: unknown[] = [];
      for (let i = 0; i < nodes.length; i++) {
        const v = cb.call(nodes[i], i, nodes[i]);
        if (v !== undefined && v !== null) mapped.push(v);
      }
      return { get: () => mapped, toArray: () => mapped, length: mapped.length };
    }
  };
  for (let i = 0; i < nodes.length; i++) selObj[i] = nodes[i];
  return selObj;
}

const cheerioShim = {
  load: (html: string) => {
    const root = parseMiniHtml(html);
    const $ = Object.assign(
      (selector: unknown, context?: unknown) => {
        if (typeof selector === 'string') {
          const ctxNodes =
            context && typeof context === 'object' && typeof (context as { toArray?: unknown }).toArray === 'function'
              ? (context as { toArray: () => MiniNode[] }).toArray()
              : context && typeof context === 'object' && 'children' in (context as object)
                ? [context as MiniNode]
                : [root];
          return createCheerioSelection(querySelector(ctxNodes, selector), root);
        }
        if (selector && typeof selector === 'object' && 'children' in (selector as object)) {
          return createCheerioSelection([selector as MiniNode], root);
        }
        return createCheerioSelection([], root);
      },
      {
        html: () => root.children.map(nodeOuterHtml).join(''),
        text: () => nodeText(root),
        root: () => createCheerioSelection([root], root)
      }
    );
    return $;
  }
};

/* ---- Lightweight CryptoJS shim backed by node:crypto (isolated from sandbox) ---- */

class WordArray {
  readonly _buf: Buffer;
  readonly sigBytes: number;
  readonly words: number[];
  constructor(buf: Buffer) {
    this._buf = Buffer.from(buf);
    this.sigBytes = this._buf.length;
    this.words = [];
    for (let i = 0; i < this._buf.length; i += 4) {
      this.words.push(
        ((this._buf[i] ?? 0) << 24) |
        ((this._buf[i + 1] ?? 0) << 16) |
        ((this._buf[i + 2] ?? 0) << 8) |
        (this._buf[i + 3] ?? 0)
      );
    }
  }
  toString(encoder?: { stringify: (wa: WordArray) => string }): string {
    return encoder && typeof encoder.stringify === 'function' ? encoder.stringify(this) : this._buf.toString('hex');
  }
  concat(other: WordArray): WordArray {
    return new WordArray(Buffer.concat([this._buf, other._buf]));
  }
  clone(): WordArray {
    return new WordArray(Buffer.from(this._buf));
  }
}

const enc = {
  Utf8: {
    parse: (s: string) => new WordArray(Buffer.from(String(s ?? ''), 'utf8')),
    stringify: (wa: WordArray) => wa._buf.toString('utf8')
  },
  Hex: {
    parse: (s: string) => new WordArray(Buffer.from(String(s ?? '').replace(/\s+/g, ''), 'hex')),
    stringify: (wa: WordArray) => wa._buf.toString('hex')
  },
  Base64: {
    parse: (s: string) => new WordArray(Buffer.from(String(s ?? ''), 'base64')),
    stringify: (wa: WordArray) => wa._buf.toString('base64')
  },
  Latin1: {
    parse: (s: string) => new WordArray(Buffer.from(String(s ?? ''), 'latin1')),
    stringify: (wa: WordArray) => wa._buf.toString('latin1')
  }
};

function toBuf(v: unknown): Buffer {
  if (v instanceof WordArray) return v._buf;
  if (Buffer.isBuffer(v)) return v;
  return Buffer.from(String(v ?? ''), 'utf8');
}

function evpBytesToKey(pass: Buffer, salt: Buffer, keyLen: number, ivLen: number): { key: Buffer; iv: Buffer } {
  const chunks: Buffer[] = [];
  let prev: Buffer = Buffer.alloc(0);
  let total = 0;
  while (total < keyLen + ivLen) {
    prev = crypto.createHash('md5').update(Buffer.concat([prev, pass, salt])).digest();
    chunks.push(prev);
    total += prev.length;
  }
  const all = Buffer.concat(chunks);
  return { key: all.subarray(0, keyLen), iv: all.subarray(keyLen, keyLen + ivLen) };
}

function resolveAesAlgo(keyLen: number, modeName: string): string {
  const bits = keyLen <= 16 ? 128 : keyLen <= 24 ? 192 : 256;
  const m = modeName.toLowerCase();
  if (m === 'ecb' || m === 'cfb' || m === 'ofb' || m === 'ctr') return `aes-${bits}-${m}`;
  return `aes-${bits}-cbc`;
}

const cryptoJsShim = {
  enc,
  mode: { CBC: 'cbc', ECB: 'ecb', CFB: 'cfb', OFB: 'ofb', CTR: 'ctr' },
  pad: { Pkcs7: 'pkcs7', ZeroPadding: 'zero', NoPadding: 'none' },
  lib: { WordArray: { create: (arr?: number[]) => new WordArray(Buffer.from(arr ?? [])) } },
  MD5: (m: unknown) => new WordArray(crypto.createHash('md5').update(toBuf(m)).digest()),
  SHA1: (m: unknown) => new WordArray(crypto.createHash('sha1').update(toBuf(m)).digest()),
  SHA256: (m: unknown) => new WordArray(crypto.createHash('sha256').update(toBuf(m)).digest()),
  SHA512: (m: unknown) => new WordArray(crypto.createHash('sha512').update(toBuf(m)).digest()),
  HmacMD5: (m: unknown, k: unknown) => new WordArray(crypto.createHmac('md5', toBuf(k)).update(toBuf(m)).digest()),
  HmacSHA1: (m: unknown, k: unknown) => new WordArray(crypto.createHmac('sha1', toBuf(k)).update(toBuf(m)).digest()),
  HmacSHA256: (m: unknown, k: unknown) => new WordArray(crypto.createHmac('sha256', toBuf(k)).update(toBuf(m)).digest()),
  HmacSHA512: (m: unknown, k: unknown) => new WordArray(crypto.createHmac('sha512', toBuf(k)).update(toBuf(m)).digest()),
  PBKDF2: (pass: unknown, salt: unknown, cfg?: { keySize?: number; iterations?: number }) => {
    const keyBytes = (cfg?.keySize ?? 4) * 4;
    const iter = Math.min(100_000, Math.max(1, cfg?.iterations ?? 1));
    return new WordArray(crypto.pbkdf2Sync(toBuf(pass), toBuf(salt), iter, keyBytes, 'sha1'));
  },
  AES: {
    encrypt: (message: unknown, keyOrPass: unknown, cfg?: { iv?: WordArray; mode?: string; padding?: string }) => {
      const plain = toBuf(message);
      const modeName = typeof cfg?.mode === 'string' ? cfg.mode : 'cbc';
      if (typeof keyOrPass === 'string') {
        const salt = crypto.randomBytes(8);
        const { key, iv } = evpBytesToKey(Buffer.from(keyOrPass, 'utf8'), salt, 32, 16);
        const cipher = crypto.createCipheriv('aes-256-cbc', key, iv);
        const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
        const openssl = Buffer.concat([Buffer.from('Salted__'), salt, ct]);
        const ctWa = new WordArray(ct);
        return {
          ciphertext: ctWa,
          salt: new WordArray(salt),
          key: new WordArray(key),
          iv: new WordArray(iv),
          toString: (fmt?: { stringify: (wa: WordArray) => string }) => (fmt ? fmt.stringify(ctWa) : openssl.toString('base64'))
        };
      }
      const keyBuf = toBuf(keyOrPass);
      const algo = resolveAesAlgo(keyBuf.length, modeName);
      const ivBuf = modeName === 'ecb' ? null : (cfg?.iv ? toBuf(cfg.iv) : Buffer.alloc(16));
      const cipher = crypto.createCipheriv(algo, keyBuf, ivBuf);
      if (cfg?.padding === 'none') cipher.setAutoPadding(false);
      const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
      const ctWa = new WordArray(ct);
      return {
        ciphertext: ctWa,
        toString: (fmt?: { stringify: (wa: WordArray) => string }) => (fmt ? fmt.stringify(ctWa) : ct.toString('base64'))
      };
    },
    decrypt: (input: unknown, keyOrPass: unknown, cfg?: { iv?: WordArray; mode?: string; padding?: string }) => {
      const modeName = typeof cfg?.mode === 'string' ? cfg.mode : 'cbc';
      const rawBuf =
        typeof input === 'string'
          ? Buffer.from(input, 'base64')
          : input && typeof input === 'object' && 'ciphertext' in (input as object)
            ? toBuf((input as { ciphertext: unknown }).ciphertext)
            : toBuf(input);
      if (typeof keyOrPass === 'string') {
        if (rawBuf.length > 16 && rawBuf.subarray(0, 8).toString('utf8') === 'Salted__') {
          const salt = rawBuf.subarray(8, 16);
          const ct = rawBuf.subarray(16);
          const { key, iv } = evpBytesToKey(Buffer.from(keyOrPass, 'utf8'), salt, 32, 16);
          const decipher = crypto.createDecipheriv('aes-256-cbc', key, iv);
          return new WordArray(Buffer.concat([decipher.update(ct), decipher.final()]));
        }
      }
      const keyBuf = toBuf(keyOrPass);
      const algo = resolveAesAlgo(keyBuf.length, modeName);
      const ivBuf = modeName === 'ecb' ? null : (cfg?.iv ? toBuf(cfg.iv) : Buffer.alloc(16));
      const decipher = crypto.createDecipheriv(algo, keyBuf, ivBuf);
      if (cfg?.padding === 'none' || cfg?.padding === 'zero') decipher.setAutoPadding(false);
      let out = Buffer.concat([decipher.update(rawBuf), decipher.final()]);
      if (cfg?.padding === 'zero') {
        let end = out.length;
        while (end > 0 && out[end - 1] === 0) end--;
        out = out.subarray(0, end);
      }
      return new WordArray(out);
    }
  }
};

function preprocessPluginCode(code: string): string {
  // Rewrite basic ESM imports/exports found in some community Nuvio plugins so they execute cleanly inside CJS vm.
  return code
    .replace(/^\s*import\s+\*\s+as\s+([A-Za-z_$][\w$]*)\s+from\s+['"]([^'"]+)['"]\s*;?/gm, 'const $1 = require("$2");')
    .replace(/^\s*import\s+([A-Za-z_$][\w$]*)\s+from\s+['"]([^'"]+)['"]\s*;?/gm, 'const $1 = require("$2");')
    .replace(/^\s*import\s+\{([^}]+)\}\s+from\s+['"]([^'"]+)['"]\s*;?/gm, 'const {$1} = require("$2");')
    .replace(/^\s*export\s+default\s+async\s+function\s+([A-Za-z_$][\w$]*)/gm, 'async function $1')
    .replace(/^\s*export\s+default\s+function\s+([A-Za-z_$][\w$]*)/gm, 'function $1')
    .replace(/^\s*export\s+default\s+/gm, 'module.exports = ')
    .replace(/^\s*export\s+(async\s+function|function|const|let|var)\s+/gm, '$1 ');
}

function runInHardenedVm(
  payload: WorkerPayload,
  axiosInstance: ReturnType<typeof createAxiosInstance>
): Promise<unknown> {
  // Create a null-prototype sandbox so no outer-realm Object.prototype / Function constructor leaks onto `this`.
  const sandbox = Object.create(null) as Record<string, unknown>;
  const ctx = vm.createContext(sandbox, {
    name: 'nuvio-plugin-sandbox',
    codeGeneration: { strings: false, wasm: false }
  });

  // Host-side RPC callbacks only exposed to a single bootstrap IIFE closure — NEVER reachable by plugin code directly.
  const hostOps = Object.freeze({
    fetchJson: async (url: string, initJson: string): Promise<string> => {
      const init = initJson ? (JSON.parse(initJson) as { method?: string; headers?: Record<string, string>; body?: string; timeout?: number }) : undefined;
      const res = await hostFetchRaw(url, {
        method: init?.method,
        headers: init?.headers,
        body: init?.body,
        timeoutMs: typeof init?.timeout === 'number' ? init.timeout : undefined
      });
      return JSON.stringify(res);
    },
    axiosJson: async (argsJson: string): Promise<string> => {
      const args = JSON.parse(argsJson) as { method?: string; url?: string; data?: unknown; cfg?: Record<string, unknown> };
      const cfg = { ...(args.cfg ?? {}), ...(args.url ? { url: args.url } : {}), ...(args.method ? { method: args.method } : {}), ...(args.data !== undefined ? { data: args.data } : {}) };
      const r = await axiosInstance.request(cfg);
      return JSON.stringify({ status: r.status, statusText: r.statusText, headers: r.headers, data: r.data });
    },
    cryptoHash: (algo: string, msgB64: string, keyB64?: string): string => {
      const msg = Buffer.from(msgB64, 'base64');
      if (keyB64 !== undefined) {
        return crypto.createHmac(algo, Buffer.from(keyB64, 'base64')).update(msg).digest('base64');
      }
      return crypto.createHash(algo).update(msg).digest('base64');
    },
    cryptoPbkdf2: (passB64: string, saltB64: string, iter: number, keyBytes: number): string => {
      return crypto.pbkdf2Sync(Buffer.from(passB64, 'base64'), Buffer.from(saltB64, 'base64'), Math.min(100_000, Math.max(1, iter)), Math.min(256, Math.max(1, keyBytes)), 'sha1').toString('base64');
    },
    cryptoAesEncrypt: (plainB64: string, keyOrPassJson: string, cfgJson: string): string => {
      const plain = Buffer.from(plainB64, 'base64');
      const kp = JSON.parse(keyOrPassJson) as { isStr: boolean; val: string };
      const cfg = cfgJson ? (JSON.parse(cfgJson) as { ivB64?: string; mode?: string; padding?: string }) : {};
      const out = cryptoJsShim.AES.encrypt(
        plain,
        kp.isStr ? kp.val : new WordArray(Buffer.from(kp.val, 'base64')),
        {
          ...(cfg.ivB64 ? { iv: new WordArray(Buffer.from(cfg.ivB64, 'base64')) } : {}),
          ...(cfg.mode ? { mode: cfg.mode } : {}),
          ...(cfg.padding ? { padding: cfg.padding } : {})
        }
      );
      return JSON.stringify({ str: out.toString(), ctB64: out.ciphertext._buf.toString('base64') });
    },
    cryptoAesDecrypt: (inputB64: string, keyOrPassJson: string, cfgJson: string): string => {
      const kp = JSON.parse(keyOrPassJson) as { isStr: boolean; val: string };
      const cfg = cfgJson ? (JSON.parse(cfgJson) as { ivB64?: string; mode?: string; padding?: string }) : {};
      const wa = cryptoJsShim.AES.decrypt(
        inputB64,
        kp.isStr ? kp.val : new WordArray(Buffer.from(kp.val, 'base64')),
        {
          ...(cfg.ivB64 ? { iv: new WordArray(Buffer.from(cfg.ivB64, 'base64')) } : {}),
          ...(cfg.mode ? { mode: cfg.mode } : {}),
          ...(cfg.padding ? { padding: cfg.padding } : {})
        }
      );
      return wa._buf.toString('base64');
    },
    cheerioQuery: (html: string, opJson: string): string => {
      const op = JSON.parse(opJson) as { sel?: string; method: string; arg?: string; idx?: number };
      const $ = cheerioShim.load(html);
      const q = op.sel ? $(op.sel) : $.root();
      if (op.method === 'snapshot') {
        const els = (q.toArray as () => MiniNode[])();
        return JSON.stringify(els.map((el) => ({
          tag: el.tag ?? '',
          attrs: el.attrs,
          text: nodeText(el),
          html: el.children.map(nodeOuterHtml).join('')
        })));
      }
      return JSON.stringify([]);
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

  // Bootstrap all globals & require() shims STRICTLY inside the VM realm so every object, function, and Error has VM-realm prototypes (codeGeneration.strings = false).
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
        this.protocol = parsed.protocol;
        this.host = parsed.host;
        this.hostname = parsed.hostname;
        this.port = parsed.port;
        this.pathname = parsed.pathname;
        this.hash = parsed.hash;
        this.origin = parsed.origin;
        this.searchParams = new URLSearchParams(parsed.params);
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
        const raw = await __ops.fetchJson(url, JSON.stringify({ method: init && init.method, headers: hdrs, body, timeout: init && init.timeout }));
        res = JSON.parse(raw);
      } catch (e) {
        throw _err(e);
      }
      const b64 = res.bodyBase64 || '';
      return {
        ok: Boolean(res.ok),
        status: Number(res.status) || 0,
        statusText: String(res.statusText || ''),
        url: String(res.url || url),
        headers: new Headers(res.headers || {}),
        text: async () => __ops.b64ToUtf8(b64),
        json: async () => JSON.parse(__ops.b64ToUtf8(b64))
      };
    }

    function makeAxios(defaults) {
      const defs = defaults || {};
      async function request(urlOrCfg, maybeCfg) {
        const cfg = typeof urlOrCfg === 'string' ? Object.assign({}, maybeCfg || {}, { url: urlOrCfg }) : Object.assign({}, urlOrCfg || {});
        const merged = Object.assign({}, defs, cfg, { headers: Object.assign({}, defs.headers || {}, cfg.headers || {}) });
        try {
          const raw = await __ops.axiosJson(JSON.stringify({ cfg: merged }));
          return JSON.parse(raw);
        } catch (e) {
          throw _err(e);
        }
      }
      const ax = function(a, b) { return request(a, b); };
      ax.request = request;
      ax.get = (u, c) => request(u, Object.assign({}, c || {}, { method: 'GET' }));
      ax.head = (u, c) => request(u, Object.assign({}, c || {}, { method: 'HEAD' }));
      ax.delete = (u, c) => request(u, Object.assign({}, c || {}, { method: 'DELETE' }));
      ax.post = (u, d, c) => request(u, Object.assign({}, c || {}, { method: 'POST', data: d }));
      ax.put = (u, d, c) => request(u, Object.assign({}, c || {}, { method: 'PUT', data: d }));
      ax.patch = (u, d, c) => request(u, Object.assign({}, c || {}, { method: 'PATCH', data: d }));
      ax.create = (next) => makeAxios(Object.assign({}, defs, next || {}, { headers: Object.assign({}, defs.headers || {}, (next && next.headers) || {}) }));
      return ax;
    }
    const axios = makeAxios();

    // VM-realm Cheerio wrapper delegating HTML selector queries via JSON strings
    function makeSelection(items, rootHtml) {
      const wrap = (arr) => makeSelection(arr, rootHtml);
      const sel = {
        length: items.length,
        get(i) { return i === undefined ? items.slice() : items[i < 0 ? items.length + i : i]; },
        toArray() { return items.slice(); },
        find(q) {
          const merged = [];
          for (const it of items) {
            const sub = JSON.parse(__ops.cheerioQuery(it.html || '', JSON.stringify({ sel: String(q), method: 'snapshot' })));
            for (const x of sub) merged.push(x);
          }
          return wrap(merged);
        },
        attr(name) {
          if (!items[0]) return undefined;
          if (!name) return Object.assign({}, items[0].attrs);
          return items[0].attrs[String(name).toLowerCase()];
        },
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
            const found = JSON.parse(__ops.cheerioQuery(base, JSON.stringify({ sel: selector, method: 'snapshot' })));
            return makeSelection(found, src);
          }
          if (selector && typeof selector === 'object' && 'attrs' in selector) return makeSelection([selector], src);
          return makeSelection([], src);
        };
        $.html = () => src;
        return $;
      }
    };

    // VM-realm CryptoJS wrapper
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
      enc,
      mode: { CBC: 'cbc', ECB: 'ecb', CFB: 'cfb', OFB: 'ofb', CTR: 'ctr' },
      pad: { Pkcs7: 'pkcs7', ZeroPadding: 'zero', NoPadding: 'none' },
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
    globalThis.module = module;
    globalThis.exports = module.exports;
    globalThis.require = require;
    globalThis.fetch = fetch;
    globalThis.Headers = Headers;
    globalThis.URL = URL;
    globalThis.URLSearchParams = URLSearchParams;
    globalThis.atob = atob;
    globalThis.btoa = btoa;
    globalThis.console = console;
    globalThis.setTimeout = setTimeout;
    globalThis.clearTimeout = clearTimeout;
    globalThis.cheerio = cheerio;
    globalThis.CryptoJS = CryptoJS;
    globalThis.axios = axios;
    globalThis.self = globalThis;
    globalThis.window = globalThis;
  })`;

  const initFn = vm.runInContext(bootstrapSrc, ctx) as (ops: typeof hostOps) => void;
  initFn(hostOps);

  const wrapped = preprocessPluginCode(payload.code);
  const script = new vm.Script(wrapped, { filename: 'nuvio-plugin.js' });
  script.runInContext(ctx, { timeout: Math.max(500, Math.min(payload.timeoutMs, 10_000)) });

  // Invoke getStreams strictly inside the VM realm with VM-realm JSON arguments and return a JSON string across the boundary.
  const argsJson = JSON.stringify([
    payload.tmdbId,
    payload.mediaType,
    payload.season ?? null,
    payload.episode ?? null,
    payload.userConfig ?? {}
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
    const args = JSON.parse(argsStr);
    const res = await Promise.resolve(fn.apply(null, args));
    const list = Array.isArray(res) ? res : (res && typeof res === 'object' && Array.isArray(res.streams) ? res.streams : []);
    return JSON.stringify(list.slice(0, 48));
  })`, ctx) as (a: string) => Promise<string>;

  return invokeFn(argsJson).then((jsonStr) => JSON.parse(jsonStr));
}

async function run(): Promise<void> {
  const payload = workerData as WorkerPayload;
  const axiosInstance = createAxiosInstance();
  const safeStreams = await runInHardenedVm(payload, axiosInstance);
  port!.postMessage({ type: 'done', streams: Array.isArray(safeStreams) ? safeStreams : [] });
}

run().catch((err) => {
  port!.postMessage({ type: 'error', error: err instanceof Error ? err.message : String(err) });
});
