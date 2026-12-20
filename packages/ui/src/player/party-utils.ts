/**
 * Pure, ES2017-safe Watch Party helpers shared by api.ts, party-relay.ts, and PlayerOverlays.tsx.
 * Must stay dependency-free so party-engine.js stays standalone on Smart TVs.
 */

const MAX_PARTY_HEADERS = 8;
const MAX_PARTY_HEADER_VAL_LEN = 1024;
const LOCAL_MEDIA_STREAM_RE = /^\/api\/local\/stream\/[0-9a-f]+$/i;
const DOWNLOAD_STREAM_RE = /^\/api\/downloads\//i;
const BAD_SCHEME_RE = /^(?:javascript|file|data|blob|vbscript):/i;
const CTRL_RE = /[\x00-\x1f\x7f]/;
const SAFE_HEADER_KEY_RE = /^[a-z0-9!#$%&'*+\-.^_`|~]{1,64}$/;
const BLOCKED_PARTY_HEADERS: Record<string, true> = {
  host: true,
  'content-length': true,
  'transfer-encoding': true,
  connection: true,
  upgrade: true,
  te: true,
  'keep-alive': true,
  cookie: true,
  authorization: true,
  'proxy-authorization': true
};

export interface UnwrappedPartyUrlOk {
  ok: true;
  url: string;
  headers?: Record<string, string>;
  localOnly: boolean;
}

export interface UnwrappedPartyUrlErr {
  ok: false;
  error: string;
}

export type UnwrappedPartyUrlResult = UnwrappedPartyUrlOk | UnwrappedPartyUrlErr;

export function normalizePartyCode(raw: unknown): string {
  return String(raw ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12);
}

export function sanitizePartyHeaders(raw?: Record<string, string>): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  let count = 0;
  const keys = Object.keys(raw);
  for (let i = 0; i < keys.length; i++) {
    if (count >= MAX_PARTY_HEADERS) break;
    const rawKey = keys[i];
    const key = rawKey.trim().toLowerCase();
    const rawVal = raw[rawKey];
    if (typeof rawVal !== 'string') continue;
    if (!key || !SAFE_HEADER_KEY_RE.test(key) || BLOCKED_PARTY_HEADERS[key] || CTRL_RE.test(key)) continue;
    const val = rawVal.trim();
    if (!val || CTRL_RE.test(val) || val.length > MAX_PARTY_HEADER_VAL_LEN) continue;
    out[key] = val;
    count += 1;
  }
  return count > 0 ? out : undefined;
}

function isLoopbackHost(rawHost: string): boolean {
  let h = (rawHost || '').trim().toLowerCase();
  if (h.charAt(0) === '[' && h.charAt(h.length - 1) === ']') h = h.slice(1, -1);
  if (h === 'localhost' || h === '::1' || h === '0.0.0.0' || h === '0' || h === '::') return true;
  if (h.indexOf('127.') === 0) return true;
  if (h.indexOf('::ffff:127.') === 0) return true;
  if (h.slice(-10) === '.localhost') return true;
  return false;
}

function parseHttpUrl(raw: string): URL | null {
  try {
    const u = new URL(raw);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (!u.hostname) return null;
    return u;
  } catch {
    return null;
  }
}

export function unwrapShareablePartyUrl(rawUrl: string, headers?: Record<string, string>): UnwrappedPartyUrlResult {
  const clean = String(rawUrl ?? '').trim();
  if (!clean || clean.length > 2048 || CTRL_RE.test(clean)) {
    return { ok: false, error: 'Watch Party needs a valid http(s):// stream URL.' };
  }
  if (BAD_SCHEME_RE.test(clean)) {
    return { ok: false, error: 'Watch Party needs a network or server-indexed Local Media stream.' };
  }

  // Relative internal routes
  if (clean.charAt(0) === '/') {
    if (DOWNLOAD_STREAM_RE.test(clean)) {
      return { ok: false, error: 'Offline downloads cannot be shared in a Watch Party — play the network stream or server Local Media instead.' };
    }
    if (LOCAL_MEDIA_STREAM_RE.test(clean.split('?')[0])) {
      return { ok: true, url: clean.split('?')[0], localOnly: true };
    }
    if (clean.indexOf('/api/proxy?') === 0) {
      return unwrapProxyQuery(clean.slice('/api/proxy?'.length), headers);
    }
    return { ok: false, error: 'This local stream route cannot be shared in a Watch Party.' };
  }

  const parsed = parseHttpUrl(clean);
  if (!parsed) {
    return { ok: false, error: 'Watch Party needs a valid http(s):// stream URL.' };
  }

  const pathOnly = parsed.pathname || '';
  if (DOWNLOAD_STREAM_RE.test(pathOnly)) {
    return { ok: false, error: 'Offline downloads cannot be shared in a Watch Party — play the network stream or server Local Media instead.' };
  }
  if (LOCAL_MEDIA_STREAM_RE.test(pathOnly)) {
    return { ok: true, url: pathOnly, localOnly: true };
  }
  if (pathOnly === '/api/proxy' && parsed.search.length > 1) {
    return unwrapProxyQuery(parsed.search.slice(1), headers);
  }
  if (isLoopbackHost(parsed.hostname)) {
    return { ok: false, error: 'Localhost streams cannot be shared with other devices in a Watch Party.' };
  }

  const safeHeaders = sanitizePartyHeaders(headers);
  return { ok: true, url: clean, ...(safeHeaders ? { headers: safeHeaders } : {}), localOnly: false };
}

function unwrapProxyQuery(rawQuery: string, baseHeaders?: Record<string, string>): UnwrappedPartyUrlResult {
  const qs = new URLSearchParams(rawQuery);
  const innerRaw = (qs.get('url') || '').trim();
  if (!innerRaw || innerRaw.length > 2048 || CTRL_RE.test(innerRaw) || BAD_SCHEME_RE.test(innerRaw)) {
    return { ok: false, error: 'Could not extract a shareable stream URL from the proxy link.' };
  }
  const innerParsed = parseHttpUrl(innerRaw);
  if (!innerParsed) {
    return { ok: false, error: 'Could not extract a shareable http(s):// stream URL from the proxy link.' };
  }
  if (isLoopbackHost(innerParsed.hostname)) {
    return { ok: false, error: 'Localhost streams cannot be shared with other devices in a Watch Party.' };
  }
  const merged: Record<string, string> = {};
  if (baseHeaders && typeof baseHeaders === 'object' && !Array.isArray(baseHeaders)) {
    const keys = Object.keys(baseHeaders);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (typeof baseHeaders[k] === 'string') merged[k] = baseHeaders[k];
    }
  }
  // Recover safe upstream headers only (NEVER ck or pin)
  const ref = qs.get('ref');
  const ua = qs.get('ua');
  const origin = qs.get('origin');
  if (ref) merged.referer = ref;
  if (ua) merged['user-agent'] = ua;
  if (origin) merged.origin = origin;
  const safeHeaders = sanitizePartyHeaders(merged);
  return { ok: true, url: innerRaw, ...(safeHeaders ? { headers: safeHeaders } : {}), localOnly: false };
}

export function extractLocalSeekTime(detail: unknown): number | null {
  let n = NaN;
  if (typeof detail === 'number') {
    n = detail;
  } else if (detail && typeof detail === 'object') {
    n = Number((detail as { time?: unknown }).time);
  }
  return typeof n === 'number' && isFinite(n) && n >= 0 ? n : null;
}
