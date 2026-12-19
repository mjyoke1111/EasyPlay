/* eslint-disable */
'use strict';

const fs = require('fs');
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
  safeJsonForJs
} = require('./security.cjs');

const DUMMY_SNIFFER = Object.freeze({
  request() {}, manifest() {}, confirmedVideo: () => false, noteMovieSize: () => false,
  subtitle() {}, best: () => null, subtitles: () => [], switching() {}, rearm() {}, page() {}, fresh() {}
});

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
const sleep = (ms, signal) => new Promise((resolve) => {
  if (signal?.aborted) return resolve();
  const onAbort = () => { clearTimeout(t); resolve(); };
  const t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
  signal?.addEventListener('abort', onAbort, { once: true });
});

function createSiteBrowser(deps) {
  const { BrowserWindow, session, webFrameMain } = deps.electron;
  const baseDir = deps.baseDir;
  const siteTabs = new Map();
  const raceWins = new Map();
  const warmRaceIds = new Set();

  let siteSession = null;
  let lastProxyKey = '';
  let chainTab = null;
  let activeRace = null;
  let warmRaceHandle = null;
  let siteAssetsCache = null;
  let driverInstalled = false;
  let currentRaceMeta = null;

  const getSniffer = () => deps.loadServerModule('sniffer.js')?.Sniffer ?? null;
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

  const clearTabTimers = (tab) => { for (const tm of tab.timers) clearTimeout(tm); tab.timers.length = 0; };
  const addTabTimer = (tab, fn, ms) => tab.timers.push(setTimeout(fn, ms));
  const eachSiteTab = (fn) => { for (const tab of siteTabs.values()) fn(tab); };
  const showSiteWins = () => eachSiteTab((t) => { if (t.win && !t.win.isDestroyed()) { t.win.show(); t.win.focus(); } });
  const pruneHiddenSiteWins = () => {
    for (const old of [...siteTabs.values()]) {
      if (!old.racing && old.autoPlay && old.win && !old.win.isDestroyed() && !old.win.isVisible()) destroyWin(old.win);
    }
  };
  const stopChain = (tab) => { if (tab?.chain) { tab.chain.active = false; clearTimeout(tab.chain.timer); } };
  const serializeCaptured = () => { const out = []; for (const tab of siteTabs.values()) out.push(...tab.captured); return out; };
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
    if (!hit?.url || isBlockedSiteRequestUrl(hit.url) || tab.captured.some((s) => s.url === hit.url) || (serverOrigin && isSameOriginUrl(hit.url, serverOrigin))) return;
    const pageOrigin = tab.ownerOrigin !== undefined ? tab.ownerOrigin : safeOrigin(tab.pageUrl);
    const hitH = hit.headers && typeof hit.headers === 'object' ? hit.headers : {};
    const effReferer = hitH.referer || pageOrigin;
    const effOrigin = hitH.origin || (effReferer ? safeOrigin(effReferer) : '') || pageOrigin;
    const detected = core.detectStreamType(hit.url);
    const entry = {
      url: hit.url,
      type: hit.dash ? 'dash' : detected === 'unknown' ? (String(hit.url).toLowerCase().includes('.flv') ? 'ts' : 'hls') : detected,
      label: 'Captured',
      headers: { 'user-agent': SITE_UA, ...hitH, ...(effReferer ? { referer: effReferer } : {}), ...(effOrigin ? { origin: effOrigin } : {}) }
    };
    tab.captured.push(entry);
    if (!tab.racing) execSite(tab.wc, `if (window.__easyplayCount) window.__easyplayCount.textContent = '${tab.captured.length} streams · easyPLAY browser';`);
    try { tab.onStream?.(entry, tab); } catch {}
    const win = deps.getWin();
    if (tab.racing || !win || win.isDestroyed()) return;
    deps.sendWin('easyplay:captured-streams', serializeCaptured());
    const host = tab.ownerHost !== undefined ? tab.ownerHost : safeHost(tab.pageUrl);
    if (!tab.autoPlay || (host && tab.siteRules?.[host]?.nativePlayer === false) || hit.url === tab.autoHanded) return;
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
    tab.chain.idx += 1;
    if (tab.chain.idx >= sites.length) {
      tab.chain.active = false;
      deps.sendWin('easyplay:chain-done', { ok: false });
      try { if (tab.win && !tab.win.isDestroyed()) tab.win.close(); } catch {}
      return;
    }
    const site = sites[tab.chain.idx];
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

  function startSiteChain(list, title, year, blocklist, siteRules, meta) {
    if (chainTab) { stopChain(chainTab); destroyWin(chainTab.win); }
    const siteWin = openSiteWindow(list[0].url, { blocklist, siteRules: siteRules ?? {}, autoPlay: true, title: `${title} · ${list[0].host}`, meta: meta ?? null });
    const tab = siteTabs.get(siteWin.webContents.id);
    chainTab = tab;
    tab.chain = { sites: list, idx: 0, title, year: year ?? '', active: true, timer: null };
    tab.searchTitle = list[0].search ? (list[0].query ?? title) : '';
    tab.searchYear = year ?? '';
    deps.sendWin('easyplay:chain-progress', { idx: 0, total: list.length, host: list[0].host });
    armChainTimer(tab, 30000);
    return siteWin;
  }

  function buildSiteBootstrapJs(lateHosts) {
    const safeLate = Array.isArray(lateHosts)
      ? lateHosts.filter((h) => typeof h === 'string' && h.length <= 128 && !HAS_CTRL_OR_NUL_RE.test(h)).slice(0, 500)
      : [];
    return `(() => { try { if (!Array.isArray(window.__apLate)) window.__apLate = ${safeJsonForJs(safeLate)}; if (!window.__epDialogsSuppressed) { window.__epDialogsSuppressed = 1; window.open = () => null; window.alert = () => undefined; window.confirm = () => false; window.prompt = () => null; } } catch {} })();`;
  }

  function injectFrame(frame) {
    const { frameJs, rolesJs, spatnavJs } = getSiteAssets();
    if (!frameJs || !frame || typeof frame.executeJavaScript !== 'function') return;
    try {
      const bundled = `if(!window.__epFrameInjected){window.__epFrameInjected=1;${buildSiteBootstrapJs(deps.getLateHostsCache())};${rolesJs || ''};${spatnavJs || ''};${frameJs}}`;
      frame.executeJavaScript(bundled, true).catch(() => undefined);
      if (Array.isArray(frame.frames)) for (const child of frame.frames) injectFrame(child);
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
      if (!tab) return callback({ cancel: false });
      const reqHost = reqUrl.hostname.toLowerCase();
      const reqHostNoWww = reqHost.startsWith('www.') ? reqHost.slice(4) : reqHost;
      const ownerHost = tab.ownerHost !== undefined ? tab.ownerHost : safeHost(tab.pageUrl);
      const rules = tab.siteRules || {};
      const exempt = (ownerHost && rules[ownerHost]?.adblock === false) || rules[reqHost]?.adblock === false || rules[reqHostNoWww]?.adblock === false;
      const blocked = !exempt && (core.isBlockedUrl(details.url) || tab.blocklist.blocked(reqHost));
      if (blocked) { tab.blocked++; return callback({ cancel: true }); }
      if (tab.lightweight) {
        const { resourceType: rt, url: u } = details;
        if (LW_RT_BLOCK.has(rt) || (rt === 'image' && !core.isImageStreamUrl(u) && !core.isLikelyMediaUrl(u)) || LW_EXT_RE.test(u) || LW_TRACKER_RE.test(u) || (LW_SEG_RE.test(u) && !LW_MEDIA_EXT_RE.test(u))) {
          return callback({ cancel: true });
        }
      }
      callback({ cancel: false });
    });

    ses.webRequest.onHeadersReceived({ urls: ['http://*/*', 'https://*/*'] }, (details, callback) => {
      const tab = siteTabs.get(details.webContentsId);
      if (tab && Sniffer && details.url && details.url !== tab.pageUrl) {
        const p = details.url.split('?')[0].toLowerCase();
        const rh = details.responseHeaders ?? {};
        const getH = (k) => { const key = Object.keys(rh).find((x) => x.toLowerCase() === k); return key ? String(Array.isArray(rh[key]) ? rh[key][0] : rh[key]) : ''; };
        const ct = getH('content-type').toLowerCase();
        const pageRef = tab.ownerOrigin !== undefined ? tab.ownerOrigin : safeOrigin(tab.pageUrl);
        if ((details.statusCode ?? 200) < 400 && (/mpegurl/i.test(ct) || /application\/dash\+xml/i.test(ct))) {
          tab.sniffer.manifest(details.url, /dash\+xml/i.test(ct), { 'user-agent': SITE_UA, ...(pageRef ? { referer: pageRef } : {}) });
          captureBest(tab);
        } else if (VIDEO_EXT_RE.test(p) || VIDEO_CT_RE.test(ct)) {
          const range = getH('content-range');
          const size = range.includes('/') ? Number(range.slice(range.lastIndexOf('/') + 1).trim()) || 0 : Number(getH('content-length')) || 0;
          if (size > 0 && tab.sniffer.noteMovieSize(details.url, size, pageRef ? { referer: pageRef, 'user-agent': SITE_UA } : {})) captureBest(tab);
        }
      }
      callback({ cancel: false });
    });

    ses.webRequest.onBeforeSendHeaders({ urls: ['http://*/*', 'https://*/*'] }, (details, callback) => {
      const tab = siteTabs.get(details.webContentsId);
      const headers = { ...details.requestHeaders };
      if (tab) {
        if (!headers['user-agent'] && !headers['User-Agent']) headers['user-agent'] = SITE_UA;
        const ref = tab.ownerOrigin !== undefined ? tab.ownerOrigin : safeOrigin(tab.pageUrl);
        if (ref && !headers.Referer && !headers.referer && isSameOriginUrl(details.url, ref)) headers.Referer = `${ref}/`;
        if (Sniffer && core.isLikelyMediaUrl(details.url)) {
          const capturedHeaders = {};
          for (const [k, v] of Object.entries(headers)) {
            const kk = k.toLowerCase();
            if (kk === 'referer' || kk === 'origin' || kk === 'cookie' || kk === 'user-agent') {
              const val = Array.isArray(v) ? v[0] : v;
              if (typeof val === 'string' && val) capturedHeaders[kk] = val;
            }
          }
          tab.sniffer.request(details.url, capturedHeaders, (hit) => pushCaptured(tab, hit));
          captureBest(tab);
        }
      }
      callback({ requestHeaders: headers });
    });
  }

  function openSiteWindow(url, opts = {}) {
    const autoPlay = opts.autoPlay !== false;
    const autoStart = opts.autoStart !== undefined ? Boolean(opts.autoStart) : Boolean(opts.title);
    if (autoStart && !opts.keepHidden) pruneHiddenSiteWins();

    const siteIcon = deps.resolveAppIcon();
    const siteWin = new BrowserWindow({
      width: 1240, height: 820, show: opts.show !== false, title: 'easyPLAY — site browser',
      ...(siteIcon ? { icon: siteIcon } : {}), autoHideMenuBar: true,
      webPreferences: {
        partition: SITE_PARTITION, contextIsolation: true, nodeIntegration: false, sandbox: true,
        ...(opts.racing ? { backgroundThrottling: false } : {}),
        preload: path.join(baseDir, 'site-preload.cjs')
      }
    });
    const wc = siteWin.webContents;
    const blockUnsafeSiteNav = (ev, u) => { if (!HTTP_RE.test(String(u || '')) || isBlockedSiteRequestUrl(u)) ev.preventDefault(); };
    wc.setWindowOpenHandler(() => ({ action: 'deny' }));
    wc.on('will-navigate', blockUnsafeSiteNav);
    wc.on('will-redirect', blockUnsafeSiteNav);

    const SnifferCtor = getSniffer();
    const tab = {
      captured: [], blocked: 0, wc, win: siteWin, siteUrl: url, pageUrl: url, ownerHost: '', ownerOrigin: '',
      blocklist: opts.blocklist ?? { blocked: () => false }, siteRules: opts.siteRules ?? null, meta: opts.meta ?? null,
      sniffer: SnifferCtor ? new SnifferCtor() : DUMMY_SNIFFER, sites: [], autoPlay, autoStart,
      autoTitle: String(opts.title ?? ''), autoChosen: false, autoHanded: '',
      searchTitle: String(opts.search ?? ''), searchYear: String(opts.year ?? ''),
      chain: null, timers: [], lightweight: Boolean(opts.lightweight), racing: Boolean(opts.racing),
      onStream: typeof opts.onStream === 'function' ? opts.onStream : null
    };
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

    wc.on('dom-ready', () => { try { if (wc.mainFrame) injectFrame(wc.mainFrame); } catch {} });
    wc.on('did-frame-navigate', (_e, _u, _httpCode, _httpStatus, isMainFrame, pid, rid) => {
      const frame = resolveFrame(isMainFrame, pid, rid);
      if (frame) injectFrame(frame);
    });
    wc.on('did-frame-finish-load', (_e, isMainFrame, pid, rid) => {
      const frame = resolveFrame(isMainFrame, pid, rid);
      if (frame) injectFrame(frame);
      if (!isMainFrame) addTabTimer(tab, () => { if (!tab.autoHanded) execSite(tab.wc, "postMessage({fp:'probe'},'*')"); }, tab.lightweight ? 250 : 1200);
    });
    wc.on('did-fail-load', (_e, code, _d, _u, isMain) => { if (isMain && tab.chain?.active && code !== -3) chainNext(tab); });

    if (autoStart) {
      let armedNav = '';
      const armAutoStart = () => {
        const navKey = tab.pageUrl || url;
        if (armedNav === navKey) return;
        armedNav = navKey;
        const sq = tab.searchTitle ?? '';
        const { autoSearchJs } = getSiteAssets();
        if (sq && autoSearchJs) addTabTimer(tab, () => execSite(wc, `(${autoSearchJs})(${safeJsonForJs(sq)}, ${safeJsonForJs(tab.searchYear ?? '')}, false)`), 1800);
        const slow = Boolean(sq);
        const fastLw = tab.lightweight && !slow;
        for (const ms of fastLw ? [50, 320, 900, 2000] : [slow ? 6000 : 2500]) {
          addTabTimer(tab, () => { if (!fastLw || !tab.autoHanded) execSite(wc, "postMessage({fp:'play'},'*')"); }, ms);
        }
        for (const ms of fastLw ? [450, 1500] : (slow ? [7000, 11000] : [4000, 6500])) {
          addTabTimer(tab, () => { if (!fastLw || !tab.autoHanded) execSite(wc, `postMessage({fp:'servers',gen:'${Date.now()}-${ms}'},'*')`); }, ms);
        }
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
      wc.on('dom-ready', armAutoStart);
      wc.on('did-finish-load', armAutoStart);
    }

    const onNav = (_e, navUrl) => {
      setTabPageUrl(tab, navUrl);
      tab.autoHanded = '';
      tab.sniffer.rearm?.();
      tab.sniffer.page(navUrl);
    };
    wc.on('did-navigate', onNav);
    wc.on('did-navigate-in-page', onNav);
    wc.on('destroyed', () => {
      clearTabTimers(tab);
      stopChain(tab);
      if (chainTab === tab) chainTab = null;
      siteTabs.delete(wc.id);
    });

    const ses = siteSession ?? session.fromPartition(SITE_PARTITION);
    void syncSiteProxy(ses, deps.getHandle()).finally(() => { if (!siteWin.isDestroyed()) siteWin.loadURL(url); });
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
        const tab = siteTabs.get(sw.webContents.id);
        if (tab) {
          if (chainTab && chainTab !== tab) {
            stopChain(chainTab);
            destroyWin(chainTab.win);
          }
          Object.assign(tab, { racing: false, lightweight: false, onStream: null });
          if (tab.captured?.length) tab.autoHanded = tab.captured[tab.captured.length - 1].url;
          chainTab = tab;
        }
      },
      closeSession: (id) => {
        const sw = raceWins.get(String(id));
        if (!sw) return;
        raceWins.delete(String(id));
        destroyWin(sw);
      },
      raceSite: (item, opts) => new Promise((resolve) => {
        if (opts.signal?.aborted) return resolve(null);
        let done = false, bestLocal = null, siteWin = null, sessionId = '';
        const probed = new Set(), pending = [];
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          opts.signal?.removeEventListener('abort', finish);
          if (!bestLocal && siteWin) {
            raceWins.delete(sessionId);
            opts.createdSessions?.delete(sessionId);
            destroyWin(siteWin);
            siteWin = null;
          }
          resolve(bestLocal);
        };
        opts.signal?.addEventListener('abort', finish, { once: true });
        const timer = setTimeout(finish, Math.max(1000, Number(opts.timeoutMs) || 9000));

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
            opts.onWin?.(cand);
            opts.onCandidate?.(cand);
            const tabPeak = opts.maxQuality > 0 ? Math.min(opts.maxQuality, 2160) : 2160;
            const tabInstant = item.has4k && tabPeak >= 2160 ? cand.qualityHeight >= 2160 : cand.qualityHeight >= Math.min(tabPeak, 1080);
            if (tabInstant) void Promise.allSettled(pending).then(finish);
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

        wc.on('did-finish-load', () => {
          if (done || opts.signal?.aborted || siteWin.isDestroyed()) return;
          wc.executeJavaScript(CHALLENGE_PROBE_JS, true).then((info) => {
            if (info && !done && !opts.signal?.aborted && (info.form || CHALLENGE_RE.test(`${info.title} ${info.text}`))) {
              opts.onChallenged?.();
              finish();
            }
          }).catch(() => undefined);
        });
        wc.once('did-fail-load', (_ev, code, _d, _u, isMain) => { if (isMain && code !== -3) finish(); });
        siteWin.once('closed', () => { raceWins.delete(sessionId); finish(); });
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
        const ready = matches.filter((m) => m.status === 'ready').slice(0, 4);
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
      return await Promise.race([work.catch(() => undefined), sleep(800, signal).then(() => undefined)]);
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
      ...(autoPlayProfile ? { autoPlayProfile } : {}),
      ...(Array.isArray(payload?.debridStreams) ? { debridStreams: payload.debridStreams } : {}),
      cacheKey: cacheKey || undefined,
      preferredHost: payload?.preferredHost || sticky?.host || undefined,
      preferredUrl,
      skipSticky: Boolean(payload?.skipSticky),
      forceFresh: Boolean(payload?.forceFresh),
      maxQuality: maxQuality || undefined,
      concurrency: opts.warm ? 2 : (payload?.concurrency !== undefined ? Number(payload.concurrency) : (reqConc >= 1 ? reqConc : 4)),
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
        for (const [wid, sw] of [...raceWins.entries()]) { destroyWin(sw); raceWins.delete(wid); }
      },
      promise: null
    };
    entry.promise = (async () => {
      try {
        if (!raceReq.debridStreams && raceReq.title && !ac.signal.aborted) {
          raceReq.resolveDebridStreams = (sig) =>
            resolveRaceDebridStreams(handleCtx, raceReq.title, raceReq.season, raceReq.episode, sig)
              .then((x) => (Array.isArray(x) ? x : []))
              .catch(() => []);
        }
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
    for (const tab of [...siteTabs.values()]) { clearTabTimers(tab); destroyWin(tab.win); }
    siteTabs.clear();
    for (const [wid, sw] of [...raceWins.entries()]) { destroyWin(sw); raceWins.delete(wid); }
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
