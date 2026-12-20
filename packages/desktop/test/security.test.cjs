'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const Module = require('node:module');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const {
  SITE_PARTITION,
  MAX_SITE_IPC_BYTES,
  isLoopbackOrMetadataHost,
  isBlockedSiteRequestUrl,
  isSameOriginUrl,
  isAllowedNav,
  isSafeHttpUrl,
  buildMainWindowCsp,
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
  compareSemver,
  resolveUpdateAvailability,
  isSmokeMode,
  smokeReport,
  canCreateTray,
  createPowerSaveController,
  attachSessionHandlers
} = require('../main.cjs');
const afterPack = require('../after-pack.cjs');

test('isLoopbackOrMetadataHost blocks every loopback, unspecified, link-local, and IMDS host form', () => {
  const mustBlock = [
    // localhost & *.localhost (case + trailing dot)
    'localhost',
    'LOCALHOST',
    'localhost.',
    'sub.localhost',
    'a.b.localhost',
    'api.localhost.',
    'localhost.localdomain',
    'sub.localhost.localdomain',
    'ip6-localhost',
    'ip6-loopback',
    // IPv4 loopback & unspecified & non-canonical numeric forms
    '127.0.0.1',
    '127.0.0.2',
    '127.255.255.254',
    '127.1',
    '0177.0.0.1',
    '0x7f000001',
    '2130706433',
    '0.0.0.0',
    '0.1.2.3',
    '0',
    // IPv6 loopback & unspecified
    '[::1]',
    '::1',
    '[0:0:0:0:0:0:0:1]',
    '[::1%lo0]',
    '[::]',
    '::',
    '[0::0]',
    // IPv4-mapped / IPv4-compatible / IPv4-translated / NAT64 IPv6 loopback & IMDS
    '[::ffff:127.0.0.1]',
    '::ffff:127.0.0.1',
    '[::ffff:127.255.0.1]',
    '[::ffff:7f00:1]',
    '[0:0:0:0:0:ffff:127.0.0.1]',
    '[::ffff:0.0.0.0]',
    '[::ffff:0:0]',
    '[::127.0.0.1]',
    '[::ffff:0:127.0.0.1]',
    '[64:ff9b::127.0.0.1]',
    '[::ffff:169.254.169.254]',
    '[::ffff:a9fe:a9fe]',
    // Cloud metadata & link-local
    '169.254.169.254',
    '169.254.170.2',
    '2852039166',
    '[fe80::1]',
    '[fe80::1%eth0]',
    '[fd00:ec2::254]',
    'metadata.google.internal',
    'metadata.goog'
  ];

  for (const host of mustBlock) {
    assert.equal(isLoopbackOrMetadataHost(host), true, `Expected restricted host to be blocked: ${host}`);
  }

  const mustAllow = [
    'example.com',
    'cdn.streaming.tv',
    'localhost.example.com',
    '127.0.0.1.example.com',
    '1.1.1.1',
    '8.8.8.8',
    '169.255.0.1',
    '[2606:4700:4700::1111]',
    '[::ffff:8.8.8.8]',
    '[::ffff:0808:0808]'
  ];

  for (const host of mustAllow) {
    assert.equal(isLoopbackOrMetadataHost(host), false, `Expected public host to be allowed: ${host}`);
  }
});

test('isBlockedSiteRequestUrl blocks loopback/IMDS HTTP(S)/WS(S) and malformed URLs while allowing public URLs', () => {
  const blockedUrls = [
    'http://127.0.0.1:8085/api/health',
    'https://localhost:8085/api/settings',
    'http://foo.localhost:8085/api/local',
    'http://127.42.0.1:8085/',
    'http://0.0.0.0:8085/',
    'http://[::1]:8085/api/health',
    'http://[::]:8085/',
    'http://[::ffff:127.0.0.1]:8085/api/health',
    'http://169.254.169.254/latest/meta-data/',
    'http://[fd00:ec2::254]/latest/meta-data/',
    'ws://127.0.0.1:8085/ws',
    'wss://sub.localhost:8085/ws',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'not-a-valid-url',
    ''
  ];

  for (const u of blockedUrls) {
    assert.equal(isBlockedSiteRequestUrl(u), true, `Expected URL to be blocked: ${u}`);
  }

  const allowedUrls = [
    'https://example.com/watch/123',
    'https://cdn.example.com/master.m3u8',
    'http://8.8.8.8/stream.mp4',
    'wss://edge.example.com/live'
  ];

  for (const u of allowedUrls) {
    assert.equal(isBlockedSiteRequestUrl(u), false, `Expected URL to be allowed: ${u}`);
  }
});

test('SITE_PARTITION webRequest.onBeforeRequest blocks loopback and IMDS even when tab is absent (ServiceWorker)', () => {
  let beforeReqHandler = null;
  let beforeReqFilter = null;

  const fakeSession = {
    setPermissionRequestHandler() {},
    webRequest: {
      onBeforeRequest(filter, handler) {
        beforeReqFilter = filter;
        beforeReqHandler = handler;
      },
      onHeadersReceived() {},
      onBeforeSendHeaders() {}
    }
  };

  attachSessionHandlers(fakeSession);
  assert.equal(typeof beforeReqHandler, 'function');
  assert.ok(beforeReqFilter.urls.includes('ws://*/*'), 'onBeforeRequest must filter ws://*/*');
  assert.ok(beforeReqFilter.urls.includes('wss://*/*'), 'onBeforeRequest must filter wss://*/*');

  const checkUrl = (url, webContentsId = -1) => {
    let result = null;
    beforeReqHandler({ url, webContentsId, resourceType: 'xhr' }, (res) => { result = res; });
    return result;
  };

  // Even with webContentsId = -1 (ServiceWorker / unregistered tab), loopback & IMDS MUST be canceled.
  assert.deepEqual(checkUrl('http://127.0.0.1:8085/api/settings', -1), { cancel: true });
  assert.deepEqual(checkUrl('http://evil.localhost:8085/api/settings', -1), { cancel: true });
  assert.deepEqual(checkUrl('http://0.0.0.0:8085/', -1), { cancel: true });
  assert.deepEqual(checkUrl('http://[::1]:8085/', -1), { cancel: true });
  assert.deepEqual(checkUrl('http://[::]:8085/', -1), { cancel: true });
  assert.deepEqual(checkUrl('http://[::ffff:127.0.0.1]:8085/', -1), { cancel: true });
  assert.deepEqual(checkUrl('http://169.254.169.254/latest/meta-data/', -1), { cancel: true });
  assert.deepEqual(checkUrl('ws://127.0.0.1:8085/ws', -1), { cancel: true });

  // Normal public URL with unknown tab passes through.
  assert.deepEqual(checkUrl('https://cdn.example.com/video.m3u8', -1), { cancel: false });
});

test('normalizeLocalFilePaths returns { path, name, size, ext } and rejects directories, non-media, traversal, and NUL bytes', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ep-local-sec-'));
  const subDir = path.join(root, 'nested');
  fs.mkdirSync(subDir);

  const mp4File = path.join(root, 'movie.mp4');
  const srtFile = path.join(root, 'subs.srt');
  const txtFile = path.join(root, 'notes.txt');
  const nestedMp4 = path.join(subDir, 'episode.mkv');
  fs.writeFileSync(mp4File, Buffer.alloc(1234, 0x41));
  fs.writeFileSync(srtFile, '1\n00:00:00,000 --> 00:00:02,000\nHello\n');
  fs.writeFileSync(txtFile, 'secret');
  fs.writeFileSync(nestedMp4, Buffer.alloc(512, 0x42));

  try {
    // local-drop-raw mode (allowAnyExt: false): only regular media files, with exact byte size.
    const dropResults = normalizeLocalFilePaths([
      mp4File,
      mp4File, // duplicate
      srtFile,
      txtFile, // non-media -> rejected
      subDir, // directory -> rejected (must NOT expand nestedMp4!)
      `${mp4File}\0`, // null byte -> rejected
      path.join(subDir, '..', 'movie.mp4'), // path traversal segment '..' -> rejected
      '../movie.mp4', // relative traversal -> rejected
      path.join(root, 'does-not-exist.mp4'), // missing -> rejected
      'easyplay://play?url=x', // URI -> rejected
      123, // non-string -> rejected
      null
    ], { allowAnyExt: false });

    assert.equal(dropResults.length, 2);
    assert.deepEqual(dropResults[0], {
      path: path.resolve(mp4File),
      name: 'movie.mp4',
      size: 1234,
      ext: '.mp4'
    });
    assert.deepEqual(dropResults[1], {
      path: path.resolve(srtFile),
      name: 'subs.srt',
      size: fs.statSync(srtFile).size,
      ext: '.srt'
    });

    // openLocalFiles mode (allowAnyExt: true): still rejects directories, traversal, null bytes, non-files.
    const openResults = normalizeLocalFilePaths([
      txtFile,
      subDir,
      `${txtFile}\0`,
      path.join(subDir, '..', 'notes.txt'),
      path.join(root, 'missing.bin')
    ], { allowAnyExt: true });

    assert.deepEqual(openResults, [{
      path: path.resolve(txtFile),
      name: 'notes.txt',
      size: 6,
      ext: '.txt'
    }]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('buildExternalPlayerCommand sanitizes URLs, headers, and inserts -- separator before URL where supported', () => {
  // Reject non-http(s), control chars, CR/LF/NUL, and unknown players
  for (const badUrl of [
    '',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'ftp://example.com/video.mp4',
    '--script=/tmp/pwn.lua',
    '-v',
    'https://example.com/a.mp4\r\n--script=/tmp/pwn.lua',
    'https://example.com/a.mp4\n--evil',
    'https://example.com/a.mp4\0',
    'http://'
  ]) {
    const res = buildExternalPlayerCommand({ url: badUrl, playerId: 'mpv' });
    assert.equal(res.ok, false, `Expected invalid URL to be rejected: ${JSON.stringify(badUrl)}`);
  }

  assert.equal(buildExternalPlayerCommand({ url: 'https://cdn.example.com/v.mp4', playerId: '../sh' }).ok, false);

  const headers = {
    Referer: 'https://site.example.com/watch\r\nX-Injected: 1\0',
    'User-Agent': 'EasyPlay/3.1\r\nEvil-Header: yes\0',
    Origin: 'https://site.example.com\r\n,Bad: 1',
    Cookie: 'sid=abc,foo=bar\r\n\0'
  };

  // mpv: '--' immediately before URL, CR/LF/NUL stripped from headers/title, commas stripped from Origin/Cookie
  const mpv = buildExternalPlayerCommand({
    url: 'https://cdn.example.com/stream.m3u8',
    playerId: 'mpv',
    title: 'Test\r\nMovie\0Name',
    headers,
    startSec: 120
  });
  assert.equal(mpv.ok, true);
  assert.equal(mpv.args[mpv.args.length - 2], '--');
  assert.equal(mpv.args[mpv.args.length - 1], 'https://cdn.example.com/stream.m3u8');
  for (const arg of mpv.args) {
    assert.ok(!/[\r\n\0]/.test(arg), `Argument must not contain CR/LF/NUL: ${JSON.stringify(arg)}`);
  }
  const mpvUa = mpv.args.find((a) => a.startsWith('--user-agent='));
  assert.ok(mpvUa && !/[\r\n\0]/.test(mpvUa));
  const mpvRef = mpv.args.find((a) => a.startsWith('--referrer='));
  assert.ok(mpvRef && mpvRef.startsWith('--referrer=https://site.example.com/'));
  const mpvOriginHdr = mpv.args.find((a) => a.startsWith('--http-header-fields-add=Origin:'));
  const mpvCookieHdr = mpv.args.find((a) => a.startsWith('--http-header-fields-add=Cookie:'));
  assert.ok(mpvOriginHdr && mpvOriginHdr === '--http-header-fields-add=Origin: https://site.example.com' && !mpvOriginHdr.includes(',Bad'));
  assert.equal(mpvCookieHdr, '--http-header-fields-add=Cookie: sid=abc,foo=bar');

  // vlc: '--' immediately before URL
  const vlc = buildExternalPlayerCommand({
    url: 'https://cdn.example.com/stream.m3u8',
    playerId: 'vlc',
    title: 'Title\nInject',
    headers,
    startSec: 30
  });
  assert.equal(vlc.ok, true);
  assert.equal(vlc.args[vlc.args.length - 2], '--');
  assert.equal(vlc.args[vlc.args.length - 1], 'https://cdn.example.com/stream.m3u8');
  for (const arg of vlc.args) assert.ok(!/[\r\n\0]/.test(arg));

  // iina: '--' immediately before URL
  const iina = buildExternalPlayerCommand({
    url: 'https://cdn.example.com/stream.m3u8',
    playerId: 'iina',
    headers
  });
  assert.equal(iina.ok, true);
  assert.equal(iina.args[iina.args.length - 2], '--');
  assert.equal(iina.args[iina.args.length - 1], 'https://cdn.example.com/stream.m3u8');

  // kodi & potplayer: validated https:// URL only (no '--')
  const kodi = buildExternalPlayerCommand({ url: 'https://cdn.example.com/v.mp4', playerId: 'kodi', headers });
  assert.equal(kodi.ok, true);
  assert.deepEqual(kodi.args, ['https://cdn.example.com/v.mp4']);

  const pot = buildExternalPlayerCommand({ url: 'https://cdn.example.com/v.mp4', playerId: 'potplayer', headers });
  assert.equal(pot.ok, true);
  assert.deepEqual(pot.args, ['https://cdn.example.com/v.mp4']);

  // Non-HTTP referer must be dropped
  const badRef = buildExternalPlayerCommand({
    url: 'https://cdn.example.com/v.mp4',
    playerId: 'mpv',
    headers: { Referer: '--script=/tmp/evil.lua' }
  });
  assert.equal(badRef.ok, true);
  assert.equal(badRef.args.some((a) => a.startsWith('--referrer=')), false);
});

test('buildExternalPlayerCommand applies 4K hwdec/cache flags for mpv/vlc/iina while preserving -- separation and header sanitization', () => {
  const streamUrl = 'https://cdn.example.com/uhd/4k-hdr.m3u8?token=abc';
  const headers = {
    Referer: 'https://watch.example.com/title/42\r\nX-Smuggled: 1',
    'User-Agent': 'EasyPlayTV/3.1\nInjected: nope',
    Origin: 'https://watch.example.com/extra/path,Bad: 2\r\n',
    Cookie: 'a=1,b=2\r\nX-Evil: 3'
  };

  // mpv: smooth 4K hardware-decode + 150MiB cache flags placed before '--' URL separator
  const mpv = buildExternalPlayerCommand({
    url: streamUrl,
    playerId: 'mpv',
    title: '4K\tDemo\r\nTitle',
    headers,
    startSec: 95.9
  });
  assert.equal(mpv.ok, true);
  const mpvSepIdx = mpv.args.indexOf('--');
  assert.equal(mpvSepIdx, mpv.args.length - 2);
  assert.equal(mpv.args[mpv.args.length - 1], streamUrl);
  for (const flag of ['--hwdec=auto-safe', '--cache=yes', '--demuxer-max-bytes=150MiB']) {
    const idx = mpv.args.indexOf(flag);
    assert.ok(idx >= 0 && idx < mpvSepIdx, `Expected mpv flag ${flag} before '--'`);
  }
  assert.ok(mpv.args.includes('--force-media-title=4K Demo Title'));
  assert.ok(mpv.args.includes('--start=95'));
  assert.ok(mpv.args.includes('--referrer=https://watch.example.com/title/42'));
  assert.ok(mpv.args.includes('--user-agent=EasyPlayTV/3.1'));
  assert.ok(mpv.args.includes('--http-header-fields-add=Origin: https://watch.example.com'));
  assert.ok(mpv.args.includes('--http-header-fields-add=Cookie: a=1,b=2'));

  // vlc: --network-caching=2500 and hwdec placed before '--' URL separator, sanitized headers
  const vlc = buildExternalPlayerCommand({
    url: streamUrl,
    playerId: 'vlc',
    title: '4K\nVLC',
    headers,
    startSec: 45
  });
  assert.equal(vlc.ok, true);
  const vlcSepIdx = vlc.args.indexOf('--');
  assert.equal(vlcSepIdx, vlc.args.length - 2);
  assert.equal(vlc.args[vlc.args.length - 1], streamUrl);
  const vlcCacheIdx = vlc.args.indexOf('--network-caching=2500');
  assert.ok(vlcCacheIdx >= 0 && vlcCacheIdx < vlcSepIdx, "Expected VLC '--network-caching=2500' before '--'");
  assert.ok(vlc.args.includes('--http-referrer=https://watch.example.com/title/42'));
  assert.ok(vlc.args.includes('--http-user-agent=EasyPlayTV/3.1'));
  assert.ok(vlc.args.includes('--start-time=45'));
  for (const arg of vlc.args) {
    assert.ok(!/[\u0000-\u001f\u007f]/.test(arg), `VLC arg must not contain control chars: ${JSON.stringify(arg)}`);
  }

  // iina: consistent 150MiB mpv cache/hwdec flags before '--' separator
  const iina = buildExternalPlayerCommand({
    url: streamUrl,
    playerId: 'iina',
    headers
  });
  assert.equal(iina.ok, true);
  const iinaSepIdx = iina.args.indexOf('--');
  assert.equal(iinaSepIdx, iina.args.length - 2);
  assert.equal(iina.args[iina.args.length - 1], streamUrl);
  for (const flag of ['--mpv-hwdec=auto-safe', '--mpv-cache=yes', '--mpv-demuxer-max-bytes=150MiB']) {
    const idx = iina.args.indexOf(flag);
    assert.ok(idx >= 0 && idx < iinaSepIdx, `Expected IINA flag ${flag} before '--'`);
  }

  // Non-HTTP Origin and negative/NaN startSec must never inject invalid args
  const sanitized = buildExternalPlayerCommand({
    url: streamUrl,
    playerId: 'mpv',
    headers: { Origin: 'file:///etc/passwd', Referer: 'javascript:alert(1)' },
    startSec: Number.NaN
  });
  assert.equal(sanitized.ok, true);
  assert.equal(sanitized.args.some((a) => a.startsWith('--http-header-fields=')), false);
  assert.equal(sanitized.args.some((a) => a.startsWith('--referrer=')), false);
  assert.equal(sanitized.args.some((a) => a.startsWith('--start=')), false);
});

test('canCreateTray is headless-safe on Linux and createPowerSaveController releases cleanly', () => {
  // Linux headless scenarios
  assert.equal(canCreateTray('linux', {}), false);
  assert.equal(canCreateTray('linux', { DISPLAY: ':99' }), false); // Xvfb without DBUS or desktop session
  assert.equal(canCreateTray('linux', { DISPLAY: ':0', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus', EASYPLAY_SMOKE: '1' }), false);
  assert.equal(canCreateTray('linux', { DISPLAY: ':0', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus', EASYPLAY_DISABLE_TRAY: '1' }), false);
  assert.equal(canCreateTray('linux', { DISPLAY: ':0', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus', EASYPLAY_HEADLESS: '1' }), false);

  // Real desktop sessions
  assert.equal(canCreateTray('linux', { DISPLAY: ':0', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus' }), true);
  assert.equal(canCreateTray('linux', { WAYLAND_DISPLAY: 'wayland-0', XDG_CURRENT_DESKTOP: 'GNOME' }), true);
  assert.equal(canCreateTray('win32', {}), true);
  assert.equal(canCreateTray('darwin', {}), true);
  assert.equal(canCreateTray('win32', { EASYPLAY_SMOKE: '1' }), false);

  // powerSaveBlocker controller lifecycle
  let nextId = 1;
  const activeIds = new Set();
  const fakeBlocker = {
    start(type) {
      assert.equal(type, 'prevent-display-sleep');
      const id = nextId++;
      activeIds.add(id);
      return id;
    },
    stop(id) { activeIds.delete(id); },
    isStarted(id) { return activeIds.has(id); }
  };

  const ctrl = createPowerSaveController(fakeBlocker);
  assert.equal(ctrl.isActive(), false);
  assert.equal(ctrl.setActive(true), true);
  assert.equal(ctrl.isActive(), true);
  // Idempotent second activation must not leak a second blocker ID
  assert.equal(ctrl.setActive(true), true);
  assert.equal(activeIds.size, 1);
  // Release stops the blocker cleanly
  assert.equal(ctrl.release(), false);
  assert.equal(ctrl.isActive(), false);
  assert.equal(activeIds.size, 0);
  // Double release is safe
  assert.equal(ctrl.release(), false);
});

test('main.cjs Electron bootstrap wires powerSaveBlocker release across quit and window-all-closed events', () => {
  const trackedProcessEvents = ['uncaughtException', 'unhandledRejection', 'SIGINT', 'SIGTERM', 'exit'];
  const priorListeners = new Map(trackedProcessEvents.map((ev) => [ev, new Set(process.listeners(ev))]));

  const appEmitter = new EventEmitter();
  let quitCount = 0;
  const mockApp = Object.assign(appEmitter, {
    isPackaged: false,
    name: 'Easy Play',
    commandLine: { appendSwitch() {} },
    disableHardwareAcceleration() {},
    requestSingleInstanceLock: () => true,
    setAsDefaultProtocolClient() {},
    whenReady: () => new Promise(() => {}), // keep pending so no server boots
    getPath: () => os.tmpdir(),
    quit: () => { quitCount += 1; },
    exit: () => {}
  });

  let nextBlockerId = 10;
  const activeBlockers = new Set();
  const mockPowerSaveBlocker = {
    start() { const id = nextBlockerId++; activeBlockers.add(id); return id; },
    stop(id) { activeBlockers.delete(id); },
    isStarted(id) { return activeBlockers.has(id); }
  };

  const mockElectron = {
    app: mockApp,
    BrowserWindow: function () {},
    Menu: { buildFromTemplate: () => ({}), setApplicationMenu() {} },
    Tray: function () {},
    nativeImage: { createFromPath: () => ({ isEmpty: () => true }) },
    clipboard: { writeText() {} },
    dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }), showMessageBoxSync() {} },
    ipcMain: { on() {}, handle() {} },
    session: { fromPartition: () => ({}) },
    screen: { getAllDisplays: () => [] },
    powerSaveBlocker: mockPowerSaveBlocker,
    shell: { openExternal: async () => {} }
  };

  const mainPath = path.resolve(__dirname, '..', 'main.cjs');
  const prevMainCache = require.cache[mainPath];
  const prevMockFlag = process.env.EASYPLAY_MOCK_ELECTRON;
  const origLoad = Module._load;

  delete require.cache[mainPath];
  process.env.EASYPLAY_MOCK_ELECTRON = '1';
  Module._load = function (request, parent, isMain) {
    if (request === 'electron') return mockElectron;
    return origLoad.call(this, request, parent, isMain);
  };

  try {
    const mod = require(mainPath);
    assert.equal(typeof mod.isLoopbackOrMetadataHost, 'function');

    // Verify lifecycle listeners were registered on app
    assert.ok(mockApp.listenerCount('before-quit') >= 1);
    assert.ok(mockApp.listenerCount('will-quit') >= 1);
    assert.ok(mockApp.listenerCount('quit') >= 1);
    assert.ok(mockApp.listenerCount('window-all-closed') >= 1);
    assert.ok(mockApp.listenerCount('render-process-gone') >= 1);
    assert.ok(mockApp.listenerCount('child-process-gone') >= 1);

    // Emit window-all-closed -> quits cleanly when not keeping background tray
    mockApp.emit('window-all-closed');
    assert.equal(quitCount, 1);

    // Emit will-quit and quit -> never throws
    assert.doesNotThrow(() => mockApp.emit('will-quit'));
    assert.doesNotThrow(() => mockApp.emit('quit'));
    assert.doesNotThrow(() => mockApp.emit('child-process-gone', {}, { type: 'GPU' }));
  } finally {
    Module._load = origLoad;
    if (prevMockFlag === undefined) delete process.env.EASYPLAY_MOCK_ELECTRON;
    else process.env.EASYPLAY_MOCK_ELECTRON = prevMockFlag;
    delete require.cache[mainPath];
    if (prevMainCache) require.cache[mainPath] = prevMainCache;
    for (const ev of trackedProcessEvents) {
      const before = priorListeners.get(ev);
      for (const fn of process.listeners(ev)) {
        if (!before.has(fn)) process.removeListener(ev, fn);
      }
    }
  }
});

// ---- Red-Team Security, Perf & Packaging Tests ----

function loadMockedMain({ userDataDir, mockUpdater } = {}) {
  const mainPath = path.resolve(__dirname, '..', 'main.cjs');
  const prevMainCache = require.cache[mainPath];
  const prevMockFlag = process.env.EASYPLAY_MOCK_ELECTRON;
  const prevNoBoot = process.env.EASYPLAY_DESKTOP_NO_BOOT;
  const origLoad = Module._load;

  const ipcOnHandlers = new Map();
  const ipcHandleHandlers = new Map();
  const createdWindows = [];
  const openExternalCalls = [];
  const openDialogCalls = [];
  const errorBoxCalls = [];
  let nextWcId = 100;

  class MockWebContents extends EventEmitter {
    constructor(url = 'about:blank') {
      super();
      this.id = nextWcId++;
      this._url = url;
      this._destroyed = false;
      this.sent = [];
      this.execCalls = [];
      this.windowOpenHandler = null;
      this.mainFrame = {
        frames: [],
        executeJavaScript: (js) => {
          this.execCalls.push(js);
          return Promise.resolve(undefined);
        }
      };
    }
    isDestroyed() { return this._destroyed; }
    isLoadingMainFrame() { return false; }
    getURL() { return this._url; }
    send(ch, data) { this.sent.push({ ch, data }); }
    setWindowOpenHandler(fn) { this.windowOpenHandler = fn; }
    executeJavaScript(js) { this.execCalls.push(js); return Promise.resolve(undefined); }
    frameAt() { return this.mainFrame; }
  }

  class MockBrowserWindow extends EventEmitter {
    constructor(opts) {
      super();
      this.id = createdWindows.length + 1;
      this.opts = opts;
      this._destroyed = false;
      this._visible = opts?.show !== false;
      this._maximized = false;
      this._fullScreen = false;
      this._bounds = { x: 100, y: 80, width: opts?.width || 1200, height: opts?.height || 800 };
      this.loadedUrls = [];
      this.reloadCount = 0;
      this.webContents = new MockWebContents();
      createdWindows.push(this);
    }
    isDestroyed() { return this._destroyed; }
    destroy() { this._destroyed = true; this.webContents._destroyed = true; this.webContents.emit('destroyed'); this.emit('closed'); }
    close() { this.destroy(); }
    isMaximized() { return this._maximized; }
    maximize() { this._maximized = true; }
    isMinimized() { return false; }
    restore() {}
    isVisible() { return this._visible; }
    show() { this._visible = true; }
    hide() { this._visible = false; }
    focus() {}
    isFullScreen() { return this._fullScreen; }
    setFullScreen(v) { this._fullScreen = Boolean(v); }
    getBounds() { return { ...this._bounds }; }
    getNormalBounds() { return { ...this._bounds }; }
    loadURL(u) { this.loadedUrls.push(u); this.webContents._url = u; }
    reload() { this.reloadCount += 1; }
  }

  const createMockSession = () => {
    const ses = {
      permReqHandler: null,
      permCheckHandler: null,
      beforeReqHandler: null,
      headersRecvHandler: null,
      beforeSendHandler: null,
      setPermissionRequestHandler(fn) { ses.permReqHandler = fn; },
      setPermissionCheckHandler(fn) { ses.permCheckHandler = fn; },
      setProxy: async () => {},
      cookies: { get: async () => [] },
      webRequest: {
        onBeforeRequest(_filter, fn) { ses.beforeReqHandler = fn; },
        onHeadersReceived(_filter, fn) { ses.headersRecvHandler = fn; },
        onBeforeSendHeaders(_filter, fn) { ses.beforeSendHandler = fn; }
      }
    };
    return ses;
  };

  const defaultSession = createMockSession();
  const sitePartitionSession = createMockSession();
  const appEmitter = new EventEmitter();
  const mockApp = Object.assign(appEmitter, {
    isPackaged: true,
    name: 'easyPLAY',
    getVersion: () => '3.2.0',
    commandLine: { appendSwitch() {} },
    disableHardwareAcceleration() {},
    requestSingleInstanceLock: () => true,
    setAsDefaultProtocolClient() {},
    whenReady: () => new Promise(() => {}),
    getPath: () => userDataDir || os.tmpdir(),
    quit() {},
    exit() {}
  });

  const mockElectron = {
    app: mockApp,
    BrowserWindow: MockBrowserWindow,
    Menu: { buildFromTemplate: () => ({ popup() {} }), setApplicationMenu() {} },
    Tray: function () {},
    nativeImage: { createFromPath: () => ({ isEmpty: () => true }) },
    clipboard: { writeText() {} },
    dialog: {
      showOpenDialog: async (...args) => { openDialogCalls.push(args); return { canceled: true, filePaths: [] }; },
      showMessageBoxSync() {},
      showErrorBox(title, content) { errorBoxCalls.push({ title, content }); }
    },
    ipcMain: {
      on(ch, fn) { ipcOnHandlers.set(ch, fn); },
      handle(ch, fn) { ipcHandleHandlers.set(ch, fn); }
    },
    session: {
      defaultSession,
      fromPartition: () => sitePartitionSession
    },
    screen: { getAllDisplays: () => [{ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }] },
    powerSaveBlocker: { start: () => 1, stop() {}, isStarted: () => false },
    shell: { openExternal: async (u) => { openExternalCalls.push(u); } }
  };

  delete require.cache[mainPath];
  process.env.EASYPLAY_MOCK_ELECTRON = '1';
  process.env.EASYPLAY_DESKTOP_NO_BOOT = '1';
  Module._load = function (request, parent, isMain) {
    if (request === 'electron') return mockElectron;
    if (request === 'electron-updater' && mockUpdater) return mockUpdater;
    return origLoad.call(this, request, parent, isMain);
  };

  const mod = require(mainPath);
  return {
    mod,
    ipcOnHandlers,
    ipcHandleHandlers,
    createdWindows,
    openExternalCalls,
    openDialogCalls,
    errorBoxCalls,
    defaultSession,
    sitePartitionSession,
    cleanup() {
      for (const w of createdWindows) {
        try { if (!w.isDestroyed()) w.destroy(); } catch {}
      }
      Module._load = origLoad;
      if (prevMockFlag === undefined) delete process.env.EASYPLAY_MOCK_ELECTRON;
      else process.env.EASYPLAY_MOCK_ELECTRON = prevMockFlag;
      if (prevNoBoot === undefined) delete process.env.EASYPLAY_DESKTOP_NO_BOOT;
      else process.env.EASYPLAY_DESKTOP_NO_BOOT = prevNoBoot;
      delete require.cache[mainPath];
      if (prevMainCache) require.cache[mainPath] = prevMainCache;
    }
  };
}

test('isAllowedNav and isSameOriginUrl defeat origin-prefix, userinfo, port-suffix, and script-scheme bypasses (C3)', () => {
  const expected = 'http://127.0.0.1:8093';

  // Exact same-origin navigations and about:blank are allowed
  assert.equal(isAllowedNav('http://127.0.0.1:8093/', expected), true);
  assert.equal(isAllowedNav('http://127.0.0.1:8093/watch?id=42#/player', expected), true);
  assert.equal(isAllowedNav('about:blank', expected), true);
  assert.equal(isSameOriginUrl('http://127.0.0.1:8093/api/health', expected), true);

  // Classic startsWith(serverOrigin) bypasses & dangerous schemes MUST be rejected
  const bypasses = [
    'http://127.0.0.1:8093@evil.com/',
    'http://127.0.0.1:80931/',
    'http://127.0.0.1:80931/watch',
    'http://127.0.0.1:8093.evil.com/',
    'http://user:pass@127.0.0.1:8093/',
    'http://user@127.0.0.1:8093/',
    'http://:secret@127.0.0.1:8093/',
    'https://127.0.0.1:8093/',
    'http://localhost:8093/',
    'javascript:alert(1)',
    'JAVASCRIPT:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'file:///etc/passwd',
    'http://127.0.0.1:8093/\r\nInjected',
    'http://127.0.0.1:8093/\0',
    '',
    '   ',
    null,
    undefined
  ];

  for (const url of bypasses) {
    assert.equal(isAllowedNav(url, expected), false, `Expected isAllowedNav to block: ${JSON.stringify(url)}`);
    assert.equal(isSameOriginUrl(url, expected), false, `Expected isSameOriginUrl to block: ${JSON.stringify(url)}`);
  }

  // Empty or malformed expectedOrigin must fail closed
  assert.equal(isAllowedNav('http://127.0.0.1:8093/', ''), false);
  assert.equal(isSameOriginUrl('about:blank', expected), false);
});

test('isLoopbackOrMetadataHost and isBlockedSiteRequestUrl block extended IPv6 ranges and non-canonical IPv4 forms', () => {
  const extendedRestrictedHosts = [
    // Full fe80::/10 link-local (including fe90::..febf::)
    'fe90::1',
    '[fe90::1]',
    'fea0::1',
    '[fea0::dead:beef]',
    'febf::1',
    '[febf:ffff:ffff:ffff:ffff:ffff:ffff:ffff]',
    '[fe80::1%25eth0]',
    '[fe90::1%lo0]',
    // NAT64 well-known (64:ff9b::/96) and local-use (64:ff9b:1::/48)
    '64:ff9b::169.254.169.254',
    '[64:ff9b::169.254.169.254]',
    '64:ff9b::a9fe:a9fe',
    '[64:ff9b::a9fe:a9fe]',
    '64:ff9b::7f00:1',
    '64:ff9b:1::169.254.169.254',
    '[64:ff9b:1:abcd::127.0.0.1]',
    // IPv4-compatible (::/96), IPv4-mapped (::ffff:0:0/96), IPv4-translated (::ffff:0:0:0/96)
    '::169.254.169.254',
    '[::169.254.169.254]',
    '::a9fe:a9fe',
    '[::ffff:a9fe:a9fe]',
    '::ffff:a9fe:a9fe',
    '[::ffff:0:169.254.169.254]',
    // 6to4 (2002::/16) embedding restricted IPv4
    '2002:7f00:1::',
    '[2002:a9fe:a9fe::1]',
    // Non-canonical decimal, hex, and octal IPv4
    '0251.0376.0251.0376',
    '0xa9fea9fe',
    '0xa9.0xfe.0xa9.0xfe',
    '169.254.43518',
    '017700000001',
    '0x7f.1',
    '000.0.0.1'
  ];

  for (const host of extendedRestrictedHosts) {
    assert.equal(isLoopbackOrMetadataHost(host), true, `Expected extended SSRF host to be blocked: ${host}`);
  }

  const extendedBlockedUrls = [
    'http://[fe90::1]/secret',
    'http://[febf::1]:8080/',
    'http://[64:ff9b::169.254.169.254]/latest/meta-data/',
    'http://[64:ff9b::a9fe:a9fe]/latest/meta-data/',
    'http://[::169.254.169.254]/latest/meta-data/',
    'http://[::ffff:a9fe:a9fe]/latest/meta-data/',
    'http://0251.0376.0251.0376/latest/meta-data/',
    'http://0xa9fea9fe/latest/meta-data/',
    'http://017700000001:8085/api/settings',
    'http://0x7f.1:8085/api/health',
    'ws://[fe90::1]:8085/ws'
  ];

  for (const url of extendedBlockedUrls) {
    assert.equal(isBlockedSiteRequestUrl(url), true, `Expected extended SSRF URL to be blocked: ${url}`);
  }

  // Public IPv6 / NAT64 / octal-non-loopback (010.0.0.1 = 8.0.0.1) remain allowed
  assert.equal(isLoopbackOrMetadataHost('[64:ff9b::8.8.8.8]'), false);
  assert.equal(isLoopbackOrMetadataHost('010.0.0.1'), false);
  assert.equal(isBlockedSiteRequestUrl('https://[2606:4700:4700::1111]/stream.m3u8'), false);
});

test('main window CSP and session.defaultSession permission handlers enforce strict policy (L1)', () => {
  const origin = 'http://127.0.0.1:8093';
  const csp = buildMainWindowCsp(origin);
  assert.ok(csp.includes(`default-src 'self' ${origin}`), 'default-src must lock to local origin');
  assert.ok(csp.includes(`script-src 'self' ${origin};`), 'script-src must not permit remote scripts or unsafe-inline/unsafe-eval');
  assert.ok(!/script-src[^;]*unsafe-(inline|eval)/.test(csp), 'script-src must forbid unsafe-inline and unsafe-eval');
  assert.ok(csp.includes(`style-src 'self' ${origin} 'unsafe-inline'`), 'style-src must allow inline styles for React UI');
  assert.ok(csp.includes(`worker-src 'self' ${origin} blob:`), 'worker-src must allow blob workers for HLS/MPEG-TS');
  assert.ok(csp.includes(`media-src 'self' ${origin} blob:`), 'media-src must allow blob media');
  assert.ok(csp.includes("object-src 'none'"), 'object-src must be none');
  assert.ok(csp.includes("base-uri 'self'"), 'base-uri must be self');
  assert.ok(csp.includes("frame-ancestors 'none'"), 'frame-ancestors must be none');

  let reqHandler = null;
  let checkHandler = null;
  let hdrHandler = null;
  const fakeDefaultSession = {
    setPermissionRequestHandler(fn) { reqHandler = fn; },
    setPermissionCheckHandler(fn) { checkHandler = fn; },
    webRequest: {
      onHeadersReceived(_filter, fn) { hdrHandler = fn; }
    }
  };

  attachMainSessionHandlers(fakeDefaultSession, origin);
  assert.equal(typeof reqHandler, 'function');
  assert.equal(typeof checkHandler, 'function');
  assert.equal(typeof hdrHandler, 'function');

  const askPerm = (perm, url) => {
    let allowed = null;
    reqHandler({ getURL: () => url }, perm, (ok) => { allowed = ok; }, { requestingUrl: url });
    return allowed;
  };

  // Denied permissions even on main origin
  for (const denied of ['camera', 'microphone', 'geolocation', 'notifications', 'midi', 'clipboard-read', 'display-capture', 'openExternal']) {
    assert.equal(askPerm(denied, `${origin}/`), false, `Expected permission ${denied} to be denied`);
    assert.equal(checkHandler({ getURL: () => `${origin}/` }, denied, origin), false);
  }

  // Allowed permissions ONLY on exact main origin
  for (const permitted of ['fullscreen', 'mediaKeySystem', 'clipboard-sanitized-write', 'media']) {
    assert.equal(askPerm(permitted, `${origin}/watch`), true, `Expected ${permitted} allowed on main origin`);
    assert.equal(checkHandler({ getURL: () => `${origin}/` }, permitted, origin), true);
    // Prefix bypass & foreign origins MUST be denied even for allowed permissions
    assert.equal(askPerm(permitted, 'http://127.0.0.1:80931/'), false);
    assert.equal(askPerm(permitted, 'http://127.0.0.1:8093@evil.com/'), false);
    assert.equal(askPerm(permitted, 'https://evil.com/'), false);
  }

  // CSP response header injected cleanly and deduplicated on main origin only
  let mainRes = null;
  hdrHandler(
    { url: `${origin}/index.html`, responseHeaders: { 'content-security-policy': ['default-src *'], 'X-Test': ['1'] } },
    (r) => { mainRes = r; }
  );
  assert.deepEqual(mainRes.responseHeaders['Content-Security-Policy'], [csp]);
  assert.equal(mainRes.responseHeaders['content-security-policy'], undefined);
  assert.deepEqual(mainRes.responseHeaders['X-Test'], ['1']);

  let foreignRes = null;
  hdrHandler({ url: 'http://127.0.0.1:80931/index.html', responseHeaders: {} }, (r) => { foreignRes = r; });
  assert.deepEqual(foreignRes, { cancel: false });
});

test('isMainSender blocks non-main senders on privileged IPC channels and openSiteWindow enables sandbox + contextIsolation (C4)', async () => {
  const h = loadMockedMain();
  try {
    h.mod.registerIpc();
    h.mod.createWindow();
    assert.equal(h.createdWindows.length, 1);
    const mainWin = h.createdWindows[0];
    const mainWc = mainWin.webContents;
    const rogueWc = { id: 999999, isDestroyed: () => false };

    assert.equal(h.mod.isMainSender({ sender: mainWc }), true);
    assert.equal(h.mod.isMainSender({ sender: rogueWc }), false);
    assert.equal(h.mod.isMainSender(null), false);

    // 1. easyplay:open-local-files rejected for non-main sender
    const localRes = await h.ipcHandleHandlers.get('easyplay:open-local-files')({ sender: rogueWc });
    assert.deepEqual(localRes, []);
    assert.equal(h.openDialogCalls.length, 0);

    // 2. easyplay:open-external-player rejected for non-main sender
    const extRes = await h.ipcHandleHandlers.get('easyplay:open-external-player')(
      { sender: rogueWc },
      { url: 'https://cdn.example.com/v.mp4', playerId: 'default' }
    );
    assert.equal(extRes.ok, false);
    assert.equal(h.openExternalCalls.length, 0);

    // 3. easyplay:open-site rejected for non-main sender
    h.ipcOnHandlers.get('easyplay:open-site')({ sender: rogueWc }, { url: 'https://stream.example.com/watch/1' });
    assert.equal(h.createdWindows.length, 1, 'Non-main sender must not open site windows');

    // 4. easyplay:race-sites rejected for non-main sender
    const raceRes = await h.ipcHandleHandlers.get('easyplay:race-sites')(
      { sender: rogueWc },
      { sites: [{ url: 'https://stream.example.com/watch/1', host: 'stream.example.com' }] }
    );
    assert.equal(raceRes.ok, false);
    assert.equal(raceRes.error, 'Unauthorized sender');

    // 5. easyplay:update-install rejected for non-main sender
    const updRes = await h.ipcHandleHandlers.get('easyplay:update-install')({ sender: rogueWc });
    assert.equal(updRes.ok, false);
    assert.equal(updRes.reason, 'unauthorized');

    // 6. easyplay:get-update-state rejected for non-main sender (returns null fallback)
    const rogueState = await h.ipcHandleHandlers.get('easyplay:get-update-state')({ sender: rogueWc });
    assert.equal(rogueState, null);
    const mainState = await h.ipcHandleHandlers.get('easyplay:get-update-state')({ sender: mainWc });
    assert.equal(mainState.current, '3.2.0');
    assert.equal(mainState.available, false);

    // Main sender CAN open a site window, and its webPreferences MUST enforce contextIsolation + sandbox
    h.ipcOnHandlers.get('easyplay:open-site')(
      { sender: mainWc },
      { url: 'https://stream.example.com/watch/1', title: 'Demo Movie' }
    );
    assert.equal(h.createdWindows.length, 2);
    const siteWin = h.createdWindows[1];
    const wp = siteWin.opts.webPreferences;
    assert.equal(wp.partition, SITE_PARTITION);
    assert.equal(wp.contextIsolation, true, 'Site window MUST enable contextIsolation: true');
    assert.equal(wp.sandbox, true, 'Site window MUST enable sandbox: true');
    assert.equal(wp.nodeIntegration, false, 'Site window MUST disable nodeIntegration');
    assert.ok(String(wp.preload).endsWith('site-preload.cjs'));
    assert.equal(wp.additionalArguments, undefined, 'Site window must not pass --ep-late via process.argv');
  } finally {
    h.cleanup();
  }
});

test('onSite IPC hardening rejects >262KB payloads, strips __proto__, blocks SSRF/unsafe URLs, and prevents clickChoiceMsg script breakout', () => {
  // 1. Direct sanitizer & JSON parser checks
  const hugePayload = { url: 'https://cdn.example.com/' + 'a'.repeat(MAX_SITE_IPC_BYTES + 10) };
  assert.equal(sanitizeSitePayload(hugePayload).ok, false);
  assert.equal(safeJsonParse('"' + 'x'.repeat(MAX_SITE_IPC_BYTES + 1) + '"').ok, false);

  const pollutedRaw = JSON.parse('{"url":"https://cdn.example.com/a.m3u8","__proto__":{"polluted":true},"constructor":{"prototype":{"pwned":1}},"nested":{"prototype":{"x":1},"ok":true}}');
  const cleaned = sanitizeSitePayload(pollutedRaw);
  assert.equal(cleaned.ok, true);
  assert.equal(({}).polluted, undefined);
  assert.equal(({}).pwned, undefined);
  assert.equal(Object.prototype.hasOwnProperty.call(cleaned.value, '__proto__'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(cleaned.value, 'constructor'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(cleaned.value.nested, 'prototype'), false);
  assert.equal(cleaned.value.nested.ok, true);

  // 2. clickChoiceMsg resists quote, template-literal, script-tag, and Unicode line-separator breakout
  const breakoutPayloads = [
    { k: "'; alert(1); //", label: "Server 1", kind: "s" },
    { k: '1:0', label: '</script><script>alert(1)</script>', kind: 's' },
    { k: '", "*"); alert(1); //', label: '` + alert(1) + `', kind: 'q' },
    { k: '1:1', label: 'bad\u2028alert(1)\u2029line', kind: 'a' },
    { k: { toString() { throw new Error('getter pwn'); } }, label: 'Safe', kind: 'evil' }
  ];

  for (const payload of breakoutPayloads) {
    const serialized = clickChoiceMsg(payload);
    assert.ok(!/[<>'`/\r\n\u2028\u2029]/.test(serialized), `clickChoiceMsg must escape dangerous chars: ${serialized}`);
    const parsed = JSON.parse(serialized);
    assert.equal(parsed.fp, 'click');
    assert.ok(['', 's', 'q', 'a'].includes(parsed.kind));

    // Evaluate inside isolated vm as postMessage(<serialized>, '*') and confirm zero arbitrary execution
    let posted = null;
    let alertCalled = false;
    vm.runInNewContext(`postMessage(${serialized}, '*')`, {
      postMessage(msg) { posted = msg; },
      alert() { alertCalled = true; }
    });
    assert.equal(alertCalled, false);
    assert.deepEqual({ ...posted }, parsed);
  }

  // 3. End-to-end onSite IPC checks on live mocked site window
  const h = loadMockedMain();
  try {
    h.mod.registerIpc();
    h.mod.createWindow();
    const mainWc = h.createdWindows[0].webContents;
    const siteWin = h.mod.openSiteWindow('https://stream.example.com/watch/1', { show: false, autoPlay: true });
    const siteWc = siteWin.webContents;

    // Oversized >262KB payloads dropped across all site channels
    h.ipcOnHandlers.get('ep:servers')({ sender: siteWc }, { json: '[' + ' '.repeat(MAX_SITE_IPC_BYTES + 100) + ']', gen: '1' });
    h.ipcOnHandlers.get('ep:stream')({ sender: siteWc }, { url: 'https://cdn.example.com/' + 'a'.repeat(MAX_SITE_IPC_BYTES + 10) });
    h.ipcOnHandlers.get('ep:subtitle')({ sender: siteWc }, { url: 'https://cdn.example.com/' + 'a'.repeat(MAX_SITE_IPC_BYTES + 10) });
    h.ipcOnHandlers.get('ep:videoPlaying')({ sender: siteWc }, { src: 'https://cdn.example.com/' + 'a'.repeat(MAX_SITE_IPC_BYTES + 10) });
    assert.equal(mainWc.sent.length, 0, 'Oversized onSite payloads must be silently dropped');

    // Non-http(s), loopback, and IMDS URLs rejected on ep:stream, ep:subtitle, ep:videoPlaying
    const evilUrls = [
      'javascript:alert(1)',
      'file:///etc/passwd',
      'data:text/plain,hi',
      'http://127.0.0.1:8085/api/settings',
      'http://169.254.169.254/latest/meta-data/',
      'http://[fe90::1]/secret',
      'http://[64:ff9b::169.254.169.254]/latest/meta-data/',
      'http://[::169.254.169.254]/latest/meta-data/'
    ];
    for (const bad of evilUrls) {
      assert.equal(isSafeHttpUrl(bad), false);
      h.ipcOnHandlers.get('ep:stream')({ sender: siteWc }, { url: bad, dash: false, pageUrl: bad });
      h.ipcOnHandlers.get('ep:subtitle')({ sender: siteWc }, { url: bad, label: 'EN' });
      h.ipcOnHandlers.get('ep:videoPlaying')({ sender: siteWc }, { src: bad, duration: 3600, width: 1920, resources: [bad] });
    }
    assert.equal(mainWc.sent.filter((m) => m.ch === 'easyplay:site-subtitles').length, 0);
    assert.equal(mainWc.sent.filter((m) => m.ch === 'easyplay:site-stream').length, 0);

    // __proto__ pollution + script-breakout inside ep:servers JSON stripped & safely serialized
    const hostileServersJson = JSON.stringify([
      JSON.parse('{"k":"1:0\\");alert(1);//","label":"</script>Server A","kind":"s","on":false,"__proto__":{"polluted":true},"evilProp":"dropme"}')
    ]);
    h.ipcOnHandlers.get('ep:servers')({ sender: siteWc }, { json: hostileServersJson, gen: '2' });
    assert.equal(({}).polluted, undefined, '__proto__ pollution must never affect Object.prototype');
    const srvEvent = mainWc.sent.find((m) => m.ch === 'easyplay:servers');
    assert.ok(srvEvent && Array.isArray(srvEvent.data) && srvEvent.data.length === 1);
    assert.deepEqual(Object.keys(srvEvent.data[0]).sort(), ['k', 'kind', 'label', 'on']);
    assert.equal(srvEvent.data[0].evilProp, undefined);

    // Auto-pick executeJavaScript call must contain zero unescaped breakout characters
    const clickCall = siteWc.execCalls.find((js) => js.startsWith('postMessage('));
    assert.ok(clickCall, 'Expected auto-pick postMessage call');
    assert.ok(!clickCall.includes('</script>'), 'Breakout closing script tag must be escaped');
    let pickedMsg = null;
    let pwned = false;
    vm.runInNewContext(clickCall, { postMessage(m) { pickedMsg = m; }, alert() { pwned = true; } });
    assert.equal(pwned, false);
    assert.equal(pickedMsg.fp, 'click');
    assert.equal(pickedMsg.kind, 's');
  } finally {
    h.cleanup();
  }
});

test('site-preload.cjs runs cleanly in a strict Node vm sandbox using contextBridge with zero Node/fs/process/ipcRenderer leaks', () => {
  const preloadPath = path.resolve(__dirname, '..', 'site-preload.cjs');
  const source = fs.readFileSync(preloadPath, 'utf8');

  // Static security invariants (strip comments before checking identifier references)
  const codeWithoutComments = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  assert.ok(/^\s*'use strict';/.test(source), "site-preload.cjs must start with 'use strict';");
  assert.equal(/\brequire\s*\(\s*['"](?:node:)?(?:fs|path|child_process|os)['"]\s*\)/.test(codeWithoutComments), false, 'site-preload.cjs must never require fs/path/child_process/os');
  assert.equal(/\beval\s*\(/.test(codeWithoutComments), false, 'site-preload.cjs must not use eval');
  assert.equal(/\bprocess\b/.test(codeWithoutComments), false, 'site-preload.cjs must not access process');
  assert.ok(codeWithoutComments.includes('contextBridge.exposeInMainWorld'), 'site-preload.cjs must use contextBridge.exposeInMainWorld');

  const ipcSent = [];
  const exposedKeys = [];
  const requiredModules = [];

  // Separate isolated preload world and untrusted page world (simulating contextIsolation: true, sandbox: true)
  const pageWorld = vm.createContext({});
  const mockElectron = {
    contextBridge: {
      exposeInMainWorld(key, api) {
        exposedKeys.push(key);
        // Simulate contextBridge cloning/freezing callable wrappers into page world without leaking preload globals
        const bridged = {};
        for (const [k, v] of Object.entries(api)) {
          if (typeof v === 'function') bridged[k] = (...args) => v(...args);
        }
        pageWorld[key] = Object.freeze(bridged);
      }
    },
    ipcRenderer: {
      send(ch, data) { ipcSent.push({ ch, data }); }
    }
  };

  const preloadSandbox = vm.createContext({
    require(modName) {
      requiredModules.push(modName);
      if (modName === 'electron') return mockElectron;
      throw new Error(`Sandboxed preload denied module: ${modName}`);
    }
  });

  vm.runInContext(source, preloadSandbox, { filename: 'site-preload.cjs' });

  assert.deepEqual(requiredModules, ['electron']);
  assert.deepEqual(exposedKeys, ['EasyPlay']);

  // Verify untrusted page code sees ONLY frozen EasyPlay and ZERO require/fs/process/ipcRenderer
  const audit = vm.runInContext(`(() => {
    'use strict';
    const leaks = {
      hasRequire: typeof require !== 'undefined',
      hasFs: typeof fs !== 'undefined',
      hasProcess: typeof process !== 'undefined',
      hasIpcRenderer: typeof ipcRenderer !== 'undefined',
      hasContextBridge: typeof contextBridge !== 'undefined',
      hasEasyPlay: typeof EasyPlay === 'object' && EasyPlay !== null,
      isFrozen: Object.isFrozen(EasyPlay),
      keys: Object.keys(EasyPlay).sort()
    };
    // Attempt prototype pollution & hostile toString coercion from untrusted page script
    Object.prototype.evilBridge = 'nope';
    EasyPlay.stream('https://cdn.example.com/master.m3u8', false, 'https://site.example.com/watch', '');
    EasyPlay.stream({ toString() { throw new Error('must not invoke page toString'); } }, 1, null, undefined);
    EasyPlay.servers('[{"k":"1:0","label":"S1","kind":"s","on":true}]', 7);
    EasyPlay.servers('x'.repeat(262145), 8); // >262KB must be dropped in preload
    EasyPlay.videoPlaying({ src: 'https://cdn.example.com/v.mp4', duration: 120, width: 1920, height: 1080, resources: ['https://cdn.example.com/a.m3u8', 123] });
    return leaks;
  })()`, pageWorld);

  assert.equal(audit.hasRequire, false);
  assert.equal(audit.hasFs, false);
  assert.equal(audit.hasProcess, false);
  assert.equal(audit.hasIpcRenderer, false);
  assert.equal(audit.hasContextBridge, false);
  assert.equal(audit.hasEasyPlay, true);
  assert.equal(audit.isFrozen, true);
  assert.deepEqual([...audit.keys], [
    'clicked', 'episodeFound', 'picked', 'scanDone', 'searched', 'servers', 'stream', 'subtitle', 'videoPlaying'
  ]);

  // Preload world Object.prototype was completely isolated from pageWorld prototype tampering
  assert.equal(vm.runInContext('({}).evilBridge', preloadSandbox), undefined);

  // Verify IPC messages forwarded cleanly and oversized servers dropped
  assert.equal(ipcSent.filter((m) => m.ch === 'ep:stream').length, 2);
  assert.equal(ipcSent[0].data.url, 'https://cdn.example.com/master.m3u8');
  assert.equal(ipcSent[1].data.url, '', 'Hostile object with throwing toString must coerce to empty string');
  assert.equal(ipcSent.filter((m) => m.ch === 'ep:servers').length, 1, 'Oversized >262KB servers payload must be dropped');
  const vp = ipcSent.find((m) => m.ch === 'ep:videoPlaying');
  assert.deepEqual([...vp.data.resources], ['https://cdn.example.com/a.m3u8']);
});

test('sanitizeDeepLink enforces easyplay:// allowlist and blocks credentials, traversal, dangerous schemes, and SSRF targets', () => {
  const valid = [
    'easyplay://movie/tt1375666',
    'easyplay://series/tt0903747?s=1&e=2',
    'easyplay://play?url=https%3A%2F%2Fcdn.example.com%2Fmaster.m3u8&title=Inception',
    'easyplay://search?q=Arrival',
    'easyplay://pair?url=http%3A%2F%2F192.168.1.50%3A8085'
  ];
  for (const link of valid) {
    assert.ok(sanitizeDeepLink(link).startsWith('easyplay://'), `Expected valid deep link: ${link}`);
  }

  const invalid = [
    '',
    null,
    'https://evil.com/play',
    'javascript:alert(1)',
    'easyplay://admin/drop-db',
    'easyplay://user:pass@play?url=https://cdn.example.com/v.m3u8',
    'easyplay://play/../../settings',
    'easyplay://play?url=javascript:alert(1)',
    'easyplay://play?url=data:text/html,<script>alert(1)</script>',
    'easyplay://play?url=file:///etc/passwd',
    'easyplay://play?url=vbscript:msgbox(1)',
    'easyplay://play?url=http%3A%2F%2F127.0.0.1%3A8085%2Fapi%2Fsettings',
    'easyplay://play?url=http%3A%2F%2F169.254.169.254%2Flatest%2Fmeta-data%2F',
    'easyplay://play?url=http%3A%2F%2F%5Bfe90%3A%3A1%5D%2Fsecret',
    'easyplay://play#javascript:alert(1)',
    'easyplay://play?q=ok\0evil',
    `easyplay://search?q=${'a'.repeat(520)}`,
    `easyplay://search?${'x=1&'.repeat(300)}`
  ];
  for (const link of invalid) {
    assert.equal(sanitizeDeepLink(link), '', `Expected invalid deep link to be rejected: ${JSON.stringify(link)}`);
  }

  // stremio:// & nuvio:// 1-click addon/plugin install links convert safely to easyplay://import?url=... and reject SSRF/credentials/traversal
  assert.equal(
    sanitizeDeepLink('stremio://torrentio.strem.fun/manifest.json'),
    'easyplay://import?url=https%3A%2F%2Ftorrentio.strem.fun%2Fmanifest.json'
  );
  assert.equal(
    sanitizeDeepLink('nuvio://raw.githubusercontent.com/org/nuvio-providers/main/manifest.json'),
    'easyplay://import?url=https%3A%2F%2Fraw.githubusercontent.com%2Forg%2Fnuvio-providers%2Fmain%2Fmanifest.json'
  );
  for (const badStremio of [
    'stremio://127.0.0.1:8085/manifest.json',
    'stremio://169.254.169.254/latest/meta-data/',
    'stremio://user:pass@addon.example.com/manifest.json',
    'stremio://addon.example.com/../../etc/passwd',
    'stremio://',
    'nuvio://127.0.0.1/manifest.json',
    'nuvio://'
  ]) {
    assert.equal(sanitizeDeepLink(badStremio), '', `Expected invalid stremio link rejected: ${badStremio}`);
  }
});

test('perf & headless helpers: cached tab origin prevents Referer prefix leak, async players/window state use fs.promises, and EASYPLAY_DISABLE_TRAY=1 works everywhere', async () => {
  // 1. EASYPLAY_DISABLE_TRAY=1 / true disables tray across all OSes
  for (const plat of ['linux', 'win32', 'darwin']) {
    assert.equal(canCreateTray(plat, { DISPLAY: ':0', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/tmp/bus', EASYPLAY_DISABLE_TRAY: '1' }), false);
    assert.equal(canCreateTray(plat, { DISPLAY: ':0', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/tmp/bus', EASYPLAY_DISABLE_TRAY: 'true' }), false);
  }

  // 2. setTabPageUrl caches ownerHost/ownerOrigin and onBeforeSendHeaders prevents Referer prefix leakage
  const tab = {};
  setTabPageUrl(tab, 'https://www.StreamSite.example/watch/123');
  assert.equal(tab.ownerHost, 'streamsite.example');
  assert.equal(tab.ownerOrigin, 'https://www.streamsite.example');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ep-perf-'));
  const h = loadMockedMain({ userDataDir: tmpDir });
  try {
    h.mod.attachSessionHandlers(h.sitePartitionSession);
    const siteWin = h.mod.openSiteWindow('https://stream.example.com/watch/1', { show: false });
    const wcId = siteWin.webContents.id;

    let sameOriginHeaders = null;
    h.sitePartitionSession.beforeSendHandler(
      { webContentsId: wcId, url: 'https://stream.example.com/api/source', requestHeaders: {} },
      (r) => { sameOriginHeaders = r.requestHeaders; }
    );
    assert.equal(sameOriginHeaders.Referer, 'https://stream.example.com/');

    // Prefix lookalike MUST NOT receive Referer header!
    let lookalikeHeaders = null;
    h.sitePartitionSession.beforeSendHandler(
      { webContentsId: wcId, url: 'https://stream.example.com.evil.com/steal', requestHeaders: {} },
      (r) => { lookalikeHeaders = r.requestHeaders; }
    );
    assert.equal(lookalikeHeaders.Referer, undefined);

    // onBeforeRequest parses details.url only ONCE per subresource request (no redundant new URL() calls)
    const OrigURL = global.URL;
    let urlParseCount = 0;
    global.URL = function CountingURL(...args) {
      urlParseCount += 1;
      return new OrigURL(...args);
    };
    try {
      let reqResult = null;
      h.sitePartitionSession.beforeReqHandler(
        { webContentsId: wcId, url: 'https://cdn.example.com/segment-01.ts', resourceType: 'xhr' },
        (r) => { reqResult = r; }
      );
      assert.deepEqual(reqResult, { cancel: false });
      assert.equal(urlParseCount, 1, `Expected single URL parse in onBeforeRequest, got ${urlParseCount}`);
    } finally {
      global.URL = OrigURL;
    }

    // 3. detectExternalPlayers is async (returns a Promise)
    const playersPromise = detectExternalPlayers({ forceRefresh: true });
    assert.equal(typeof playersPromise.then, 'function', 'detectExternalPlayers must be async');
    const players = await playersPromise;
    assert.ok(Array.isArray(players));

    // 4. saveWindowStateNow writes asynchronously via fs.promises
    const savePromise = h.mod.saveWindowStateNow(siteWin);
    assert.equal(typeof savePromise.then, 'function', 'saveWindowStateNow must return a Promise');
    await savePromise;
    const saved = JSON.parse(fs.readFileSync(path.join(tmpDir, 'window-state.json'), 'utf8'));
    assert.equal(saved.width, 1240);
    assert.equal(saved.height, 820);
    assert.equal(saved.maximized, false);

    // Fullscreen window preserves normal bounds instead of overwriting with full-screen monitor dimensions
    siteWin.setFullScreen(true);
    siteWin.getBounds = () => ({ x: 0, y: 0, width: 3840, height: 2160 });
    siteWin.getNormalBounds = () => ({ x: 100, y: 80, width: 1240, height: 820 });
    await h.mod.saveWindowStateNow(siteWin);
    const savedFs = JSON.parse(fs.readFileSync(path.join(tmpDir, 'window-state.json'), 'utf8'));
    assert.equal(savedFs.width, 1240);
    assert.equal(savedFs.height, 820);
    siteWin.setFullScreen(false);
  } finally {
    h.cleanup();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('after-pack.cjs prunes foreign-arch native addons and desktop packaging/entitlements metadata is production-ready', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ep-afterpack-'));
  try {
    // 1. Windows/Linux layout: resources/server/native/
    const linuxOut = path.join(tmpRoot, 'linux-unpacked');
    const linuxNative = path.join(linuxOut, 'resources', 'server', 'native');
    fs.mkdirSync(linuxNative, { recursive: true });
    for (const f of [
      'easyplay-native.linux-x64.node',
      'easyplay-native.linux-arm64.node',
      'easyplay-native.darwin-arm64.node',
      'easyplay-native.win32-x64.node',
      'README.txt'
    ]) {
      fs.writeFileSync(path.join(linuxNative, f), 'stub');
    }
    const linuxRes = await afterPack({ appOutDir: linuxOut, electronPlatformName: 'linux', arch: 1 /* x64 */ });
    assert.deepEqual(linuxRes.kept, ['easyplay-native.linux-x64.node']);
    assert.equal(linuxRes.removed.length, 3);
    assert.deepEqual(fs.readdirSync(linuxNative).sort(), ['README.txt', 'easyplay-native.linux-x64.node']);

    // 2. macOS arm64 layout: easyPLAY.app/Contents/Resources/server/native/
    const macArmOut = path.join(tmpRoot, 'mac-arm64');
    const macArmNative = path.join(macArmOut, 'easyPLAY.app', 'Contents', 'Resources', 'server', 'native');
    fs.mkdirSync(macArmNative, { recursive: true });
    fs.writeFileSync(path.join(macArmNative, 'easyplay-native.darwin-arm64.node'), 'arm64');
    fs.writeFileSync(path.join(macArmNative, 'easyplay-native.darwin-x64.node'), 'x64');
    const macArmRes = await afterPack({
      appOutDir: macArmOut,
      electronPlatformName: 'darwin',
      arch: 3 /* arm64 */,
      packager: { appInfo: { productFilename: 'easyPLAY' } }
    });
    assert.deepEqual(macArmRes.kept, ['easyplay-native.darwin-arm64.node']);
    assert.deepEqual(macArmRes.removed, ['easyplay-native.darwin-x64.node']);
    assert.deepEqual(fs.readdirSync(macArmNative), ['easyplay-native.darwin-arm64.node']);

    // 3. macOS universal keeps both darwin-arm64 & darwin-x64, removes non-darwin
    const macUniOut = path.join(tmpRoot, 'mac-universal');
    const macUniNative = path.join(macUniOut, 'easyPLAY.app', 'Contents', 'Resources', 'server', 'native');
    fs.mkdirSync(macUniNative, { recursive: true });
    fs.writeFileSync(path.join(macUniNative, 'easyplay-native.darwin-arm64.node'), 'arm64');
    fs.writeFileSync(path.join(macUniNative, 'easyplay-native.darwin-x64.node'), 'x64');
    fs.writeFileSync(path.join(macUniNative, 'easyplay-native.linux-x64.node'), 'linux');
    await afterPack({ appOutDir: macUniOut, electronPlatformName: 'darwin', arch: 4 /* universal */ });
    assert.deepEqual(fs.readdirSync(macUniNative).sort(), [
      'easyplay-native.darwin-arm64.node',
      'easyplay-native.darwin-x64.node'
    ]);

    // 4. Missing native dir exits cleanly
    const emptyRes = await afterPack({ appOutDir: path.join(tmpRoot, 'nonexistent'), electronPlatformName: 'win32', arch: 1 });
    assert.deepEqual(emptyRes, { kept: [], removed: [] });
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  // 5. Verify packages/desktop/package.json & build/entitlements.mac.plist (electron-builder v27 schema)
  const pkg = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', 'package.json'), 'utf8'));
  assert.equal(pkg.devDependencies['app-builder-bin'], '5.0.0-alpha.10');
  assert.equal(pkg.license, 'MIT');
  assert.ok(pkg.repository && pkg.repository.url);
  assert.ok(pkg.bugs && pkg.bugs.url);
  assert.equal(pkg.engines.node, '>=18');
  // @easyplay/ui is bundled into resources/ui via extraResources and must NOT be in desktop dependencies
  assert.equal(Object.prototype.hasOwnProperty.call(pkg.dependencies, '@easyplay/ui'), false);
  assert.equal(pkg.build.productName, 'easyPLAY');
  assert.equal(pkg.build.afterPack, './after-pack.cjs');
  assert.equal(pkg.build.artifactName, 'easyPLAY-${version}-${os}-${arch}.${ext}');
  assert.equal(pkg.build.win.artifactName, 'easyPLAY-${version}-${os}-${arch}.${ext}');
  assert.equal(pkg.build.mac.artifactName, 'easyPLAY-${version}-${os}-${arch}.${ext}');
  assert.equal(pkg.build.linux.artifactName, 'easyPLAY-${version}-${os}-${arch}.${ext}');

  // v27 fileOptions layout (no deprecated flat files/extraResources keys)
  assert.equal(pkg.build.files, undefined, 'flat build.files should be under build.fileOptions.files');
  assert.equal(pkg.build.extraResources, undefined, 'flat build.extraResources should be under build.fileOptions.extraResources');
  const buildFiles = pkg.build.fileOptions.files;
  const extraResources = pkg.build.fileOptions.extraResources;
  assert.ok(!buildFiles.some((f) => /terabox/i.test(f)), 'TeraBox filter must be removed');
  assert.ok(buildFiles.some((f) => f.includes('!test')), 'fileOptions.files must exclude test/**');
  assert.ok(buildFiles.includes('!node_modules/@easyplay/server/{src,dist/test}{,/**}'), 'must exclude server src & tests from app.asar');
  assert.ok(buildFiles.includes('!node_modules/@easyplay/core/{src,dist/test}{,/**}'), 'must exclude core src & tests from app.asar');
  for (const res of extraResources) {
    assert.ok(Array.isArray(res.filter) && res.filter.includes('!test/**'), `extraResources (${res.from}) must exclude !test/**`);
  }
  assert.ok(
    extraResources.some((r) => r.from === '../server/dist/native' && r.to === 'server/native'),
    'extraResources must stage ../server/dist/native -> server/native for dlopen'
  );
  assert.ok(
    extraResources.some((r) => r.from === '../server/assets' && r.to === 'server/assets'),
    'extraResources must stage ../server/assets -> server/assets'
  );
  assert.equal(
    extraResources.some((r) => r.from === '../server/dist'),
    false,
    'extraResources must not duplicate ../server/dist outside app.asar'
  );

  // macOS targets include both dmg and zip for arm64 + x64 (required for electron-updater Squirrel.Mac)
  const macTargets = new Map(pkg.build.mac.target.map((t) => [t.target, t.arch]));
  assert.deepEqual(macTargets.get('dmg'), ['arm64', 'x64']);
  assert.deepEqual(macTargets.get('zip'), ['arm64', 'x64']);

  // v27 mac.sign schema (removed v26 root signing keys must be absent)
  assert.equal(pkg.build.mac.hardenedRuntime, undefined);
  assert.equal(pkg.build.mac.gatekeeperAssess, undefined);
  assert.equal(pkg.build.mac.entitlements, undefined);
  assert.equal(pkg.build.mac.entitlementsInherit, undefined);
  assert.equal(pkg.build.mac.sign.hardenedRuntime, true);
  assert.equal(pkg.build.mac.sign.entitlements, 'build/entitlements.mac.plist');
  assert.equal(pkg.build.mac.sign.entitlementsInherit, 'build/entitlements.mac.inherit.plist');

  const plist = fs.readFileSync(path.resolve(__dirname, '..', 'build', 'entitlements.mac.plist'), 'utf8');
  for (const key of [
    'com.apple.security.cs.allow-jit',
    'com.apple.security.cs.allow-unsigned-executable-memory',
    'com.apple.security.cs.disable-library-validation',
    'com.apple.security.device.camera',
    'com.apple.security.device.audio-input'
  ]) {
    assert.ok(plist.includes(`<key>${key}</key>`), `entitlements.mac.plist missing ${key}`);
  }
  const inheritPlist = fs.readFileSync(path.resolve(__dirname, '..', 'build', 'entitlements.mac.inherit.plist'), 'utf8');
  assert.ok(inheritPlist.includes('<key>com.apple.security.cs.allow-jit</key>'));
  assert.equal(inheritPlist.includes('com.apple.security.device.camera'), false);
  assert.equal(inheritPlist.includes('com.apple.security.device.audio-input'), false);
  assert.equal(inheritPlist.includes('com.apple.security.cs.disable-library-validation'), false);
  assert.ok(pkg.build.mac.extendInfo && pkg.build.mac.extendInfo.NSCameraUsageDescription, 'package.json missing build.mac.extendInfo.NSCameraUsageDescription');
  assert.ok(pkg.build.mac.extendInfo && pkg.build.mac.extendInfo.NSMicrophoneUsageDescription, 'package.json missing build.mac.extendInfo.NSMicrophoneUsageDescription');
  assert.ok(pkg.build.mac.extendInfo && pkg.build.mac.extendInfo.NSLocalNetworkUsageDescription, 'package.json missing build.mac.extendInfo.NSLocalNetworkUsageDescription');
  assert.ok(pkg.build.mac.extendInfo && pkg.build.mac.extendInfo.NSScreenCaptureUsageDescription, 'package.json missing build.mac.extendInfo.NSScreenCaptureUsageDescription');
});

test('electron-builder v27 validateConfiguration passes with 0 errors on packages/desktop/package.json', async () => {
  const { getConfig, validateConfiguration } = await import('app-builder-lib/internal');
  const desktopDir = path.resolve(__dirname, '..');
  const cfg = await getConfig(desktopDir, null, null);
  await assert.doesNotReject(() => validateConfiguration(cfg, { isEnabled: false, add() {} }));

  // Ad-hoc macOS override used by release workflow when CSC_LINK is unset must also validate cleanly
  const adHocCfg = await getConfig(desktopDir, null, { mac: { sign: { identity: '-' }, notarize: false } });
  await assert.doesNotReject(() => validateConfiguration(adHocCfg, { isEnabled: false, add() {} }));
  assert.equal(adHocCfg.mac.sign.identity, '-');
  assert.equal(adHocCfg.mac.notarize, false);
});

test('easyplay:update-install calls checkForUpdates before downloadUpdate and easyplay:update-check respects isUpdateAvailable/semver', async () => {
  const callOrder = [];
  let checkResult = { isUpdateAvailable: true, updateInfo: { version: '3.3.0' } };
  const updaterListeners = new Map();
  const mockUpdater = {
    autoUpdater: {
      autoDownload: true,
      autoInstallOnAppQuit: false,
      on(ev, fn) {
        updaterListeners.set(ev, fn);
      },
      async checkForUpdates() {
        callOrder.push('checkForUpdates');
        return checkResult;
      },
      async downloadUpdate() {
        callOrder.push('downloadUpdate');
      },
      quitAndInstall(isSilent, isForceRunAfter) {
        callOrder.push(`quitAndInstall:${isSilent}:${isForceRunAfter}`);
      }
    }
  };

  const h = loadMockedMain({ mockUpdater });
  try {
    h.mod.registerIpc();
    h.mod.createWindow();
    const mainWc = h.createdWindows[0].webContents;
    const rogueWc = { id: 999999, isDestroyed: () => false };
    const getUpdateState = h.ipcHandleHandlers.get('easyplay:get-update-state');
    const updateCheck = h.ipcHandleHandlers.get('easyplay:update-check');
    const updateInstall = h.ipcHandleHandlers.get('easyplay:update-install');

    assert.equal(await getUpdateState({ sender: rogueWc }), null);

    // 1. easyplay:update-check respects explicit boolean isUpdateAvailable=false even if version differs
    checkResult = { isUpdateAvailable: false, updateInfo: { version: '3.1.0' } };
    const chkDown = await updateCheck({ sender: mainWc });
    assert.deepEqual(chkDown, { ok: true, available: false, version: '3.1.0' });

    // 2. easyplay:update-check falls back to semver comparison when isUpdateAvailable is omitted
    checkResult = { updateInfo: { version: '3.1.9' } };
    assert.deepEqual(await updateCheck({ sender: mainWc }), { ok: true, available: false, version: '3.1.9' });
    checkResult = { updateInfo: { version: '3.2.0' } };
    assert.deepEqual(await updateCheck({ sender: mainWc }), { ok: true, available: false, version: '3.2.0' });
    checkResult = { updateInfo: { version: '3.2.1' } };
    assert.deepEqual(await updateCheck({ sender: mainWc }), { ok: true, available: true, version: '3.2.1' });

    // 3. easyplay:update-install refuses to call downloadUpdate when no update is available
    callOrder.length = 0;
    checkResult = { isUpdateAvailable: false, updateInfo: { version: '3.2.0' } };
    const noUpd = await updateInstall({ sender: mainWc });
    assert.equal(noUpd.ok, false);
    assert.deepEqual(callOrder, ['checkForUpdates']);

    // 4. easyplay:update-install calls checkForUpdates BEFORE downloadUpdate and quitAndInstall
    callOrder.length = 0;
    checkResult = { isUpdateAvailable: true, updateInfo: { version: '3.3.0' } };
    const okUpd = await updateInstall({ sender: mainWc });
    assert.deepEqual(okUpd, { ok: true, version: '3.3.0' });
    assert.deepEqual(callOrder, ['checkForUpdates', 'downloadUpdate', 'quitAndInstall:false:true']);

    // 4b. update-available updates easyplay:get-update-state and notifies mainWc
    const onAvailable = updaterListeners.get('update-available');
    assert.equal(typeof onAvailable, 'function');
    mainWc.sent.length = 0;
    onAvailable({ version: '3.4.0' });
    const stateAvail = await getUpdateState({ sender: mainWc });
    assert.equal(stateAvail.available, true);
    assert.equal(stateAvail.current, '3.2.0');
    assert.equal(stateAvail.version, '3.4.0');
    assert.equal(stateAvail.downloaded, false);
    assert.equal(stateAvail.url, 'https://github.com/mjyoke1111/EasyPlay/releases/tag/v3.4.0');
    const availMsg = mainWc.sent.find((m) => m.ch === 'easyplay:update-available');
    assert.ok(availMsg, 'Expected easyplay:update-available sent to renderer');
    assert.equal(availMsg.data.available, true);
    assert.equal(availMsg.data.version, '3.4.0');
    assert.equal(availMsg.data.url, 'https://github.com/mjyoke1111/EasyPlay/releases/tag/v3.4.0');

    // 5. Once update-downloaded fires, easyplay:get-update-state & easyplay:update-install reflect downloaded=true
    const onDownloaded = updaterListeners.get('update-downloaded');
    assert.equal(typeof onDownloaded, 'function');
    mainWc.sent.length = 0;
    onDownloaded({ version: '3.4.0' });
    const stateDownloaded = await getUpdateState({ sender: mainWc });
    assert.equal(stateDownloaded.available, true);
    assert.equal(stateDownloaded.current, '3.2.0');
    assert.equal(stateDownloaded.version, '3.4.0');
    assert.equal(stateDownloaded.downloaded, true);
    assert.equal(stateDownloaded.downloadedVersion, '3.4.0');
    assert.equal(stateDownloaded.downloadPercent, 100);
    const dlMsg = mainWc.sent.find((m) => m.ch === 'easyplay:update-downloaded');
    assert.ok(dlMsg, 'Expected easyplay:update-downloaded sent to renderer');
    assert.equal(dlMsg.data.downloaded, true);
    assert.equal(dlMsg.data.downloadedVersion, '3.4.0');
    assert.equal(dlMsg.data.downloadPercent, 100);
    callOrder.length = 0;
    const fastRestart = await updateInstall({ sender: mainWc });
    assert.deepEqual(fastRestart, { ok: true, version: '3.4.0' });
    assert.deepEqual(callOrder, ['quitAndInstall:false:true']);

    // Direct semver helper checks
    assert.equal(compareSemver('3.2.1', '3.2.0'), 1);
    assert.equal(compareSemver('3.2.0', '3.2.1'), -1);
    assert.equal(compareSemver('3.2.0', '3.2.0-beta.1'), 1);
    assert.deepEqual(resolveUpdateAvailability({ isUpdateAvailable: false, updateInfo: { version: '9.0.0' } }, '3.2.0'), {
      available: false,
      version: '9.0.0'
    });
  } finally {
    h.cleanup();
  }
});

test('runtime reliability: IINA headers & GUI binary guard, POSIX X_OK, smokeReport guard, startDesktopRace ctx guard, and render-process-gone recovery', async () => {
  // 1. IINA forwards Origin/Cookie via --mpv-http-header-fields-add for iina-cli, but omits --mpv-* for raw GUI binary
  const iinaCli = buildExternalPlayerCommand({
    url: 'https://cdn.example.com/live.m3u8',
    playerId: 'iina',
    bin: '/Applications/IINA.app/Contents/MacOS/iina-cli',
    headers: { Origin: 'https://watch.example.com', Cookie: 'sid=42,pref=hd' }
  });
  assert.equal(iinaCli.ok, true);
  assert.ok(iinaCli.args.includes('--mpv-http-header-fields-add=Origin: https://watch.example.com'));
  assert.ok(iinaCli.args.includes('--mpv-http-header-fields-add=Cookie: sid=42,pref=hd'));
  assert.equal(iinaCli.args[iinaCli.args.length - 2], '--');

  const iinaGui = buildExternalPlayerCommand({
    url: 'https://cdn.example.com/live.m3u8',
    playerId: 'iina',
    bin: '/Applications/IINA.app/Contents/MacOS/IINA',
    headers: { Origin: 'https://watch.example.com', Cookie: 'sid=42' }
  });
  assert.equal(iinaGui.ok, true);
  assert.deepEqual(iinaGui.args, ['https://cdn.example.com/live.m3u8']);

  // 2. isRegularFile verifies POSIX X_OK on non-Windows
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ep-rel-'));
  try {
    const nonExec = path.join(tmpDir, 'not-exec');
    const execFile = path.join(tmpDir, 'is-exec');
    fs.writeFileSync(nonExec, '#!/bin/sh\n', { mode: 0o644 });
    fs.writeFileSync(execFile, '#!/bin/sh\n', { mode: 0o755 });
    if (process.platform !== 'win32') {
      assert.equal(await isRegularFile(nonExec), false, 'non-executable file must be rejected on POSIX');
      assert.equal(await isRegularFile(execFile), true, 'executable file must be accepted on POSIX');
    }

    // 3. smokeReport never writes smoke.log unless EASYPLAY_SMOKE or --smoke is active
    const smokeFile = path.join(tmpDir, 'smoke.log');
    assert.equal(isSmokeMode({}, ['node', 'main.cjs']), false);
    assert.equal(isSmokeMode({ EASYPLAY_SMOKE: '1' }, ['node', 'main.cjs']), true);
    assert.equal(isSmokeMode({}, ['node', 'main.cjs', '--smoke']), true);
    smokeReport('should-not-write', { env: { EASYPLAY_SMOKE_FILE: smokeFile }, argv: ['node', 'main.cjs'] });
    assert.equal(fs.existsSync(smokeFile), false);
    smokeReport('should-write', { env: { EASYPLAY_SMOKE_FILE: smokeFile }, argv: ['node', 'main.cjs', '--smoke'] });
    assert.equal(fs.existsSync(smokeFile), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // 4. startDesktopRace guards missing handle?.ctx cleanly and render-process-gone reloads once then dialogs on repeat crash
  const prevCi = process.env.CI;
  const prevHeadless = process.env.EASYPLAY_HEADLESS;
  const prevSmoke = process.env.EASYPLAY_SMOKE;
  delete process.env.CI;
  delete process.env.EASYPLAY_HEADLESS;
  delete process.env.EASYPLAY_SMOKE;
  const h = loadMockedMain();
  try {
    const raceEntry = h.mod.startDesktopRace({ sites: [{ url: 'https://stream.example.com/watch/1', host: 'stream.example.com' }] });
    const raceOut = await raceEntry.promise;
    assert.equal(raceOut.ok, false);

    h.mod.createWindow();
    const mainWin = h.createdWindows[0];
    mainWin.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
    assert.equal(mainWin.reloadCount, 1, 'First renderer crash must reload main window once');
    assert.equal(h.errorBoxCalls.length, 0);

    // Second crash within 60s must NOT infinite-reload; shows error box instead
    mainWin.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
    assert.equal(mainWin.reloadCount, 1, 'Repeated renderer crash must not trigger infinite reload loop');
    assert.equal(h.errorBoxCalls.length, 1);
  } finally {
    h.cleanup();
    if (prevCi !== undefined) process.env.CI = prevCi;
    if (prevHeadless !== undefined) process.env.EASYPLAY_HEADLESS = prevHeadless;
    if (prevSmoke !== undefined) process.env.EASYPLAY_SMOKE = prevSmoke;
  }
});

test('attachMainSessionHandlers wires setDisplayMediaRequestHandler safely and handles darwin askForMediaAccess', async () => {
  const origin = 'http://127.0.0.1:8093';
  let reqHandler = null;
  let displayHandler = null;
  const getSourcesCalls = [];
  let sourcesToReturn = [
    { id: 'window:10:0', name: 'Other Window' },
    { id: 'screen:0:0', name: 'Entire Screen' }
  ];
  let shouldThrowGetSources = false;

  const fakeSession = {
    setPermissionRequestHandler(fn) { reqHandler = fn; },
    setPermissionCheckHandler() {},
    setDisplayMediaRequestHandler(fn) { displayHandler = fn; },
    webRequest: { onHeadersReceived() {} }
  };

  const mediaCalls = [];
  let rejectCamera = false;
  const mockDesktopCapturer = {
    async getSources(opts) {
      getSourcesCalls.push(opts);
      if (shouldThrowGetSources) throw new Error('capturer unavailable');
      return sourcesToReturn;
    }
  };
  const mockSystemPreferences = {
    async askForMediaAccess(kind) {
      mediaCalls.push(kind);
      if (kind === 'camera' && rejectCamera) throw new Error('tcc rejected');
      return true;
    }
  };

  attachMainSessionHandlers(fakeSession, origin, {
    desktopCapturer: mockDesktopCapturer,
    systemPreferences: mockSystemPreferences
  });

  assert.equal(typeof reqHandler, 'function');
  assert.equal(typeof displayHandler, 'function');

  const askDisplay = (frameUrl) => new Promise((resolve) => {
    displayHandler({ frame: frameUrl === undefined ? undefined : { url: frameUrl } }, (res) => resolve(res));
  });

  // 1. Same-origin frame prefers screen source over window source
  const sameOriginRes = await askDisplay(`${origin}/watch`);
  assert.deepEqual(sameOriginRes, { video: { id: 'screen:0:0', name: 'Entire Screen' } });
  assert.deepEqual(getSourcesCalls[0], { types: ['screen', 'window'], thumbnailSize: { width: 0, height: 0 } });

  // 2. Falls back to sources[0] when only window sources are present, and {} when empty
  sourcesToReturn = [{ id: 'window:42:0', name: 'Only Window' }];
  assert.deepEqual(await askDisplay(`${origin}/party`), { video: { id: 'window:42:0', name: 'Only Window' } });
  sourcesToReturn = [];
  assert.deepEqual(await askDisplay(`${origin}/party`), {});

  // 3. Foreign origins, prefix bypasses, userinfo bypasses, missing frame URL -> {} without invoking getSources
  const prevCallCount = getSourcesCalls.length;
  for (const badUrl of [
    undefined,
    '',
    'about:blank',
    'https://evil.com/',
    'http://127.0.0.1:80931/',
    'http://127.0.0.1:8093@evil.com/'
  ]) {
    assert.deepEqual(await askDisplay(badUrl), {}, `Expected empty display response for ${String(badUrl)}`);
  }
  assert.equal(getSourcesCalls.length, prevCallCount);

  // 4. Error from desktopCapturer.getSources resolves safely with {}
  shouldThrowGetSources = true;
  assert.deepEqual(await askDisplay(`${origin}/watch`), {});
  shouldThrowGetSources = false;

  // 5. Missing desktopCapturer resolves safely with {}
  let noCapturerHandler = null;
  attachMainSessionHandlers({
    setPermissionRequestHandler() {},
    setPermissionCheckHandler() {},
    setDisplayMediaRequestHandler(fn) { noCapturerHandler = fn; },
    webRequest: { onHeadersReceived() {} }
  }, origin);
  const noCapturerRes = await new Promise((resolve) => {
    noCapturerHandler({ frame: { url: `${origin}/watch` } }, (res) => resolve(res));
  });
  assert.deepEqual(noCapturerRes, {});

  // 6. On darwin, permission === 'media' awaits systemPreferences.askForMediaAccess cleanly per mediaTypes
  const origPlatform = process.platform;
  Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
  try {
    const askPermAsync = (perm, url, mediaTypes) => new Promise((resolve) => {
      reqHandler({ getURL: () => url }, perm, (ok) => resolve(ok), {
        requestingUrl: url,
        ...(mediaTypes ? { mediaTypes } : {})
      });
    });

    mediaCalls.length = 0;
    assert.equal(await askPermAsync('media', `${origin}/party`, ['audio']), true);
    assert.deepEqual(mediaCalls, ['microphone']);

    mediaCalls.length = 0;
    assert.equal(await askPermAsync('media', `${origin}/party`, ['video']), true);
    assert.deepEqual(mediaCalls, ['camera']);

    mediaCalls.length = 0;
    rejectCamera = true;
    assert.equal(await askPermAsync('media', `${origin}/party`), true);
    assert.deepEqual(mediaCalls.sort(), ['camera', 'microphone']);

    mediaCalls.length = 0;
    assert.equal(await askPermAsync('media', 'https://evil.com/party'), false);
    assert.deepEqual(mediaCalls, []);
  } finally {
    Object.defineProperty(process, 'platform', { value: origPlatform, configurable: true });
  }
});

test('preload.cjs exposes onUpdateAvailable and onUpdateDownloaded with initial state hydration and unsubscribe', async () => {
  const preloadPath = path.resolve(__dirname, '..', 'preload.cjs');
  const prevCache = require.cache[preloadPath];
  const origLoad = Module._load;

  const exposed = {};
  const ipcListeners = new Map();
  let updateStateReply = null;

  const mockElectron = {
    contextBridge: {
      exposeInMainWorld(name, api) {
        exposed[name] = api;
      }
    },
    ipcRenderer: {
      on(ch, fn) {
        const arr = ipcListeners.get(ch) ?? [];
        arr.push(fn);
        ipcListeners.set(ch, arr);
      },
      send() {},
      async invoke(ch) {
        if (ch === 'easyplay:get-update-state') return updateStateReply;
        return null;
      }
    },
    webUtils: {
      getPathForFile: () => ''
    }
  };

  const emitIpc = (ch, payload) => {
    for (const fn of ipcListeners.get(ch) ?? []) fn({}, payload);
  };
  const flushMicrotasks = () => new Promise((resolve) => setImmediate(resolve));

  delete require.cache[preloadPath];
  Module._load = function (request, parent, isMain) {
    if (request === 'electron') return mockElectron;
    return origLoad.call(this, request, parent, isMain);
  };

  try {
    require(preloadPath);
    assert.equal(typeof exposed.easyplay?.onUpdateAvailable, 'function');
    assert.equal(typeof exposed.easyplay?.onUpdateDownloaded, 'function');

    // 1. onUpdateAvailable emits hydrated state when available=true, emits live pushes, and honors unsubscribe
    const availEvents = [];
    updateStateReply = { available: true, version: '3.9.0', downloaded: false };
    const unsubAvail = exposed.easyplay.onUpdateAvailable((s) => availEvents.push(s));
    await flushMicrotasks();
    assert.deepEqual(availEvents, [{ available: true, version: '3.9.0', downloaded: false }]);

    emitIpc('easyplay:update-available', { available: true, version: '3.9.1', downloaded: false });
    assert.equal(availEvents.length, 2);
    assert.equal(availEvents[1].version, '3.9.1');

    unsubAvail();
    emitIpc('easyplay:update-available', { available: true, version: '3.9.2', downloaded: false });
    assert.equal(availEvents.length, 2);

    // 2. onUpdateDownloaded ignores non-downloaded initial state, emits when downloaded=true, and honors unsubscribe
    const dlEvents = [];
    updateStateReply = { available: true, version: '3.9.0', downloaded: false };
    const unsubDl1 = exposed.easyplay.onUpdateDownloaded((s) => dlEvents.push(s));
    await flushMicrotasks();
    assert.equal(dlEvents.length, 0);
    unsubDl1();

    updateStateReply = { available: true, version: '3.9.0', downloaded: true, downloadedVersion: '3.9.0' };
    const unsubDl2 = exposed.easyplay.onUpdateDownloaded((s) => dlEvents.push(s));
    await flushMicrotasks();
    assert.deepEqual(dlEvents, [{ available: true, version: '3.9.0', downloaded: true, downloadedVersion: '3.9.0' }]);

    emitIpc('easyplay:update-downloaded', { available: true, version: '3.9.1', downloaded: true, downloadedVersion: '3.9.1' });
    assert.equal(dlEvents.length, 2);
    assert.equal(dlEvents[1].downloadedVersion, '3.9.1');

    unsubDl2();
    emitIpc('easyplay:update-downloaded', { available: true, version: '3.9.2', downloaded: true, downloadedVersion: '3.9.2' });
    assert.equal(dlEvents.length, 2);
  } finally {
    Module._load = origLoad;
    delete require.cache[preloadPath];
    if (prevCache) require.cache[preloadPath] = prevCache;
  }
});
