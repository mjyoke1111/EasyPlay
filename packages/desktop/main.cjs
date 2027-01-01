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
  ipcMain, session, screen, powerSaveBlocker, shell, webFrameMain,
  desktopCapturer, systemPreferences
} = (electron && typeof electron === 'object') ? electron : {};
const isElectronMain = Boolean(
  app && typeof app.whenReady === 'function' && typeof app.requestSingleInstanceLock === 'function'
);
const path = require('path');
const fs = require('fs');
const core = require('@easyplay/core');
const { createDiscordRpc } = require('./discord-rpc.cjs');
const security = require('./lib/security.cjs');
const extPlayers = require('./lib/external-players.cjs');
const { createPowerSaveController, canCreateTray, createWindowTray } = require('./lib/window-tray.cjs');
const { setTabPageUrl, createSiteBrowser } = require('./lib/site-browser.cjs');

const {
  HTTP_RE, SITE_PARTITION, SITE_UA, LOCAL_MEDIA_EXTS, LOCAL_DIALOG_FILTERS,
  MAX_SITE_IPC_BYTES, VALID_CHOICE_KINDS, MAIN_ALLOWED_PERMISSIONS,
  isEnvTruthy, isSmokeMode, safeOrigin, isLoopbackOrMetadataHost,
  parseAllowedSiteUrl, isBlockedSiteRequestUrl, isSameOriginUrl,
  isSafeExternalOpenUrl, extractInlineScriptHashes, buildMainWindowCsp,
  isAllowedMainPermission, attachMainSessionHandlers, sanitizeSitePayload,
  safeJsonParse, safeJsonForJs, sanitizeChoiceField, clickChoiceMsg,
  normalizeLocalFilePaths, extractLocalFilesFromArgv, sanitizeDeepLink, extractDeepLinkFromArgv
} = security;

const compareSemver = core.compareSemver;

// ---- cached server module loaders ----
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

let updaterModule = null;
let autoUpdatePrompted = false;
let downloadedUpdateVersion = '';
const AUTO_UPDATE_INTERVAL_MS = 30 * 60 * 1000;
const RELEASE_FALLBACK_URL = 'https://github.com/mjyoke1111/EasyPlay/releases/latest';
const getAppVersion = () => (typeof app?.getVersion === 'function' ? String(app.getVersion() || '') : '');
const buildReleaseUrl = (info, ver) => (
  typeof info?.releaseNotesUrl === 'string' && HTTP_RE.test(info.releaseNotesUrl)
    ? info.releaseNotesUrl
    : (ver ? `https://github.com/mjyoke1111/EasyPlay/releases/tag/v${String(ver).replace(/^v/i, '')}` : RELEASE_FALLBACK_URL)
);
let latestUpdateState = {
  available: false,
  current: getAppVersion(),
  version: '',
  downloaded: false,
  downloadedVersion: '',
  downloadPercent: 0,
  url: ''
};
function startAutoUpdates() {
  if (isSmokeMode() || isEnvTruthy(process.env.CI) || isEnvTruthy(process.env.EASYPLAY_DISABLE_AUTO_UPDATE)) return;
  const run = async () => {
    const u = loadUpdater();
    if (!u) return;
    try {
      u.autoUpdater.autoDownload = false;
      const res = await u.autoUpdater.checkForUpdates();
      const { available } = resolveUpdateAvailability(res, getAppVersion());
      if (available && !downloadedUpdateVersion) {
        await u.autoUpdater.downloadUpdate();
      }
    } catch {}
  };
  const startupTimer = setTimeout(() => { void run(); }, 2500);
  startupTimer.unref?.();
  const t = setInterval(() => { void run(); }, AUTO_UPDATE_INTERVAL_MS);
  t.unref?.();
}

async function prepareQuitAndInstall(u) {
  windowTray.setIsQuitting(true);
  windowTray.setClosingServer(true);
  windowTray.setPlaybackPowerSave(false);
  try { discordRpc.destroy(); } catch {}
  windowTray.destroyTray?.();
  siteBrowser.closeSiteTabsAndRaces();
  const hasWrites = Boolean(windowTray.hasPendingWrites?.());
  if (hasWrites || handle) {
    const ops = [];
    if (hasWrites) ops.push(windowTray.flushWriteQueues());
    if (handle) {
      const srv = handle;
      handle = null;
      ops.push(Promise.resolve(srv.close()).catch(() => undefined));
    }
    await Promise.race([
      Promise.allSettled(ops),
      new Promise((r) => { const tm = setTimeout(r, 3000); tm.unref?.(); })
    ]);
  }
  u.autoUpdater.quitAndInstall(false, true);
}
function loadUpdater() {
  if (!app.isPackaged) return null;
  if (updaterModule !== null) return updaterModule || null;
  try {
    updaterModule = require('electron-updater');
    updaterModule.autoUpdater.autoDownload = false;
    updaterModule.autoUpdater.autoInstallOnAppQuit = true;
    updaterModule.autoUpdater.on?.('update-available', (info) => {
      const version = String(info?.version || '').trim();
      const current = getAppVersion();
      const url = buildReleaseUrl(info, version);
      latestUpdateState = {
        ...latestUpdateState,
        available: Boolean(version),
        current,
        version: version || latestUpdateState.version,
        url
      };
      windowTray.sendWin('easyplay:update-available', { ...latestUpdateState });
    });
    updaterModule.autoUpdater.on?.('download-progress', (p) => {
      const percent = Number(p?.percent) || 0;
      const clamped = Math.max(0, Math.min(100, Math.round(percent)));
      latestUpdateState = {
        ...latestUpdateState,
        current: latestUpdateState.current || getAppVersion(),
        available: latestUpdateState.available || Boolean(latestUpdateState.version),
        downloadPercent: clamped
      };
      windowTray.sendWin('easyplay:update-progress', {
        percent, bytesPerSecond: Number(p?.bytesPerSecond) || 0,
        transferred: Number(p?.transferred) || 0, total: Number(p?.total) || 0,
        version: latestUpdateState.version
      });
    });
    updaterModule.autoUpdater.on?.('update-downloaded', (info) => {
      const version = String(info?.version || '').trim();
      downloadedUpdateVersion = version;
      latestUpdateState = {
        ...latestUpdateState,
        available: true,
        current: getAppVersion(),
        version: version || latestUpdateState.version,
        downloaded: true,
        downloadedVersion: version || latestUpdateState.downloadedVersion,
        downloadPercent: 100,
        url: buildReleaseUrl(info, version || latestUpdateState.version)
      };
      windowTray.sendWin('easyplay:update-downloaded', {
        version: latestUpdateState.version,
        available: true,
        current: latestUpdateState.current,
        downloaded: true,
        downloadedVersion: latestUpdateState.downloadedVersion,
        downloadPercent: 100,
        url: latestUpdateState.url
      });
      if (!autoUpdatePrompted && typeof dialog?.showMessageBox === 'function' && !isSmokeMode()) {
        autoUpdatePrompted = true;
        const mainWin = windowTray.getWin();
        const boxOpts = {
          type: 'info', buttons: ['Restart now', 'Later'], defaultId: 0, cancelId: 1,
          title: 'easyPLAY update ready', message: `easyPLAY ${version} has been downloaded.`,
          detail: 'Restart to finish updating. If you choose Later, it installs automatically the next time you quit.'
        };
        const boxPromise = mainWin && !mainWin.isDestroyed()
          ? dialog.showMessageBox(mainWin, boxOpts)
          : dialog.showMessageBox(boxOpts);
        boxPromise.then((r) => {
          if (r?.response === 0) void prepareQuitAndInstall(updaterModule);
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

function resolveUpdateAvailability(res, currentVersion) {
  const version = String(res?.updateInfo?.version || '');
  if (!version) return { available: false, version: '' };
  if (typeof res?.isUpdateAvailable === 'boolean') return { available: res.isUpdateAvailable, version };
  return { available: compareSemver(version, currentVersion) > 0, version };
}

// ---- runtime state & controllers ----
const GPU_DISABLED = isEnvTruthy(process.env.EASYPLAY_DISABLE_GPU) || isSmokeMode();
const discordRpc = createDiscordRpc();
let handle = null;
let serverOrigin = '';
let lateHostsCache = [];
let resolvedUiDir = '';
let singleInstance = false;

let siteBrowser;
const windowTray = createWindowTray({
  electron: { app, BrowserWindow, Menu, Tray, nativeImage, clipboard, dialog, session, screen, powerSaveBlocker, shell, desktopCapturer, systemPreferences },
  baseDir: __dirname,
  GPU_DISABLED,
  discordRpc,
  loadServerModule,
  closeSiteTabsAndRaces: () => siteBrowser.closeSiteTabsAndRaces(),
  getHandle: () => handle,
  setHandle: (v) => { handle = v; },
  getServerOrigin: () => serverOrigin,
  getResolvedUiDir: () => resolvedUiDir
});
siteBrowser = createSiteBrowser({
  electron: { BrowserWindow, session, webFrameMain },
  baseDir: __dirname,
  loadServerModule,
  getServerOrigin: () => serverOrigin,
  getHandle: () => handle,
  getWin: () => windowTray.getWin(),
  sendWin: (ch, data) => windowTray.sendWin(ch, data),
  showMainWindow: () => windowTray.showMainWindow(),
  resolveAppIcon: () => windowTray.resolveAppIcon(),
  getLateHostsCache: () => lateHostsCache
});

const isAllowedNav = (rawUrl, expectedOrigin = serverOrigin) => security.isAllowedNav(rawUrl, expectedOrigin);
const isSafeHttpUrl = (rawUrl, expectedOrigin = serverOrigin) => security.isSafeHttpUrl(rawUrl, expectedOrigin);
const launchExternalPlayer = (opts) => extPlayers.launchExternalPlayer(opts, (u) => shell.openExternal(u));
const smokeReport = (line, { env = process.env, argv = process.argv } = {}) => {
  if (isSmokeMode(env, argv)) try { fs.appendFileSync(env?.EASYPLAY_SMOKE_FILE || 'smoke.log', `${line}\n`); } catch {}
};

function resolveUiDir() {
  let devUi = '';
  try { devUi = path.join(path.dirname(require.resolve('@easyplay/ui/package.json')), 'dist'); } catch {}
  const siblingUi = path.join(__dirname, '..', 'ui', 'dist');
  const resUi = process.resourcesPath ? path.join(process.resourcesPath, 'ui') : '';
  const ordered = app?.isPackaged ? [resUi, devUi, siblingUi] : [devUi, siblingUi, resUi];
  return ordered.find((d) => d && fs.existsSync(path.join(d, 'index.html'))) || resUi || undefined;
}

function initSingleInstanceBootstrap() {
  windowTray.setPendingDeepLink(extractDeepLinkFromArgv(process.argv));
  windowTray.setPendingLocalDrop(extractLocalFilesFromArgv(process.argv));
  singleInstance = app.requestSingleInstanceLock();
  if (!singleInstance) {
    app.quit();
  } else {
    try {
      for (const scheme of ['easyplay', 'stremio', 'nuvio']) {
        if (process.defaultApp && process.argv.length >= 2) app.setAsDefaultProtocolClient(scheme, process.execPath, [path.resolve(process.argv[1])]);
        else app.setAsDefaultProtocolClient(scheme);
      }
    } catch {}
    app.on('open-url', (event, url) => { event.preventDefault(); windowTray.forwardDeepLink(url); });
    app.on('open-file', (event, filePath) => { event.preventDefault(); windowTray.forwardLocalDrop([filePath]); });
    app.on('second-instance', (_event, argv) => {
      windowTray.showMainWindow();
      const deepLink = extractDeepLinkFromArgv(argv);
      if (deepLink) windowTray.forwardDeepLink(deepLink);
      const localFiles = extractLocalFilesFromArgv(argv);
      if (localFiles.length) windowTray.forwardLocalDrop(localFiles.map((f) => f.path));
    });
  }
  process.on('uncaughtException', (err) => { windowTray.setPlaybackPowerSave(false); console.error('[EasyPlay] uncaughtException:', err?.stack || err); });
  process.on('unhandledRejection', (reason) => console.error('[EasyPlay] unhandledRejection:', reason));
}

// ---- IPC handlers ----
const onMain = (ch, fn) => ipcMain.on(ch, (e, ...a) => { if (windowTray.isMainSender(e)) fn(e, ...a); });
const handleMain = (ch, fn, fallback) => ipcMain.handle(ch, (e, ...a) => (windowTray.isMainSender(e) ? fn(e, ...a) : fallback));
// Mirror buildRaceReq's settings fallback so peekWarm sees the same effective
// maxQuality / autoPlayProfile as the warm race itself.
function mergeWarmSettings(payload, settingsNow) {
  const req = payload && typeof payload === 'object' ? payload : {};
  const settings = settingsNow && typeof settingsNow === 'object' ? settingsNow : {};
  const maxQuality = Number(req.maxQuality ?? settings.maxQuality ?? 0) || 0;
  const autoPlayProfile = (req.autoPlayProfile && typeof req.autoPlayProfile === 'object')
    ? req.autoPlayProfile
    : (settings.autoPlayProfile && typeof settings.autoPlayProfile === 'object' ? settings.autoPlayProfile : undefined);
  return { ...req, maxQuality, ...(autoPlayProfile ? { autoPlayProfile } : {}) };
}
const onSite = (ch, fn) => ipcMain.on(ch, (e, msg) => {
  const senderId = e && e.sender && typeof e.sender.id === 'number' ? e.sender.id : null;
  if (senderId === null) return;
  const tab = siteBrowser.siteTabs.get(senderId);
  if (!tab) return;
  const sanitized = sanitizeSitePayload(msg, MAX_SITE_IPC_BYTES);
  if (sanitized.ok) fn(tab, sanitized.value);
});

function registerIpc() {
  onMain('easyplay:open-site', (_e, payload) => {
    const isObj = Boolean(payload && typeof payload === 'object');
    const url = typeof payload === 'string' ? payload : payload?.url;
    if (typeof url !== 'string' || !HTTP_RE.test(url) || isBlockedSiteRequestUrl(url)) return;
    const settings = handle?.ctx?.settings?.get?.();
    siteBrowser.openSiteWindow(url, {
      blocklist: handle?.ctx?.blocklist, siteRules: settings?.siteRules ?? {},
      playerMode: settings?.sitePlayerMode ?? 'auto',
      autoPlay: isObj ? payload.autoPlay !== false : true,
      autoStart: isObj ? (payload.autoStart !== undefined ? Boolean(payload.autoStart) : Boolean(payload.title)) : false,
      title: isObj ? payload.title : '', search: isObj ? payload.search : '', year: isObj ? payload.year : '', meta: isObj ? payload.meta : null
    });
  });

  onMain('easyplay:open-site-chain', (_e, payload) => {
    const list = Array.isArray(payload?.sites) ? payload.sites.filter((s) => s && HTTP_RE.test(s.url) && !isBlockedSiteRequestUrl(s.url)) : [];
    if (list.length) {
      const settings = handle?.ctx?.settings?.get?.();
      siteBrowser.startSiteChain(list, payload.title ?? '', payload.year ?? '', handle?.ctx?.blocklist, settings?.siteRules ?? {}, payload.meta ?? null, settings?.sitePlayerMode ?? 'auto');
    }
  });

  onMain('easyplay:site-only-fallback', () => {
    siteBrowser.showSiteWins();
    siteBrowser.eachSiteTab((t) => siteBrowser.execSite(t.wc, "postMessage({fp:'release'},'*');postMessage({fp:'play'},'*')"));
  });
  onMain('easyplay:chain-cancel', () => {
    const ct = siteBrowser.getChainTab();
    if (ct) { siteBrowser.stopChain(ct); siteBrowser.destroyWin(ct.win); }
    siteBrowser.clearChainTab();
    windowTray.sendWin('easyplay:chain-done', { ok: false, canceled: true });
  });
  onMain('easyplay:race-cancel', () => {
    const r = siteBrowser.getActiveRace();
    if (r) { r.cancel(); siteBrowser.setActiveRace(null); }
  });
  onMain('easyplay:race-warm-cancel', () => {
    const w = siteBrowser.getWarmRaceHandle();
    if (w) { w.cancel(); siteBrowser.setWarmRaceHandle(null); }
  });

  handleMain('easyplay:set-playback-active', (_e, active) => windowTray.setPlaybackPowerSave(Boolean(active)), false);
  handleMain('easyplay:get-lan-info', windowTray.getLanInfo, null);
  handleMain('easyplay:consume-pending-deep-link', () => windowTray.consumeDeepLinkReady(), '');
  handleMain('easyplay:set-discord-presence', async (_e, payload) => {
    try {
      if (payload == null) return await discordRpc.clear();
      return typeof payload === 'object' ? await discordRpc.setPresence(payload) : false;
    } catch { return false; }
  }, false);
  handleMain('easyplay:get-hardware-caps', () => windowTray.getHardwareCaps(), {
    gpuAccel: false, hevc: false, av1: false, hdr: false, platform: process.platform
  });
  handleMain('easyplay:open-local-files', async () => {
    try {
      const targetWin = windowTray.getWin();
      const res = await dialog.showOpenDialog(targetWin && !targetWin.isDestroyed() ? targetWin : undefined, {
        title: 'Open Local Media', properties: ['openFile', 'multiSelections'], filters: LOCAL_DIALOG_FILTERS
      });
      if (!res || res.canceled || !Array.isArray(res.filePaths) || !res.filePaths.length) return [];
      return normalizeLocalFilePaths(res.filePaths, { allowAnyExt: true, requireAbsolute: true });
    } catch { return []; }
  }, []);
  onMain('easyplay:local-drop-raw', (_e, rawPaths) => {
    const files = normalizeLocalFilePaths(rawPaths, { allowAnyExt: false, requireAbsolute: true });
    if (!files.length) return;
    if (windowTray.getLocalDropListenerReady()) windowTray.sendWin('easyplay:local-drop', files);
    else windowTray.setPendingLocalDrop(files);
  });
  handleMain('easyplay:consume-pending-local-drop', () => windowTray.consumeLocalDropReady(), []);

  handleMain('easyplay:race-warm', async (_e, payload) => {
    const racer = handle?.ctx?.racer;
    if (!racer) return { started: false, cached: false };
    // Ask the server StreamRacer whether the cached winner is still the right
    // answer for these sites (it knows declared 4K / higher-tier potential).
    // Desktop races through its own browser session, so the racer must not
    // launch anything here.
    const warmPayload = mergeWarmSettings(payload, handle?.ctx?.settings?.get?.() ?? {});
    const decision = racer.peekWarm(warmPayload);
    if (decision.hasCached && decision.cached) return { started: false, cached: true };
    const active = siteBrowser.getActiveRace();
    if (active && !active.aborted) return { started: false, cached: false };
    const prevWarm = siteBrowser.getWarmRaceHandle();
    if (prevWarm) { prevWarm.cancel(); siteBrowser.setWarmRaceHandle(null); }
    const nextWarm = siteBrowser.startDesktopRace(warmPayload, { warm: true });
    siteBrowser.setWarmRaceHandle(nextWarm);
    return nextWarm.warmResult ?? { started: true, cached: false, raceId: nextWarm.id };
  }, { started: false, cached: false });

  handleMain('easyplay:race-sites', async (_e, payload) => {
    const cacheKey = String(payload?.cacheKey ?? '');
    const warm = siteBrowser.getWarmRaceHandle();
    const keepWarmId = !payload?.forceFresh && !payload?.enumerate && cacheKey && warm?.cacheKey === cacheKey && !warm.aborted ? warm.id : '';
    siteBrowser.cancelRaces(keepWarmId);
    if (keepWarmId) {
      siteBrowser.clearWarmRaceId(keepWarmId);
      siteBrowser.setWarmRaceHandle(null);
    }
    const next = siteBrowser.startDesktopRace(payload, { warm: false });
    siteBrowser.setActiveRace(next);
    return next.promise;
  }, { ok: false, backups: [], tried: 0, elapsedMs: 0, error: 'Unauthorized sender' });

  onMain('easyplay:clear-captured', () => {
    siteBrowser.eachSiteTab((t) => { t.captured.length = 0; t.sniffer?.fresh(); });
    windowTray.sendWin('easyplay:captured-streams', []);
  });
  handleMain('easyplay:get-captured', siteBrowser.serializeCaptured, []);
  onMain('easyplay:playing', () => {
    const ct = siteBrowser.getChainTab();
    if (!ct?.chain?.active) return;
    siteBrowser.stopChain(ct);
    let host = '';
    try { host = new URL(ct.pageUrl).hostname; } catch {}
    windowTray.sendWin('easyplay:chain-done', { ok: true, host });
  });
  onMain('easyplay:play-failed', () => {
    const ct = siteBrowser.getChainTab();
    if (ct?.chain?.active) siteBrowser.chainNext(ct);
  });
  handleMain('easyplay:toggle-fullscreen', () => {
    const w = windowTray.getWin();
    if (!w || w.isDestroyed()) return false;
    const next = !w.isFullScreen();
    w.setFullScreen(next);
    return next;
  }, false);
  handleMain('easyplay:is-fullscreen', () => { const w = windowTray.getWin(); return Boolean(w && !w.isDestroyed() && w.isFullScreen()); }, false);
  handleMain('easyplay:detect-external-players', async () => (await extPlayers.detectExternalPlayers()).map(({ id, name }) => ({ id, name })), []);
  handleMain('easyplay:open-external-player', (_e, opts) => launchExternalPlayer(opts), { ok: false, error: 'Unauthorized sender' });
  onMain('easyplay:show-site', siteBrowser.showSiteWins);
  onMain('easyplay:scan-servers', () => siteBrowser.eachSiteTab((t) => siteBrowser.execSite(t.wc, "postMessage({fp:'servers',gen:Date.now()},'*')")));
  onMain('easyplay:choose-server', (_e, choice) => {
    if (!choice || typeof choice !== 'object') return;
    const msg = clickChoiceMsg(choice);
    siteBrowser.eachSiteTab((t) => { t.autoHanded = ''; t.sniffer.switching(); t.sniffer.rearm?.(); siteBrowser.execSite(t.wc, `postMessage(${msg},'*')`); });
  });

  const runUpdate = async (fn) => {
    const updater = loadUpdater();
    if (!updater) return { ok: false, reason: 'updates only work in an installed build' };
    try { return await fn(updater); } catch (err) { return { ok: false, reason: String(err?.message || err).split('\n')[0] }; }
  };
  handleMain('easyplay:get-update-state', () => ({ ...latestUpdateState, current: latestUpdateState.current || getAppVersion() }), null);
  handleMain('easyplay:update-check', () => runUpdate(async (u) => {
    const res = await u.autoUpdater.checkForUpdates();
    const current = getAppVersion();
    const resolved = resolveUpdateAvailability(res, current);
    if (resolved.available) {
      latestUpdateState = {
        ...latestUpdateState,
        available: true,
        current,
        version: resolved.version || latestUpdateState.version,
        url: buildReleaseUrl(res?.updateInfo, resolved.version || latestUpdateState.version)
      };
    }
    return { ok: true, ...resolved };
  }), { ok: false, reason: 'unauthorized' });
  handleMain('easyplay:update-install', () => runUpdate(async (u) => {
    if (downloadedUpdateVersion) {
      await prepareQuitAndInstall(u);
      return { ok: true, version: downloadedUpdateVersion };
    }
    const res = await u.autoUpdater.checkForUpdates();
    const { available, version } = resolveUpdateAvailability(res, app.getVersion());
    if (!available) return { ok: false, reason: version ? `Already up to date (v${app.getVersion()})` : 'No update available' };
    await u.autoUpdater.downloadUpdate();
    await prepareQuitAndInstall(u);
    return { ok: true, version };
  }), { ok: false, reason: 'unauthorized' });

  onSite('ep:stream', (tab, msg) => {
    if (!msg || typeof msg !== 'object' || !isSafeHttpUrl(msg.url)) return;
    const origin = (isSafeHttpUrl(msg.crossOrigin) ? safeOrigin(msg.crossOrigin) : '') || (isSafeHttpUrl(msg.pageUrl) ? safeOrigin(msg.pageUrl) : '');
    const headers = origin ? { referer: origin, 'user-agent': SITE_UA } : {};
    const manifestText = typeof msg.manifestText === 'string' && msg.manifestText.length > 0 && msg.manifestText.length <= 32_768 ? msg.manifestText : '';
    siteBrowser.recordManifest(tab, msg.url.trim(), Boolean(msg.dash), headers, manifestText);
  });
  onSite('ep:picked', (tab) => {
    tab.searchTitle = '';
    tab.searchYear = '';
    tab.pickOnlyTitle = '';
    if (tab.autoStart && tab.lightweight && !tab.got4k) tab.rearmFastPlay?.();
  });
  onSite('ep:searched', (tab) => {
    if (tab.searchTitle) tab.pickOnlyTitle = tab.searchTitle;
    tab.searchTitle = '';
  });
  onSite('ep:videoPlaying', (tab, msg) => {
    if (!msg || typeof msg !== 'object') return;
    const origin = isSafeHttpUrl(msg.pageUrl) ? safeOrigin(msg.pageUrl) : '';
    const headers = { ...(origin ? { referer: origin } : {}), 'user-agent': SITE_UA };
    const durationSec = Number(msg.duration || msg.durationSec || 0) || 0;
    const width = Number(msg.width || 0) || 0;
    const height = Number(msg.height || 0) || 0;
    if (isSafeHttpUrl(msg.src) && (durationSec >= 45 || width >= 240)) {
      const src = msg.src.trim();
      if (width > 0 || height > 0 || durationSec > 0) {
        if (!tab.videoDims) tab.videoDims = new Map();
        if (tab.videoDims.size < 32) tab.videoDims.set(src, { width, height, durationSec });
      }
      tab.sniffer.confirmedVideo?.(src, headers, {
        ...(durationSec > 0 ? { durationSec } : {}),
        ...(width > 0 ? { width } : {}),
        ...(height > 0 ? { height } : {})
      });
    }
    if (Array.isArray(msg.resources)) {
      const limit = Math.min(msg.resources.length, 80);
      for (let i = 0; i < limit; i++) {
        const u = msg.resources[i];
        if (isSafeHttpUrl(u)) tab.sniffer.request(u.trim(), headers, (hit) => siteBrowser.pushCaptured(tab, hit));
      }
    }
    siteBrowser.captureBest(tab);
  });
  onSite('ep:subtitle', (tab, msg) => {
    if (!msg || typeof msg !== 'object' || !isSafeHttpUrl(msg.url)) return;
    tab.sniffer.subtitle(msg.url.trim(), sanitizeChoiceField(msg.label, 120));
    if (!tab.racing) windowTray.sendWin('easyplay:site-subtitles', tab.sniffer.subtitles());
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
      cleaned.push({ k, label, on: Boolean(item.on), kind, ...(item.has4k === true ? { has4k: true } : {}) });
      if (cleaned.length >= 40) break;
    }
    tab.sites = cleaned;
    if (!tab.racing) windowTray.sendWin('easyplay:servers', tab.sites);
    if (tab.autoPlay && !tab.autoChosen && !tab.got4k) {
      const servers = tab.sites.filter((s) => s.kind === 's');
      const qualities = tab.sites.filter((s) => s.kind === 'q');
      const maxQuality = Number(handle?.ctx?.settings?.get?.()?.maxQuality ?? 0) || 0;
      const want4k = maxQuality === 0 || maxQuality >= 2160;
      const is4kChoice = (c) => Boolean(c.has4k || /\b(?:4k|2160p?|uhd)\b/i.test(c.label));
      const activeServer = servers.find((s) => s.on);
      let pick = null;
      let switchingServer = false;
      if (want4k) {
        const q4k = qualities.find((q) => !q.on && is4kChoice(q));
        const activeQ4k = qualities.some((q) => q.on && is4kChoice(q));
        const s4k = servers.find((s) => !s.on && is4kChoice(s));
        const activeS4k = Boolean(activeServer && is4kChoice(activeServer));
        if (q4k && !activeQ4k) {
          pick = q4k;
        } else if (s4k && !activeS4k) {
          pick = s4k;
          switchingServer = Boolean(activeServer);
        }
      }
      if (!pick && !activeServer) {
        pick = servers.find((s) => !s.on) ?? null;
      }
      if (pick && !pick.on) {
        tab.autoChosen = true;
        if (switchingServer) tab.sniffer.switching();
        siteBrowser.execSite(tab.wc, `postMessage(${clickChoiceMsg(pick)},'*')`);
      } else if (activeServer && (!want4k || is4kChoice(activeServer))) {
        tab.autoChosen = true;
      }
    }
  });
}

if (isElectronMain && process.env.EASYPLAY_DESKTOP_NO_BOOT !== '1') {
  initSingleInstanceBootstrap();
  windowTray.configureHardwareAcceleration();
  if (isSmokeMode()) {
    setTimeout(() => { windowTray.setPlaybackPowerSave(false); smokeReport('TIMEOUT app never became ready'); app.exit(2); }, 25000);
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
        windowTray.setPlaybackPowerSave(false);
        return app.exit(1);
      }
      serverOrigin = `http://127.0.0.1:${handle.port}`;
      if (session?.defaultSession) {
        attachMainSessionHandlers(session.defaultSession, serverOrigin, {
          scriptHashes: extractInlineScriptHashes(resolvedUiDir),
          desktopCapturer,
          systemPreferences
        });
        windowTray.setMainSessionAttachedOrigin(serverOrigin);
      }
      handle.ctx.catalog.lateHosts().then((h) => { lateHostsCache = h; }).catch(() => undefined);
      const ses = session.fromPartition(SITE_PARTITION);
      siteBrowser.setSiteSession(ses);
      siteBrowser.attachSessionHandlers(ses);
      if (typeof handle.ctx.racer?.setBrowserDriver === 'function') {
        handle.ctx.racer.setBrowserDriver(siteBrowser.createElectronBrowserDriver());
      }
      if (typeof handle.ctx.broadcast === 'function') {
        const origBroadcast = handle.ctx.broadcast;
        handle.ctx.broadcast = (type, data) => {
          origBroadcast(type, data);
          if (type === 'warp:status') void siteBrowser.syncSiteProxy(ses, handle);
          else if (type === 'race:progress' && !siteBrowser.isWarmRaceId(data?.raceId)) windowTray.sendWin('easyplay:race-progress', data);
        };
      }
      registerIpc();
      windowTray.loadDesktopPrefs();
      windowTray.createWindow();
      setImmediate(() => {
        void siteBrowser.syncSiteProxy(ses, handle).catch(() => undefined);
        windowTray.installApplicationMenu();
        windowTray.setupTray();
        startAutoUpdates();
      });
      if (isSmokeMode()) {
        console.log('SMOKE OK — server on ' + serverOrigin);
        smokeReport('SMOKE OK server=' + serverOrigin);
        setTimeout(() => { windowTray.setPlaybackPowerSave(false); smokeReport('quit'); app.exit(0); }, 3000);
      }
    }).catch((err) => {
      windowTray.setPlaybackPowerSave(false);
      const msg = err?.stack || String(err);
      console.error('[EasyPlay] startup error:', msg);
      smokeReport('ERROR ' + msg);
      const headless = isSmokeMode() || isEnvTruthy(process.env.EASYPLAY_HEADLESS) || isEnvTruthy(process.env.CI);
      if (!headless && typeof dialog?.showErrorBox === 'function') {
        try { dialog.showErrorBox('easyPLAY', `easyPLAY failed to start:\n\n${err?.message || String(err)}`); } catch {}
      }
      app.exit(1);
    });
  }

  app.on('before-quit', (e) => {
    windowTray.setIsQuitting(true);
    windowTray.setPlaybackPowerSave(false);
    if (!windowTray.getClosingServer()) { e.preventDefault(); windowTray.setClosingServer(true); windowTray.shutdownApp({ forceExit: false, exitCode: 0 }); }
  });
  app.on('will-quit', () => { windowTray.setPlaybackPowerSave(false); try { discordRpc.destroy(); } catch {} });
  app.on('quit', () => { windowTray.setPlaybackPowerSave(false); });
  app.on('render-process-gone', (_e, webContents) => {
    const w = windowTray.getWin();
    if (w && !w.isDestroyed() && webContents === w.webContents) {
      windowTray.setPlaybackPowerSave(false);
      void discordRpc.clear().catch(() => undefined);
    }
  });
  app.on('child-process-gone', (_e, details) => { if (details?.type === 'GPU') windowTray.resetHwCapsCache(); });
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.once(sig, () => { if (!windowTray.getClosingServer()) { windowTray.setClosingServer(true); windowTray.shutdownApp({ forceExit: true, exitCode: 0 }); } });
  }
  process.on('exit', () => { windowTray.setPlaybackPowerSave(false); });
  app.on('activate', windowTray.showMainWindow);
  app.on('window-all-closed', () => {
    windowTray.setPlaybackPowerSave(false);
    if (process.platform === 'darwin' && !windowTray.getIsQuitting()) return;
    if (!(windowTray.getKeepRunningInBackground() && windowTray.hasTray() && !windowTray.getIsQuitting())) app.quit();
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
  buildExternalPlayerCommand: extPlayers.buildExternalPlayerCommand,
  detectExternalPlayers: extPlayers.detectExternalPlayers,
  isRegularFile: extPlayers.isRegularFile,
  launchExternalPlayer,
  compareSemver,
  resolveUpdateAvailability,
  mergeWarmSettings,
  isSmokeMode,
  smokeReport,
  startDesktopRace: siteBrowser.startDesktopRace,
  saveWindowStateNow: windowTray.saveWindowStateNow,
  canCreateTray,
  createPowerSaveController,
  attachSessionHandlers: siteBrowser.attachSessionHandlers,
  isMainSender: windowTray.isMainSender,
  registerIpc,
  openSiteWindow: siteBrowser.openSiteWindow,
  createWindow: windowTray.createWindow
};
