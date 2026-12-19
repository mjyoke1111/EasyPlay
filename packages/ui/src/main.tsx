import './tv-polyfills';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import './styles.css';

function detectTvCssFeatures(): void {
  if (typeof document === 'undefined' || !document.documentElement) return;
  const root = document.documentElement;
  if (!(typeof window !== 'undefined' && window.CSS?.supports?.('aspect-ratio', '2/3'))) {
    root.classList.add('no-aspect-ratio');
  }
  const probeGap = (): void => {
    try {
      const f = document.createElement('div');
      Object.assign(f.style, { display: 'flex', flexDirection: 'column', rowGap: '1px', position: 'absolute', top: '-9999px', visibility: 'hidden' });
      f.appendChild(document.createElement('div'));
      f.appendChild(document.createElement('div'));
      document.body.appendChild(f);
      const ok = f.scrollHeight === 1;
      f.parentNode?.removeChild(f);
      if (!ok) root.classList.add('no-flex-gap');
    } catch { /* ignore */ }
  };
  if (document.body) probeGap();
  else document.addEventListener('DOMContentLoaded', probeGap, { once: true });
}

detectTvCssFeatures();
if (import.meta.env.VITE_BYO_SOURCES !== '1' && typeof document !== 'undefined' && document.head) {
  try {
    const link = document.createElement('link');
    link.rel = 'preconnect';
    link.href = 'https://tmdb.elfhosted.com';
    link.crossOrigin = 'anonymous';
    document.head.appendChild(link);
  } catch { /* ignore */ }
}
createRoot(document.getElementById('root')!).render(<App />);

const w = typeof window !== 'undefined'
  ? (window as unknown as { easyplay?: unknown; EasyPlayNative?: unknown; Capacitor?: { isNativePlatform?: () => boolean }; tizen?: unknown; webOS?: unknown })
  : {};
const isFile = typeof location !== 'undefined' && location.protocol === 'file:';
const isNativeShell = Boolean(isFile || w.easyplay || w.EasyPlayNative || w.Capacitor?.isNativePlatform?.() || w.tizen || w.webOS);
const swOriginOk = typeof location !== 'undefined' && (
  location.protocol === 'https:' ||
  location.hostname === 'localhost' ||
  location.hostname === '127.0.0.1' ||
  location.hostname === '[::1]'
);

if (import.meta.env.PROD && !isFile && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    if (isNativeShell) {
      navigator.serviceWorker.getRegistrations().then((rs) => Promise.all(rs.map((r) => r.unregister()))).catch(() => undefined);
    } else if (swOriginOk) {
      navigator.serviceWorker.register('./sw.js').catch(() => undefined);
    }
  });
}
