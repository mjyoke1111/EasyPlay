/* eslint-disable */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const core = require('@easyplay/core');

function loadServerConstants() {
  const candidates = ['@easyplay/server/dist/src/engine/constants.js'];
  if (process.resourcesPath) {
    candidates.push(
      path.join(process.resourcesPath, 'server', 'src', 'engine', 'constants.js'),
      path.join(process.resourcesPath, 'server', 'dist', 'src', 'engine', 'constants.js')
    );
  }
  for (const p of candidates) {
    try { return require(p); } catch {}
  }
  return {};
}

const serverConst = loadServerConstants();

const HTTP_RE = serverConst.HTTP_RE || /^https?:\/\//i;
const SITE_PARTITION = 'persist:easysites';
const SITE_UA = core.DESKTOP_UA;
const BACK_JS = "window.__epHandleBack ? window.__epHandleBack() : window.dispatchEvent(new CustomEvent('easyplay:back'))";
const CHALLENGE_PROBE_JS = serverConst.CHALLENGE_PROBE_JS ||
  "(() => { try { return { title: document.title || '', text: (document.body?.innerText || '').slice(0, 1200), form: !!document.querySelector('#challenge-form') }; } catch { return null; } })()";
const DEAD_PAGE_PROBE_JS = serverConst.DEAD_PAGE_PROBE_JS ||
  "(() => { try { return { text: (document.body?.innerText || '').slice(0, 3000), video: !!document.querySelector('video') }; } catch { return { text: '', video: false }; } })()";
const CHALLENGE_RE = serverConst.CHALLENGE_RE || /just a moment|attention required|verify you are human|checking your browser|cf-challenge/i;
const DEAD_PAGE_RE = serverConst.DEAD_PAGE_RE || /title (is )?not available|not available|no results|nothing (was )?found|couldn'?t find|could not find/i;
const LW_RT_BLOCK = new Set([...(serverConst.LIGHT_BLOCK_RT || ['font', 'ping']), 'cspReport', 'webSocket']);
const LW_EXT_RE = serverConst.LIGHT_ASSET_RE || /\.(woff2?|ttf|otf|eot|ico|svg|map)(\?|$)/i;
const LW_TRACKER_RE = serverConst.LIGHT_TRACKER_RE ||
  /(?:cloudflareinsights\.com|hotjar\.com|clarity\.ms|intercom\.io|disqus\.com|sentry\.io|crisp\.chat|facebook\.net|google-analytics\.com|googletagmanager\.com|doubleclick\.net|segment\.io|mixpanel\.com|amplitude\.com|bugsnag\.com|datadoghq\.com|tawk\.to|zendesk\.com)/i;
const LW_SEG_RE = serverConst.LIGHT_SEG_RE || /\.(ts|m4s|m4a|aac)(\?|#|$)/i;
const LW_MEDIA_EXT_RE = serverConst.LIGHT_KEEP_RE || /\.(m3u8|mpd|mp4|png)(\?|#|$)/i;
const VIDEO_EXT_RE = serverConst.MEDIA_EXT_RE || /\.(mp4|mkv|webm)$/;
const VIDEO_CT_RE = serverConst.VIDEO_CT_RE || /^video\/(mp4|webm|x-matroska)/;

const DEEP_LINK_ALLOWED_ROUTES = new Set([
  '', 'home', 'title', 'movie', 'series', 'anime', 'play', 'watch', 'search',
  'iptv', 'sports', 'downloads', 'settings', 'pair', 'stremio', 'library',
  'mylist', 'continue', 'open', 'import', 'local', 'multiview', 'party', 'perf'
]);

const LOCAL_MEDIA_EXTS = new Set([
  ...core.LOCAL_MEDIA_EXTS,
  '.m3u', '.m3u8', '.srt', '.vtt', '.ass', '.ssa'
]);

const LOCAL_DIALOG_FILTERS = [
  { name: 'Media, Playlists & Subtitles', extensions: ['mp4', 'mkv', 'webm', 'mov', 'avi', 'ts', 'm4v', 'm3u', 'm3u8', 'srt', 'vtt', 'ass', 'ssa'] },
  { name: 'Video Files', extensions: ['mp4', 'mkv', 'webm', 'mov', 'avi', 'ts', 'm4v'] },
  { name: 'Playlists', extensions: ['m3u', 'm3u8'] },
  { name: 'Subtitles', extensions: ['srt', 'vtt', 'ass', 'ssa'] },
  { name: 'All Files', extensions: ['*'] }
];

const HAS_CTRL_OR_NUL_RE = /[\u0000-\u001f\u007f]/;
const HAS_TRAVERSAL_SEG_RE = /(?:^|[\\/])\.\.(?:$|[\\/])/;
const SITE_ALLOWED_PROTOCOLS = new Set(['http:', 'https:', 'ws:', 'wss:']);
const MAX_SITE_IPC_BYTES = 262_144;
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const VALID_CHOICE_KINDS = new Set(['s', 'q', 'a']);
const MAIN_ALLOWED_PERMISSIONS = new Set(['fullscreen', 'mediaKeySystem', 'clipboard-sanitized-write', 'media']);
const SCRIPT_HASH_RE = /^sha(?:256|384|512)-[A-Za-z0-9+/=]{32,128}$/;
const DESKTOP_IP_POLICY = Object.freeze({
  allowPrivate: true,
  blockAllNat64: false,
  blockMulticast: false,
  blockSiteLocal: false,
  blockEc2Imds: true
});

const isEnvTruthy = (v) => /^(1|true|yes)$/i.test(String(v || '').trim());
const isSmokeMode = (env = process.env, argv = process.argv) => (
  isEnvTruthy(env?.EASYPLAY_SMOKE) || (Array.isArray(argv) && argv.includes('--smoke'))
);
const firstExisting = (paths) => paths.find((p) => { try { return Boolean(p) && fs.existsSync(p); } catch { return false; } });
const safeOrigin = (raw) => { try { return raw && HTTP_RE.test(String(raw)) ? new URL(String(raw)).origin : ''; } catch { return ''; } };
const safeHost = (raw) => { try { return raw && HTTP_RE.test(String(raw)) ? new URL(String(raw)).hostname.replace(/^www\./i, '').toLowerCase() : ''; } catch { return ''; } };

function isLoopbackOrMetadataHost(host) {
  if (typeof host !== 'string') return false;
  const trimmed = host.trim();
  if (!trimmed) return false;
  return Boolean(core.classifyHostname(trimmed, DESKTOP_IP_POLICY));
}

function parseAllowedSiteUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 4096 || HAS_CTRL_OR_NUL_RE.test(trimmed)) return null;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (!SITE_ALLOWED_PROTOCOLS.has(parsed.protocol)) return null;
  if (parsed.username || parsed.password) return null;
  if (isLoopbackOrMetadataHost(parsed.hostname)) return null;
  return parsed;
}

function isBlockedSiteRequestUrl(rawUrl) {
  return !parseAllowedSiteUrl(rawUrl);
}

// Bounded cache of parsed expected origins (serverOrigin / page origins are checked per request).
const ORIGIN_CACHE_MAX = 64;
const expectedOriginCache = new Map();
function parseExpectedOrigin(rawOrigin) {
  let origin = expectedOriginCache.get(rawOrigin);
  if (origin !== undefined) return origin;
  try {
    const exp = new URL(rawOrigin);
    origin = exp.protocol === 'http:' || exp.protocol === 'https:' ? exp.origin : '';
  } catch { origin = ''; }
  if (expectedOriginCache.size >= ORIGIN_CACHE_MAX) expectedOriginCache.delete(expectedOriginCache.keys().next().value);
  expectedOriginCache.set(rawOrigin, origin);
  return origin;
}

function isSameOriginUrl(rawUrl, expectedOrigin) {
  if (typeof rawUrl !== 'string' || typeof expectedOrigin !== 'string') return false;
  const s = rawUrl.trim();
  const expRaw = expectedOrigin.trim();
  if (!s || !expRaw || HAS_CTRL_OR_NUL_RE.test(s) || HAS_CTRL_OR_NUL_RE.test(expRaw)) return false;
  const expected = parseExpectedOrigin(expRaw);
  if (!expected) return false;
  try {
    const u = new URL(s);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    return u.origin === expected && !u.username && !u.password;
  } catch {
    return false;
  }
}

function isAllowedNav(rawUrl, expectedOrigin) {
  if (typeof rawUrl !== 'string') return false;
  const s = rawUrl.trim();
  if (s === 'about:blank') return true;
  if (!s) return false;
  return isSameOriginUrl(s, expectedOrigin);
}

function isSafeHttpUrl(rawUrl, expectedOrigin) {
  if (typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 4096 || HAS_CTRL_OR_NUL_RE.test(trimmed)) return false;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (isLoopbackOrMetadataHost(parsed.hostname)) return false;
  if (expectedOrigin && typeof expectedOrigin === 'string') {
    const expRaw = expectedOrigin.trim();
    if (expRaw && !HAS_CTRL_OR_NUL_RE.test(expRaw) && !parsed.username && !parsed.password && parsed.origin === parseExpectedOrigin(expRaw)) return false;
  }
  return true;
}

function isSafeExternalOpenUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 4096 || HAS_CTRL_OR_NUL_RE.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

function extractInlineScriptHashes(uiDir) {
  if (!uiDir || typeof uiDir !== 'string') return [];
  try {
    const html = fs.readFileSync(path.join(uiDir, 'index.html'), 'utf8');
    const hashes = [];
    const re = /<script(?![^>]*\bsrc\s*=)[^>]*>([\s\S]*?)<\/script>/gi;
    let match;
    while ((match = re.exec(html)) !== null && hashes.length < 4) {
      const body = match[1];
      if (!body || !body.trim()) continue;
      hashes.push(`sha256-${crypto.createHash('sha256').update(body, 'utf8').digest('base64')}`);
    }
    return hashes;
  } catch {
    return [];
  }
}

function buildMainWindowCsp(expectedOrigin, { scriptHashes = [] } = {}) {
  let origin = '';
  let wsOrigin = '';
  try {
    const parsed = new URL(String(expectedOrigin || ''));
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      origin = parsed.origin;
      wsOrigin = `${parsed.protocol === 'https:' ? 'wss:' : 'ws:'}//${parsed.host}`;
    }
  } catch {}
  const validHashes = Array.isArray(scriptHashes)
    ? scriptHashes.filter((h) => typeof h === 'string' && SCRIPT_HASH_RE.test(h)).map((h) => `'${h}'`)
    : [];
  const selfOrigin = origin ? `'self' ${origin}` : "'self'";
  const scriptSrc = [selfOrigin, ...validHashes].join(' ');
  const connectSrc = [selfOrigin, wsOrigin, 'blob:', 'data:', 'https:', 'http:', 'ws:', 'wss:'].filter(Boolean).join(' ');
  return [
    `default-src ${selfOrigin}`,
    `script-src ${scriptSrc}`,
    `style-src ${selfOrigin} 'unsafe-inline'`,
    `img-src ${selfOrigin} data: blob: https: http:`,
    `media-src ${selfOrigin} blob: data: https: http:`,
    `font-src ${selfOrigin} data:`,
    `connect-src ${connectSrc}`,
    `worker-src ${selfOrigin} blob:`,
    `child-src ${selfOrigin} blob:`,
    "object-src 'none'",
    "base-uri 'self'",
    "frame-ancestors 'none'",
    `form-action ${selfOrigin}`
  ].join('; ');
}

function isAllowedMainPermission(permission, requestingUrl, expectedOrigin) {
  if (!MAIN_ALLOWED_PERMISSIONS.has(permission)) return false;
  if (!expectedOrigin) return false;
  return isSameOriginUrl(requestingUrl, expectedOrigin);
}

function resolveMediaAccessKinds(details) {
  const raw = Array.isArray(details?.mediaTypes) ? details.mediaTypes : [];
  if (!raw.length) return ['microphone', 'camera'];
  const normalized = new Set(raw.map((t) => String(t || '').toLowerCase()));
  const kinds = [];
  if (normalized.has('audio') || normalized.has('microphone')) kinds.push('microphone');
  if (normalized.has('video') || normalized.has('camera')) kinds.push('camera');
  return kinds;
}

function resolveElectronOption(opts, key) {
  if (opts && opts[key] !== undefined) return opts[key] || undefined;
  if (!process.versions?.electron) return undefined;
  try {
    return require('electron')?.[key];
  } catch {
    return undefined;
  }
}

function pickDisplayCaptureSource(sources) {
  const list = Array.isArray(sources) ? sources : [];
  return list.find((s) => s && (s.type === 'screen' || (typeof s.id === 'string' && s.id.startsWith('screen:')))) || list[0] || null;
}

function attachMainSessionHandlers(ses, expectedOrigin, opts = {}) {
  if (!ses || typeof ses !== 'object') return;
  const csp = buildMainWindowCsp(expectedOrigin, opts);
  const desktopCapturer = resolveElectronOption(opts, 'desktopCapturer');
  const systemPreferences = resolveElectronOption(opts, 'systemPreferences');
  let originPattern = '';
  try {
    const u = new URL(String(expectedOrigin || ''));
    if (u.protocol === 'http:' || u.protocol === 'https:') originPattern = `${u.origin}/*`;
  } catch {}

  if (typeof ses.setPermissionRequestHandler === 'function') {
    try {
      ses.setPermissionRequestHandler((wc, permission, callback, details) => {
        const reply = typeof callback === 'function' ? callback : () => {};
        const reqUrl = (details && typeof details.requestingUrl === 'string' && details.requestingUrl) ||
          (wc && typeof wc.getURL === 'function' ? wc.getURL() : '');
        const allowed = isAllowedMainPermission(permission, reqUrl, expectedOrigin);
        if (!allowed) {
          reply(false);
          return;
        }
        if (
          permission === 'media' &&
          process.platform === 'darwin' &&
          systemPreferences &&
          typeof systemPreferences.askForMediaAccess === 'function'
        ) {
          const kinds = resolveMediaAccessKinds(details);
          if (kinds.length > 0) {
            Promise.all(
              kinds.map((kind) => {
                try {
                  return Promise.resolve(systemPreferences.askForMediaAccess(kind)).then(Boolean).catch(() => false);
                } catch {
                  return Promise.resolve(false);
                }
              })
            ).then((results) => reply(results.some(Boolean)));
            return;
          }
        }
        reply(true);
      });
    } catch {}
  }

  if (typeof ses.setPermissionCheckHandler === 'function') {
    try {
      ses.setPermissionCheckHandler((wc, permission, requestingOrigin) => {
        const reqUrl = (typeof requestingOrigin === 'string' && requestingOrigin) ||
          (wc && typeof wc.getURL === 'function' ? wc.getURL() : '');
        return isAllowedMainPermission(permission, reqUrl, expectedOrigin);
      });
    } catch {}
  }

  if (typeof ses.setDisplayMediaRequestHandler === 'function') {
    try {
      const darwinMajor = process.platform === 'darwin'
        ? Number.parseInt(String(os.release() || '').split('.')[0], 10)
        : 0;
      const displayHandler = async (request, callback) => {
        const reply = typeof callback === 'function' ? callback : () => {};
        try {
          const frameUrl = request && request.frame && typeof request.frame.url === 'string' ? request.frame.url : '';
          if (!isSameOriginUrl(frameUrl, expectedOrigin) || !desktopCapturer || typeof desktopCapturer.getSources !== 'function') {
            reply({});
            return;
          }
          const sources = await desktopCapturer.getSources({ types: ['screen', 'window'], thumbnailSize: { width: 0, height: 0 } });
          const src = pickDisplayCaptureSource(sources);
          reply(src ? { video: src } : {});
        } catch {
          reply({});
        }
      };
      if (darwinMajor >= 24) ses.setDisplayMediaRequestHandler(displayHandler, { useSystemPicker: true });
      else ses.setDisplayMediaRequestHandler(displayHandler);
    } catch {}
  }

  if (originPattern && ses.webRequest && typeof ses.webRequest.onHeadersReceived === 'function') {
    try {
      ses.webRequest.onHeadersReceived({ urls: [originPattern] }, (details, callback) => {
        if (!details || !isSameOriginUrl(details.url, expectedOrigin)) {
          return callback({ cancel: false });
        }
        if (typeof details.url === 'string' && (details.url.includes('/api/proxy') || details.url.includes('/api/local/'))) {
          return callback({ cancel: false });
        }
        const headers = {};
        for (const [k, v] of Object.entries(details.responseHeaders ?? {})) {
          if (k.toLowerCase() !== 'content-security-policy') headers[k] = v;
        }
        headers['Content-Security-Policy'] = [csp];
        callback({ responseHeaders: headers });
      });
    } catch {}
  }
}

function sanitizeSiteValue(value, state, depth) {
  if (state.exceeded || depth > 8) { state.exceeded = true; return undefined; }
  if (value === null || value === undefined) { state.bytes += 4; return value; }
  const t = typeof value;
  if (t === 'boolean') { state.bytes += 5; return value; }
  if (t === 'number') { state.bytes += 16; return Number.isFinite(value) ? value : 0; }
  if (t === 'string') {
    state.bytes += Buffer.byteLength(value, 'utf8') + 2;
    if (state.bytes > state.maxBytes) { state.exceeded = true; return undefined; }
    return value;
  }
  if (t !== 'object' || state.seen.has(value)) {
    if (t === 'object') state.exceeded = true;
    return undefined;
  }
  state.seen.add(value);
  if (Array.isArray(value)) {
    const out = [];
    state.bytes += 2;
    for (let i = 0; i < value.length; i++) {
      if (state.bytes > state.maxBytes) { state.exceeded = true; state.seen.delete(value); return undefined; }
      const clean = sanitizeSiteValue(value[i], state, depth + 1);
      if (state.exceeded) { state.seen.delete(value); return undefined; }
      out.push(clean);
    }
    state.seen.delete(value);
    return out;
  }
  const out = {};
  state.bytes += 2;
  for (const k of Object.keys(value)) {
    if (DANGEROUS_KEYS.has(k)) continue;
    state.bytes += Buffer.byteLength(k, 'utf8') + 4;
    if (state.bytes > state.maxBytes) { state.exceeded = true; state.seen.delete(value); return undefined; }
    const clean = sanitizeSiteValue(value[k], state, depth + 1);
    if (state.exceeded) { state.seen.delete(value); return undefined; }
    if (clean !== undefined) out[k] = clean;
  }
  state.seen.delete(value);
  return out;
}

function sanitizeSitePayload(msg, maxBytes = MAX_SITE_IPC_BYTES) {
  if (msg === undefined || msg === null) return { ok: true, value: msg };
  const cap = Number.isFinite(Number(maxBytes)) && Number(maxBytes) > 0 ? Math.floor(Number(maxBytes)) : MAX_SITE_IPC_BYTES;
  const state = { bytes: 0, maxBytes: cap, exceeded: false, seen: new Set() };
  const value = sanitizeSiteValue(msg, state, 0);
  return state.exceeded ? { ok: false, value: null } : { ok: true, value };
}

function safeJsonParse(raw, maxBytes = MAX_SITE_IPC_BYTES) {
  if (typeof raw !== 'string') return { ok: false, value: null };
  const cap = Number.isFinite(Number(maxBytes)) && Number(maxBytes) > 0 ? Math.floor(Number(maxBytes)) : MAX_SITE_IPC_BYTES;
  if (Buffer.byteLength(raw, 'utf8') > cap) return { ok: false, value: null };
  try {
    const parsed = JSON.parse(raw, (key, val) => (DANGEROUS_KEYS.has(key) ? undefined : val));
    return sanitizeSitePayload(parsed, cap);
  } catch {
    return { ok: false, value: null };
  }
}

const safeJsonForJs = (val) => core.safeJsonForScript(val)
  .replace(/'/g, '\\u0027')
  .replace(/`/g, '\\u0060')
  .replace(/\//g, '\\u002f');

function sanitizeChoiceField(raw, maxLen) {
  if (typeof raw !== 'string' && typeof raw !== 'number') return '';
  return String(raw).replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, maxLen);
}

function clickChoiceMsg(c) {
  const obj = c && typeof c === 'object' ? c : {};
  const own = (key) => (Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : '');
  const k = sanitizeChoiceField(own('k'), 64);
  const label = sanitizeChoiceField(own('label'), 120);
  const rawKind = sanitizeChoiceField(own('kind'), 8).toLowerCase();
  const kind = VALID_CHOICE_KINDS.has(rawKind) ? rawKind : '';
  return safeJsonForJs({ fp: 'click', k, label, kind });
}

function normalizeLocalFilePaths(rawPaths, { allowAnyExt = false, requireAbsolute = true } = {}) {
  if (!Array.isArray(rawPaths) || !rawPaths.length) return [];
  const out = [];
  const seen = new Set();
  const maxInspect = Math.min(rawPaths.length, 512);
  for (let i = 0; i < maxInspect && out.length < 64; i++) {
    const raw = rawPaths[i];
    if (typeof raw !== 'string' || HAS_CTRL_OR_NUL_RE.test(raw)) continue;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > 2048 || /^(?:easyplay|stremio|nuvio):\/\//i.test(trimmed)) continue;
    if (HAS_TRAVERSAL_SEG_RE.test(trimmed)) continue;
    if (requireAbsolute && !path.isAbsolute(trimmed)) continue;
    const resolved = path.resolve(trimmed);
    if (seen.has(resolved)) continue;
    const ext = path.extname(resolved).toLowerCase();
    if (!allowAnyExt && !LOCAL_MEDIA_EXTS.has(ext)) continue;
    try {
      const st = fs.statSync(resolved);
      if (!st.isFile()) continue;
      const size = Number.isFinite(st.size) && st.size >= 0 ? st.size : 0;
      seen.add(resolved);
      out.push({ path: resolved, name: path.basename(resolved), size, ext });
    } catch {}
  }
  return out;
}

function extractLocalFilesFromArgv(argv) {
  if (!Array.isArray(argv) || argv.length <= 1) return [];
  const startIdx = process.defaultApp ? 2 : 1;
  const candidates = argv.slice(startIdx).filter((a) => typeof a === 'string' && a && !a.startsWith('-') && !/^(?:easyplay|stremio|nuvio):\/\//i.test(a));
  return normalizeLocalFilePaths(candidates, { allowAnyExt: false, requireAbsolute: false });
}

function normalizeAddonDeepLinkTarget(raw) {
  if (!/^(?:stremio|nuvio):\/\//i.test(raw)) return '';
  const rest = raw.replace(/^(?:stremio|nuvio):\/\//i, '').replace(/^\/+/, '');
  if (!rest || rest.length > 512 || HAS_TRAVERSAL_SEG_RE.test(rest)) return '';
  const httpsTarget = /^https?:\/\//i.test(rest) ? rest : `https://${rest}`;
  let stremioParsed;
  try { stremioParsed = new URL(httpsTarget); } catch { return ''; }
  if ((stremioParsed.protocol !== 'https:' && stremioParsed.protocol !== 'http:') || stremioParsed.username || stremioParsed.password) return '';
  const normalized = stremioParsed.toString();
  if (normalized.length > 512 || HAS_TRAVERSAL_SEG_RE.test(normalized) || isBlockedSiteRequestUrl(normalized)) return '';
  return normalized;
}

function sanitizeDeepLink(raw) {
  if (typeof raw !== 'string' || raw.includes('\0')) return '';
  const cleaned = raw.replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim();
  if (!cleaned || cleaned.length > 1024 || HAS_TRAVERSAL_SEG_RE.test(cleaned)) return '';
  if (/^(?:stremio|nuvio):\/\//i.test(cleaned)) {
    const normalized = normalizeAddonDeepLinkTarget(cleaned);
    return normalized ? `easyplay://import?url=${encodeURIComponent(normalized)}` : '';
  }
  if (!/^easyplay:\/\//i.test(cleaned)) return '';
  let parsed;
  try { parsed = new URL(cleaned); } catch { return ''; }
  if (parsed.protocol !== 'easyplay:' || parsed.username || parsed.password) return '';
  if (parsed.hash && /^\s*#?\s*(?:javascript|data|vbscript|file|blob|about):/i.test(parsed.hash)) return '';
  const route = (parsed.hostname || '').toLowerCase() || (parsed.pathname || '').replace(/^\/+/, '').split('/')[0].toLowerCase();
  if (!DEEP_LINK_ALLOWED_ROUTES.has(route)) return '';
  for (const [k, v] of [...parsed.searchParams.entries()]) {
    if (k.length > 64 || v.length > 512) return '';
    const vTrim = v.trim();
    let vDec = vTrim;
    try { vDec = decodeURIComponent(vTrim).trim(); } catch {}
    if (/^(?:javascript|data|vbscript|file|blob|about):/i.test(vTrim) || /^(?:javascript|data|vbscript|file|blob|about):/i.test(vDec)) return '';
    const addonCand = /^(?:stremio|nuvio):\/\//i.test(vTrim) ? vTrim : (/^(?:stremio|nuvio):\/\//i.test(vDec) ? vDec : '');
    if (addonCand) {
      const normalized = normalizeAddonDeepLinkTarget(addonCand);
      if (!normalized) return '';
      parsed.searchParams.set(k, normalized);
      continue;
    }
    if (/^(?:https?|wss?):/i.test(vTrim) && isBlockedSiteRequestUrl(vTrim)) return '';
    if (/^(?:https?|wss?):/i.test(vDec) && isBlockedSiteRequestUrl(vDec)) return '';
  }
  return parsed.toString();
}

const extractDeepLinkFromArgv = (argv) => (Array.isArray(argv) ? argv.map(sanitizeDeepLink).find(Boolean) || '' : '');

const sleep = (ms, signal) => new Promise((resolve) => {
  if (signal?.aborted) return resolve();
  const onAbort = () => { clearTimeout(t); resolve(); };
  const t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
  signal?.addEventListener('abort', onAbort, { once: true });
});

module.exports = {
  HTTP_RE,
  SITE_PARTITION,
  SITE_UA,
  BACK_JS,
  CHALLENGE_PROBE_JS,
  DEAD_PAGE_PROBE_JS,
  CHALLENGE_RE,
  DEAD_PAGE_RE,
  LW_RT_BLOCK,
  LW_EXT_RE,
  LW_TRACKER_RE,
  LW_SEG_RE,
  LW_MEDIA_EXT_RE,
  VIDEO_EXT_RE,
  VIDEO_CT_RE,
  LOCAL_MEDIA_EXTS,
  LOCAL_DIALOG_FILTERS,
  HAS_CTRL_OR_NUL_RE,
  MAX_SITE_IPC_BYTES,
  VALID_CHOICE_KINDS,
  MAIN_ALLOWED_PERMISSIONS,
  isEnvTruthy,
  isSmokeMode,
  firstExisting,
  safeOrigin,
  safeHost,
  isLoopbackOrMetadataHost,
  parseAllowedSiteUrl,
  isBlockedSiteRequestUrl,
  isSameOriginUrl,
  isAllowedNav,
  isSafeHttpUrl,
  isSafeExternalOpenUrl,
  extractInlineScriptHashes,
  buildMainWindowCsp,
  isAllowedMainPermission,
  attachMainSessionHandlers,
  sanitizeSitePayload,
  safeJsonParse,
  safeJsonForJs,
  sanitizeChoiceField,
  clickChoiceMsg,
  normalizeLocalFilePaths,
  extractLocalFilesFromArgv,
  sanitizeDeepLink,
  extractDeepLinkFromArgv,
  sleep
};
