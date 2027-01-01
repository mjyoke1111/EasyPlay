'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('path');

function loadMainWithFakes(settings, racerResult) {
  const mainPath = path.resolve(__dirname, '..', 'main.cjs');
  const prevMainCache = require.cache[mainPath];
  const prevMock = process.env.EASYPLAY_MOCK_ELECTRON;
  const prevNoBoot = process.env.EASYPLAY_DESKTOP_NO_BOOT;
  const origLoad = Module._load;
  const handlers = new Map();
  const calls = { peek: [], started: [] };
  let applyHandle = null;

  const fakeTray = { isMainSender: () => true };
  const fakeSiteBrowser = {
    getActiveRace: () => null,
    getWarmRaceHandle: () => null,
    setWarmRaceHandle: () => {},
    startDesktopRace: (payload, opts) => {
      calls.started.push({ payload, opts });
      return { id: 'warm-1', warmResult: { started: true, cached: false, raceId: 'warm-1' } };
    }
  };
  const fakeWindowTray = {
    createPowerSaveController: () => ({ start() {}, stop() {}, isStarted: () => false }),
    canCreateTray: () => false,
    createWindowTray: (deps) => { applyHandle = deps.setHandle; return fakeTray; }
  };
  const fakeSiteBrowserModule = { setTabPageUrl: () => {}, createSiteBrowser: () => fakeSiteBrowser };

  delete require.cache[mainPath];
  process.env.EASYPLAY_MOCK_ELECTRON = '1';
  process.env.EASYPLAY_DESKTOP_NO_BOOT = '1';
  Module._load = function (request, parent, isMain) {
    if (request === 'electron') return { ipcMain: { on() {}, handle(ch, fn) { handlers.set(ch, fn); } } };
    if (request === './lib/window-tray.cjs' && parent && parent.filename === mainPath) return fakeWindowTray;
    if (request === './lib/site-browser.cjs' && parent && parent.filename === mainPath) return fakeSiteBrowserModule;
    return origLoad.call(this, request, parent, isMain);
  };

  const mod = require(mainPath);
  mod.registerIpc();
  const handle = {
    ctx: {
      racer: { peekWarm: (req) => { calls.peek.push(req); return racerResult; } },
      settings: { get: () => settings }
    }
  };
  applyHandle(handle);
  return {
    handlers,
    calls,
    cleanup() {
      Module._load = origLoad;
      if (prevMock === undefined) delete process.env.EASYPLAY_MOCK_ELECTRON;
      else process.env.EASYPLAY_MOCK_ELECTRON = prevMock;
      if (prevNoBoot === undefined) delete process.env.EASYPLAY_DESKTOP_NO_BOOT;
      else process.env.EASYPLAY_DESKTOP_NO_BOOT = prevNoBoot;
      delete require.cache[mainPath];
      if (prevMainCache) require.cache[mainPath] = prevMainCache;
    }
  };
}

test('easyplay:race-warm feeds settings maxQuality / autoPlayProfile to peekWarm when payload omits them', async () => {
  const settings = { maxQuality: 1080, autoPlayProfile: { enabled: true, maxResolution: 1080 } };
  const h = loadMainWithFakes(settings, { hasCached: true, cached: true });
  try {
    const warm = h.handlers.get('easyplay:race-warm');
    const res = await warm({ sender: null }, { cacheKey: 'k:movie:1:1', sites: [] });
    assert.deepEqual(res, { started: false, cached: true });
    assert.equal(h.calls.peek.length, 1);
    assert.equal(h.calls.peek[0].maxQuality, 1080);
    assert.deepEqual(h.calls.peek[0].autoPlayProfile, settings.autoPlayProfile);
    assert.equal(h.calls.started.length, 0, 'cached peekWarm must not launch anything');
  } finally {
    h.cleanup();
  }
});

test('easyplay:race-warm keeps payload maxQuality / autoPlayProfile over settings', async () => {
  const settings = { maxQuality: 1080, autoPlayProfile: { enabled: true, maxResolution: 1080 } };
  const h = loadMainWithFakes(settings, { hasCached: true, cached: true });
  try {
    const payload = { cacheKey: 'k:movie:1:1', sites: [], maxQuality: 2160, autoPlayProfile: { enabled: true, maxResolution: 2160 } };
    const res = await h.handlers.get('easyplay:race-warm')({ sender: null }, payload);
    assert.deepEqual(res, { started: false, cached: true });
    assert.equal(h.calls.peek[0].maxQuality, 2160);
    assert.deepEqual(h.calls.peek[0].autoPlayProfile, { enabled: true, maxResolution: 2160 });
  } finally {
    h.cleanup();
  }
});

test('easyplay:race-warm starts the warm race with the same merged settings payload', async () => {
  const settings = { maxQuality: 1080, autoPlayProfile: { enabled: true, maxResolution: 1080 } };
  const h = loadMainWithFakes(settings, { hasCached: false, cached: false });
  try {
    const res = await h.handlers.get('easyplay:race-warm')({ sender: null }, { cacheKey: 'k:movie:1:1', sites: [] });
    assert.equal(res.started, true);
    assert.equal(h.calls.started.length, 1);
    assert.equal(h.calls.started[0].opts.warm, true);
    assert.equal(h.calls.started[0].payload.maxQuality, 1080);
    assert.deepEqual(h.calls.started[0].payload.autoPlayProfile, settings.autoPlayProfile);
  } finally {
    h.cleanup();
  }
});
