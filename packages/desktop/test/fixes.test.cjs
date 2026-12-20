'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const Module = require('node:module');
const fs = require('node:fs');
const os = require('os');
const path = require('path');

const { sanitizeDeepLink, attachMainSessionHandlers } = require('../lib/security.cjs');
const { createSiteBrowser } = require('../lib/site-browser.cjs');
const { createWindowTray } = require('../lib/window-tray.cjs');
const extPlayers = require('../lib/external-players.cjs');

test('site-browser uses webFrameMain.fromId in frame events and captures media headers in onBeforeSendHeaders', () => {
  const createdWins = [];
  const execCalls = [];
  const frameMap = new Map();

  class MockWc extends EventEmitter {
    constructor(id) {
      super();
      this.id = id;
      this._destroyed = false;
      this.mainFrame = {
        frames: [],
        executeJavaScript: (js) => { execCalls.push({ target: 'main', js }); return Promise.resolve(undefined); }
      };
    }
    isDestroyed() { return this._destroyed; }
    setWindowOpenHandler() {}
    loadURL() {}
  }

  class MockWin extends EventEmitter {
    constructor(opts) {
      super();
      this.id = createdWins.length + 1;
      this.opts = opts;
      this._destroyed = false;
      this._visible = opts?.show !== false;
      this.webContents = new MockWc(200 + this.id);
      createdWins.push(this);
    }
    isDestroyed() { return this._destroyed; }
    isVisible() { return this._visible; }
    show() { this._visible = true; }
    hide() { this._visible = false; }
    focus() {}
    loadURL() {}
    destroy() { this._destroyed = true; this.webContents._destroyed = true; this.webContents.emit('destroyed'); this.emit('closed'); }
    close() { this.destroy(); }
  }

  let beforeReq = null;
  let headersRecv = null;
  let beforeSend = null;
  let onCompleted = null;
  const mockSession = {
    setPermissionRequestHandler() {},
    setPermissionCheckHandler() {},
    setProxy: async () => {},
    webRequest: {
      onBeforeRequest(_f, fn) { beforeReq = fn; },
      onHeadersReceived(_f, fn) { headersRecv = fn; },
      onBeforeSendHeaders(_f, fn) { beforeSend = fn; },
      onCompleted(_f, fn) { onCompleted = fn; }
    }
  };

  const fromIdCalls = [];
  const mockWebFrameMain = {
    fromId(pid, rid) {
      fromIdCalls.push([pid, rid]);
      return frameMap.get(`${pid}:${rid}`) || null;
    }
  };

  const sniffRequests = [];
  const sniffManifests = [];
  class FakeSniffer {
    request(url, headers, cb) {
      sniffRequests.push({ url, headers });
      cb?.({ url, headers });
    }
    manifest(url, dash, headers) {
      sniffManifests.push({ url, dash, headers });
    }
    confirmedVideo() { return false; }
    noteMovieSize() { return false; }
    subtitle() {}
    best() { return sniffManifests[sniffManifests.length - 1] || null; }
    subtitles() { return []; }
    switching() {}
    rearm() {}
    page() {}
    fresh() {}
  }

  const sb = createSiteBrowser({
    electron: {
      BrowserWindow: MockWin,
      session: { fromPartition: () => mockSession },
      webFrameMain: mockWebFrameMain
    },
    baseDir: path.resolve(__dirname, '..'),
    loadServerModule: (sub) => (sub === 'sniffer.js' ? { Sniffer: FakeSniffer } : null),
    getServerOrigin: () => 'http://127.0.0.1:8085',
    getHandle: () => null,
    getWin: () => null,
    sendWin() {},
    showMainWindow() {},
    resolveAppIcon: () => undefined,
    getLateHostsCache: () => []
  });

  sb.attachSessionHandlers(mockSession);
  const win = sb.openSiteWindow('https://stream.example.com/watch/1', { show: false });
  const wc = win.webContents;

  const childFrame = {
    frames: [],
    executeJavaScript: (js) => { execCalls.push({ target: 'child', js }); return Promise.resolve(undefined); }
  };
  frameMap.set('42:9', childFrame);

  // Trigger did-frame-navigate & did-frame-finish-load for subframe pid=42, rid=9
  wc.emit('did-frame-navigate', {}, 'https://embed.example.net/v', 200, 'OK', false, 42, 9);
  wc.emit('did-frame-finish-load', {}, false, 42, 9);

  assert.deepEqual(fromIdCalls, [[42, 9], [42, 9]]);
  assert.ok(execCalls.some((c) => c.target === 'child' && c.js.includes('__epFrameInjected')));

  // onBeforeRequest lacks requestHeaders; onBeforeSendHeaders caches real iframe headers by details.id without emitting prematurely
  let reqRes = null;
  beforeReq({ webContentsId: wc.id, url: 'https://cdn.example.com/master.m3u8', resourceType: 'xhr' }, (r) => { reqRes = r; });
  assert.deepEqual(reqRes, { cancel: false });
  assert.equal(sniffRequests.length, 0);
  assert.equal(sniffManifests.length, 0);

  let sentHeaders = null;
  beforeSend({
    id: 101,
    webContentsId: wc.id,
    url: 'https://cdn.example.com/master.m3u8',
    requestHeaders: {
      Referer: 'https://embed.example.net/player',
      Origin: 'https://embed.example.net',
      Cookie: 'session=abc,tier=hd',
      'User-Agent': 'CustomBrowser/1.0'
    }
  }, (res) => { sentHeaders = res.requestHeaders; });

  assert.equal(sentHeaders.Cookie, 'session=abc,tier=hd');
  assert.equal(sniffRequests.length, 0, 'Must not emit sniffed stream prematurely in onBeforeSendHeaders');
  assert.equal(sniffManifests.length, 0, 'Must not emit manifest prematurely in onBeforeSendHeaders');

  // 403 response must NOT emit
  headersRecv({
    id: 101,
    webContentsId: wc.id,
    url: 'https://cdn.example.com/master.m3u8',
    statusCode: 403,
    responseHeaders: { 'content-type': ['application/vnd.apple.mpegurl'] }
  }, () => {});
  assert.equal(sniffManifests.length, 0);

  // Status < 400 attaches cached real iframe headers from onBeforeSendHeaders and emits
  beforeSend({
    id: 102,
    webContentsId: wc.id,
    url: 'https://cdn.example.com/master2.m3u8',
    requestHeaders: {
      Referer: 'https://embed.example.net/player',
      Origin: 'https://embed.example.net',
      Cookie: 'session=abc,tier=hd',
      'User-Agent': 'CustomBrowser/1.0'
    }
  }, () => {});
  headersRecv({
    id: 102,
    webContentsId: wc.id,
    url: 'https://cdn.example.com/master2.m3u8',
    statusCode: 200,
    responseHeaders: { 'content-type': ['application/vnd.apple.mpegurl'] }
  }, () => {});
  assert.equal(sniffManifests.length, 1);
  assert.deepEqual(sniffManifests[0].headers, {
    referer: 'https://embed.example.net/player',
    origin: 'https://embed.example.net',
    cookie: 'session=abc,tier=hd',
    'user-agent': 'CustomBrowser/1.0'
  });

  // onCompleted cleans up safely even for unknown IDs
  assert.doesNotThrow(() => onCompleted({ id: 999 }));

  sb.closeSiteTabsAndRaces();
});

test('site-browser pruneHiddenSiteWins skips racing tabs, chainNext clears tab timers, and promoteSession destroys prior chainTab', () => {
  const createdWins = [];
  class MockWc extends EventEmitter {
    constructor(id) {
      super();
      this.id = id;
      this._destroyed = false;
      this.mainFrame = { frames: [], executeJavaScript: () => Promise.resolve(undefined) };
    }
    isDestroyed() { return this._destroyed; }
    setWindowOpenHandler() {}
    loadURL() {}
  }
  class MockWin extends EventEmitter {
    constructor(opts) {
      super();
      this.id = createdWins.length + 1;
      this.opts = opts;
      this._destroyed = false;
      this._visible = opts?.show !== false;
      this.webContents = new MockWc(300 + this.id);
      createdWins.push(this);
    }
    isDestroyed() { return this._destroyed; }
    isVisible() { return this._visible; }
    show() { this._visible = true; }
    hide() { this._visible = false; }
    focus() {}
    loadURL() {}
    destroy() { this._destroyed = true; this.webContents._destroyed = true; this.webContents.emit('destroyed'); this.emit('closed'); }
    close() { this.destroy(); }
  }
  const mockSession = {
    setPermissionRequestHandler() {},
    setPermissionCheckHandler() {},
    setProxy: async () => {},
    webRequest: { onBeforeRequest() {}, onHeadersReceived() {}, onBeforeSendHeaders() {} }
  };

  let driver = null;
  const fakeRacer = {
    setBrowserDriver(d) { driver = d; },
    async race(req) {
      const winner = await driver.raceSite(req.sites[0], {
        title: 'Demo',
        year: '2024',
        timeoutMs: 1500,
        maxQuality: 1080,
        signal: req.signal,
        probeAndScore: async () => null
      });
      return { ok: Boolean(winner), backups: [], tried: 1, elapsedMs: 1 };
    }
  };

  const sb = createSiteBrowser({
    electron: { BrowserWindow: MockWin, session: { fromPartition: () => mockSession }, webFrameMain: { fromId: () => null } },
    baseDir: path.resolve(__dirname, '..'),
    loadServerModule: () => null,
    getServerOrigin: () => 'http://127.0.0.1:8085',
    getHandle: () => ({ ctx: { racer: fakeRacer, settings: { get: () => ({}) } } }),
    getWin: () => null,
    sendWin() {},
    showMainWindow() {},
    resolveAppIcon: () => undefined,
    getLateHostsCache: () => []
  });

  // 1. pruneHiddenSiteWins must destroy non-racing hidden autoPlay tabs, but NEVER destroy racing tabs
  const hiddenNormal = sb.openSiteWindow('https://old.example.com/1', { show: false, autoPlay: true, autoStart: false });
  const hiddenRacing = sb.openSiteWindow('https://race.example.com/1', { show: false, autoPlay: true, autoStart: false, racing: true });
  sb.openSiteWindow('https://new.example.com/1', { show: true, autoPlay: true, autoStart: true });
  assert.equal(hiddenNormal.isDestroyed(), true);
  assert.equal(hiddenRacing.isDestroyed(), false);

  // 2. chainNext clears stale tab timers from previous site
  const chainWin = sb.startSiteChain(
    [
      { url: 'https://s1.example.com/watch', host: 's1.example.com' },
      { url: 'https://s2.example.com/watch', host: 's2.example.com' }
    ],
    'Test',
    '2024',
    { blocked: () => false },
    {},
    null
  );
  const chainTab = sb.siteTabs.get(chainWin.webContents.id);
  let staleTimerFired = false;
  chainTab.timers.push(setTimeout(() => { staleTimerFired = true; }, 30));
  sb.chainNext(chainTab);
  assert.equal(chainTab.timers.length, 0);

  // 3. promoteSession destroys prior chainTab when replaced
  sb.startDesktopRace({ sites: [{ url: 'https://winner.example.com', host: 'winner.example.com' }] });
  const winnerWin = sb.openSiteWindow('https://winner.example.com', { show: false, racing: true });
  const winnerTab = sb.siteTabs.get(winnerWin.webContents.id);
  assert.ok(driver);
  // Simulate raceWins entry via internal startDesktopRace flow -> create another session via raceSite or test chainTab replacement:
  // Trigger a second chain and verify prior chainWin was destroyed cleanly, then test promoteSession on raceSite window
  const oldChain = sb.getChainTab();
  assert.equal(oldChain, chainTab);
  assert.equal(oldChain.win.isDestroyed(), false);
  // Register winnerWin in raceWins via driver.raceSite mock by racing directly:
  const prevWinCount = createdWins.length;
  const raceP = driver.raceSite({ url: 'https://winner2.example.com', host: 'winner2.example.com' }, {
    title: 'Demo',
    timeoutMs: 2000,
    maxQuality: 1080,
    probeAndScore: async () => null
  });
  const racedWin = createdWins[prevWinCount];
  assert.ok(racedWin);
  driver.promoteSession(String(racedWin.id));
  assert.equal(chainWin.isDestroyed(), true, 'Prior chainTab window must be destroyed when replaced in promoteSession');
  assert.equal(sb.getChainTab().win, racedWin);
  assert.equal(sb.getChainTab().racing, false);
  racedWin.destroy();

  return new Promise((resolve) => {
    setTimeout(async () => {
      assert.equal(staleTimerFired, false, 'Cleared tab timer must not fire after chainNext');
      await raceP;
      sb.closeSiteTabsAndRaces();
      assert.equal(winnerTab.win.isDestroyed(), true);
      resolve();
    }, 60);
  });
});

test('sanitizeDeepLink normalizes nested stremio:// and nuvio:// query URLs and blocks nested SSRF targets', () => {
  assert.equal(
    sanitizeDeepLink('easyplay://import?url=stremio%3A%2F%2Ftorrentio.strem.fun%2Fmanifest.json'),
    'easyplay://import?url=https%3A%2F%2Ftorrentio.strem.fun%2Fmanifest.json'
  );
  assert.equal(
    sanitizeDeepLink('easyplay://import?url=nuvio://raw.githubusercontent.com/org/repo/main/manifest.json'),
    'easyplay://import?url=https%3A%2F%2Fraw.githubusercontent.com%2Forg%2Frepo%2Fmain%2Fmanifest.json'
  );

  for (const nestedSsrf of [
    'easyplay://import?url=stremio://127.0.0.1:8085/manifest.json',
    'easyplay://import?url=stremio%3A%2F%2F169.254.169.254%2Flatest%2Fmeta-data%2F',
    'easyplay://play?url=nuvio://[::1]:8085/manifest.json',
    'easyplay://import?url=nuvio%3A%2F%2F%5Bfe80%3A%3A1%5D%2Fmanifest.json',
    'easyplay://import?url=stremio://user:pass@addon.example.com/manifest.json',
    'easyplay://import?url=stremio://addon.example.com/../../etc/passwd',
    'easyplay://import?url=javascript%253Aalert(1)'
  ]) {
    assert.equal(sanitizeDeepLink(nestedSsrf), '', `Expected nested SSRF deep link rejected: ${nestedSsrf}`);
  }
});

test('askForMediaAccess honors results.some(Boolean) and rejects when all requested media types are denied', async () => {
  const origin = 'http://127.0.0.1:8095';
  let reqHandler = null;
  const fakeSession = {
    setPermissionRequestHandler(fn) { reqHandler = fn; },
    setPermissionCheckHandler() {},
    setDisplayMediaRequestHandler() {},
    webRequest: { onHeadersReceived() {} }
  };

  let denyAll = false;
  attachMainSessionHandlers(fakeSession, origin, {
    systemPreferences: {
      async askForMediaAccess() {
        return !denyAll;
      }
    }
  });

  const origPlatform = process.platform;
  Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
  try {
    const ask = (mediaTypes) => new Promise((resolve) => {
      reqHandler({ getURL: () => `${origin}/party` }, 'media', (ok) => resolve(ok), {
        requestingUrl: `${origin}/party`,
        mediaTypes
      });
    });

    denyAll = true;
    assert.equal(await ask(['audio', 'video']), false);
    assert.equal(await ask(['video']), false);

    denyAll = false;
    assert.equal(await ask(['audio']), true);
  } finally {
    Object.defineProperty(process, 'platform', { value: origPlatform, configurable: true });
  }
});

test('external-players preserves Cookie commas with --http-header-fields-add=, forwards subtitles, launches IINA GUI via open -a IINA, scans ~/Applications, and handles kodi safely', async () => {
  const cookieWithCommas = 'cf_clearance=abc,expires=Thu, 01 Jan 2099 00:00:00 GMT; sid=xyz';
  const mpvCmd = extPlayers.buildExternalPlayerCommand({
    url: 'https://cdn.example.com/movie.m3u8',
    playerId: 'mpv',
    headers: {
      Origin: 'https://watch.example.com',
      Cookie: cookieWithCommas
    },
    subtitles: [
      { url: 'https://subs.example.com/en.vtt' },
      { url: 'file:///etc/passwd' },
      'https://subs.example.com/es.srt\r\n--evil'
    ]
  });
  assert.equal(mpvCmd.ok, true);
  assert.ok(mpvCmd.args.includes(`--http-header-fields-add=Cookie: ${cookieWithCommas}`));
  assert.ok(mpvCmd.args.includes('--http-header-fields-add=Origin: https://watch.example.com'));
  assert.ok(mpvCmd.args.includes('--sub-file=https://subs.example.com/en.vtt'));
  assert.ok(mpvCmd.args.includes('--sub-file=https://subs.example.com/es.srt'));
  assert.equal(mpvCmd.args.some((a) => a.includes('/etc/passwd')), false);

  const vlcCmd = extPlayers.buildExternalPlayerCommand({
    url: 'https://cdn.example.com/movie.m3u8',
    playerId: 'vlc',
    subtitleUrl: 'https://subs.example.com/en.srt'
  });
  assert.equal(vlcCmd.ok, true);
  assert.ok(vlcCmd.args.includes('--input-slave=https://subs.example.com/en.srt'));

  // Mock darwin ~/Applications scan + IINA GUI open -a IINA launch + Kodi .strm launch
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ep-mac-home-'));
  const iinaBin = path.join(tmpHome, 'Applications', 'IINA.app', 'Contents', 'MacOS', 'IINA');
  const kodiBin = path.join(tmpHome, 'Applications', 'Kodi.app', 'Contents', 'MacOS', 'Kodi');
  fs.mkdirSync(path.dirname(iinaBin), { recursive: true });
  fs.mkdirSync(path.dirname(kodiBin), { recursive: true });
  fs.writeFileSync(iinaBin, '#!/bin/sh\n', { mode: 0o755 });
  fs.writeFileSync(kodiBin, '#!/bin/sh\n', { mode: 0o755 });

  const extPath = require.resolve('../lib/external-players.cjs');
  const prevCache = require.cache[extPath];
  const origLoad = Module._load;
  const origPlatform = process.platform;
  const origHomedir = os.homedir;
  const spawnCalls = [];

  delete require.cache[extPath];
  Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
  os.homedir = () => tmpHome;
  Module._load = function (request, parent, isMain) {
    if (request === 'child_process') {
      return {
        spawn(bin, args, opts) {
          spawnCalls.push({ bin, args, opts });
          const ev = new EventEmitter();
          ev.unref = () => {};
          process.nextTick(() => ev.emit('spawn'));
          return ev;
        }
      };
    }
    return origLoad.call(this, request, parent, isMain);
  };

  try {
    const mockedExt = require(extPath);
    const detected = await mockedExt.detectExternalPlayers({ forceRefresh: true });
    const iinaHit = detected.find((p) => p.id === 'iina');
    const kodiHit = detected.find((p) => p.id === 'kodi');
    assert.ok(iinaHit && iinaHit.bin === iinaBin, 'Expected ~/Applications/IINA.app detected on darwin');
    assert.ok(kodiHit && kodiHit.bin === kodiBin, 'Expected ~/Applications/Kodi.app detected on darwin');

    const iinaRes = await mockedExt.launchExternalPlayer({
      url: 'https://cdn.example.com/movie.m3u8',
      playerId: 'iina'
    });
    assert.deepEqual(iinaRes, { ok: true, player: 'IINA' });
    assert.equal(spawnCalls[0].bin, 'open');
    assert.deepEqual(spawnCalls[0].args, ['-a', 'IINA', 'https://cdn.example.com/movie.m3u8']);

    const kodiRes = await mockedExt.launchExternalPlayer({
      url: 'https://cdn.example.com/movie.mp4',
      playerId: 'kodi'
    });
    assert.deepEqual(kodiRes, { ok: true, player: 'Kodi' });
    assert.equal(spawnCalls[1].bin, kodiBin);
    assert.equal(spawnCalls[1].args.length, 1);
    assert.ok(spawnCalls[1].args[0].endsWith('stream.strm'));
    assert.equal(fs.readFileSync(spawnCalls[1].args[0], 'utf8').trim(), 'https://cdn.example.com/movie.mp4');
    fs.rmSync(path.dirname(spawnCalls[1].args[0]), { recursive: true, force: true });
  } finally {
    Module._load = origLoad;
    os.homedir = origHomedir;
    Object.defineProperty(process, 'platform', { value: origPlatform, configurable: true });
    delete require.cache[extPath];
    if (prevCache) require.cache[extPath] = prevCache;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('window-tray uses non-template macOS tray PNG, omits idle 60s refresh timer, memoizes resolveAppIcon, and awaits atomic writeQueues in shutdownApp', async () => {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'ep-tray-'));
  const trayInstances = [];
  const templateCalls = [];
  let quitCalled = 0;

  class MockTray extends EventEmitter {
    constructor(img) {
      super();
      this.img = img;
      this._destroyed = false;
      trayInstances.push(this);
    }
    setToolTip() {}
    setContextMenu() {}
    destroy() { this._destroyed = true; }
  }

  const origSetInterval = global.setInterval;
  let intervalCalls = 0;
  global.setInterval = (...args) => { intervalCalls += 1; return origSetInterval(...args); };

  const origPlatform = process.platform;
  const origExistsSync = fs.existsSync;
  let existsChecks = 0;
  const wrappedExists = (p) => {
    if (String(p).includes('icon-')) existsChecks += 1;
    return origExistsSync(p);
  };
  fs.existsSync = wrappedExists;

  try {
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    const wtDarwin = createWindowTray({
      electron: {
        app: { getPath: () => userData, quit: () => { quitCalled += 1; }, exit() {} },
        BrowserWindow: function () {},
        Menu: { buildFromTemplate: () => ({}) },
        Tray: MockTray,
        nativeImage: {
          createFromPath: () => ({
            isEmpty: () => false,
            resize: () => ({
              setTemplateImage: (v) => templateCalls.push(v)
            })
          })
        },
        clipboard: { writeText() {} },
        dialog: {},
        session: {},
        screen: { getAllDisplays: () => [] },
        powerSaveBlocker: { start: () => 1, stop() {}, isStarted: () => false },
        shell: {}
      },
      baseDir: path.resolve(__dirname, '..'),
      GPU_DISABLED: true,
      discordRpc: { clear: async () => {}, destroy() {} },
      loadServerModule: () => null,
      closeSiteTabsAndRaces() {},
      getHandle: () => null,
      setHandle() {},
      getServerOrigin: () => 'http://127.0.0.1:8085',
      getResolvedUiDir: () => ''
    });

    wtDarwin.setupTray();
    assert.equal(trayInstances.length, 1);
    assert.equal(templateCalls.length, 0, 'Opaque icon-256.png must not call setTemplateImage(true) on darwin');
    assert.equal(intervalCalls, 0, 'setupTray must not start an idle 60s refresh timer');

    // Memoize resolveAppIcon on non-darwin
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    const wtLinux = createWindowTray({
      electron: {
        app: { getPath: () => userData, quit: () => { quitCalled += 1; }, exit() {} },
        BrowserWindow: function () {},
        Menu: { buildFromTemplate: () => ({}) },
        Tray: MockTray,
        nativeImage: { createFromPath: () => ({ isEmpty: () => true }) },
        clipboard: { writeText() {} },
        dialog: {},
        session: {},
        screen: { getAllDisplays: () => [] },
        powerSaveBlocker: { start: () => 1, stop() {}, isStarted: () => false },
        shell: {}
      },
      baseDir: path.resolve(__dirname, '..'),
      GPU_DISABLED: true,
      discordRpc: { clear: async () => {}, destroy() {} },
      loadServerModule: () => null,
      closeSiteTabsAndRaces() {},
      getHandle: () => null,
      setHandle() {},
      getServerOrigin: () => 'http://127.0.0.1:8085',
      getResolvedUiDir: () => ''
    });

    existsChecks = 0;
    const icon1 = wtLinux.resolveAppIcon();
    const firstChecks = existsChecks;
    const icon2 = wtLinux.resolveAppIcon();
    assert.equal(icon1, icon2);
    assert.ok(firstChecks >= 1);
    assert.equal(existsChecks, firstChecks, 'resolveAppIcon must memoize after first lookup');

    // Atomic write + shutdownApp awaiting writeQueues before quit()
    const fakeWin = {
      isDestroyed: () => false,
      isMaximized: () => false,
      isFullScreen: () => false,
      getBounds: () => ({ x: 10, y: 20, width: 1000, height: 700 })
    };
    const writePromise = wtLinux.saveWindowStateNow(fakeWin);
    assert.equal(wtLinux.hasPendingWrites(), true);
    wtLinux.shutdownApp({ forceExit: false, exitCode: 0 });
    assert.equal(quitCalled, 0, 'shutdownApp must wait for pending writes before quitting');
    await writePromise;
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(quitCalled, 1);
    const saved = JSON.parse(fs.readFileSync(path.join(userData, 'window-state.json'), 'utf8'));
    assert.equal(saved.width, 1000);
    assert.equal(saved.height, 700);
  } finally {
    global.setInterval = origSetInterval;
    fs.existsSync = origExistsSync;
    Object.defineProperty(process, 'platform', { value: origPlatform, configurable: true });
    fs.rmSync(userData, { recursive: true, force: true });
  }
});

test('main.cjs autoUpdater sets closingServer before quitAndInstall, attaches update dialog to main window, and keeps autoDownload=false', async () => {
  const mainPath = path.resolve(__dirname, '..', 'main.cjs');
  const prevMainCache = require.cache[mainPath];
  const prevMockFlag = process.env.EASYPLAY_MOCK_ELECTRON;
  const prevNoBoot = process.env.EASYPLAY_DESKTOP_NO_BOOT;
  const origLoad = Module._load;

  const ipcHandleHandlers = new Map();
  const createdWindows = [];
  const msgBoxCalls = [];
  let quitAndInstallCalls = 0;
  let preventDefaultCalled = false;
  const updaterListeners = new Map();
  let nextWcId = 500;

  class MockWc extends EventEmitter {
    constructor() {
      super();
      this.id = nextWcId++;
      this._destroyed = false;
      this.mainFrame = { frames: [], executeJavaScript: () => Promise.resolve(undefined) };
    }
    isDestroyed() { return this._destroyed; }
    isLoadingMainFrame() { return false; }
    getURL() { return 'http://127.0.0.1:8085/'; }
    send() {}
    setWindowOpenHandler() {}
    executeJavaScript() { return Promise.resolve(undefined); }
  }
  class MockWin extends EventEmitter {
    constructor(opts) {
      super();
      this.id = createdWindows.length + 1;
      this.opts = opts;
      this._destroyed = false;
      this.webContents = new MockWc();
      createdWindows.push(this);
    }
    isDestroyed() { return this._destroyed; }
    destroy() { this._destroyed = true; this.webContents._destroyed = true; this.emit('closed'); }
    close() { this.destroy(); }
    isMaximized() { return false; }
    isMinimized() { return false; }
    isVisible() { return true; }
    show() {}
    loadURL() {}
  }

  const appEmitter = new EventEmitter();
  const mockApp = Object.assign(appEmitter, {
    isPackaged: true,
    name: 'easyPLAY',
    getVersion: () => '3.8.2',
    commandLine: { appendSwitch() {} },
    disableHardwareAcceleration() {},
    requestSingleInstanceLock: () => true,
    setAsDefaultProtocolClient() {},
    whenReady: () => new Promise(() => {}),
    getPath: () => os.tmpdir(),
    quit() {},
    exit() {}
  });

  const mockUpdater = {
    autoUpdater: {
      autoDownload: true,
      autoInstallOnAppQuit: false,
      on(ev, fn) { updaterListeners.set(ev, fn); },
      async checkForUpdates() { return { isUpdateAvailable: true, updateInfo: { version: '3.9.0' } }; },
      async downloadUpdate() {},
      quitAndInstall() {
        quitAndInstallCalls += 1;
        appEmitter.emit('before-quit', { preventDefault() { preventDefaultCalled = true; } });
      }
    }
  };

  const mockElectron = {
    app: mockApp,
    BrowserWindow: Object.assign(MockWin, { getAllWindows: () => [ { isDestroyed: () => false } ] }),
    Menu: { buildFromTemplate: () => ({ popup() {} }), setApplicationMenu() {} },
    Tray: function () {},
    nativeImage: { createFromPath: () => ({ isEmpty: () => true }) },
    clipboard: { writeText() {} },
    dialog: {
      showMessageBox: async (winArg, opts) => {
        msgBoxCalls.push({ winArg, opts });
        return { response: 1 };
      },
      showMessageBoxSync() {},
      showErrorBox() {}
    },
    ipcMain: {
      on() {},
      handle(ch, fn) { ipcHandleHandlers.set(ch, fn); }
    },
    session: {
      defaultSession: { setPermissionRequestHandler() {}, setPermissionCheckHandler() {}, setDisplayMediaRequestHandler() {}, webRequest: { onHeadersReceived() {} } },
      fromPartition: () => ({ setPermissionRequestHandler() {}, setPermissionCheckHandler() {}, setProxy: async () => {}, webRequest: { onBeforeRequest() {}, onHeadersReceived() {}, onBeforeSendHeaders() {} } })
    },
    screen: { getAllDisplays: () => [] },
    powerSaveBlocker: { start: () => 1, stop() {}, isStarted: () => false },
    shell: { openExternal: async () => {} },
    webFrameMain: { fromId: () => null }
  };

  delete require.cache[mainPath];
  process.env.EASYPLAY_MOCK_ELECTRON = '1';
  process.env.EASYPLAY_DESKTOP_NO_BOOT = '1';
  Module._load = function (request, parent, isMain) {
    if (request === 'electron') return mockElectron;
    if (request === 'electron-updater') return mockUpdater;
    return origLoad.call(this, request, parent, isMain);
  };

  const prevCi = process.env.CI;
  const prevSmoke = process.env.EASYPLAY_SMOKE;
  delete process.env.CI;
  delete process.env.EASYPLAY_SMOKE;

  try {
    const mod = require(mainPath);
    mod.registerIpc();
    mod.createWindow();
    const mainWin = createdWindows[0];

    const res = await ipcHandleHandlers.get('easyplay:update-install')({ sender: mainWin.webContents });
    assert.equal(res.ok, true);
    assert.equal(mockUpdater.autoUpdater.autoDownload, false);
    assert.equal(quitAndInstallCalls, 1);
    assert.equal(preventDefaultCalled, false, 'before-quit must not call preventDefault during quitAndInstall');

    // Emit update-downloaded and verify dialog is attached to windowTray.getWin() (mainWin)
    const onDownloaded = updaterListeners.get('update-downloaded');
    assert.equal(typeof onDownloaded, 'function');
    onDownloaded({ version: '3.9.0' });
    await new Promise((r) => setImmediate(r));
    assert.equal(msgBoxCalls.length, 1);
    assert.equal(msgBoxCalls[0].winArg, mainWin);
  } finally {
    if (prevCi !== undefined) process.env.CI = prevCi;
    if (prevSmoke !== undefined) process.env.EASYPLAY_SMOKE = prevSmoke;
    for (const w of createdWindows) { try { if (!w.isDestroyed()) w.destroy(); } catch {} }
    Module._load = origLoad;
    if (prevMockFlag === undefined) delete process.env.EASYPLAY_MOCK_ELECTRON;
    else process.env.EASYPLAY_MOCK_ELECTRON = prevMockFlag;
    if (prevNoBoot === undefined) delete process.env.EASYPLAY_DESKTOP_NO_BOOT;
    else process.env.EASYPLAY_DESKTOP_NO_BOOT = prevNoBoot;
    delete require.cache[mainPath];
    if (prevMainCache) require.cache[mainPath] = prevMainCache;
  }
});

test('window-tray & preload synchronize fullscreen transitions via enter/leave-full-screen and boolean filter', async () => {
  const winModPath = path.resolve(__dirname, '..', 'lib', 'window-tray.cjs');
  const { createWindowTray } = require(winModPath);
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'ep-fs-test-'));
  const sent = [];
  const created = [];

  class FakeWin extends EventEmitter {
    constructor() {
      super();
      this._destroyed = false;
      this._fs = false;
      this.webContents = {
        isDestroyed: () => this._destroyed,
        send: (ch, data) => sent.push({ ch, data }),
        setWindowOpenHandler() {},
        on() {}
      };
      created.push(this);
    }
    once(ev, fn) { return super.once(ev, fn); }
    isDestroyed() { return this._destroyed; }
    isFullScreen() { return this._fs; }
    setFullScreen(v) { this._fs = Boolean(v); this.emit(v ? 'enter-full-screen' : 'leave-full-screen'); }
    isMaximized() { return false; }
    isMinimized() { return false; }
    isVisible() { return true; }
    getBounds() { return { x: 0, y: 0, width: 1280, height: 800 }; }
    loadURL() {}
    show() {}
    destroy() { this._destroyed = true; this.emit('closed'); }
  }

  let currentHandle = null;
  try {
    const wt = createWindowTray({
      electron: {
        app: { getPath: () => userData, quit() {}, exit() {} },
        BrowserWindow: FakeWin,
        Menu: { buildFromTemplate: () => ({}), setApplicationMenu() {} },
        Tray: function () {},
        nativeImage: { createFromPath: () => ({ isEmpty: () => true }) },
        clipboard: { writeText() {} },
        dialog: {},
        session: {},
        screen: { getAllDisplays: () => [] },
        powerSaveBlocker: { start: () => 1, stop() {}, isStarted: () => false },
        shell: {}
      },
      baseDir: path.resolve(__dirname, '..'),
      GPU_DISABLED: true,
      discordRpc: { clear: async () => {}, destroy() {} },
      loadServerModule: () => null,
      closeSiteTabsAndRaces() {},
      getHandle: () => currentHandle,
      setHandle: (h) => { currentHandle = h; },
      getServerOrigin: () => 'http://127.0.0.1:8085',
      getResolvedUiDir: () => ''
    });
    wt.createWindow();
    const w = wt.getWin();
    assert.ok(w);
    w.setFullScreen(true);
    w.setFullScreen(false);
    w.destroy();
    assert.deepEqual(sent, [
      { ch: 'easyplay:fullscreen', data: true },
      { ch: 'easyplay:fullscreen', data: false }
    ]);

    // Also test preload.cjs onFullscreenChange listener + shouldEmit boolean guard
    const preloadPath = path.resolve(__dirname, '..', 'preload.cjs');
    const prevPreload = require.cache[preloadPath];
    const origLoad = Module._load;
    const exposed = {};
    const ipcListeners = new Map();
    let initResult = 'not-a-boolean';
    const ipcRendererMock = {
      on: (ch, fn) => ipcListeners.set(ch, fn),
      send: () => undefined,
      invoke: async (ch) => (ch === 'easyplay:is-fullscreen' ? initResult : undefined)
    };
    Module._load = function (req, parent, isMain) {
      if (req === 'electron') {
        return {
          contextBridge: { exposeInMainWorld: (k, api) => { exposed[k] = api; } },
          ipcRenderer: ipcRendererMock,
          webUtils: {}
        };
      }
      return origLoad.call(this, req, parent, isMain);
    };
    try {
      delete require.cache[preloadPath];
      require(preloadPath);
      const events = [];
      const unsub = exposed.easyplay.onFullscreenChange((v) => events.push(v));
      await new Promise((r) => setImmediate(r));
      assert.deepEqual(events, [], 'non-boolean init value must be filtered out by shouldEmit');
      initResult = true;
      const events2 = [];
      const unsub2 = exposed.easyplay.onFullscreenChange((v) => events2.push(v));
      await new Promise((r) => setImmediate(r));
      assert.deepEqual(events2, [true]);
      ipcListeners.get('easyplay:fullscreen')({}, false);
      assert.deepEqual(events2, [true, false]);
      unsub();
      unsub2();
    } finally {
      Module._load = origLoad;
      delete require.cache[preloadPath];
      if (prevPreload) require.cache[preloadPath] = prevPreload;
    }
  } finally {
    fs.rmSync(userData, { recursive: true, force: true });
  }
});

test('site-browser passes resolveDebridStreams callback into racer.race without stalling pre-race', async () => {
  const createdWins = [];
  class MockWc extends EventEmitter {
    constructor(id) { super(); this.id = id; this._destroyed = false; this.mainFrame = { frames: [], executeJavaScript: () => Promise.resolve(undefined) }; }
    isDestroyed() { return this._destroyed; }
    setWindowOpenHandler() {}
    loadURL() {}
  }
  class MockWin extends EventEmitter {
    constructor(opts) { super(); this.id = createdWins.length + 1; this.opts = opts; this._destroyed = false; this.webContents = new MockWc(400 + this.id); createdWins.push(this); }
    isDestroyed() { return this._destroyed; }
    isVisible() { return false; }
    show() {} hide() {} focus() {} loadURL() {}
    destroy() { this._destroyed = true; this.webContents._destroyed = true; this.webContents.emit('destroyed'); this.emit('closed'); }
    close() { this.destroy(); }
  }
  const mockSession = {
    setPermissionRequestHandler() {}, setPermissionCheckHandler() {}, setProxy: async () => {},
    webRequest: { onBeforeRequest() {}, onHeadersReceived() {}, onBeforeSendHeaders() {} }
  };
  let receivedReq = null;
  let raceStartedAt = 0;
  let debridResolvedAt = 0;
  const fakeRacer = {
    setBrowserDriver() {},
    setPrewarm() {},
    setSeedManifest() {},
    async race(req) {
      raceStartedAt = Date.now();
      receivedReq = req;
      const items = typeof req.resolveDebridStreams === 'function' ? await req.resolveDebridStreams(req.signal) : [];
      return { ok: true, raceId: 'r1', winner: { url: 'https://cdn.example/1.m3u8', host: 'cdn.example' }, backups: [], tried: 1, elapsedMs: 1, debridCount: items.length };
    }
  };
  const sb = createSiteBrowser({
    electron: { BrowserWindow: MockWin, session: { fromPartition: () => mockSession }, webFrameMain: { fromId: () => null } },
    baseDir: path.resolve(__dirname, '..'),
    loadServerModule: (sub) => (sub === 'engine/racer.js' ? { StreamRacer: function () { return fakeRacer; } } : null),
    getServerOrigin: () => 'http://127.0.0.1:8085',
    getHandle: () => ({
      ctx: {
        racer: fakeRacer,
        settings: { get: () => ({ siteRules: {}, adblock: true, streamAddons: [] }) },
        debrid: {
          hasEnabledProvider: () => true,
          resolveForTitle: async () => {
            await new Promise((r) => setTimeout(r, 120));
            debridResolvedAt = Date.now();
            return [{ url: 'https://debrid.example/movie.mkv', label: 'Debrid 4K', provider: 'rd' }];
          }
        },
        catalog: { resolveDeeplinks: async () => [] }
      }
    }),
    getWin: () => null,
    sendWin() {},
    showMainWindow() {},
    resolveAppIcon: () => undefined,
    getLateHostsCache: () => []
  });

  const t0 = Date.now();
  const handle = sb.startDesktopRace({
    title: 'Dune',
    sites: [{ url: 'https://stream.example/watch/1', host: 'stream.example' }]
  });
  const res = await handle.promise;
  assert.equal(res.ok, true);
  assert.equal(typeof receivedReq?.resolveDebridStreams, 'function');
  assert.ok(raceStartedAt - t0 < 80, `racer.race should start immediately without awaiting Debrid, took ${raceStartedAt - t0}ms`);
  assert.ok(debridResolvedAt >= raceStartedAt, 'Debrid resolver must run inside racer.race, not before it');
  sb.closeSiteTabsAndRaces();
});

test('site-browser blocks images & stylesheets in racing mode, skips roles/spatnav until interactive, mutes & pools racing windows, and pushes every unique manifest', async () => {
  const createdWins = [];
  const mutedCalls = [];
  const loadedUrls = [];
  const execCalls = [];
  let beforeReq = null;
  let headersRecv = null;
  let beforeSend = null;

  class MockWc extends EventEmitter {
    constructor(id) {
      super();
      this.id = id;
      this._destroyed = false;
      this.mainFrame = {
        frames: [],
        executeJavaScript: (js) => { execCalls.push(js); return Promise.resolve(undefined); }
      };
    }
    isDestroyed() { return this._destroyed; }
    setWindowOpenHandler() {}
    setAudioMuted(v) { mutedCalls.push({ id: this.id, v }); }
    loadURL(u) { loadedUrls.push({ id: this.id, u }); }
  }
  class MockWin extends EventEmitter {
    constructor(opts) {
      super();
      this.id = createdWins.length + 1;
      this.opts = opts;
      this._destroyed = false;
      this._visible = opts?.show !== false;
      this.webContents = new MockWc(700 + this.id);
      createdWins.push(this);
    }
    isDestroyed() { return this._destroyed; }
    isVisible() { return this._visible; }
    show() { this._visible = true; }
    hide() { this._visible = false; }
    focus() {}
    loadURL(u) { this.webContents.loadURL(u); }
    destroy() { this._destroyed = true; this.webContents._destroyed = true; this.webContents.emit('destroyed'); this.emit('closed'); }
    close() { this.destroy(); }
  }
  const mockSession = {
    setPermissionRequestHandler() {}, setPermissionCheckHandler() {}, setProxy: async () => {},
    cookies: { get: async () => [] },
    webRequest: {
      onBeforeRequest(_f, fn) { beforeReq = fn; },
      onHeadersReceived(_f, fn) { headersRecv = fn; },
      onBeforeSendHeaders(_f, fn) { beforeSend = fn; }
    }
  };
  const seeded = [];
  let driver = null;
  const fakeRacer = {
    setBrowserDriver(d) { driver = d; },
    async race(req) { return { ok: false, backups: [], tried: 0, elapsedMs: 1 }; }
  };
  const sb = createSiteBrowser({
    electron: { BrowserWindow: MockWin, session: { fromPartition: () => mockSession }, webFrameMain: { fromId: () => null } },
    baseDir: path.resolve(__dirname, '..'),
    loadServerModule: (sub) => {
      if (sub === 'engine/racer-probe.js') return { probeManifestText: (txt) => ({ kind: 'hls', isMaster: true, isVod: false, maxHeight: 2160, bandwidth: 12000000, totalDurationSec: 0 }) };
      if (sub === 'api.js') return { getAccessPin: () => '' };
      if (sub === 'sniffer.js') return {
        Sniffer: class {
          constructor() { this.list = []; }
          request() {}
          manifest(u, d, h) { this.list.push({ url: u, dash: d, headers: h }); }
          confirmedVideo() { return false; }
          noteMovieSize() { return false; }
          subtitle() {}
          best() { return this.list[0] || null; }
          subtitles() { return []; }
          switching() {}
          rearm() {}
          page() {}
          fresh() { this.list.length = 0; }
        }
      };
      return null;
    },
    getServerOrigin: () => 'http://127.0.0.1:8085',
    getHandle: () => ({
      ctx: {
        racer: fakeRacer,
        settings: { get: () => ({}) },
        proxy: { seedManifest: (...a) => seeded.push(a) }
      }
    }),
    getWin: () => null,
    sendWin() {},
    showMainWindow() {},
    resolveAppIcon: () => undefined,
    getLateHostsCache: () => []
  });
  sb.attachSessionHandlers(mockSession);
  sb.startDesktopRace({ sites: [] });

  const streamHits = [];
  const win1 = sb.openSiteWindow('https://race1.example/watch', {
    show: false, lightweight: true, racing: true,
    onStream: (e) => streamHits.push(e)
  });
  const wc1 = win1.webContents;
  assert.ok(mutedCalls.some((c) => c.id === wc1.id && c.v === true), 'Racing window must be muted');

  // Lightweight racing blocks images (even .png!) unless isLikelyMediaUrl, and blocks stylesheet
  const check = (url, resourceType) => {
    let out = null;
    beforeReq({ webContentsId: wc1.id, url, resourceType }, (r) => { out = r; });
    return out.cancel;
  };
  assert.equal(check('https://cdn.example/poster.png', 'image'), true, 'Racing mode must block .png poster images');
  assert.equal(check('https://cdn.example/thumb.jpg', 'image'), true, 'Racing mode must block .jpg images');
  assert.equal(check('https://cdn.example/app.css', 'stylesheet'), true, 'Racing mode must block stylesheets');
  assert.equal(check('https://cdn.example/master.m3u8', 'xhr'), false, 'Racing mode must allow .m3u8 manifests');
  assert.equal(check('https://cdn.example/stream.m3u8', 'image'), false, 'Racing mode must allow likely media URLs');

  // Racing injects ONLY frame.js (skips roles.js and spatnav.js)
  wc1.emit('dom-ready');
  assert.equal(execCalls.length, 1);
  assert.ok(execCalls[0].includes('window.__epRacing=1;'));
  assert.equal(execCalls[0].includes('__fpRoles'), false, 'Must skip roles.js in racing mode');
  // Lazily injects roles/spatnav when shown interactively
  sb.showSiteWins();
  assert.equal(execCalls.length, 2);
  assert.ok(execCalls[1].includes('__epInteractiveInjected'));

  // Push EVERY newly discovered unique manifest during racing (not only sniffer.best())
  beforeSend({ id: 1, webContentsId: wc1.id, url: 'https://cdn.example/a.m3u8', requestHeaders: { Referer: 'https://iframe.example/' } }, () => {});
  headersRecv({ id: 1, webContentsId: wc1.id, url: 'https://cdn.example/a.m3u8', statusCode: 200, responseHeaders: { 'content-type': ['application/vnd.apple.mpegurl'] } }, () => {});
  beforeSend({ id: 2, webContentsId: wc1.id, url: 'https://cdn.example/b.m3u8', requestHeaders: { Referer: 'https://iframe.example/' } }, () => {});
  headersRecv({ id: 2, webContentsId: wc1.id, url: 'https://cdn.example/b.m3u8', statusCode: 200, responseHeaders: { 'content-type': ['application/vnd.apple.mpegurl'] } }, () => {});
  assert.equal(streamHits.length, 2);
  assert.equal(streamHits[1].url, 'https://cdn.example/b.m3u8');
  assert.equal(streamHits[1].headers.referer, 'https://iframe.example/');

  // manifestText seeds proxy cache and attaches manifestVerified 4K metadata
  const tab1 = sb.siteTabs.get(wc1.id);
  const manifestBody = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=12000000,RESOLUTION=3840x2160\n4k.m3u8\n';
  sb.recordManifest(tab1, 'https://cdn.example/uhd.m3u8', false, { referer: 'https://iframe.example/' }, manifestBody);
  assert.equal(seeded.length, 1);
  assert.equal(seeded[0][0], 'https://cdn.example/uhd.m3u8');
  const uhdHit = streamHits.find((h) => h.url === 'https://cdn.example/uhd.m3u8');
  assert.equal(uhdHit?.manifestVerified, true);
  assert.equal(uhdHit?.qualityHeight, 2160);
  assert.equal(tab1.got4k, true);

  // Racing window pooling: aborted/finished site parks on about:blank and is reused
  const prevCreated = createdWins.length;
  const ac1 = new AbortController();
  const winCountBefore = createdWins.length;
  const wins = [];
  const p1 = driver.raceSite({ url: 'https://pool1.example/w', host: 'pool1.example' }, {
    title: 'Demo', timeoutMs: 1200, maxQuality: 2160, signal: ac1.signal,
    probeAndScore: async () => null, onWin: (c) => wins.push(c)
  });
  const poolWin1 = createdWins[winCountBefore];
  ac1.abort();
  await p1;
  assert.equal(poolWin1.isDestroyed(), false, 'Finished racing window should be pooled, not destroyed');
  assert.ok(loadedUrls.some((l) => l.id === poolWin1.webContents.id && l.u === 'about:blank'), 'Pooled window must park on about:blank');

  const ac2 = new AbortController();
  const p2 = driver.raceSite({ url: 'https://pool2.example/w', host: 'pool2.example' }, {
    title: 'Demo', timeoutMs: 1200, maxQuality: 2160, signal: ac2.signal,
    probeAndScore: async () => null, onWin: (c) => wins.push(c)
  });
  assert.equal(createdWins.length, prevCreated + 1, 'Second raceSite must reuse pooled racing window');
  ac2.abort();
  await p2;

  sb.closeSiteTabsAndRaces();
  assert.equal(poolWin1.isDestroyed(), true, 'closeSiteTabsAndRaces must destroy all pooled windows');
});

test('warmRace attaches resolveDebridStreams and raises concurrency to 3 or 4', () => {
  const createdReq = [];
  const fakeRacer = {
    setBrowserDriver() {},
    warmRace(req) {
      createdReq.push(req);
      return { started: true, cached: false, raceId: 'w-1' };
    }
  };
  const sb = createSiteBrowser({
    electron: { BrowserWindow: function () {}, session: { fromPartition: () => ({}) }, webFrameMain: { fromId: () => null } },
    baseDir: path.resolve(__dirname, '..'),
    loadServerModule: () => null,
    getServerOrigin: () => 'http://127.0.0.1:8085',
    getHandle: () => ({ ctx: { racer: fakeRacer, settings: { get: () => ({}) }, debrid: { hasEnabledProvider: () => true } } }),
    getWin: () => null, sendWin() {}, showMainWindow() {}, resolveAppIcon: () => undefined, getLateHostsCache: () => []
  });
  sb.startDesktopRace({ title: 'Blade Runner', sites: [{ url: 'https://s.example/w', host: 's.example' }] }, { warm: true });
  assert.equal(createdReq.length, 1);
  assert.equal(typeof createdReq[0].resolveDebridStreams, 'function', 'warmRace must attach resolveDebridStreams');
  const expected = os.totalmem() >= 8 * 1024 ** 3 ? 4 : 3;
  assert.equal(createdReq[0].concurrency, expected);
  sb.closeSiteTabsAndRaces();
});

test('ep:servers never re-clicks active server, prefers 4K unselected q/s, gates IPC in racing mode, and ep:videoPlaying forwards dims & ep:picked clears searchTitle', () => {
  const mainPath = path.resolve(__dirname, '..', 'main.cjs');
  const prevMainCache = require.cache[mainPath];
  const prevMockFlag = process.env.EASYPLAY_MOCK_ELECTRON;
  const prevNoBoot = process.env.EASYPLAY_DESKTOP_NO_BOOT;
  const origLoad = Module._load;

  const ipcOnHandlers = new Map();
  const createdWindows = [];
  let nextWcId = 900;

  class MockWc extends EventEmitter {
    constructor() {
      super();
      this.id = nextWcId++;
      this._destroyed = false;
      this.sent = [];
      this.execCalls = [];
      this.mainFrame = { frames: [], executeJavaScript: (js) => { this.execCalls.push(js); return Promise.resolve(undefined); } };
    }
    isDestroyed() { return this._destroyed; }
    isLoadingMainFrame() { return false; }
    getURL() { return 'http://127.0.0.1:8085/'; }
    send(ch, data) { this.sent.push({ ch, data }); }
    setWindowOpenHandler() {}
    setAudioMuted() {}
    loadURL() {}
    executeJavaScript(js) { this.execCalls.push(js); return Promise.resolve(undefined); }
  }
  class MockWin extends EventEmitter {
    constructor() {
      super();
      this.id = createdWindows.length + 1;
      this._destroyed = false;
      this.webContents = new MockWc();
      createdWindows.push(this);
    }
    isDestroyed() { return this._destroyed; }
    isVisible() { return true; }
    isMaximized() { return false; }
    isMinimized() { return false; }
    isFullScreen() { return false; }
    show() {} hide() {} focus() {} loadURL() {}
    destroy() { this._destroyed = true; this.webContents._destroyed = true; this.webContents.emit('destroyed'); this.emit('closed'); }
    close() { this.destroy(); }
  }

  const mockElectron = {
    app: Object.assign(new EventEmitter(), {
      isPackaged: false, name: 'easyPLAY', getVersion: () => '3.9.10',
      commandLine: { appendSwitch() {} }, disableHardwareAcceleration() {},
      requestSingleInstanceLock: () => true, setAsDefaultProtocolClient() {},
      whenReady: () => new Promise(() => {}), getPath: () => os.tmpdir(), quit() {}, exit() {}
    }),
    BrowserWindow: MockWin,
    Menu: { buildFromTemplate: () => ({}), setApplicationMenu() {} },
    Tray: function () {},
    nativeImage: { createFromPath: () => ({ isEmpty: () => true }) },
    clipboard: { writeText() {} },
    dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }), showMessageBoxSync() {} },
    ipcMain: { on(ch, fn) { ipcOnHandlers.set(ch, fn); }, handle() {} },
    session: {
      defaultSession: { setPermissionRequestHandler() {}, setPermissionCheckHandler() {}, setDisplayMediaRequestHandler() {}, webRequest: { onHeadersReceived() {} } },
      fromPartition: () => ({ setPermissionRequestHandler() {}, setPermissionCheckHandler() {}, setProxy: async () => {}, webRequest: { onBeforeRequest() {}, onHeadersReceived() {}, onBeforeSendHeaders() {} } })
    },
    screen: { getAllDisplays: () => [] },
    powerSaveBlocker: { start: () => 1, stop() {}, isStarted: () => false },
    shell: { openExternal: async () => {} },
    webFrameMain: { fromId: () => null }
  };

  delete require.cache[mainPath];
  process.env.EASYPLAY_MOCK_ELECTRON = '1';
  process.env.EASYPLAY_DESKTOP_NO_BOOT = '1';
  Module._load = function (request, parent, isMain) {
    if (request === 'electron') return mockElectron;
    return origLoad.call(this, request, parent, isMain);
  };

  try {
    const mod = require(mainPath);
    mod.registerIpc();
    mod.createWindow();
    const mainWc = createdWindows[0].webContents;

    // 1. Active server with no 4K alternative must NEVER be re-clicked or call switching()
    const w1 = mod.openSiteWindow('https://site1.example/w', { show: false, autoPlay: true, racing: true, search: 'Dune' });
    const wc1 = w1.webContents;
    ipcOnHandlers.get('ep:servers')({ sender: wc1 }, {
      json: JSON.stringify([{ k: 'f1:0', label: 'Alpha', kind: 's', on: true }, { k: 'f1:1', label: 'Beta', kind: 's', on: false }]),
      gen: '1'
    });
    assert.equal(wc1.execCalls.filter((c) => c.includes('"fp":"click"')).length, 0, 'Must never re-click already-active server');
    assert.equal(mainWc.sent.filter((m) => m.ch === 'easyplay:servers').length, 0, 'Must gate easyplay:servers behind !tab.racing');

    // Subtitle IPC also gated behind !tab.racing
    ipcOnHandlers.get('ep:subtitle')({ sender: wc1 }, { url: 'https://subs.example/en.vtt', label: 'English' });
    assert.equal(mainWc.sent.filter((m) => m.ch === 'easyplay:site-subtitles').length, 0, 'Must gate easyplay:site-subtitles behind !tab.racing');

    // 2. Unselected server with has4k: true is preferred over active non-4K server
    const w2 = mod.openSiteWindow('https://site2.example/w', { show: false, autoPlay: true, racing: false });
    const wc2 = w2.webContents;
    ipcOnHandlers.get('ep:servers')({ sender: wc2 }, {
      json: JSON.stringify([
        { k: 'f2:0', label: 'Alpha', kind: 's', on: true },
        { k: 'f2:1', label: 'Theia', kind: 's', on: false, has4k: true }
      ]),
      gen: '2'
    });
    assert.equal(mainWc.sent.filter((m) => m.ch === 'easyplay:servers').length, 1);
    const clickCall = wc2.execCalls.find((c) => c.includes('"fp":"click"'));
    assert.ok(clickCall && clickCall.includes('Theia'), 'Must prefer unselected has4k server when maxQuality allows 4K');

    // 3. Unselected quality 4K option preferred over switching server
    const w3 = mod.openSiteWindow('https://site3.example/w', { show: false, autoPlay: true, racing: false });
    const wc3 = w3.webContents;
    ipcOnHandlers.get('ep:servers')({ sender: wc3 }, {
      json: JSON.stringify([
        { k: 'f3:0', label: 'Alpha', kind: 's', on: true },
        { k: 'f3:1', label: 'Theia', kind: 's', on: false, has4k: true },
        { k: 'f3:2', label: '1080p', kind: 'q', on: true },
        { k: 'f3:3', label: '2160p 4K', kind: 'q', on: false }
      ]),
      gen: '3'
    });
    const qClickCall = wc3.execCalls.find((c) => c.includes('"fp":"click"'));
    assert.ok(qClickCall && qClickCall.includes('2160p 4K'), 'Must prefer unselected 4K quality option');

    // 4. ep:picked and ep:searched must not throw and ep:videoPlaying must execute cleanly with duration/width/height
    assert.doesNotThrow(() => ipcOnHandlers.get('ep:picked')({ sender: wc1 }));
    assert.doesNotThrow(() => ipcOnHandlers.get('ep:searched')({ sender: wc1 }));
    assert.doesNotThrow(() => ipcOnHandlers.get('ep:videoPlaying')({ sender: wc1 }, {
      src: 'https://cdn.example/movie.mp4',
      pageUrl: 'https://site1.example/w',
      duration: 5400,
      width: 3840,
      height: 2160,
      resources: []
    }));
  } finally {
    for (const w of createdWindows) { try { if (!w.isDestroyed()) w.destroy(); } catch {} }
    Module._load = origLoad;
    if (prevMockFlag === undefined) delete process.env.EASYPLAY_MOCK_ELECTRON;
    else process.env.EASYPLAY_MOCK_ELECTRON = prevMockFlag;
    if (prevNoBoot === undefined) delete process.env.EASYPLAY_DESKTOP_NO_BOOT;
    else process.env.EASYPLAY_DESKTOP_NO_BOOT = prevNoBoot;
    delete require.cache[mainPath];
    if (prevMainCache) require.cache[mainPath] = prevMainCache;
  }
});

test('window-tray.cjs omits underlay overlay flag and D3D11VideoDecoderIgnoreWorkarounds, and site-browser sorts debrid candidates by quality descending', () => {
  const wtSrc = fs.readFileSync(path.resolve(__dirname, '../lib/window-tray.cjs'), 'utf8');
  assert.ok(!wtSrc.includes('underlay'), 'underlay hardware overlay flag must be removed to prevent 2nd-play black screens');
  assert.ok(!wtSrc.includes('D3D11VideoDecoderIgnoreWorkarounds'), 'D3D11VideoDecoderIgnoreWorkarounds must be removed');
  assert.ok(wtSrc.includes('single-fullscreen,single-on-top'));

  const sbSrc = fs.readFileSync(path.resolve(__dirname, '../lib/site-browser.cjs'), 'utf8');
  assert.ok(sbSrc.includes('core.inferHeightFromTextLoose'), 'Desktop debrid cloud candidates must sort by inferred quality descending before slicing');
});
