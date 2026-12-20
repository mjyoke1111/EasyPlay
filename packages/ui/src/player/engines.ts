import type { Dispatch, MutableRefObject, SetStateAction } from 'react';
import type HlsType from 'hls.js';
import type { Level } from 'hls.js';
import { playUrl, type PlayerRequest } from '../api';
import { isLowMemoryTv } from '../nav';
import { loadDash, loadHls, loadMpegts } from '../tv-vendor';
import { computeStartPositionSec, type PlayerTrackItem } from './helpers';

export type MpegTsPlayer = { pause?(): void; unload?(): void; detachMediaElement?(): void; destroy(): void };
export type DashBitrateInfo = { mediaType?: string; bitrate?: number; width?: number; height?: number; qualityIndex?: number };
export type DashMediaInfo = { id?: string | null; index?: number | null; lang?: string | null; labels?: Array<{ text?: string; lang?: string }>; roles?: string[] | null };
export type DashPlayer = {
  initialize(v: HTMLVideoElement, u: string, auto: boolean): void;
  updateSettings?(s: Record<string, unknown>): void;
  getSettings?(): { streaming?: { abr?: { autoSwitchBitrate?: { video?: boolean } } } };
  on?(ev: string, cb: (e: Record<string, unknown>) => void): void;
  getBitrateInfoListFor?(type: 'video' | 'audio' | 'text'): DashBitrateInfo[];
  getQualityFor?(type: 'video' | 'audio' | 'text'): number;
  setQualityFor?(type: 'video' | 'audio' | 'text', value: number, replace?: boolean): void;
  getTracksFor?(type: 'video' | 'audio' | 'text'): DashMediaInfo[];
  getCurrentTrackFor?(type: 'video' | 'audio' | 'text'): DashMediaInfo | null;
  setCurrentTrack?(track: DashMediaInfo, noSettingsSave?: boolean): void;
  getAverageThroughput?(type: 'video' | 'audio' | 'text'): number;
  reset?(): void;
  destroy(): void;
};

export interface EngineCtx {
  video: HTMLVideoElement;
  url: string;
  req: PlayerRequest;
  live: boolean;
  proxied: boolean;
  isCancelled: () => boolean;
  isNativeActive: () => boolean;
  hlsRef: MutableRefObject<HlsType | null>;
  dashRef: MutableRefObject<DashPlayer | null>;
  mpegtsRef: MutableRefObject<MpegTsPlayer | null>;
  startedRef: MutableRefObject<boolean>;
  hlsNetRetriesRef: MutableRefObject<number>;
  mediaErrRef: MutableRefObject<{ count: number; lastAt: number }>;
  midNetErrRef: MutableRefObject<{ count: number; lastAt: number }>;
  proxyResumeSecRef: MutableRefObject<number>;
  initialResumeRef: MutableRefObject<number>;
  directProxyRetriedRef: MutableRefObject<boolean>;
  netBytesRef: MutableRefObject<number>;
  prefAudioLangRef: MutableRefObject<string>;
  errorRef: MutableRefObject<string | null>;
  setLevels: Dispatch<SetStateAction<Level[]>>;
  setLevelIdx: Dispatch<SetStateAction<number>>;
  setAudioTracks: Dispatch<SetStateAction<PlayerTrackItem[]>>;
  setAudioIdx: Dispatch<SetStateAction<number>>;
  setTrackTick: Dispatch<SetStateAction<number>>;
  setError: Dispatch<SetStateAction<string | null>>;
  tryStartPlay: () => void;
  tryDirectProxyFallback: () => boolean;
  tryBackupMirror: (reasonMsg: string, preferCompatible?: boolean) => boolean;
  tryAutoReRace: (reasonMsg: string) => boolean;
  handleFatalPlaybackError: (httpStatus?: number, detail?: string, errKind?: 'network' | 'decode' | 'src') => Promise<void>;
  maxQualityCap: (fallback?: number) => number;
  capAutoLevel: (hls: HlsType, levels: Level[], cap: number) => void;
  pickBestLevelIdx: (levels: Level[], cap: number) => number;
  matchesAudioPref: (want: string, lang?: string, name?: string) => boolean;
  lsGet: (key: string) => string | null;
}

export interface EngineController {
  attachWebMedia: () => Promise<void>;
  startStallWatchdog: () => void;
  stopStallWatchdog: () => void;
  onStallWatch: () => void;
  clearStallWatch: () => void;
  destroyAll: () => void;
}

export function createEngineController(ctx: EngineCtx): EngineController {
  let netRetryTimer: number | undefined;
  let stallTimer: number | undefined;
  let stallFailTimer: number | undefined;
  let stallPrewarmAbort: AbortController | null = null;
  let stallWatchInterval: number | undefined;
  let lastWatchTime = -1;
  let lastNetBytes = 0;
  let lastBufferedEnd = -1;
  let lastHlsActivityAt = 0;
  let stallSinceMs = 0;
  let hlsSoftKickDone = false;
  let hlsStallRecovered = false;

  const getBufferedEndAhead = (v: HTMLVideoElement): number => {
    try {
      const b = v.buffered;
      if (!b || !b.length) return -1;
      const cur = v.currentTime || 0;
      for (let i = 0; i < b.length; i++) {
        if (b.start(i) <= cur + 0.5 && b.end(i) >= cur) return b.end(i);
      }
      return !ctx.startedRef.current ? b.end(b.length - 1) : -1;
    } catch {
      return -1;
    }
  };

  const stopStallWatchdog = (): void => {
    if (stallWatchInterval !== undefined) {
      window.clearInterval(stallWatchInterval);
      stallWatchInterval = undefined;
    }
    stallSinceMs = 0;
    hlsSoftKickDone = false;
    hlsStallRecovered = false;
  };

  const clearStallWatch = (): void => {
    window.clearTimeout(stallTimer);
    window.clearTimeout(stallFailTimer);
    if (stallPrewarmAbort) {
      try { stallPrewarmAbort.abort(); } catch { /* ignore */ }
      stallPrewarmAbort = null;
    }
  };

  const destroyHls = (): void => {
    stopStallWatchdog();
    const h = ctx.hlsRef.current;
    ctx.hlsRef.current = null;
    if (h) {
      try { h.detachMedia(); } catch { /* ignore */ }
      try { h.destroy(); } catch { /* already destroyed */ }
    }
  };

  const destroyDash = (): void => {
    const d = ctx.dashRef.current;
    ctx.dashRef.current = null;
    if (d) {
      try { d.reset?.(); } catch { /* ignore */ }
      try { d.destroy(); } catch { /* already reset */ }
    }
  };

  const destroyMpegts = (): void => {
    const videoExt = ctx.video as unknown as { _mpegtsPlayer?: MpegTsPlayer };
    const p = ctx.mpegtsRef.current || videoExt._mpegtsPlayer || null;
    ctx.mpegtsRef.current = null;
    if (videoExt._mpegtsPlayer) delete videoExt._mpegtsPlayer;
    if (p) {
      try { p.pause?.(); p.unload?.(); p.detachMediaElement?.(); p.destroy(); }
      catch { /* already destroyed */ }
    }
  };

  const startStallWatchdog = (): void => {
    if (ctx.isCancelled() || ctx.isNativeActive() || stallWatchInterval !== undefined) return;
    lastWatchTime = ctx.video.currentTime;
    lastNetBytes = ctx.netBytesRef.current;
    lastBufferedEnd = getBufferedEndAhead(ctx.video);
    stallSinceMs = 0;
    hlsSoftKickDone = false;
    hlsStallRecovered = false;
    const hasBackup = !ctx.live && Boolean(ctx.req.backups?.some((b) => b.url && b.url !== ctx.req.url));
    stallWatchInterval = window.setInterval(() => {
      if (ctx.isCancelled()) { stopStallWatchdog(); return; }
      if (ctx.video.paused || ctx.video.ended || ctx.errorRef.current) { stopStallWatchdog(); return; }
      const now = Date.now();
      const curT = ctx.video.currentTime;
      const curBytes = ctx.netBytesRef.current;
      const bufEnd = getBufferedEndAhead(ctx.video);
      const timeAdvanced = curT > lastWatchTime + 0.05 || Math.abs(curT - lastWatchTime) > 0.25;
      const bytesGrew = curBytes > lastNetBytes;
      const bufGrew = bufEnd > lastBufferedEnd + 0.15;
      const hlsActiveRecently = lastHlsActivityAt > 0 && now - lastHlsActivityAt < 4000;
      const readyHealthy = ctx.video.readyState >= 3 && (ctx.startedRef.current || bufEnd - curT >= 1.5);
      if (curBytes > lastNetBytes) lastNetBytes = curBytes;
      if (bufEnd > lastBufferedEnd) lastBufferedEnd = bufEnd;
      if (timeAdvanced || bytesGrew || bufGrew || hlsActiveRecently || readyHealthy) {
        if (timeAdvanced) {
          lastWatchTime = curT;
          hlsSoftKickDone = false;
          hlsStallRecovered = false;
        }
        stallSinceMs = 0;
        return;
      }
      if (!stallSinceMs) { stallSinceMs = now; return; }
      const stalledFor = now - stallSinceMs;
      const activeHls = ctx.hlsRef.current;
      if (activeHls) {
        if (!hlsSoftKickDone && stalledFor >= 8000) {
          hlsSoftKickDone = true;
          try { activeHls.startLoad(); } catch { /* ignore */ }
          return;
        }
        if (ctx.startedRef.current && !hlsStallRecovered && stalledFor >= 14000) {
          hlsStallRecovered = true;
          try {
            activeHls.recoverMediaError();
            activeHls.startLoad();
          } catch {
            try { activeHls.startLoad(); } catch { /* ignore */ }
          }
          return;
        }
        const hlsFailMs = !ctx.startedRef.current ? (hasBackup ? 16000 : 22000) : 18000;
        if (stalledFor < hlsFailMs) return;
      } else {
        const directFailMs = !ctx.startedRef.current ? (hasBackup ? 16000 : 22000) : 14000;
        if (stalledFor < directFailMs) return;
      }

      stopStallWatchdog();
      if (!ctx.live) {
        if (!ctx.tryBackupMirror('Stream stalled — seamlessly switching to {host} ({q})…')) {
          ctx.tryAutoReRace('Stream stalled — finding a faster mirror…');
        }
      } else if (activeHls) {
        try { activeHls.startLoad(); } catch { /* ignore */ }
      }
    }, 500);
  };

  const onStallWatch = (): void => {
    clearStallWatch();
    const hasBackup = !ctx.live && Boolean(ctx.req.backups?.some((b) => b.url && b.url !== ctx.req.url));
    const hlsActive = Boolean(ctx.hlsRef.current);
    const snapBytes = ctx.netBytesRef.current;
    const snapBuf = getBufferedEndAhead(ctx.video);
    const snapTime = ctx.video.currentTime;
    const madeProgress = (): boolean => {
      const curBuf = getBufferedEndAhead(ctx.video);
      return ctx.netBytesRef.current > snapBytes
        || curBuf > snapBuf + 0.15
        || Math.abs(ctx.video.currentTime - snapTime) > 0.2
        || (lastHlsActivityAt > 0 && Date.now() - lastHlsActivityAt < 4000)
        || (ctx.video.readyState >= 3 && (ctx.startedRef.current || curBuf - ctx.video.currentTime >= 1.5));
    };
    stallTimer = window.setTimeout(() => {
      if (ctx.isCancelled() || ctx.video.paused || ctx.errorRef.current || madeProgress()) return;
      if (!hlsActive && ctx.startedRef.current && ctx.video.currentTime >= 1 && !ctx.video.seeking
          && isFinite(ctx.video.duration) && ctx.video.currentTime + 1 < ctx.video.duration) {
        ctx.video.currentTime += 0.1;
      }
      const nb = (ctx.req.backups ?? []).find((b) => b.url && b.url !== ctx.req.url);
      if (!ctx.live && nb) {
        const ac = typeof AbortController === 'function' ? new AbortController() : null;
        stallPrewarmAbort = ac;
        const prewarmUrl = playUrl({ ...ctx.req, url: nb.url, type: nb.type, headers: nb.headers }).url;
        void fetch(prewarmUrl, {
          method: 'GET',
          headers: { Range: 'bytes=0-0' },
          ...(ac ? { signal: ac.signal } : {})
        })
          .then((res) => {
            try { void res.body?.cancel()?.catch(() => undefined); } catch { /* ignore */ }
          })
          .catch(() => undefined)
          .finally(() => {
            if (stallPrewarmAbort === ac) stallPrewarmAbort = null;
          });
      }
    }, hasBackup ? 7000 : 12000);
    if (!hlsActive && (hasBackup || (!ctx.live && ctx.req.raceContext && !ctx.req.autoReRaced))) {
      const failMs = !ctx.startedRef.current ? (hasBackup ? 16000 : 22000) : (hasBackup ? 14000 : 20000);
      stallFailTimer = window.setTimeout(() => {
        if (ctx.isCancelled() || ctx.video.paused || ctx.errorRef.current) return;
        if (madeProgress()) {
          onStallWatch();
          return;
        }
        if (!ctx.tryBackupMirror('Stream stalled — seamlessly switching to {host} ({q})…')) {
          ctx.tryAutoReRace('Stream stalled — finding a faster mirror…');
        }
      }, failMs);
    }
  };

  const attachWebMedia = async (): Promise<void> => {
    let type = ctx.req.type ?? 'unknown';
    if (type === 'unknown' && /\.(png|jpe?g|webp|gif)(\?|#|$)/i.test(ctx.req.url)) type = 'ts';
    const allowWorker = typeof location === 'undefined' || location.protocol !== 'file:';

    const startMpegTs = async (): Promise<void> => {
      const mpegts = await loadMpegts();
      if (ctx.isCancelled()) return;
      if (!mpegts.isSupported()) { ctx.setError('This browser cannot play MPEG-TS streams. Try the desktop app.'); return; }
      destroyMpegts();
      const player = mpegts.createPlayer(
        { type: 'mpegts', isLive: ctx.live, url: ctx.url },
        {
          enableWorker: allowWorker, enableStashBuffer: !ctx.live, stashInitialSize: ctx.live ? 128 : 384,
          liveBufferLatencyChasing: ctx.live, liveBufferLatencyMaxLatency: 4, liveBufferLatencyMinRemain: 1, autoCleanupSourceBuffer: true
        }
      );
      ctx.mpegtsRef.current = player;
      (ctx.video as unknown as { _mpegtsPlayer?: unknown })._mpegtsPlayer = player;
      player.attachMediaElement(ctx.video);
      player.on(mpegts.Events.ERROR, (errorType: unknown, errorDetail: unknown, errorInfo: unknown) => {
        if (ctx.isCancelled() || ctx.mpegtsRef.current !== player) return;
        const info = errorInfo as { code?: number; msg?: string } | undefined;
        const detailStr = typeof errorDetail === 'string' && errorDetail ? errorDetail : undefined;
        const msg = info?.msg || detailStr;
        const mediaErrVal = (mpegts as unknown as { ErrorTypes?: { MEDIA_ERROR?: unknown } }).ErrorTypes?.MEDIA_ERROR;
        const errKind = errorType === 'MediaError' || (mediaErrVal !== undefined && errorType === mediaErrVal) ? 'decode' : 'network';
        void ctx.handleFatalPlaybackError(info?.code, msg, errKind);
      });
      player.load();
      ctx.tryStartPlay();
    };

    const lowMemTv = isLowMemoryTv();
    const memGb = typeof navigator !== 'undefined' ? Number((navigator as unknown as { deviceMemory?: number }).deviceMemory ?? 0) : 0;
    const strictLowRam = memGb > 0 && memGb <= 1;

    let hlsAudioAutoSelected = false;
    let dashAudioAutoSelected = false;

    if (type === 'hls' || type === 'unknown') {
      const Hls = await loadHls();
      if (ctx.isCancelled()) return;
      if (Hls.isSupported()) {
        destroyHls();
        const startPos = computeStartPositionSec(ctx.proxyResumeSecRef.current, ctx.initialResumeRef.current, ctx.req.fromStart, ctx.live, -1);
        const hls = new Hls({
          autoStartLoad: false, lowLatencyMode: ctx.live, enableWorker: allowWorker,
          backBufferLength: lowMemTv ? 15 : 45, maxBufferLength: lowMemTv ? 18 : 30,
          maxMaxBufferLength: lowMemTv ? 30 : 60, maxBufferSize: (lowMemTv ? 30 : 60) * 1_000_000,
          // Avoid main-thread startup FPS-drop capping on 4K streams
          capLevelOnFPSDrop: false, startFragPrefetch: true, testBandwidth: false, progressive: true,
          fragLoadingTimeOut: 20000, manifestLoadingTimeOut: 15000, fragLoadingMaxRetry: 4, levelLoadingMaxRetry: 4,
          fragLoadingRetryDelay: 200, levelLoadingRetryDelay: 200, nudgeMaxRetry: 5, maxBufferHole: 0.5,
          startLevel: -1, abrEwmaDefaultEstimate: strictLowRam ? 24_000_000 : 50_000_000,
          abrBandWidthFactor: 0.95, abrBandWidthUpFactor: 0.85,
          abrEwmaFastVoD: 4.0, abrEwmaSlowVoD: 9.0, abrEwmaFastLive: 2.0, abrEwmaSlowLive: 6.0,
          capLevelToPlayerSize: false, startPosition: startPos
        });
        ctx.hlsRef.current = hls;
        hls.attachMedia(ctx.video);
        hls.loadSource(ctx.url);
        const markHlsActive = (): void => {
          if (!ctx.isCancelled() && ctx.hlsRef.current === hls) lastHlsActivityAt = Date.now();
        };
        hls.on(Hls.Events.MANIFEST_LOADING, markHlsActive);
        hls.on(Hls.Events.MANIFEST_PARSED, (_e, data) => {
          if (ctx.isCancelled() || ctx.hlsRef.current !== hls) return;
          lastHlsActivityAt = Date.now();
          ctx.setLevels(data.levels);
          const cap = ctx.maxQualityCap();
          ctx.capAutoLevel(hls, data.levels, cap);
          const bestIdx = ctx.pickBestLevelIdx(data.levels, cap);
          if (bestIdx >= 0) {
            hls.firstLevel = bestIdx;
            hls.startLevel = bestIdx;
          }
          hls.startLoad(startPos);
          ctx.tryStartPlay();
        });
        hls.on(Hls.Events.LEVEL_LOADED, markHlsActive);
        hls.on(Hls.Events.FRAG_LOADING, markHlsActive);
        hls.on(Hls.Events.FRAG_PARSED, markHlsActive);
        hls.on(Hls.Events.FRAG_BUFFERED, markHlsActive);
        hls.on(Hls.Events.LEVEL_SWITCHED, () => {
          if (ctx.isCancelled() || ctx.hlsRef.current !== hls) return;
          ctx.setLevelIdx(hls.autoLevelEnabled ? -1 : hls.currentLevel);
        });
        hls.on(Hls.Events.FRAG_LOADED, (_e, data) => {
          if (ctx.isCancelled() || ctx.hlsRef.current !== hls) return;
          lastHlsActivityAt = Date.now();
          const loaded = Number((data as { frag?: { stats?: { loaded?: number } } })?.frag?.stats?.loaded ?? 0);
          if (loaded > 0) ctx.netBytesRef.current += loaded;
        });
        hls.on(Hls.Events.AUDIO_TRACKS_UPDATED, (_e, data) => {
          if (ctx.isCancelled() || ctx.hlsRef.current !== hls) return;
          ctx.setAudioTracks(data.audioTracks.map((tr, i) => {
            const lang = tr.lang && tr.lang !== 'und' ? tr.lang : '';
            let lbl = tr.name && !/^(stream|audio|track)[ _-]?\d*$/i.test(tr.name) ? tr.name : '';
            if (lbl && lang && lbl.includes(',')) lbl = '';
            return { id: i, name: lbl || (lang ? lang.toUpperCase() : `Audio ${i + 1}`), lang };
          }));
          if (!hlsAudioAutoSelected && data.audioTracks.length > 0) {
            hlsAudioAutoSelected = true;
            const want = ctx.lsGet('easyplay.audioLang') || ctx.prefAudioLangRef.current;
            if (want) {
              const hit = data.audioTracks.findIndex((tr) => ctx.matchesAudioPref(want, tr.lang, tr.name));
              if (hit >= 0 && hls.audioTrack !== hit) hls.audioTrack = hit;
            }
          }
          ctx.setAudioIdx(hls.audioTrack);
        });
        hls.on(Hls.Events.SUBTITLE_TRACKS_UPDATED, () => {
          if (!ctx.isCancelled() && ctx.hlsRef.current === hls) ctx.setTrackTick((x) => x + 1);
        });
        hls.on(Hls.Events.ERROR, (_e, data) => {
          if (ctx.isCancelled() || ctx.hlsRef.current !== hls || !data.fatal) return;
          const code = (data as { response?: { code?: number } }).response?.code;
          if (type === 'unknown' && !ctx.startedRef.current && data.details === Hls.ErrorDetails.MANIFEST_PARSING_ERROR) {
            destroyHls();
            void fetch(ctx.url, { method: 'GET', headers: { range: 'bytes=0-0' } })
              .then(async (probe) => {
                const ct = (probe.headers.get('content-type') ?? '').toLowerCase();
                try { await probe.body?.cancel(); } catch { /* ignore */ }
                if (ctx.isCancelled()) return;
                if (ct.includes('mp2t')) { await startMpegTs(); return; }
                ctx.video.src = ctx.url;
                ctx.tryStartPlay();
              })
              .catch(() => void ctx.handleFatalPlaybackError(code, data.details));
            return;
          }
          if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
            if (!ctx.proxied && !ctx.directProxyRetriedRef.current && (!code || code === 0)) {
              void ctx.handleFatalPlaybackError(code, data.details, 'network');
              return;
            }
            if ((code && code >= 400) || (ctx.live && ctx.startedRef.current)) {
              void ctx.handleFatalPlaybackError(code, data.details, 'network');
              return;
            }
            const retryAfter = (ms: number): void => {
              window.clearTimeout(netRetryTimer);
              netRetryTimer = window.setTimeout(() => { if (!ctx.isCancelled() && ctx.hlsRef.current === hls) hls.startLoad(); }, ms);
            };
            if (!ctx.startedRef.current) {
              if (++ctx.hlsNetRetriesRef.current <= 2) retryAfter(600);
              else void ctx.handleFatalPlaybackError(code, data.details, 'network');
            } else {
              const now = Date.now();
              if (now - ctx.midNetErrRef.current.lastAt > 45_000) ctx.midNetErrRef.current.count = 0;
              ctx.midNetErrRef.current.lastAt = now;
              if (++ctx.midNetErrRef.current.count <= 3) retryAfter([600, 1500, 3000][ctx.midNetErrRef.current.count - 1]);
              else void ctx.handleFatalPlaybackError(code, data.details, 'network');
            }
          } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
            // Disguised / junk-prefixed segments: route through the unpacking proxy relay first
            if (data.details === 'fragParsingError' && !ctx.proxied && ctx.tryDirectProxyFallback()) return;
            const now = Date.now();
            if (now - ctx.mediaErrRef.current.lastAt > 60_000) ctx.mediaErrRef.current.count = 0;
            ctx.mediaErrRef.current.lastAt = now;
            const n = ++ctx.mediaErrRef.current.count;
            if (n === 1) hls.recoverMediaError();
            else if (n === 2) { hls.swapAudioCodec(); hls.recoverMediaError(); }
            else if (data.details === 'fragParsingError') {
              void ctx.handleFatalPlaybackError(code, 'This stream sends segments the in-app player cannot parse (fragParsingError) — try another source or an External Player.', 'decode');
            } else {
              void ctx.handleFatalPlaybackError(code, data.details, 'decode');
            }
          } else {
            void ctx.handleFatalPlaybackError(code, data.details);
          }
        });
        return;
      }
      if (ctx.video.canPlayType('application/vnd.apple.mpegurl') || ctx.video.canPlayType('application/x-mpegurl')) {
        ctx.video.src = ctx.url;
        ctx.tryStartPlay();
        return;
      }
    }

    if (type === 'dash') {
      const rawDash = await loadDash();
      if (ctx.isCancelled()) return;
      const mod = ((rawDash as { default?: unknown }).default ?? rawDash) as {
        MediaPlayer?: (() => { create(): DashPlayer }) & {
          events?: {
            ERROR?: string;
            STREAM_INITIALIZED?: string;
            PLAYBACK_METADATA_LOADED?: string;
            QUALITY_CHANGE_RENDERED?: string;
            TRACK_CHANGE_RENDERED?: string;
            TEXT_TRACKS_ADDED?: string;
          };
        };
        create?: () => DashPlayer;
      };
      const player = typeof mod.MediaPlayer === 'function' ? mod.MediaPlayer().create() : mod.create?.();
      if (!player) { ctx.setError('This browser cannot play DASH streams.'); return; }
      destroyDash();
      ctx.dashRef.current = player;
      const qCap = ctx.maxQualityCap();
      const maxVideoBitrate = qCap === 1080 ? 12000 : qCap === 720 ? 5500 : qCap === 480 ? 2500 : -1;
      player.updateSettings?.({
        streaming: {
          liveCatchup: { enabled: ctx.live },
          abr: {
            initialBitrate: { video: qCap > 0 ? (strictLowRam ? 12000 : 35000) : -1 },
            initialRepresentationRatio: { video: 1 },
            ...(maxVideoBitrate > 0 ? { maxBitrate: { video: maxVideoBitrate } } : {}),
            limitBitrateByPortal: false
          },
          buffer: { fastSwitchEnabled: true, bufferTimeAtTopQuality: lowMemTv ? 12 : 24, stableBufferTime: lowMemTv ? 8 : 12, initialBufferLevel: 0.4 }
        }
      });

      const syncDashMedia = (): void => {
        if (ctx.isCancelled() || ctx.dashRef.current !== player) return;
        const bitrates = player.getBitrateInfoListFor?.('video') ?? [];
        if (bitrates.length > 0) {
          const mappedLevels = bitrates.map((b) => ({
            height: Number(b.height ?? 0) || 0,
            width: Number(b.width ?? 0) || 0,
            bitrate: Number(b.bitrate ?? 0) || 0
          })) as unknown as Level[];
          ctx.setLevels(mappedLevels);
          if (qCap > 0) {
            let maxCapBps = 0;
            for (let i = 0; i < mappedLevels.length; i++) {
              const h = mappedLevels[i]?.height ?? 0;
              const bw = mappedLevels[i]?.bitrate ?? 0;
              if (h > 0 && h <= qCap && bw > maxCapBps) maxCapBps = bw;
            }
            if (maxCapBps > 0) {
              player.updateSettings?.({ streaming: { abr: { maxBitrate: { video: Math.ceil(maxCapBps / 1000) } } } });
            }
          }
          const autoVideo = player.getSettings?.()?.streaming?.abr?.autoSwitchBitrate?.video !== false;
          const q = player.getQualityFor?.('video');
          ctx.setLevelIdx(autoVideo ? -1 : (typeof q === 'number' && q >= 0 ? q : -1));
        }

        const tracks = player.getTracksFor?.('audio') ?? [];
        if (tracks.length > 0) {
          const mappedAudio: PlayerTrackItem[] = tracks.map((tr, i) => {
            const lang = tr.lang && tr.lang !== 'und' ? String(tr.lang) : '';
            const rawLbl = tr.labels?.[0]?.text ? String(tr.labels[0].text).trim() : '';
            const role = Array.isArray(tr.roles) && tr.roles.length ? String(tr.roles[0]).trim() : '';
            const base = rawLbl || (lang ? lang.toUpperCase() : `Audio ${i + 1}`);
            const name = role && role !== 'main' && base.toLowerCase().indexOf(role.toLowerCase()) < 0 ? `${base} (${role})` : base;
            return { id: i, name, lang };
          });
          ctx.setAudioTracks(mappedAudio);
          const curTrack = player.getCurrentTrackFor?.('audio') ?? null;
          let selIdx = curTrack
            ? tracks.findIndex((tr) => tr === curTrack || (tr.id != null && curTrack.id != null && tr.id === curTrack.id && tr.index === curTrack.index))
            : 0;
          if (selIdx < 0) selIdx = 0;
          if (!dashAudioAutoSelected) {
            dashAudioAutoSelected = true;
            const want = ctx.lsGet('easyplay.audioLang') || ctx.prefAudioLangRef.current;
            if (want) {
              const hit = mappedAudio.findIndex((tr) => ctx.matchesAudioPref(want, tr.lang, tr.name));
              if (hit >= 0 && tracks[hit] && hit !== selIdx) {
                player.setCurrentTrack?.(tracks[hit]);
                selIdx = hit;
              }
            }
          }
          ctx.setAudioIdx(selIdx);
        }
        ctx.setTrackTick((x) => x + 1);
      };

      const evs = mod.MediaPlayer?.events;
      player.on?.(evs?.STREAM_INITIALIZED ?? 'streamInitialized', syncDashMedia);
      player.on?.(evs?.PLAYBACK_METADATA_LOADED ?? 'playbackMetaDataLoaded', syncDashMedia);
      player.on?.(evs?.QUALITY_CHANGE_RENDERED ?? 'qualityChangeRendered', (ev) => {
        if (ctx.isCancelled() || ctx.dashRef.current !== player) return;
        if (ev?.mediaType && ev.mediaType !== 'video') return;
        const autoVideo = player.getSettings?.()?.streaming?.abr?.autoSwitchBitrate?.video !== false;
        const q = typeof ev?.newQuality === 'number' ? ev.newQuality : player.getQualityFor?.('video');
        ctx.setLevelIdx(autoVideo ? -1 : (typeof q === 'number' && q >= 0 ? q : -1));
        ctx.setTrackTick((x) => x + 1);
      });
      player.on?.(evs?.TRACK_CHANGE_RENDERED ?? 'trackChangeRendered', (ev) => {
        if (ctx.isCancelled() || ctx.dashRef.current !== player) return;
        if (ev?.mediaType === 'audio') syncDashMedia();
        else if (ev?.mediaType === 'text') ctx.setTrackTick((x) => x + 1);
      });
      player.on?.(evs?.TEXT_TRACKS_ADDED ?? 'textTracksAdded', () => {
        if (!ctx.isCancelled() && ctx.dashRef.current === player) ctx.setTrackTick((x) => x + 1);
      });
      player.on?.(evs?.ERROR ?? 'error', (ev) => {
        if (ctx.isCancelled() || ctx.dashRef.current !== player) return;
        const err = (ev as { error?: { code?: number; message?: string } })?.error;
        void ctx.handleFatalPlaybackError(err?.code, err?.message ?? 'DASH playback error');
      });
      const dashStart = computeStartPositionSec(ctx.proxyResumeSecRef.current, ctx.initialResumeRef.current, ctx.req.fromStart, ctx.live, 0);
      const dashUrl = dashStart > 2 && !ctx.url.includes('#') ? `${ctx.url}#t=${Math.floor(dashStart)}` : ctx.url;
      player.initialize(ctx.video, dashUrl, true);
      ctx.tryStartPlay();
      return;
    }

    if (type === 'ts') { await startMpegTs(); return; }
    const mp4Start = computeStartPositionSec(ctx.proxyResumeSecRef.current, ctx.initialResumeRef.current, ctx.req.fromStart, ctx.live, 0);
    ctx.video.src = mp4Start > 2 && !ctx.url.includes('#') ? `${ctx.url}#t=${Math.floor(mp4Start)}` : ctx.url;
    ctx.tryStartPlay();
  };

  return {
    attachWebMedia,
    startStallWatchdog,
    stopStallWatchdog,
    onStallWatch,
    clearStallWatch,
    destroyAll: () => {
      window.clearTimeout(netRetryTimer);
      clearStallWatch();
      stopStallWatchdog();
      destroyMpegts();
      destroyHls();
      destroyDash();
    }
  };
}
