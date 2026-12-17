const loaded = new Map<string, Promise<unknown>>();

function loadClassic<T>(src: string, globalKey: string): Promise<T> {
  const win = window as unknown as Record<string, unknown>;
  if (win[globalKey]) return Promise.resolve(win[globalKey] as T);
  let p = loaded.get(src);
  if (!p) {
    p = new Promise<T>((resolve, reject) => {
      const s = document.createElement('script');
      s.src = src;
      s.async = true;
      s.onload = () => {
        const g = win[globalKey];
        if (g) resolve(g as T);
        else {
          loaded.delete(src);
          if (s.parentNode) s.parentNode.removeChild(s);
          reject(new Error(`Missing global ${globalKey} from ${src}`));
        }
      };
      s.onerror = () => {
        loaded.delete(src);
        if (s.parentNode) s.parentNode.removeChild(s);
        reject(new Error(`Failed to load ${src}`));
      };
      document.head.appendChild(s);
    });
    loaded.set(src, p);
  }
  return p as Promise<T>;
}

export async function loadHls(): Promise<typeof import('hls.js').default> {
  if (typeof __TV_CLASSIC__ !== 'undefined' && __TV_CLASSIC__) {
    return loadClassic<typeof import('hls.js').default>('vendor/hls.min.js', 'Hls');
  }
  return (await import('hls.js')).default;
}

export async function loadDash(): Promise<typeof import('dashjs')> {
  if (typeof __TV_CLASSIC__ !== 'undefined' && __TV_CLASSIC__) {
    return loadClassic<typeof import('dashjs')>('vendor/dash.all.min.js', 'dashjs');
  }
  const m = await import('dashjs');
  return (m as unknown as { default?: typeof import('dashjs') }).default ?? m;
}

export async function loadMpegts(): Promise<typeof import('mpegts.js').default> {
  if (typeof __TV_CLASSIC__ !== 'undefined' && __TV_CLASSIC__) {
    return loadClassic<typeof import('mpegts.js').default>('vendor/mpegts.js', 'mpegts');
  }
  const m = await import('mpegts.js');
  return m.default ?? (m as unknown as typeof import('mpegts.js').default);
}

export type PartyEngine = typeof import('./party-engine');

/** Watch Party voice/video + serverless relay (kept out of the TV cold-boot bundle). */
export async function loadPartyEngine(): Promise<PartyEngine> {
  if (typeof __TV_CLASSIC__ !== 'undefined' && __TV_CLASSIC__) {
    return loadClassic<PartyEngine>('vendor/party-engine.js', 'EasyPlayPartyEngine');
  }
  return import('./party-engine');
}

export type StandaloneEngine = typeof import('./standalone');

/** On-device standalone catalog/IPTV/debrid engine (kept out of the TV cold-boot bundle). */
export async function loadStandalone(): Promise<StandaloneEngine> {
  if (typeof __TV_CLASSIC__ !== 'undefined' && __TV_CLASSIC__) {
    return loadClassic<StandaloneEngine>('vendor/standalone.js', 'EasyPlayStandalone');
  }
  return import('./standalone');
}

export type TvPlayerModule = typeof import('./player');

/** Cinema Player UI + engines + overlays (kept out of the TV cold-boot bundle until Play). */
export async function loadTvPlayer(): Promise<TvPlayerModule> {
  if (typeof __TV_CLASSIC__ !== 'undefined' && __TV_CLASSIC__) {
    return loadClassic<TvPlayerModule>('vendor/tv-player.js', 'EasyPlayTvPlayer');
  }
  return import('./player');
}

export type I18nLocalesModule = typeof import('./i18n-locales');

/** Non-English UI translations (kept out of the TV cold-boot bundle). */
export async function loadI18nLocales(): Promise<I18nLocalesModule> {
  if (typeof __TV_CLASSIC__ !== 'undefined' && __TV_CLASSIC__) {
    return loadClassic<I18nLocalesModule>('vendor/i18n-locales.js', 'EasyPlayI18nLocales');
  }
  return import('./i18n-locales');
}
