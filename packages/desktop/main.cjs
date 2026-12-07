/* eslint-disable */
/**
 * Easy Play desktop shell (Electron).
 * Runs the Easy Play server in-process, serves the bundled UI, and hosts the
 * native site-browser / stream-racing engine.
 */
const {
  app, BrowserWindow, Menu, Tray, nativeImage, clipboard, dialog,
  ipcMain, session, screen, powerSaveBlocker, shell
} = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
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

// ---- shared helpers ----
const firstExisting = (paths) => paths.find((p) => { try { return Boolean(p) && fs.existsSync(p); } catch { return false; } });
const safeOrigin = (raw) => { try { return raw && HTTP_RE.test(String(raw)) ? new URL(String(raw)).origin : ''; } catch { return ''; } };

function findOnPath(names) {
  const dirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  for (const name of names) {
    for (const dir of dirs) {
      for (const ext of exts) {
        const full = path.join(dir, name.endsWith(ext) ? name : name + ext);
        try { if (fs.existsSync(full) && fs.statSync(full).isFile()) return full; } catch {}
      }
    }
  }
  return '';
}

function detectExternalPlayers() {
  if (extPlayersCache && Date.now() - extPlayersCache.at < 300_000) return extPlayersCache.list;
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
      paths: ['/Applications/IINA.app/Contents/MacOS/iina-cli', '/Applications/IINA.app/Contents/MacOS/IINA'],
      bins: ['iina']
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
  const found = [];
  for (const s of specs) {
    const bin = firstExisting(s.paths) || findOnPath(s.bins);
    if (bin) found.push({ id: s.id, name: s.name, bin });
  }
  extPlayersCache = { at: Date.now(), list: found };
  return found;
}
let extPlayersCache = null;

function getHeaderCI(headers, name) {
  if (!headers || typeof headers !== 'object') return '';
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target && typeof v === 'string') return v;
  }
  return '';
}

function launchExternalPlayer(opts) {
  const url = String(opts?.url || '').trim();
  if (!HTTP_RE.test(url)) return { ok: false, error: 'Stream URL must be http:// or https://' };
  const playerId = String(opts?.playerId || 'default').trim().toLowerCase();
  const title = String(opts?.title || '').replace(/[\r\n\0]+/g, ' ').trim().slice(0, 140);
  const headers = opts?.headers && typeof opts.headers === 'object' ? opts.headers : {};
  const rawReferer = getHeaderCI(headers, 'referer');
  const referer = HTTP_RE.test(rawReferer) ? rawReferer.replace(/[\r\n\0]+/g, '').slice(0, 512) : '';
  const ua = getHeaderCI(headers, 'user-agent').replace(/[\r\n\0]+/g, '').slice(0, 240);
  const rawOrigin = getHeaderCI(headers, 'origin');
  const origin = HTTP_RE.test(rawOrigin) ? rawOrigin.replace(/[\r\n\0,]+/g, '').slice(0, 256) : '';
  const cookie = getHeaderCI(headers, 'cookie').replace(/[\r\n\0,]+/g, '').slice(0, 1024);
  const startSec = Number.isFinite(Number(opts?.startSec)) && Number(opts.startSec) > 0 ? Math.floor(Number(opts.startSec)) : 0;
  if (playerId === 'default' || !playerId) {
    void shell.openExternal(url).catch(() => undefined);
    return { ok: true, player: 'System default' };
  }
  const hit = detectExternalPlayers().find((p) => p.id === playerId);
  if (!hit) return { ok: false, error: `Player "${playerId}" was not found on this machine` };
  const args = [];
  if (hit.id === 'mpv') {
    args.push(
      '--hwdec=auto-safe',
      '--cache=yes',
      '--demuxer-max-bytes=256MiB',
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
    args.push(url);
  } else if (hit.id === 'iina') {
    args.push(
      '--mpv-hwdec=auto-safe',
      '--mpv-cache=yes',
      '--mpv-demuxer-max-bytes=256MiB',
      '--mpv-demuxer-readahead-secs=60'
    );
    if (title) args.push(`--mpv-force-media-title=${title}`);
    if (referer) args.push(`--mpv-referrer=${referer}`);
    if (ua) args.push(`--mpv-user-agent=${ua}`);
    if (startSec > 0) args.push(`--mpv-start=${startSec}`);
    args.push(url);
  } else if (hit.id === 'vlc') {
    args.push('--network-caching=3000', '--avcodec-hw=any');
    if (title) args.push(`--meta-title=${title}`);
    if (referer) args.push(`--http-referrer=${referer}`);
    if (ua) args.push(`--http-user-agent=${ua}`);
    if (startSec > 0) args.push(`--start-time=${startSec}`);
    args.push(url);
  } else {
    args.push(url);
  }
  try {
    const child = spawn(hit.bin, args, { detached: true, stdio: 'ignore', windowsHide: false });
    child.unref();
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
const writeJson = (name, data) => { try { const p = userFile(name); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, JSON.stringify(data)); } catch {} };
const sendWin = (ch, data) => { if (win && !win.isDestroyed()) try { data === undefined ? win.webContents.send(ch) : win.webContents.send(ch, data); } catch {} };
const isMainSender = (e) => Boolean(win && !win.isDestroyed() && e && e.sender === win.webContents);
const onMain = (ch, fn) => ipcMain.on(ch, (e, ...a) => { if (isMainSender(e)) fn(e, ...a); });
const handleMain = (ch, fn, fallback) => ipcMain.handle(ch, (e, ...a) => (isMainSender(e) ? fn(e, ...a) : fallback));
const onSite = (ch, fn) => ipcMain.on(ch, (e, msg) => { const tab = siteTabs.get(e.sender.id); if (tab) fn(tab, msg); });
const addTabTimer = (tab, fn, ms) => tab.timers.push(setTimeout(fn, ms));

const sleep = (ms, signal) => new Promise((resolve) => {
  if (signal?.aborted) return resolve();
  const onAbort = () => { clearTimeout(t); resolve(); };
  const t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
  signal?.addEventListener('abort', onAbort, { once: true });
});

// ---- deep-link validation & single-instance bootstrap ----
function sanitizeDeepLink(raw) {
  if (typeof raw !== 'string') return '';
  const cleaned = raw.replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim();
  if (!cleaned || cleaned.length > 1024 || !/^easyplay:\/\//i.test(cleaned)) return '';
  let parsed;
  try { parsed = new URL(cleaned); } catch { return ''; }
  if (parsed.protocol !== 'easyplay:' || parsed.username || parsed.password) return '';
  const route = (parsed.hostname || '').toLowerCase() || (parsed.pathname || '').replace(/^\/+/, '').split('/')[0].toLowerCase();
  if (!DEEP_LINK_ALLOWED_ROUTES.has(route)) return '';
  for (const [k, v] of parsed.searchParams.entries()) {
    if (k.length > 64 || v.length > 512 || /^\s*(?:javascript|data|vbscript|file):/i.test(v)) return '';
  }
  return parsed.toString();
}

const extractDeepLinkFromArgv = (argv) => (Array.isArray(argv) ? argv.map(sanitizeDeepLink).find(Boolean) || '' : '');

function normalizeLocalFilePaths(rawPaths, { allowAnyExt = false } = {}) {
  if (!Array.isArray(rawPaths) || !rawPaths.length) return [];
  const out = [];
  const seen = new Set();
  const pushFile = (filePath) => {
    if (out.length >= 64) return;
    const resolved = path.resolve(filePath);
    if (seen.has(resolved)) return;
    const ext = path.extname(resolved).toLowerCase();
    if (!allowAnyExt && !LOCAL_MEDIA_EXTS.has(ext)) return;
    seen.add(resolved);
    out.push({ path: resolved, name: path.basename(resolved), ext });
  };

  for (const raw of rawPaths) {
    if (out.length >= 64) break;
    if (typeof raw !== 'string') continue;
    const cleaned = raw.replace(/\0/g, '').trim();
    if (!cleaned || cleaned.length > 2048 || /^easyplay:\/\//i.test(cleaned)) continue;
    try {
      const st = fs.statSync(cleaned);
      if (st.isFile()) {
        pushFile(cleaned);
      } else if (st.isDirectory()) {
        for (const entry of fs.readdirSync(cleaned, { withFileTypes: true })) {
          if (out.length >= 64) break;
          if (entry.isFile()) pushFile(path.join(cleaned, entry.name));
        }
      }
    } catch {}
  }
  return out;
}

function extractLocalFilesFromArgv(argv) {
  if (!Array.isArray(argv) || argv.length <= 1) return [];
  const startIdx = process.defaultApp ? 2 : 1;
  const candidates = argv.slice(startIdx).filter((a) => typeof a === 'string' && a && !a.startsWith('-') && !/^easyplay:\/\//i.test(a));
  return normalizeLocalFilePaths(candidates, { allowAnyExt: false });
}

let pendingDeepLink = extractDeepLinkFromArgv(process.argv);
let pendingLocalDrop = extractLocalFilesFromArgv(process.argv);
const singleInstance = app.requestSingleInstanceLock();
if (!singleInstance) {
  app.quit();
} else {
  try {
    if (process.defaultApp && process.argv.length >= 2) {
      app.setAsDefaultProtocolClient('easyplay', process.execPath, [path.resolve(process.argv[1])]);
    } else {
      app.setAsDefaultProtocolClient('easyplay');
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

process.on('uncaughtException', (err) => console.error('[EasyPlay] uncaughtException:', err?.stack || err));
process.on('unhandledRejection', (reason) => console.error('[EasyPlay] unhandledRejection:', reason));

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
const loadServer = () => { const m = loadServerModule('main.js'); if (!m) throw new Error('the Easy Play server was not found next to the app'); return m; };
const loadSniffer = () => loadServerModule('sniffer.js')?.Sniffer ?? null;

let updaterModule = null;
function loadUpdater() {
  if (!app.isPackaged) return null;
  if (updaterModule !== null) return updaterModule || null;
  try {
    updaterModule = require('electron-updater');
    updaterModule.autoUpdater.autoDownload = false;
    updaterModule.autoUpdater.autoInstallOnAppQuit = true;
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
const GPU_DISABLED = process.env.EASYPLAY_DISABLE_GPU === '1' || process.env.EASYPLAY_SMOKE === '1';
const discordRpc = createDiscordRpc();
const siteTabs = new Map();
const desktopInflight = new Map();
let win = null, tray = null, trayRefreshTimer = null, handle = null, siteSession = null;
let closingServer = false, isQuitting = false, keepRunningInBackground = false;
let deepLinkListenerReady = false, localDropListenerReady = false;
let serverOrigin = '', lastProxyKey = '';
let chainTab = null, activeRace = null, warmRaceHandle = null, powerSaveId = null;
let lateHostsCache = [], hwCapsCache = null;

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
      gpuInfo = await Promise.race([
        app.getGPUInfo('complete').catch(() => null),
        sleep(1200).then(() => null)
      ]);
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
  try {
    if (active) {
      if (powerSaveId === null || !powerSaveBlocker.isStarted(powerSaveId)) powerSaveId = powerSaveBlocker.start('prevent-display-sleep');
    } else if (powerSaveId !== null) {
      if (powerSaveBlocker.isStarted(powerSaveId)) powerSaveBlocker.stop(powerSaveId);
      powerSaveId = null;
    }
  } catch { powerSaveId = null; }
}

const loadDesktopPrefs = () => { keepRunningInBackground = Boolean(readJson('desktop-prefs.json')?.keepRunningInBackground); };
const saveDesktopPrefs = () => writeJson('desktop-prefs.json', { keepRunningInBackground: Boolean(keepRunningInBackground) });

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
const clickChoiceMsg = (c) => JSON.stringify({ fp: 'click', k: String(c.k ?? ''), label: String(c.label ?? ''), kind: String(c.kind ?? '') });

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
  if (!tray) return;
  try {
    const info = getLanInfo();
    const primaryUrl = info.lanUrls[0] || serverOrigin || `http://127.0.0.1:${info.port}`;
    const copy = (t) => { try { clipboard.writeText(t); } catch {} };
    const sep = { type: 'separator' };
    tray.setToolTip(`Easy Play · ${primaryUrl}`);
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: 'Open Easy Play', click: showMainWindow }, sep,
      { label: `Server: ${primaryUrl}`, enabled: false },
      { label: 'Copy LAN URL (for Samsung / LG TV)', click: () => copy(primaryUrl) },
      { label: 'Copy Stremio / Nuvio Addon URL', click: () => copy(info.stremioUrl) }, sep,
      {
        label: 'Keep running in background on close',
        type: 'checkbox',
        checked: Boolean(keepRunningInBackground),
        click: (item) => { keepRunningInBackground = Boolean(item.checked); saveDesktopPrefs(); refreshTrayMenu(); }
      }, sep,
      { label: 'Quit Easy Play', click: () => { isQuitting = true; app.quit(); } }
    ]));
  } catch {}
}

function setupTray() {
  if (tray || process.env.EASYPLAY_SMOKE === '1') return;
  if (process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) return;
  try {
    const iconPath = resolveTrayIconPath();
    const img = iconPath ? nativeImage.createFromPath(iconPath) : null;
    if (!img || img.isEmpty()) return;
    const size = process.platform === 'darwin' ? 18 : 24;
    tray = new Tray(img.resize({ width: size, height: size }));
    refreshTrayMenu();
    tray.on('click', () => { refreshTrayMenu(); if (process.platform !== 'darwin') showMainWindow(); });
    tray.on('right-click', refreshTrayMenu);
    tray.on('double-click', showMainWindow);
    if (!trayRefreshTimer) { trayRefreshTimer = setInterval(refreshTrayMenu, 60_000); trayRefreshTimer.unref?.(); }
  } catch { tray = null; }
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
  if (!targetWin || targetWin.isDestroyed()) return;
  try {
    const maximized = targetWin.isMaximized();
    const { x, y, width, height } = maximized ? targetWin.getNormalBounds() : targetWin.getBounds();
    writeJson('window-state.json', { x, y, width, height, maximized });
  } catch {}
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
  if (tab.captured.some((s) => s.url === hit.url) || hit.url.startsWith(serverOrigin)) return;
  const pageOrigin = safeOrigin(tab.pageUrl);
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
  if (!tab.racing) execSite(tab.wc, `if (window.__easyplayCount) window.__easyplayCount.textContent = '${tab.captured.length} streams · Easy Play browser';`);
  try { tab.onStream?.(entry, tab); } catch {}
  if (tab.racing || !win || win.isDestroyed()) return;
  sendWin('easyplay:captured-streams', serializeCaptured());
  const host = safeHost(tab.pageUrl);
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
    siteUrl: site.url, pageUrl: site.url, autoTitle: `${tab.chain.title ?? ''} · ${site.host}`,
    searchTitle: site.search ? (site.query ?? tab.chain.title ?? '') : '', searchYear: tab.chain.year ?? '',
    autoChosen: false, autoHanded: ''
  });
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

function injectFrame(frame) {
  const { frameJs, rolesJs, spatnavJs } = getSiteAssets();
  if (!frameJs) return;
  try {
    if (rolesJs) frame.executeJavaScript(rolesJs, true).catch(() => undefined);
    if (spatnavJs) frame.executeJavaScript(spatnavJs, true).catch(() => undefined);
    frame.executeJavaScript(frameJs, true).catch(() => undefined);
    for (const child of frame.frames) injectFrame(child);
  } catch {}
}

function attachSessionHandlers(ses) {
  const Sniffer = loadSniffer();
  try { ses.setPermissionRequestHandler((_wc, _perm, cb) => cb(false)); } catch {}

  ses.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (details, callback) => {
    const tab = siteTabs.get(details.webContentsId);
    if (!tab) return callback({ cancel: false });
    let blocked = false;
    try {
      const reqUrl = new URL(details.url);
      const reqHost = reqUrl.hostname.toLowerCase();
      const ownerHost = safeHost(tab.pageUrl);
      const isLoop = (h) => h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
      if (isLoop(reqHost) && !isLoop(ownerHost)) {
        tab.blocked++;
        return callback({ cancel: true });
      }
      const rules = tab.siteRules || {};
      const exempt = (ownerHost && rules[ownerHost]?.adblock === false) || rules[reqHost]?.adblock === false || rules[reqHost.replace(/^www\./i, '')]?.adblock === false;
      blocked = !exempt && (core.isBlockedUrl(details.url) || tab.blocklist.blocked(reqHost));
    } catch { blocked = false; }
    if (blocked) { tab.blocked++; return callback({ cancel: true }); }
    if (tab.lightweight) {
      const { resourceType: rt, url: u } = details;
      if (LW_RT_BLOCK.has(rt) || (rt === 'image' && !core.isImageStreamUrl(u) && !core.isLikelyMediaUrl(u)) || LW_EXT_RE.test(u) || LW_TRACKER_RE.test(u) || (LW_SEG_RE.test(u) && !LW_MEDIA_EXT_RE.test(u))) {
        return callback({ cancel: true });
      }
    }
    if (Sniffer && core.isLikelyMediaUrl(details.url)) {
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
      const pageRef = safeOrigin(tab.pageUrl);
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
      const ref = safeOrigin(tab.pageUrl);
      if (ref && !headers.Referer && !headers.referer && details.url.startsWith(ref)) headers.Referer = `${ref}/`;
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
    width: 1240, height: 820, show: opts.show !== false, title: 'Easy Play — site browser',
    ...(siteIcon ? { icon: siteIcon } : {}), autoHideMenuBar: true,
    webPreferences: {
      partition: SITE_PARTITION, contextIsolation: false, nodeIntegration: false, sandbox: false,
      preload: path.join(__dirname, 'site-preload.cjs'),
      additionalArguments: [`--ep-late=${JSON.stringify(Array.isArray(lateHostsCache) ? lateHostsCache : [])}`]
    }
  });
  const wc = siteWin.webContents;
  const blockNonHttp = (ev, u) => { if (!HTTP_RE.test(String(u || ''))) ev.preventDefault(); };
  wc.setWindowOpenHandler(() => ({ action: 'deny' }));
  wc.on('will-navigate', blockNonHttp);
  wc.on('will-redirect', blockNonHttp);

  const SnifferCtor = loadSniffer();
  const tab = {
    captured: [], blocked: 0, wc, win: siteWin, siteUrl: url, pageUrl: url,
    blocklist: opts.blocklist ?? { blocked: () => false }, siteRules: opts.siteRules ?? null, meta: opts.meta ?? null,
    sniffer: SnifferCtor ? new SnifferCtor() : DUMMY_SNIFFER, sites: [], autoPlay, autoStart,
    autoTitle: String(opts.title ?? ''), autoChosen: false, autoHanded: '',
    searchTitle: String(opts.search ?? ''), searchYear: String(opts.year ?? ''),
    chain: null, timers: [], lightweight: Boolean(opts.lightweight), racing: Boolean(opts.racing),
    onStream: typeof opts.onStream === 'function' ? opts.onStream : null
  };
  siteTabs.set(wc.id, tab);

  wc.on('did-frame-finish-load', (_e, isMainFrame, pid, rid) => {
    try { const frame = wc.frameAt(pid, rid); if (frame) injectFrame(frame); } catch { if (isMainFrame) injectFrame(wc.mainFrame); }
    if (!isMainFrame) addTabTimer(tab, () => { if (!tab.autoHanded) execSite(tab.wc, "postMessage({fp:'probe'},'*')"); }, 1200);
  });
  wc.on('did-fail-load', (_e, code, _d, _u, isMain) => { if (isMain && tab.chain?.active && code !== -3) chainNext(tab); });

  if (autoStart) {
    wc.on('did-finish-load', () => {
      const sq = tab.searchTitle ?? '';
      const { autoSearchJs } = getSiteAssets();
      if (sq && autoSearchJs) addTabTimer(tab, () => execSite(wc, `(${autoSearchJs})(${JSON.stringify(sq)}, ${JSON.stringify(tab.searchYear ?? '')}, false)`), 1800);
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
    });
  }

  const onNav = (_e, navUrl) => { tab.pageUrl = navUrl; tab.autoHanded = ''; tab.sniffer.rearm?.(); tab.sniffer.page(navUrl); };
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
    (preferredUrl && HTTP_RE.test(preferredUrl) ? { url: preferredUrl, host: prefH || core.cleanHost(preferredUrl) } : null);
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
          { host: item.host, siteUrl: item.url, pageUrl: tab.pageUrl || item.url, via, startedAt: ctx.t0, maxQuality: ctx.maxQuality, has4kHint: Boolean(item.has4k), signal, timeoutMs: 1800, allowBrowserFallback: true }
        );
        if (!cand) return;
        cand._winId = siteWin ? siteWin.id : 0;
        if (!bestLocal || cand.score > bestLocal.score) bestLocal = cand;
        onCandidate?.(cand);
        if (cand.qualityHeight >= 1080) void Promise.allSettled(pending).then(finish);
      })().catch(() => undefined));
    };

    siteWin = openSiteWindow(item.url, {
      blocklist: handle.ctx.blocklist, siteRules: ctx.siteRules, autoPlay: true, autoStart: true,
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
  const rawSites = Array.isArray(payload?.sites) ? payload.sites.filter((s) => s && typeof s.url === 'string' && HTTP_RE.test(s.url)) : [];
  const settingsNow = handle.ctx.settings.get();
  const configuredAddons = (Array.isArray(payload?.streamAddons) ? payload.streamAddons : (Array.isArray(settingsNow.streamAddons) ? settingsNow.streamAddons : [])).filter((u) => typeof u === 'string' && HTTP_RE.test(u));
  const hasAddonTargets = configuredAddons.length > 0 && Boolean(payload?.imdb || payload?.tmdb);
  const enumerate = Boolean(payload?.enumerate);
  const maxResults = Math.max(1, Math.min(30, Number(payload?.maxResults ?? (enumerate ? 16 : 4)) || (enumerate ? 16 : 4)));
  const maxQuality = Number(payload?.maxQuality ?? settingsNow.maxQuality ?? 0) || 0;
  const cacheKey = String(payload?.cacheKey ?? '');
  const ac = new AbortController(), state = { warm: Boolean(opts.warm) }, raceWins = new Map();
  const clearRaceWins = () => { for (const [wid, sw] of [...raceWins.entries()]) { destroyWin(sw); raceWins.delete(wid); } };
  const ctx = {
    racer, t0, maxQuality, siteRules: settingsNow.siteRules ?? {},
    title: String(payload?.title ?? ''), year: String(payload?.year ?? ''), meta: payload?.meta ?? null, raceWins
  };

  const execute = async () => {
    const deduped = dedupeRaceSites(rawSites);
    const { preferredUrl, match: stickyMatch } = resolveStickyMatch(payload, deduped, settingsNow.titleSources ?? {});
    let tried = 0, notifyHttp = null;
    const verified = [], bgPromises = [], targetH = maxQuality > 0 ? Math.min(maxQuality, 1080) : 1080;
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
      const top = pickTop(verified.filter((v) => v.qualityHeight >= targetH));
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
          let cand = racer.isKnownBrowserOnly?.(stickyMatch.host) ? null : await racer.tryHttpSite(stickyMatch, t0, maxQuality, ac.signal);
          let winObj = null, tabObj = null;
          if (cand) cand.via = 'sticky';
          else if (!ac.signal.aborted) {
            const res = await runRaceTab(ctx, stickyMatch, 'sticky', stickyMatch.search ? 11000 : 9000, ac.signal);
            if (res?.best) ({ best: cand, win: winObj, tab: tabObj } = res);
          }
          return { cand, win: winObj, tab: tabObj };
        })();

        const hedgeMs = Math.max(200, Number(payload?.stickyHedgeMs ?? 1400) || 1400);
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
          racer.tryHttpSite(it, t0, maxQuality, ac.signal, (h) => httpChallenged.add(core.cleanHost(h))).then((c) => {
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
            if (settleMode !== 'hd') { clearTimeout(graceTimer); settleMode = 'hd'; graceTimer = setTimeout(finishRace, has4kContender ? 200 : 80); }
          } else if (settleMode === 'none') {
            settleMode = 'grace';
            graceTimer = setTimeout(finishRace, payload?.graceMs != null ? Number(payload.graceMs) : (Date.now() - browserT0 > 2500 ? 400 : 650));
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
  const st = loadWindowState();
  const appIcon = resolveAppIcon();
  win = new BrowserWindow({
    width: st.width, height: st.height, ...(st.x !== undefined && st.y !== undefined ? { x: st.x, y: st.y } : {}),
    ...(appIcon ? { icon: appIcon } : {}), minWidth: 380, minHeight: 540, backgroundColor: '#0E0C13',
    autoHideMenuBar: true, fullscreenable: true, title: 'Easy Play',
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true }
  });
  if (st.maximized) win.maximize();

  let saveTimer = null;
  const scheduleSave = () => { clearTimeout(saveTimer); saveTimer = setTimeout(() => saveWindowStateNow(win), 350); };
  for (const ev of ['resize', 'move']) win.on(ev, scheduleSave);
  for (const ev of ['maximize', 'unmaximize']) win.on(ev, () => saveWindowStateNow(win));
  win.on('close', (e) => {
    clearTimeout(saveTimer);
    saveWindowStateNow(win);
    setPlaybackPowerSave(false);
    if (keepRunningInBackground && tray && !isQuitting && !closingServer) {
      e.preventDefault();
      closeSiteTabsAndRaces();
      void discordRpc.clear().catch(() => undefined);
      try { win.webContents.executeJavaScript("window.dispatchEvent(new CustomEvent('easyplay:pause'))").catch(() => undefined); } catch {}
      win.hide();
      refreshTrayMenu();
    }
  });
  win.on('closed', () => {
    deepLinkListenerReady = false;
    localDropListenerReady = false;
    setPlaybackPowerSave(false);
    void discordRpc.clear().catch(() => undefined);
    closeSiteTabsAndRaces();
    win = null;
  });

  const wc = win.webContents;
  const isAllowedNav = (u) => { const s = String(u || ''); return !s || s === 'about:blank' || Boolean(serverOrigin && s.startsWith(serverOrigin)); };
  const resetRenderState = () => {
    deepLinkListenerReady = false;
    localDropListenerReady = false;
    setPlaybackPowerSave(false);
    void discordRpc.clear().catch(() => undefined);
  };
  wc.on('will-navigate', (ev, u) => { if (!isAllowedNav(u)) { ev.preventDefault(); if (HTTP_RE.test(String(u || ''))) void shell.openExternal(u).catch(() => undefined); } });
  wc.on('will-redirect', (ev, u) => { if (!isAllowedNav(u)) ev.preventDefault(); });
  wc.on('did-start-navigation', (_ev, _u, isInPlace, isMainFrame) => { if (isMainFrame && !isInPlace) resetRenderState(); });
  wc.on('render-process-gone', resetRenderState);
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
  wc.setWindowOpenHandler(({ url }) => { if (HTTP_RE.test(String(url || ''))) void shell.openExternal(url).catch(() => undefined); return { action: 'deny' }; });
  wc.on('did-finish-load', () => { flushDeepLink(); flushLocalDrop(); });
  win.loadURL(`${serverOrigin}/`);
}

// ---- IPC handlers ----
function registerIpc() {
  onMain('easyplay:open-site', (_e, payload) => {
    const isObj = Boolean(payload && typeof payload === 'object');
    const url = typeof payload === 'string' ? payload : payload?.url;
    if (typeof url !== 'string' || !HTTP_RE.test(url)) return;
    openSiteWindow(url, {
      blocklist: handle.ctx.blocklist, siteRules: handle.ctx.settings.get().siteRules ?? {},
      autoPlay: isObj ? payload.autoPlay !== false : true,
      autoStart: isObj ? (payload.autoStart !== undefined ? Boolean(payload.autoStart) : Boolean(payload.title)) : false,
      title: isObj ? payload.title : '', search: isObj ? payload.search : '', year: isObj ? payload.year : '', meta: isObj ? payload.meta : null
    });
  });

  onMain('easyplay:open-site-chain', (_e, payload) => {
    const list = Array.isArray(payload?.sites) ? payload.sites.filter((s) => s && HTTP_RE.test(s.url)) : [];
    if (list.length) startSiteChain(list, payload.title ?? '', payload.year ?? '', handle.ctx.blocklist, handle.ctx.settings.get().siteRules ?? {}, payload.meta ?? null);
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
    setPlaybackPowerSave(Boolean(active));
    return Boolean(powerSaveId !== null && powerSaveBlocker.isStarted(powerSaveId));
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
      return normalizeLocalFilePaths(res.filePaths, { allowAnyExt: true });
    } catch {
      return [];
    }
  }, []);
  onMain('easyplay:local-drop-raw', (_e, rawPaths) => {
    const files = normalizeLocalFilePaths(rawPaths, { allowAnyExt: false });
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
  handleMain('easyplay:detect-external-players', () => detectExternalPlayers().map(({ id, name }) => ({ id, name })), []);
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
    const version = (await u.autoUpdater.checkForUpdates())?.updateInfo?.version ?? '';
    return { ok: true, available: Boolean(version) && version !== app.getVersion(), version };
  }), { ok: false, reason: 'unauthorized' });
  handleMain('easyplay:update-install', () => runUpdate(async (u) => {
    await u.autoUpdater.downloadUpdate();
    isQuitting = true;
    u.autoUpdater.quitAndInstall(false, true);
    return { ok: true };
  }), { ok: false, reason: 'unauthorized' });

  // ---- Easy Play site bridge (from site windows) ----
  onSite('ep:stream', (tab, msg) => {
    if (!msg || typeof msg.url !== 'string' || !HTTP_RE.test(msg.url)) return;
    const origin = (typeof msg.crossOrigin === 'string' && HTTP_RE.test(msg.crossOrigin) ? msg.crossOrigin : '') || safeOrigin(msg.pageUrl);
    tab.sniffer.manifest(msg.url, Boolean(msg.dash), origin ? { referer: origin, 'user-agent': SITE_UA } : {});
    captureBest(tab);
  });
  onSite('ep:videoPlaying', (tab, msg) => {
    if (!msg || typeof msg !== 'object') return;
    const origin = safeOrigin(msg.pageUrl);
    const headers = { ...(origin ? { referer: origin } : {}), 'user-agent': SITE_UA };
    if (msg.src && HTTP_RE.test(msg.src) && (Number(msg.duration || 0) >= 45 || Number(msg.width || 0) >= 240)) tab.sniffer.confirmedVideo?.(msg.src, headers);
    if (Array.isArray(msg.resources)) {
      for (const u of msg.resources) if (typeof u === 'string' && HTTP_RE.test(u)) tab.sniffer.request(u, headers, (hit) => pushCaptured(tab, hit));
    }
    captureBest(tab);
  });
  onSite('ep:subtitle', (tab, msg) => {
    if (!msg || typeof msg.url !== 'string' || !HTTP_RE.test(msg.url)) return;
    tab.sniffer.subtitle(String(msg.url), String(msg.label ?? ''));
    sendWin('easyplay:site-subtitles', tab.sniffer.subtitles());
  });
  onSite('ep:servers', (tab, msg) => {
    if (!msg || typeof msg.json !== 'string' || msg.json.length > 262_144) return;
    try {
      const raw = JSON.parse(msg.json);
      tab.sites = Array.isArray(raw)
        ? raw.filter((s) => s && !(s.kind === 'a' && !core.isAudioLabel(String(s.label ?? ''))) && !(s.kind === 'q' && /^(\d+s|\d+(?:\.\d+)?x|normal)$/i.test(String(s.label ?? '').trim()))).slice(0, 40)
        : [];
      sendWin('easyplay:servers', tab.sites);
      if (tab.autoPlay && !tab.autoChosen) {
        const servers = tab.sites.filter((s) => s.kind === 's');
        const pick = servers.find((s) => s.on) ?? servers[0];
        if (pick) { tab.autoChosen = true; tab.sniffer.switching(); execSite(tab.wc, `postMessage(${clickChoiceMsg(pick)},'*')`); }
      }
    } catch {}
  });
  onSite('ep:scanDone', () => sendWin('easyplay:scanDone'));
  onSite('ep:episodeFound', () => sendWin('easyplay:scanDone'));
  ipcMain.on('ep:clicked', () => {});
}

// ---- smoke mode, startup & graceful shutdown ----
const smokeReport = (line) => { try { fs.appendFileSync(process.env.EASYPLAY_SMOKE_FILE ?? 'smoke.log', `${line}\n`); } catch {} };
configureHardwareAcceleration();
if (process.env.EASYPLAY_SMOKE === '1') {
  setTimeout(() => { smokeReport('TIMEOUT app never became ready'); app.exit(2); }, 25000);
}
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

function resolveUiDir() {
  let devUi = '';
  try { devUi = path.join(path.dirname(require.resolve('@easyplay/ui/package.json')), 'dist'); } catch {}
  const resUi = process.resourcesPath ? path.join(process.resourcesPath, 'ui') : '';
  const ordered = app.isPackaged ? [resUi, devUi] : [devUi, resUi];
  return ordered.find((d) => d && fs.existsSync(path.join(d, 'index.html'))) || resUi || undefined;
}

if (singleInstance) {
  app.whenReady().then(async () => {
    const server = loadServer(), uiDir = resolveUiDir();
    const basePort = Number(process.env.PORT || process.env.EASYPLAY_PORT || 8085) || 8085;
    let lastErr = null;
    for (let portShift = 0; portShift < 8; portShift++) {
      try { handle = await server.createEasyPlayServer({ portShift, dataDir: app.getPath('userData'), uiDir }); break; }
      catch (err) { if (err?.code === 'EADDRINUSE' || err?.code === 'EACCES') { lastErr = err; continue; } throw err; }
    }
    if (!handle) {
      dialog.showMessageBoxSync({
        type: 'error', title: 'Easy Play', message: 'Easy Play could not open a port.',
        detail: `Ports ${basePort}–${basePort + 7} are unavailable (${lastErr?.code || 'in use'}). Another Easy Play instance may be running — close it, or set EASYPLAY_PORT, then start Easy Play again.`
      });
      return app.exit(1);
    }
    serverOrigin = `http://127.0.0.1:${handle.port}`;
    handle.ctx.catalog.lateHosts().then((h) => { lateHostsCache = h; }).catch(() => undefined);
    siteSession = session.fromPartition(SITE_PARTITION);
    attachSessionHandlers(siteSession);
    await syncSiteProxy(siteSession, handle);
    if (typeof handle.ctx.broadcast === 'function') {
      const origBroadcast = handle.ctx.broadcast;
      handle.ctx.broadcast = (type, data) => { origBroadcast(type, data); if (type === 'warp:status') void syncSiteProxy(siteSession, handle); };
    }
    registerIpc();
    loadDesktopPrefs();
    installApplicationMenu();
    setupTray();
    createWindow();
    if (process.env.EASYPLAY_SMOKE === '1') {
      console.log('SMOKE OK — server on ' + serverOrigin);
      smokeReport('SMOKE OK server=' + serverOrigin);
      setTimeout(() => { smokeReport('quit'); app.exit(0); }, 3000);
    }
  }).catch((err) => { smokeReport('ERROR ' + (err?.stack || String(err))); app.exit(1); });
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

app.on('before-quit', (e) => {
  isQuitting = true;
  setPlaybackPowerSave(false);
  if (!closingServer) { e.preventDefault(); closingServer = true; shutdownApp({ forceExit: false, exitCode: 0 }); }
});
app.on('will-quit', () => {
  setPlaybackPowerSave(false);
  try { discordRpc.destroy(); } catch {}
});
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.once(sig, () => { if (!closingServer) { closingServer = true; shutdownApp({ forceExit: true, exitCode: 0 }); } });
}
app.on('activate', showMainWindow);
app.on('window-all-closed', () => { if (!(keepRunningInBackground && tray && !isQuitting)) app.quit(); });
