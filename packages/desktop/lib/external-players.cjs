/* eslint-disable */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { HTTP_RE, HAS_CTRL_OR_NUL_RE } = require('./security.cjs');

const EXTERNAL_PLAYER_IDS = new Set(['default', 'mpv', 'vlc', 'iina', 'kodi', 'potplayer']);

let extPlayersCache = null;
let extPlayersPending = null;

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
    const homeApps = process.platform === 'darwin' ? path.join(os.homedir(), 'Applications') : '';
    const specs = [
      {
        id: 'mpv', name: 'mpv',
        paths: process.platform === 'win32'
          ? [path.join(pf, 'mpv', 'mpv.exe'), path.join(local, 'Programs', 'mpv', 'mpv.exe'), path.join(local, 'mpv', 'mpv.exe')]
          : process.platform === 'darwin'
            ? [
                '/Applications/mpv.app/Contents/MacOS/mpv',
                ...(homeApps ? [path.join(homeApps, 'mpv.app', 'Contents', 'MacOS', 'mpv')] : []),
                '/opt/homebrew/bin/mpv',
                '/usr/local/bin/mpv'
              ]
            : ['/usr/bin/mpv', '/usr/local/bin/mpv', '/snap/bin/mpv'],
        bins: ['mpv']
      },
      {
        id: 'vlc', name: 'VLC',
        paths: process.platform === 'win32'
          ? [path.join(pf, 'VideoLAN', 'VLC', 'vlc.exe'), path.join(pf86, 'VideoLAN', 'VLC', 'vlc.exe')]
          : process.platform === 'darwin'
            ? [
                '/Applications/VLC.app/Contents/MacOS/VLC',
                ...(homeApps ? [path.join(homeApps, 'VLC.app', 'Contents', 'MacOS', 'VLC')] : [])
              ]
            : ['/usr/bin/vlc', '/usr/local/bin/vlc', '/snap/bin/vlc'],
        bins: ['vlc']
      },
      ...(process.platform === 'darwin' ? [{
        id: 'iina', name: 'IINA',
        paths: [
          '/Applications/IINA.app/Contents/MacOS/iina-cli',
          ...(homeApps ? [path.join(homeApps, 'IINA.app', 'Contents', 'MacOS', 'iina-cli')] : []),
          '/opt/homebrew/bin/iina-cli',
          '/usr/local/bin/iina-cli',
          '/Applications/IINA.app/Contents/MacOS/IINA',
          ...(homeApps ? [path.join(homeApps, 'IINA.app', 'Contents', 'MacOS', 'IINA')] : [])
        ],
        bins: ['iina-cli', 'iina']
      }] : []),
      {
        id: 'kodi', name: 'Kodi',
        paths: process.platform === 'win32'
          ? [path.join(pf, 'Kodi', 'kodi.exe'), path.join(pf86, 'Kodi', 'kodi.exe')]
          : process.platform === 'darwin'
            ? [
                '/Applications/Kodi.app/Contents/MacOS/Kodi',
                ...(homeApps ? [path.join(homeApps, 'Kodi.app', 'Contents', 'MacOS', 'Kodi')] : [])
              ]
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

function sanitizeExternalSubtitles(opts) {
  const rawList = [];
  if (Array.isArray(opts?.subtitles)) rawList.push(...opts.subtitles);
  for (const single of [opts?.subtitleUrl, opts?.subUrl, opts?.subFile]) {
    if (typeof single === 'string' && single) rawList.push(single);
  }
  const out = [];
  const seen = new Set();
  for (const item of rawList) {
    const raw = typeof item === 'string' ? item : item?.url;
    const clean = sanitizeExternalHttpHeaderUrl(raw, 4096);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= 6) break;
  }
  return out;
}

function appendMpvArgs(args, url, opts, prefix = '--') {
  const { title, referer, ua, startSec, origin, cookie, subtitles } = opts;
  if (title) args.push(`${prefix}force-media-title=${title}`);
  if (referer) args.push(`${prefix}referrer=${referer}`);
  if (ua) args.push(`${prefix}user-agent=${ua}`);
  if (startSec > 0) args.push(`${prefix}start=${startSec}`);
  if (origin) args.push(`${prefix}http-header-fields-add=Origin: ${origin}`);
  if (cookie) args.push(`${prefix}http-header-fields-add=Cookie: ${cookie}`);
  if (Array.isArray(subtitles)) {
    for (const sub of subtitles) args.push(`${prefix}sub-file=${sub}`);
  }
  args.push('--', url);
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
  if (!EXTERNAL_PLAYER_IDS.has(playerId)) return { ok: false, error: `Unsupported player "${playerId}"` };
  if (playerId === 'default') return { ok: true, playerId, url, args: [url] };

  const headers = opts?.headers && typeof opts.headers === 'object' ? opts.headers : {};
  const meta = {
    title: String(opts?.title || '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 140),
    referer: sanitizeExternalHttpHeaderUrl(getHeaderCI(headers, 'referer'), 512),
    ua: sanitizeExternalHeader(getHeaderCI(headers, 'user-agent'), 240),
    origin: sanitizeExternalHttpHeaderUrl(getHeaderCI(headers, 'origin'), 256, { originOnly: true }),
    cookie: sanitizeExternalHeader(getHeaderCI(headers, 'cookie'), 1024),
    startSec: Number.isFinite(Number(opts?.startSec)) && Number(opts?.startSec) > 0 ? Math.min(Math.floor(Number(opts.startSec)), 86400 * 7) : 0,
    subtitles: sanitizeExternalSubtitles(opts)
  };
  const args = [];
  if (playerId === 'mpv') {
    args.push('--hwdec=auto-safe', '--cache=yes', '--demuxer-max-bytes=150MiB', '--demuxer-readahead-secs=60', '--force-window=immediate');
    appendMpvArgs(args, url, meta, '--');
  } else if (playerId === 'iina') {
    const isIinaGuiBin = /(?:^|[\\/])IINA$/.test(String(opts?.bin || '').trim());
    if (isIinaGuiBin) {
      args.push(url);
    } else {
      args.push('--mpv-hwdec=auto-safe', '--mpv-cache=yes', '--mpv-demuxer-max-bytes=150MiB', '--mpv-demuxer-readahead-secs=60');
      appendMpvArgs(args, url, meta, '--mpv-');
    }
  } else if (playerId === 'vlc') {
    args.push('--network-caching=2500', '--avcodec-hw=any');
    if (meta.title) args.push(`--meta-title=${meta.title}`);
    if (meta.referer) args.push(`--http-referrer=${meta.referer}`);
    if (meta.ua) args.push(`--http-user-agent=${meta.ua}`);
    if (meta.startSec > 0) args.push(`--start-time=${meta.startSec}`);
    for (const sub of meta.subtitles) args.push(`--input-slave=${sub}`);
    args.push('--', url);
  } else {
    args.push(url);
  }
  return { ok: true, playerId, url, args };
}

async function createKodiStrmFile(url) {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'easyplay-kodi-'));
  const strmPath = path.join(dir, 'stream.strm');
  await fs.promises.writeFile(strmPath, `${url}\n`, { encoding: 'utf8', mode: 0o600 });
  const t = setTimeout(() => { void fs.promises.rm(dir, { recursive: true, force: true }).catch(() => undefined); }, 30_000);
  t.unref?.();
  return strmPath;
}

async function launchExternalPlayer(opts, openExternal) {
  const cmd = buildExternalPlayerCommand(opts);
  if (!cmd.ok) return cmd;
  if (cmd.playerId === 'default') {
    if (typeof openExternal === 'function') void Promise.resolve(openExternal(cmd.url)).catch(() => undefined);
    return { ok: true, player: 'System default' };
  }
  const players = await detectExternalPlayers();
  const hit = players.find((p) => p.id === cmd.playerId);
  if (!hit) return { ok: false, error: `Player "${cmd.playerId}" was not found on this machine` };
  const resolvedCmd = buildExternalPlayerCommand({ ...opts, bin: hit.bin });
  if (!resolvedCmd.ok) return resolvedCmd;
  try {
    let spawnBin = hit.bin;
    let spawnArgs = resolvedCmd.args;
    if (hit.id === 'iina' && /(?:^|[\\/])IINA$/.test(hit.bin)) {
      spawnBin = 'open';
      spawnArgs = ['-a', 'IINA', resolvedCmd.url];
    } else if (hit.id === 'kodi') {
      const strmPath = await createKodiStrmFile(resolvedCmd.url);
      spawnArgs = [strmPath];
    }
    const child = spawn(spawnBin, spawnArgs, { detached: true, stdio: 'ignore', windowsHide: false, shell: false });
    const spawnErr = await new Promise((resolve) => {
      let settled = false;
      const done = (err) => { if (!settled) { settled = true; clearTimeout(timer); resolve(err); } };
      const timer = setTimeout(() => done(null), 500);
      timer.unref?.();
      child.on('error', (err) => done(err));
      child.once('spawn', () => done(null));
    });
    if (spawnErr) return { ok: false, error: String(spawnErr?.message || spawnErr) };
    child.unref?.();
    return { ok: true, player: hit.name };
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
}

module.exports = {
  isRegularFile,
  detectExternalPlayers,
  buildExternalPlayerCommand,
  launchExternalPlayer
};
