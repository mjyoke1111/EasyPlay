/* eslint-disable */
const { contextBridge, ipcRenderer } = require('electron');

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

const shared = { isDesktop: true, platform: process.platform, setPlaybackActive, getLanInfo, onDeepLink };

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
  toggleFullscreen: () => invoke('easyplay:toggle-fullscreen'),
  isFullscreen: () => invoke('easyplay:is-fullscreen'),
  detectExternalPlayers: () => invoke('easyplay:detect-external-players'),
  openExternalPlayer: (opts) => invoke('easyplay:open-external-player', opts),
  showSite: () => send('easyplay:show-site')
});

contextBridge.exposeInMainWorld('easyplayDesktop', shared);
