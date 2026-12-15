/* eslint-disable */
/**
 * easyPLAY desktop shell (Electron).
 * Runs the easyPLAY server in-process, serves the bundled UI, and hosts the
 * native site-browser / stream-racing engine.
 */
const electron = (() => {
  if (!process.versions.electron && process.env.EASYPLAY_MOCK_ELECTRON !== '1') return {};
  try { return require('electron'); } catch { return {}; }
})();
const {
  app, BrowserWindow, Menu, Tray, nativeImage, clipboard, dialog,
  ipcMain, session, screen, powerSaveBlocker, shell
} = (electron && typeof electron === 'object') ? electron : {};
const isElectronMain = Boolean(
  app && typeof app.whenReady === 'function' && typeof app.requestSingleInstanceLock === 'function'
);
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');
const core = require('@easyplay/core');
const { createDiscordRpc } = require('./discord-rpc.cjs');

const HTTP_RE = /^https?:\/\//i;
const SITE_PARTITION = 'persist:easysites';
const SITE_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const BACK_JS = "window.__epHandleBack ? window.__epHandleBack() : window.dispatchEvent(new CustomEvent('easyplay:back'))";
const CHALLENGE_PROBE_JS = "(() => { try { return { title: document.title || '', text: (document.body?.innerText || '').slice(0, 1200), form: !!document.querySelector('#challenge-form') }; } catch { return null; } })()";
const DEAD_PAGE_PROBE_JS = "(() => { try { return { text: (document.body?.innerText || '').slice(0, 3000), video: !!document.querySelector('video') }; } catch { return { text: '', video: false }; } })()";
const CHALLENGE_RE = /just a moment|checking your browser|verify you are human|attention required/i;
const DEAD_PAGE_RE = /title (is )?not available|not available|no results|nothing (was )?found|couldn'?t find|could not find/i;
const LW_RT_BLOCK = new Set(['font', 'ping', 'cspReport', 'webSocket']);
const LW_EXT_RE = /\.(woff2?|ttf|otf|eot|ico|svg|map)(\?|$)/i;
const LW_TRACKER_RE = /(?:cloudflareinsights\.com|hotjar\.com|clarity\.ms|intercom\.io|disqus\.com|sentry\.io|crisp\.chat|facebook\.net|google-analytics\.com|googletagmanager\.com|doubleclick\.net|segment\.io|mixpanel\.com|amplitude\.com|bugsnag\.com|datadoghq\.com|tawk\.to|zendesk\.com)/i;
const LW_SEG_RE = /\.(ts|m4s|m4a|aac)(\?|#|$)/i;
const LW_MEDIA_EXT_RE = /\.(m3u8|mpd|mp4|png)(\?|#|$)/i;
const VIDEO_EXT_RE = /\.(mp4|mkv|webm)$/;
const VIDEO_CT_RE = /^video\/(mp4|webm|x-matroska)/;

const DEEP_LINK_ALLOWED_ROUTES = new Set([
  '', 'home', 'title', 'movie', 'series', 'anime', 'play', 'watch', 'search',
  'iptv', 'sports', 'downloads', 'settings', 'pair', 'stremio', 'library',
  'mylist', 'continue', 'open', 'import', 'local', 'multiview', 'party', 'perf'
]);

const LOCAL_MEDIA_EXTS = new Set([
  '.mp4', '.mkv', '.webm', '.mov', '.avi', '.ts', '.m4v',
  '.m3u', '.m3u8', '.srt', '.vtt', '.ass', '.ssa'
]);
const LOCAL_DIALOG_FILTERS = [
  { name: 'Media, Playlists & Subtitles', extensions: ['mp4', 'mkv', 'webm', 'mov', 'avi', 'ts', 'm4v', 'm3u', 'm3u8', 'srt', 'vtt', 'ass', 'ssa'] },
  { name: 'Video Files', extensions: ['mp4', 'mkv', 'webm', 'mov', 'avi', 'ts', 'm4v'] },
  { name: 'Playlists', extensions: ['m3u', 'm3u8'] },
  { name: 'Subtitles', extensions: ['srt', 'vtt', 'ass', 'ssa'] },
  { name: 'All Files', extensions: ['*'] }
];

const DUMMY_SNIFFER = Object.freeze({
  request() {}, manifest() {}, confirmedVideo: () => false, noteMovieSize: () => false,
  subtitle() {}, best: () => null, subtitles: () => [], switching() {}, rearm() {}, page() {}, fresh() {}
});

// ---- shared helpers & security classifiers ----
const firstExisting = (paths) => paths.find((p) => { try { return Boolean(p) && fs.existsSync(p); } catch { return false; } });
const safeOrigin = (raw) => { try { return raw && HTTP_RE.test(String(raw)) ? new URL(String(raw)).origin : ''; } catch { return ''; } };

const HAS_CTRL_OR_NUL_RE = /[\u0000-\u001f\u007f]/;
const HAS_TRAVERSAL_SEG_RE = /(?:^|[\\/])\.\.(?:$|[\\/])/;
const SITE_ALLOWED_PROTOCOLS = new Set(['http:', 'https:', 'ws:', 'wss:']);
const EXTERNAL_PLAYER_IDS = new Set(['default', 'mpv', 'vlc', 'iina', 'kodi', 'potplayer']);
const MAX_SITE_IPC_BYTES = 262_144; // 256 KiB cap for untrusted site-renderer IPC payloads
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const VALID_CHOICE_KINDS = new Set(['s', 'q', 'a']);
// 'media' = getUserMedia mic/camera for Watch Party voice & video (main app origin only; site windows deny all)
const MAIN_ALLOWED_PERMISSIONS = new Set(['fullscreen', 'mediaKeySystem', 'clipboard-sanitized-write', 'media']);
const SCRIPT_HASH_RE = /^sha(?:256|384|512)-[A-Za-z0-9+/=]{32,128}$/;
const isEnvTruthy = (v) => /^(1|true|yes)$/i.test(String(v || '').trim());
const isSmokeMode = (env = process.env, argv = process.argv) => (
  isEnvTruthy(env?.EASYPLAY_SMOKE) || (Array.isArray(argv) && argv.includes('--smoke'))
);

function parseIpv4Octets(str) {
  // Require canonical decimal octets (no leading zeros) so octal forms like 0177.0.0.1
  // or 010.0.0.1 always pass through the non-canonical IPv4 normalizer below.
  const m = /^(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})$/.exec(str);
  if (!m) return null;
  const octets = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return octets;
}

function isRestrictedIpv4Octets(octets) {
  if (!octets || octets.length !== 4) return false;
  const [a, b] = octets;
  if (a === 127) return true;              // 127.0.0.0/8 loopback
  if (a === 0) return true;                // 0.0.0.0/8 unspecified ("this host")
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & cloud metadata (169.254.169.254)
  return false;
}

function parseIpv6Groups(raw) {
  let s = String(raw || '').trim().toLowerCase();
  if (s.startsWith('[') && s.endsWith(']')) s = s.slice(1, -1);
  const pct = s.indexOf('%');
  if (pct !== -1) s = s.slice(0, pct);
  if (!s || !s.includes(':')) return null;

  const lastColon = s.lastIndexOf(':');
  const tail = s.slice(lastColon + 1);
  let ipv4Groups = null;
  if (tail.includes('.')) {
    const octets = parseIpv4Octets(tail);
    if (!octets) return null;
    ipv4Groups = [(octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]];
    s = s.slice(0, lastColon);
    if (!s) return null;
    if (s.endsWith(':')) s += ':';
  }

  const targetLen = ipv4Groups ? 6 : 8;
  const parts = s.split('::');
  if (parts.length > 2) return null;

  const parseSide = (part) => {
    if (!part) return [];
    const tokens = part.split(':');
    const out = [];
    for (const tok of tokens) {
      if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
      out.push(parseInt(tok, 16));
    }
    return out;
  };

  let groups;
  if (parts.length === 2) {
    const left = parseSide(parts[0]);
    const right = parseSide(parts[1]);
    if (!left || !right) return null;
    const fill = targetLen - left.length - right.length;
    if (fill < 1) return null;
    groups = [...left, ...new Array(fill).fill(0), ...right];
  } else {
    const all = parseSide(parts[0]);
    if (!all || all.length !== targetLen) return null;
    groups = all;
  }
  return ipv4Groups ? [...groups, ...ipv4Groups] : groups;
}

function isRestrictedIpv6Groups(g) {
  if (!Array.isArray(g) || g.length !== 8) return false;
  const allZeroPrefix = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0;
  // :: (unspecified) and ::1 (loopback)
  if (allZeroPrefix && g[4] === 0 && g[5] === 0 && g[6] === 0 && (g[7] === 0 || g[7] === 1)) return true;
  const embeddedIpv4 = [(g[6] >> 8) & 0xff, g[6] & 0xff, (g[7] >> 8) & 0xff, g[7] & 0xff];
  // ::ffff:0:0/96 (IPv4-mapped), ::/96 (IPv4-compatible), ::ffff:0:0:0/96 (IPv4-translated)
  if (allZeroPrefix && (
    (g[4] === 0 && g[5] === 0xffff) ||
    (g[4] === 0 && g[5] === 0) ||
    (g[4] === 0xffff && g[5] === 0)
  )) {
    return isRestrictedIpv4Octets(embeddedIpv4);
  }
  // 64:ff9b::/96 (RFC 6052 well-known NAT64) & 64:ff9b:1::/48 (RFC 8215 local-use NAT64)
  if (
    g[0] === 0x0064 &&
    g[1] === 0xff9b &&
    ((g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) || g[2] === 1)
  ) {
    return isRestrictedIpv4Octets(embeddedIpv4);
  }
  // 2002::/16 (6to4 embedding IPv4 in groups 1..2)
  if (g[0] === 0x2002) {
    const sixToFourIpv4 = [(g[1] >> 8) & 0xff, g[1] & 0xff, (g[2] >> 8) & 0xff, g[2] & 0xff];
    if (isRestrictedIpv4Octets(sixToFourIpv4)) return true;
  }
  // fe80::/10 link-local (covers fe80:: through febf::, including fe90::..febf::)
  if ((g[0] & 0xffc0) === 0xfe80) return true;
  // fd00:ec2::254 (AWS IPv6 IMDS)
  if (g[0] === 0xfd00 && g[1] === 0x0ec2 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0 && g[6] === 0 && g[7] === 0x0254) {
    return true;
  }
  return false;
}

function isLoopbackOrMetadataHost(rawHost) {
  if (typeof rawHost !== 'string') return false;
  const trimmed = rawHost.trim().toLowerCase();
  if (!trimmed) return false;

  // Strip optional IPv6 brackets and trailing FQDN dots
  const unwrapped = (trimmed.startsWith('[') && trimmed.endsWith(']'))
    ? trimmed.slice(1, -1)
    : trimmed.replace(/\.+$/, '');
  if (!unwrapped) return false;

  if (
    unwrapped === 'localhost' ||
    unwrapped.endsWith('.localhost') ||
    unwrapped === 'localhost.localdomain' ||
    unwrapped.endsWith('.localhost.localdomain') ||
    unwrapped === 'ip6-localhost' ||
    unwrapped === 'ip6-loopback' ||
    unwrapped === 'metadata.google.internal' ||
    unwrapped === 'metadata.goog'
  ) {
    return true;
  }

  if (unwrapped.includes(':')) {
    const v6 = parseIpv6Groups(unwrapped);
    if (v6) return isRestrictedIpv6Groups(v6);
  }

  const v4 = parseIpv4Octets(unwrapped);
  if (v4) return isRestrictedIpv4Octets(v4);

  // Normalize non-canonical IPv4 forms (127.1, 0177.0.0.1, 0251.0376.0251.0376,
  // 0x7f000001, 0xa9fea9fe, 2130706433, 2852039166, 0, 017700000001)
  if (/^[0-9a-fx.]+$/i.test(unwrapped)) {
    try {
      const normalized = new URL(`http://${unwrapped}/`).hostname;
      const normV4 = parseIpv4Octets(normalized);
      if (normV4) return isRestrictedIpv4Octets(normV4);
    } catch {}
  }

  return false;
}

function parseAllowedSiteUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || HAS_CTRL_OR_NUL_RE.test(trimmed)) return null;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (!SITE_ALLOWED_PROTOCOLS.has(parsed.protocol)) return null;
  if (isLoopbackOrMetadataHost(parsed.hostname)) return null;
  return parsed;
}

function isBlockedSiteRequestUrl(rawUrl) {
  return parseAllowedSiteUrl(rawUrl) === null;
}

function isSameOriginUrl(rawUrl, expectedOrigin) {
  if (typeof rawUrl !== 'string' || typeof expectedOrigin !== 'string') return false;
  const s = rawUrl.trim();
  const expRaw = expectedOrigin.trim();
  if (!s || !expRaw || HAS_CTRL_OR_NUL_RE.test(s) || HAS_CTRL_OR_NUL_RE.test(expRaw)) return false;
  try {
    const u = new URL(s);
    const exp = new URL(expRaw);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    if (exp.protocol !== 'http:' && exp.protocol !== 'https:') return false;
    return u.origin === exp.origin && !u.username && !u.password;
  } catch {
    return false;
  }
}

function isAllowedNav(rawUrl, expectedOrigin = serverOrigin) {
  if (typeof rawUrl !== 'string') return false;
  const s = rawUrl.trim();
  if (s === 'about:blank') return true;
  if (!s) return false;
  return isSameOriginUrl(s, expectedOrigin);
}

function isSafeHttpUrl(rawUrl, expectedOrigin = serverOrigin) {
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
  if (expectedOrigin && isSameOriginUrl(parsed.href, expectedOrigin)) return false;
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

function attachMainSessionHandlers(ses, expectedOrigin, opts = {}) {
  if (!ses || typeof ses !== 'object') return;
  const csp = buildMainWindowCsp(expectedOrigin, opts);
  let originPattern = '';
  try {
    const u = new URL(String(expectedOrigin || ''));
    if (u.protocol === 'http:' || u.protocol === 'https:') originPattern = `${u.origin}/*`;
  } catch {}

  if (typeof ses.setPermissionRequestHandler === 'function') {
    try {
      ses.setPermissionRequestHandler((wc, permission, callback, details) => {
        const reqUrl = (details && typeof details.requestingUrl === 'string' && details.requestingUrl) ||
          (wc && typeof wc.getURL === 'function' ? wc.getURL() : '');
        callback(isAllowedMainPermission(permission, reqUrl, expectedOrigin));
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

  if (originPattern && ses.webRequest && typeof ses.webRequest.onHeadersReceived === 'function') {
    try {
      ses.webRequest.onHeadersReceived({ urls: [originPattern] }, (details, callback) => {
        if (!details || !isSameOriginUrl(details.url, expectedOrigin)) {
          return callback({ cancel: false });
        }
        // Skip header cloning on high-frequency media proxy/local binary chunks (already sandboxed by server proxy).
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

async function isRegularFile(p) {
  if (!p) return false;
  try {
    const st = await fs.promises.stat(p);
    if (!st.isFile()) return false;
    if (process.platform !== 'win32') {
      await fs.promises.access(p, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

async function firstExistingAsync(paths) {
  for (const p of paths) {
    if (await isRegularFile(p)) return p;
  }
  return '';
}

async function findOnPathAsync(names) {
  const dirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const exts = process.platform === 'win32' ? ['.exe', ''] : [''];
  for (const name of names) {
    for (const dir of dirs) {
      for (const ext of exts) {
        const full = path.join(dir, name.endsWith(ext) ? name : name + ext);
        if (await isRegularFile(full)) return full;
      }
    }
  }
  return '';
}

async function detectExternalPlayers({ forceRefresh = false } = {}) {
  if (!forceRefresh && extPlayersCache && Date.now() - extPlayersCache.at < 300_000) return extPlayersCache.list;
  if (!forceRefresh && extPlayersPending) return extPlayersPending;
  extPlayersPending = (async () => {
    const pf = process.env.ProgramFiles || 'C:\\Program Files';
    const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const local = process.env.LOCALAPPDATA || '';
    const specs = [
      {
        id: 'mpv', name: 'mpv',
        paths: process.platform === 'win32'
          ? [path.join(pf, 'mpv', 'mpv.exe'), path.join(local, 'Programs', 'mpv', 'mpv.exe'), path.join(local, 'mpv', 'mpv.exe')]
          : process.platform === 'darwin'
            ? ['/Applications/mpv.app/Contents/MacOS/mpv', '/opt/homebrew/bin/mpv', '/usr/local/bin/mpv']
            : ['/usr/bin/mpv', '/usr/local/bin/mpv', '/snap/bin/mpv'],
        bins: ['mpv']
      },
      {
        id: 'vlc', name: 'VLC',
        paths: process.platform === 'win32'
          ? [path.join(pf, 'VideoLAN', 'VLC', 'vlc.exe'), path.join(pf86, 'VideoLAN', 'VLC', 'vlc.exe')]
          : process.platform === 'darwin'
            ? ['/Applications/VLC.app/Contents/MacOS/VLC']
            : ['/usr/bin/vlc', '/usr/local/bin/vlc', '/snap/bin/vlc'],
        bins: ['vlc']
      },
      ...(process.platform === 'darwin' ? [{
        id: 'iina', name: 'IINA',
        paths: [
          '/Applications/IINA.app/Contents/MacOS/iina-cli',
          '/opt/homebrew/bin/iina-cli',
          '/usr/local/bin/iina-cli',
          '/Applications/IINA.app/Contents/MacOS/IINA'
        ],
        bins: ['iina-cli', 'iina']
      }] : []),
      {
        id: 'kodi', name: 'Kodi',
        paths: process.platform === 'win32'
          ? [path.join(pf, 'Kodi', 'kodi.exe'), path.join(pf86, 'Kodi', 'kodi.exe')]
          : process.platform === 'darwin'
            ? ['/Applications/Kodi.app/Contents/MacOS/Kodi']
            : ['/usr/bin/kodi', '/usr/local/bin/kodi'],
        bins: ['kodi']
      },
      ...(process.platform === 'win32' ? [{
        id: 'potplayer', name: 'PotPlayer',
        paths: [path.join(pf, 'DAUM', 'PotPlayer', 'PotPlayerMini64.exe'), path.join(pf86, 'DAUM', 'PotPlayer', 'PotPlayerMini.exe')],
        bins: ['PotPlayerMini64', 'PotPlayerMini']
      }] : [])
    ];
    const resolved = await Promise.all(specs.map(async (s) => {
      const bin = (await firstExistingAsync(s.paths)) || (await findOnPathAsync(s.bins));
      return bin ? { id: s.id, name: s.name, bin } : null;
    }));
    const found = resolved.filter(Boolean);
    extPlayersCache = { at: Date.now(), list: found };
    return found;
  })().finally(() => {
    extPlayersPending = null;
  });
  return extPlayersPending;
}
let extPlayersCache = null;
let extPlayersPending = null;

function getHeaderCI(headers, name) {
  if (!headers || typeof headers !== 'object') return '';
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target && typeof v === 'string') return v;
  }
  return '';
}

function sanitizeExternalHeader(raw, maxLen, { stripComma = false } = {}) {
  if (typeof raw !== 'string') return '';
  // Truncate at any CR/LF/NUL boundary so injected header lines cannot be smuggled.
  let clean = raw.split(/[\r\n\0]/)[0].replace(/[\u0000-\u001f\u007f]+/g, '');
  if (stripComma) clean = clean.replace(/,/g, '');
  return clean.trim().slice(0, maxLen);
}

function sanitizeExternalHttpHeaderUrl(raw, maxLen, { originOnly = false, stripComma = false } = {}) {
  const clean = sanitizeExternalHeader(raw, maxLen, { stripComma });
  if (!clean || !HTTP_RE.test(clean)) return '';
  try {
    const parsed = new URL(clean);
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) return '';
    const out = originOnly ? parsed.origin : parsed.href;
    return (stripComma ? out.replace(/,/g, '') : out).slice(0, maxLen);
  } catch {
    return '';
  }
}

function buildExternalPlayerCommand(opts) {
  const rawUrl = typeof opts?.url === 'string' ? opts.url : '';
  if (!rawUrl || HAS_CTRL_OR_NUL_RE.test(rawUrl)) {
    return { ok: false, error: 'Stream URL must be a valid http:// or https:// URL without control characters' };
  }
  const trimmedUrl = rawUrl.trim();
  if (!trimmedUrl || trimmedUrl.length > 4096 || !HTTP_RE.test(trimmedUrl)) {
    return { ok: false, error: 'Stream URL must be http:// or https://' };
  }
  let parsedUrl;
  try {
    parsedUrl = new URL(trimmedUrl);
  } catch {
    return { ok: false, error: 'Stream URL is malformed' };
  }
  if ((parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') || !parsedUrl.hostname) {
    return { ok: false, error: 'Stream URL must be http:// or https://' };
  }
  const url = parsedUrl.href;
  const playerId = String(opts?.playerId || 'default').trim().toLowerCase() || 'default';
  if (!EXTERNAL_PLAYER_IDS.has(playerId)) {
    return { ok: false, error: `Unsupported player "${playerId}"` };
  }
  const title = String(opts?.title || '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 140);
  const headers = opts?.headers && typeof opts.headers === 'object' ? opts.headers : {};
  const referer = sanitizeExternalHttpHeaderUrl(getHeaderCI(headers, 'referer'), 512);
  const ua = sanitizeExternalHeader(getHeaderCI(headers, 'user-agent'), 240);
  const origin = sanitizeExternalHttpHeaderUrl(getHeaderCI(headers, 'origin'), 256, { originOnly: true, stripComma: true });
  const cookie = sanitizeExternalHeader(getHeaderCI(headers, 'cookie'), 1024, { stripComma: true });
  const rawStart = Number(opts?.startSec);
  const startSec = Number.isFinite(rawStart) && rawStart > 0 ? Math.min(Math.floor(rawStart), 86400 * 7) : 0;

  if (playerId === 'default') {
    return { ok: true, playerId, url, args: [url] };
  }

  const args = [];
  if (playerId === 'mpv') {
    args.push(
      '--hwdec=auto-safe',
      '--cache=yes',
      '--demuxer-max-bytes=150MiB',
      '--demuxer-readahead-secs=60',
      '--force-window=immediate'
    );
    if (title) args.push(`--force-media-title=${title}`);
    if (referer) args.push(`--referrer=${referer}`);
    if (ua) args.push(`--user-agent=${ua}`);
    if (startSec > 0) args.push(`--start=${startSec}`);
    const extraHeaders = [];
    if (origin) extraHeaders.push(`Origin: ${origin}`);
    if (cookie) extraHeaders.push(`Cookie: ${cookie}`);
    if (extraHeaders.length) args.push(`--http-header-fields=${extraHeaders.join(',')}`);
    args.push('--', url);
  } else if (playerId === 'iina') {
    // Only iina-cli accepts --mpv-* options; the raw macOS GUI binary (/Applications/IINA.app/Contents/MacOS/IINA) does not.
    const isIinaGuiBin = /(?:^|[\\/])IINA$/.test(String(opts?.bin || '').trim());
    if (isIinaGuiBin) {
      args.push(url);
    } else {
      args.push(
        '--mpv-hwdec=auto-safe',
        '--mpv-cache=yes',
        '--mpv-demuxer-max-bytes=150MiB',
        '--mpv-demuxer-readahead-secs=60'
      );
      if (title) args.push(`--mpv-force-media-title=${title}`);
      if (referer) args.push(`--mpv-referrer=${referer}`);
      if (ua) args.push(`--mpv-user-agent=${ua}`);
      if (startSec > 0) args.push(`--mpv-start=${startSec}`);
      const extraHeaders = [];
      if (origin) extraHeaders.push(`Origin: ${origin}`);
      if (cookie) extraHeaders.push(`Cookie: ${cookie}`);
      if (extraHeaders.length) args.push(`--mpv-http-header-fields=${extraHeaders.join(',')}`);
      args.push('--', url);
    }
  } else if (playerId === 'vlc') {
    args.push('--network-caching=2500', '--avcodec-hw=any');
    if (title) args.push(`--meta-title=${title}`);
    if (referer) args.push(`--http-referrer=${referer}`);
    if (ua) args.push(`--http-user-agent=${ua}`);
    if (startSec > 0) args.push(`--start-time=${startSec}`);
    args.push('--', url);
  } else {
    // kodi and potplayer do not accept POSIX '--'; URL is strictly validated http(s):// above.
    args.push(url);
  }
  return { ok: true, playerId, url, args };
}

async function launchExternalPlayer(opts) {
  const cmd = buildExternalPlayerCommand(opts);
  if (!cmd.ok) return cmd;
  if (cmd.playerId === 'default') {
    void shell.openExternal(cmd.url).catch(() => undefined);
    return { ok: true, player: 'System default' };
  }
  const players = await detectExternalPlayers();
  const hit = players.find((p) => p.id === cmd.playerId);
  if (!hit) return { ok: false, error: `Player "${cmd.playerId}" was not found on this machine` };
  const resolvedCmd = buildExternalPlayerCommand({ ...opts, bin: hit.bin });
  if (!resolvedCmd.ok) return resolvedCmd;
  try {
    const child = spawn(hit.bin, resolvedCmd.args, { detached: true, stdio: 'ignore', windowsHide: false, shell: false });
    const spawnErr = await new Promise((resolve) => {
      let settled = false;
      const done = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(err);
      };
      const timer = setTimeout(() => done(null), 500);
      timer.unref?.();
      // Keep a permanent error listener attached so async ENOENT/EACCES never throws uncaughtException.
      child.on('error', (err) => done(err));
      child.once('spawn', () => done(null));
    });
    if (spawnErr) {
      return { ok: false, error: String(spawnErr?.message || spawnErr) };
    }
    child.unref?.();
    return { ok: true, player: hit.name };
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
}
const safeHost = (raw) => { try { return raw && HTTP_RE.test(String(raw)) ? new URL(String(raw)).hostname.replace(/^www\./i, '').toLowerCase() : ''; } catch { return ''; } };
const destroyWin = (w) => { try { if (w && !w.isDestroyed()) w.destroy(); } catch {} };
const execSite = (wc, js) => { try { if (wc && !wc.isDestroyed() && wc.mainFrame) wc.mainFrame.executeJavaScript(js, true).catch(() => undefined); } catch {} };
const userFile = (name) => path.join(app.getPath('userData'), name);
const readJson = (name) => { try { const v = JSON.parse(fs.readFileSync(userFile(name), 'utf8')); return v && typeof v === 'object' ? v : null; } catch { return null; } };
const writeQueues = new Map();
function writeJsonAsync(name, data) {
  let payload;
  try { payload = JSON.stringify(data); } catch { return Promise.resolve(); }
  const prev = writeQueues.get(name) || Promise.resolve();
  const next = prev.catch(() => undefined).then(async () => {
    const p = userFile(name);
    await fs.promises.mkdir(path.dirname(p), { recursive: true });
    await fs.promises.writeFile(p, payload, 'utf8');
  }).catch(() => undefined);
  writeQueues.set(name, next);
  next.finally(() => { if (writeQueues.get(name) === next) writeQueues.delete(name); });
  return next;
}
const sendWin = (ch, data) => { if (win && !win.isDestroyed()) try { data === undefined ? win.webContents.send(ch) : win.webContents.send(ch, data); } catch {} };
const isMainSender = (e) => Boolean(win && !win.isDestroyed() && e && e.sender === win.webContents);
const onMain = (ch, fn) => ipcMain.on(ch, (e, ...a) => { if (isMainSender(e)) fn(e, ...a); });
const handleMain = (ch, fn, fallback) => ipcMain.handle(ch, (e, ...a) => (isMainSender(e) ? fn(e, ...a) : fallback));

function sanitizeSiteValue(value, state, depth) {
  if (state.exceeded || depth > 8) {
    state.exceeded = true;
    return undefined;
  }
  if (value === null || value === undefined) {
    state.bytes += 4;
    return value;
  }
  const t = typeof value;
  if (t === 'boolean') {
    state.bytes += 5;
    return value;
  }
  if (t === 'number') {
    state.bytes += 16;
    return Number.isFinite(value) ? value : 0;
  }
  if (t === 'string') {
    state.bytes += Buffer.byteLength(value, 'utf8') + 2;
    if (state.bytes > state.maxBytes) {
      state.exceeded = true;
      return undefined;
    }
    return value;
  }
  if (t !== 'object') return undefined;
  if (state.seen.has(value)) {
    state.exceeded = true;
    return undefined;
  }
  state.seen.add(value);
  if (Array.isArray(value)) {
    const out = [];
    state.bytes += 2;
    for (let i = 0; i < value.length; i++) {
      if (state.bytes > state.maxBytes) {
        state.exceeded = true;
        state.seen.delete(value);
        return undefined;
      }
      const clean = sanitizeSiteValue(value[i], state, depth + 1);
      if (state.exceeded) {
        state.seen.delete(value);
        return undefined;
      }
      out.push(clean);
    }
    state.seen.delete(value);
    return out;
  }
  const out = {};
  state.bytes += 2;
  const keys = Object.keys(value);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    if (DANGEROUS_KEYS.has(k)) continue;
    state.bytes += Buffer.byteLength(k, 'utf8') + 4;
    if (state.bytes > state.maxBytes) {
      state.exceeded = true;
      state.seen.delete(value);
      return undefined;
    }
    const clean = sanitizeSiteValue(value[k], state, depth + 1);
    if (state.exceeded) {
      state.seen.delete(value);
      return undefined;
    }
    if (clean !== undefined) {
      Object.defineProperty(out, k, { value: clean, enumerable: true, writable: true, configurable: true });
    }
  }
  state.seen.delete(value);
  return out;
}

function sanitizeSitePayload(msg, maxBytes = MAX_SITE_IPC_BYTES) {
  if (msg === undefined || msg === null) return { ok: true, value: msg };
  const cap = Number.isFinite(Number(maxBytes)) && Number(maxBytes) > 0 ? Math.floor(Number(maxBytes)) : MAX_SITE_IPC_BYTES;
  const state = { bytes: 0, maxBytes: cap, exceeded: false, seen: new Set() };
  const value = sanitizeSiteValue(msg, state, 0);
  if (state.exceeded) return { ok: false, value: null };
  return { ok: true, value };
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

function safeJsonForJs(val) {
  return JSON.stringify(val)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/'/g, '\\u0027')
    .replace(/`/g, '\\u0060')
    .replace(/\//g, '\\u002f')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function sanitizeChoiceField(raw, maxLen) {
  if (typeof raw !== 'string' && typeof raw !== 'number') return '';
  return String(raw).replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, maxLen);
}

const onSite = (ch, fn) => ipcMain.on(ch, (e, msg) => {
  const senderId = e && e.sender && typeof e.sender.id === 'number' ? e.sender.id : null;
  if (senderId === null) return;
  const tab = siteTabs.get(senderId);
  if (!tab) return;
  const sanitized = sanitizeSitePayload(msg, MAX_SITE_IPC_BYTES);
  if (!sanitized.ok) return;
  fn(tab, sanitized.value);
});
const addTabTimer = (tab, fn, ms) => tab.timers.push(setTimeout(fn, ms));

const sleep = (ms, signal) => new Promise((resolve) => {
  if (signal?.aborted) return resolve();
  const onAbort = () => { clearTimeout(t); resolve(); };
  const t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
  signal?.addEventListener('abort', onAbort, { once: true });
});

// ---- deep-link validation & single-instance bootstrap ----
function sanitizeDeepLink(raw) {
  if (typeof raw !== 'string' || raw.includes('\0')) return '';
  const cleaned = raw.replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim();
  if (!cleaned || cleaned.length > 1024) return '';
  if (HAS_TRAVERSAL_SEG_RE.test(cleaned)) return '';
  if (/^(?:stremio|nuvio):\/\//i.test(cleaned)) {
    const rest = cleaned.replace(/^(?:stremio|nuvio):\/\//i, '').replace(/^\/+/, '');
    if (!rest || rest.length > 512) return '';
    const httpsTarget = /^https?:\/\//i.test(rest) ? rest : `https://${rest}`;
    let stremioParsed;
    try { stremioParsed = new URL(httpsTarget); } catch { return ''; }
    if ((stremioParsed.protocol !== 'https:' && stremioParsed.protocol !== 'http:') || stremioParsed.username || stremioParsed.password) return '';
    const normalized = stremioParsed.toString();
    if (normalized.length > 512 || isBlockedSiteRequestUrl(normalized)) return '';
    return `easyplay://import?url=${encodeURIComponent(normalized)}`;
  }
  if (!/^easyplay:\/\//i.test(cleaned)) return '';
  let parsed;
  try { parsed = new URL(cleaned); } catch { return ''; }
  if (parsed.protocol !== 'easyplay:' || parsed.username || parsed.password) return '';
  if (parsed.hash && /^\s*#?\s*(?:javascript|data|vbscript|file|blob|about):/i.test(parsed.hash)) return '';
  const route = (parsed.hostname || '').toLowerCase() || (parsed.pathname || '').replace(/^\/+/, '').split('/')[0].toLowerCase();
  if (!DEEP_LINK_ALLOWED_ROUTES.has(route)) return '';
  for (const [k, v] of parsed.searchParams.entries()) {
    if (k.length > 64 || v.length > 512) return '';
    const vTrim = v.trim();
    if (/^(?:javascript|data|vbscript|file|blob|about):/i.test(vTrim)) return '';
    if (/^(?:https?|wss?):/i.test(vTrim) && isBlockedSiteRequestUrl(vTrim)) return '';
  }
  return parsed.toString();
}

const extractDeepLinkFromArgv = (argv) => (Array.isArray(argv) ? argv.map(sanitizeDeepLink).find(Boolean) || '' : '');

function normalizeLocalFilePaths(rawPaths, { allowAnyExt = false, requireAbsolute = true } = {}) {
  if (!Array.isArray(rawPaths) || !rawPaths.length) return [];
  const out = [];
  const seen = new Set();
  const maxInspect = Math.min(rawPaths.length, 512);

  for (let i = 0; i < maxInspect && out.length < 64; i++) {
    const raw = rawPaths[i];
    if (typeof raw !== 'string') continue;
    // Reject NUL bytes and ASCII control characters outright.
    if (HAS_CTRL_OR_NUL_RE.test(raw)) continue;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > 2048 || /^(?:easyplay|stremio|nuvio):\/\//i.test(trimmed)) continue;
    // Reject path traversal segments ('..') before resolving.
    if (HAS_TRAVERSAL_SEG_RE.test(trimmed)) continue;
    if (requireAbsolute && !path.isAbsolute(trimmed)) continue;
    const resolved = path.resolve(trimmed);
    if (seen.has(resolved)) continue;
    const ext = path.extname(resolved).toLowerCase();
    if (!allowAnyExt && !LOCAL_MEDIA_EXTS.has(ext)) continue;
    try {
      const st = fs.statSync(resolved);
      // Accept regular files only; reject directories, FIFOs, sockets, and devices.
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

let pendingDeepLink = '';
let pendingLocalDrop = [];
let singleInstance = false;

function initSingleInstanceBootstrap() {
  pendingDeepLink = extractDeepLinkFromArgv(process.argv);
  pendingLocalDrop = extractLocalFilesFromArgv(process.argv);
  singleInstance = app.requestSingleInstanceLock();
  if (!singleInstance) {
    app.quit();
  } else {
    try {
      for (const scheme of ['easyplay', 'stremio', 'nuvio']) {
        if (process.defaultApp && process.argv.length >= 2) {
          app.setAsDefaultProtocolClient(scheme, process.execPath, [path.resolve(process.argv[1])]);
        } else {
          app.setAsDefaultProtocolClient(scheme);
        }
      }
    } catch {}
    app.on('open-url', (event, url) => { event.preventDefault(); forwardDeepLink(url); });
    app.on('open-file', (event, filePath) => { event.preventDefault(); forwardLocalDrop([filePath]); });
    app.on('second-instance', (_event, argv) => {
      showMainWindow();
      const deepLink = extractDeepLinkFromArgv(argv);
      if (deepLink) forwardDeepLink(deepLink);
      const localFiles = extractLocalFilesFromArgv(argv);
      if (localFiles.length) forwardLocalDrop(localFiles.map((f) => f.path));
    });
  }

  process.on('uncaughtException', (err) => {
    setPlaybackPowerSave(false);
    console.error('[EasyPlay] uncaughtException:', err?.stack || err);
  });
  process.on('unhandledRejection', (reason) => console.error('[EasyPlay] unhandledRejection:', reason));
}

// ---- cached server module & site-asset loaders ----
const serverModCache = new Map();
function loadServerModule(subpath) {
  if (serverModCache.has(subpath)) return serverModCache.get(subpath);
  if (subpath === 'main.js') {
    try { const mod = require('@easyplay/server'); serverModCache.set(subpath, mod); return mod; } catch {}
  }
  const paths = subpath === 'main.js' ? [] : [`@easyplay/server/dist/src/${subpath}`];
  if (process.resourcesPath) {
    paths.push(path.join(process.resourcesPath, 'server', 'src', subpath), path.join(process.resourcesPath, 'server', 'dist', 'src', subpath));
  }
  for (const p of paths) {
    try { const mod = require(p); serverModCache.set(subpath, mod); return mod; } catch {}
  }
  serverModCache.set(subpath, null);
  return null;
}
const loadServer = () => { const m = loadServerModule('main.js'); if (!m) throw new Error('the easyPLAY server was not found next to the app'); return m; };
const loadSniffer = () => loadServerModule('sniffer.js')?.Sniffer ?? null;

let updaterModule = null;
let autoUpdatePrompted = false;
const AUTO_UPDATE_INTERVAL_MS = 6 * 60 * 60 * 1000;
/** Background auto-update: check shortly after launch and every 6 h, download silently, prompt to restart. */
function startAutoUpdates() {
  if (isSmokeMode() || isEnvTruthy(process.env.CI) || isEnvTruthy(process.env.EASYPLAY_DISABLE_AUTO_UPDATE)) return;
  const run = () => {
    const u = loadUpdater();
    if (!u) return;
    try {
      u.autoUpdater.autoDownload = true;
      Promise.resolve(u.autoUpdater.checkForUpdates()).catch(() => undefined);
    } catch {}
  };
  setTimeout(run, 15000);
  const t = setInterval(run, AUTO_UPDATE_INTERVAL_MS);
  t.unref?.();
}
function loadUpdater() {
  if (!app.isPackaged) return null;
  if (updaterModule !== null) return updaterModule || null;
  try {
    updaterModule = require('electron-updater');
    updaterModule.autoUpdater.autoDownload = false;
    updaterModule.autoUpdater.autoInstallOnAppQuit = true;
    updaterModule.autoUpdater.on?.('download-progress', (p) => {
      sendWin('easyplay:update-progress', {
        percent: Number(p?.percent) || 0,
        bytesPerSecond: Number(p?.bytesPerSecond) || 0,
        transferred: Number(p?.transferred) || 0,
        total: Number(p?.total) || 0
      });
    });
    updaterModule.autoUpdater.on?.('update-downloaded', (info) => {
      const version = String(info?.version || '');
      sendWin('easyplay:update-downloaded', { version });
      if (!autoUpdatePrompted && typeof dialog?.showMessageBox === 'function' && !isSmokeMode()) {
        autoUpdatePrompted = true;
        const win = BrowserWindow.getAllWindows()[0];
        dialog.showMessageBox(win, {
          type: 'info', buttons: ['Restart now', 'Later'], defaultId: 0, cancelId: 1,
          title: 'easyPLAY update ready',
          message: `easyPLAY ${version} has been downloaded.`,
          detail: 'Restart to finish updating. If you choose Later, it installs automatically the next time you quit.'
        }).then((r) => {
          if (r.response === 0) { isQuitting = true; updaterModule.autoUpdater.quitAndInstall(false, true); }
        }).catch(() => undefined);
      }
    });
    updaterModule.autoUpdater.on?.('error', (err) => {
      console.warn('[EasyPlay] auto-update error:', String(err?.message || err).split('\n')[0]);
    });
    return updaterModule;
  } catch (err) {
    console.warn('[EasyPlay] electron-updater unavailable:', err?.message || err);
    return (updaterModule = false), null;
  }
}

let siteAssetsCache = null;
function getSiteAssets() {
  if (siteAssetsCache) return siteAssetsCache;
  const dirs = [];
  try { dirs.push(path.join(path.dirname(require.resolve('@easyplay/server/package.json')), 'assets', 'site')); } catch {}
  dirs.push(path.join(__dirname, 'assets'));
  if (process.resourcesPath) dirs.push(path.join(process.resourcesPath, 'server', 'assets', 'site'));
  const dir = dirs.find((d) => { try { return fs.existsSync(path.join(d, 'frame.js')); } catch { return false; } }) ?? dirs[0];
  const readAsset = (name) => { try { return dir ? fs.readFileSync(path.join(dir, name), 'utf8') : ''; } catch { return ''; } };
  siteAssetsCache = {
    frameJs: readAsset('frame.js'),
    autoSearchJs: readAsset('autosearch.js'),
    rolesJs: readAsset('roles.js'),
    spatnavJs: readAsset('spatnav.js')
  };
  return siteAssetsCache;
}

// ---- runtime state ----
const GPU_DISABLED = isEnvTruthy(process.env.EASYPLAY_DISABLE_GPU) || isSmokeMode();
const discordRpc = createDiscordRpc();
const siteTabs = new Map();
const desktopInflight = new Map();
let win = null, tray = null, trayRefreshTimer = null, handle = null, siteSession = null;
let closingServer = false, isQuitting = false, keepRunningInBackground = false;
let deepLinkListenerReady = false, localDropListenerReady = false;
let serverOrigin = '', lastProxyKey = '', mainSessionAttachedOrigin = '';
let chainTab = null, activeRace = null, warmRaceHandle = null;
let lateHostsCache = [], hwCapsCache = null, resolvedUiDir = '';

function createPowerSaveController(blocker) {
  let activeId = null;
  const isActive = () => {
    try {
      return activeId !== null && Boolean(blocker && typeof blocker.isStarted === 'function' && blocker.isStarted(activeId));
    } catch {
      activeId = null;
      return false;
    }
  };
  const release = () => {
    if (activeId === null) return false;
    const id = activeId;
    activeId = null;
    try {
      if (blocker && typeof blocker.isStarted === 'function' && typeof blocker.stop === 'function' && blocker.isStarted(id)) {
        blocker.stop(id);
      }
    } catch {}
    return false;
  };
  const setActive = (active) => {
    if (!active) return release();
    try {
      if (!blocker || typeof blocker.start !== 'function') return false;
      if (!isActive()) activeId = blocker.start('prevent-display-sleep');
      return isActive();
    } catch {
      activeId = null;
      return false;
    }
  };
  return { setActive, release, isActive };
}
const powerSave = createPowerSaveController(powerSaveBlocker);

function configureHardwareAcceleration() {
  try {
    if (GPU_DISABLED) {
      if (typeof app.disableHardwareAcceleration === 'function') app.disableHardwareAcceleration();
      app.commandLine.appendSwitch('disable-gpu');
      return;
    }
    app.commandLine.appendSwitch('enable-gpu-rasterization');
    app.commandLine.appendSwitch('enable-zero-copy');
    app.commandLine.appendSwitch('ignore-gpu-blocklist');
    app.commandLine.appendSwitch('enable-accelerated-video-decode');
    app.commandLine.appendSwitch('enable-hardware-overlays', 'single-fullscreen,single-on-top,underlay');
    const features = ['PlatformHEVCDecoderSupport'];
    if (process.platform === 'linux') {
      app.commandLine.appendSwitch('ozone-platform-hint', 'auto');
      features.push(
        'VaapiVideoDecoder',
        'VaapiVideoDecodeLinuxGL',
        'VaapiIgnoreDriverChecks',
        'AcceleratedVideoDecodeLinuxZeroCopyGL',
        'AcceleratedVideoDecodeLinuxGL'
      );
      app.commandLine.appendSwitch('enable-accelerated-mjpeg-decode');
    } else if (process.platform === 'win32') {
      features.push(
        'D3D11VideoDecoder',
        'D3D11VideoDecoderIgnoreWorkarounds',
        'DirectCompositionVideoOverlays'
      );
    } else if (process.platform === 'darwin') {
      features.push('VideoToolbox', 'VideoToolboxAV1Decoding');
    }
    app.commandLine.appendSwitch('enable-features', features.join(','));
  } catch {}
}

async function getHardwareCaps() {
  const platform = process.platform;
  if (GPU_DISABLED) {
    return { gpuAccel: false, hevc: false, av1: false, hdr: false, platform };
  }
  if (hwCapsCache && Date.now() - hwCapsCache.at < 60_000) {
    return hwCapsCache.caps;
  }
  let gpuAccel = false;
  let hevc = false;
  let av1 = false;
  let hdr = false;

  try {
    const feat = typeof app.getGPUFeatureStatus === 'function' ? (app.getGPUFeatureStatus() || {}) : {};
    const isEnabled = (v) => typeof v === 'string' && v.startsWith('enabled');
    gpuAccel = isEnabled(feat.video_decode) || isEnabled(feat.gpu_compositing) || isEnabled(feat.rasterization);
  } catch {}

  try {
    const displays = typeof screen?.getAllDisplays === 'function' ? screen.getAllDisplays() : [];
    hdr = displays.some((d) => {
      const cs = String(d?.colorSpace || '').toLowerCase();
      return (Number(d?.colorDepth) >= 30) || (Number(d?.depthPerComponent) >= 10) || /\b(hdr|pq|hlg|bt2020|scrgb)\b/.test(cs);
    });
  } catch {}

  let gpuInfo = null;
  try {
    if (typeof app.getGPUInfo === 'function') {
      const gpuAc = new AbortController();
      try {
        gpuInfo = await Promise.race([
          app.getGPUInfo('complete').catch(() => null),
          sleep(1200, gpuAc.signal).then(() => null)
        ]);
      } finally {
        gpuAc.abort();
      }
      if (!gpuInfo) gpuInfo = await app.getGPUInfo('basic').catch(() => null);
    }
  } catch {}

  try {
    const aux = gpuInfo?.auxAttributes || {};
    const profiles = Array.isArray(aux.videoDecodeAcceleratorSupportedProfiles)
      ? aux.videoDecodeAcceleratorSupportedProfiles
      : Array.isArray(gpuInfo?.videoDecodeAcceleratorSupportedProfiles)
        ? gpuInfo.videoDecodeAcceleratorSupportedProfiles
        : [];
    if (profiles.length > 0) {
      const profileText = JSON.stringify(profiles).toLowerCase();
      hevc = /\bhevc\b|h\.?265/.test(profileText);
      av1 = /\bav1\b/.test(profileText);
    } else if (gpuAccel) {
      hevc = platform === 'darwin' || platform === 'win32';
      av1 = platform === 'darwin' && process.arch === 'arm64';
    }
    if (!hdr && aux.hdr === true) hdr = true;
  } catch {}

  const caps = { gpuAccel: Boolean(gpuAccel), hevc: Boolean(hevc), av1: Boolean(av1), hdr: Boolean(hdr), platform };
  hwCapsCache = { at: Date.now(), caps };
  return caps;
}

function setPlaybackPowerSave(active) {
  return powerSave.setActive(Boolean(active));
}

const loadDesktopPrefs = () => { keepRunningInBackground = Boolean(readJson('desktop-prefs.json')?.keepRunningInBackground); };
const saveDesktopPrefs = () => writeJsonAsync('desktop-prefs.json', { keepRunningInBackground: Boolean(keepRunningInBackground) });

function getLanInfo() {
  const port = Number(handle?.port || 0) || Number(process.env.PORT || process.env.EASYPLAY_PORT || 8085) || 8085;
  const util = loadServerModule('util.js');
  const ips =
    typeof util?.selectLanAddresses === 'function'
      ? util.selectLanAddresses(os.networkInterfaces(), process.env.EASYPLAY_LAN_IP ?? '')
      : typeof util?.lanAddresses === 'function' ? util.lanAddresses() : [];
  const lanUrls = ips.map((ip) => `http://${ip}:${port}`);
  const primary = lanUrls[0] || serverOrigin || `http://127.0.0.1:${port}`;
  return { lanUrls, stremioUrl: `${primary}/stremio/manifest.json`, port };
}

const clearTabTimers = (tab) => { for (const tm of tab.timers) clearTimeout(tm); tab.timers.length = 0; };
const eachSiteTab = (fn) => { for (const tab of siteTabs.values()) fn(tab); };
const showSiteWins = () => eachSiteTab((t) => { if (t.win && !t.win.isDestroyed()) { t.win.show(); t.win.focus(); } });
function clickChoiceMsg(c) {
  const obj = c && typeof c === 'object' ? c : {};
  const own = (key) => (Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : '');
  const k = sanitizeChoiceField(own('k'), 64);
  const label = sanitizeChoiceField(own('label'), 120);
  const rawKind = sanitizeChoiceField(own('kind'), 8).toLowerCase();
  const kind = VALID_CHOICE_KINDS.has(rawKind) ? rawKind : '';
  return safeJsonForJs({ fp: 'click', k, label, kind });
}

function setTabPageUrl(tab, navUrl) {
  tab.pageUrl = navUrl;
  let ownerHost = '';
  let ownerOrigin = '';
  if (typeof navUrl === 'string' && HTTP_RE.test(navUrl)) {
    try {
      const parsed = new URL(navUrl);
      ownerHost = parsed.hostname.replace(/^www\./i, '').toLowerCase();
      ownerOrigin = parsed.origin;
    } catch {}
  }
  tab.ownerHost = ownerHost;
  tab.ownerOrigin = ownerOrigin;
}

function pruneHiddenSiteWins() {
  for (const old of [...siteTabs.values()]) {
    if (old.autoPlay && old.win && !old.win.isDestroyed() && !old.win.isVisible()) destroyWin(old.win);
  }
}

function stopChain(tab) {
  if (tab?.chain) { tab.chain.active = false; clearTimeout(tab.chain.timer); }
}

function cancelRaces(keepId = '') {
  if (activeRace && activeRace.id !== keepId) { try { activeRace.cancel(); } catch {} activeRace = null; }
  if (warmRaceHandle && warmRaceHandle.id !== keepId) { try { warmRaceHandle.cancel(); } catch {} warmRaceHandle = null; }
}

function closeSiteTabsAndRaces() {
  cancelRaces();
  stopChain(chainTab);
  chainTab = null;
  for (const tab of [...siteTabs.values()]) { clearTabTimers(tab); destroyWin(tab.win); }
  siteTabs.clear();
}

function showMainWindow() {
  if (win && !win.isDestroyed()) {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  } else if (serverOrigin) createWindow();
}

function flushDeepLink() {
  if (!pendingDeepLink || !deepLinkListenerReady || !win || win.isDestroyed()) return;
  const clean = sanitizeDeepLink(pendingDeepLink);
  pendingDeepLink = '';
  if (clean) sendWin('easyplay:deep-link', clean);
}

function forwardDeepLink(rawUrl) {
  const url = sanitizeDeepLink(rawUrl);
  if (!url) return;
  pendingDeepLink = url;
  if (win && !win.isDestroyed()) {
    showMainWindow();
    if (!win.webContents.isLoadingMainFrame() && deepLinkListenerReady) flushDeepLink();
  } else if (serverOrigin) createWindow();
}

function flushLocalDrop() {
  if (!pendingLocalDrop.length || !localDropListenerReady || !win || win.isDestroyed()) return;
  const files = pendingLocalDrop;
  pendingLocalDrop = [];
  sendWin('easyplay:local-drop', files);
}

function forwardLocalDrop(rawPaths) {
  const files = normalizeLocalFilePaths(rawPaths, { allowAnyExt: false });
  if (!files.length) return;
  pendingLocalDrop = files;
  if (win && !win.isDestroyed()) {
    showMainWindow();
    if (!win.webContents.isLoadingMainFrame() && localDropListenerReady) flushLocalDrop();
  } else if (serverOrigin) createWindow();
}

const iconPaths = (forTray) => [
  process.resourcesPath ? path.join(process.resourcesPath, 'ui', 'icon-256.png') : '',
  ...(forTray ? [path.join(__dirname, '..', 'ui', 'public', 'icon-256.png'), path.join(__dirname, '..', '..', 'assets', 'icon-80.png')] : []),
  path.join(__dirname, '..', '..', 'assets', forTray ? 'icon-256.png' : 'icon-512.png'),
  path.join(__dirname, '..', '..', 'assets', forTray ? 'icon-512.png' : 'icon-256.png'),
  path.join(__dirname, 'assets', 'icon-256.png')
];
const resolveTrayIconPath = () => firstExisting(iconPaths(true)) ?? null;
const resolveAppIcon = () => (process.platform === 'darwin' ? undefined : firstExisting(iconPaths(false)));

function refreshTrayMenu() {
  if (!tray || tray.isDestroyed?.()) return;
  try {
    const info = getLanInfo();
    const primaryUrl = info.lanUrls[0] || serverOrigin || `http://127.0.0.1:${info.port}`;
    const copy = (t) => { try { clipboard.writeText(t); } catch {} };
    const sep = { type: 'separator' };
    tray.setToolTip(`easyPLAY · ${primaryUrl}`);
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: 'Open easyPLAY', click: showMainWindow }, sep,
      { label: `Server: ${primaryUrl}`, enabled: false },
      { label: 'Copy LAN URL (for Samsung / LG TV)', click: () => copy(primaryUrl) },
      { label: 'Copy Stremio / Nuvio Addon URL', click: () => copy(info.stremioUrl) }, sep,
      {
        label: 'Keep running in background on close',
        type: 'checkbox',
        checked: Boolean(keepRunningInBackground),
        click: (item) => { keepRunningInBackground = Boolean(item.checked); saveDesktopPrefs(); refreshTrayMenu(); }
      }, sep,
      { label: 'Quit easyPLAY', click: () => { isQuitting = true; app.quit(); } }
    ]));
  } catch {}
}

function canCreateTray(platform = process.platform, env = process.env) {
  const e = env && typeof env === 'object' ? env : {};
  if (isEnvTruthy(e.EASYPLAY_SMOKE) || isEnvTruthy(e.EASYPLAY_DISABLE_TRAY) || isEnvTruthy(e.EASYPLAY_HEADLESS)) return false;
  if (platform === 'linux') {
    const hasDisplay = Boolean(e.DISPLAY || e.WAYLAND_DISPLAY);
    if (!hasDisplay) return false;
    // Headless Xvfb / CI environments often set DISPLAY without a desktop session or D-Bus status notifier host.
    const hasDesktopHost = Boolean(
      e.DBUS_SESSION_BUS_ADDRESS || e.XDG_CURRENT_DESKTOP || e.DESKTOP_SESSION || e.XDG_SESSION_DESKTOP
    );
    if (!hasDesktopHost) return false;
  }
  return true;
}

function setupTray() {
  if (tray || !canCreateTray(process.platform, process.env)) return;
  if (typeof Tray !== 'function' || typeof nativeImage?.createFromPath !== 'function') return;
  let created = null;
  try {
    const iconPath = resolveTrayIconPath();
    const img = iconPath ? nativeImage.createFromPath(iconPath) : null;
    if (!img || img.isEmpty()) return;
    const size = process.platform === 'darwin' ? 18 : 24;
    const trayImg = img.resize({ width: size, height: size });
    if (process.platform === 'darwin' && typeof trayImg.setTemplateImage === 'function') {
      trayImg.setTemplateImage(true);
    }
    created = new Tray(trayImg);
    tray = created;
    refreshTrayMenu();
    tray.on('click', () => { refreshTrayMenu(); if (process.platform !== 'darwin') showMainWindow(); });
    tray.on('right-click', refreshTrayMenu);
    tray.on('double-click', showMainWindow);
    if (!trayRefreshTimer) { trayRefreshTimer = setInterval(refreshTrayMenu, 60_000); trayRefreshTimer.unref?.(); }
  } catch {
    if (created) { try { created.destroy(); } catch {} }
    tray = null;
  }
}

function loadWindowState() {
  const fb = { width: 1360, height: 840, maximized: false };
  const raw = readJson('window-state.json');
  if (!raw) return fb;
  const width = Math.max(380, Number(raw.width) || fb.width);
  const height = Math.max(540, Number(raw.height) || fb.height);
  const x = typeof raw.x === 'number' && Number.isFinite(raw.x) ? raw.x : undefined;
  const y = typeof raw.y === 'number' && Number.isFinite(raw.y) ? raw.y : undefined;
  const maximized = Boolean(raw.maximized);
  if (x !== undefined && y !== undefined) {
    const fits = screen.getAllDisplays().some((d) => {
      const b = d.workArea || d.bounds;
      return x < b.x + b.width - 80 && x + width > b.x + 80 && y < b.y + b.height - 80 && y + height > b.y + 80;
    });
    if (!fits) return { width, height, maximized };
  }
  return { width, height, x, y, maximized };
}

function saveWindowStateNow(targetWin) {
  if (!targetWin || targetWin.isDestroyed()) return Promise.resolve();
  try {
    const maximized = targetWin.isMaximized();
    const fullScreen = typeof targetWin.isFullScreen === 'function' && targetWin.isFullScreen();
    const useNormal = (maximized || fullScreen) && typeof targetWin.getNormalBounds === 'function';
    const { x, y, width, height } = useNormal ? targetWin.getNormalBounds() : targetWin.getBounds();
    return writeJsonAsync('window-state.json', { x, y, width, height, maximized });
  } catch {
    return Promise.resolve();
  }
}

async function syncSiteProxy(ses, srvHandle) {
  if (!ses || !srvHandle?.ctx) return;
  try {
    const s = srvHandle.ctx.settings.get(), ws = srvHandle.ctx.warp.status();
    const bypass = ['<local>', '127.0.0.1', 'localhost'];
    for (const [host, rule] of Object.entries(s.siteRules ?? {})) if (rule?.warp === false && host) bypass.push(host, `*.${host}`);
    const proxyBypassRules = bypass.join(';');
    const cfg = ws.running && s.warpBrowser !== false
      ? { proxyRules: ws.httpUrl || 'http://127.0.0.1:40001', proxyBypassRules }
      : s.proxyUrl ? { proxyRules: s.proxyUrl, proxyBypassRules } : { mode: 'direct' };
    const key = JSON.stringify(cfg);
    if (key === lastProxyKey) return;
    await ses.setProxy(cfg);
    lastProxyKey = key;
  } catch {}
}

// ---- stream capture, failover chain & site-browser windows ----
const serializeCaptured = () => { const out = []; for (const tab of siteTabs.values()) out.push(...tab.captured); return out; };
const captureBest = (tab) => { const best = tab.sniffer.best(); if (best) pushCaptured(tab, best); };

function pushCaptured(tab, hit) {
  if (!hit?.url || isBlockedSiteRequestUrl(hit.url) || tab.captured.some((s) => s.url === hit.url) || (serverOrigin && isSameOriginUrl(hit.url, serverOrigin))) return;
  const pageOrigin = tab.ownerOrigin !== undefined ? tab.ownerOrigin : safeOrigin(tab.pageUrl);
  const hitH = hit.headers && typeof hit.headers === 'object' ? hit.headers : {};
  const effReferer = hitH.referer || pageOrigin;
  const effOrigin = hitH.origin || (effReferer ? safeOrigin(effReferer) : '') || pageOrigin;
  const detected = core.detectStreamType(hit.url);
  const entry = {
    url: hit.url,
    type: hit.dash ? 'dash' : detected === 'unknown' ? (String(hit.url).toLowerCase().includes('.flv') ? 'ts' : 'hls') : detected,
    label: 'Captured',
    headers: { 'user-agent': SITE_UA, ...hitH, ...(effReferer ? { referer: effReferer } : {}), ...(effOrigin ? { origin: effOrigin } : {}) }
  };
  tab.captured.push(entry);
  if (!tab.racing) execSite(tab.wc, `if (window.__easyplayCount) window.__easyplayCount.textContent = '${tab.captured.length} streams · easyPLAY browser';`);
  try { tab.onStream?.(entry, tab); } catch {}
  if (tab.racing || !win || win.isDestroyed()) return;
  sendWin('easyplay:captured-streams', serializeCaptured());
  const host = tab.ownerHost !== undefined ? tab.ownerHost : safeHost(tab.pageUrl);
  if (!tab.autoPlay || (host && tab.siteRules?.[host]?.nativePlayer === false) || hit.url === tab.autoHanded) return;
  tab.autoHanded = hit.url;
  if (tab.chain?.active) armChainTimer(tab, 15000);
  if (tab.win && !tab.win.isDestroyed()) tab.win.hide();
  execSite(tab.wc, "document.querySelectorAll('video').forEach(function(v){try{v.pause();}catch(e){}})");
  showMainWindow();
  sendWin('easyplay:site-stream', {
    url: hit.url, type: entry.type, headers: entry.headers, subtitles: tab.sniffer.subtitles(),
    title: tab.autoTitle || 'Playing from site',
    ...(host ? { site: host } : {}), ...(tab.siteUrl ? { siteUrl: tab.siteUrl } : {}),
    ...(tab.pageUrl ? { pageUrl: tab.pageUrl } : {}), ...(tab.meta && typeof tab.meta === 'object' ? tab.meta : {})
  });
}

function armChainTimer(tab, ms) {
  if (!tab.chain) return;
  clearTimeout(tab.chain.timer);
  tab.chain.timer = setTimeout(() => chainNext(tab), ms);
}

function chainNext(tab) {
  if (!tab.chain?.active) return;
  clearTimeout(tab.chain.timer);
  const sites = tab.chain.sites;
  tab.chain.idx += 1;
  if (tab.chain.idx >= sites.length) {
    tab.chain.active = false;
    sendWin('easyplay:chain-done', { ok: false });
    try { if (tab.win && !tab.win.isDestroyed()) tab.win.close(); } catch {}
    return;
  }
  const site = sites[tab.chain.idx];
  Object.assign(tab, {
    siteUrl: site.url, autoTitle: `${tab.chain.title ?? ''} · ${site.host}`,
    searchTitle: site.search ? (site.query ?? tab.chain.title ?? '') : '', searchYear: tab.chain.year ?? '',
    autoChosen: false, autoHanded: ''
  });
  setTabPageUrl(tab, site.url);
  tab.sniffer.fresh();
  sendWin('easyplay:chain-progress', { idx: tab.chain.idx, total: sites.length, host: site.host });
  try { tab.wc.loadURL(site.url); armChainTimer(tab, 30000); } catch { chainNext(tab); }
}

function startSiteChain(list, title, year, blocklist, siteRules, meta) {
  if (chainTab) { stopChain(chainTab); destroyWin(chainTab.win); }
  const siteWin = openSiteWindow(list[0].url, { blocklist, siteRules: siteRules ?? {}, autoPlay: true, title: `${title} · ${list[0].host}`, meta: meta ?? null });
  const tab = siteTabs.get(siteWin.webContents.id);
  chainTab = tab;
  tab.chain = { sites: list, idx: 0, title, year: year ?? '', active: true, timer: null };
  tab.searchTitle = list[0].search ? (list[0].query ?? title) : '';
  tab.searchYear = year ?? '';
  sendWin('easyplay:chain-progress', { idx: 0, total: list.length, host: list[0].host });
  armChainTimer(tab, 30000);
  return siteWin;
}

function buildSiteBootstrapJs(lateHosts) {
  const safeLate = Array.isArray(lateHosts)
    ? lateHosts.filter((h) => typeof h === 'string' && h.length <= 128 && !HAS_CTRL_OR_NUL_RE.test(h)).slice(0, 500)
    : [];
  return `(() => {
    try {
      if (!Array.isArray(window.__apLate)) window.__apLate = ${safeJsonForJs(safeLate)};
      if (!window.__epDialogsSuppressed) {
        window.__epDialogsSuppressed = 1;
        window.open = () => null;
        window.alert = () => undefined;
        window.confirm = () => false;
        window.prompt = () => null;
      }
    } catch {}
  })();`;
}

function injectFrame(frame) {
  const { frameJs, rolesJs, spatnavJs } = getSiteAssets();
  if (!frameJs || !frame || typeof frame.executeJavaScript !== 'function') return;
  try {
    // Bundle all site helper scripts into a single idempotent IPC call per frame.
    const bundled = `if(!window.__epFrameInjected){window.__epFrameInjected=1;${buildSiteBootstrapJs(lateHostsCache)};${rolesJs || ''};${spatnavJs || ''};${frameJs}}`;
    frame.executeJavaScript(bundled, true).catch(() => undefined);
    if (Array.isArray(frame.frames)) {
      for (const child of frame.frames) injectFrame(child);
    }
  } catch {}
}

function attachSessionHandlers(ses) {
  const Sniffer = loadSniffer();
  try { ses.setPermissionRequestHandler((_wc, _perm, cb) => cb(false)); } catch {}
  try { if (typeof ses.setPermissionCheckHandler === 'function') ses.setPermissionCheckHandler(() => false); } catch {}

  ses.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] }, (details, callback) => {
    const tab = siteTabs.get(details.webContentsId);
    // Parse details.url ONCE; unconditionally isolate SITE_PARTITION (including ServiceWorkers / unregistered frames)
    // from every loopback, unspecified, link-local, and cloud metadata target.
    const reqUrl = parseAllowedSiteUrl(details.url);
    if (!reqUrl) {
      if (tab) tab.blocked++;
      return callback({ cancel: true });
    }
    if (!tab) return callback({ cancel: false });
    const reqHost = reqUrl.hostname.toLowerCase();
    const reqHostNoWww = reqHost.startsWith('www.') ? reqHost.slice(4) : reqHost;
    const ownerHost = tab.ownerHost !== undefined ? tab.ownerHost : safeHost(tab.pageUrl);
    const rules = tab.siteRules || {};
    const exempt = (ownerHost && rules[ownerHost]?.adblock === false) || rules[reqHost]?.adblock === false || rules[reqHostNoWww]?.adblock === false;
    const blocked = !exempt && (core.isBlockedUrl(details.url) || tab.blocklist.blocked(reqHost));
    if (blocked) { tab.blocked++; return callback({ cancel: true }); }
    if (tab.lightweight) {
      const { resourceType: rt, url: u } = details;
      if (LW_RT_BLOCK.has(rt) || (rt === 'image' && !core.isImageStreamUrl(u) && !core.isLikelyMediaUrl(u)) || LW_EXT_RE.test(u) || LW_TRACKER_RE.test(u) || (LW_SEG_RE.test(u) && !LW_MEDIA_EXT_RE.test(u))) {
        return callback({ cancel: true });
      }
    }
    if (Sniffer && (reqUrl.protocol === 'http:' || reqUrl.protocol === 'https:') && core.isLikelyMediaUrl(details.url)) {
      const headers = {};
      for (const [k, v] of Object.entries(details.requestHeaders ?? {})) {
        const kk = k.toLowerCase();
        if (kk === 'referer' || kk === 'user-agent' || kk === 'cookie') headers[kk] = v;
      }
      tab.sniffer.request(details.url, headers, (hit) => pushCaptured(tab, hit));
      captureBest(tab);
    }
    callback({ cancel: false });
  });

  ses.webRequest.onHeadersReceived({ urls: ['http://*/*', 'https://*/*'] }, (details, callback) => {
    const tab = siteTabs.get(details.webContentsId);
    if (tab && Sniffer && details.url && details.url !== tab.pageUrl) {
      const p = details.url.split('?')[0].toLowerCase();
      const rh = details.responseHeaders ?? {};
      const getH = (k) => { const key = Object.keys(rh).find((x) => x.toLowerCase() === k); return key ? String(Array.isArray(rh[key]) ? rh[key][0] : rh[key]) : ''; };
      const ct = getH('content-type').toLowerCase();
      const pageRef = tab.ownerOrigin !== undefined ? tab.ownerOrigin : safeOrigin(tab.pageUrl);
      if ((details.statusCode ?? 200) < 400 && (/mpegurl/i.test(ct) || /application\/dash\+xml/i.test(ct))) {
        tab.sniffer.manifest(details.url, /dash\+xml/i.test(ct), { 'user-agent': SITE_UA, ...(pageRef ? { referer: pageRef } : {}) });
        captureBest(tab);
      } else if (VIDEO_EXT_RE.test(p) || VIDEO_CT_RE.test(ct)) {
        const range = getH('content-range');
        const size = range.includes('/') ? Number(range.slice(range.lastIndexOf('/') + 1).trim()) || 0 : Number(getH('content-length')) || 0;
        if (size > 0 && tab.sniffer.noteMovieSize(details.url, size, pageRef ? { referer: pageRef, 'user-agent': SITE_UA } : {})) captureBest(tab);
      }
    }
    callback({ cancel: false });
  });

  ses.webRequest.onBeforeSendHeaders({ urls: ['http://*/*', 'https://*/*'] }, (details, callback) => {
    const tab = siteTabs.get(details.webContentsId);
    const headers = { ...details.requestHeaders };
    if (tab) {
      headers['user-agent'] = headers['user-agent'] || SITE_UA;
      const ref = tab.ownerOrigin !== undefined ? tab.ownerOrigin : safeOrigin(tab.pageUrl);
      if (ref && !headers.Referer && !headers.referer && isSameOriginUrl(details.url, ref)) headers.Referer = `${ref}/`;
    }
    callback({ requestHeaders: headers });
  });
}

function openSiteWindow(url, opts = {}) {
  const autoPlay = opts.autoPlay !== false;
  const autoStart = opts.autoStart !== undefined ? Boolean(opts.autoStart) : Boolean(opts.title);
  if (autoStart && !opts.keepHidden) pruneHiddenSiteWins();

  const siteIcon = resolveAppIcon();
  const siteWin = new BrowserWindow({
    width: 1240, height: 820, show: opts.show !== false, title: 'easyPLAY — site browser',
    ...(siteIcon ? { icon: siteIcon } : {}), autoHideMenuBar: true,
    webPreferences: {
      partition: SITE_PARTITION,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      ...(opts.racing ? { backgroundThrottling: false } : {}),
      preload: path.join(__dirname, 'site-preload.cjs')
    }
  });
  const wc = siteWin.webContents;
  const blockUnsafeSiteNav = (ev, u) => { if (!HTTP_RE.test(String(u || '')) || isBlockedSiteRequestUrl(u)) ev.preventDefault(); };
  wc.setWindowOpenHandler(() => ({ action: 'deny' }));
  wc.on('will-navigate', blockUnsafeSiteNav);
  wc.on('will-redirect', blockUnsafeSiteNav);

  const SnifferCtor = loadSniffer();
  const tab = {
    captured: [], blocked: 0, wc, win: siteWin, siteUrl: url, pageUrl: url, ownerHost: '', ownerOrigin: '',
    blocklist: opts.blocklist ?? { blocked: () => false }, siteRules: opts.siteRules ?? null, meta: opts.meta ?? null,
    sniffer: SnifferCtor ? new SnifferCtor() : DUMMY_SNIFFER, sites: [], autoPlay, autoStart,
    autoTitle: String(opts.title ?? ''), autoChosen: false, autoHanded: '',
    searchTitle: String(opts.search ?? ''), searchYear: String(opts.year ?? ''),
    chain: null, timers: [], lightweight: Boolean(opts.lightweight), racing: Boolean(opts.racing),
    onStream: typeof opts.onStream === 'function' ? opts.onStream : null
  };
  setTabPageUrl(tab, url);
  siteTabs.set(wc.id, tab);

  wc.on('dom-ready', () => {
    try { if (wc.mainFrame) injectFrame(wc.mainFrame); } catch {}
  });
  wc.on('did-frame-navigate', (_e, _u, _httpCode, _httpStatus, isMainFrame, pid, rid) => {
    try {
      const frame = typeof wc.frameAt === 'function' ? wc.frameAt(pid, rid) : null;
      if (frame) injectFrame(frame);
      else if (isMainFrame && wc.mainFrame) injectFrame(wc.mainFrame);
    } catch {
      if (isMainFrame && wc.mainFrame) injectFrame(wc.mainFrame);
    }
  });
  wc.on('did-frame-finish-load', (_e, isMainFrame, pid, rid) => {
    try { const frame = wc.frameAt(pid, rid); if (frame) injectFrame(frame); } catch { if (isMainFrame) injectFrame(wc.mainFrame); }
    if (!isMainFrame) addTabTimer(tab, () => { if (!tab.autoHanded) execSite(tab.wc, "postMessage({fp:'probe'},'*')"); }, 1200);
  });
  wc.on('did-fail-load', (_e, code, _d, _u, isMain) => { if (isMain && tab.chain?.active && code !== -3) chainNext(tab); });

  if (autoStart) {
    let armedNav = '';
    const armAutoStart = () => {
      const navKey = tab.pageUrl || url;
      if (armedNav === navKey) return;
      armedNav = navKey;
      const sq = tab.searchTitle ?? '';
      const { autoSearchJs } = getSiteAssets();
      if (sq && autoSearchJs) addTabTimer(tab, () => execSite(wc, `(${autoSearchJs})(${safeJsonForJs(sq)}, ${safeJsonForJs(tab.searchYear ?? '')}, false)`), 1800);
      const slow = Boolean(sq);
      const fastLw = tab.lightweight && !slow;
      for (const ms of fastLw ? [150, 700, 1800, 3500] : [slow ? 6000 : 2500]) {
        addTabTimer(tab, () => { if (!fastLw || !tab.autoHanded) execSite(wc, "postMessage({fp:'play'},'*')"); }, ms);
      }
      for (const ms of fastLw ? [900, 2600] : (slow ? [7000, 11000] : [4000, 6500])) {
        addTabTimer(tab, () => { if (!fastLw || !tab.autoHanded) execSite(wc, `postMessage({fp:'servers',gen:'${Date.now()}-${ms}'},'*')`); }, ms);
      }
      if (tab.chain?.active) {
        clearTimeout(tab.chain.timer);
        tab.chain.timer = setTimeout(() => { if (!tab.sniffer.best() && !tab.sites.length) chainNext(tab); }, slow ? 12000 : 8000);
        addTabTimer(tab, () => {
          if (!tab.chain?.active || tab.autoHanded || tab.wc.isDestroyed()) return;
          wc.executeJavaScript(DEAD_PAGE_PROBE_JS, true).then((page) => {
            if (page && !page.video && tab.chain?.active && !tab.autoHanded && DEAD_PAGE_RE.test(String(page.text ?? ''))) chainNext(tab);
          }).catch(() => undefined);
        }, slow ? 4500 : 2500);
      }
    };
    wc.on('dom-ready', armAutoStart);
    wc.on('did-finish-load', armAutoStart);
  }

  const onNav = (_e, navUrl) => {
    setTabPageUrl(tab, navUrl);
    tab.autoHanded = '';
    tab.sniffer.rearm?.();
    tab.sniffer.page(navUrl);
  };
  wc.on('did-navigate', onNav);
  wc.on('did-navigate-in-page', onNav);
  wc.on('destroyed', () => {
    clearTabTimers(tab);
    stopChain(tab);
    if (chainTab === tab) chainTab = null;
    siteTabs.delete(wc.id);
  });

  const ses = siteSession ?? session.fromPartition(SITE_PARTITION);
  void syncSiteProxy(ses, handle).finally(() => { if (!siteWin.isDestroyed()) siteWin.loadURL(url); });
  return siteWin;
}

// ---- desktop multi-site racer ----
const byScore = (a, b) => b.score - a.score;
const siteKey = (s) => `${core.cleanHost(s.host)}|${s.search ? 's' : 'd'}`;
const stripWinId = (c) => { const { _winId, ...clean } = c; return clean; };
const pickTop = (list) => list.reduce((b, c) => (!b || c.score > b.score ? c : b), null);

function dedupeRaceSites(sites) {
  const out = [], seen = new Set();
  for (const s of sites) {
    const host = s.host || core.cleanHost(s.url);
    const key = `${core.cleanHost(host)}|${s.search ? 's' : 'd'}`;
    if (!seen.has(key)) { seen.add(key); out.push({ ...s, host }); }
  }
  return out;
}

function resolveStickyMatch(payload, deduped, titleSources) {
  const stickyKey = [payload?.titleKey, payload?.imdb, payload?.tmdb].find((k) => k && titleSources[k]);
  const sticky = stickyKey ? titleSources[stickyKey] : null;
  const sameTarget = Boolean(sticky && (!payload?.titleKey || String(stickyKey) === payload.titleKey));
  const preferredHost = payload?.preferredHost || sticky?.host || '';
  const preferredUrl = payload?.preferredUrl || (sameTarget ? sticky?.pageUrl || sticky?.siteUrl || '' : '');
  if (payload?.skipSticky || (!preferredUrl && !preferredHost)) return { preferredUrl, match: null };
  const prefH = core.cleanHost(preferredHost);
  const prefStem = core.siteStem(prefH);
  const match =
    deduped.find((s) => preferredUrl && s.url === preferredUrl) ??
    deduped.find((s) => { const h = core.cleanHost(s.host); return Boolean(prefH && (h === prefH || (prefStem && core.siteStem(h) === prefStem))); }) ??
    (preferredUrl && HTTP_RE.test(preferredUrl) && !isBlockedSiteRequestUrl(preferredUrl) ? { url: preferredUrl, host: prefH || core.cleanHost(preferredUrl) } : null);
  return { preferredUrl, match };
}

async function attachSiteCookies(url, headers, signal) {
  if (headers.cookie) return;
  try {
    const ses = siteSession ?? session.fromPartition(SITE_PARTITION);
    const cookies = await Promise.race([ses.cookies.get({ url }), sleep(120, signal).then(() => [])]);
    if (Array.isArray(cookies) && cookies.length) headers.cookie = cookies.map((c) => `${c.name}=${c.value}`).join('; ');
  } catch {}
}

function runRaceTab(ctx, item, via, timeoutMs, signal, onCandidate) {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve(null);
    let done = false, bestLocal = null, wasChallenged = false, siteWin = null, tabRef = null;
    const probed = new Set(), pending = [];
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      if (!bestLocal && siteWin) {
        ctx.raceWins.delete(siteWin.id);
        destroyWin(siteWin);
        siteWin = null;
      }
      resolve({ best: bestLocal, challenged: wasChallenged, win: siteWin, tab: tabRef });
    };
    signal.addEventListener('abort', finish, { once: true });
    const timer = setTimeout(finish, timeoutMs);

    const handleCandidate = (entry, tab) => {
      tabRef = tab;
      if (!entry?.url || probed.has(entry.url) || signal.aborted) return;
      probed.add(entry.url);
      pending.push((async () => {
        const headers = entry.headers ? { ...entry.headers } : {};
        await attachSiteCookies(entry.url, headers, signal);
        const cand = await ctx.racer.probeAndScore(
          { ...entry, headers, subtitles: tab.sniffer.subtitles() },
          { host: item.host, siteUrl: item.url, pageUrl: tab.pageUrl || item.url, via, startedAt: ctx.t0, maxQuality: ctx.maxQuality, autoPlayProfile: ctx.autoPlayProfile, has4kHint: Boolean(item.has4k), signal, timeoutMs: 1800, allowBrowserFallback: true }
        );
        if (!cand) return;
        cand._winId = siteWin ? siteWin.id : 0;
        if (!bestLocal || cand.score > bestLocal.score) bestLocal = cand;
        onCandidate?.(cand);
        const tabPeak = ctx.maxQuality > 0 ? Math.min(ctx.maxQuality, 2160) : 2160;
        const tabInstant = item.has4k && tabPeak >= 2160 ? cand.qualityHeight >= 2160 : cand.qualityHeight >= Math.min(tabPeak, 1080);
        if (tabInstant) void Promise.allSettled(pending).then(finish);
      })().catch(() => undefined));
    };

    siteWin = openSiteWindow(item.url, {
      blocklist: handle?.ctx?.blocklist, siteRules: ctx.siteRules, autoPlay: true, autoStart: true,
      title: ctx.title ? `${ctx.title} · ${item.host}` : item.host, search: item.search ? (item.query ?? ctx.title) : '',
      year: ctx.year, meta: ctx.meta, show: false, keepHidden: true, lightweight: true, racing: true, onStream: handleCandidate
    });
    const wc = siteWin.webContents;
    ctx.raceWins.set(siteWin.id, siteWin);
    tabRef = siteTabs.get(wc.id);

    wc.on('did-finish-load', () => {
      if (done || signal.aborted || siteWin.isDestroyed()) return;
      wc.executeJavaScript(CHALLENGE_PROBE_JS, true).then((info) => {
        if (info && !done && !signal.aborted && (info.form || CHALLENGE_RE.test(`${info.title} ${info.text}`))) {
          wasChallenged = true;
          ctx.racer.recordHostOutcome(item.host, 'challenged');
          finish();
        }
      }).catch(() => undefined);
    });
    wc.once('did-fail-load', (_ev, code, _d, _u, isMain) => { if (isMain && code !== -3) finish(); });
    siteWin.once('closed', () => { ctx.raceWins.delete(siteWin.id); finish(); });
  });
}

function startDesktopRace(payload, opts = {}) {
  const racer = handle?.ctx?.racer;
  const t0 = Date.now();
  const raceId = `drace-${t0}-${Math.random().toString(36).slice(2, 7)}`;
  const rawSites = Array.isArray(payload?.sites) ? payload.sites.filter((s) => s && typeof s.url === 'string' && HTTP_RE.test(s.url) && !isBlockedSiteRequestUrl(s.url)) : [];
  const settingsNow = handle?.ctx?.settings?.get?.() ?? {};
  const configuredAddons = (Array.isArray(payload?.streamAddons) ? payload.streamAddons : (Array.isArray(settingsNow.streamAddons) ? settingsNow.streamAddons : [])).filter((u) => typeof u === 'string' && HTTP_RE.test(u));
  const hasNuvioPlugins = Boolean(Array.isArray(settingsNow.nuvioRepos) && settingsNow.nuvioRepos.some((r) => r && r.enabled !== false && Array.isArray(r.plugins) && r.plugins.some((p) => p && p.enabled !== false)));
  const hasAddonTargets = (configuredAddons.length > 0 || hasNuvioPlugins) && Boolean(payload?.imdb || payload?.tmdb);
  const enumerate = Boolean(payload?.enumerate);
  const maxResults = Math.max(1, Math.min(30, Number(payload?.maxResults ?? (enumerate ? 16 : 4)) || (enumerate ? 16 : 4)));
  const maxQuality = Number(payload?.maxQuality ?? settingsNow.maxQuality ?? 0) || 0;
  const autoPlayProfile = (payload?.autoPlayProfile && typeof payload.autoPlayProfile === 'object')
    ? payload.autoPlayProfile
    : (settingsNow.autoPlayProfile && typeof settingsNow.autoPlayProfile === 'object' ? settingsNow.autoPlayProfile : undefined);
  const cacheKey = String(payload?.cacheKey ?? '');
  const ac = new AbortController(), state = { warm: Boolean(opts.warm) }, raceWins = new Map();
  const clearRaceWins = () => { for (const [wid, sw] of [...raceWins.entries()]) { destroyWin(sw); raceWins.delete(wid); } };
  const ctx = {
    racer, t0, maxQuality, autoPlayProfile, siteRules: settingsNow.siteRules ?? {},
    title: String(payload?.title ?? ''), year: String(payload?.year ?? ''), meta: payload?.meta ?? null, raceWins
  };

  const execute = async () => {
    const deduped = dedupeRaceSites(rawSites);
    const { preferredUrl, match: stickyMatch } = resolveStickyMatch(payload, deduped, settingsNow.titleSources ?? {});
    let tried = 0, notifyHttp = null;
    const verified = [], bgPromises = [], targetH = maxQuality > 0 ? Math.min(maxQuality, 1080) : 1080;
    const peakH = maxQuality > 0 ? Math.min(maxQuality, 2160) : 2160;
    const has4kPotential = (maxQuality === 0 || maxQuality >= 2160) && deduped.some((s) => Boolean(s.has4k));
    const instantTargetH = has4kPotential ? peakH : targetH;
    const failRes = (error) => ({ ok: false, raceId, backups: [], tried, elapsedMs: Date.now() - t0, error });
    if (!racer || (!deduped.length && !preferredUrl && !hasAddonTargets)) return failRes('No candidate sites');
    if (!state.warm) pruneHiddenSiteWins();

    const addVerified = (c) => { if (!verified.some((v) => v.url === c.url)) verified.push(c); };
    const onWin = (host, cand, notify = true) => {
      racer.recordHostOutcome(host, 'win', cand.elapsedMs, cand.qualityHeight);
      addVerified(cand);
      if (notify) notifyHttp?.();
    };
    const emitRace = (activeHosts) => {
      if (state.warm) return;
      const top = pickTop(verified);
      const streams = verified.length ? [...verified].sort(byScore).slice(0, 16).map(stripWinId) : undefined;
      sendWin('easyplay:race-progress', {
        raceId, activeHosts, tried, total: Math.max(1, deduped.length),
        bestQuality: top?.qualityLabel ?? '', bestHost: top?.host ?? '', elapsedMs: Date.now() - t0,
        ...(streams ? { streams } : {})
      });
    };
    const adoptTab = (winObj, tabObj, url) => {
      if (state.warm || !winObj) return;
      raceWins.delete(winObj.id);
      const tab = tabObj || siteTabs.get(winObj.webContents.id);
      if (tab) { Object.assign(tab, { racing: false, lightweight: false, onStream: null, autoHanded: url }); chainTab = tab; }
    };
    const winRes = (raw, extra = {}, backupsSrc = verified) => {
      const winner = stripWinId(raw);
      const backups = [...backupsSrc].sort(byScore).filter((v) => v.url !== winner.url).slice(0, enumerate ? maxResults : 4).map(stripWinId);
      if (!enumerate) racer.putCache(cacheKey, winner, backups);
      return { ok: true, raceId, winner, backups, tried: Math.max(tried, 1), elapsedMs: Date.now() - t0, ...extra };
    };
    const checkInstantWin = () => {
      if (enumerate || ac.signal.aborted) return null;
      const top = pickTop(verified.filter((v) => v.qualityHeight >= instantTargetH));
      return top ? winRes(top) : null;
    };

    try {
      // 1. Hot cache hit
      if (!enumerate && cacheKey && !payload?.forceFresh && !ac.signal.aborted) {
        const hit = await racer.checkCache(cacheKey, maxQuality, t0, ac.signal);
        if (hit) return { ok: true, raceId, winner: hit.winner, backups: hit.backups, tried: Math.max(tried, 1), elapsedMs: hit.winner.elapsedMs, fromCache: true };
      }

      // 2. Tier-0: Direct Stremio Stream Addons (0-browser ~150-350ms)
      if (typeof racer.tryStreamAddons === 'function' && hasAddonTargets && !ac.signal.aborted) {
        tried += configuredAddons.length;
        const addonP = racer.tryStreamAddons({
          sites: deduped, imdb: payload.imdb, tmdb: payload.tmdb, mediaType: payload.mediaType,
          season: payload.season, episode: payload.episode,
          streamAddons: configuredAddons,
          autoPlayProfile,
          enumerate,
          maxResults
        }, t0, maxQuality, ac.signal, (c) => { addVerified(c); emitRace([]); notifyHttp?.(); }).catch(() => undefined);
        bgPromises.push(addonP);
        await Promise.race([addonP, sleep(deduped.length > 0 ? 350 : 2800, ac.signal)]);
        const instant = checkInstantWin();
        if (instant) return instant;
      }

      // 3. Sticky remembered source hedged against full race
      const skipped = new Set();
      if (!enumerate && stickyMatch && !racer.isChallenged(stickyMatch.host) && racer.hostPriority(stickyMatch.host) >= 0) {
        tried += 1;
        const matchKey = siteKey(stickyMatch);
        skipped.add(matchKey);
        emitRace([stickyMatch.host]);
        const stickyP = (async () => {
          let cand = racer.isKnownBrowserOnly?.(stickyMatch.host) ? null : await racer.tryHttpSite(stickyMatch, t0, maxQuality, ac.signal, undefined, autoPlayProfile);
          let winObj = null, tabObj = null;
          if (cand) cand.via = 'sticky';
          else if (!ac.signal.aborted) {
            const res = await runRaceTab(ctx, stickyMatch, 'sticky', stickyMatch.search ? 11000 : 9000, ac.signal);
            if (res?.best) ({ best: cand, win: winObj, tab: tabObj } = res);
          }
          return { cand, win: winObj, tab: tabObj };
        })();

        const hedgeMs = Math.max(200, Number(payload?.stickyHedgeMs ?? 750) || 750);
        const hedged = deduped.some((s) => siteKey(s) !== matchKey)
          ? await Promise.race([stickyP.then((res) => ({ done: true, res })), sleep(hedgeMs, ac.signal).then(() => ({ done: false, res: null }))])
          : { done: true, res: await stickyP };

        if (hedged.done && hedged.res?.cand && !ac.signal.aborted) {
          adoptTab(hedged.res.win, hedged.res.tab, hedged.res.cand.url);
          racer.recordHostOutcome(stickyMatch.host, 'win', hedged.res.cand.elapsedMs, hedged.res.cand.qualityHeight);
          return winRes(hedged.res.cand, { stickyHit: true }, []);
        }
        if (!hedged.done) {
          bgPromises.push(stickyP.then((res) => { if (res?.cand && !ac.signal.aborted) onWin(stickyMatch.host, res.cand); }).catch(() => undefined));
        } else {
          if (!ac.signal.aborted) racer.recordHostOutcome(stickyMatch.host, 'fail');
          clearRaceWins();
        }
      }

      // 4. Tier-1: Parallel HTTP race
      const remaining = deduped.filter((s) => !skipped.has(siteKey(s))).sort((a, b) => racer.hostPriority(b.host) - racer.hostPriority(a.host));
      const allStats = racer.getHostStats?.() ?? {};
      const httpTargets = remaining
        .filter((s) => !s.search && !racer.isKnownBrowserOnly?.(s.host))
        .sort((a, b) => (allStats[core.cleanHost(b.host)]?.httpWins ?? 0) - (allStats[core.cleanHost(a.host)]?.httpWins ?? 0))
        .slice(0, 8);
      const httpHits = new Set(), httpChallenged = new Set();

      if (httpTargets.length && !ac.signal.aborted) {
        tried += httpTargets.length;
        emitRace(httpTargets.slice(0, 4).map((s) => s.host));
        const httpPs = httpTargets.map((it) =>
          racer.tryHttpSite(it, t0, maxQuality, ac.signal, (h) => httpChallenged.add(core.cleanHost(h)), autoPlayProfile).then((c) => {
            if (c) { httpHits.add(core.cleanHost(c.host)); onWin(c.host, c); }
            return c;
          })
        );
        bgPromises.push(...httpPs);
        await Promise.race([Promise.allSettled(httpPs), sleep(180, ac.signal)]);
        const instant = checkInstantWin();
        if (instant) return instant;
      }

      // 5. Tier-2: Hidden Electron tab worker pool
      const queue = remaining.filter((s) => { const ch = core.cleanHost(s.host); return !httpHits.has(ch) && !httpChallenged.has(ch); }).slice(0, enumerate ? 10 : 12);
      const has4kContender = (maxQuality === 0 || maxQuality >= 1440) && queue.some((s) => Boolean(s.has4k));

      if (queue.length && !ac.signal.aborted) {
        const browserT0 = Date.now(), raceAc = new AbortController(), onParent = () => raceAc.abort();
        ac.signal.addEventListener('abort', onParent, { once: true });
        let raceDone = false, settleMode = 'none', graceTimer = null, budgetTimer = null, resolveRace, cursor = 0;
        const racePromise = new Promise((r) => { resolveRace = r; }), activeHosts = new Set();
        const finishRace = () => { if (raceDone) return; raceDone = true; clearTimeout(graceTimer); clearTimeout(budgetTimer); raceAc.abort(); resolveRace(); };
        const raceBudgetMs = enumerate
          ? Math.max(3000, Math.min(30000, Number(payload?.enumerateBudgetMs ?? 16000) || 16000))
          : Math.max(6000, Math.min(45000, Number(payload?.raceBudgetMs ?? 24000) || 24000));
        budgetTimer = setTimeout(finishRace, raceBudgetMs);
        const enumTarget = Math.min(maxResults, 6);
        const evaluate = () => {
          if (raceDone || !verified.length) return;
          if (enumerate) {
            if (verified.length >= enumTarget) { finishRace(); return; }
            if (verified.length >= 2 && settleMode === 'none') {
              settleMode = 'grace';
              graceTimer = setTimeout(finishRace, 3000);
            }
            return;
          }
          const top = pickTop(verified);
          if (top.qualityHeight >= 2160 || (maxQuality > 0 && top.qualityHeight >= maxQuality)) return finishRace();
          if (top.qualityHeight >= 1080 && top.ttfbMs <= 1200) {
            if (!has4kContender && (verified.length >= 2 || queue.length <= 1)) return finishRace();
            if (settleMode !== 'hd') { clearTimeout(graceTimer); settleMode = 'hd'; graceTimer = setTimeout(finishRace, has4kContender ? 350 : 80); }
          } else if (settleMode === 'none') {
            settleMode = 'grace';
            graceTimer = setTimeout(finishRace, payload?.graceMs != null ? Number(payload.graceMs) : (Date.now() - browserT0 > 2500 ? 350 : 450));
          }
        };

        notifyHttp = () => { emitRace([]); evaluate(); };
        if (verified.length) evaluate();

        const workers = Array.from({ length: Math.min(state.warm ? 2 : 4, queue.length) }, async () => {
          while (!raceDone && !raceAc.signal.aborted) {
            const it = queue[cursor++];
            if (!it) break;
            const ch = core.cleanHost(it.host);
            if (httpHits.has(ch) || httpChallenged.has(ch)) continue;
            tried += 1;
            activeHosts.add(it.host);
            emitRace([...activeHosts]);
            const res = await runRaceTab(ctx, it, 'browser', it.search ? 11000 : 9000, raceAc.signal, (cand) => {
              onWin(it.host, cand, false);
              emitRace([...activeHosts]);
              evaluate();
            });
            if (!res?.best && !res?.challenged && !raceAc.signal.aborted && !ac.signal.aborted) racer.recordHostOutcome(it.host, 'fail');
            activeHosts.delete(it.host);
          }
        });

        await Promise.race([Promise.allSettled(workers).then(() => Promise.allSettled(bgPromises)).then(finishRace), racePromise]);
        notifyHttp = null;
        ac.signal.removeEventListener('abort', onParent);
      } else if (bgPromises.length && !ac.signal.aborted) {
        await Promise.allSettled(bgPromises);
      }

      if (ac.signal.aborted || !verified.length) return failRes(ac.signal.aborted ? 'Race canceled' : 'No working stream found across sites');
      const top = pickTop(verified);
      if (!enumerate && top._winId && raceWins.has(top._winId)) adoptTab(raceWins.get(top._winId), null, top.url);
      return winRes(top, top.via === 'sticky' ? { stickyHit: true } : {});
    } finally {
      ac.abort();
      if (cacheKey && desktopInflight.get(cacheKey)?.id === raceId) desktopInflight.delete(cacheKey);
      if (activeRace?.id === raceId) activeRace = null;
      if (warmRaceHandle?.id === raceId) warmRaceHandle = null;
      clearRaceWins();
    }
  };

  const entry = { id: raceId, cacheKey, state, get aborted() { return ac.signal.aborted; }, cancel: () => { ac.abort(); clearRaceWins(); }, promise: null };
  entry.promise = execute();
  if (cacheKey && !enumerate) desktopInflight.set(cacheKey, entry);
  return entry;
}

// ---- application menu & main window ----
function installApplicationMenu() {
  try {
    const isMac = process.platform === 'darwin', sep = { type: 'separator' };
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      ...(isMac ? [{ label: app.name, submenu: [{ role: 'about' }, sep, { role: 'services' }, sep, { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' }, sep, { role: 'quit' }] }] : []),
      {
        label: 'Edit',
        submenu: [
          { role: 'undo' }, { role: 'redo' }, sep, { role: 'cut' }, { role: 'copy' }, { role: 'paste' },
          ...(isMac ? [{ role: 'pasteAndMatchStyle' }, { role: 'delete' }, { role: 'selectAll' }] : [{ role: 'delete' }, sep, { role: 'selectAll' }])
        ]
      },
      { label: 'View', submenu: [{ role: 'reload' }, { role: 'forceReload' }, { role: 'toggleDevTools' }, sep, { role: 'togglefullscreen' }] },
      ...(isMac ? [{ label: 'Window', submenu: [{ role: 'minimize' }, { role: 'zoom' }, sep, { role: 'front' }] }] : [])
    ]));
  } catch {}
}

function createWindow() {
  if (session?.defaultSession && serverOrigin && mainSessionAttachedOrigin !== serverOrigin) {
    attachMainSessionHandlers(session.defaultSession, serverOrigin, {
      scriptHashes: extractInlineScriptHashes(resolvedUiDir)
    });
    mainSessionAttachedOrigin = serverOrigin;
  }
  const st = loadWindowState();
  const appIcon = resolveAppIcon();
  win = new BrowserWindow({
    width: st.width, height: st.height, ...(st.x !== undefined && st.y !== undefined ? { x: st.x, y: st.y } : {}),
    ...(appIcon ? { icon: appIcon } : {}), minWidth: 380, minHeight: 540, backgroundColor: '#0E0C13',
    show: false, autoHideMenuBar: true, fullscreenable: true, title: 'easyPLAY',
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true }
  });
  const mainWin = win;
  let revealed = false;
  const revealWindow = () => {
    if (revealed || !mainWin || mainWin.isDestroyed()) return;
    revealed = true;
    clearTimeout(revealTimer);
    if (st.maximized) mainWin.maximize();
    mainWin.show();
  };
  const revealTimer = setTimeout(revealWindow, 2500);
  revealTimer.unref?.();
  mainWin.once('ready-to-show', revealWindow);

  let saveTimer = null;
  const scheduleSave = () => { clearTimeout(saveTimer); saveTimer = setTimeout(() => { void saveWindowStateNow(win); }, 350); };
  for (const ev of ['resize', 'move']) win.on(ev, scheduleSave);
  for (const ev of ['maximize', 'unmaximize']) win.on(ev, () => { void saveWindowStateNow(win); });
  win.on('close', (e) => {
    clearTimeout(saveTimer);
    void saveWindowStateNow(win);
    setPlaybackPowerSave(false);
    if (keepRunningInBackground && tray && !isQuitting && !closingServer) {
      e.preventDefault();
      closeSiteTabsAndRaces();
      void discordRpc.clear().catch(() => undefined);
      try { win.webContents.executeJavaScript("window.dispatchEvent(new CustomEvent('easyplay:pause'))").catch(() => undefined); } catch {}
      win.hide();
      refreshTrayMenu();
    } else {
      clearTimeout(revealTimer);
    }
  });
  win.on('closed', () => {
    clearTimeout(saveTimer);
    clearTimeout(revealTimer);
    deepLinkListenerReady = false;
    localDropListenerReady = false;
    setPlaybackPowerSave(false);
    void discordRpc.clear().catch(() => undefined);
    closeSiteTabsAndRaces();
    win = null;
  });

  const wc = win.webContents;
  const resetRenderState = () => {
    deepLinkListenerReady = false;
    localDropListenerReady = false;
    setPlaybackPowerSave(false);
    void discordRpc.clear().catch(() => undefined);
  };
  wc.on('will-navigate', (ev, u) => {
    if (!isAllowedNav(u, serverOrigin)) {
      ev.preventDefault();
      if (isSafeExternalOpenUrl(u)) void shell.openExternal(u).catch(() => undefined);
    }
  });
  wc.on('will-redirect', (ev, u) => { if (!isAllowedNav(u, serverOrigin)) ev.preventDefault(); });
  let renderCrashCount = 0;
  let lastRenderCrashAt = 0;
  wc.on('did-start-navigation', (_ev, _u, isInPlace, isMainFrame) => { if (isMainFrame && !isInPlace) resetRenderState(); });
  wc.on('render-process-gone', (_ev, details) => {
    resetRenderState();
    if (isQuitting || closingServer || details?.reason === 'clean-exit') return;
    if (!win || win.isDestroyed()) return;
    const nowTs = Date.now();
    if (nowTs - lastRenderCrashAt > 60_000) renderCrashCount = 0;
    renderCrashCount += 1;
    lastRenderCrashAt = nowTs;
    const reason = details?.reason || 'unknown';
    console.error(`[EasyPlay] main renderer process gone (${reason}, attempt ${renderCrashCount})`);
    if (renderCrashCount === 1) {
      try {
        if (serverOrigin) win.loadURL(`${serverOrigin}/`);
        else if (typeof win.reload === 'function') win.reload();
        else if (typeof wc.reload === 'function') wc.reload();
      } catch {}
      return;
    }
    const headless = isSmokeMode() || isEnvTruthy(process.env.EASYPLAY_HEADLESS) || isEnvTruthy(process.env.CI);
    if (!headless && typeof dialog?.showErrorBox === 'function') {
      try {
        dialog.showErrorBox(
          'easyPLAY',
          `The easyPLAY interface crashed repeatedly (${reason}). Please restart easyPLAY.`
        );
      } catch {}
    }
  });
  wc.on('destroyed', resetRenderState);
  wc.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    const keyLow = input.key.toLowerCase();
    if (input.key === 'F11' || (input.alt && input.key === 'Enter') || (process.platform === 'darwin' && input.meta && input.control && keyLow === 'f')) {
      event.preventDefault();
      if (!win.isDestroyed()) win.setFullScreen(!win.isFullScreen());
    } else if ((input.alt && input.key === 'ArrowLeft') || input.key === 'BrowserBack') {
      event.preventDefault();
      wc.executeJavaScript(BACK_JS).catch(() => undefined);
    } else if ((input.control || input.meta) && !input.alt && keyLow === 'f') {
      event.preventDefault();
      wc.executeJavaScript("if(!document.querySelector('.player')) location.hash = '/search'").catch(() => undefined);
    }
  });
  win.on('app-command', (_e, cmd) => { if (cmd === 'browser-backward' && win && !win.isDestroyed()) wc.executeJavaScript(BACK_JS).catch(() => undefined); });
  wc.on('context-menu', (_e, params) => {
    const hasSel = Boolean(params.selectionText?.trim());
    if (!params.isEditable && !hasSel) return;
    const f = params.editFlags ?? {};
    Menu.buildFromTemplate(params.isEditable ? [
      { role: 'undo', enabled: Boolean(f.canUndo) }, { role: 'redo', enabled: Boolean(f.canRedo) }, { type: 'separator' },
      { role: 'cut', enabled: Boolean(f.canCut) }, { role: 'copy', enabled: Boolean(f.canCopy) },
      { role: 'paste', enabled: Boolean(f.canPaste) }, { role: 'selectAll', enabled: Boolean(f.canSelectAll) }
    ] : [{ role: 'copy' }, { role: 'selectAll' }]).popup({ window: win });
  });
  wc.setWindowOpenHandler(({ url }) => { if (isSafeExternalOpenUrl(url)) void shell.openExternal(url).catch(() => undefined); return { action: 'deny' }; });
  wc.on('did-finish-load', () => { flushDeepLink(); flushLocalDrop(); });
  if (serverOrigin) win.loadURL(`${serverOrigin}/`);
}

// ---- IPC handlers ----
function registerIpc() {
  onMain('easyplay:open-site', (_e, payload) => {
    const isObj = Boolean(payload && typeof payload === 'object');
    const url = typeof payload === 'string' ? payload : payload?.url;
    if (typeof url !== 'string' || !HTTP_RE.test(url) || isBlockedSiteRequestUrl(url)) return;
    openSiteWindow(url, {
      blocklist: handle?.ctx?.blocklist, siteRules: handle?.ctx?.settings?.get()?.siteRules ?? {},
      autoPlay: isObj ? payload.autoPlay !== false : true,
      autoStart: isObj ? (payload.autoStart !== undefined ? Boolean(payload.autoStart) : Boolean(payload.title)) : false,
      title: isObj ? payload.title : '', search: isObj ? payload.search : '', year: isObj ? payload.year : '', meta: isObj ? payload.meta : null
    });
  });

  onMain('easyplay:open-site-chain', (_e, payload) => {
    const list = Array.isArray(payload?.sites) ? payload.sites.filter((s) => s && HTTP_RE.test(s.url) && !isBlockedSiteRequestUrl(s.url)) : [];
    if (list.length) startSiteChain(list, payload.title ?? '', payload.year ?? '', handle?.ctx?.blocklist, handle?.ctx?.settings?.get()?.siteRules ?? {}, payload.meta ?? null);
  });

  onMain('easyplay:site-only-fallback', () => {
    showSiteWins();
    eachSiteTab((t) => execSite(t.wc, "postMessage({fp:'release'},'*');postMessage({fp:'play'},'*')"));
  });
  onMain('easyplay:chain-cancel', () => {
    if (chainTab) { stopChain(chainTab); destroyWin(chainTab.win); }
    chainTab = null;
    sendWin('easyplay:chain-done', { ok: false, canceled: true });
  });
  onMain('easyplay:race-cancel', () => { if (activeRace) { activeRace.cancel(); activeRace = null; } });
  onMain('easyplay:race-warm-cancel', () => { if (warmRaceHandle) { warmRaceHandle.cancel(); warmRaceHandle = null; } });

  handleMain('easyplay:set-playback-active', (_e, active) => {
    return setPlaybackPowerSave(Boolean(active));
  }, false);
  handleMain('easyplay:get-lan-info', getLanInfo, null);
  handleMain('easyplay:consume-pending-deep-link', () => { deepLinkListenerReady = true; const next = pendingDeepLink; pendingDeepLink = ''; return next; }, '');
  handleMain('easyplay:set-discord-presence', async (_e, payload) => {
    try {
      if (payload == null) return await discordRpc.clear();
      if (typeof payload !== 'object') return false;
      return await discordRpc.setPresence(payload);
    } catch {
      return false;
    }
  }, false);
  handleMain('easyplay:get-hardware-caps', () => getHardwareCaps(), {
    gpuAccel: false, hevc: false, av1: false, hdr: false, platform: process.platform
  });
  handleMain('easyplay:open-local-files', async () => {
    try {
      const targetWin = win && !win.isDestroyed() ? win : undefined;
      const res = await dialog.showOpenDialog(targetWin, {
        title: 'Open Local Media',
        properties: ['openFile', 'multiSelections'],
        filters: LOCAL_DIALOG_FILTERS
      });
      if (!res || res.canceled || !Array.isArray(res.filePaths) || !res.filePaths.length) return [];
      return normalizeLocalFilePaths(res.filePaths, { allowAnyExt: true, requireAbsolute: true });
    } catch {
      return [];
    }
  }, []);
  onMain('easyplay:local-drop-raw', (_e, rawPaths) => {
    const files = normalizeLocalFilePaths(rawPaths, { allowAnyExt: false, requireAbsolute: true });
    if (!files.length) return;
    if (localDropListenerReady) sendWin('easyplay:local-drop', files);
    else pendingLocalDrop = files;
  });
  handleMain('easyplay:consume-pending-local-drop', () => {
    localDropListenerReady = true;
    const next = pendingLocalDrop;
    pendingLocalDrop = [];
    return next;
  }, []);

  handleMain('easyplay:race-warm', async (_e, payload) => {
    const racer = handle?.ctx?.racer;
    if (!racer) return { started: false, cached: false };
    const cacheKey = String(payload?.cacheKey ?? '');
    const maxQuality = Number(payload?.maxQuality ?? handle?.ctx?.settings?.get()?.maxQuality ?? 0) || 0;
    if (cacheKey) {
      const existing = desktopInflight.get(cacheKey);
      if (existing && !existing.aborted) return { started: false, cached: false, raceId: existing.id };
      const hit = await racer.checkCache(cacheKey, maxQuality, Date.now()).catch(() => null);
      if (hit) { racer.putCache(cacheKey, hit.winner, hit.backups); return { started: false, cached: true }; }
    }
    if (activeRace && !activeRace.aborted) return { started: false, cached: false };
    if (warmRaceHandle) { warmRaceHandle.cancel(); warmRaceHandle = null; }
    warmRaceHandle = startDesktopRace(payload, { warm: true });
    void warmRaceHandle.promise.catch(() => undefined);
    return { started: true, cached: false, raceId: warmRaceHandle.id };
  }, { started: false, cached: false });

  handleMain('easyplay:race-sites', async (_e, payload) => {
    const cacheKey = String(payload?.cacheKey ?? '');
    const existing = !payload?.forceFresh && !payload?.enumerate && cacheKey ? desktopInflight.get(cacheKey) : null;
    cancelRaces(existing && !existing.aborted ? existing.id : '');
    if (existing && !existing.aborted) {
      existing.state.warm = false;
      activeRace = existing;
      if (warmRaceHandle === existing) warmRaceHandle = null;
      return existing.promise;
    }
    activeRace = startDesktopRace(payload, { warm: false });
    return activeRace.promise;
  }, { ok: false, backups: [], tried: 0, elapsedMs: 0, error: 'Unauthorized sender' });

  onMain('easyplay:clear-captured', () => {
    eachSiteTab((t) => { t.captured.length = 0; t.sniffer?.fresh(); });
    sendWin('easyplay:captured-streams', []);
  });
  handleMain('easyplay:get-captured', serializeCaptured, []);
  onMain('easyplay:playing', () => {
    if (!chainTab?.chain?.active) return;
    stopChain(chainTab);
    let host = '';
    try { host = new URL(chainTab.pageUrl).hostname; } catch {}
    sendWin('easyplay:chain-done', { ok: true, host });
  });
  onMain('easyplay:play-failed', () => { if (chainTab?.chain?.active) chainNext(chainTab); });
  handleMain('easyplay:toggle-fullscreen', () => {
    if (!win || win.isDestroyed()) return false;
    const next = !win.isFullScreen();
    win.setFullScreen(next);
    return next;
  }, false);
  handleMain('easyplay:is-fullscreen', () => Boolean(win && !win.isDestroyed() && win.isFullScreen()), false);
  handleMain('easyplay:detect-external-players', async () => (await detectExternalPlayers()).map(({ id, name }) => ({ id, name })), []);
  handleMain('easyplay:open-external-player', (_e, opts) => launchExternalPlayer(opts), { ok: false, error: 'Unauthorized sender' });
  onMain('easyplay:show-site', showSiteWins);
  onMain('easyplay:scan-servers', () => eachSiteTab((t) => execSite(t.wc, "postMessage({fp:'servers',gen:Date.now()},'*')")));
  onMain('easyplay:choose-server', (_e, choice) => {
    if (!choice || typeof choice !== 'object') return;
    const msg = clickChoiceMsg(choice);
    eachSiteTab((t) => { t.autoHanded = ''; t.sniffer.switching(); t.sniffer.rearm?.(); execSite(t.wc, `postMessage(${msg},'*')`); });
  });

  // ---- updates (electron-updater; installed builds only) ----
  const runUpdate = async (fn) => {
    const updater = loadUpdater();
    if (!updater) return { ok: false, reason: 'updates only work in an installed build' };
    try { return await fn(updater); } catch (err) { return { ok: false, reason: String(err?.message || err).split('\n')[0] }; }
  };
  handleMain('easyplay:update-check', () => runUpdate(async (u) => {
    const res = await u.autoUpdater.checkForUpdates();
    const { available, version } = resolveUpdateAvailability(res, app.getVersion());
    return { ok: true, available, version };
  }), { ok: false, reason: 'unauthorized' });
  handleMain('easyplay:update-install', () => runUpdate(async (u) => {
    const res = await u.autoUpdater.checkForUpdates();
    const { available, version } = resolveUpdateAvailability(res, app.getVersion());
    if (!available) {
      return { ok: false, reason: version ? `Already up to date (v${app.getVersion()})` : 'No update available' };
    }
    await u.autoUpdater.downloadUpdate();
    isQuitting = true;
    u.autoUpdater.quitAndInstall(false, true);
    return { ok: true, version };
  }), { ok: false, reason: 'unauthorized' });

  // ---- easyPLAY site bridge (from sandboxed site windows) ----
  onSite('ep:stream', (tab, msg) => {
    if (!msg || typeof msg !== 'object' || !isSafeHttpUrl(msg.url)) return;
    const cross = isSafeHttpUrl(msg.crossOrigin) ? safeOrigin(msg.crossOrigin) : '';
    const pageOrig = isSafeHttpUrl(msg.pageUrl) ? safeOrigin(msg.pageUrl) : '';
    const origin = cross || pageOrig;
    tab.sniffer.manifest(msg.url.trim(), Boolean(msg.dash), origin ? { referer: origin, 'user-agent': SITE_UA } : {});
    captureBest(tab);
  });
  onSite('ep:videoPlaying', (tab, msg) => {
    if (!msg || typeof msg !== 'object') return;
    const origin = isSafeHttpUrl(msg.pageUrl) ? safeOrigin(msg.pageUrl) : '';
    const headers = { ...(origin ? { referer: origin } : {}), 'user-agent': SITE_UA };
    if (isSafeHttpUrl(msg.src) && (Number(msg.duration || 0) >= 45 || Number(msg.width || 0) >= 240)) {
      tab.sniffer.confirmedVideo?.(msg.src.trim(), headers);
    }
    if (Array.isArray(msg.resources)) {
      const limit = Math.min(msg.resources.length, 80);
      for (let i = 0; i < limit; i++) {
        const u = msg.resources[i];
        if (isSafeHttpUrl(u)) tab.sniffer.request(u.trim(), headers, (hit) => pushCaptured(tab, hit));
      }
    }
    captureBest(tab);
  });
  onSite('ep:subtitle', (tab, msg) => {
    if (!msg || typeof msg !== 'object' || !isSafeHttpUrl(msg.url)) return;
    const label = sanitizeChoiceField(msg.label, 120);
    tab.sniffer.subtitle(msg.url.trim(), label);
    sendWin('easyplay:site-subtitles', tab.sniffer.subtitles());
  });
  onSite('ep:servers', (tab, msg) => {
    if (!msg || typeof msg !== 'object' || typeof msg.json !== 'string') return;
    const parsed = safeJsonParse(msg.json, MAX_SITE_IPC_BYTES);
    if (!parsed.ok || !Array.isArray(parsed.value)) return;
    const cleaned = [];
    for (const item of parsed.value) {
      if (!item || typeof item !== 'object') continue;
      const label = sanitizeChoiceField(Object.prototype.hasOwnProperty.call(item, 'label') ? item.label : '', 120);
      const rawKind = sanitizeChoiceField(Object.prototype.hasOwnProperty.call(item, 'kind') ? item.kind : '', 8).toLowerCase();
      const kind = VALID_CHOICE_KINDS.has(rawKind) ? rawKind : '';
      const k = sanitizeChoiceField(Object.prototype.hasOwnProperty.call(item, 'k') ? item.k : '', 64);
      if (!label && !k) continue;
      if (kind === 'a' && !core.isAudioLabel(label)) continue;
      if (kind === 'q' && /^(\d+s|\d+(?:\.\d+)?x|normal)$/i.test(label)) continue;
      cleaned.push({ k, label, on: Boolean(item.on), kind });
      if (cleaned.length >= 40) break;
    }
    tab.sites = cleaned;
    sendWin('easyplay:servers', tab.sites);
    if (tab.autoPlay && !tab.autoChosen) {
      const servers = tab.sites.filter((s) => s.kind === 's');
      const pick = servers.find((s) => s.on) ?? servers[0];
      if (pick) {
        tab.autoChosen = true;
        tab.sniffer.switching();
        execSite(tab.wc, `postMessage(${clickChoiceMsg(pick)},'*')`);
      }
    }
  });
  onSite('ep:scanDone', () => sendWin('easyplay:scanDone'));
  onSite('ep:episodeFound', () => sendWin('easyplay:scanDone'));
  onSite('ep:clicked', () => {});
  onSite('ep:picked', () => {});
  onSite('ep:searched', () => {});
}

function compareSemver(a, b) {
  const parse = (v) => {
    const clean = String(v || '').trim().replace(/^v/i, '');
    const [corePart, prePart = ''] = clean.split('-', 2);
    const nums = corePart.split('.').map((n) => Number.parseInt(n, 10));
    if (nums.length < 1 || nums.some((n) => !Number.isFinite(n))) return null;
    while (nums.length < 3) nums.push(0);
    return { nums: nums.slice(0, 3), pre: prePart.split('+')[0] };
  };
  const pa = parse(a);
  const pb = parse(b);
  if (!pa || !pb) return 0;
  for (let i = 0; i < 3; i++) {
    if (pa.nums[i] !== pb.nums[i]) return pa.nums[i] > pb.nums[i] ? 1 : -1;
  }
  if (pa.pre === pb.pre) return 0;
  if (!pa.pre) return 1;
  if (!pb.pre) return -1;
  return pa.pre > pb.pre ? 1 : -1;
}

function resolveUpdateAvailability(res, currentVersion) {
  const version = String(res?.updateInfo?.version ?? '').trim();
  if (typeof res?.isUpdateAvailable === 'boolean') {
    return { available: res.isUpdateAvailable, version };
  }
  if (!version) return { available: false, version: '' };
  return { available: compareSemver(version, currentVersion) > 0, version };
}

// ---- smoke mode, startup & graceful shutdown ----
const smokeReport = (line, { env = process.env, argv = process.argv } = {}) => {
  if (!isSmokeMode(env, argv)) return;
  try { fs.appendFileSync(env?.EASYPLAY_SMOKE_FILE || 'smoke.log', `${line}\n`); } catch {}
};

function resolveUiDir() {
  let devUi = '';
  try { devUi = path.join(path.dirname(require.resolve('@easyplay/ui/package.json')), 'dist'); } catch {}
  const siblingUi = path.join(__dirname, '..', 'ui', 'dist');
  const resUi = process.resourcesPath ? path.join(process.resourcesPath, 'ui') : '';
  const ordered = app?.isPackaged ? [resUi, devUi, siblingUi] : [devUi, siblingUi, resUi];
  return ordered.find((d) => d && fs.existsSync(path.join(d, 'index.html'))) || resUi || undefined;
}

function shutdownApp({ forceExit = false, exitCode = 0 } = {}) {
  const code = Number(exitCode) || 0;
  isQuitting = true;
  setPlaybackPowerSave(false);
  try { discordRpc.destroy(); } catch {}
  if (trayRefreshTimer) { clearInterval(trayRefreshTimer); trayRefreshTimer = null; }
  if (tray) { try { tray.destroy(); } catch {} tray = null; }
  closeSiteTabsAndRaces();
  const finish = (timedOut) => (forceExit || timedOut || code !== 0 ? app.exit(code) : app.quit());
  if (!handle) return finish(false);
  const srv = handle;
  handle = null;
  let timedOut = false;
  const hardTimeout = new Promise((resolve) => { const t = setTimeout(() => { timedOut = true; resolve(); }, 5000); t.unref?.(); });
  Promise.race([Promise.resolve(srv.close()).catch(() => undefined), hardTimeout]).finally(() => finish(timedOut));
}

if (isElectronMain && process.env.EASYPLAY_DESKTOP_NO_BOOT !== '1') {
  initSingleInstanceBootstrap();
  configureHardwareAcceleration();
  if (isSmokeMode()) {
    setTimeout(() => { setPlaybackPowerSave(false); smokeReport('TIMEOUT app never became ready'); app.exit(2); }, 25000);
  }
  app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

  if (singleInstance) {
    app.whenReady().then(async () => {
      const server = loadServer(), uiDir = resolveUiDir();
      resolvedUiDir = uiDir || '';
      const basePort = Number(process.env.PORT || process.env.EASYPLAY_PORT || 8085) || 8085;
      let lastErr = null;
      for (let portShift = 0; portShift < 8; portShift++) {
        try { handle = await server.createEasyPlayServer({ portShift, dataDir: app.getPath('userData'), uiDir, skipSiteWarmup: true }); break; }
        catch (err) { if (err?.code === 'EADDRINUSE' || err?.code === 'EACCES') { lastErr = err; continue; } throw err; }
      }
      if (!handle) {
        dialog.showMessageBoxSync({
          type: 'error', title: 'easyPLAY', message: 'easyPLAY could not open a port.',
          detail: `Ports ${basePort}–${basePort + 7} are unavailable (${lastErr?.code || 'in use'}). Another easyPLAY instance may be running — close it, or set EASYPLAY_PORT, then start easyPLAY again.`
        });
        setPlaybackPowerSave(false);
        return app.exit(1);
      }
      serverOrigin = `http://127.0.0.1:${handle.port}`;
      if (session?.defaultSession) {
        attachMainSessionHandlers(session.defaultSession, serverOrigin, {
          scriptHashes: extractInlineScriptHashes(resolvedUiDir)
        });
        mainSessionAttachedOrigin = serverOrigin;
      }
      handle.ctx.catalog.lateHosts().then((h) => { lateHostsCache = h; }).catch(() => undefined);
      siteSession = session.fromPartition(SITE_PARTITION);
      attachSessionHandlers(siteSession);
      if (typeof handle.ctx.broadcast === 'function') {
        const origBroadcast = handle.ctx.broadcast;
        handle.ctx.broadcast = (type, data) => { origBroadcast(type, data); if (type === 'warp:status') void syncSiteProxy(siteSession, handle); };
      }
      registerIpc();
      loadDesktopPrefs();
      createWindow();
      setImmediate(() => {
        void syncSiteProxy(siteSession, handle).catch(() => undefined);
        installApplicationMenu();
        setupTray();
        startAutoUpdates();
      });
      if (isSmokeMode()) {
        console.log('SMOKE OK — server on ' + serverOrigin);
        smokeReport('SMOKE OK server=' + serverOrigin);
        setTimeout(() => { setPlaybackPowerSave(false); smokeReport('quit'); app.exit(0); }, 3000);
      }
    }).catch((err) => {
      setPlaybackPowerSave(false);
      const msg = err?.stack || String(err);
      console.error('[EasyPlay] startup error:', msg);
      smokeReport('ERROR ' + msg);
      const headless = isSmokeMode() || isEnvTruthy(process.env.EASYPLAY_HEADLESS) || isEnvTruthy(process.env.CI);
      if (!headless && typeof dialog?.showErrorBox === 'function') {
        try {
          dialog.showErrorBox('easyPLAY', `easyPLAY failed to start:\n\n${err?.message || String(err)}`);
        } catch {}
      }
      app.exit(1);
    });
  }

  app.on('before-quit', (e) => {
    isQuitting = true;
    setPlaybackPowerSave(false);
    if (!closingServer) { e.preventDefault(); closingServer = true; shutdownApp({ forceExit: false, exitCode: 0 }); }
  });
  app.on('will-quit', () => {
    setPlaybackPowerSave(false);
    try { discordRpc.destroy(); } catch {}
  });
  app.on('quit', () => {
    setPlaybackPowerSave(false);
  });
  app.on('render-process-gone', (_e, webContents) => {
    if (win && !win.isDestroyed() && webContents === win.webContents) {
      setPlaybackPowerSave(false);
      void discordRpc.clear().catch(() => undefined);
    }
  });
  app.on('child-process-gone', (_e, details) => {
    if (details?.type === 'GPU') {
      hwCapsCache = null;
    }
  });
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.once(sig, () => { if (!closingServer) { closingServer = true; shutdownApp({ forceExit: true, exitCode: 0 }); } });
  }
  process.on('exit', () => {
    setPlaybackPowerSave(false);
  });
  app.on('activate', showMainWindow);
  app.on('window-all-closed', () => {
    setPlaybackPowerSave(false);
    if (process.platform === 'darwin' && !isQuitting) return;
    if (!(keepRunningInBackground && tray && !isQuitting)) app.quit();
  });
}

module.exports = {
  SITE_PARTITION,
  LOCAL_MEDIA_EXTS,
  MAX_SITE_IPC_BYTES,
  MAIN_ALLOWED_PERMISSIONS,
  isLoopbackOrMetadataHost,
  parseAllowedSiteUrl,
  isBlockedSiteRequestUrl,
  isSameOriginUrl,
  isAllowedNav,
  isSafeHttpUrl,
  buildMainWindowCsp,
  isAllowedMainPermission,
  attachMainSessionHandlers,
  sanitizeSitePayload,
  safeJsonParse,
  safeJsonForJs,
  clickChoiceMsg,
  setTabPageUrl,
  normalizeLocalFilePaths,
  sanitizeDeepLink,
  buildExternalPlayerCommand,
  detectExternalPlayers,
  isRegularFile,
  launchExternalPlayer,
  compareSemver,
  resolveUpdateAvailability,
  isSmokeMode,
  smokeReport,
  startDesktopRace,
  saveWindowStateNow,
  canCreateTray,
  createPowerSaveController,
  attachSessionHandlers,
  isMainSender,
  registerIpc,
  openSiteWindow,
  createWindow
};
