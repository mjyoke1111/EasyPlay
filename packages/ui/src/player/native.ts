import type { Dispatch, MutableRefObject, SetStateAction } from 'react';
import type { Level } from 'hls.js';
import { api, nativeAndroidBridge, peekCache, type PlayerRequest } from '../api';
import { iosNativeBridge } from '../tv-native';
import {
  syncAndroidAudioDsp, syncAndroidVideoFilter, syncIosAudioDsp, syncIosVideoFilter,
  type AudioDspConfig, type VideoEnhanceConfig
} from '../player-dsp';
import {
  formatNowPlayingMeta,
  hasAlternatePlaybackSource,
  type PlayerCue,
  type PlayerStats,
  type PlayerTrackItem,
  type PlayerZoom
} from './helpers';

export type NativeKind = 'exo' | 'ios';

export interface FullscreenToggleOptions {
  isTvClassic: boolean;
  isFs: boolean;
  lastToggleAt: number;
  now?: number;
  desktop?: { toggleFullscreen?: () => Promise<boolean> } | null;
  android?: { setOrientation?: (m: 'landscape' | 'portrait' | 'auto') => void } | null;
  iosAvActive: boolean;
  ios?: { avSetOrientation?: (m: 'landscape' | 'portrait' | 'auto') => void } | null;
  shellEl: (HTMLElement & { webkitRequestFullscreen?: () => Promise<void> | void }) | null;
  videoEl: (HTMLVideoElement & { webkitEnterFullscreen?: () => void }) | null;
  doc?: Document & { webkitFullscreenElement?: Element | null; webkitExitFullscreen?: () => Promise<void> | void };
  win?: Window & { matchMedia?: (q: string) => { matches: boolean } };
  screenOrientation?: { lock?: (m: string) => Promise<void>; unlock?: () => void };
  setIsFs: (next: boolean) => void;
  onEnterNativeFs?: () => void;
}

export function runFullscreenToggle(opts: FullscreenToggleOptions): { handled: boolean; toggledAt: number } {
  if (opts.isTvClassic) return { handled: false, toggledAt: opts.lastToggleAt };
  const now = opts.now ?? Date.now();
  if (opts.lastToggleAt > 0 && now - opts.lastToggleAt < 300) {
    return { handled: false, toggledAt: opts.lastToggleAt };
  }
  if (opts.desktop?.toggleFullscreen) {
    void opts.desktop.toggleFullscreen().then((next) => {
      if (typeof next === 'boolean') opts.setIsFs(next);
    }).catch(() => undefined);
    return { handled: true, toggledAt: now };
  }
  if (opts.android) {
    const next = !opts.isFs;
    opts.setIsFs(next);
    try { opts.android.setOrientation?.(next ? 'landscape' : 'auto'); } catch { /* ignore */ }
    if (next) opts.onEnterNativeFs?.();
    return { handled: true, toggledAt: now };
  }
  if (opts.iosAvActive && opts.ios) {
    const next = !opts.isFs;
    opts.setIsFs(next);
    try { opts.ios.avSetOrientation?.(next ? 'landscape' : 'auto'); } catch { /* ignore */ }
    if (next) opts.onEnterNativeFs?.();
    return { handled: true, toggledAt: now };
  }
  const doc = opts.doc ?? (typeof document !== 'undefined' ? (document as Document & { webkitFullscreenElement?: Element | null; webkitExitFullscreen?: () => Promise<void> | void }) : undefined);
  const win = opts.win ?? (typeof window !== 'undefined' ? window : undefined);
  const isTouch = Boolean(win?.matchMedia?.('(pointer: coarse)')?.matches);
  const so = opts.screenOrientation ?? (typeof screen !== 'undefined' ? (screen.orientation as { lock?: (m: string) => Promise<void>; unlock?: () => void } | undefined) : undefined);
  const setWebOrient = (entering: boolean): void => {
    if (!isTouch || !so) return;
    try {
      if (entering) void so.lock?.('landscape')?.catch?.(() => undefined);
      else so.unlock?.();
    } catch { /* unsupported */ }
  };
  if (doc && (doc.fullscreenElement || doc.webkitFullscreenElement)) {
    setWebOrient(false);
    if (typeof doc.exitFullscreen === 'function') void doc.exitFullscreen().catch(() => undefined);
    else doc.webkitExitFullscreen?.();
    return { handled: true, toggledAt: now };
  }
  setWebOrient(true);
  const el = opts.shellEl;
  const v = opts.videoEl;
  if (el && typeof el.requestFullscreen === 'function') void el.requestFullscreen().catch(() => v?.webkitEnterFullscreen?.());
  else if (el && typeof el.webkitRequestFullscreen === 'function') void Promise.resolve(el.webkitRequestFullscreen()).catch(() => undefined);
  else v?.webkitEnterFullscreen?.();
  return { handled: true, toggledAt: now };
}

export function nativeZoomMode(z: PlayerZoom): PlayerZoom {
  return z;
}

export function resolveNativePlaybackHeaders(url: string, headers?: Record<string, string>): Record<string, string> {
  const clean = String(url ?? '').trim();
  if (
    /\/api\/proxy(?:\?|$)/i.test(clean) ||
    /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i.test(clean)
  ) {
    return {};
  }
  return headers ?? {};
}

let nativeLoadSeq = 0;

export function attachNativePlayback(opts: {
  exoActive: boolean;
  iosAvActive: boolean;
  url: string;
  req: PlayerRequest;
  live: boolean;
  startSec: number;
  maxQuality: number;
  speed: number;
  volume: number;
  boost: number;
  zoom: PlayerZoom;
  frameRateMatch: boolean;
  dspCfg: AudioDspConfig;
  videoCfg: VideoEnhanceConfig;
  isCancelled: () => boolean;
  onExoFallback: () => void;
}): { started: 'exo' | 'ios' | null; handled: boolean; loadId: number } {
  const nativeHeaders = resolveNativePlaybackHeaders(opts.url, opts.req.headers);
  if (opts.exoActive) {
    const android = nativeAndroidBridge() as (ReturnType<typeof nativeAndroidBridge> & {
      exoLoadWithId?: (url: string, headersJson: string, startSec: number, live: boolean, streamType: string, loadId: number) => boolean;
    }) | null;
    if (android?.exoLoadWithId || android?.exoLoadWithType || android?.exoLoad) {
      const loadId = ++nativeLoadSeq;
      document.documentElement.classList.add('native-video-active');
      if (android.setAvoidDolbyVision) {
        const cached = peekCache<{ autoPlayProfile?: { avoidDolbyVision?: boolean } }>('/api/settings', true);
        if (cached?.autoPlayProfile) {
          android.setAvoidDolbyVision(Boolean(cached.autoPlayProfile.avoidDolbyVision));
        } else {
          void api.settings.get().then((s) => {
            if (!opts.isCancelled()) {
              android.setAvoidDolbyVision?.(Boolean((s as { autoPlayProfile?: { avoidDolbyVision?: boolean } })?.autoPlayProfile?.avoidDolbyVision));
            }
          }).catch(() => undefined);
        }
      }
      const headersJson = JSON.stringify(nativeHeaders);
      const ok = android.exoLoadWithId
        ? android.exoLoadWithId(opts.url, headersJson, opts.startSec, opts.live, opts.req.type ?? '', loadId)
        : android.exoLoadWithType
          ? android.exoLoadWithType(opts.url, headersJson, opts.startSec, opts.live, opts.req.type ?? '')
          : android.exoLoad!(opts.url, headersJson, opts.startSec, opts.live);
      if (ok) {
        if (opts.maxQuality > 0) android.exoSetQuality?.(opts.maxQuality, -1);
        android.exoSetSpeed?.(opts.speed);
        android.exoSetVolume?.(opts.volume, opts.boost);
        android.exoSetZoom?.(nativeZoomMode(opts.zoom));
        android.exoSetFrameRateMatch?.(opts.frameRateMatch);
        syncAndroidAudioDsp(opts.dspCfg);
        syncAndroidVideoFilter(opts.videoCfg);
        return { started: 'exo', handled: true, loadId };
      }
      document.documentElement.classList.remove('native-video-active');
      opts.onExoFallback();
      return { started: null, handled: true, loadId: 0 };
    }
  }
  if (opts.iosAvActive) {
    const ios = iosNativeBridge();
    if (ios?.avPlay) {
      const loadId = ++nativeLoadSeq;
      document.documentElement.classList.add('native-video-active');
      const meta = formatNowPlayingMeta(opts.req, opts.live);
      const cachedSettings = peekCache<{ autoPlayProfile?: { avoidDolbyVision?: boolean } }>('/api/settings', true);
      ios.avPlay(JSON.stringify({
        url: opts.url,
        type: opts.req.type ?? '',
        headers: nativeHeaders,
        startSec: opts.startSec,
        title: meta.title,
        subtitle: meta.subtitle,
        live: opts.live,
        maxQuality: opts.maxQuality,
        avoidDolbyVision: Boolean(cachedSettings?.autoPlayProfile?.avoidDolbyVision),
        loadId
      }));
      ios.avSetRate?.(opts.speed);
      ios.avSetVolume?.(opts.volume, opts.boost);
      ios.avSetZoom?.(nativeZoomMode(opts.zoom));
      syncIosAudioDsp(opts.dspCfg);
      syncIosVideoFilter(opts.videoCfg);
      return { started: 'ios', handled: true, loadId };
    }
  }
  return { started: null, handled: false, loadId: 0 };
}

export function stopNativeSession(kind: NativeKind, isStarted: boolean, keepCutout = false): void {
  if (!keepCutout) document.documentElement.classList.remove('native-video-active');
  if (!isStarted) return;
  try {
    if (kind === 'exo') nativeAndroidBridge()?.exoStop?.();
    else iosNativeBridge()?.avStop?.();
  } catch { /* ignore */ }
}

export function dispatchNativePlay(exo: boolean, ios: boolean): boolean {
  if (exo) { nativeAndroidBridge()?.exoPlay?.(); return true; }
  if (ios) { iosNativeBridge()?.avResume?.(); return true; }
  return false;
}

export function dispatchNativePause(exo: boolean, ios: boolean): boolean {
  if (exo) { nativeAndroidBridge()?.exoPause?.(); return true; }
  if (ios) { iosNativeBridge()?.avPause?.(); return true; }
  return false;
}

export function dispatchNativeVolume(exo: boolean, ios: boolean, volume: number, boost: number): boolean {
  if (exo) { nativeAndroidBridge()?.exoSetVolume?.(volume, boost); return true; }
  if (ios) { iosNativeBridge()?.avSetVolume?.(volume, boost); return true; }
  return false;
}

export function dispatchNativeSeek(exo: boolean, ios: boolean, targetSec: number): boolean {
  if (exo) { nativeAndroidBridge()?.exoSeek?.(targetSec); return true; }
  if (ios) { iosNativeBridge()?.avSeek?.(targetSec); return true; }
  return false;
}

export function dispatchNativeSpeed(exo: boolean, ios: boolean, rate: number): boolean {
  if (exo) { nativeAndroidBridge()?.exoSetSpeed?.(rate); return true; }
  if (ios) { iosNativeBridge()?.avSetRate?.(rate); return true; }
  return false;
}

export function dispatchNativeBrightness(exo: boolean, ios: boolean, hwLevel: number): void {
  if (exo) nativeAndroidBridge()?.setScreenBrightness?.(hwLevel);
  if (ios) iosNativeBridge()?.avSetBrightness?.(hwLevel);
}

export function dispatchNativeZoom(exo: boolean, ios: boolean, zoom: PlayerZoom): void {
  const mode = nativeZoomMode(zoom);
  if (exo) nativeAndroidBridge()?.exoSetZoom?.(mode);
  if (ios) iosNativeBridge()?.avSetZoom?.(mode);
}

export function dispatchNativeQuality(exo: boolean, ios: boolean, maxQuality: number, levelIdx: number): boolean {
  if (exo) {
    nativeAndroidBridge()?.exoSetQuality?.(levelIdx < 0 ? maxQuality : 0, levelIdx);
    return true;
  }
  if (ios) {
    const iosBridge = iosNativeBridge();
    if (iosBridge?.avSetQuality) {
      iosBridge.avSetQuality(levelIdx);
      return true;
    }
    try {
      const w = window as unknown as {
        webkit?: { messageHandlers?: { epAv?: { postMessage?: (msg: Record<string, unknown>) => void } } };
      };
      const epAv = w.webkit?.messageHandlers?.epAv;
      if (epAv?.postMessage) {
        epAv.postMessage({ action: 'setQuality', index: levelIdx });
        return true;
      }
    } catch { /* ignore */ }
    return false;
  }
  return false;
}

export interface NativeEventHandlerCtx {
  platform: NativeKind;
  req: PlayerRequest;
  isCancelled: () => boolean;
  isActive: () => boolean;
  browseChain: { idx: number; sites: unknown[] } | null;
  startedRef: MutableRefObject<boolean>;
  lastTimeRef: MutableRefObject<number>;
  lastDurRef: MutableRefObject<number>;
  lastUiTimeRef: MutableRefObject<number>;
  controlsVisibleRef: MutableRefObject<boolean>;
  cuesRef: MutableRefObject<PlayerCue[]>;
  secCuesRef: MutableRefObject<PlayerCue[]>;
  subTimingRef: MutableRefObject<number>;
  secSubTimingRef?: MutableRefObject<number>;
  getExpectedLoadId?: () => number;
  getLoadStartedAtMs?: () => number;
  loopARef: MutableRefObject<number | null>;
  loopBRef: MutableRefObject<number | null>;
  punchRef: MutableRefObject<(a: 'start' | 'pause' | 'stop') => void>;
  persistProgressRef: MutableRefObject<(pos: number, dur: number, force?: boolean) => void>;
  handleNativeEndedRef: MutableRefObject<(durOverride?: number) => void>;
  findCueBinary: (list: PlayerCue[], want: number) => string;
  fmtSpeedBps: (bps: number) => string;
  mediaSeek: (sec: number) => void;
  onPlaying: () => void;
  stopNativeOnce: (kind: NativeKind) => void;
  onFallback: () => void;
  handleFatalPlaybackError: (code?: number, detail?: string, errKind?: 'network' | 'decode' | 'src') => Promise<void>;
  notify: (msg: string, kind?: 'info' | 'ok' | 'error') => void;
  setPlaying: Dispatch<SetStateAction<boolean>>;
  setBuffering: Dispatch<SetStateAction<boolean>>;
  setDuration: Dispatch<SetStateAction<number>>;
  setTime: Dispatch<SetStateAction<number>>;
  setBuffered: Dispatch<SetStateAction<number>>;
  setSubText: Dispatch<SetStateAction<string>>;
  setSecSubText: Dispatch<SetStateAction<string>>;
  setLevels: Dispatch<SetStateAction<Level[]>>;
  setLevelIdx: Dispatch<SetStateAction<number>>;
  setAudioTracks: Dispatch<SetStateAction<PlayerTrackItem[]>>;
  setAudioIdx: Dispatch<SetStateAction<number>>;
  setNativeSubTracks: Dispatch<SetStateAction<PlayerTrackItem[]>>;
  setNativeSubIdx: Dispatch<SetStateAction<number>>;
  setMeasuredFps: Dispatch<SetStateAction<number>>;
  setStats: Dispatch<SetStateAction<PlayerStats | null>>;
  setDlSpeed: Dispatch<SetStateAction<string>>;
  setNativePip: Dispatch<SetStateAction<boolean>>;
  setInPip: Dispatch<SetStateAction<boolean>>;
}

export function shouldDeferNativeCurtainLift(d: Record<string, unknown>, posSec: number, elapsedMs?: number): boolean {
  if (d.firstFrame !== false) return false;
  if (d.tracksLoaded === true && d.hasVideo === false) return false;
  // Preserve backward compatibility with payloads that explicitly report hasVideo: false without tracksLoaded
  if (d.hasVideo !== true && d.tracksLoaded !== false) return false;
  if (typeof elapsedMs === 'number' && Number.isFinite(elapsedMs)) return elapsedMs < 2000;
  return posSec < 2.0;
}

export function createNativeEventHandler(ctx: NativeEventHandlerCtx): (ev: Event) => void {
  let wasPlaying = false;
  let endedFired = false;

  const mapTracks = (raw: unknown, fallbackName: string): PlayerTrackItem[] =>
    (Array.isArray(raw) ? (raw as Array<Record<string, unknown>>) : []).map((tr) => ({
      id: Number(tr.id ?? 0) || 0,
      name: String(tr.name ?? fallbackName),
      lang: String(tr.lang ?? '')
    }));

  return (ev: Event): void => {
    if (ctx.isCancelled() || !ctx.isActive()) return;
    const d = (ev as CustomEvent<Record<string, unknown>>).detail;
    if (!d || typeof d !== 'object') return;
    const expectedId = ctx.getExpectedLoadId?.() ?? 0;
    const evLoadId = typeof d.loadId === 'number' ? d.loadId : 0;
    if (expectedId > 0 && evLoadId > 0 && evLoadId !== expectedId) return;
    const kind = String(ctx.platform === 'exo' ? (d.kind ?? '') : (d.type ?? ''));

    if (kind === 'state') {
      const pos = Number(d.time ?? 0) || 0;
      const dur = Number(d.duration ?? 0) || 0;
      const isPlay = Boolean(d.playing);
      const isBuf = Boolean(d.buffering);
      ctx.setPlaying((cur) => (cur === isPlay ? cur : isPlay));
      ctx.setBuffering((cur) => (cur === isBuf ? cur : isBuf));
      const startedAt = ctx.getLoadStartedAtMs?.();
      const elapsedMs = typeof startedAt === 'number' && startedAt > 0 ? Math.max(0, Date.now() - startedAt) : undefined;
      const deferCurtain = shouldDeferNativeCurtainLift(d, pos, elapsedMs);
      if (ctx.platform === 'exo') {
        if (!isBuf && !deferCurtain && (((d.ready || isPlay) && !ctx.startedRef.current) || (isPlay && !wasPlaying))) ctx.onPlaying();
        if (isPlay) endedFired = false;
      } else if (isPlay) {
        endedFired = false;
        if (!deferCurtain && (!ctx.startedRef.current || !wasPlaying)) ctx.onPlaying();
      }
      if (isPlay && !wasPlaying && ctx.req.imdb) ctx.punchRef.current('start');
      if (dur > 0) ctx.setDuration((cur) => (Math.abs(cur - dur) < 0.25 ? cur : dur));
      ctx.lastTimeRef.current = pos;
      ctx.lastDurRef.current = dur;
      const nowMs = Date.now();
      if (ctx.controlsVisibleRef.current || nowMs - ctx.lastUiTimeRef.current >= 950) {
        ctx.lastUiTimeRef.current = nowMs;
        ctx.setTime(pos);
        if (ctx.platform === 'exo') {
          const buf = Number(d.buffered ?? 0) || 0;
          ctx.setBuffered(pos + buf);
        }
      }
      if (ctx.cuesRef.current.length > 0) {
        const line = ctx.findCueBinary(ctx.cuesRef.current, pos - ctx.subTimingRef.current);
        ctx.setSubText((cur) => (cur === line ? cur : line));
      }
      const secLine = ctx.findCueBinary(ctx.secCuesRef.current, pos - (ctx.secSubTimingRef?.current ?? ctx.subTimingRef.current));
      ctx.setSecSubText((cur) => (cur === secLine ? cur : secLine));
      if (ctx.loopARef.current !== null && ctx.loopBRef.current !== null && ctx.loopBRef.current > ctx.loopARef.current && pos >= ctx.loopBRef.current) {
        ctx.mediaSeek(ctx.loopARef.current);
      }
      const pausedNow = !isPlay && wasPlaying && !isBuf && (ctx.platform === 'exo' ? !d.ended : true);
      wasPlaying = isPlay;
      if (pausedNow) {
        if (ctx.req.imdb) ctx.punchRef.current('pause');
        ctx.persistProgressRef.current(pos, dur, true);
      } else {
        ctx.persistProgressRef.current(pos, dur, false);
      }
      if (ctx.platform === 'exo' && d.ended && !endedFired) {
        endedFired = true;
        ctx.handleNativeEndedRef.current(dur);
      }
      return;
    }

    if (kind === 'tracks') {
      if (ctx.platform === 'exo' || Array.isArray(d.levels)) {
        const rawLvls = Array.isArray(d.levels) ? (d.levels as Array<Record<string, unknown>>) : [];
        ctx.setLevels(rawLvls.map((l) => ({
          height: Number(l.height ?? 0) || 0,
          width: Number(l.width ?? 0) || 0,
          bitrate: Number(l.bitrate ?? 0) || 0,
          frameRate: Number(l.frameRate ?? 0) || 0,
          ...(typeof l.label === 'string' && l.label ? { name: l.label } : {})
        })) as unknown as Level[]);
        if (typeof d.currentLevel === 'number' && Number.isFinite(d.currentLevel)) {
          ctx.setLevelIdx(d.currentLevel);
        }
      }
      if (ctx.platform === 'exo' || Array.isArray(d.audioTracks)) {
        ctx.setAudioTracks(mapTracks(d.audioTracks, 'Audio'));
        ctx.setAudioIdx(Number(d.selectedAudio ?? -1));
      }
      if (Array.isArray(d.subtitleTracks)) {
        ctx.setNativeSubTracks(mapTracks(d.subtitleTracks, 'Subtitle'));
        ctx.setNativeSubIdx(Number(d.selectedSubtitle ?? -1));
      }
      return;
    }

    if (kind === 'pause') {
      wasPlaying = false;
      ctx.setPlaying(false);
      ctx.setBuffering(false);
      return;
    }

    if (kind === 'cues' && ctx.platform === 'exo') {
      if (ctx.cuesRef.current.length === 0) {
        const line = String(d.text ?? '');
        ctx.setSubText((cur) => (cur === line ? cur : line));
      }
      return;
    }

    if (kind === 'stats' && ctx.platform === 'exo') {
      const w = Number(d.width ?? 0) || 0;
      const h = Number(d.height ?? 0) || 0;
      const fps = Number(d.fps ?? 0) || 0;
      if (fps > 0) ctx.setMeasuredFps(fps);
      ctx.setStats({
        w,
        h,
        fps,
        bitrate: Number(d.bitrate ?? 0) || 0,
        buffer: Number(d.buffer ?? 0) || 0,
        dropped: 0,
        codec: String(d.codec ?? '') || undefined,
        net: Number(d.netKbps ?? 0) || undefined
      });
      const bps = Number(d.netBps ?? 0) || 0;
      if (bps > 0) ctx.setDlSpeed(ctx.fmtSpeedBps(bps));
      return;
    }

    if (kind === 'pip' && ctx.platform === 'ios') {
      const active = Boolean(d.pipActive);
      ctx.setNativePip(active);
      ctx.setInPip(active);
      return;
    }

    if (kind === 'ended' && ctx.platform === 'ios') {
      wasPlaying = false;
      if (!endedFired) {
        endedFired = true;
        ctx.handleNativeEndedRef.current(Number(d.duration ?? 0) || ctx.lastDurRef.current);
      }
      return;
    }

    if (kind === 'error') {
      const hasAlt = hasAlternatePlaybackSource(ctx.req, ctx.browseChain);
      if (ctx.platform === 'exo') {
        const msg = String(d.message ?? 'Hardware player error');
        const code = Number(d.code ?? 0) || undefined;
        const httpStatus = Number(d.httpStatus ?? 0) || undefined;
        const isIoNetworkError = typeof code === 'number' && code >= 2000 && code < 3000;
        if (!ctx.startedRef.current && !hasAlt && !isIoNetworkError) {
          ctx.stopNativeOnce('exo');
          ctx.onFallback();
          ctx.notify('Hardware decoder error — switching to WebView player…', 'info');
          return;
        }
        ctx.stopNativeOnce('exo');
        void ctx.handleFatalPlaybackError(httpStatus, msg, isIoNetworkError ? 'network' : undefined);
        return;
      }
      const msg = String(d.error ?? 'AVPlayer error');
      if (!ctx.startedRef.current && !hasAlt) {
        ctx.stopNativeOnce('ios');
        ctx.onFallback();
        return;
      }
      ctx.stopNativeOnce('ios');
      void ctx.handleFatalPlaybackError(undefined, msg);
    }
  };
}
