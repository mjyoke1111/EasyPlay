/* eslint-disable */
const { contextBridge, ipcRenderer, webUtils } = require('electron');

const makeListener = (channel, initChannel, shouldEmit) => {
  let active = null;
  ipcRenderer.on(channel, (_e, data) => { if (typeof active === 'function') active(data); });
  return (cb) => {
    active = typeof cb === 'function' ? cb : null;
    if (active && initChannel) {
      void ipcRenderer.invoke(initChannel).then((v) => { if (active === cb && shouldEmit(v)) cb(v); }).catch(() => undefined);
    }
    return () => { if (active === cb) active = null; };
  };
};

const send = (ch, arg) => (arg === undefined ? ipcRenderer.send(ch) : ipcRenderer.send(ch, arg));
const invoke = (ch, arg) => (arg === undefined ? ipcRenderer.invoke(ch) : ipcRenderer.invoke(ch, arg));

const setPlaybackActive = (active) => invoke('easyplay:set-playback-active', Boolean(active)).catch(() => false);
const getLanInfo = () => invoke('easyplay:get-lan-info');
const onDeepLink = makeListener('easyplay:deep-link', 'easyplay:consume-pending-deep-link', (u) => typeof u === 'string' && Boolean(u));
const setDiscordPresence = (payload) => invoke('easyplay:set-discord-presence', payload ?? null).catch(() => false);
const getHardwareCaps = () => invoke('easyplay:get-hardware-caps').catch(() => ({
  gpuAccel: false, hevc: false, av1: false, hdr: false, platform: process.platform
}));
const openLocalFiles = () => invoke('easyplay:open-local-files').then((res) => (Array.isArray(res) ? res : [])).catch(() => []);
const onLocalDrop = makeListener(
  'easyplay:local-drop',
  'easyplay:consume-pending-local-drop',
  (list) => Array.isArray(list) && list.length > 0
);

// Electron 32+ removed File.prototype.path; extract real OS paths via webUtils.getPathForFile
// in the preload script and forward them through the main process for safe validation.
const getDroppedFilePath = (file) => {
  if (!file) return '';
  try {
    if (webUtils && typeof webUtils.getPathForFile === 'function') {
      const p = webUtils.getPathForFile(file);
      if (typeof p === 'string' && p && !p.includes('\0')) return p;
    }
  } catch {}
  return typeof file.path === 'string' && !file.path.includes('\0') ? file.path : '';
};

try {
  const hasDroppedFiles = (ev) => {
    const dt = ev && ev.dataTransfer;
    if (!dt) return false;
    if (dt.files && dt.files.length > 0) return true;
    try { return Array.from(dt.types || []).includes('Files'); } catch { return false; }
  };
  window.addEventListener('dragover', (ev) => {
    if (!hasDroppedFiles(ev)) return;
    ev.preventDefault();
    try { if (ev.dataTransfer) ev.dataTransfer.dropEffect = 'copy'; } catch {}
  }, false);
  window.addEventListener('drop', (ev) => {
    const files = ev && ev.dataTransfer && ev.dataTransfer.files;
    if (!files || !files.length) return;
    ev.preventDefault();
    const paths = [];
    const maxFiles = Math.min(files.length, 256);
    for (let i = 0; i < maxFiles && paths.length < 64; i++) {
      const p = getDroppedFilePath(files[i]);
      if (p) paths.push(p);
    }
    if (paths.length) send('easyplay:local-drop-raw', paths);
  }, false);
} catch {}

const shared = {
  isDesktop: true,
  platform: process.platform,
  setPlaybackActive,
  getLanInfo,
  onDeepLink,
  setDiscordPresence,
  getHardwareCaps,
  openLocalFiles,
  onLocalDrop
};

contextBridge.exposeInMainWorld('easyplay', {
  ...shared,
  openSite: (url, title, extra) => send('easyplay:open-site', {
    url, autoPlay: true, autoStart: !extra?.manual && Boolean(title),
    title: title ?? '', search: extra?.search ?? '', year: extra?.year ?? '', meta: extra?.meta ?? null
  }),
  openSiteChain: (sites, title, year, meta) => send('easyplay:open-site-chain', { sites, title, year, meta: meta ?? null }),
  cancelChain: () => send('easyplay:chain-cancel'),
  clearCaptured: () => send('easyplay:clear-captured'),
  reportPlaying: () => send('easyplay:playing'),
  reportPlayFailed: () => send('easyplay:play-failed'),
  siteOnlyFallback: (host) => send('easyplay:site-only-fallback', { host }),
  getCaptured: () => invoke('easyplay:get-captured'),
  scanServers: () => send('easyplay:scan-servers'),
  chooseServer: (choice) => send('easyplay:choose-server', choice),
  onCapturedStreams: makeListener('easyplay:captured-streams', 'easyplay:get-captured', (l) => Boolean(l && l.length)),
  onServers: makeListener('easyplay:servers'),
  onSiteStream: makeListener('easyplay:site-stream'),
  onSiteSubtitles: makeListener('easyplay:site-subtitles'),
  onChainProgress: makeListener('easyplay:chain-progress'),
  onChainDone: makeListener('easyplay:chain-done'),
  raceSites: (payload) => invoke('easyplay:race-sites', payload),
  warmRace: (payload) => invoke('easyplay:race-warm', payload),
  cancelWarmRace: () => send('easyplay:race-warm-cancel'),
  cancelRace: () => send('easyplay:race-cancel'),
  onRaceProgress: makeListener('easyplay:race-progress'),
  updateCheck: () => invoke('easyplay:update-check'),
  updateInstall: () => invoke('easyplay:update-install'),
  onUpdateAvailable: makeListener('easyplay:update-available', 'easyplay:get-update-state', (s) => Boolean(s && (s.available || s.downloaded))),
  onUpdateProgress: makeListener('easyplay:update-progress'),
  onUpdateDownloaded: makeListener('easyplay:update-downloaded', 'easyplay:get-update-state', (s) => Boolean(s && s.downloaded)),
  toggleFullscreen: () => invoke('easyplay:toggle-fullscreen'),
  isFullscreen: () => invoke('easyplay:is-fullscreen'),
  onFullscreenChange: makeListener('easyplay:fullscreen', 'easyplay:is-fullscreen', (v) => typeof v === 'boolean'),
  detectExternalPlayers: () => invoke('easyplay:detect-external-players'),
  openExternalPlayer: (opts) => invoke('easyplay:open-external-player', opts),
  showSite: () => send('easyplay:show-site')
});

contextBridge.exposeInMainWorld('easyplayDesktop', shared);
