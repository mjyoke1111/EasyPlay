/* eslint-disable */
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { isEnvTruthy, isSmokeMode, firstExisting, isAllowedNav, isSafeExternalOpenUrl, normalizeLocalFilePaths, sanitizeDeepLink, BACK_JS, extractInlineScriptHashes, attachMainSessionHandlers } = require('./security.cjs');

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
      if (blocker && typeof blocker.isStarted === 'function' && typeof blocker.stop === 'function' && blocker.isStarted(id)) blocker.stop(id);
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

function canCreateTray(platform = process.platform, env = process.env) {
  const e = env && typeof env === 'object' ? env : {};
  if (isEnvTruthy(e.EASYPLAY_SMOKE) || isEnvTruthy(e.EASYPLAY_DISABLE_TRAY) || isEnvTruthy(e.EASYPLAY_HEADLESS)) return false;
  if (platform === 'linux') {
    if (!e.DISPLAY && !e.WAYLAND_DISPLAY) return false;
    if (!e.DBUS_SESSION_BUS_ADDRESS && !e.XDG_CURRENT_DESKTOP && !e.DESKTOP_SESSION && !e.XDG_SESSION_DESKTOP) return false;
  }
  return true;
}

const sleep = (ms, signal) => new Promise((resolve) => {
  if (signal?.aborted) return resolve();
  const onAbort = () => { clearTimeout(t); resolve(); };
  const t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
  signal?.addEventListener('abort', onAbort, { once: true });
});

function createWindowTray(deps) {
  const { app, BrowserWindow, Menu, Tray, nativeImage, clipboard, dialog, session, screen, powerSaveBlocker, shell, desktopCapturer, systemPreferences } = deps.electron;
  const baseDir = deps.baseDir;
  const GPU_DISABLED = Boolean(deps.GPU_DISABLED);
  const discordRpc = deps.discordRpc;
  const powerSave = createPowerSaveController(powerSaveBlocker);
  const writeQueues = new Map();

  let win = null;
  let tray = null;
  let closingServer = false;
  let isQuitting = false;
  let keepRunningInBackground = false;
  let deepLinkListenerReady = false;
  let localDropListenerReady = false;
  let pendingDeepLink = '';
  let pendingLocalDrop = [];
  let mainSessionAttachedOrigin = '';
  let hwCapsCache = null;
  let appIconResolved = false;
  let appIconCache;

  const userFile = (name) => path.join(app.getPath('userData'), name);
  const readJson = (name) => { try { const v = JSON.parse(fs.readFileSync(userFile(name), 'utf8')); return v && typeof v === 'object' ? v : null; } catch { return null; } };
  function writeJsonAsync(name, data) {
    let payload;
    try { payload = JSON.stringify(data); } catch { return Promise.resolve(); }
    const prev = writeQueues.get(name) || Promise.resolve();
    const next = prev.catch(() => undefined).then(async () => {
      const p = userFile(name);
      const tmp = `${p}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 7)}.tmp`;
      await fs.promises.mkdir(path.dirname(p), { recursive: true });
      try {
        await fs.promises.writeFile(tmp, payload, 'utf8');
        await fs.promises.rename(tmp, p);
      } catch (err) {
        await fs.promises.unlink(tmp).catch(() => undefined);
        throw err;
      }
    }).catch(() => undefined);
    writeQueues.set(name, next);
    next.finally(() => { if (writeQueues.get(name) === next) writeQueues.delete(name); });
    return next;
  }

  const sendWin = (ch, data) => { if (win && !win.isDestroyed()) try { data === undefined ? win.webContents.send(ch) : win.webContents.send(ch, data); } catch {} };
  const isMainSender = (e) => Boolean(win && !win.isDestroyed() && e && e.sender === win.webContents);
  const setPlaybackPowerSave = (active) => powerSave.setActive(Boolean(active));
  const loadDesktopPrefs = () => { keepRunningInBackground = Boolean(readJson('desktop-prefs.json')?.keepRunningInBackground); };
  const saveDesktopPrefs = () => writeJsonAsync('desktop-prefs.json', { keepRunningInBackground: Boolean(keepRunningInBackground) });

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
        features.push('VaapiVideoDecoder', 'VaapiVideoDecodeLinuxGL', 'VaapiIgnoreDriverChecks', 'AcceleratedVideoDecodeLinuxZeroCopyGL', 'AcceleratedVideoDecodeLinuxGL');
        app.commandLine.appendSwitch('enable-accelerated-mjpeg-decode');
      } else if (process.platform === 'win32') {
        features.push('D3D11VideoDecoder', 'D3D11VideoDecoderIgnoreWorkarounds', 'DirectCompositionVideoOverlays');
      } else if (process.platform === 'darwin') {
        features.push('VideoToolbox', 'VideoToolboxAV1Decoding');
      }
      app.commandLine.appendSwitch('enable-features', features.join(','));
    } catch {}
  }

  async function getHardwareCaps() {
    const platform = process.platform;
    if (GPU_DISABLED) return { gpuAccel: false, hevc: false, av1: false, hdr: false, platform };
    if (hwCapsCache && Date.now() - hwCapsCache.at < 60_000) return hwCapsCache.caps;
    let gpuAccel = false, hevc = false, av1 = false, hdr = false;
    try {
      const feat = typeof app.getGPUFeatureStatus === 'function' ? (app.getGPUFeatureStatus() || {}) : {};
      const isEnabled = (v) => typeof v === 'string' && v.startsWith('enabled');
      gpuAccel = isEnabled(feat.video_decode) || isEnabled(feat.gpu_compositing) || isEnabled(feat.rasterization);
    } catch {}
    try {
      const displays = typeof screen?.getAllDisplays === 'function' ? screen.getAllDisplays() : [];
      hdr = displays.some((d) => (Number(d?.colorDepth) >= 30) || (Number(d?.depthPerComponent) >= 10) || /\b(hdr|pq|hlg|bt2020|scrgb)\b/.test(String(d?.colorSpace || '').toLowerCase()));
    } catch {}
    let gpuInfo = null;
    try {
      if (typeof app.getGPUInfo === 'function') {
        const gpuAc = new AbortController();
        try { gpuInfo = await Promise.race([app.getGPUInfo('complete').catch(() => null), sleep(1200, gpuAc.signal).then(() => null)]); }
        finally { gpuAc.abort(); }
        if (!gpuInfo) gpuInfo = await app.getGPUInfo('basic').catch(() => null);
      }
    } catch {}
    try {
      const aux = gpuInfo?.auxAttributes || {};
      const profiles = Array.isArray(aux.videoDecodeAcceleratorSupportedProfiles)
        ? aux.videoDecodeAcceleratorSupportedProfiles
        : Array.isArray(gpuInfo?.videoDecodeAcceleratorSupportedProfiles) ? gpuInfo.videoDecodeAcceleratorSupportedProfiles : [];
      if (profiles.length > 0) {
        const txt = JSON.stringify(profiles).toLowerCase();
        hevc = /\bhevc\b|h\.?265/.test(txt);
        av1 = /\bav1\b/.test(txt);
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

  function getLanInfo() {
    const h = deps.getHandle();
    const port = Number(h?.port || 0) || Number(process.env.PORT || process.env.EASYPLAY_PORT || 8085) || 8085;
    const util = deps.loadServerModule('util.js');
    const ips = typeof util?.selectLanAddresses === 'function'
      ? util.selectLanAddresses(os.networkInterfaces(), process.env.EASYPLAY_LAN_IP ?? '')
      : typeof util?.lanAddresses === 'function' ? util.lanAddresses() : [];
    const lanUrls = ips.map((ip) => `http://${ip}:${port}`);
    const primary = lanUrls[0] || deps.getServerOrigin() || `http://127.0.0.1:${port}`;
    return { lanUrls, stremioUrl: `${primary}/stremio/manifest.json`, port };
  }

  const iconPaths = (forTray) => [
    process.resourcesPath ? path.join(process.resourcesPath, 'ui', 'icon-256.png') : '',
    ...(forTray ? [path.join(baseDir, '..', 'ui', 'public', 'icon-256.png'), path.join(baseDir, '..', '..', 'assets', 'icon-80.png')] : []),
    path.join(baseDir, '..', '..', 'assets', forTray ? 'icon-256.png' : 'icon-512.png'),
    path.join(baseDir, '..', '..', 'assets', forTray ? 'icon-512.png' : 'icon-256.png'),
    path.join(baseDir, 'assets', 'icon-256.png')
  ];
  const resolveTrayIconPath = () => firstExisting(iconPaths(true)) ?? null;
  const resolveAppIcon = () => {
    if (appIconResolved) return appIconCache;
    appIconCache = process.platform === 'darwin' ? undefined : firstExisting(iconPaths(false));
    appIconResolved = true;
    return appIconCache;
  };

  function showMainWindow() {
    if (win && !win.isDestroyed()) {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
    } else if (deps.getServerOrigin()) createWindow();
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
    } else if (deps.getServerOrigin()) createWindow();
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
    } else if (deps.getServerOrigin()) createWindow();
  }

  function refreshTrayMenu() {
    if (!tray || tray.isDestroyed?.()) return;
    try {
      const info = getLanInfo();
      const primaryUrl = info.lanUrls[0] || deps.getServerOrigin() || `http://127.0.0.1:${info.port}`;
      const copy = (t) => { try { clipboard.writeText(t); } catch {} };
      const sep = { type: 'separator' };
      tray.setToolTip(`easyPLAY · ${primaryUrl}`);
      tray.setContextMenu(Menu.buildFromTemplate([
        { label: 'Open easyPLAY', click: showMainWindow }, sep,
        { label: `Server: ${primaryUrl}`, enabled: false },
        { label: 'Copy LAN URL (for Samsung / LG TV)', click: () => copy(primaryUrl) },
        { label: 'Copy Stremio / Nuvio Addon URL', click: () => copy(info.stremioUrl) }, sep,
        {
          label: 'Keep running in background on close', type: 'checkbox', checked: Boolean(keepRunningInBackground),
          click: (item) => { keepRunningInBackground = Boolean(item.checked); saveDesktopPrefs(); refreshTrayMenu(); }
        }, sep,
        { label: 'Quit easyPLAY', click: () => { isQuitting = true; app.quit(); } }
      ]));
    } catch {}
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
      if (process.platform === 'darwin' && /template/i.test(path.basename(iconPath)) && typeof trayImg.setTemplateImage === 'function') {
        trayImg.setTemplateImage(true);
      }
      created = new Tray(trayImg);
      tray = created;
      refreshTrayMenu();
      tray.on('click', () => { refreshTrayMenu(); if (process.platform !== 'darwin') showMainWindow(); });
      tray.on('right-click', refreshTrayMenu);
      tray.on('double-click', showMainWindow);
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
    const serverOrigin = deps.getServerOrigin();
    if (session?.defaultSession && serverOrigin && mainSessionAttachedOrigin !== serverOrigin) {
      attachMainSessionHandlers(session.defaultSession, serverOrigin, {
        scriptHashes: extractInlineScriptHashes(deps.getResolvedUiDir()),
        desktopCapturer,
        systemPreferences
      });
      mainSessionAttachedOrigin = serverOrigin;
    }
    const st = loadWindowState();
    const appIcon = resolveAppIcon();
    win = new BrowserWindow({
      width: st.width, height: st.height, ...(st.x !== undefined && st.y !== undefined ? { x: st.x, y: st.y } : {}),
      ...(appIcon ? { icon: appIcon } : {}), minWidth: 380, minHeight: 540, backgroundColor: '#0E0C13',
      show: false, autoHideMenuBar: true, fullscreenable: true, title: 'easyPLAY',
      webPreferences: { preload: path.join(baseDir, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true }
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
    win.on('enter-full-screen', () => sendWin('easyplay:fullscreen', true));
    win.on('leave-full-screen', () => sendWin('easyplay:fullscreen', false));
    win.on('close', (e) => {
      clearTimeout(saveTimer);
      void saveWindowStateNow(win);
      setPlaybackPowerSave(false);
      if (keepRunningInBackground && tray && !isQuitting && !closingServer) {
        e.preventDefault();
        deps.closeSiteTabsAndRaces();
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
      deps.closeSiteTabsAndRaces();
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
      if (!isAllowedNav(u, deps.getServerOrigin())) {
        ev.preventDefault();
        if (isSafeExternalOpenUrl(u)) void shell.openExternal(u).catch(() => undefined);
      }
    });
    wc.on('will-redirect', (ev, u) => { if (!isAllowedNav(u, deps.getServerOrigin())) ev.preventDefault(); });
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
        const origin = deps.getServerOrigin();
        try {
          if (origin) win.loadURL(`${origin}/`);
          else if (typeof win.reload === 'function') win.reload();
          else if (typeof wc.reload === 'function') wc.reload();
        } catch {}
        return;
      }
      const headless = isSmokeMode() || isEnvTruthy(process.env.EASYPLAY_HEADLESS) || isEnvTruthy(process.env.CI);
      if (!headless && typeof dialog?.showErrorBox === 'function') {
        try { dialog.showErrorBox('easyPLAY', `The easyPLAY interface crashed repeatedly (${reason}). Please restart easyPLAY.`); } catch {}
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

  const flushWriteQueues = () => (writeQueues.size > 0 ? Promise.allSettled([...writeQueues.values()]) : Promise.resolve());
  const destroyTray = () => { if (tray) { try { tray.destroy(); } catch {} tray = null; } };

  function shutdownApp({ forceExit = false, exitCode = 0 } = {}) {
    const code = Number(exitCode) || 0;
    isQuitting = true;
    setPlaybackPowerSave(false);
    try { discordRpc.destroy(); } catch {}
    destroyTray();
    deps.closeSiteTabsAndRaces();
    const finish = (timedOut) => (forceExit || timedOut || code !== 0 ? app.exit(code) : app.quit());
    const pendingWrites = writeQueues.size > 0 ? flushWriteQueues() : null;
    const srv = deps.getHandle();
    if (!srv) {
      if (!pendingWrites) return finish(false);
      return Promise.race([
        pendingWrites,
        new Promise((resolve) => { const t = setTimeout(resolve, 1500); t.unref?.(); })
      ]).finally(() => finish(false));
    }
    deps.setHandle(null);
    let timedOut = false;
    const hardTimeout = new Promise((resolve) => { const t = setTimeout(() => { timedOut = true; resolve(); }, 5000); t.unref?.(); });
    Promise.race([
      Promise.allSettled([Promise.resolve(srv.close()).catch(() => undefined), ...(pendingWrites ? [pendingWrites] : [])]),
      hardTimeout
    ]).finally(() => finish(timedOut));
  }

  return {
    getWin: () => win,
    getMainSessionAttachedOrigin: () => mainSessionAttachedOrigin,
    setMainSessionAttachedOrigin: (v) => { mainSessionAttachedOrigin = v; },
    getIsQuitting: () => isQuitting,
    setIsQuitting: (v) => { isQuitting = Boolean(v); },
    getClosingServer: () => closingServer,
    setClosingServer: (v) => { closingServer = Boolean(v); },
    getKeepRunningInBackground: () => keepRunningInBackground,
    hasTray: () => Boolean(tray),
    hasPendingWrites: () => writeQueues.size > 0,
    flushWriteQueues,
    destroyTray,
    setPendingDeepLink: (v) => { pendingDeepLink = v; },
    consumeDeepLinkReady: () => { deepLinkListenerReady = true; const next = pendingDeepLink; pendingDeepLink = ''; return next; },
    getLocalDropListenerReady: () => localDropListenerReady,
    setPendingLocalDrop: (v) => { pendingLocalDrop = v; },
    consumeLocalDropReady: () => { localDropListenerReady = true; const next = pendingLocalDrop; pendingLocalDrop = []; return next; },
    resetHwCapsCache: () => { hwCapsCache = null; },
    sendWin,
    isMainSender,
    setPlaybackPowerSave,
    configureHardwareAcceleration,
    getHardwareCaps,
    loadDesktopPrefs,
    getLanInfo,
    resolveAppIcon,
    showMainWindow,
    forwardDeepLink,
    forwardLocalDrop,
    refreshTrayMenu,
    setupTray,
    saveWindowStateNow,
    installApplicationMenu,
    createWindow,
    shutdownApp
  };
}

module.exports = {
  createPowerSaveController,
  canCreateTray,
  createWindowTray
};
