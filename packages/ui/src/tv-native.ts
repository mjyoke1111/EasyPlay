/**
 * Smart TV (Samsung Tizen / LG webOS) & iOS / Android / Desktop native bridge helpers.
 * Exposes `window.EasyPlayTvNative` per V3_CONTRACTS.md and feature-detects all platform bridges safely.
 */

export const TV_COLOR_KEYS = {
  RED: 403,
  GREEN: 404,
  YELLOW: 405,
  BLUE: 406
} as const;

export interface TvDisplayCaps {
  hdr: boolean;
  uhd: boolean;
}

export interface TvNativeBridge {
  platform: 'tizen' | 'webos' | 'none';
  hasAvPlay: () => boolean;
  preventScreensaver: (active: boolean) => void;
  getDisplayCaps: () => Promise<TvDisplayCaps>;
  colorKeys: typeof TV_COLOR_KEYS;
}

export interface IosNativeBridge {
  hasAvPlayer?: () => boolean;
  getProxyBaseUrl?: () => string;
  avPlay?: (json: string) => void;
  avPrewarm?: (json: string) => void;
  avPrewarmPlayer?: () => void;
  avPause?: () => void;
  avResume?: () => void;
  avSeek?: (sec: number) => void;
  avStop?: () => void;
  avSetRate?: (rate: number) => void;
  avSetVolume?: (vol: number, boostPct?: number) => void;
  avSetZoom?: (mode: string | boolean) => void;
  avSetPinch?: (scale: number, panX: number, panY: number) => void;
  avSetViewportInsets?: (top: number, right: number, bottom: number, left: number) => void;
  avSetQuality?: (index: number) => void;
  avSetAudioTrack?: (idx: number) => void;
  avSetSubtitleTrack?: (idx: number) => void;
  avSetBrightness?: (level: number) => void;
  avSetOrientation?: (mode: 'landscape' | 'portrait' | 'auto') => void;
  avSetVideoFilter?: (json: string) => void;
  avSetAudioDsp?: (json: string) => void;
  avStartPiP?: () => void;
  avStopPiP?: () => void;
  avShowAirPlayPicker?: () => void;
  setNowPlaying?: (json: string) => void;
  haptic?: (style: 'light' | 'medium' | 'heavy' | 'selection') => void;
}

export interface AndroidDisplayCaps {
  hdr: boolean;
  hdrTypes: string[];
  maxRefreshRate: number;
  width: number;
  height: number;
}

export interface AndroidCacheStats {
  hits: number;
  misses: number;
  cachedBytes: number;
}

interface TizenWebApis {
  avplay?: Record<string, unknown>;
  appcommon?: {
    AppCommonScreenSaverState?: { SCREEN_SAVER_OFF?: number; SCREEN_SAVER_ON?: number };
    setScreenSaver?: (state: number) => void;
  };
  productinfo?: { isUdPanelSupported?: () => boolean };
  avinfo?: { isHdrTvSupport?: () => boolean };
}

interface WebOsGlobal {
  fetchAppId?: () => string;
  service?: {
    request?: (
      uri: string,
      opts: {
        method?: string;
        subscribe?: boolean;
        parameters?: Record<string, unknown>;
        onSuccess?: (r: unknown) => void;
        onFailure?: (err?: unknown) => void;
      }
    ) => { cancel?: () => void } | void;
  };
  deviceInfo?: (cb: (info: { uhd?: boolean; hdr10?: boolean; dolbyVision?: boolean; screenWidth?: number; screenHeight?: number }) => void) => void;
}

function detectTvPlatform(): 'tizen' | 'webos' | 'none' {
  if (typeof window === 'undefined') return 'none';
  const w = window as unknown as { tizen?: unknown; webapis?: unknown; webOS?: unknown };
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
  if (w.tizen || w.webapis || /Tizen/i.test(ua)) return 'tizen';
  if (w.webOS || /Web0S|webOS/i.test(ua)) return 'webos';
  return 'none';
}

function buildTvNative(): TvNativeBridge {
  const platform = detectTvPlatform();
  let screenSaverActive = false;
  let screenSaverLastTs = '';
  let screenSaverHandle: { cancel?: () => void } | null = null;
  const hasAvPlay = (): boolean => {
    if (typeof window === 'undefined') return false;
    try {
      const apis = (window as unknown as { webapis?: TizenWebApis }).webapis;
      return Boolean(apis && apis.avplay);
    } catch {
      return false;
    }
  };

  const preventScreensaver = (active: boolean): void => {
    if (typeof window === 'undefined') return;
    try {
      const apis = (window as unknown as { webapis?: TizenWebApis }).webapis;
      if (apis?.appcommon?.setScreenSaver) {
        const st = apis.appcommon.AppCommonScreenSaverState;
        const offVal = typeof st?.SCREEN_SAVER_OFF === 'number' ? st.SCREEN_SAVER_OFF : 0;
        const onVal = typeof st?.SCREEN_SAVER_ON === 'number' ? st.SCREEN_SAVER_ON : 1;
        apis.appcommon.setScreenSaver(active ? offVal : onVal);
      }
    } catch {
      /* non-Tizen */
    }
    try {
      const webOS = (window as unknown as { webOS?: WebOsGlobal }).webOS;
      if (webOS?.service?.request && platform === 'webos') {
        screenSaverActive = active;
        let clientName = 'app.easyplay.tv';
        try {
          if (typeof webOS.fetchAppId === 'function') clientName = webOS.fetchAppId() || clientName;
        } catch { /* ignore */ }
        if (active) {
          try { screenSaverHandle?.cancel?.(); } catch { /* ignore */ }
          screenSaverHandle = null;
          const sendResp = (ts: string): void => {
            screenSaverLastTs = ts;
            webOS.service?.request?.('luna://com.webos.service.tvpower', {
              method: 'power/responseScreenSaverRequest',
              parameters: { clientName, timestamp: ts, ack: !screenSaverActive },
              onSuccess: () => undefined,
              onFailure: () => undefined
            });
          };
          let retriedStrict = false;
          const registerWith = (params: Record<string, unknown>): void => {
            const h = webOS.service?.request?.('luna://com.webos.service.tvpower', {
              method: 'power/registerScreenSaverRequest',
              subscribe: true,
              parameters: params,
              onSuccess: (res) => {
                const ts = (res as { timestamp?: unknown } | null)?.timestamp;
                if (typeof ts === 'string' || typeof ts === 'number') {
                  sendResp(String(ts));
                }
              },
              onFailure: () => {
                if (!retriedStrict && screenSaverActive && 'state' in params) {
                  retriedStrict = true;
                  registerWith({ clientName, subscribe: true });
                }
              }
            });
            if (h && typeof h === 'object') screenSaverHandle = h;
          };
          registerWith({ clientName, subscribe: true, state: 'Active' });
        } else {
          try { screenSaverHandle?.cancel?.(); } catch { /* ignore */ }
          screenSaverHandle = null;
          webOS.service.request('luna://com.webos.service.tvpower', {
            method: 'power/responseScreenSaverRequest',
            parameters: {
              clientName,
              ...(screenSaverLastTs ? { timestamp: screenSaverLastTs } : {}),
              ack: true,
              state: 'Normal'
            },
            onSuccess: () => undefined,
            onFailure: () => undefined
          });
        }
      }
    } catch {
      /* non-webOS or Luna unavailable */
    }
  };

  const getDisplayCaps = (): Promise<TvDisplayCaps> => {
    if (typeof window === 'undefined') return Promise.resolve({ hdr: false, uhd: false });
    const mqHdr = Boolean(window.matchMedia && window.matchMedia('(dynamic-range: high)').matches);
    const screenUhd = Math.max(window.screen?.width || 0, window.screen?.height || 0) >= 3840;
    if (platform === 'tizen') {
      try {
        const apis = (window as unknown as { webapis?: TizenWebApis }).webapis;
        const uhd = Boolean(apis?.productinfo?.isUdPanelSupported?.()) || screenUhd;
        const hdr = Boolean(apis?.avinfo?.isHdrTvSupport?.()) || mqHdr;
        return Promise.resolve({ hdr, uhd });
      } catch {
        return Promise.resolve({ hdr: mqHdr, uhd: screenUhd });
      }
    }
    if (platform === 'webos') {
      try {
        const webOS = (window as unknown as { webOS?: WebOsGlobal }).webOS;
        if (typeof webOS?.deviceInfo === 'function') {
          return new Promise<TvDisplayCaps>((resolve) => {
            let done = false;
            const t = window.setTimeout(() => {
              if (!done) { done = true; resolve({ hdr: mqHdr, uhd: screenUhd }); }
            }, 600);
            try {
              webOS.deviceInfo!((info) => {
                if (done) return;
                done = true;
                window.clearTimeout(t);
                resolve({
                  hdr: Boolean(info?.hdr10 || info?.dolbyVision || mqHdr),
                  uhd: Boolean(info?.uhd || (info?.screenWidth || 0) >= 3840 || screenUhd)
                });
              });
            } catch {
              if (!done) { done = true; window.clearTimeout(t); resolve({ hdr: mqHdr, uhd: screenUhd }); }
            }
          });
        }
      } catch {
        /* ignore */
      }
    }
    return Promise.resolve({ hdr: mqHdr, uhd: screenUhd });
  };

  return {
    platform,
    hasAvPlay,
    preventScreensaver,
    getDisplayCaps,
    colorKeys: TV_COLOR_KEYS
  };
}

let webOsCursorWired = false;

export function initTvNative(): TvNativeBridge {
  if (typeof window === 'undefined') return buildTvNative();
  const w = window as unknown as { EasyPlayTvNative?: TvNativeBridge };
  if (!w.EasyPlayTvNative) {
    w.EasyPlayTvNative = buildTvNative();
  }
  if (!webOsCursorWired && w.EasyPlayTvNative.platform === 'webos' && typeof document !== 'undefined') {
    webOsCursorWired = true;
    document.addEventListener('cursorStateChange', (ev: Event) => {
      const visible = Boolean((ev as CustomEvent<{ visibility?: boolean }>).detail?.visibility);
      document.documentElement.classList.toggle('is-tv-pointer', visible);
    });
  }
  return w.EasyPlayTvNative;
}

export function tvNativeBridge(): TvNativeBridge {
  return initTvNative();
}

export function iosNativeBridge(): IosNativeBridge | null {
  if (typeof __TV_CLASSIC__ !== 'undefined' && __TV_CLASSIC__) return null;
  if (typeof window === 'undefined') return null;
  const w = window as unknown as { EasyPlayIosNative?: IosNativeBridge };
  return w.EasyPlayIosNative ?? null;
}

export function iosHaptic(style: 'light' | 'medium' | 'heavy' | 'selection' = 'light'): void {
  if (typeof __TV_CLASSIC__ !== 'undefined' && __TV_CLASSIC__) return;
  try {
    iosNativeBridge()?.haptic?.(style);
  } catch {
    /* ignore */
  }
}

export function getAndroidDisplayCaps(): AndroidDisplayCaps | null {
  if (typeof __TV_CLASSIC__ !== 'undefined' && __TV_CLASSIC__) return null;
  if (typeof window === 'undefined') return null;
  try {
    const raw = (window as unknown as { EasyPlayNative?: { getDisplayCapabilities?: () => string } }).EasyPlayNative?.getDisplayCapabilities?.();
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<AndroidDisplayCaps>;
    return {
      hdr: Boolean(parsed.hdr),
      hdrTypes: Array.isArray(parsed.hdrTypes) ? parsed.hdrTypes.map(String) : [],
      maxRefreshRate: Number(parsed.maxRefreshRate || 60),
      width: Number(parsed.width || 0),
      height: Number(parsed.height || 0)
    };
  } catch {
    return null;
  }
}

export function getAndroidExoCacheStats(): AndroidCacheStats | null {
  if (typeof __TV_CLASSIC__ !== 'undefined' && __TV_CLASSIC__) return null;
  if (typeof window === 'undefined') return null;
  try {
    const raw = (window as unknown as { EasyPlayNative?: { exoGetCacheStats?: () => string } }).EasyPlayNative?.exoGetCacheStats?.();
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<AndroidCacheStats>;
    return {
      hits: Number(parsed.hits || 0),
      misses: Number(parsed.misses || 0),
      cachedBytes: Number(parsed.cachedBytes || 0)
    };
  } catch {
    return null;
  }
}
