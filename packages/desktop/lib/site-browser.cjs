/* eslint-disable */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const core = require('@easyplay/core');
const {
  HTTP_RE,
  SITE_PARTITION,
  SITE_UA,
  CHALLENGE_PROBE_JS,
  DEAD_PAGE_PROBE_JS,
  CHALLENGE_RE,
  DEAD_PAGE_RE,
  LW_RT_BLOCK,
  LW_EXT_RE,
  LW_TRACKER_RE,
  LW_SEG_RE,
  LW_MEDIA_EXT_RE,
  VIDEO_EXT_RE,
  VIDEO_CT_RE,
  HAS_CTRL_OR_NUL_RE,
  isBlockedSiteRequestUrl,
  parseAllowedSiteUrl,
  isSameOriginUrl,
  safeHost,
  safeOrigin,
  safeJsonForJs,
  sleep
} = require('./security.cjs');

const DUMMY_SNIFFER = Object.freeze({
  request() {}, manifest() {}, confirmedVideo: () => false, noteMovieSize: () => false,
  subtitle() {}, best: () => null, subtitles: () => [], switching() {}, rearm() {}, page() {}, fresh() {}
});

const REQ_HEADERS_MAX = 512;
const RACE_POOL_MAX = 4;
const MANIFEST_TEXT_MAX = 262_144;
const PROMO_PATH_RE = /(?:^|[/._-])(promo|promos|preroll|pre-roll|bumper|bumpers|trailer|trailers|teaser|teasers|preview|previews|sample|samples|featurette|clip)(?:[/._-]|$)/i;
const SEARCH_URL_RE = /\/search\b|[?&](q|s|query|keyword)=/i;
const MANIFEST_HEAD_HLS_RE = /^\s*\uFEFF?#EXTM3U/;
const MANIFEST_HEAD_MPD_RE = /^\s*\uFEFF?(<\?xml[^>]*>\s*)?<MPD[\s>]/i;

function isValidManifestHead(text) {
  return typeof text === 'string' && text.length > 0 && text.length <= MANIFEST_TEXT_MAX &&
    (MANIFEST_HEAD_HLS_RE.test(text) || MANIFEST_HEAD_MPD_RE.test(text));
}

function setTabPageUrl(tab, navUrl) {
  tab.pageUrl = navUrl;
  let ownerHost = '';
  let ownerOrigin = '';
  if (typeof navUrl === 'string' && HTTP_RE.test(navUrl)) {
    try {
      const parsed = new URL(navUrl);
      ownerHost = parsed.hostname.replace(/^www\./i, '').toLowerCase();
      ownerOrigin = parsed.origin;
    } catch {}
  }
  tab.ownerHost = ownerHost;
  tab.ownerOrigin = ownerOrigin;
}

const destroyWin = (w) => { try { if (w && !w.isDestroyed()) w.destroy(); } catch {} };
const execSite = (wc, js) => { try { if (wc && !wc.isDestroyed() && wc.mainFrame) wc.mainFrame.executeJavaScript(js, true).catch(() => undefined); } catch {} };

function createSiteBrowser(deps) {
  const { BrowserWindow, session, webFrameMain } = deps.electron;
  const baseDir = deps.baseDir;
  const siteTabs = new Map();
  const raceWins = new Map();
  const warmRaceIds = new Set();
  const raceWinPool = [];
  const reqHeadersById = new Map();

  let siteSession = null;
  let lastProxyKey = '';
  let chainTab = null;
  let activeRace = null;
  let warmRaceHandle = null;
  let siteAssetsCache = null;
  let driverInstalled = false;
  let currentRaceMeta = null;

  const getSniffer = () => deps.loadServerModule('sniffer.js')?.Sniffer ?? null;
  const getProbeManifestText = () => deps.loadServerModule('engine/racer-probe.js')?.probeManifestText ?? null;
  const getAccessPinFn = () => deps.loadServerModule('api.js')?.getAccessPin ?? null;
  const cacheReqHeaders = (id, headers) => {
    if (id === undefined || id === null) return;
    if (reqHeadersById.size >= REQ_HEADERS_MAX) {
      const oldest = reqHeadersById.keys().next().value;
      if (oldest !== undefined) reqHeadersById.delete(oldest);
    }
    reqHeadersById.set(id, headers);
  };
  const takeReqHeaders = (id) => {
    if (id === undefined || id === null) return null;
    const h = reqHeadersById.get(id) || null;
    reqHeadersById.delete(id);
    return h;
  };
  const getSiteAssets = () => {
    if (siteAssetsCache) return siteAssetsCache;
    const dirs = [];
    try { dirs.push(path.join(path.dirname(require.resolve('@easyplay/server/package.json')), 'assets', 'site')); } catch {}
    dirs.push(path.join(baseDir, 'assets'));
    if (process.resourcesPath) dirs.push(path.join(process.resourcesPath, 'server', 'assets', 'site'));
    const dir = dirs.find((d) => { try { return fs.existsSync(path.join(d, 'frame.js')); } catch { return false; } }) ?? dirs[0];
    const readAsset = (name) => { try { return dir ? fs.readFileSync(path.join(dir, name), 'utf8') : ''; } catch { return ''; } };
    siteAssetsCache = {
      frameJs: readAsset('frame.js'),
      autoSearchJs: readAsset('autosearch.js'),
      rolesJs: readAsset('roles.js'),
      spatnavJs: readAsset('spatnav.js')
    };
    return siteAssetsCache;
  };

  const clearActionTimers = (tab) => {
    if (!tab?.actionTimers) return;
    for (const tm of tab.actionTimers) clearTimeout(tm);
    tab.actionTimers.length = 0;
  };
  const clearTabTimers = (tab) => {
    clearActionTimers(tab);
    for (const tm of tab.timers) clearTimeout(tm);
    tab.timers.length = 0;
  };
  const addTabTimer = (tab, fn, ms) => tab.timers.push(setTimeout(fn, ms));
  const addActionTimer = (tab, fn, ms) => {
    if (!tab.actionTimers) tab.actionTimers = [];
    tab.actionTimers.push(setTimeout(fn, ms));
  };
  const markTabGot4k = (tab) => {
    if (!tab || tab.got4k) return;
    tab.got4k = true;
    clearActionTimers(tab);
  };
  const eachSiteTab = (fn) => { for (const tab of siteTabs.values()) fn(tab); };
  const showSiteWins = () => eachSiteTab((t) => {
    if (t.win && !t.win.isDestroyed()) {
      if (t.racingOnly && t.wc && !t.wc.isDestroyed() && t.wc.mainFrame) {
        t.racingOnly = false;
        injectInteractiveExtras(t.wc.mainFrame);
      }
      t.win.show(); t.win.focus();
    }
  });
  const pruneHiddenSiteWins = () => {
    for (const old of [...siteTabs.values()]) {
      if (!old.racing && !old.parked && old !== chainTab && !old.chain?.active && old.autoPlay && old.win && !old.win.isDestroyed() && !old.win.isVisible()) destroyWin(old.win);
    }
  };
  const stopChain = (tab) => { if (tab?.chain) { tab.chain.active = false; clearTimeout(tab.chain.timer); } };
  const serializeCaptured = () => { const out = []; for (const tab of siteTabs.values()) if (!tab.parked) out.push(...tab.captured); return out; };
  const captureBest = (tab) => { const best = tab.sniffer.best(); if (best) pushCaptured(tab, best); };

  async function syncSiteProxy(ses, srvHandle) {
    if (!ses || !srvHandle?.ctx) return;
    try {
      const s = srvHandle.ctx.settings.get(), ws = srvHandle.ctx.warp.status();
      const bypass = ['<local>', '127.0.0.1', 'localhost'];
      for (const [host, rule] of Object.entries(s.siteRules ?? {})) if (rule?.warp === false && host) bypass.push(host, `*.${host}`);
      const proxyBypassRules = bypass.join(';');
      const cfg = ws.running && s.warpBrowser !== false
        ? { proxyRules: ws.httpUrl || 'http://127.0.0.1:40001', proxyBypassRules }
        : s.proxyUrl ? { proxyRules: s.proxyUrl, proxyBypassRules } : { mode: 'direct' };
      const key = JSON.stringify(cfg);
      if (key === lastProxyKey) return;
      await ses.setProxy(cfg);
      lastProxyKey = key;
    } catch {}
  }

  function pushCaptured(tab, hit) {
    const serverOrigin = deps.getServerOrigin();
    if (!tab || tab.parked || !hit?.url || isBlockedSiteRequestUrl(hit.url) || tab.captured.some((s) => s.url === hit.url) || (serverOrigin && isSameOriginUrl(hit.url, serverOrigin))) return;
    const pageOrigin = tab.ownerOrigin !== undefined ? tab.ownerOrigin : safeOrigin(tab.pageUrl);
    const hitH = hit.headers && typeof hit.headers === 'object' ? hit.headers : {};
    const effReferer = hitH.referer || pageOrigin;
    const effOrigin = hitH.origin || (effReferer ? safeOrigin(effReferer) : '') || pageOrigin;
    const detected = core.detectStreamType(hit.url);
    const dims = tab.videoDims?.get(hit.url);
    const dimHeight = dims && (dims.width > 0 || dims.height > 0)
      ? (typeof core.normalizeVideoHeight === 'function' ? core.normalizeVideoHeight(dims.width, dims.height) : dims.height)
      : 0;
    const qHeight = Number(hit.qualityHeight || dimHeight || 0) || 0;
    const entry = {
      url: hit.url,
      type: hit.dash ? 'dash' : detected === 'unknown' ? (String(hit.url).toLowerCase().includes('.flv') ? 'ts' : 'hls') : detected,
      label: 'Captured',
      headers: { 'user-agent': SITE_UA, ...hitH, ...(effReferer ? { referer: effReferer } : {}), ...(effOrigin ? { origin: effOrigin } : {}) },
      ...(qHeight > 0 ? { qualityHeight: qHeight, qualityLabel: hit.qualityLabel || core.formatQualityLabel(qHeight) } : {}),
      ...(hit.bandwidth > 0 ? { bandwidth: hit.bandwidth } : {}),
      ...(hit.manifestVerified ? { manifestVerified: true, ttfbMs: Number(hit.ttfbMs || 1) || 1 } : {}),
      ...(dims?.durationSec > 0 ? { durationSec: dims.durationSec } : {})
    };
    if (qHeight >= 2160) markTabGot4k(tab);
    tab.captured.push(entry);
    if (!tab.racing) execSite(tab.wc, `if (window.__easyplayCount) window.__easyplayCount.textContent = '${tab.captured.length} streams · easyPLAY browser';`);
    try { tab.onStream?.(entry, tab); } catch {}
    const win = deps.getWin();
    if (tab.racing || !win || win.isDestroyed()) return;
    deps.sendWin('easyplay:captured-streams', serializeCaptured());
    const host = tab.ownerHost !== undefined ? tab.ownerHost : safeHost(tab.pageUrl);
    if (!tab.autoPlay || tab.playerMode === 'manual' || tab.playerMode === 'off' || (host && tab.siteRules?.[host]?.nativePlayer === false) || hit.url === tab.autoHanded) return;
    tab.autoHanded = hit.url;
    if (tab.chain?.active) armChainTimer(tab, 15000);
    if (tab.win && !tab.win.isDestroyed()) tab.win.hide();
    execSite(tab.wc, "document.querySelectorAll('video').forEach(function(v){try{v.pause();}catch(e){}})");
    deps.showMainWindow();
    deps.sendWin('easyplay:site-stream', {
      url: hit.url, type: entry.type, headers: entry.headers, subtitles: tab.sniffer.subtitles(),
      title: tab.autoTitle || 'Playing from site',
      ...(host ? { site: host } : {}), ...(tab.siteUrl ? { siteUrl: tab.siteUrl } : {}),
      ...(tab.pageUrl ? { pageUrl: tab.pageUrl } : {}), ...(tab.meta && typeof tab.meta === 'object' ? tab.meta : {})
    });
  }

  function recordManifest(tab, url, dash, headers = {}, manifestText = '') {
    if (!tab || tab.parked || !url) return;
    const hdrs = { 'user-agent': SITE_UA, ...headers };
    let extra = {};
    if (isValidManifestHead(manifestText)) {
      const truncatedVod = manifestText.length >= MANIFEST_TEXT_MAX - 256 && !/#EXT-X-ENDLIST\b/i.test(manifestText);
      const ctx = deps.getHandle()?.ctx;
      const proxy = ctx?.proxy;
      if (!truncatedVod && proxy && typeof proxy.seedManifest === 'function') {
        const getPin = getAccessPinFn();
        const pin = getPin && ctx.settings ? getPin(ctx.settings) : '';
        try { proxy.seedManifest(url, manifestText, hdrs, pin, { allowLoopback: false }); } catch {}
      }
      const probeFn = getProbeManifestText();
      if (typeof probeFn === 'function') {
        try {
          const probe = probeFn(manifestText, url);
          if (probe && probe.kind !== 'unknown') {
            if (!truncatedVod && probe.isVod && probe.totalDurationSec > 0 && probe.totalDurationSec < 300) return;
            if (!truncatedVod && probe.maxHeight > 0) {
              extra = {
                qualityHeight: probe.maxHeight,
                qualityLabel: core.formatQualityLabel(probe.maxHeight),
                bandwidth: probe.bandwidth || 0,
                manifestVerified: true,
                ttfbMs: 1
              };
              if (probe.maxHeight >= 2160) markTabGot4k(tab);
            }
          }
        } catch {}
      }
    }
    tab.sniffer.manifest(url, Boolean(dash), hdrs);
    const p = url.split('?')[0].toLowerCase();
    if (tab.racing) {
      if (!PROMO_PATH_RE.test(p) && !core.isTrailerOrPromoUrl(url)) {
        pushCaptured(tab, { url, dash: Boolean(dash), headers: hdrs, ...extra });
      }
    } else if (extra.manifestVerified) {
      pushCaptured(tab, { url, dash: Boolean(dash), headers: hdrs, ...extra });
    } else {
      captureBest(tab);
    }
  }

  function armChainTimer(tab, ms) {
    if (!tab.chain) return;
    clearTimeout(tab.chain.timer);
    tab.chain.timer = setTimeout(() => chainNext(tab), ms);
  }

  function chainNext(tab) {
    if (!tab.chain?.active) return;
    clearTimeout(tab.chain.timer);
    clearTabTimers(tab);
    const sites = tab.chain.sites;
    const tried = tab.chain.triedStems || (tab.chain.triedStems = new Set());
    let nextIdx = tab.chain.idx + 1;
    while (nextIdx < sites.length) {
      const cand = sites[nextIdx];
      const stem = core.siteStem(core.cleanHost(cand.host || cand.url)) || core.cleanHost(cand.host || cand.url);
      if (!stem || !tried.has(stem)) break;
      nextIdx += 1;
    }
    tab.chain.idx = nextIdx;
    if (tab.chain.idx >= sites.length) {
      tab.chain.active = false;
      deps.sendWin('easyplay:chain-done', { ok: false });
      try { if (tab.win && !tab.win.isDestroyed()) tab.win.close(); } catch {}
      return;
    }
    const site = sites[tab.chain.idx];
    const nextStem = core.siteStem(core.cleanHost(site.host || site.url)) || core.cleanHost(site.host || site.url);
    if (nextStem) tried.add(nextStem);
    Object.assign(tab, {
      siteUrl: site.url, autoTitle: `${tab.chain.title ?? ''} · ${site.host}`,
      searchTitle: site.search ? (site.query ?? tab.chain.title ?? '') : '', searchYear: tab.chain.year ?? '',
      autoChosen: false, autoHanded: ''
    });
    setTabPageUrl(tab, site.url);
    tab.sniffer.fresh();
    deps.sendWin('easyplay:chain-progress', { idx: tab.chain.idx, total: sites.length, host: site.host });
    try { tab.wc.loadURL(site.url); armChainTimer(tab, 30000); } catch { chainNext(tab); }
  }

  function startSiteChain(list, title, year, blocklist, siteRules, meta, playerMode) {
    if (chainTab) { stopChain(chainTab); destroyWin(chainTab.win); }
    const showWin = (playerMode ?? 'auto') !== 'auto';
    const siteWin = openSiteWindow(list[0].url, { show: showWin, blocklist, siteRules: siteRules ?? {}, playerMode: playerMode ?? 'auto', autoPlay: true, title: `${title} · ${list[0].host}`, meta: meta ?? null });
    const tab = siteTabs.get(siteWin.webContents.id);
    chainTab = tab;
    const firstStem = core.siteStem(core.cleanHost(list[0].host || list[0].url)) || core.cleanHost(list[0].host || list[0].url);
    tab.chain = { sites: list, idx: 0, title, year: year ?? '', active: true, timer: null, triedStems: new Set(firstStem ? [firstStem] : []) };
    tab.searchTitle = list[0].search ? (list[0].query ?? title) : '';
    tab.searchYear = year ?? '';
    if (!showWin && tab.wc && !tab.wc.isDestroyed()) {
      tab.wc.on('did-finish-load', () => {
        if (!tab.chain?.active || tab.parked || siteWin.isDestroyed() || siteWin.isVisible()) return;
        tab.wc.executeJavaScript(CHALLENGE_PROBE_JS, true).then((info) => {
          if (info && !siteWin.isDestroyed() && (info.form || CHALLENGE_RE.test(`${info.title} ${info.text}`))) {
            siteWin.show();
          }
        }).catch(() => undefined);
      });
    }
    deps.sendWin('easyplay:chain-progress', { idx: 0, total: list.length, host: list[0].host });
    armChainTimer(tab, 30000);
    return siteWin;
  }

  // ponytail: keyed on array identity+length; main replaces lateHostsCache wholesale.
  let lateHostsJsCache = { src: null, len: -1, js: '[]' };
  function buildSiteBootstrapJs(lateHosts) {
    const len = Array.isArray(lateHosts) ? lateHosts.length : -1;
    if (lateHostsJsCache.src !== lateHosts || lateHostsJsCache.len !== len) {
      const safeLate = Array.isArray(lateHosts)
        ? lateHosts.filter((h) => typeof h === 'string' && h.length <= 128 && !HAS_CTRL_OR_NUL_RE.test(h)).slice(0, 500)
        : [];
      lateHostsJsCache = { src: lateHosts, len, js: safeJsonForJs(safeLate) };
    }
    return `(() => { try { if (!Array.isArray(window.__apLate)) window.__apLate = ${lateHostsJsCache.js}; if (!window.__epDialogsSuppressed) { window.__epDialogsSuppressed = 1; window.open = () => null; window.alert = () => undefined; window.confirm = () => false; window.prompt = () => null; } } catch {} })();`;
  }

  function injectFrame(frame, racing = false) {
    const { frameJs, rolesJs, spatnavJs } = getSiteAssets();
    if (!frameJs || !frame || typeof frame.executeJavaScript !== 'function') return;
    try {
      const extras = racing ? '' : `${rolesJs || ''};${spatnavJs || ''};`;
      const raceFlag = racing ? 'window.__epRacing=1;' : '';
      const bundled = `if(!window.__epFrameInjected){window.__epFrameInjected=1;${raceFlag}${buildSiteBootstrapJs(deps.getLateHostsCache())};${extras}${frameJs}}`;
      frame.executeJavaScript(bundled, true).catch(() => undefined);
      if (Array.isArray(frame.frames)) for (const child of frame.frames) injectFrame(child, racing);
    } catch {}
  }

  function injectInteractiveExtras(frame) {
    const { rolesJs, spatnavJs } = getSiteAssets();
    if ((!rolesJs && !spatnavJs) || !frame || typeof frame.executeJavaScript !== 'function') return;
    try {
      const js = `if(!window.__epInteractiveInjected){window.__epInteractiveInjected=1;window.__epRacing=0;${rolesJs || ''};${spatnavJs || ''}}`;
      frame.executeJavaScript(js, true).catch(() => undefined);
      if (Array.isArray(frame.frames)) for (const child of frame.frames) injectInteractiveExtras(child);
    } catch {}
  }

  function attachSessionHandlers(ses) {
    const Sniffer = getSniffer();
    try { ses.setPermissionRequestHandler((_wc, _perm, cb) => cb(false)); } catch {}
    try { if (typeof ses.setPermissionCheckHandler === 'function') ses.setPermissionCheckHandler(() => false); } catch {}

    ses.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] }, (details, callback) => {
      const tab = siteTabs.get(details.webContentsId);
      const reqUrl = parseAllowedSiteUrl(details.url);
      if (!reqUrl) { if (tab) tab.blocked++; return callback({ cancel: true }); }
      if (!tab || tab.parked) return callback({ cancel: false });
      const reqHost = reqUrl.hostname.toLowerCase();
      const reqHostNoWww = reqHost.startsWith('www.') ? reqHost.slice(4) : reqHost;
      const ownerHost = tab.ownerHost !== undefined ? tab.ownerHost : safeHost(tab.pageUrl);
      const rules = tab.siteRules || {};
      const exempt = (ownerHost && rules[ownerHost]?.adblock === false) || rules[reqHost]?.adblock === false || rules[reqHostNoWww]?.adblock === false;
      const blocked = !exempt && (core.isBlockedUrl(details.url) || tab.blocklist.blocked(reqHost));
      if (blocked) { tab.blocked++; return callback({ cancel: true }); }
      if (tab.lightweight) {
        const { resourceType: rt, url: u } = details;
        if (
          LW_RT_BLOCK.has(rt) ||
          (tab.racing && rt === 'stylesheet') ||
          (rt === 'image' && !core.isLikelyMediaUrl(u)) ||
          LW_EXT_RE.test(u) ||
          LW_TRACKER_RE.test(u) ||
          (LW_SEG_RE.test(u) && !LW_MEDIA_EXT_RE.test(u))
        ) {
          return callback({ cancel: true });
        }
      }
      callback({ cancel: false });
    });

    ses.webRequest.onHeadersReceived({ urls: ['http://*/*', 'https://*/*'] }, (details, callback) => {
      const cachedReqH = takeReqHeaders(details.id);
      const tab = siteTabs.get(details.webContentsId);
      if (tab && !tab.parked && Sniffer && details.url && details.url !== tab.pageUrl && (details.statusCode ?? 200) < 400) {
        const p = details.url.split('?')[0].toLowerCase();
        const rh = details.responseHeaders ?? {};
        const rhKeys = Object.keys(rh);
        const getH = (k) => {
          for (let i = 0; i < rhKeys.length; i++) {
            const key = rhKeys[i];
            if (key.toLowerCase() === k) {
              const v = rh[key];
              return String(Array.isArray(v) ? v[0] : v);
            }
          }
          return '';
        };
        const ct = getH('content-type').toLowerCase();
        const pageRef = tab.ownerOrigin !== undefined ? tab.ownerOrigin : safeOrigin(tab.pageUrl);
        const hdrs = { 'user-agent': SITE_UA, ...(pageRef ? { referer: pageRef } : {}), ...(cachedReqH || {}) };
        if (/mpegurl/i.test(ct) || /application\/dash\+xml/i.test(ct)) {
          const isDash = /dash\+xml/i.test(ct);
          tab.sniffer.manifest(details.url, isDash, hdrs);
          if (tab.racing) {
            if (!PROMO_PATH_RE.test(p) && !core.isTrailerOrPromoUrl(details.url)) {
              pushCaptured(tab, { url: details.url, dash: isDash, headers: hdrs });
            }
          } else {
            captureBest(tab);
          }
        } else if (VIDEO_EXT_RE.test(p) || VIDEO_CT_RE.test(ct)) {
          const range = getH('content-range');
          const size = range.includes('/') ? Number(range.slice(range.lastIndexOf('/') + 1).trim()) || 0 : Number(getH('content-length')) || 0;
          if (size > 0 && tab.sniffer.noteMovieSize(details.url, size, hdrs)) {
            if (tab.racing) pushCaptured(tab, { url: details.url, dash: false, headers: hdrs });
            else captureBest(tab);
          }
        } else if (core.isLikelyMediaUrl(details.url)) {
          tab.sniffer.request(details.url, hdrs, (hit) => pushCaptured(tab, hit));
          if (tab.racing && !/\.(vtt|srt|mp4|mkv|webm)$/i.test(p) && !PROMO_PATH_RE.test(p) && !core.isTrailerOrPromoUrl(details.url)) {
            pushCaptured(tab, { url: details.url, dash: /\.mpd$/i.test(p), headers: hdrs });
          } else {
            captureBest(tab);
          }
        }
      }
      callback({ cancel: false });
    });

    ses.webRequest.onBeforeSendHeaders({ urls: ['http://*/*', 'https://*/*'] }, (details, callback) => {
      const tab = siteTabs.get(details.webContentsId);
      if (!tab || tab.parked) return callback({ requestHeaders: details.requestHeaders || {} });
      const headers = { ...details.requestHeaders };
      if (!headers['user-agent'] && !headers['User-Agent']) headers['user-agent'] = SITE_UA;
      const ref = tab.ownerOrigin !== undefined ? tab.ownerOrigin : safeOrigin(tab.pageUrl);
      if (ref && !headers.Referer && !headers.referer && isSameOriginUrl(details.url, ref)) headers.Referer = `${ref}/`;
      if (Sniffer) {
        const capturedHeaders = {};
        for (const [k, v] of Object.entries(headers)) {
          const kk = k.toLowerCase();
          if (kk === 'referer' || kk === 'origin' || kk === 'cookie' || kk === 'user-agent') {
            const val = Array.isArray(v) ? v[0] : v;
            if (typeof val === 'string' && val) capturedHeaders[kk] = val;
          }
        }
        if (Object.keys(capturedHeaders).length) cacheReqHeaders(details.id, capturedHeaders);
      }
      callback({ requestHeaders: headers });
    });

    const clearReqHdr = (details) => { if (details?.id !== undefined && details?.id !== null) reqHeadersById.delete(details.id); };
    if (typeof ses.webRequest.onCompleted === 'function') ses.webRequest.onCompleted({ urls: ['http://*/*', 'https://*/*'] }, clearReqHdr);
    if (typeof ses.webRequest.onErrorOccurred === 'function') ses.webRequest.onErrorOccurred({ urls: ['http://*/*', 'https://*/*'] }, clearReqHdr);
  }

  function releaseRaceWindow(sw) {
    if (!sw || sw.isDestroyed?.()) return;
    const wc = sw.webContents;
    const tab = wc ? siteTabs.get(wc.id) : null;
    if (!tab || raceWinPool.length >= RACE_POOL_MAX || raceWinPool.includes(sw)) {
      destroyWin(sw);
      return;
    }
    try { tab.detachRaceListeners?.(); } catch {}
    tab.detachRaceListeners = null;
    clearTabTimers(tab);
    stopChain(tab);
    if (chainTab === tab) chainTab = null;
    tab.sniffer?.fresh?.();
    Object.assign(tab, {
      captured: [], blocked: 0, sites: [], siteUrl: 'about:blank',
      autoTitle: '', autoChosen: false, autoHanded: '',
      searchTitle: '', searchYear: '', pickOnlyTitle: '',
      chain: null, onStream: null, videoDims: null,
      got4k: false, parked: true, racing: true, lightweight: true,
      rearmFastPlay: null, armAutoStart: null
    });
    setTabPageUrl(tab, 'about:blank');
    try { wc.setAudioMuted?.(true); } catch {}
    try { if (typeof sw.hide === 'function') sw.hide(); } catch {}
    try {
      if (typeof wc.loadURL === 'function') wc.loadURL('about:blank');
      else sw.loadURL?.('about:blank');
    } catch {}
    raceWinPool.push(sw);
  }

  function acquireRaceWindow() {
    while (raceWinPool.length > 0) {
      const sw = raceWinPool.pop();
      if (sw && !sw.isDestroyed?.() && sw.webContents && !sw.webContents.isDestroyed?.()) return sw;
    }
    return null;
  }

  function openSiteWindow(url, opts = {}) {
    const autoPlay = opts.autoPlay !== false;
    const autoStart = opts.autoStart !== undefined ? Boolean(opts.autoStart) : Boolean(opts.title);
    const isRacing = Boolean(opts.racing);
    if (autoStart && !opts.keepHidden) pruneHiddenSiteWins();

    let siteWin = isRacing ? acquireRaceWindow() : null;
    const reused = Boolean(siteWin);
    if (!siteWin) {
      const siteIcon = deps.resolveAppIcon();
      siteWin = new BrowserWindow({
        width: 1240, height: 820, show: opts.show !== false, title: 'easyPLAY — site browser',
        ...(siteIcon ? { icon: siteIcon } : {}), autoHideMenuBar: true,
        webPreferences: {
          partition: SITE_PARTITION, contextIsolation: true, nodeIntegration: false, sandbox: true,
          ...(isRacing ? { backgroundThrottling: false } : {}),
          preload: path.join(baseDir, 'site-preload.cjs')
        }
      });
    }
    const wc = siteWin.webContents;
    if (isRacing) { try { wc.setAudioMuted?.(true); } catch {} }
    if (!reused) {
      const blockUnsafeSiteNav = (ev, u) => { if (!HTTP_RE.test(String(u || '')) || isBlockedSiteRequestUrl(u)) ev.preventDefault(); };
      wc.setWindowOpenHandler(() => ({ action: 'deny' }));
      wc.on('will-navigate', blockUnsafeSiteNav);
      wc.on('will-redirect', blockUnsafeSiteNav);
    }

    const SnifferCtor = getSniffer();
    const tab = reused && siteTabs.get(wc.id) ? siteTabs.get(wc.id) : {
      wc, win: siteWin, timers: [], actionTimers: []
    };
    clearTabTimers(tab);
    Object.assign(tab, {
      captured: [], blocked: 0, wc, win: siteWin, siteUrl: url, pageUrl: url, ownerHost: '', ownerOrigin: '',
      blocklist: opts.blocklist ?? { blocked: () => false }, siteRules: opts.siteRules ?? null, meta: opts.meta ?? null, playerMode: opts.playerMode || 'auto',
      sniffer: SnifferCtor ? new SnifferCtor() : DUMMY_SNIFFER, sites: [], autoPlay, autoStart,
      autoTitle: String(opts.title ?? ''), autoChosen: false, autoHanded: '',
      searchTitle: String(opts.search ?? ''), searchYear: String(opts.year ?? ''), pickOnlyTitle: '',
      chain: null, timers: [], actionTimers: [], lightweight: Boolean(opts.lightweight), racing: isRacing,
      racingOnly: isRacing, got4k: false, parked: false, videoDims: null,
      onStream: typeof opts.onStream === 'function' ? opts.onStream : null
    });
    setTabPageUrl(tab, url);
    siteTabs.set(wc.id, tab);

    const resolveFrame = (isMainFrame, pid, rid) => {
      try {
        if (typeof webFrameMain?.fromId === 'function') {
          const f = webFrameMain.fromId(pid, rid);
          if (f) return f;
        } else if (typeof wc.frameAt === 'function') {
          const f = wc.frameAt(pid, rid);
          if (f) return f;
        }
      } catch {}
      return isMainFrame ? wc.mainFrame : null;
    };

    const listeners = [];
    const listen = (ev, fn) => { wc.on(ev, fn); listeners.push([ev, fn]); };
    tab.detachRaceListeners = () => {
      for (const [ev, fn] of listeners) {
        try { wc.removeListener?.(ev, fn); } catch {}
      }
      listeners.length = 0;
    };

    listen('dom-ready', () => { if (!tab.parked) try { if (wc.mainFrame) injectFrame(wc.mainFrame, Boolean(tab.racing)); } catch {} });
    listen('did-frame-navigate', (_e, _u, _httpCode, _httpStatus, isMainFrame, pid, rid) => {
      if (tab.parked) return;
      const frame = resolveFrame(isMainFrame, pid, rid);
      if (frame) injectFrame(frame, Boolean(tab.racing));
    });
    listen('did-frame-finish-load', (_e, isMainFrame, pid, rid) => {
      if (tab.parked) return;
      const frame = resolveFrame(isMainFrame, pid, rid);
      if (frame) injectFrame(frame, Boolean(tab.racing));
      if (!isMainFrame) {
        addActionTimer(tab, () => { if (!tab.parked && !tab.autoHanded && !tab.got4k) execSite(tab.wc, "postMessage({fp:'probe'},'*')"); }, tab.lightweight ? 250 : 1200);
        for (const ms of [150, 800]) {
          addActionTimer(tab, () => { if (!tab.parked && !tab.autoHanded && !tab.got4k) execSite(tab.wc, "postMessage({fp:'play'},'*')"); }, ms);
        }
      }
    });
    listen('did-fail-load', (_e, code, _d, _u, isMain) => { if (!tab.parked && isMain && tab.chain?.active && code !== -3) chainNext(tab); });

    let armedNav = '';
    const schedulePlayAndServers = (slow) => {
      const fastLw = tab.lightweight && !slow;
      const playTimes = fastLw ? [50, 320, 900, 2000] : (slow ? [1500, 3500, 6000] : [200, 900, 2200]);
      for (const ms of playTimes) {
        addActionTimer(tab, () => { if (!tab.parked && !tab.got4k && (!fastLw || !tab.autoHanded)) execSite(wc, "postMessage({fp:'play'},'*')"); }, ms);
      }
      const srvTimes = fastLw ? [450, 1500] : (slow ? [2800, 5500] : [1200, 3000]);
      for (const ms of srvTimes) {
        addActionTimer(tab, () => { if (!tab.parked && !tab.got4k && (!fastLw || !tab.autoHanded)) execSite(wc, `postMessage({fp:'servers',gen:'${Date.now()}-${ms}'},'*')`); }, ms);
      }
    };
    tab.rearmFastPlay = () => {
      if (tab.parked || tab.got4k) return;
      clearActionTimers(tab);
      schedulePlayAndServers(false);
    };

    if (autoStart) {
      const armAutoStart = () => {
        if (tab.parked) return;
        const navKey = tab.pageUrl || url;
        if (armedNav === navKey) return;
        armedNav = navKey;
        const sq = tab.searchTitle ?? '';
        const pickQ = sq || tab.pickOnlyTitle || '';
        const { autoSearchJs } = getSiteAssets();
        if (pickQ && autoSearchJs) {
          const pickOnly = !sq;
          addTabTimer(tab, () => { if (!tab.parked) execSite(wc, `(${autoSearchJs})(${safeJsonForJs(pickQ)}, ${safeJsonForJs(tab.searchYear ?? '')}, ${pickOnly})`); }, pickOnly ? 300 : 1800);
        }
        const slow = Boolean(sq);
        schedulePlayAndServers(slow);
        if (tab.chain?.active) {
          clearTimeout(tab.chain.timer);
          tab.chain.timer = setTimeout(() => { if (!tab.sniffer.best() && !tab.sites.length) chainNext(tab); }, slow ? 12000 : 8000);
          addTabTimer(tab, () => {
            if (!tab.chain?.active || tab.autoHanded || tab.wc.isDestroyed()) return;
            wc.executeJavaScript(DEAD_PAGE_PROBE_JS, true).then((page) => {
              if (page && !page.video && tab.chain?.active && !tab.autoHanded && DEAD_PAGE_RE.test(String(page.text ?? ''))) chainNext(tab);
            }).catch(() => undefined);
          }, slow ? 4500 : 2500);
        }
      };
      tab.armAutoStart = armAutoStart;
      listen('dom-ready', armAutoStart);
      listen('did-finish-load', armAutoStart);
    }

    const onNav = (_e, navUrl) => {
      if (tab.parked) return;
      const prevUrl = tab.pageUrl;
      setTabPageUrl(tab, navUrl);
      if ((tab.searchTitle || tab.pickOnlyTitle) && navUrl && navUrl !== tab.siteUrl && navUrl !== prevUrl && !SEARCH_URL_RE.test(navUrl)) {
        tab.searchTitle = '';
        tab.pickOnlyTitle = '';
        if (tab.autoStart && tab.lightweight && !tab.got4k) tab.rearmFastPlay?.();
      }
      tab.autoHanded = '';
      tab.sniffer.rearm?.();
      tab.sniffer.page(navUrl);
    };
    listen('did-navigate', onNav);
    listen('did-navigate-in-page', onNav);
    if (!reused) {
      wc.on('destroyed', () => {
        clearTabTimers(tab);
        stopChain(tab);
        if (chainTab === tab) chainTab = null;
        const poolIdx = raceWinPool.indexOf(siteWin);
        if (poolIdx >= 0) raceWinPool.splice(poolIdx, 1);
        siteTabs.delete(wc.id);
      });
    }

    const ses = siteSession ?? session.fromPartition(SITE_PARTITION);
    void syncSiteProxy(ses, deps.getHandle()).finally(() => { if (!siteWin.isDestroyed() && !tab.parked && tab.siteUrl === url) siteWin.loadURL(url); });
    return siteWin;
  }

  async function attachSiteCookies(url, headers, signal) {
    if (headers.cookie) return;
    try {
      const ses = siteSession ?? session.fromPartition(SITE_PARTITION);
      const cookies = await Promise.race([ses.cookies.get({ url }), sleep(120, signal).then(() => [])]);
      if (Array.isArray(cookies) && cookies.length) headers.cookie = cookies.map((c) => `${c.name}=${c.value}`).join('; ');
    } catch {}
  }

  function createElectronBrowserDriver() {
    return {
      isAvailable: () => Boolean(BrowserWindow),
      promoteSession: (id) => {
        const sw = raceWins.get(String(id));
        if (!sw) return;
        raceWins.delete(String(id));
        if (sw.isDestroyed?.()) return;
        try { sw.webContents?.setAudioMuted?.(false); } catch {}
        const tab = siteTabs.get(sw.webContents.id);
        if (tab) {
          if (chainTab && chainTab !== tab) {
            stopChain(chainTab);
            destroyWin(chainTab.win);
          }
          Object.assign(tab, { racing: false, lightweight: false, parked: false, onStream: null });
          if (tab.racingOnly && tab.wc && !tab.wc.isDestroyed() && tab.wc.mainFrame) {
            tab.racingOnly = false;
            injectInteractiveExtras(tab.wc.mainFrame);
          }
          if (tab.captured?.length) tab.autoHanded = tab.captured[tab.captured.length - 1].url;
          chainTab = tab;
        }
      },
      closeSession: (id) => {
        const sw = raceWins.get(String(id));
        if (!sw) return;
        raceWins.delete(String(id));
        const tab = sw.webContents ? siteTabs.get(sw.webContents.id) : null;
        if (tab?.racing) releaseRaceWindow(sw);
        else destroyWin(sw);
      },
      raceSite: (item, opts) => new Promise((resolve) => {
        if (opts.signal?.aborted) return resolve(null);
        let done = false, finishing = false, bestLocal = null, siteWin = null, sessionId = '', deadTimer = null;
        const probed = new Set(), pending = [];
        const onDomReadyOrLoad = () => {
          if (done || finishing || opts.signal?.aborted || !siteWin || siteWin.isDestroyed()) return;
          siteWin.webContents.executeJavaScript(CHALLENGE_PROBE_JS, true).then((info) => {
            if (info && !done && !opts.signal?.aborted && (info.form || CHALLENGE_RE.test(`${info.title} ${info.text}`))) {
              opts.onChallenged?.();
              finalize();
            }
          }).catch(() => undefined);
        };
        const onFailLoad = (_ev, code, _d, _u, isMain) => { if (isMain && code !== -3) finish(pending.length > 0); };
        const onClosed = () => { raceWins.delete(sessionId); finalize(); };
        const detach = () => {
          opts.signal?.removeEventListener('abort', onAbort);
          if (siteWin && !siteWin.isDestroyed?.()) {
            try { siteWin.removeListener?.('closed', onClosed); } catch {}
            const w = siteWin.webContents;
            if (w && !w.isDestroyed?.()) {
              try { w.removeListener?.('dom-ready', onDomReadyOrLoad); } catch {}
              try { w.removeListener?.('did-finish-load', onDomReadyOrLoad); } catch {}
              try { w.removeListener?.('did-fail-load', onFailLoad); } catch {}
            }
          }
        };
        const finalize = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          if (deadTimer) clearTimeout(deadTimer);
          detach();
          if (bestLocal) {
            try { opts.onWin?.(bestLocal); } catch {}
          } else if (siteWin) {
            raceWins.delete(sessionId);
            opts.createdSessions?.delete(sessionId);
            releaseRaceWindow(siteWin);
            siteWin = null;
          }
          resolve(bestLocal);
        };
        const finish = (waitPending = false) => {
          if (done) return;
          if (waitPending && !finishing && pending.length > 0 && !opts.signal?.aborted) {
            finishing = true;
            clearTimeout(timer);
            if (deadTimer) clearTimeout(deadTimer);
            void Promise.race([Promise.allSettled(pending), sleep(900, opts.signal)]).then(finalize);
            return;
          }
          finalize();
        };
        const onAbort = () => finalize();
        opts.signal?.addEventListener('abort', onAbort, { once: true });
        const timer = setTimeout(() => finish(true), Math.max(1000, Number(opts.timeoutMs) || 9000));

        const handleCandidate = (entry, tab) => {
          if (!entry?.url || probed.has(entry.url) || opts.signal?.aborted) return;
          probed.add(entry.url);
          pending.push((async () => {
            const headers = entry.headers ? { ...entry.headers } : {};
            await attachSiteCookies(entry.url, headers, opts.signal);
            const cand = await opts.probeAndScore(
              { ...entry, headers, subtitles: tab.sniffer.subtitles() },
              { pageUrl: tab.pageUrl || item.url, siteSession: sessionId, allowBrowserFallback: true, timeoutMs: 1800 }
            );
            if (!cand) return;
            if (!bestLocal || cand.score > bestLocal.score) bestLocal = cand;
            if (cand.qualityHeight >= 2160) markTabGot4k(tab);
            opts.onCandidate?.(cand);
            const tabPeak = opts.maxQuality > 0 ? Math.min(opts.maxQuality, 2160) : 2160;
            const tabInstant = item.has4k && tabPeak >= 2160 ? cand.qualityHeight >= 2160 : cand.qualityHeight >= Math.min(tabPeak, 1080);
            if (tabInstant) finish(true);
            else if (item.has4k && tabPeak >= 2160 && !tab.got4k) {
              // Give 4K sites a brief window for ep:servers to switch to a 4K option before closing
              setTimeout(() => { if (!done && !finishing && !tab.got4k) finish(false); }, 2500);
            }
          })().catch(() => undefined));
        };

        const handleCtx = deps.getHandle()?.ctx;
        siteWin = openSiteWindow(item.url, {
          blocklist: handleCtx?.blocklist,
          siteRules: handleCtx?.settings?.get?.()?.siteRules ?? {},
          autoPlay: true, autoStart: true,
          title: opts.title ? `${opts.title} · ${item.host}` : item.host,
          search: item.search ? (item.query ?? opts.title) : '',
          year: opts.year, meta: currentRaceMeta,
          show: false, keepHidden: true, lightweight: true, racing: true, onStream: handleCandidate
        });
        sessionId = String(siteWin.id);
        raceWins.set(sessionId, siteWin);
        opts.createdSessions?.add(sessionId);
        const wc = siteWin.webContents;

        wc.on('dom-ready', onDomReadyOrLoad);
        wc.on('did-finish-load', onDomReadyOrLoad);
        wc.once('did-fail-load', onFailLoad);
        siteWin.once('closed', onClosed);
        deadTimer = setTimeout(() => {
          if (done || finishing || bestLocal || pending.length > 0 || opts.signal?.aborted || !siteWin || siteWin.isDestroyed()) return;
          const curTab = siteTabs.get(wc.id);
          if (curTab?.captured?.length) return;
          wc.executeJavaScript(DEAD_PAGE_PROBE_JS, true).then((page) => {
            if (page && !page.video && !done && !bestLocal && !pending.length && !opts.signal?.aborted && DEAD_PAGE_RE.test(String(page.text ?? ''))) {
              finalize();
            }
          }).catch(() => undefined);
        }, 1600);
      })
    };
  }

  async function resolveRaceDebridStreams(handleCtx, title, season, episode, signal) {
    const debrid = handleCtx?.debrid;
    const cleaned = String(title || '').trim();
    if (!debrid || !cleaned || !debrid.hasEnabledProvider?.() || signal?.aborted) return undefined;
    try {
      const work = (async () => {
        const matches = await debrid.resolveForTitle(cleaned, season, episode);
        const ready = matches
          .filter((m) => m.status === 'ready')
          .sort((a, b) => {
            const ah = core.inferHeightFromTextLoose(String(a.name || '')) || 0;
            const bh = core.inferHeightFromTextLoose(String(b.name || '')) || 0;
            return (bh - ah) || ((Number(b.sizeBytes || 0)) - (Number(a.sizeBytes || 0)));
          })
          .slice(0, 4);
        if (!ready.length) return undefined;
        const settled = await Promise.allSettled(ready.map(async (item) => {
          let url = item.streamUrl;
          if (!url && item.link) url = (await debrid.unrestrictUrl(item.provider, item.link)).url;
          if (!url || !HTTP_RE.test(url)) return null;
          return {
            url, label: item.name, provider: item.provider,
            ...(item.sizeBytes ? { sizeBytes: item.sizeBytes } : {}),
            ...(item.meta ? { meta: item.meta } : {})
          };
        }));
        const out = [];
        for (const r of settled) if (r.status === 'fulfilled' && r.value) out.push(r.value);
        return out.length ? out : undefined;
      })();
      return await Promise.race([work.catch(() => undefined), sleep(2000, signal).then(() => undefined)]);
    } catch {
      return undefined;
    }
  }

  function buildRaceReq(payload, opts, settingsNow, signal) {
    const rawSites = Array.isArray(payload?.sites)
      ? payload.sites.filter((s) => s && typeof s.url === 'string' && HTTP_RE.test(s.url) && !isBlockedSiteRequestUrl(s.url))
      : [];
    const stickyKey = [payload?.titleKey, payload?.imdb, payload?.tmdb].find((k) => k && settingsNow.titleSources?.[k]);
    const sticky = stickyKey ? settingsNow.titleSources[stickyKey] : null;
    const sameTarget = Boolean(sticky && (!payload?.titleKey || String(stickyKey) === payload.titleKey));
    const rawPrefUrl = payload?.preferredUrl || (sameTarget ? sticky?.pageUrl || sticky?.siteUrl || '' : '');
    const preferredUrl = rawPrefUrl && HTTP_RE.test(rawPrefUrl) && !isBlockedSiteRequestUrl(rawPrefUrl) ? rawPrefUrl : undefined;
    const streamAddons = (Array.isArray(payload?.streamAddons) ? payload.streamAddons : (Array.isArray(settingsNow.streamAddons) ? settingsNow.streamAddons : []))
      .filter((u) => typeof u === 'string' && HTTP_RE.test(u));
    const maxQuality = Number(payload?.maxQuality ?? settingsNow.maxQuality ?? 0) || 0;
    const autoPlayProfile = (payload?.autoPlayProfile && typeof payload.autoPlayProfile === 'object')
      ? payload.autoPlayProfile
      : (settingsNow.autoPlayProfile && typeof settingsNow.autoPlayProfile === 'object' ? settingsNow.autoPlayProfile : undefined);
    const cacheKey = String(payload?.cacheKey ?? '');
    const enumerate = Boolean(payload?.enumerate);
    const season = payload?.season !== undefined && Number(payload.season) ? Number(payload.season) : undefined;
    const episode = payload?.episode !== undefined && Number(payload.episode) ? Number(payload.episode) : undefined;
    const reqConc = Number(settingsNow.raceConcurrency ?? 0) || 0;
    return {
      sites: rawSites,
      title: payload?.title ? String(payload.title) : undefined,
      year: payload?.year ? String(payload.year) : undefined,
      imdb: payload?.imdb ? String(payload.imdb) : undefined,
      tmdb: payload?.tmdb ? String(payload.tmdb) : undefined,
      mediaType: payload?.mediaType === 'series' ? 'series' : payload?.mediaType === 'movie' ? 'movie' : undefined,
      season,
      episode,
      streamAddons,
      // The renderer races through the main process, not the HTTP route, so it has to carry the
      // same loopback policy: an install that opted in with EASYPLAY_ALLOW_LOOPBACK_PROXY=1 (the
      // end-user QA harness runs its fixture addon on 127.0.0.1) must not have that addon filtered.
      ...(process.env.EASYPLAY_ALLOW_LOOPBACK_PROXY === '1' ? { allowLoopback: true } : {}),
      ...(autoPlayProfile ? { autoPlayProfile } : {}),
      ...(Array.isArray(payload?.debridStreams) ? { debridStreams: payload.debridStreams } : {}),
      cacheKey: cacheKey || undefined,
      preferredHost: payload?.preferredHost || sticky?.host || undefined,
      preferredUrl,
      skipSticky: Boolean(payload?.skipSticky),
      manualFirst: Boolean(payload?.manualFirst),
      forceFresh: Boolean(payload?.forceFresh),
      maxQuality: maxQuality || undefined,
      concurrency: opts.warm ? (os.totalmem() >= 8 * 1024 ** 3 ? 4 : 3) : (payload?.concurrency !== undefined ? Number(payload.concurrency) : (reqConc >= 1 ? reqConc : (os.totalmem() >= 8 * 1024 ** 3 ? 5 : 4))),
      perSiteTimeoutMs: payload?.perSiteTimeoutMs !== undefined ? Number(payload.perSiteTimeoutMs) : undefined,
      graceMs: payload?.graceMs !== undefined ? Number(payload.graceMs) : undefined,
      hdSettleMs: payload?.hdSettleMs !== undefined ? Number(payload.hdSettleMs) : undefined,
      stickyHedgeMs: payload?.stickyHedgeMs !== undefined ? Number(payload.stickyHedgeMs) : undefined,
      enumerate,
      minQuality: payload?.minQuality ? Number(payload.minQuality) : undefined,
      onlyQualities: Array.isArray(payload?.onlyQualities) ? payload.onlyQualities.map(Number) : undefined,
      maxResults: payload?.maxResults ? Number(payload.maxResults) : undefined,
      enumerateBudgetMs: payload?.enumerateBudgetMs ? Number(payload.enumerateBudgetMs) : undefined,
      raceBudgetMs: payload?.raceBudgetMs ? Number(payload.raceBudgetMs) : undefined,
      signal
    };
  }

  function startDesktopRace(payload, opts = {}) {
    const t0 = Date.now();
    const fallbackId = `drace-${t0}-${Math.random().toString(36).slice(2, 7)}`;
    const handleCtx = deps.getHandle()?.ctx;
    const racer = handleCtx?.racer;
    const ac = new AbortController();
    const state = { warm: Boolean(opts.warm) };
    const cacheKey = String(payload?.cacheKey ?? '');

    if (!racer) {
      return {
        id: fallbackId, cacheKey, state,
        get aborted() { return ac.signal.aborted; },
        cancel: () => ac.abort(),
        promise: Promise.resolve({ ok: false, raceId: fallbackId, backups: [], tried: 0, elapsedMs: Date.now() - t0, error: 'No candidate sites' })
      };
    }

    if (typeof racer.setBrowserDriver === 'function' && !driverInstalled) {
      racer.setBrowserDriver(createElectronBrowserDriver());
      driverInstalled = true;
    }

    const settingsNow = handleCtx?.settings?.get?.() ?? {};
    const raceReq = buildRaceReq(payload, opts, settingsNow, ac.signal);
    if (!raceReq.debridStreams && raceReq.title && !ac.signal.aborted) {
      raceReq.resolveDebridStreams = (sig) =>
        resolveRaceDebridStreams(handleCtx, raceReq.title, raceReq.season, raceReq.episode, sig)
          .then((x) => (Array.isArray(x) ? x : []))
          .catch(() => []);
    }

    if (state.warm) {
      currentRaceMeta = payload?.meta ?? currentRaceMeta;
      const warmRes = racer.warmRace(raceReq);
      const raceId = warmRes?.raceId || fallbackId;
      if (warmRes?.started && warmRes.raceId) {
        if (warmRaceIds.size >= 32) {
          const oldest = warmRaceIds.values().next().value;
          if (oldest) warmRaceIds.delete(oldest);
        }
        warmRaceIds.add(warmRes.raceId);
      }
      const entry = {
        id: raceId, cacheKey, state, warmResult: warmRes,
        get aborted() { return ac.signal.aborted; },
        cancel: () => {
          ac.abort();
          if (warmRes?.raceId) {
            warmRaceIds.delete(warmRes.raceId);
            racer.cancel?.(warmRes.raceId);
          }
        },
        promise: Promise.resolve({ ok: Boolean(warmRes?.cached), raceId, backups: [], tried: 0, elapsedMs: Date.now() - t0 })
      };
      return entry;
    }

    pruneHiddenSiteWins();
    currentRaceMeta = payload?.meta ?? null;
    const entry = {
      id: fallbackId, cacheKey, state,
      get aborted() { return ac.signal.aborted; },
      cancel: () => {
        ac.abort();
        for (const [wid, sw] of [...raceWins.entries()]) {
          raceWins.delete(wid);
          const tab = sw.webContents ? siteTabs.get(sw.webContents.id) : null;
          if (tab?.racing) releaseRaceWindow(sw);
          else destroyWin(sw);
        }
      },
      promise: null
    };
    entry.promise = (async () => {
      try {
        return await racer.race(raceReq);
      } finally {
        ac.abort();
        if (activeRace?.id === entry.id) activeRace = null;
        if (warmRaceHandle?.id === entry.id) warmRaceHandle = null;
      }
    })();
    return entry;
  }

  function cancelRaces(keepId = '') {
    if (activeRace && activeRace.id !== keepId) { try { activeRace.cancel(); } catch {} activeRace = null; }
    if (warmRaceHandle && warmRaceHandle.id !== keepId) { try { warmRaceHandle.cancel(); } catch {} warmRaceHandle = null; }
  }

  function closeSiteTabsAndRaces() {
    cancelRaces();
    stopChain(chainTab);
    chainTab = null;
    while (raceWinPool.length > 0) destroyWin(raceWinPool.pop());
    for (const tab of [...siteTabs.values()]) { clearTabTimers(tab); destroyWin(tab.win); }
    siteTabs.clear();
    for (const [wid, sw] of [...raceWins.entries()]) { destroyWin(sw); raceWins.delete(wid); }
    reqHeadersById.clear();
  }

  return {
    siteTabs,
    getSiteSession: () => siteSession,
    setSiteSession: (s) => { siteSession = s; },
    getChainTab: () => chainTab,
    clearChainTab: () => { chainTab = null; },
    getActiveRace: () => activeRace,
    setActiveRace: (r) => { activeRace = r; },
    getWarmRaceHandle: () => warmRaceHandle,
    setWarmRaceHandle: (r) => { warmRaceHandle = r; },
    isWarmRaceId: (id) => Boolean(id && warmRaceIds.has(id)),
    clearWarmRaceId: (id) => { if (id) warmRaceIds.delete(id); },
    eachSiteTab,
    showSiteWins,
    stopChain,
    destroyWin,
    execSite,
    serializeCaptured,
    captureBest,
    recordManifest,
    syncSiteProxy,
    pushCaptured,
    armChainTimer,
    chainNext,
    startSiteChain,
    injectFrame,
    attachSessionHandlers,
    openSiteWindow,
    createElectronBrowserDriver,
    startDesktopRace,
    cancelRaces,
    closeSiteTabsAndRaces
  };
}

module.exports = {
  setTabPageUrl,
  createSiteBrowser
};
