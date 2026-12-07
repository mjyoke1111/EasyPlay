'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');

test('preload.cjs exposes all v3.0.0 desktop bridge contracts and forwards drag-and-drop paths via webUtils', async () => {
  const exposed = {};
  const ipcSent = [];
  const ipcInvoked = [];
  const ipcListeners = new Map();
  const winListeners = new Map();

  const mockElectron = {
    contextBridge: {
      exposeInMainWorld(key, api) { exposed[key] = api; }
    },
    ipcRenderer: {
      on(ch, fn) { ipcListeners.set(ch, fn); },
      send(ch, arg) { ipcSent.push({ ch, arg }); },
      invoke(ch, arg) {
        ipcInvoked.push({ ch, arg });
        if (ch === 'easyplay:get-hardware-caps') {
          return Promise.resolve({ gpuAccel: true, hevc: true, av1: true, hdr: false, platform: process.platform });
        }
        if (ch === 'easyplay:set-discord-presence') return Promise.resolve(true);
        if (ch === 'easyplay:open-local-files') {
          return Promise.resolve([{ path: '/media/demo.mkv', name: 'demo.mkv', size: 1024, ext: '.mkv' }]);
        }
        if (ch === 'easyplay:consume-pending-local-drop') return Promise.resolve([]);
        if (ch === 'easyplay:consume-pending-deep-link') return Promise.resolve('');
        return Promise.resolve(null);
      }
    },
    webUtils: {
      getPathForFile(file) { return file._osPath || ''; }
    }
  };

  const prevWindow = global.window;
  global.window = {
    addEventListener(ev, fn) { winListeners.set(ev, fn); }
  };

  const preloadPath = path.resolve(__dirname, '..', 'preload.cjs');
  delete require.cache[preloadPath];
  const origLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === 'electron') return mockElectron;
    return origLoad.call(this, request, parent, isMain);
  };

  try {
    require(preloadPath);

    assert.ok(exposed.easyplayDesktop, 'window.easyplayDesktop must be exposed');
    assert.ok(exposed.easyplay, 'window.easyplay must be exposed');

    for (const method of [
      'setPlaybackActive', 'getLanInfo', 'onDeepLink',
      'setDiscordPresence', 'getHardwareCaps', 'openLocalFiles', 'onLocalDrop'
    ]) {
      assert.equal(typeof exposed.easyplayDesktop[method], 'function', `easyplayDesktop.${method} missing`);
      assert.equal(typeof exposed.easyplay[method], 'function', `easyplay.${method} missing`);
    }

    assert.equal(await exposed.easyplayDesktop.setDiscordPresence({ title: 'Arrival', playing: true }), true);
    assert.equal(await exposed.easyplayDesktop.setDiscordPresence(null), true);

    const caps = await exposed.easyplayDesktop.getHardwareCaps();
    assert.deepEqual(caps, { gpuAccel: true, hevc: true, av1: true, hdr: false, platform: process.platform });

    const picked = await exposed.easyplayDesktop.openLocalFiles();
    assert.deepEqual(picked, [{ path: '/media/demo.mkv', name: 'demo.mkv', size: 1024, ext: '.mkv' }]);

    // Verify dragover & drop listeners extract OS paths via webUtils.getPathForFile
    assert.equal(typeof winListeners.get('dragover'), 'function');
    assert.equal(typeof winListeners.get('drop'), 'function');

    let dragPrevented = false;
    winListeners.get('dragover')({
      dataTransfer: { types: ['Files'], files: [{ _osPath: '/media/a.mp4' }], dropEffect: '' },
      preventDefault() { dragPrevented = true; }
    });
    assert.equal(dragPrevented, true);

    let dropPrevented = false;
    winListeners.get('drop')({
      dataTransfer: { files: [{ _osPath: '/media/a.mp4' }, { _osPath: '/media/a.srt' }] },
      preventDefault() { dropPrevented = true; }
    });
    assert.equal(dropPrevented, true);
    const dropMsg = ipcSent.find((m) => m.ch === 'easyplay:local-drop-raw');
    assert.ok(dropMsg);
    assert.deepEqual(dropMsg.arg, ['/media/a.mp4', '/media/a.srt']);

    // Verify onLocalDrop callback receives forwarded files and unsubscribes cleanly
    let receivedFiles = null;
    const unsub = exposed.easyplayDesktop.onLocalDrop((files) => { receivedFiles = files; });
    ipcListeners.get('easyplay:local-drop')({}, [{ path: '/media/a.mp4', name: 'a.mp4', ext: '.mp4' }]);
    assert.deepEqual(receivedFiles, [{ path: '/media/a.mp4', name: 'a.mp4', ext: '.mp4' }]);
    unsub();
  } finally {
    Module._load = origLoad;
    delete require.cache[preloadPath];
    if (prevWindow === undefined) delete global.window;
    else global.window = prevWindow;
  }
});

function loadPreloadWithMocks({ invokeImpl, getPathForFile } = {}) {
  const exposed = {};
  const ipcSent = [];
  const ipcInvoked = [];
  const ipcListeners = new Map();
  const winListeners = new Map();

  const mockElectron = {
    contextBridge: {
      exposeInMainWorld(key, api) { exposed[key] = api; }
    },
    ipcRenderer: {
      on(ch, fn) { ipcListeners.set(ch, fn); },
      send(ch, arg) { ipcSent.push({ ch, arg }); },
      invoke(ch, arg) {
        ipcInvoked.push({ ch, arg });
        if (invokeImpl) return invokeImpl(ch, arg);
        return Promise.resolve(null);
      }
    },
    webUtils: getPathForFile === null ? undefined : {
      getPathForFile: getPathForFile || ((file) => file._osPath || '')
    }
  };

  const prevWindow = global.window;
  global.window = {
    addEventListener(ev, fn) { winListeners.set(ev, fn); }
  };

  const preloadPath = path.resolve(__dirname, '..', 'preload.cjs');
  delete require.cache[preloadPath];
  const origLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === 'electron') return mockElectron;
    return origLoad.call(this, request, parent, isMain);
  };

  require(preloadPath);

  return {
    exposed,
    ipcSent,
    ipcInvoked,
    ipcListeners,
    winListeners,
    cleanup() {
      Module._load = origLoad;
      delete require.cache[preloadPath];
      if (prevWindow === undefined) delete global.window;
      else global.window = prevWindow;
    }
  };
}

test('preload.cjs handles IPC failures safely for openLocalFiles, setDiscordPresence, and getHardwareCaps', async () => {
  const h = loadPreloadWithMocks({
    invokeImpl: (ch) => {
      if (ch === 'easyplay:open-local-files') return Promise.resolve(null);
      if (ch === 'easyplay:set-discord-presence') return Promise.reject(new Error('ipc down'));
      if (ch === 'easyplay:get-hardware-caps') return Promise.reject(new Error('gpu unavailable'));
      return Promise.resolve(null);
    }
  });

  try {
    // Non-array openLocalFiles response normalizes to empty array.
    assert.deepEqual(await h.exposed.easyplayDesktop.openLocalFiles(), []);

    // Rejected setDiscordPresence falls back to false and coerces undefined payload to null.
    assert.equal(await h.exposed.easyplayDesktop.setDiscordPresence(undefined), false);
    const rpcCall = h.ipcInvoked.find((c) => c.ch === 'easyplay:set-discord-presence');
    assert.equal(rpcCall.arg, null);

    // Rejected getHardwareCaps falls back to safe disabled caps.
    assert.deepEqual(await h.exposed.easyplayDesktop.getHardwareCaps(), {
      gpuAccel: false, hevc: false, av1: false, hdr: false, platform: process.platform
    });
  } finally {
    h.cleanup();
  }
});

test('preload.cjs onLocalDrop consumes pending files, guards early unsubscribe, and filters null-byte drops', async () => {
  let resolvePending;
  const pendingPromise = new Promise((r) => { resolvePending = r; });
  const h = loadPreloadWithMocks({
    invokeImpl: (ch) => {
      if (ch === 'easyplay:consume-pending-local-drop') return pendingPromise;
      return Promise.resolve(null);
    },
    getPathForFile: (file) => {
      if (file._throw) throw new Error('webUtils failed');
      return file._osPath || '';
    }
  });

  try {
    // Subscribe and unsubscribe before pending promise settles -> callback must not fire.
    let staleCalled = false;
    const unsubEarly = h.exposed.easyplayDesktop.onLocalDrop(() => { staleCalled = true; });
    unsubEarly();
    resolvePending([{ path: '/media/pending.mp4', name: 'pending.mp4', size: 42, ext: '.mp4' }]);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(staleCalled, false);

    // Subsequent subscriber receives pending files immediately.
    let gotPending = null;
    const unsub = h.exposed.easyplayDesktop.onLocalDrop((files) => { gotPending = files; });
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(gotPending, [{ path: '/media/pending.mp4', name: 'pending.mp4', size: 42, ext: '.mp4' }]);

    // After unsub, live IPC drops are ignored.
    gotPending = null;
    unsub();
    h.ipcListeners.get('easyplay:local-drop')({}, [{ path: '/media/live.mp4', name: 'live.mp4', size: 9, ext: '.mp4' }]);
    assert.equal(gotPending, null);

    // Dragover ignores non-file drags (e.g. text/plain).
    let textDragPrevented = false;
    h.winListeners.get('dragover')({
      dataTransfer: { types: ['text/plain'], files: [] },
      preventDefault() { textDragPrevented = true; }
    });
    assert.equal(textDragPrevented, false);

    // Drop extracts via webUtils, falls back to file.path if webUtils throws, strips NUL-byte paths, and caps at 64.
    const droppedFiles = [
      { _osPath: '/media/primary.mkv' },
      { _throw: true, path: '/media/fallback.mp4' },
      { _osPath: '/media/evil\0.mp4' },
      { _throw: true, path: '/media/bad\0fallback.mp4' },
      ...Array.from({ length: 70 }, (_, idx) => ({ _osPath: `/media/item-${idx}.mp4` }))
    ];
    let dropPrevented = false;
    h.winListeners.get('drop')({
      dataTransfer: { files: droppedFiles },
      preventDefault() { dropPrevented = true; }
    });
    assert.equal(dropPrevented, true);

    const dropMsg = h.ipcSent.find((m) => m.ch === 'easyplay:local-drop-raw');
    assert.ok(dropMsg);
    assert.equal(dropMsg.arg.length, 64);
    assert.equal(dropMsg.arg[0], '/media/primary.mkv');
    assert.equal(dropMsg.arg[1], '/media/fallback.mp4');
    assert.ok(!dropMsg.arg.some((p) => p.includes('\0')), 'NUL-byte paths must not be forwarded');
  } finally {
    h.cleanup();
  }
});
