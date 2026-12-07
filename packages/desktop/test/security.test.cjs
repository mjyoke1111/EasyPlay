'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const Module = require('node:module');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  isLoopbackOrMetadataHost,
  isBlockedSiteRequestUrl,
  normalizeLocalFilePaths,
  buildExternalPlayerCommand,
  canCreateTray,
  attachSessionHandlers,
  createPowerSaveController
} = require('../main.cjs');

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
  const mpvHdr = mpv.args.find((a) => a.startsWith('--http-header-fields='));
  assert.ok(mpvHdr && mpvHdr.includes('Origin: https://site.example.com') && !mpvHdr.includes(',Bad'));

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
  const mpvHdr = mpv.args.find((a) => a.startsWith('--http-header-fields='));
  assert.equal(mpvHdr, '--http-header-fields=Origin: https://watch.example.com,Cookie: a=1b=2');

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
