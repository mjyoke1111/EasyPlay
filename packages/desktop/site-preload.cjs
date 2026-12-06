/* eslint-disable */
// Easy Play site-browser preload — runs in MAIN world at document start so
// fetch/XHR hooks exist before site scripts execute.
(() => {
  try {
    const { ipcRenderer } = require('electron');
    const path = require('path');
    const fs = require('fs');
    const str = (v) => (v == null ? '' : String(v));
    const safeSend = (ch, data) => {
      try { data === undefined ? ipcRenderer.send(ch) : ipcRenderer.send(ch, data); } catch {}
    };

    // Suppress ad pop-ups and blocking dialogs that stall hidden/racing site tabs.
    try {
      window.open = () => null;
      window.alert = () => undefined;
      window.confirm = () => false;
      window.prompt = () => null;
    } catch {}

    window.EasyPlay = {
      stream: (url, dash, pageUrl, crossOrigin) =>
        safeSend('ep:stream', { url: str(url), dash: Boolean(dash), pageUrl: str(pageUrl), crossOrigin: str(crossOrigin) }),
      subtitle: (url, label, page) => safeSend('ep:subtitle', { url: str(url), label: str(label), page: str(page) }),
      servers: (json, gen) => safeSend('ep:servers', { json: str(json), gen: str(gen) }),
      scanDone: () => safeSend('ep:scanDone'),
      episodeFound: () => safeSend('ep:episodeFound'),
      clicked: (href) => safeSend('ep:clicked', { href: str(href) }),
      picked: () => safeSend('ep:picked'),
      searched: () => safeSend('ep:searched'),
      videoPlaying: (info) => {
        if (!info || typeof info !== 'object') return;
        safeSend('ep:videoPlaying', {
          src: str(info.src), pageUrl: str(info.pageUrl),
          duration: Number(info.duration) || 0, width: Number(info.width) || 0, height: Number(info.height) || 0,
          resources: Array.isArray(info.resources) ? info.resources.filter((u) => typeof u === 'string').slice(0, 80) : []
        });
      }
    };

    window.__apLate = (() => {
      try {
        const arg = Array.isArray(process?.argv) ? process.argv.find((a) => typeof a === 'string' && a.startsWith('--ep-late=')) : '';
        const parsed = arg ? JSON.parse(arg.slice('--ep-late='.length)) : [];
        return Array.isArray(parsed) ? parsed : [];
      } catch { return []; }
    })();

    const dirs = [];
    try { dirs.push(path.join(path.dirname(require.resolve('@easyplay/server/package.json')), 'assets', 'site')); } catch {}
    dirs.push(path.join(__dirname, 'assets'));
    if (process.resourcesPath) dirs.push(path.join(process.resourcesPath, 'server', 'assets', 'site'));
    const assetsDir = dirs.find((d) => { try { return fs.existsSync(path.join(d, 'frame.js')); } catch { return false; } }) || '';

    for (const name of ['roles.js', 'spatnav.js', 'frame.js']) {
      if (!assetsDir) break;
      try {
        // Indirect eval runs in global scope so page scripts never close over preload require/fs/ipcRenderer
        (0, eval)(fs.readFileSync(path.join(assetsDir, name), 'utf8'));
      } catch (e) {
        try { console.warn('[EasyPlay] ' + name + ' failed:', e?.message); } catch {}
      }
    }
    try { console.log('[EasyPlay] document-start hooks injected into ' + (typeof location !== 'undefined' && location.hostname ? location.hostname : 'unknown')); } catch {}
  } catch {}
})();
