/** Playwright `window.EasyPlay` bridge script injected before frame.js. */
export const BRIDGE_BINDING = '__epBridge';

export const BRIDGE_SCRIPT = `(() => {
  if (window.EasyPlay) return;
  const send = (msg) => { try { window.${BRIDGE_BINDING}(msg); } catch (e) {} };
  window.EasyPlay = {
    stream: (url, dash, pageUrl, crossOrigin) => send({ t: 'stream', url, dash, pageUrl, crossOrigin }),
    subtitle: (url, label, page) => send({ t: 'subtitle', url, label, page }),
    servers: (json, gen) => send({ t: 'servers', json, gen }),
    scanDone: () => send({ t: 'scanDone' }),
    episodeFound: () => send({ t: 'episodeFound' }),
    clicked: (href) => send({ t: 'clicked', href }),
    picked: () => send({ t: 'picked' }),
    searched: () => send({ t: 'searched' }),
    pointer: () => false,
    cleanVideo: () => window.__epClean !== false,
    videoPlaying: (info) => send({ t: 'videoPlaying', ...(info && typeof info === 'object' ? info : {}) })
  };
  window.__apLate = [];
})();`;
