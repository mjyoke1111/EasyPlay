'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { createSiteBrowser } = require('../lib/site-browser.cjs');

test('createSiteBrowser startDesktopRace forwards manualFirst and chainNext skips duplicate stems', async () => {
  const capturedReqs = [];
  const loadedUrls = [];
  const events = [];

  class FakeBrowserWindow {
    constructor(opts) {
      this.opts = opts;
      this._visible = opts.show !== false;
      this._destroyed = false;
      this.webContents = {
        id: Math.floor(Math.random() * 100000) + 1,
        mainFrame: { executeJavaScript: async () => undefined },
        on: () => {},
        removeListener: () => {},
        isDestroyed: () => false,
        setWindowOpenHandler: () => {},
        executeJavaScript: async () => null,
        loadURL: (u) => { loadedUrls.push(u); }
      };
    }
    isDestroyed() { return this._destroyed; }
    isVisible() { return this._visible; }
    show() { this._visible = true; }
    loadURL(u) { loadedUrls.push(u); }
    destroy() { this._destroyed = true; }
    close() { this._destroyed = true; }
  }

  const fakeHandle = {
    ctx: {
      settings: { get: () => ({}) },
      racer: {
        race: async (req) => {
          capturedReqs.push(req);
          return { ok: true, raceId: 'r1', winner: { url: 'https://chosen.xyz/m.m3u8', host: 'chosen.xyz', type: 'hls', qualityHeight: 1080, qualityLabel: '1080p', ttfbMs: 10 }, backups: [], tried: 1, elapsedMs: 10 };
        }
      }
    }
  };

  const sb = createSiteBrowser({
    electron: {
      BrowserWindow: FakeBrowserWindow,
      session: { fromPartition: () => ({ setPermissionRequestHandler() {}, setPermissionCheckHandler() {}, webRequest: { onBeforeRequest() {}, onHeadersReceived() {}, onBeforeSendHeaders() {}, onCompleted() {}, onErrorOccurred() {} }, cookies: { get: async () => [] } }) },
      webFrameMain: null
    },
    baseDir: path.resolve(__dirname, '..'),
    loadServerModule: () => null,
    getServerOrigin: () => 'http://127.0.0.1:8085',
    getHandle: () => fakeHandle,
    getWin: () => null,
    showMainWindow: () => {},
    getLateHostsCache: () => [],
    resolveAppIcon: () => null,
    sendWin: (ch, data) => events.push({ ch, data })
  });

  // 1. startDesktopRace forwards manualFirst: true
  const handle = sb.startDesktopRace({
    sites: [{ url: 'https://chosen.xyz/watch/1', host: 'chosen.xyz' }],
    manualFirst: true,
    cacheKey: 'desk:manual:1'
  });
  const res = await handle.promise;
  assert.equal(res.ok, true);
  assert.equal(capturedReqs.length, 1);
  assert.equal(capturedReqs[0].manualFirst, true);

  // 2. startSiteChain keeps window hidden in auto mode and chainNext skips same-stem duplicate
  const win = sb.startSiteChain(
    [
      { url: 'https://vidplay.old/watch/1', host: 'vidplay.old' },
      { url: 'https://vidplay.new/watch/1', host: 'vidplay.new' },
      { url: 'https://alpha.net/watch/1', host: 'alpha.net' }
    ],
    'Test Movie',
    '2026',
    { blocked: () => false },
    {},
    { season: 2, episode: 4 },
    'auto'
  );
  assert.equal(win.isVisible(), false, 'auto mode site chain starts hidden');
  const tab = sb.siteTabs.get(win.webContents.id);
  sb.chainNext(tab);
  assert.equal(tab.siteUrl, 'https://alpha.net/watch/1', 'chainNext must skip duplicate stem vidplay.new');
  assert.equal(tab.meta.season, 2);
  assert.equal(tab.meta.episode, 4);
  sb.destroyWin(win);
});
