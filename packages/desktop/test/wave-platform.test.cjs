'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { execFileSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');

const security = require('../lib/security.cjs');
const { createSiteBrowser, setTabPageUrl } = require('../lib/site-browser.cjs');
const { decodePackets, encodePacket, OP_FRAME } = require('../discord-rpc.cjs');

const REPO_ROOT = path.resolve(__dirname, '../../..');
const read = (rel) => fs.readFileSync(path.resolve(REPO_ROOT, rel), 'utf8');

test('isSameOriginUrl / isSafeHttpUrl keep exact semantics with cached expected origins', () => {
  const origin = 'http://127.0.0.1:8085';
  assert.equal(security.isSameOriginUrl('http://127.0.0.1:8085/api/x', origin), true);
  assert.equal(security.isSameOriginUrl('  http://127.0.0.1:8085/api/x  ', ` ${origin} `), true);
  assert.equal(security.isSameOriginUrl('https://evil.example/api/x', origin), false);
  assert.equal(security.isSameOriginUrl('http://127.0.0.1:8085.evil.example/x', origin), false);
  assert.equal(security.isSameOriginUrl('http://user:pass@127.0.0.1:8085/api/x', origin), false);
  assert.equal(security.isSameOriginUrl('javascript:alert(1)', origin), false);
  assert.equal(security.isSameOriginUrl('http://127.0.0.1:8085/a\u0000b', origin), false);
  assert.equal(security.isSameOriginUrl('http://127.0.0.1:8085/api/x', 'not-a-url'), false);
  assert.equal(security.isSameOriginUrl('http://127.0.0.1:8085/api/x', 'ftp://127.0.0.1:8085'), false);
  assert.equal(security.isSameOriginUrl('http://127.0.0.1:8085/api/x', ''), false);
  assert.equal(security.isSameOriginUrl('http://127.0.0.1:8085/api/x', 'http://127.0.0.1:8085/a\nb'), false);

  // Cache stays correct across more distinct origins than its capacity (eviction safe).
  for (let i = 0; i < 100; i++) {
    const o = `http://127.0.0.1:${9000 + i}`;
    assert.equal(security.isSameOriginUrl(`${o}/x`, o), true, `same-origin ${o}`);
    assert.equal(security.isSameOriginUrl(`${o}/x`, `http://127.0.0.1:${9001 + i}`), false, `cross-origin ${o}`);
  }
  assert.equal(security.isSameOriginUrl('http://127.0.0.1:8085/api/x', origin), true, 'server origin still cached/correct');

  assert.equal(security.isSafeHttpUrl('https://cdn.example.com/a.m3u8'), true);
  assert.equal(security.isSafeHttpUrl('http://127.0.0.1:8085/api/x', origin), false, 'own origin excluded');
  assert.equal(security.isSafeHttpUrl('https://cdn.example.com/a.m3u8', origin), true);
  assert.equal(security.isSafeHttpUrl('http://127.0.0.1:1/x'), false, 'loopback blocked');
  assert.equal(security.isSafeHttpUrl('http://169.254.169.254/latest/meta-data/'), false, 'IMDS blocked');
  assert.equal(security.isSafeHttpUrl('http://user:pw@cdn.example.com/x', origin), true);
});

test('shared sleep helper resolves on timeout and abort', async () => {
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 10);
  const t0 = Date.now();
  await security.sleep(5000, ac.signal);
  assert.ok(Date.now() - t0 < 1000, 'abort resolves sleep promptly');
  await security.sleep(5);
  await security.sleep(5000, AbortSignal.abort());
});

test('sanitizeSitePayload keeps prototype-pollution guards without defineProperty', () => {
  const polluted = JSON.parse('{"url":"https://cdn.example.com/a.m3u8","__proto__":{"polluted":true},"constructor":{"prototype":{"pwned":1}},"nested":{"prototype":{"x":1},"ok":true,"list":[1,{"constructor":"x","keep":2}]}}');
  const cleaned = security.sanitizeSitePayload(polluted);
  assert.equal(cleaned.ok, true);
  assert.equal(Object.getPrototypeOf(cleaned.value), Object.prototype);
  assert.equal(({}).polluted, undefined);
  assert.equal(({}).pwned, undefined);
  assert.equal(Object.prototype.hasOwnProperty.call(cleaned.value, '__proto__'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(cleaned.value, 'constructor'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(cleaned.value.nested, 'prototype'), false);
  assert.equal(cleaned.value.nested.ok, true);
  assert.equal(cleaned.value.nested.list[1].keep, 2);
  assert.equal(Object.prototype.hasOwnProperty.call(cleaned.value.nested.list[1], 'constructor'), false);
  assert.equal(security.sanitizeSitePayload({ x: 'y'.repeat(security.MAX_SITE_IPC_BYTES) }).ok, false);
});

test('site-browser hot path: no-tab header pass-through, same-origin Referer guard, cached late-host bootstrap', () => {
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
    setAudioMuted() {}
  }
  let nextId = 500;
  class MockWin extends EventEmitter {
    constructor(opts) {
      super();
      this.id = 1;
      this.opts = opts;
      this._destroyed = false;
      this.webContents = new MockWc(nextId++);
    }
    isDestroyed() { return this._destroyed; }
    isVisible() { return true; }
    show() {}
    hide() {}
    focus() {}
    loadURL() {}
    destroy() { this._destroyed = true; this.webContents._destroyed = true; this.webContents.emit('destroyed'); }
  }
  let beforeReq, beforeSend, headersRecv;
  const mockSession = {
    setPermissionRequestHandler() {},
    setPermissionCheckHandler() {},
    webRequest: {
      onBeforeRequest(_f, fn) { beforeReq = fn; },
      onHeadersReceived(_f, fn) { headersRecv = fn; },
      onBeforeSendHeaders(_f, fn) { beforeSend = fn; },
      onCompleted() {},
      onErrorOccurred() {}
    }
  };
  let lateHosts = ['one.example'];
  const sb = createSiteBrowser({
    electron: { BrowserWindow: MockWin, session: { fromPartition: () => mockSession }, webFrameMain: null },
    baseDir: path.resolve(__dirname, '..'),
    loadServerModule: () => null,
    getServerOrigin: () => 'http://127.0.0.1:8085',
    getHandle: () => null,
    getWin: () => null,
    sendWin() {},
    showMainWindow() {},
    resolveAppIcon: () => undefined,
    getLateHostsCache: () => lateHosts
  });
  sb.attachSessionHandlers(mockSession);
  const win = sb.openSiteWindow('https://stream.example.com/watch/1', { show: false });
  const wcId = win.webContents.id;
  const tab = sb.siteTabs.get(wcId);
  assert.ok(beforeReq && beforeSend && headersRecv);

  // No tab: headers passed through by reference (no clone) and request allowed.
  let noTabRes = null;
  const orphanHeaders = { Referer: 'https://x.example/', Cookie: 'a=b' };
  beforeSend({ id: 1, webContentsId: 999999, url: 'https://cdn.example.com/a.m3u8', requestHeaders: orphanHeaders }, (r) => { noTabRes = r.requestHeaders; });
  assert.equal(noTabRes, orphanHeaders);

  // Live tab: clone + same-origin Referer only; lookalike prefix gets no Referer.
  const origHeaders = {};
  let goodRes, badRes;
  beforeSend({ id: 2, webContentsId: wcId, url: 'https://stream.example.com/api/source', requestHeaders: origHeaders }, (r) => { goodRes = r.requestHeaders; });
  assert.equal(goodRes.Referer, 'https://stream.example.com/');
  assert.equal(origHeaders.Referer, undefined, 'details.requestHeaders is not mutated');
  beforeSend({ id: 3, webContentsId: wcId, url: 'https://stream.example.com.evil.com/x', requestHeaders: {} }, (r) => { badRes = r.requestHeaders; });
  assert.equal(badRes.Referer, undefined);

  // Blocked navigation / URL policy unchanged.
  let reqRes = null;
  beforeReq({ webContentsId: wcId, url: 'http://127.0.0.1:8085/x', resourceType: 'xhr' }, (r) => { reqRes = r; });
  assert.deepEqual(reqRes, { cancel: true });

  // Late-host bootstrap JSON is cached for the same array and refreshed when main swaps it.
  const execCalls = [];
  const mkFrame = () => ({ frames: [], executeJavaScript: (js) => { execCalls.push(js); return Promise.resolve(undefined); } });
  const lateJson = (js) => JSON.parse(/window\.__apLate = (\[[^;]*\]);/.exec(js)[1]);
  sb.injectFrame(mkFrame());
  sb.injectFrame(mkFrame());
  assert.deepEqual(lateJson(execCalls[0]), ['one.example']);
  assert.equal(execCalls[0], execCalls[1], 'bootstrap JS reused for unchanged late-host cache');
  lateHosts = ['two.example', 'bad\u0001host', 'x'.repeat(200), 42];
  sb.injectFrame(mkFrame());
  assert.deepEqual(lateJson(execCalls[2]), ['two.example'], 'invalid/oversized entries filtered, new array recomputed');
  assert.ok(!execCalls[2].includes('one.example'));

  assert.equal(tab.ownerHost, 'stream.example.com');
  sb.closeSiteTabsAndRaces();
});

test('discord decodePackets zero-copy remainder still buffers partial frames', () => {
  const full = encodePacket(OP_FRAME, { cmd: 'X', pad: 'y'.repeat(50) });
  const first = decodePackets(full.subarray(0, 12));
  assert.equal(first.packets.length, 0);
  assert.equal(first.remainder.length, 12);
  const second = decodePackets(Buffer.concat([first.remainder, full.subarray(12)]));
  assert.equal(second.packets.length, 1);
  assert.equal(second.packets[0].data.cmd, 'X');
  assert.equal(second.remainder.length, 0);
});

test('TV packaging contracts hold and shared constants are single-sourced', async () => {
  const tv = await import(pathToFileURL(path.resolve(REPO_ROOT, 'scripts/tv-common.mjs')).href);
  assert.deepEqual(tv.TV_VENDOR_FILES, [
    'vendor/hls.min.js',
    'vendor/dash.all.min.js',
    'vendor/mpegts.js',
    'vendor/party-engine.js',
    'vendor/standalone.js',
    'vendor/i18n-locales.js',
    'vendor/tv-player.js'
  ]);
  for (const f of ['sw.js', 'manifest.webmanifest', 'icon-192.png', 'icon-256.png', 'icon-512.png', 'icon-maskable-512.png', 'apple-touch-icon.png', 'logo.svg', 'favicon.svg']) {
    assert.equal(tv.TV_SKIP_FILES.has(f), true, `TV_SKIP_FILES must include ${f}`);
  }
  assert.deepEqual([...tv.PUBLIC_TIZEN_PRIVILEGES].sort(), [
    'http://developer.samsung.com/privilege/productinfo',
    'http://tizen.org/privilege/display',
    'http://tizen.org/privilege/internet',
    'http://tizen.org/privilege/network.get',
    'http://tizen.org/privilege/tv.inputdevice',
    'http://tizen.org/privilege/volume.set'
  ]);

  const tizenBuild = read('scripts/build-tizen.mjs');
  const webosBuild = read('scripts/build-webos.mjs');
  const verify = read('scripts/verify-tv.mjs');
  assert.ok(tizenBuild.includes('TV_SKIP_FILES') && tizenBuild.includes('PUBLIC_TIZEN_PRIVILEGES'));
  assert.ok(webosBuild.includes('TV_SKIP_FILES'));
  assert.ok(!tizenBuild.includes("'manifest.webmanifest'") && !webosBuild.includes("'manifest.webmanifest'"), 'no duplicated skip list');
  assert.ok(!tizenBuild.includes('const PUBLIC_TIZEN_PRIVILEGES'), 'privileges single-sourced');
  assert.ok(verify.includes('TV_VENDOR_FILES') && verify.includes('ES2018_RE') && verify.includes('PUBLIC_TIZEN_PRIVILEGES'));
  assert.ok(!verify.includes('VENDOR_ES2018_RE'), 'regex single-sourced');
  assert.ok(!verify.includes("'vendor/hls.min.js'"), 'vendor list single-sourced');

  // Tizen manifest: exact 10-char package id, public privileges only, CSP with ws:, TV profile/flags.
  const cfg = read('packages/tizen/config.xml');
  const app = /<tizen:application\s+id="([^"]+)"\s+package="([^"]+)"/.exec(cfg);
  assert.ok(app, 'tizen application id present');
  const [, appId, pkg] = app;
  assert.match(pkg, /^[0-9a-zA-Z]{10}$/);
  assert.ok(appId.startsWith(`${pkg}.`));
  const privs = [...cfg.matchAll(/<tizen:privilege\b[^>]*\bname="([^"]+)"/g)].map((m) => m[1]);
  assert.ok(privs.length >= 5);
  for (const p of privs) assert.equal(tv.PUBLIC_TIZEN_PRIVILEGES.has(p), true, `tizen privilege ${p} must be public`);
  const csp = /<tizen:content-security-policy>([\s\S]*?)<\/tizen:content-security-policy>/.exec(cfg);
  assert.ok(csp && /\bws:/i.test(csp[1]), 'tizen CSP declares ws:');
  assert.match(cfg, /<tizen:profile\s+name="tv"/);
  assert.match(cfg, /<tizen:setting\b[^>]*hwkey-event="enable"/);
  assert.match(cfg, /<access\b[^>]*origin="\*"[^>]*subdomains="true"/);

  // webOS manifest: required flags, single resolution, no redundant resolutions array, version in sync.
  const info = JSON.parse(read('packages/webos/appinfo.json'));
  const rootPkg = JSON.parse(read('package.json'));
  assert.equal(info.type, 'web');
  assert.equal(info.version, rootPkg.version);
  assert.equal(info.supportJoystick, true);
  assert.equal(info.disableBackHistoryAPI, true);
  assert.equal(info.handlesRelaunch, true);
  assert.ok(info.resolution === '1920x1080' || info.resolution === '3840x2160');
  assert.equal('resolutions' in info, false);
  for (const k of ['main', 'icon', 'largeIcon', 'splashBackground']) assert.ok(info[k], `appinfo ${k} set`);

  // Verifier still passes against the current tree (built TV packages absent -> skipped, non-strict).
  const out = execFileSync(process.execPath, [path.resolve(REPO_ROOT, 'scripts/verify-tv.mjs')], { encoding: 'utf8', cwd: REPO_ROOT });
  assert.ok(out.includes('TV packages are shippable.'));
});
