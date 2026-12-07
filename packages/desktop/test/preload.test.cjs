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
          return Promise.resolve([{ path: '/media/demo.mkv', name: 'demo.mkv', ext: '.mkv' }]);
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
    assert.deepEqual(picked, [{ path: '/media/demo.mkv', name: 'demo.mkv', ext: '.mkv' }]);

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
