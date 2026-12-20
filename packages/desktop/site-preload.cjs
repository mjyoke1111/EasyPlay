'use strict';

/* eslint-disable */
// easyPLAY site-browser preload — runs in an isolated, sandboxed preload context
// (contextIsolation: true, sandbox: true). Exposes a minimal frozen bridge to
// untrusted site pages via contextBridge with zero Node, fs, process, or raw
// ipcRenderer exposure.
(() => {
  const { contextBridge, ipcRenderer } = require('electron');
  if (
    !contextBridge ||
    typeof contextBridge.exposeInMainWorld !== 'function' ||
    !ipcRenderer ||
    typeof ipcRenderer.send !== 'function'
  ) {
    return;
  }

  const MAX_URL_LEN = 4096;
  const MAX_LABEL_LEN = 256;
  const MAX_GEN_LEN = 64;
  const MAX_SERVERS_LEN = 262_144;
  const MAX_RESOURCES = 80;
  const MAX_MANIFEST_LEN = 262_144;

  // Accept only primitive values so hostile page objects with poisoned toString/valueOf
  // getters are never coerced inside preload.
  const primStr = (v, maxLen = MAX_URL_LEN) => {
    if (typeof v === 'string') return v.slice(0, maxLen);
    if (typeof v === 'number' || typeof v === 'boolean') return String(v).slice(0, maxLen);
    return '';
  };

  const safeNum = (v) => {
    if (typeof v !== 'number' && typeof v !== 'string') return 0;
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? n : 0;
  };

  const safeSend = (ch, data) => {
    try {
      if (data === undefined) ipcRenderer.send(ch);
      else ipcRenderer.send(ch, data);
    } catch {}
  };

  const bridge = Object.freeze({
    stream(url, dash, pageUrl, crossOrigin, manifestText) {
      const payload = {
        url: primStr(url, MAX_URL_LEN),
        dash: Boolean(dash),
        pageUrl: primStr(pageUrl, MAX_URL_LEN),
        crossOrigin: primStr(crossOrigin, MAX_URL_LEN)
      };
      if (typeof manifestText === 'string' && manifestText.length > 0) {
        payload.manifestText = manifestText.slice(0, MAX_MANIFEST_LEN);
      }
      safeSend('ep:stream', payload);
    },
    subtitle(url, label, page) {
      safeSend('ep:subtitle', {
        url: primStr(url, MAX_URL_LEN),
        label: primStr(label, MAX_LABEL_LEN),
        page: primStr(page, MAX_URL_LEN)
      });
    },
    servers(json, gen) {
      if (typeof json !== 'string' || json.length > MAX_SERVERS_LEN) return;
      safeSend('ep:servers', {
        json,
        gen: primStr(gen, MAX_GEN_LEN)
      });
    },
    scanDone() {
      safeSend('ep:scanDone');
    },
    episodeFound() {
      safeSend('ep:episodeFound');
    },
    clicked(href) {
      safeSend('ep:clicked', { href: primStr(href, MAX_URL_LEN) });
    },
    picked() {
      safeSend('ep:picked');
    },
    searched() {
      safeSend('ep:searched');
    },
    videoPlaying(info) {
      if (!info || typeof info !== 'object') return;
      const rawResources = Array.isArray(info.resources) ? info.resources : [];
      const resources = [];
      for (let i = 0; i < rawResources.length && resources.length < MAX_RESOURCES; i++) {
        if (typeof rawResources[i] === 'string') resources.push(rawResources[i].slice(0, MAX_URL_LEN));
      }
      safeSend('ep:videoPlaying', {
        src: primStr(info.src, MAX_URL_LEN),
        pageUrl: primStr(info.pageUrl, MAX_URL_LEN),
        duration: safeNum(info.duration),
        width: safeNum(info.width),
        height: safeNum(info.height),
        resources
      });
    }
  });

  contextBridge.exposeInMainWorld('EasyPlay', bridge);
})();
