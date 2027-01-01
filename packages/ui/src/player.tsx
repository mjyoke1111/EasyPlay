import { useCallback, useEffect, useMemo, useRef, useState, type JSX, type ReactNode } from 'react';
import type HlsType from 'hls.js';
import type { Level } from 'hls.js';
import {
  api, clientIdentity, desktopBridge, getPlatformInfo, isStandaloneMode, nativeAndroidBridge, peekCache, playUrl, screenClients,
  type CastDeviceInfo, type PlayerRequest, type RaceResult, type SiteSnapshot
} from './api';
import { SUB_STYLE_KEY, loadSubStyle, useTheme, type SubStyle } from './theme';
import { navigate, openPlayer, requestEpisode, toast, ui, useStoreSelector } from './store';
import type {
  CatalogEpisode, CatalogTitle, PlayerBarControlId, RaceStreamCandidate, SiteSubtitle, StreamMetaTags, StreamType
} from '@easyplay/core';
import {
  cleanHost, cleanSubtitleQuery, continueTitle, decodeSubtitleBytes, detectStreamType,
  findActiveSubtitleCue, inferHeightFromBandwidth, isAudioLabel, normalizeAndConvertSubtitleToVtt,
  normalizePlayerBarPins, normalizeVideoHeight, parseStreamMetaTags, parseSubtitleCues, subLangMatches
} from '@easyplay/core';
import { IconBack, IconCheck } from './icons';
import { t } from './i18n';
import { isLowMemoryTv } from './nav';
import {
  AMBIENT_SAMPLE_MS, AMBIENT_STEP_MS, AmbientSampleBuffer, stepAmbientRgb,
  AUDIO_DSP_DEFAULTS, AudioDspRack, EQ_PRESET_GAINS, EQ_PRESET_LABELS, VIDEO_DEFAULTS,
  VIDEO_PRESETS, VIDEO_PRESET_LABELS, buildVideoCssFilter, formatBoostLabel, gammaExponent,
  isDspActive, isVideoEnhanceActive, loadAudioDsp, loadVideoEnhance, saveAudioDsp, saveVideoEnhance,
  sharpenMatrixValues, syncAndroidAudioDsp, syncAndroidVideoFilter, syncIosAudioDsp, syncIosVideoFilter,
  type AudioDspConfig, type EqGains5, type EqPresetId, type VideoEnhanceConfig, type VideoPresetId
} from './player-dsp';
import {
  TV_COLOR_KEYS, getAndroidDisplayCaps, iosHaptic, iosNativeBridge, tvNativeBridge, type TvDisplayCaps
} from './tv-native';
import type { ExternalPlayerAction } from './components/PlayerPills';
import {
  buildNextEpisodeRacePayload, buildReRacePayload, classifyDoubleClickZone, classifyVideoMediaError,
  formatFriendlyPlaybackError, isHlsPrewarmSafeUrl
} from './ux-helpers';
import {
  PLAYER_BAR_PINS_KEY,
  buildExternalQuickActions,
  buildTimelineSegments,
  computeStreamSpecMeta,
  computeVideoAspectStyle,
  formatAudioBadge,
  formatNowPlayingMeta,
  isLocalOrBlobStreamUrl,
  launchExternalPlayer,
  loadPlayerBarPins,
  reorderPlayerBarPin,
  resetPlayerBarPins,
  resolveCurrentPosSec,
  savePlayerBarPinsLocal,
  togglePlayerBarPin,
  type BackupItem,
  type BackupWithMeta,
  type ChannelItem,
  type PlayerCue as Cue,
  type PlayerMenu as Menu,
  type PlayerZoom as Zoom
} from './player/helpers';
import {
  attachNativePlayback,
  createNativeEventHandler,
  dispatchNativeBrightness,
  dispatchNativePause,
  dispatchNativePlay,
  dispatchNativeQuality,
  dispatchNativeSeek,
  dispatchNativeSpeed,
  dispatchNativeVolume,
  dispatchNativeZoom,
  runFullscreenToggle,
  stopNativeSession
} from './player/native';
import { createEngineController, type DashPlayer } from './player/engines';
import { PlayerMenus } from './player/menus';
import { PlayerControls } from './player/controls';
import { lsGet, lsSet, readJsonLs as lsJson } from './storage';

const SEEK_STEPS: readonly number[] = [10, 15, 30, 60];
const SEEK_STREAK_WINDOW_MS = 650;
const SEEK_HOLD_DEBOUNCE_MS = 380;
const SEEK_RELEASE_DEBOUNCE_MS = 220;

const ZOOM_ORDER: readonly Zoom[] = ['fit', 'crop', '16:9', '21:9', '4:3', 'stretch'];
const ZOOM_LABELS: Record<Zoom, string> = { fit: 'Fit', crop: 'Fill', '16:9': '16:9', '21:9': '21:9', '4:3': '4:3', stretch: 'Stretch' };
const VIDEO_PRESET_CYCLE: readonly Exclude<VideoPresetId, 'custom'>[] = ['off', 'cinema', 'vivid', 'anime', 'night', 'hdrPop'];
const BOOST_CYCLE: readonly number[] = [100, 150, 200, 300, 400];

export function findCueBinary(list: Cue[], want: number): string {
  return findActiveSubtitleCue(list, want);
}

const SUB_TIMING_KEY = 'easyplay.subTiming';
const RESUME_LOCAL_KEY = 'easyplay.resumeLocal';
const TITLE_AUDIO_KEY = 'easyplay.audioLangByTitle';
const TITLE_SUB_KEY = 'easyplay.subPrefByTitle';
const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];
const SLEEP_PRESETS = [15, 30, 45, 60, 90];
let persistedSleep: { mode: 'off' | 'timer' | 'end'; targetMs: number; presetMin: number } = { mode: 'off', targetMs: 0, presetMin: 0 };
const RETRY_WAIT = [2000, 4000, 8000, 15000, 30000];
const QUALITY_LABEL = /^(\d{3,4}[pi](\d{2})?|4k|8k|2k|uhd|fhd|hd|sd|auto(\s*\(.*\))?|original|full\s*hd|high|medium|low|best|worst|source)$/i;
const SERVER_LABEL = /\.(com|net|org|io|tv|me|to|cc|xyz|vip|top|site|club|live|pro|info|co)$|^server\s*\d|^srv\s*\d|^vids?stream|^filemoon|^streamtape|^mp4upload|^dood/i;

const AUDIO_LANG_ALIASES: Record<string, string[]> = {
  english: ['en', 'eng', 'english'], japanese: ['ja', 'jpn', 'japanese'], hindi: ['hi', 'hin', 'hindi'],
  spanish: ['es', 'spa', 'spanish'], french: ['fr', 'fra', 'fre', 'french'], german: ['de', 'deu', 'ger', 'german'],
  portuguese: ['pt', 'por', 'portuguese'], arabic: ['ar', 'ara', 'arabic'], korean: ['ko', 'kor', 'korean'],
  chinese: ['zh', 'zho', 'chi', 'chinese'], russian: ['ru', 'rus', 'russian'], italian: ['it', 'ita', 'italian'],
  turkish: ['tr', 'tur', 'turkish']
};
const MEDIA = {
  play: 415, pause: 19, stop: 413, playPauseTizen: 10252, playPauseStd: 179, ff: 417, rw: 412,
  ffAndroid: 228, rwAndroid: 227, chUp: 427, chDown: 428, trackNextTizen: 10233, trackPrevTizen: 10232,
  infoTizen: 457, captionTizen: 10221, menuTizen: 10133
};

const clamp = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v));
function safeVideoPlay(v: HTMLVideoElement | null | undefined): void {
  if (!v) return;
  try {
    const p = v.play();
    if (p && typeof p.catch === 'function') void p.catch(() => undefined);
  } catch { /* ignore */ }
}
const maxQualityCap = (fallback = 0): number => Number(lsGet('easyplay.maxQuality')) || fallback || 0;
const isBackKey = (e: KeyboardEvent): boolean =>
  ['Escape', 'GoBack', 'BrowserBack', 'XF86Back'].includes(e.key) || [10009, 461, 462, 4].includes(e.keyCode);

function localResumeKeys(req: PlayerRequest): string[] {
  const keys: string[] = [];
  const urlKey = `${req.site ?? ''}${req.url.split('?')[0]}`.replace(/\/+$/, '');
  if (urlKey) keys.push(`u:${urlKey}`);
  if (req.imdb) keys.push(`i:${req.imdb}:s${req.season ?? 0}e${req.episode ?? 0}`);
  return keys;
}

function loadLocalResume(req: PlayerRequest): number {
  const map = lsJson<Record<string, { p: number; d: number }>>(RESUME_LOCAL_KEY, {});
  for (const k of localResumeKeys(req)) {
    const hit = map[k];
    if (hit && hit.p > 10 && (!hit.d || hit.p < hit.d * 0.95)) return hit.p;
  }
  return 0;
}

function saveLocalResume(req: PlayerRequest, pos: number, dur: number): void {
  if (!isFinite(pos) || pos < 2) return;
  const map = lsJson<Record<string, { p: number; d: number }>>(RESUME_LOCAL_KEY, {});
  for (const k of localResumeKeys(req)) {
    delete map[k];
    map[k] = { p: Math.round(pos), d: isFinite(dur) ? Math.round(dur) : 0 };
  }
  const ks = Object.keys(map);
  while (ks.length > 100) { const old = ks.shift(); if (old) delete map[old]; }
  lsSet(RESUME_LOCAL_KEY, JSON.stringify(map));
}

function subVideoKeys(req: PlayerRequest): string[] {
  const keys: string[] = [];
  if (req.imdb) keys.push(`${req.imdb}:s${req.season ?? 0}e${req.episode ?? 0}`);
  const title = (req.name || req.title || '').trim().toLowerCase();
  if (title) keys.push(`title:${title}:s${req.season ?? 0}e${req.episode ?? 0}`);
  return keys;
}

function titleMemoryKey(req: PlayerRequest): string {
  if (req.imdb) return req.imdb;
  if (req.tmdb) return `tmdb:${req.tmdb}`;
  if (req.seriesKey) return req.seriesKey.replace(/-s\d+$/, '');
  const name = (req.name || req.title || '').trim().toLowerCase();
  return name ? `name:${name}` : '';
}

function loadTitleAudioLang(req: PlayerRequest): string {
  const key = titleMemoryKey(req);
  if (!key) return '';
  const map = lsJson<Record<string, string>>(TITLE_AUDIO_KEY, {});
  const hit = map[key];
  return typeof hit === 'string' ? hit : '';
}

function saveTitleAudioLang(req: PlayerRequest, lang: string): void {
  const key = titleMemoryKey(req);
  const value = String(lang || '').trim();
  if (!key || !value) return;
  const map = lsJson<Record<string, string>>(TITLE_AUDIO_KEY, {});
  delete map[key];
  map[key] = value;
  const keys = Object.keys(map);
  while (keys.length > 300) { const old = keys.shift(); if (old) delete map[old]; }
  lsSet(TITLE_AUDIO_KEY, JSON.stringify(map));
}

type SavedSubPref = { lang?: string; label?: string; off?: boolean };

function loadSavedSubPref(req: PlayerRequest): SavedSubPref | null {
  const key = titleMemoryKey(req);
  if (!key) return null;
  const map = lsJson<Record<string, SavedSubPref>>(TITLE_SUB_KEY, {});
  const hit = map[key];
  return hit && typeof hit === 'object' ? hit : null;
}

function saveSavedSubPref(req: PlayerRequest, pref: SavedSubPref): void {
  const key = titleMemoryKey(req);
  if (!key) return;
  const map = lsJson<Record<string, SavedSubPref>>(TITLE_SUB_KEY, {});
  delete map[key];
  map[key] = pref;
  const keys = Object.keys(map);
  while (keys.length > 300) { const old = keys.shift(); if (old) delete map[old]; }
  lsSet(TITLE_SUB_KEY, JSON.stringify(map));
}

function loadRememberedSubTiming(keys: string[], subKey: string): number | null {
  if (!subKey || !keys.length) return null;
  const map = lsJson<Record<string, { sub: string; delay: number }>>(SUB_TIMING_KEY, {});
  for (const k of keys) {
    const hit = map[k];
    if (hit && hit.sub === subKey && typeof hit.delay === 'number' && isFinite(hit.delay)) return hit.delay;
  }
  return null;
}

function saveRememberedSubTiming(keys: string[], subKey: string, delay: number): void {
  if (!subKey || !keys.length || !isFinite(delay)) return;
  const map = lsJson<Record<string, { sub: string; delay: number }>>(SUB_TIMING_KEY, {});
  for (const k of keys) { delete map[k]; map[k] = { sub: subKey, delay }; }
  const all = Object.keys(map);
  while (all.length > 300) { const old = all.shift(); if (old) delete map[old]; }
  lsSet(SUB_TIMING_KEY, JSON.stringify(map));
}

const fmtSpeedBps = (bps: number): string =>
  !isFinite(bps) || bps <= 0 ? '' : bps >= 1048576 ? `${(bps / 1048576).toFixed(1)} MB/s` : `${Math.max(1, Math.round(bps / 1024))} KB/s`;

function matchesAudioPref(pref: string, lang?: string, name?: string): boolean {
  const p = pref.trim().toLowerCase();
  if (!p) return false;
  const l = (lang ?? '').toLowerCase(), n = (name ?? '').toLowerCase();
  return (AUDIO_LANG_ALIASES[p] ?? [p]).some((term) => l === term || l.startsWith(`${term}-`) || n === term || n.includes(term));
}

const looksLikeQualityOrServer = (label: string): boolean => {
  const v = (label ?? '').trim();
  return QUALITY_LABEL.test(v) || SERVER_LABEL.test(v);
};

/** "1. Hindi" / "2) English" -> "Hindi" / "English" so language badges never show a list number. */
const cleanAudioLabel = (label: string): string => (label ?? '').trim().replace(/^\d+\s*[.)\-:]\s*/, '');

function parseVtt(text: string): Cue[] {
  return parseSubtitleCues(text);
}

function fmt(sec: number): string {
  if (!isFinite(sec) || sec < 0) return '0:00';
  const s = Math.floor(sec % 60), m = Math.floor((sec / 60) % 60), h = Math.floor(sec / 3600);
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}

function resolveBackupMeta(b: BackupWithMeta): StreamMetaTags {
  const hint = [b.qualityLabel, b.label, b.host, b.url].filter(Boolean).join(' ');
  const parsed = hint ? parseStreamMetaTags(hint) : {};
  return b.meta ? { ...parsed, ...b.meta } : parsed;
}

function pickBestBackupMirror(
  backups: BackupItem[] | undefined,
  currentUrl: string,
  preferCompatible: boolean
): BackupItem | undefined {
  if (!backups || !backups.length) return undefined;
  const candidates: BackupWithMeta[] = [];
  for (let i = 0; i < backups.length; i++) {
    const item = backups[i] as BackupWithMeta | undefined;
    if (item && item.url && item.url !== currentUrl) candidates.push(item);
  }
  if (!candidates.length) return undefined;
  if (!preferCompatible) return candidates[0];

  // MEDIA_ERR_DECODE failover: check meta?.hdr !== 'DV' first, then prefer H.264/AVC over HEVC/AV1, DV last.
  let bestTier = 99;
  let bestItem: BackupWithMeta = candidates[0];
  for (let i = 0; i < candidates.length; i++) {
    const cand = candidates[i];
    const meta = resolveBackupMeta(cand);
    const isDv = meta?.hdr === 'DV';
    let tier = 3;
    if (!isDv) {
      if (meta?.codec === 'AVC') tier = 0;
      else if (meta?.codec !== 'HEVC' && meta?.codec !== 'AV1') tier = 1;
      else tier = 2;
    }
    if (tier < bestTier) {
      bestTier = tier;
      bestItem = cand;
      if (tier === 0) break;
    }
  }
  return bestItem;
}

const mapBackups = (list: RaceResult['backups']): BackupItem[] =>
  list.map((b) => {
    const item: BackupWithMeta = {
      url: b.url, type: b.type, headers: b.headers, subtitles: b.subtitles,
      host: b.host, pageUrl: b.pageUrl, qualityLabel: b.qualityLabel, ttfbMs: b.ttfbMs,
      meta: b.meta, label: b.label
    };
    return item as BackupItem;
  });

const pickLowestLevelIdx = (levels: Level[]): number => {
  if (!levels.length) return -1;
  let low = 0;
  let lowH = levels[0]?.height ?? 0;
  let lowBw = levels[0]?.bitrate ?? 0;
  for (let i = 1; i < levels.length; i++) {
    const h = levels[i]?.height ?? 0;
    const bw = levels[i]?.bitrate ?? 0;
    const curHasH = lowH > 0;
    const nextHasH = h > 0;
    if ((nextHasH && (!curHasH || h < lowH)) || (h === lowH && bw > 0 && (lowBw <= 0 || bw < lowBw))) {
      low = i; lowH = h; lowBw = bw;
    }
  }
  return low;
};

export const capAutoLevel = (hls: HlsType, levels: Level[], cap: number): void => {
  if (cap <= 0 || !levels.length) return;
  let best = -1, bestH = -1, bestBw = -1, hasKnownHeight = false;
  for (let i = 0; i < levels.length; i++) {
    const lvl = levels[i];
    const bw = lvl?.bitrate ?? 0;
    const codec = (lvl as { videoCodec?: string; codecs?: string } | undefined)?.videoCodec ?? (lvl as { codecs?: string } | undefined)?.codecs;
    let h = normalizeVideoHeight(lvl?.width ?? 0, lvl?.height ?? 0);
    if (h <= 0 && bw > 0) h = inferHeightFromBandwidth(bw, codec);
    if (h > 0) hasKnownHeight = true;
    if (h > 0 && h <= cap && (h > bestH || (h === bestH && bw >= bestBw))) {
      best = i; bestH = h; bestBw = bw;
    }
  }
  // Never crush Auto/unknown-height streams down to the lowest SD rung, while still capping known-height ladders
  hls.autoLevelCapping = best >= 0 ? best : (hasKnownHeight ? pickLowestLevelIdx(levels) : -1);
};

export const pickBestLevelIdx = (levels: Level[], cap: number): number => {
  let best = -1, bestH = -1, bestBw = -1;
  for (let i = 0; i < levels.length; i++) {
    const lvl = levels[i];
    const bw = lvl?.bitrate ?? 0;
    const codec = (lvl as { videoCodec?: string; codecs?: string } | undefined)?.videoCodec ?? (lvl as { codecs?: string } | undefined)?.codecs;
    let h = normalizeVideoHeight(lvl?.width ?? 0, lvl?.height ?? 0);
    if (h <= 0 && bw > 0) h = inferHeightFromBandwidth(bw, codec);
    if (cap > 0 && h > cap) continue;
    if (h > bestH || (h === bestH && bw > bestBw)) { best = i; bestH = h; bestBw = bw; }
  }
  return best >= 0 ? best : pickLowestLevelIdx(levels);
};

const mapDeeplinksToRaceSites = (links: Array<{
  url: string; host: string; has4k?: boolean; maxHeight?: number; stable?: boolean;
  directExtract?: boolean; score?: number; avgMs?: number; catalogCoverage?: number; dead?: boolean;
}>) => links.map((x) => ({
  url: x.url,
  host: x.host,
  ...(x.has4k ? { has4k: true } : {}),
  ...(typeof x.maxHeight === 'number' && x.maxHeight > 0 ? { maxHeight: x.maxHeight } : {}),
  ...(x.stable ? { stable: true } : {}),
  ...(x.directExtract ? { directExtract: true } : {}),
  ...(typeof x.score === 'number' ? { feedScore: x.score } : {}),
  ...(typeof x.avgMs === 'number' ? { avgMs: x.avgMs } : {}),
  ...(typeof x.catalogCoverage === 'number' ? { catalogCoverage: x.catalogCoverage } : {}),
  ...(x.dead ? { dead: true } : {})
}));

/* ---- Compact local menu primitives ---- */

function MenuHead({ title, backTo, backLabel = 'Back to Settings', setMenu }: { title: string; backTo?: Menu; backLabel?: string; setMenu: (m: Menu) => void }): JSX.Element {
  return (
    <div className="p-menu-head">
      {backTo && (
        <button data-nav className="p-menu-icon" onClick={() => setMenu(backTo)} title={backLabel} aria-label={backLabel}>
          <IconBack size={18} />
        </button>
      )}
      <div className="p-menu-title">{title}</div>
      <button data-nav className="p-menu-icon" onClick={() => setMenu('none')} title="Close" aria-label="Close">✕</button>
    </div>
  );
}

function MenuRow({
  icon, label, value, active, checked, disabled, onClick
}: { icon?: ReactNode; label: ReactNode; value?: ReactNode; active?: boolean; checked?: boolean; disabled?: boolean; onClick: () => void }): JSX.Element {
  return (
    <button data-nav className={`p-mi ${active ? 'on' : ''}`} disabled={disabled} onClick={onClick}>
      {icon && <span className="p-mi-ic">{icon}</span>}
      <span className="p-mi-lbl">{label}</span>
      {value !== undefined && value !== '' && value !== null && <span className="p-mi-val">{value}</span>}
      {checked && <span className="p-mi-chk"><IconCheck size={18} /></span>}
    </button>
  );
}

function RangeRow({
  label, min, max, step = 1, value, defaultValue, displayValue, onChange, onReset
}: {
  label: string; min: number; max: number; step?: number; value: number;
  defaultValue?: number; displayValue?: string; onChange: (n: number) => void; onReset?: () => void;
}): JSX.Element {
  const canReset = Boolean(onReset || (defaultValue !== undefined && value !== defaultValue));
  const bump = (dir: -1 | 1): void => {
    const raw = clamp(value + dir * step, min, max);
    onChange(Number.isInteger(step) ? Math.round(raw) : Math.round(raw * 10) / 10);
  };
  return (
    <div className="p-range-row">
      <div className="p-range-head">
        <span>{label}</span>
        <button
          type="button" className="p-range-val" data-nav
          title={canReset ? 'Reset to default' : undefined}
          onClick={() => { if (onReset) onReset(); else if (defaultValue !== undefined) onChange(defaultValue); }}
        >{displayValue ?? value}</button>
      </div>
      <div className="p-range-ctrl">
        <button type="button" data-nav className="p-range-step" aria-label={`Decrease ${label}`} onClick={() => bump(-1)}>−</button>
        <input data-nav="native" type="range" min={min} max={max} step={step} value={value} onChange={(e) => onChange(Number(e.target.value))} />
        <button type="button" data-nav className="p-range-step" aria-label={`Increase ${label}`} onClick={() => bump(1)}>+</button>
      </div>
    </div>
  );
}

function StepperRow({ label, display, onDec, onInc, onReset }: { label: string; display: string; onDec: () => void; onInc: () => void; onReset?: () => void }): JSX.Element {
  return (
    <div className="p-step">
      <span>{label}</span>
      <button data-nav onClick={onDec}>−</button>
      {onReset ? <button data-nav className="p-range-val" onClick={onReset} title="Reset">{display}</button> : <b>{display}</b>}
      <button data-nav onClick={onInc}>+</button>
    </div>
  );
}

const MENU_UI = { MenuHead, MenuRow, RangeRow, StepperRow };

export function Player({ req, onClose }: { req: PlayerRequest; onClose: () => void }): JSX.Element {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const shellRef = useRef<HTMLDivElement | null>(null);
  const hlsRef = useRef<HlsType | null>(null);
  const dashRef = useRef<DashPlayer | null>(null);
  const mpegtsRef = useRef<{ pause?(): void; unload?(): void; detachMediaElement?(): void; destroy(): void } | null>(null);
  const savedRef = useRef(0);
  const pendingSeek = useRef(0);
  const skipActionRef = useRef<(() => void) | null>(null);
  const zapDigitsRef = useRef('');
  const zapTimerRef = useRef(0);
  const remoteSeekTimerRef = useRef(0);
  const lastMsPosUpdateRef = useRef(0);
  const skippedSegmentsRef = useRef<Set<string>>(new Set());
  const sleepModeRef = useRef<'off' | 'timer' | 'end'>(persistedSleep.mode);
  const sleepTargetMsRef = useRef(persistedSleep.targetMs);
  const trackedRef = useRef(false);
  const sessionRef = useRef(`sess-${Date.now()}-${Math.floor(Math.random() * 1e6)}`);
  const dspRackRef = useRef<AudioDspRack | null>(null);
  if (!dspRackRef.current) dspRackRef.current = new AudioDspRack();
  const boostRef = useRef(100);
  const seekCleanupRef = useRef<(() => void) | null>(null);
  const lowMemTv = useMemo(() => isLowMemoryTv(), []);
  const androidCaps = useMemo(() => getAndroidDisplayCaps(), []);
  const [tvCaps, setTvCaps] = useState<TvDisplayCaps | null>(null);

  const [playing, setPlaying] = useState(false);
  const [ready, setReady] = useState(false);
  const [buffering, setBuffering] = useState(false);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [buffered, setBuffered] = useState(0);
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);
  const [live, setLive] = useState(Boolean(req.live));
  const [levels, setLevels] = useState<Level[]>([]);
  const [levelIdx, setLevelIdx] = useState(-1);
  const [audioTracks, setAudioTracks] = useState<Array<{ id: number; name: string; lang?: string }>>([]);
  const [audioIdx, setAudioIdx] = useState(-1);
  const [nativeSubTracks, setNativeSubTracks] = useState<Array<{ id: number; name: string; lang?: string }>>([]);
  const [nativeSubIdx, setNativeSubIdx] = useState(-1);
  const [menu, setMenu] = useState<Menu>('none');
  const [castOrigin, setCastOrigin] = useState<'main' | 'settings'>('main');
  const [controlsVisible, setControlsVisible] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [resumeAt, setResumeAt] = useState(0);
  const [subSearch, setSubSearch] = useState('');
  const [subSearchBusy, setSubSearchBusy] = useState(false);
  const [subSearched, setSubSearched] = useState(false);
  const [subResults, setSubResults] = useState<Array<{ id: string; title: string; language: string }>>([]);
  const [selectedSiteTrackIdx, setSelectedSiteTrackIdx] = useState(-1);
  const [barPins, setBarPins] = useState<PlayerBarControlId[]>(loadPlayerBarPins);
  const [castDevices, setCastDevices] = useState<CastDeviceInfo[]>([]);
  const [castScanning, setCastScanning] = useState(false);
  const [intro, setIntro] = useState<{ start: number; end: number } | null>(null);
  const [introAutoskip, setIntroAutoskip] = useState(false);
  const [autoNextEpisode, setAutoNextEpisode] = useState(true);
  const [autoSkipIntro, setAutoSkipIntro] = useState<boolean>(() => lsGet('easyplay.autoSkipIntro') === '1');
  const [sleepMode, setSleepMode] = useState<'off' | 'timer' | 'end'>(() =>
    persistedSleep.mode === 'timer' && persistedSleep.targetMs <= Date.now() ? 'off' : persistedSleep.mode
  );
  const [sleepPresetMin, setSleepPresetMin] = useState(() => (persistedSleep.mode === 'timer' && persistedSleep.targetMs > Date.now() ? persistedSleep.presetMin : 0));
  const [sleepRemainingSec, setSleepRemainingSec] = useState(() =>
    persistedSleep.mode === 'timer' && persistedSleep.targetMs > Date.now()
      ? Math.max(1, Math.ceil((persistedSleep.targetMs - Date.now()) / 1000))
      : 0
  );
  const [skipParts, setSkipParts] = useState<Array<{ kind: string; start: number; end: number }>>([]);
  const [speed, setSpeed] = useState<number>(() => {
    const sp = Number(lsGet('easyplay.speed')) || lsJson<{ speed?: number } | null>('easyplay.enhance', null)?.speed || 1;
    return SPEEDS.includes(sp) ? sp : 1;
  });
  const [videoCfg, setVideoCfg] = useState<VideoEnhanceConfig>(() => loadVideoEnhance(isLowMemoryTv()));
  const videoCfgRef = useRef(videoCfg);
  videoCfgRef.current = videoCfg;
  const [dspCfg, setDspCfg] = useState<AudioDspConfig>(() => loadAudioDsp());
  const [compareOriginal, setCompareOriginal] = useState(false);
  const brightness = videoCfg.brightness;
  const contrast = videoCfg.contrast;
  const saturation = videoCfg.saturation;
  const hue = videoCfg.hue;
  const boost = dspCfg.boost;
  const dialogBoost = dspCfg.dialogueBoost;
  const dspCfgRef = useRef(dspCfg);
  dspCfgRef.current = dspCfg;
  const [ambientRgb, setAmbientRgb] = useState<string>('');
  const [loopA, setLoopA] = useState<number | null>(null);
  const [loopB, setLoopB] = useState<number | null>(null);
  const loopARef = useRef<number | null>(null);
  const loopBRef = useRef<number | null>(null);
  loopARef.current = loopA;
  loopBRef.current = loopB;
  const initialSwitchParty = (() => {
    if (typeof window === 'undefined') return null;
    const sw = (window as unknown as { __epPartySwitch?: { code?: string; open?: boolean; members?: number; hostToken?: string; expiresAt?: number } }).__epPartySwitch;
    if (!sw || !sw.code || Number(sw.expiresAt || 0) <= Date.now()) return null;
    return sw;
  })();
  const initialPartyCode = (req.partyCode || initialSwitchParty?.code || '').trim().toUpperCase();
  const initialPartyHostToken = req.partyHostToken || initialSwitchParty?.hostToken || '';
  const [partyOpen, setPartyOpen] = useState<boolean>(() => Boolean(req.partyCode || initialSwitchParty?.open));
  const [partyLeft, setPartyLeft] = useState(false);
  const prevReqPartyCodeRef = useRef((req.partyCode || '').trim().toUpperCase());
  useEffect(() => {
    const next = (req.partyCode || '').trim().toUpperCase();
    if (next && next !== prevReqPartyCodeRef.current) setPartyLeft(false);
    prevReqPartyCodeRef.current = next;
  }, [req.partyCode]);
  const effectiveReqPartyCode = partyLeft ? '' : (req.partyCode || '');
  const [partyBadge, setPartyBadge] = useState<{ code: string; members: number; hostToken?: string } | null>(() => (
    initialPartyCode
      ? { code: initialPartyCode, members: initialSwitchParty?.members ?? 1, ...(initialPartyHostToken ? { hostToken: initialPartyHostToken } : {}) }
      : null
  ));
  const [epgOpen, setEpgOpen] = useState(false);
  const [frameRateMatch, setFrameRateMatch] = useState<boolean>(() => lsGet('easyplay.frameRateMatch') === '1');
  const [pinch, setPinch] = useState<{ scale: number; x: number; y: number }>({ scale: 1, x: 0, y: 0 });
  const pinchRef = useRef<{ scale: number; x: number; y: number }>({ scale: 1, x: 0, y: 0 });
  const [zoom, setZoom] = useState<Zoom>(() => {
    const z = lsGet('easyplay.zoom') as Zoom | null;
    return z && ZOOM_ORDER.indexOf(z) >= 0 ? z : 'fit';
  });
  const [debug, setDebug] = useState(false);
  const [stats, setStats] = useState<{ w: number; h: number; fps: number; bitrate: number; buffer: number; dropped: number; codec?: string; net?: number } | null>(null);
  const statsRef = useRef(stats);
  statsRef.current = stats;
  const [subStyle, setSubStyle] = useState<SubStyle>(loadSubStyle);
  const subStyleRef = useRef(subStyle);
  subStyleRef.current = subStyle;
  const subTimingRef = useRef(subStyle.timing);
  subTimingRef.current = subStyle.timing;
  const [subText, setSubText] = useState('');
  const [cues, setCues] = useState<Cue[]>([]);
  const cuesRef = useRef(cues);
  cuesRef.current = cues;
  const [cueSource, setCueSource] = useState('');
  const [activeSubKey, setActiveSubKey] = useState('');
  const activeSubKeyRef = useRef(activeSubKey);
  activeSubKeyRef.current = activeSubKey;
  const selectedSiteTrackIdxRef = useRef(selectedSiteTrackIdx);
  selectedSiteTrackIdxRef.current = selectedSiteTrackIdx;
  const reqUrlRef = useRef(req.url);
  reqUrlRef.current = req.url;
  const mountedRef = useRef(true);
  const syncSeqRef = useRef(0);
  const [subPickTarget, setSubPickTarget] = useState<'primary' | 'secondary'>('primary');
  const [secCues, setSecCues] = useState<Cue[]>([]);
  const secCuesRef = useRef(secCues);
  secCuesRef.current = secCues;
  const [secCueSource, setSecCueSource] = useState('');
  const [secActiveSubKey, setSecActiveSubKey] = useState('');
  const [secSubTiming, setSecSubTiming] = useState(0);
  const secSubTimingRef = useRef(0);
  secSubTimingRef.current = secSubTiming;
  const [secSubText, setSecSubText] = useState('');
  const [syncingBanner, setSyncingBanner] = useState(false);
  const [dlSpeed, setDlSpeed] = useState('');
  const [hudText, setHudText] = useState('');
  const [gestureHud, setGestureHud] = useState<{ kind: 'brightness' | 'volume'; value: number } | null>(null);
  const [measuredFps, setMeasuredFps] = useState(0);
  const [isFs, setIsFs] = useState(false);
  const lastFsToggleAtRef = useRef(0);
  const [inPip, setInPip] = useState(false);
  const inPipRef = useRef(false);
  inPipRef.current = inPip;
  const internalPipExitRef = useRef(false);
  const internalPipExitTimerRef = useRef<number | undefined>(undefined);
  const [nativePip, setNativePip] = useState(false);
  const [tipText, setTipText] = useState('');
  const [seekHover, setSeekHover] = useState<{ pct: number; sec: number } | null>(null);
  const [showRemaining, setShowRemaining] = useState(false);
  const [forcedProxy, setForcedProxy] = useState(Boolean(req.forceProxy));
  const [reRacing, setReRacing] = useState(false);
  const [sourceScanBusy, setSourceScanBusy] = useState(false);
  const [scannedSources, setScannedSources] = useState<RaceStreamCandidate[]>([]);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const shortcutsOpenRef = useRef(false);
  shortcutsOpenRef.current = shortcutsOpen;
  const [switchingEp, setSwitchingEp] = useState(false);
  const [upNextSec, setUpNextSec] = useState<number | null>(null);
  const [airPlayAvailable, setAirPlayAvailable] = useState(false);
  const [remotePlaybackAvailable, setRemotePlaybackAvailable] = useState(false);
  const [seekHint, setSeekHint] = useState(0);
  const [seekStep, setSeekStep] = useState(10);
  const [decodeNotice, setDecodeNotice] = useState<{ title: string; detail: string } | null>(null);
  const [zapDigits, setZapDigits] = useState('');
  const [episodes, setEpisodes] = useState<CatalogEpisode[]>([]);
  const [moreLike, setMoreLike] = useState<CatalogTitle[]>([]);
  const [epSeason, setEpSeason] = useState(Number(req.season ?? 0) || 1);
  const [episodesOpen, setEpisodesOpen] = useState(false);
  const [siteNow, setSiteNow] = useState<SiteSnapshot | null>(null);
  const [desktopSubs, setDesktopSubs] = useState<SiteSubtitle[]>([]);
  const [screens, setScreens] = useState<Array<{ id: string; name: string; kind: string }>>([]);
  const [pendingSwitch, setPendingSwitch] = useState<StreamType | null>(null);
  const [trackTick, setTrackTick] = useState(0);
  const [reconnecting, setReconnecting] = useState<string | null>(null);
  const [reconnectTick, setReconnectTick] = useState(0);
  const [autoplayMuted, setAutoplayMuted] = useState(false);
  const isTvClassic = typeof __TV_CLASSIC__ !== 'undefined' && __TV_CLASSIC__;
  const androidHasExo = !isTvClassic && Boolean(nativeAndroidBridge()?.hasExoPlayer?.());
  const [useNativeExo, setUseNativeExo] = useState<boolean>(() => androidHasExo && lsGet('easyplay.androidExo') !== '0');
  const [exoFallback, setExoFallback] = useState(false);
  const exoActive = !isTvClassic && androidHasExo && useNativeExo && !exoFallback;
  const exoActiveRef = useRef(exoActive);
  exoActiveRef.current = exoActive;
  const iosHasAv = !isTvClassic && Boolean(iosNativeBridge()?.hasAvPlayer?.());
  const [iosAvFallback, setIosAvFallback] = useState(false);
  const [iosDspWebMode, setIosDspWebMode] = useState<boolean>(() => {
    if (!iosHasAv || typeof window === 'undefined') return false;
    const canMse = req.type !== 'hls' && req.type !== 'unknown'
      ? true
      : ('ManagedMediaSource' in window || 'MediaSource' in window);
    return canMse && isDspActive(loadAudioDsp(), false);
  });
  const iosAvActive = !isTvClassic && iosHasAv && !exoActive && !iosAvFallback && !iosDspWebMode && lsGet('easyplay.iosAv') !== '0';
  const iosAvActiveRef = useRef(iosAvActive);
  iosAvActiveRef.current = iosAvActive;
  const nativeActiveRef = useRef(exoActive || iosAvActive);
  nativeActiveRef.current = exoActive || iosAvActive;
  const playingRef = useRef(playing);
  playingRef.current = playing;
  const bufferingRef = useRef(buffering);
  bufferingRef.current = buffering;
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;
  const punchRef = useRef<(action: 'start' | 'pause' | 'stop') => void>(() => undefined);
  const persistProgressRef = useRef<(pos: number, dur: number, force?: boolean) => void>(() => undefined);
  const handleNativeEndedRef = useRef<(durOverride?: number) => void>(() => undefined);
  const [externalPlayers, setExternalPlayers] = useState<Array<{ id: string; name: string }>>([]);

  const startedRef = useRef(false);
  const hasPlayedRef = useRef(false);
  const retriesRef = useRef(0);
  const lastRetryAtRef = useRef(0);
  const retryTimerRef = useRef<number | undefined>(undefined);
  const fallbackFiredRef = useRef(false);
  const proxyRetryRef = useRef(false);
  const directProxyRetriedRef = useRef(false);
  const decodeFailoverRef = useRef(false);
  const seekFromStartRetriedRef = useRef(false);
  const proxyResumeSecRef = useRef(0);
  const seekStreakRef = useRef<{ dir: -1 | 0 | 1; count: number; lastAt: number; lastRepeatAt: number; lastEscAt: number }>({
    dir: 0, count: 0, lastAt: 0, lastRepeatAt: 0, lastEscAt: 0
  });
  const seekCommitTimerRef = useRef<number | undefined>(undefined);
  const seekBadgeTimerRef = useRef<number | undefined>(undefined);
  const hlsNetRetriesRef = useRef(0);
  const mediaErrRef = useRef({ count: 0, lastAt: 0 });
  const midNetErrRef = useRef({ count: 0, lastAt: 0 });
  const triedServersRef = useRef<Set<string>>(new Set());
  const autoplayMutedRef = useRef(false);
  const softwareVolumeRef = useRef(false);
  const didGestureRef = useRef(false);
  const netBytesRef = useRef(0);
  const swipeEnabledRef = useRef(lsGet('easyplay.swipeControls') !== '0');
  const autoPipRef = useRef(lsGet('easyplay.autoPip') !== '0');
  const prefAudioLangRef = useRef(loadTitleAudioLang(req) || lsGet('easyplay.audioLang') || '');
  const manualAudioSelectedRef = useRef(false);
  const dspWarnedNoProxyRef = useRef(false);
  const nativeScreenBrightRef = useRef(100);
  const hudTimerRef = useRef<number | undefined>(undefined);
  const gestureTimerRef = useRef<number | undefined>(undefined);
  const bumpControlsRef = useRef<() => void>(() => undefined);
  const initialResumeRef = useRef(
    typeof req.startSec === 'number' && isFinite(req.startSec) && req.startSec > 0
      ? req.startSec
      : (!req.fromStart && !req.live ? loadLocalResume(req) : 0)
  );
  const autoSubsDoneRef = useRef(false);
  const autoSearchTriedRef = useRef(false);
  const nextWarmRef = useRef('');
  const nextEpRef = useRef<CatalogEpisode | null>(null);
  const playSeriesEpRef = useRef<(s: number, e: number) => void>(() => undefined);
  const centerPrevRef = useRef<() => void>(() => undefined);
  const centerNextRef = useRef<() => void>(() => undefined);
  const togglePipRef = useRef<() => Promise<void>>(async () => undefined);
  const lastTimeRef = useRef(0);
  const lastDurRef = useRef(0);

  const brightnessRef = useRef(brightness); brightnessRef.current = brightness;
  const volumeRef = useRef(volume); volumeRef.current = volume;
  const mutedRef = useRef(muted); mutedRef.current = muted;
  const speedRef = useRef(speed); speedRef.current = speed;
  const liveRef = useRef(live); liveRef.current = live;
  const errorRef = useRef<string | null>(error); errorRef.current = error;
  const menuRef = useRef(menu); menuRef.current = menu;
  const partyOpenRef = useRef(partyOpen); partyOpenRef.current = partyOpen;
  const partyBadgeRef = useRef(partyBadge); partyBadgeRef.current = partyBadge;
  const reqPartyCodeRef = useRef(effectiveReqPartyCode); reqPartyCodeRef.current = effectiveReqPartyCode;
  const epgOpenRef = useRef(epgOpen); epgOpenRef.current = epgOpen;
  const controlsVisibleRef = useRef(controlsVisible); controlsVisibleRef.current = controlsVisible;
  const lastUiTimeRef = useRef(0);
  const episodesOpenRef = useRef(episodesOpen); episodesOpenRef.current = episodesOpen;
  const upNextSecRef = useRef(upNextSec); upNextSecRef.current = upNextSec;
  const autoNextEpisodeRef = useRef(autoNextEpisode); autoNextEpisodeRef.current = autoNextEpisode;
  const onCloseRef = useRef(onClose); onCloseRef.current = onClose;

  const { url, proxied } = playUrl(forcedProxy && !req.forceProxy ? { ...req, forceProxy: true } : req);
  const urlRef = useRef(url); urlRef.current = url;
  const proxiedRef = useRef(proxied); proxiedRef.current = proxied;
  const siteServers = useStoreSelector(ui, (s) => s.siteServers);
  const browseChain = useStoreSelector(ui, (s) => s.browseChain);
  const pageServersRef = useRef<SiteSnapshot['servers']>([]);
  const switchServerRef = useRef<(s: { k: string; label: string; kind: string }, keepMenu?: boolean) => void>(() => undefined);
  const handleFatalPlaybackErrorRef = useRef<(statusCode?: number, detail?: string, errKind?: 'network' | 'decode' | 'src') => Promise<void>>(async () => undefined);

  const showHud = useCallback((msg: string): void => {
    setHudText(msg);
    window.clearTimeout(hudTimerRef.current);
    hudTimerRef.current = window.setTimeout(() => setHudText(''), 800);
  }, []);

  const showGesture = useCallback((kind: 'brightness' | 'volume', value: number): void => {
    setGestureHud({ kind, value });
    window.clearTimeout(gestureTimerRef.current);
    gestureTimerRef.current = window.setTimeout(() => setGestureHud(null), 900);
  }, []);

  const partySwitchMeta = (kind: 'mirror' | 'media-change', overrides?: Partial<PlayerRequest>): Partial<PlayerRequest> => {
    const badge = partyBadgeRef.current;
    const activeCode = (overrides?.partyCode || badge?.code || effectiveReqPartyCode || '').trim().toUpperCase();
    const activeToken = overrides?.partyHostToken || badge?.hostToken || (!partyLeft ? req.partyHostToken : '') || '';
    if (!activeCode) return {};
    if (typeof window !== 'undefined') {
      const w = window as unknown as {
        __epPartySwitch?: { code: string; kind: 'mirror' | 'media-change'; open: boolean; members: number; hostToken?: string; expiresAt: number };
      };
      w.__epPartySwitch = {
        code: activeCode,
        kind,
        open: partyOpenRef.current,
        members: badge?.members ?? 1,
        ...(activeToken ? { hostToken: activeToken } : {}),
        expiresAt: Date.now() + 4000
      };
      window.dispatchEvent(new CustomEvent('easyplay:party-media-switching', { detail: { code: activeCode, kind } }));
    }
    return {
      partyCode: activeCode,
      ...(activeToken ? { partyHostToken: activeToken } : {})
    };
  };

  const openRaceWinner = (
    w: NonNullable<RaceResult['winner']>,
    backups: RaceResult['backups'],
    overrides: Partial<PlayerRequest>
  ): void => {
    if (req.siteSession && req.siteSession !== w.siteSession) void api.site.close(req.siteSession).catch(() => undefined);
    const partyMeta = partySwitchMeta('mirror', overrides);
    openPlayer({
      ...req,
      url: w.url, type: w.type, headers: w.headers, subtitles: w.subtitles ?? req.subtitles,
      site: w.host, siteUrl: w.siteUrl, pageUrl: w.pageUrl, siteSession: w.siteSession,
      qualityHint: w.qualityLabel, ttfbMs: w.ttfbMs, via: w.via, backups: mapBackups(backups),
      ...partyMeta,
      ...overrides
    });
  };

  const openBackupMirror = (b: BackupItem, overrides?: Partial<PlayerRequest>): void => {
    const curSec = !liveRef.current ? (lastTimeRef.current || videoRef.current?.currentTime || 0) : 0;
    if (curSec > 2 && lastDurRef.current > 0) saveLocalResume(req, curSec, lastDurRef.current);
    const partyMeta = partySwitchMeta('mirror', overrides);
    openPlayer({
      ...req,
      url: b.url, type: b.type, headers: b.headers, subtitles: b.subtitles ?? req.subtitles,
      site: b.host, pageUrl: b.pageUrl, siteSession: undefined,
      qualityHint: b.qualityLabel, ttfbMs: b.ttfbMs, via: 'backup',
      startSec: curSec > 0.5 ? curSec : req.startSec,
      fromStart: curSec > 0.5 ? false : req.fromStart,
      backups: req.backups?.filter((x) => x.url !== b.url && x.url !== req.url),
      ...partyMeta,
      ...overrides
    });
  };

  const zapToChannel = (c: ChannelItem): void => {
    setEpisodesOpen(false);
    openPlayer({ ...req, url: c.url, title: c.name, channelId: c.id, headers: c.headers, type: detectStreamType(c.url) });
  };

  const saveContinueAt = (pos: number, dur: number, done = false): void => {
    if (liveRef.current || !req.imdb || !isFinite(dur) || dur <= 0) return;
    const cardName = (req.name ?? '').trim() || continueTitle(req.title.split(' · ')[0], req.site);
    if (!cardName) return;
    void api.continueWatching
      .put(req.imdb, {
        id: req.imdb, type: req.episode ? 'series' : 'movie', name: cardName, poster: req.poster,
        season: req.season, episode: req.episode, position: done ? dur : pos, duration: dur,
        ...(done ? { done: true, live: false } : { live: liveRef.current }),
        site: req.site, siteUrl: req.siteUrl, pageUrl: req.pageUrl, tmdb: req.tmdb, anime: req.anime
      })
      .catch(() => undefined);
  };

  const saveContinueEntry = (v: HTMLVideoElement, done = false): void => {
    saveContinueAt(v.currentTime, v.duration, done);
  };

  persistProgressRef.current = (pos: number, dur: number, force = false): void => {
    if (liveRef.current || !isFinite(dur) || dur <= 0) return;
    if (!trackedRef.current && (req.imdb || req.tmdb) && pos / dur >= 0.8) {
      trackedRef.current = true;
      void api.tracking.mark({
        imdb: req.imdb, type: req.episode ? 'series' : 'movie', season: req.season, episode: req.episode,
        anime: req.anime, progress: Math.round((pos / dur) * 100)
      }).then(() => toast(t('pl.marked'), 'ok')).catch(() => undefined);
    }
    if (!hasPlayedRef.current || pos < 2) return;
    const now = Date.now();
    if (!force && now - savedRef.current < 5000) return;
    savedRef.current = now;
    saveLocalResume(req, pos, dur);
    const key = `${req.site ?? ''}${req.url.split('?')[0]}`.replace(/\/+$/, '');
    void api.resume.put(key, { key, url: req.url, title: req.title, site: req.site, position: pos, duration: dur }).catch(() => undefined);
    saveContinueAt(pos, dur, false);
    const ne = nextEpRef.current;
    if (req.imdb && ne && dur > 60) {
      const warmKey = `${req.imdb}:series:${ne.season}:${ne.number}`;
      if ((pos / dur >= 0.75 || dur - pos <= 120) && nextWarmRef.current !== warmKey) {
        nextWarmRef.current = warmKey;
        void (async () => {
          try {
            const links = req.tmdb
              ? await api.catalog.deeplinks(req.tmdb, 'series', ne.season, ne.number, Boolean(req.anime)).catch(() => [])
              : [];
            const sites = [...mapDeeplinksToRaceSites(links), ...(req.raceContext?.sites ?? []).filter((s) => s.search)];
            const payload = buildNextEpisodeRacePayload({
              sites,
              title: req.name || req.title.split(' · ')[0],
              year: req.raceContext?.year,
              imdb: req.imdb,
              tmdb: req.tmdb,
              season: ne.season,
              episode: ne.number,
              preferredHost: req.site,
              maxQuality: maxQualityCap() || undefined,
              streamAddons: req.raceContext?.streamAddons,
              autoPlayProfile: req.raceContext?.autoPlayProfile
            });
            const d = desktopBridge();
            if (d?.warmRace) await d.warmRace(payload);
            else if (!d) await api.site.warmRace(payload);
          } catch { /* best-effort */ }
        })();
      }
    }
  };

  handleNativeEndedRef.current = (durOverride?: number): void => {
    const dur = durOverride && isFinite(durOverride) && durOverride > 0 ? durOverride : lastDurRef.current;
    if (req.imdb) punchRef.current('stop');
    if (!liveRef.current && dur > 0) {
      saveLocalResume(req, dur, dur);
      const key = `${req.site ?? ''}${req.url.split('?')[0]}`.replace(/\/+$/, '');
      void api.resume.put(key, { key, url: req.url, title: req.title, site: req.site, position: dur, duration: dur }).catch(() => undefined);
      saveContinueAt(dur, dur, true);
      if (!trackedRef.current && (req.imdb || req.tmdb)) {
        trackedRef.current = true;
        void api.tracking.mark({
          imdb: req.imdb, type: req.episode ? 'series' : 'movie', season: req.season, episode: req.episode,
          anime: req.anime, progress: 100
        }).then(() => toast(t('pl.marked'), 'ok')).catch(() => undefined);
      }
    }
    if (sleepModeRef.current === 'end') {
      mediaPause();
      sleepTargetMsRef.current = 0;
      persistedSleep = { mode: 'off', targetMs: 0, presetMin: 0 };
      setSleepMode('off'); setSleepPresetMin(0); setSleepRemainingSec(0); setUpNextSec(null);
      bumpControlsRef.current(); setControlsVisible(true);
      toast('Sleep timer — playback paused', 'info');
    } else if (req.next) {
      const nextItem = req.next;
      onCloseRef.current();
      toast(`${t('pl.upNext')}: ${nextItem.title}`);
      window.dispatchEvent(new CustomEvent('easyplay:playnext', { detail: nextItem }));
    } else if (!liveRef.current && nextEpRef.current) {
      setUpNextSec(autoNextEpisodeRef.current ? 8 : -1);
    }
  };

  const applyVttCues = (
    vtt: string,
    subKey: string,
    sourceLabel: string,
    toastLabel: string,
    kind: 'info' | 'ok' = 'ok',
    closeMenuAfter = false,
    slot: 'primary' | 'secondary' = 'primary'
  ): void => {
    const parsed = parseVtt(vtt);
    if (slot === 'secondary') {
      const savedSecTiming = loadRememberedSubTiming(subVideoKeys(req), `sec:${subKey}`) ?? 0;
      secSubTimingRef.current = savedSecTiming;
      setSecSubTiming(savedSecTiming);
      setSecActiveSubKey(subKey);
      setSecCues(parsed);
      setSecCueSource(sourceLabel);
      if (closeMenuAfter) setMenu('none');
      toast(`Secondary subtitle: ${toastLabel}`, kind);
      return;
    }
    const v = videoRef.current;
    if (v) for (let i = 0; i < v.textTracks.length; i++) v.textTracks[i].mode = 'disabled';
    // Prevent double overlapping native captions when custom WebVTT overlay is active
    if (exoActiveRef.current) try { nativeAndroidBridge()?.exoSetSubtitleTrack?.(-1); } catch { /* ignore */ }
    if (iosAvActiveRef.current) try { iosNativeBridge()?.avSetSubtitleTrack?.(-1); } catch { /* ignore */ }
    setNativeSubIdx(-1);
    const savedTiming = loadRememberedSubTiming(subVideoKeys(req), subKey);
    if (savedTiming !== null) setSubStyle((cur) => ({ ...cur, timing: savedTiming }));
    setActiveSubKey(subKey);
    setSelectedSiteTrackIdx(-1);
    setCues(parsed);
    setCueSource(sourceLabel);
    if (closeMenuAfter) setMenu('none');
    toast(`${t('pl.subs')}: ${toastLabel}`, kind);
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      window.clearTimeout(hudTimerRef.current);
      window.clearTimeout(gestureTimerRef.current);
      window.clearTimeout(seekCommitTimerRef.current);
      window.clearTimeout(seekBadgeTimerRef.current);
      seekCleanupRef.current?.();
    };
  }, []);

  /* Revoke browser-created blob: URLs on full Player unmount when playing a dropped Local file */
  useEffect(() => () => {
    if (req.site !== 'Local file') return;
    const cur = ui.get().player;
    const keep = new Set<string>();
    if (cur?.url) keep.add(cur.url);
    if (cur?.subtitles) {
      for (let i = 0; i < cur.subtitles.length; i++) {
        if (cur.subtitles[i]?.url) keep.add(cur.subtitles[i].url);
      }
    }
    if (req.url && req.url.startsWith('blob:') && !keep.has(req.url)) {
      try { URL.revokeObjectURL(req.url); } catch { /* ignore */ }
    }
    if (req.subtitles) {
      for (let i = 0; i < req.subtitles.length; i++) {
        const subUrl = req.subtitles[i]?.url;
        if (subUrl && subUrl.startsWith('blob:') && !keep.has(subUrl)) {
          try { URL.revokeObjectURL(subUrl); } catch { /* ignore */ }
        }
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => { triedServersRef.current.clear(); }, [req.siteSession, req.name, req.title]);
  useEffect(() => {
    setForcedProxy(Boolean(req.forceProxy));
    proxyRetryRef.current = false;
    directProxyRetriedRef.current = false;
    decodeFailoverRef.current = false;
    seekFromStartRetriedRef.current = false;
    proxyResumeSecRef.current = 0;
    seekStreakRef.current = { dir: 0, count: 0, lastAt: 0, lastRepeatAt: 0, lastEscAt: 0 };
    pendingSeek.current = 0;
    window.clearTimeout(seekCommitTimerRef.current);
    window.clearTimeout(seekBadgeTimerRef.current);
    setSeekHint(0);
    setSeekStep(10);
    setDecodeNotice(null);
    setExoFallback(false);
    setIosAvFallback(false);
  }, [req.url, req.forceProxy]);

  useEffect(() => {
    if (proxied || !/^https?:\/\//i.test(url) || typeof document === 'undefined' || !document.head) return;
    let origin = '';
    try { origin = new URL(url).origin; } catch { return; }
    if (!origin || (typeof window !== 'undefined' && window.location?.origin === origin)) return;
    const link = document.createElement('link');
    link.rel = 'preconnect';
    link.href = origin;
    link.crossOrigin = 'anonymous';
    document.head.appendChild(link);
    return () => {
      if (link.parentNode) link.parentNode.removeChild(link);
    };
  }, [url, proxied]);

  const mediaPlay = (): void => {
    if (!isTvClassic && dispatchNativePlay(exoActiveRef.current, iosAvActiveRef.current)) return;
    safeVideoPlay(videoRef.current);
  };
  const mediaPause = (): void => {
    if (!isTvClassic && dispatchNativePause(exoActiveRef.current, iosAvActiveRef.current)) return;
    videoRef.current?.pause();
  };
  const mediaToggleMute = (): void => {
    const nextMuted = !mutedRef.current;
    mutedRef.current = nextMuted;
    autoplayMutedRef.current = false;
    setMuted(nextMuted);
    setAutoplayMuted(false);
    if (!isTvClassic && dispatchNativeVolume(exoActiveRef.current, iosAvActiveRef.current, nextMuted ? 0 : volumeRef.current, boostRef.current)) return;
    const v = videoRef.current;
    if (v) v.muted = nextMuted;
  };
  const mediaTogglePlay = (): void => {
    iosHaptic('light');
    if (!isTvClassic && nativeActiveRef.current) {
      if (playingRef.current) dispatchNativePause(exoActiveRef.current, iosAvActiveRef.current);
      else dispatchNativePlay(exoActiveRef.current, iosAvActiveRef.current);
      return;
    }
    const v = videoRef.current;
    if (!v) return;
    if (v.paused) safeVideoPlay(v);
    else v.pause();
  };
  const mediaSeek = (sec: number): void => {
    if (!isFinite(sec)) return;
    const dur = !isTvClassic && nativeActiveRef.current
      ? lastDurRef.current
      : (videoRef.current && isFinite(videoRef.current.duration) ? videoRef.current.duration : lastDurRef.current);
    const target = clamp(sec, 0, dur > 0 ? dur : Math.max(0, sec));
    if (partyBadgeRef.current || reqPartyCodeRef.current) {
      window.dispatchEvent(new CustomEvent('easyplay:party-local-seek', { detail: { time: target } }));
    }
    if (!isTvClassic && dispatchNativeSeek(exoActiveRef.current, iosAvActiveRef.current, target)) {
      setTime(target);
      lastTimeRef.current = target;
      return;
    }
    if (videoRef.current) videoRef.current.currentTime = target;
  };
  const stepFrame = (dir: -1 | 1): void => {
    if (liveRef.current) return;
    const v = videoRef.current;
    if (v && !v.paused) v.pause();
    const fps = measuredFps > 10 ? measuredFps : 24;
    const step = 1 / fps;
    const cur = exoActiveRef.current || iosAvActiveRef.current ? lastTimeRef.current : (v?.currentTime ?? time);
    mediaSeek(cur + dir * step);
    showHud(dir > 0 ? 'Frame +1' : 'Frame −1');
  };

  /* Download speed indicator while loading or buffering */
  useEffect(() => {
    if ((ready && !buffering) || error) { setDlSpeed(''); return; }
    let lastBytes = netBytesRef.current, lastAt = performance.now();
    const tmr = window.setInterval(() => {
      const now = performance.now(), dt = (now - lastAt) / 1000, bytes = netBytesRef.current, delta = bytes - lastBytes;
      lastBytes = bytes; lastAt = now;
      if (delta > 0 && dt > 0.1) { setDlSpeed(fmtSpeedBps(delta / dt)); return; }
      const bw = hlsRef.current?.bandwidthEstimate;
      if (bw && isFinite(bw) && bw > 0) setDlSpeed(fmtSpeedBps(bw / 8));
    }, 500);
    return () => window.clearInterval(tmr);
  }, [ready, buffering, error]);

  /* ---- media attachment (lazy-loaded hls.js / dashjs / mpegts.js via ./player/engines) ---- */
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    const resetVideoElement = (v: HTMLVideoElement): void => {
      try { v.pause(); } catch { /* ignore */ }
      try {
        if ('srcObject' in v && v.srcObject) v.srcObject = null;
      } catch { /* ignore */ }
      v.removeAttribute('src');
      try { v.load(); } catch { /* ignore */ }
      if (isTvClassic || isLowMemoryTv()) {
        (window as unknown as { __epLastVideoTeardownAt?: number }).__epLastVideoTeardownAt = Date.now();
      }
    };
    resetVideoElement(video);
    setError(null); setDecodeNotice(null); setReconnecting(null); setReady(false); setBuffering(false); setUpNextSec(null); setAutoplayMuted(false); setDesktopSubs([]);
    pinchRef.current = { scale: 1, x: 0, y: 0 }; setPinch({ scale: 1, x: 0, y: 0 });
    if (!isTvClassic && exoActiveRef.current) nativeAndroidBridge()?.exoSetPinch?.(1, 0, 0);
    if (!isTvClassic && iosAvActiveRef.current) iosNativeBridge()?.avSetPinch?.(1, 0, 0);
    setPlaying(false); setTime(0); setDuration(0); setBuffered(0); setLive(Boolean(req.live));
    lastTimeRef.current = 0; lastDurRef.current = 0;
    setLevels([]); setLevelIdx(-1); setAudioTracks([]); setAudioIdx(-1); setNativeSubTracks([]); setNativeSubIdx(-1); setSelectedSiteTrackIdx(-1); setSubSearched(false);
    cuesRef.current = []; secCuesRef.current = []; activeSubKeyRef.current = ''; secSubTimingRef.current = 0;
    setCues([]); setSecCues([]); setSubText(''); setSecSubText(''); setCueSource(''); setSecCueSource('');
    setActiveSubKey(''); setSecActiveSubKey(''); setSubResults([]); setSubSearch(''); setSecSubTiming(0);
    startedRef.current = false; hasPlayedRef.current = false; fallbackFiredRef.current = false; hlsNetRetriesRef.current = 0;
    manualAudioSelectedRef.current = false; dspWarnedNoProxyRef.current = false;
    mediaErrRef.current = { count: 0, lastAt: 0 }; midNetErrRef.current = { count: 0, lastAt: 0 };
    autoplayMutedRef.current = false; autoSubsDoneRef.current = false; autoSearchTriedRef.current = false;
    window.clearTimeout(retryTimerRef.current);
    let cancelled = false, handlingFatal = false;
    let exoStarted = false, iosAvStarted = false;
    let activeNativeLoadId = 0, nativeLoadStartedAt = 0;
    let firstFrameTimer: number | undefined;
    const isAudioOnlyStream = /\.(?:mp3|aac|flac|ogg|m4a|wav|opus)(?:$|[?#])/i.test(url);

    const revealWhenFrameReady = (): void => {
      if (cancelled) return;
      if (isAudioOnlyStream || exoStarted || iosAvStarted || (video.videoWidth > 0 && video.videoHeight > 0)) {
        window.clearTimeout(firstFrameTimer);
        setReady(true);
        return;
      }
      const vWithCb = video as HTMLVideoElement & { requestVideoFrameCallback?: (cb: () => void) => number };
      if (typeof vWithCb.requestVideoFrameCallback === 'function') {
        vWithCb.requestVideoFrameCallback(() => {
          if (!cancelled) { window.clearTimeout(firstFrameTimer); setReady(true); }
        });
      }
      if (firstFrameTimer === undefined) {
        firstFrameTimer = window.setTimeout(() => {
          if (!cancelled) setReady(true);
        }, 1500);
      }
    };

    const stopNativeKind = (kind: 'exo' | 'ios'): void => {
      if (isTvClassic) return;
      const keepCutout = Boolean(ui.get().player);
      if (kind === 'exo') { stopNativeSession('exo', exoStarted, keepCutout); exoStarted = false; }
      else { stopNativeSession('ios', iosAvStarted, keepCutout); iosAvStarted = false; }
    };

    const tryStartPlay = (): void => {
      if (cancelled) return;
      try {
        const p = video.play();
        if (!p || typeof p.catch !== 'function') return;
        void p.catch((err: unknown) => {
          if (cancelled || (err as { name?: string })?.name === 'AbortError') return;
          if (!video.muted) {
            video.muted = true; autoplayMutedRef.current = true; mutedRef.current = true; setMuted(true); setAutoplayMuted(true);
            safeVideoPlay(video);
          }
        });
      } catch { /* ignore */ }
    };

    const outcomeHost = req.site && !['site-browser', 'cast', 'download'].includes(req.site.toLowerCase()) && req.site.includes('.') ? req.site : '';
    const recordFailure = (): void => {
      if (!live && video.currentTime > 5 && isFinite(video.duration)) saveLocalResume(req, video.currentTime, video.duration);
      if (outcomeHost) void api.siteRules.outcome(outcomeHost, false).catch(() => undefined);
    };

    const tryBackupMirror = (reasonMsg: string, preferCompatible = false): boolean => {
      if (cancelled || fallbackFiredRef.current) return false;
      const nextBackup = pickBestBackupMirror(req.backups, req.url, preferCompatible);
      if (!nextBackup) return false;
      fallbackFiredRef.current = true;
      recordFailure();
      const meta = resolveBackupMeta(nextBackup as BackupWithMeta);
      const qLabel =
        nextBackup.qualityLabel ||
        (preferCompatible && meta?.hdr !== 'DV' ? (meta?.codec === 'AVC' ? 'H.264' : 'SDR mirror') : 'mirror');
      toast(reasonMsg.replace('{host}', nextBackup.host).replace('{q}', qLabel), 'info');
      openBackupMirror(nextBackup, { fromStart: !startedRef.current && !(lastTimeRef.current > 0.5) ? req.fromStart : false });
      return true;
    };

    const tryDirectProxyFallback = (): boolean => {
      if (cancelled || directProxyRetriedRef.current || proxyRetryRef.current) return false;
      if (proxied || url.indexOf('/api/proxy') >= 0 || req.url.indexOf('/api/proxy') >= 0) return false;
      if (isLocalOrBlobStreamUrl(req.url) || !/^https?:\/\//i.test(req.url)) return false;
      if (!ui.get().connected && !isStandaloneMode()) return false;
      if (!playUrl({ ...req, forceProxy: true }).proxied) return false;
      const curPos = !live ? (video.currentTime || lastTimeRef.current || 0) : 0;
      if (curPos > 0.5) proxyResumeSecRef.current = curPos;
      if (curPos > 2 && isFinite(video.duration) && video.duration > 0) saveLocalResume(req, curPos, video.duration);
      directProxyRetriedRef.current = true;
      proxyRetryRef.current = true;
      toast('Switching to proxy relay for smooth playback...', 'info');
      setForcedProxy(true);
      return true;
    };

    const tryAutoReRace = (reasonMsg: string): boolean => {
      if (cancelled || fallbackFiredRef.current || live || !req.raceContext || req.autoReRaced) return false;
      const failedHost = cleanHost(outcomeHost || req.site || '');
      const payload = buildReRacePayload(req.raceContext, { failedHost, maxQuality: maxQualityCap() || undefined });
      if (!payload) return false;
      fallbackFiredRef.current = true;
      recordFailure();
      setBuffering(true);
      toast(reasonMsg, 'info');
      void (async () => {
        try {
          const d = desktopBridge();
          const res = d?.raceSites ? await d.raceSites(payload) : await api.site.race(payload);
          if (cancelled) return;
          if (res.ok && res.winner) {
            toast(`${res.winner.host} · ${res.winner.qualityLabel || 'Auto'} · ${(res.winner.ttfbMs / 1000).toFixed(2)}s`, 'ok');
            openRaceWinner(res.winner, res.backups, { fromStart: !startedRef.current ? req.fromStart : false, autoReRaced: true });
            return;
          }
        } catch { /* fall through */ }
        if (!cancelled) { setBuffering(false); setError('Cannot play this stream — try another source.'); }
      })();
      return true;
    };

    const handleFatalPlaybackError = async (
      httpStatus?: number,
      detail?: string,
      errKind?: 'network' | 'decode' | 'src'
    ): Promise<void> => {
      if (cancelled || fallbackFiredRef.current || handlingFatal) return;
      handlingFatal = true;
      engine.clearStallWatch();
      engine.stopStallWatchdog();
      let status = httpStatus ?? 0;
      const isLocalOrBlob = isLocalOrBlobStreamUrl(req.url);

      const tryFallbackSources = (reasonMsg: string, preferCompatible = false): boolean => {
        if (req.siteSession || desktopBridge()?.chooseServer) {
          const nextSrv = pageServersRef.current.filter((s) => s.kind === 's').find((s) => !s.on && !triedServersRef.current.has(`${s.k}|${s.label}`));
          if (nextSrv) {
            triedServersRef.current.add(`${nextSrv.k}|${nextSrv.label}`);
            toast(`Trying ${nextSrv.label}…`, 'info');
            switchServerRef.current(nextSrv, true);
            return true;
          }
        }
        if (tryBackupMirror(reasonMsg, preferCompatible)) return true;
        if (tryAutoReRace('Source unavailable — finding fastest alternate mirror…')) return true;
        const curChain = ui.get().browseChain;
        if (curChain && curChain.idx + 1 < curChain.sites.length) {
          fallbackFiredRef.current = true;
          recordFailure();
          toast('Switching to next source…', 'info');
          onCloseRef.current();
          window.dispatchEvent(new CustomEvent('easyplay:next-source'));
          return true;
        }
        return false;
      };

      if (errKind === 'decode') {
        if (!decodeFailoverRef.current) {
          decodeFailoverRef.current = true;
          if (!live && tryFallbackSources('Decode error — switching to compatible mirror {host} ({q})…', true)) return;
        }
        stopNativeKind('exo');
        stopNativeKind('ios');
        recordFailure();
        void desktopBridge()?.detectExternalPlayers?.().then(setExternalPlayers).catch(() => undefined);
        const msg = detail || 'Unsupported video/audio codec (e.g. Dolby Vision Profile 7, HEVC, or AC3).';
        const isSegParse = /fragParsing|segments the in-app player/i.test(msg);
        toast(isSegParse ? 'Stream segments could not be parsed — try another source or an External Player' : 'Unsupported codec — open in External Player (mpv / VLC / IINA / MX / Infuse)', 'error');
        setDecodeNotice({
          title: isSegParse ? 'Stream format not supported by the in-app player' : 'Unsupported codec or Dolby Vision profile',
          detail: isSegParse ? `${msg}` : `${msg} Open in an External Player (mpv / VLC / IINA / MX / Infuse) for native decoding.`
        });
        setError(isSegParse ? 'Cannot parse this stream — try another source.' : 'Unsupported codec — open in External Player.');
        return;
      }

      if ((!live || !startedRef.current) && (errKind === 'network' || errKind === 'src' || !errKind) && tryDirectProxyFallback()) return;

      if (!status && !isLocalOrBlob && (live || req.siteSession || req.site)) {
        const ac = typeof AbortController === 'function' ? new AbortController() : null;
        const probeTimer = window.setTimeout(() => { try { ac?.abort(); } catch { /* ignore */ } }, 3000);
        try {
          const r = await fetch(url, { method: 'GET', headers: { range: 'bytes=0-0' }, ...(ac ? { signal: ac.signal } : {}) });
          if (r.status >= 400) status = r.status;
          try { await r.body?.cancel(); } catch { /* ignore */ }
        } catch { /* probe failed */ }
        finally { window.clearTimeout(probeTimer); }
      }
      if (cancelled) return;

      if (live && startedRef.current) {
        const now = Date.now();
        if (now - lastRetryAtRef.current > 120_000) retriesRef.current = 0;
        if (retriesRef.current < RETRY_WAIT.length) {
          const wait = RETRY_WAIT[retriesRef.current++];
          lastRetryAtRef.current = now + wait;
          setReconnecting(t('pl.reconnecting').replace('{n}', String(retriesRef.current)).replace('{max}', String(RETRY_WAIT.length)));
          retryTimerRef.current = window.setTimeout(() => { if (!cancelled) setReconnectTick((k) => k + 1); }, wait);
          return;
        }
      }
      if (live) {
        stopNativeKind('exo');
        stopNativeKind('ios');
        setReconnecting(null);
        const why = status > 0 ? `HTTP ${status}` : detail ?? '';
        setError(`${t('pl.channelOffline')}${why ? ` (${why})` : ''}`);
        return;
      }
      if (tryDirectProxyFallback()) return;
      if (tryFallbackSources(startedRef.current ? 'Stream dropped — seamlessly switching to {host} ({q})…' : 'Switching to {host} ({q})…')) return;
      if (!startedRef.current) {
        if (outcomeHost) void api.siteRules.outcome(outcomeHost, false).catch(() => undefined);
        desktopBridge()?.reportPlayFailed?.();
      }
      stopNativeKind('exo');
      stopNativeKind('ios');
      setError(formatFriendlyPlaybackError(detail, status));
    };
    handleFatalPlaybackErrorRef.current = handleFatalPlaybackError;

    const engine = createEngineController({
      video, url, req, live, proxied,
      isCancelled: () => cancelled,
      isNativeActive: () => exoActive || iosAvActive,
      hlsRef, dashRef, mpegtsRef, startedRef, hlsNetRetriesRef, mediaErrRef, midNetErrRef,
      proxyResumeSecRef, initialResumeRef, directProxyRetriedRef, netBytesRef, prefAudioLangRef, errorRef,
      setLevels, setLevelIdx, setAudioTracks, setAudioIdx, setTrackTick, setError,
      tryStartPlay, tryDirectProxyFallback, tryBackupMirror, tryAutoReRace, handleFatalPlaybackError,
      maxQualityCap, capAutoLevel, pickBestLevelIdx, matchesAudioPref, lsGet
    });

    const kick = (): void => tryStartPlay();
    const onLoadedMeta = (): void => {
      if (!live && proxyResumeSecRef.current > 0.5 && !hlsRef.current) {
        const target = isFinite(video.duration) && video.duration > 0 ? clamp(proxyResumeSecRef.current, 0, video.duration) : proxyResumeSecRef.current;
        video.currentTime = target;
        proxyResumeSecRef.current = 0;
      } else if (!live && initialResumeRef.current > 2 && !hlsRef.current && video.currentTime < 5) {
        video.currentTime = initialResumeRef.current;
        if (initialResumeRef.current > 10) toast(`${t('pl.resumed')} ${fmt(initialResumeRef.current)}`);
        initialResumeRef.current = 0;
      }
      tryStartPlay();
      if (!video.paused) engine.startStallWatchdog();
    };
    const onLoadedData = (): void => { if (video.readyState >= 2) { setBuffering(false); revealWhenFrameReady(); tryStartPlay(); } };
    const onPlaying = (): void => {
      const firstStart = !startedRef.current;
      startedRef.current = true; hasPlayedRef.current = true;
      proxyResumeSecRef.current = 0;
      revealWhenFrameReady(); setBuffering(false); setReconnecting(null); setError(null); setDecodeNotice(null);
      engine.startStallWatchdog();
      if (firstStart && initialResumeRef.current > 10 && (hlsRef.current || exoStarted || iosAvStarted)) {
        toast(`${t('pl.resumed')} ${fmt(initialResumeRef.current)}`);
        initialResumeRef.current = 0;
      }
      if (Date.now() - lastRetryAtRef.current > 120_000) retriesRef.current = 0;
      desktopBridge()?.reportPlaying?.();
      if (firstStart && outcomeHost) void api.siteRules.outcome(outcomeHost, true).catch(() => undefined);
      if (firstStart && !live && (req.siteUrl || req.site) && (req.name || req.title)) {
        void api.sitesPrefs.played(req.siteUrl || req.site || '', req.name || req.title, req.site).catch(() => undefined);
      }
      if (firstStart && !live && outcomeHost && (req.imdb || req.tmdb || req.seriesKey)) {
        const curHls = hlsRef.current;
        const curLvl = curHls && curHls.currentLevel >= 0 ? curHls.levels?.[curHls.currentLevel] : undefined;
        const vh = curLvl?.height || video.videoHeight || 0;
        const ql = vh >= 2160 ? '4K' : vh > 0 ? `${vh}p` : req.qualityHint;
        const common = { host: req.site!, siteUrl: req.siteUrl, pageUrl: req.pageUrl, qualityHeight: vh || undefined, qualityLabel: ql };
        if (req.season != null && req.episode != null && req.imdb) void api.titleSources.save({ key: `${req.imdb}:s${req.season}:e${req.episode}`, ...common }).catch(() => undefined);
        // Only write series-wide sticky preference for 4K winners so one 720p/1080p episode never poisons future episodes
        const baseKey = req.imdb || req.tmdb || '';
        const isSeriesItem = req.episode != null || req.season != null;
        if (baseKey && (!isSeriesItem || vh >= 2160)) {
          void api.titleSources.save({ key: baseKey, imdb: req.imdb, tmdb: req.tmdb, ...common }).catch(() => undefined);
        }
      }
      if (firstStart && live && req.channelId) void api.iptv.markWorking(req.channelId).catch(() => undefined);
    };
    const onPlayResumeWatch = (): void => { if (startedRef.current || video.readyState >= 1) engine.startStallWatchdog(); };
    const onVideoError = (): void => {
      if (cancelled) return;
      const errCode = video.error?.code ?? 0;
      const errMsg = video.error?.message || '';
      if (!startedRef.current) desktopBridge()?.reportPlayFailed?.();
      if (errCode === 1) return;
      const cls = classifyVideoMediaError(errCode, errMsg);
      if (cls.isSeekFailure && !live && !hlsRef.current && !seekFromStartRetriedRef.current) {
        seekFromStartRetriedRef.current = true;
        initialResumeRef.current = 0;
        proxyResumeSecRef.current = 0;
        if (tryDirectProxyFallback()) return;
        toast('Stream seek interrupted — restarting playback cleanly…', 'info');
        setReconnectTick((k) => k + 1);
        return;
      }
      if (cls.kind === 'decode') {
        if (!hlsRef.current || mediaErrRef.current.count >= 2) {
          void handleFatalPlaybackError(undefined, errMsg || 'Unsupported video/audio codec (MEDIA_ERR_DECODE)', 'decode');
        }
        return;
      }
      if (!hlsRef.current) void handleFatalPlaybackError(undefined, errMsg, cls.kind);
    };

    video.addEventListener('canplay', kick, { once: true });
    video.addEventListener('loadedmetadata', onLoadedMeta, { once: true });
    video.addEventListener('loadeddata', onLoadedData, { once: true });
    video.addEventListener('waiting', engine.onStallWatch);
    video.addEventListener('play', onPlayResumeWatch);
    video.addEventListener('playing', engine.clearStallWatch);
    video.addEventListener('playing', onPlaying);
    video.addEventListener('pause', engine.stopStallWatchdog);
    video.addEventListener('ended', engine.stopStallWatchdog);
    video.addEventListener('error', onVideoError);

    const onExoEvent = isTvClassic || !exoActive ? null : createNativeEventHandler({
      platform: 'exo', req, isCancelled: () => cancelled, isActive: () => exoActive,
      browseChain: ui.get().browseChain, startedRef, lastTimeRef, lastDurRef, lastUiTimeRef,
      controlsVisibleRef, cuesRef, secCuesRef, subTimingRef, secSubTimingRef,
      getExpectedLoadId: () => activeNativeLoadId, getLoadStartedAtMs: () => nativeLoadStartedAt,
      loopARef, loopBRef,
      punchRef, persistProgressRef, handleNativeEndedRef, findCueBinary, fmtSpeedBps, mediaSeek, onPlaying,
      stopNativeOnce: stopNativeKind, onFallback: () => setExoFallback(true),
      handleFatalPlaybackError, notify: toast,
      setPlaying, setBuffering, setDuration, setTime, setBuffered, setSubText, setSecSubText,
      setLevels, setLevelIdx, setAudioTracks, setAudioIdx, setNativeSubTracks, setNativeSubIdx, setMeasuredFps, setStats, setDlSpeed,
      setNativePip, setInPip
    });
    const onIosAvEvent = isTvClassic || !iosAvActive ? null : createNativeEventHandler({
      platform: 'ios', req, isCancelled: () => cancelled, isActive: () => iosAvActive,
      browseChain: ui.get().browseChain, startedRef, lastTimeRef, lastDurRef, lastUiTimeRef,
      controlsVisibleRef, cuesRef, secCuesRef, subTimingRef, secSubTimingRef,
      getExpectedLoadId: () => activeNativeLoadId, getLoadStartedAtMs: () => nativeLoadStartedAt,
      loopARef, loopBRef,
      punchRef, persistProgressRef, handleNativeEndedRef, findCueBinary, fmtSpeedBps, mediaSeek, onPlaying,
      stopNativeOnce: stopNativeKind, onFallback: () => setIosAvFallback(true),
      handleFatalPlaybackError, notify: toast,
      setPlaying, setBuffering, setDuration, setTime, setBuffered, setSubText, setSecSubText,
      setLevels, setLevelIdx, setAudioTracks, setAudioIdx, setNativeSubTracks, setNativeSubIdx, setMeasuredFps, setStats, setDlSpeed,
      setNativePip, setInPip
    });
    if (!isTvClassic && exoActive && onExoEvent) window.addEventListener('easyplay:exo', onExoEvent);
    if (!isTvClassic && iosAvActive && onIosAvEvent) window.addEventListener('easyplay:av', onIosAvEvent);

    const attach = async (): Promise<void> => {
      if (!isTvClassic && (exoActive || iosAvActive)) {
        const nativeStartSec = !live
          ? (proxyResumeSecRef.current > 0.5 ? proxyResumeSecRef.current : (initialResumeRef.current > 2 ? initialResumeRef.current : 0))
          : 0;
        nativeLoadStartedAt = Date.now();
        const res = attachNativePlayback({
          exoActive, iosAvActive, url, req, live,
          startSec: nativeStartSec,
          maxQuality: maxQualityCap(), speed: speedRef.current,
          volume: mutedRef.current ? 0 : volumeRef.current, boost: boostRef.current,
          zoom: zoomRef.current, frameRateMatch, dspCfg: dspCfgRef.current,
          videoCfg: compareOriginal ? VIDEO_DEFAULTS : videoCfg,
          isCancelled: () => cancelled, onExoFallback: () => setExoFallback(true)
        });
        activeNativeLoadId = res.loadId;
        if (res.started === 'exo') exoStarted = true;
        if (res.started === 'ios') iosAvStarted = true;
        if (res.handled) return;
      }
      if (isTvClassic || isLowMemoryTv()) {
        const lastTd = (window as unknown as { __epLastVideoTeardownAt?: number }).__epLastVideoTeardownAt || 0;
        const waitMs = 120 - (Date.now() - lastTd);
        if (waitMs > 0 && waitMs <= 120) {
          await new Promise<void>((r) => window.setTimeout(r, waitMs));
          if (cancelled) return;
        }
      }
      await engine.attachWebMedia();
    };
    void attach().catch((err: Error) => { if (!cancelled) setError(err.message); });

    return () => {
      cancelled = true;
      window.clearTimeout(firstFrameTimer);
      if (!isTvClassic && (exoActive || iosAvActive) && hasPlayedRef.current && lastTimeRef.current >= 2 && lastDurRef.current > 0) {
        persistProgressRef.current(lastTimeRef.current, lastDurRef.current, true);
      }
      if (!isTvClassic && exoActive && onExoEvent) {
        window.removeEventListener('easyplay:exo', onExoEvent);
        stopNativeKind('exo');
      }
      if (!isTvClassic && iosAvActive && onIosAvEvent) {
        window.removeEventListener('easyplay:av', onIosAvEvent);
        stopNativeKind('ios');
      }
      window.clearTimeout(retryTimerRef.current);
      video.removeEventListener('canplay', kick); video.removeEventListener('loadedmetadata', onLoadedMeta);
      video.removeEventListener('loadeddata', onLoadedData); video.removeEventListener('waiting', engine.onStallWatch);
      video.removeEventListener('play', onPlayResumeWatch);
      video.removeEventListener('playing', engine.clearStallWatch); video.removeEventListener('playing', onPlaying);
      video.removeEventListener('pause', engine.stopStallWatchdog); video.removeEventListener('ended', engine.stopStallWatchdog);
      video.removeEventListener('error', onVideoError);
      engine.destroyAll();
      resetVideoElement(video);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url, req.type, reconnectTick, exoActive, iosAvActive]);

  /* PunchPlay stop scrobble on unmount */
  useEffect(() => () => {
    if (req.imdb && lastTimeRef.current > 0) {
      void api.tracking.punchplayScrobble({
        action: 'stop', imdb: req.imdb, title: req.title, type: req.episode ? 'series' : 'movie',
        season: req.season, episode: req.episode,
        position: Math.round(lastTimeRef.current * 1000), duration: Math.round(lastDurRef.current * 1000), session: sessionRef.current
      }).catch(() => undefined);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /* Independent non-blocking player boot: settings, resume, intros, and external skipTimes apply immediately as each resolves */
  useEffect(() => {
    let alive = true;
    const needResume = !req.fromStart && !live && initialResumeRef.current <= 10;

    void api.settings.get().then((settingsRes) => {
      if (!alive || !settingsRes) return;
      const s = settingsRes as {
        introAutoskip?: boolean; autoplayNextEpisode?: boolean; swipeControls?: boolean; autoPip?: boolean; audioLanguage?: string;
        maxQuality?: number; defaultVolumeBoost?: number; defaultDialogBoost?: boolean;
        defaultNightMode?: boolean; defaultMonoAudio?: boolean; defaultEqPreset?: EqPresetId;
        defaultVideoPreset?: Exclude<VideoPresetId, 'custom'>;
        autoPlayProfile?: { avoidDolbyVision?: boolean };
        playerBarPins?: unknown;
      };
      if (s.playerBarPins !== undefined) {
        const normPins = normalizePlayerBarPins(s.playerBarPins);
        setBarPins(normPins);
        lsSet(PLAYER_BAR_PINS_KEY, JSON.stringify(normPins));
      }
      setIntroAutoskip(Boolean(s.introAutoskip));
      setAutoNextEpisode(s.autoplayNextEpisode !== false);
      swipeEnabledRef.current = s.swipeControls !== false;
      autoPipRef.current = s.autoPip !== false;
      if ((videoRef.current && !videoRef.current.paused) || ((exoActiveRef.current || iosAvActiveRef.current) && playingRef.current)) {
        nativeAndroidBridge()?.setPlaybackActive?.(true, autoPipRef.current);
      }
      if (s.autoPlayProfile && typeof s.autoPlayProfile === 'object') {
        nativeAndroidBridge()?.setAvoidDolbyVision?.(Boolean(s.autoPlayProfile.avoidDolbyVision));
      }
      const titleAudioLang = loadTitleAudioLang(req);
      const savedAudioLang = lsGet('easyplay.audioLang') || '';
      const prefLang = titleAudioLang || savedAudioLang || String(s.audioLanguage ?? '').trim();
      prefAudioLangRef.current = prefLang;
      if (!manualAudioSelectedRef.current && prefLang && hlsRef.current && Array.isArray(hlsRef.current.audioTracks) && hlsRef.current.audioTracks.length > 1) {
        const idx = hlsRef.current.audioTracks.findIndex((tr) => matchesAudioPref(prefLang, tr.lang, tr.name));
        if (idx >= 0 && hlsRef.current.audioTrack !== idx) {
          hlsRef.current.audioTrack = idx;
          setAudioIdx(idx);
        }
      }
      if (s.maxQuality !== undefined) lsSet('easyplay.maxQuality', String(s.maxQuality || 0));
      if (s.maxQuality != null && hlsRef.current) capAutoLevel(hlsRef.current, hlsRef.current.levels ?? [], maxQualityCap(s.maxQuality));
      if (!lsGet('easyplay.audioDsp.v3')) {
        const defBoost = Number(s.defaultVolumeBoost ?? 100);
        const defDlg = Boolean(s.defaultDialogBoost);
        const defNight = Boolean(s.defaultNightMode);
        const defMono = Boolean(s.defaultMonoAudio);
        const defEq = typeof s.defaultEqPreset === 'string' && EQ_PRESET_LABELS.some(([id]) => id === s.defaultEqPreset)
          ? (s.defaultEqPreset as EqPresetId)
          : undefined;
        if ((isFinite(defBoost) && defBoost > 100) || defDlg || defNight || defMono || (defEq && defEq !== 'flat')) {
          setDspCfg((cur) => {
            const nextEq = defEq ?? cur.eqPreset;
            const nextGains = nextEq !== 'custom' && nextEq !== cur.eqPreset
              ? ([...(EQ_PRESET_GAINS[nextEq] ?? EQ_PRESET_GAINS.flat)] as EqGains5)
              : cur.eqGains;
            return {
              ...cur,
              boost: isFinite(defBoost) && defBoost > 100 ? clamp(Math.round(defBoost), 100, 400) : cur.boost,
              dialogueBoost: defDlg || cur.dialogueBoost,
              nightMode: defNight || cur.nightMode,
              mono: defMono || cur.mono,
              eqPreset: nextEq,
              eqGains: nextGains
            };
          });
        }
      }
      if (!lsGet('easyplay.videoEngine.v3') && typeof s.defaultVideoPreset === 'string' && s.defaultVideoPreset in VIDEO_PRESETS) {
        const presetId = s.defaultVideoPreset as Exclude<VideoPresetId, 'custom'>;
        if (presetId !== 'off') {
          const vals = VIDEO_PRESETS[presetId];
          setVideoCfg((cur) => ({ ...cur, preset: presetId, ...vals, sharpen: lowMemTv ? 0 : vals.sharpen }));
        }
      }
    }).catch(() => undefined);

    if (needResume) {
      void Promise.all([
        api.resume.all().catch(() => null),
        req.imdb ? api.continueWatching.list().catch(() => null) : Promise.resolve(null)
      ]).then(([resumeAll, contList]) => {
        if (!alive) return;
        const key = `${req.site ?? ''}${req.url.split('?')[0]}`.replace(/\/+$/, '');
        const entry = resumeAll?.[key];
        if (entry && entry.position > 30 && (!entry.duration || entry.position < entry.duration * 0.95)) {
          setResumeAt(entry.position);
        } else if (contList && req.imdb) {
          const hit = contList.find((c) => c.id === req.imdb);
          const sameEp = !req.episode || (hit?.season === req.season && hit?.episode === req.episode);
          if (hit && sameEp && !hit.done && hit.position > 10 && (!hit.duration || hit.position < hit.duration * 0.95)) setResumeAt(hit.position);
        }
      }).catch(() => undefined);
    }

    if (req.seriesKey) {
      void api.intros.list().then((introsMap) => {
        if (alive && introsMap) setIntro(introsMap[req.seriesKey!] ?? null);
      }).catch(() => undefined);
    }

    if (req.tmdb || (req.anime && req.imdb)) {
      void api.catalog.skipTimes({ tmdb: req.tmdb, imdb: req.imdb, season: req.season, episode: req.episode, anime: req.anime })
        .then((skipList) => {
          if (alive && skipList.length) setSkipParts(skipList.map((p) => ({ kind: p.kind, start: p.start / 1000, end: p.end / 1000 })));
        })
        .catch(() => undefined);
    }
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (
      resumeAt > 0 &&
      (((exoActive || iosAvActive) && (ready || duration > 0)) || (videoRef.current && isFinite(videoRef.current.duration)))
    ) {
      mediaSeek(resumeAt);
      toast(`${t('pl.resumed')} ${fmt(resumeAt)}`);
      setResumeAt(0);
    }
  }, [resumeAt, ready, duration, exoActive, iosAvActive]);

  /* Progress saving + next-episode warm pre-race (HTML5 video; native Exo/AV call persistProgressRef directly) */
  useEffect(() => {
    if (live) return;
    const save = (): void => {
      const v = videoRef.current;
      if (!v || exoActiveRef.current || iosAvActiveRef.current) return;
      persistProgressRef.current(v.currentTime, v.duration, false);
    };
    const flush = (): void => {
      const v = videoRef.current;
      if (!v || exoActiveRef.current || iosAvActiveRef.current) return;
      persistProgressRef.current(v.currentTime, v.duration, true);
    };
    const v = videoRef.current;
    v?.addEventListener('timeupdate', save);
    v?.addEventListener('pause', flush);
    return () => {
      v?.removeEventListener('timeupdate', save);
      v?.removeEventListener('pause', flush);
      flush();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [live, req.url]);

  const dismissOpenPlayerOverlays = useCallback((hideHud = false): boolean => {
    if (menuRef.current === 'none' && !episodesOpenRef.current && !partyOpenRef.current && !epgOpenRef.current) {
      return false;
    }
    setMenu('none');
    setEpisodesOpen(false);
    setPartyOpen(false);
    setEpgOpen(false);
    if (hideHud) setControlsVisible(false);
    return true;
  }, []);

  const onPartyExited = useCallback((): void => {
    setPartyLeft(true);
    setPartyBadge(null);
    setPartyOpen(false);
    try {
      const w = window as unknown as { __epPartySwitch?: unknown };
      delete w.__epPartySwitch;
    } catch { /* ignore */ }
    const cur = ui.get().player;
    if (cur && (cur.partyCode || cur.partyHostToken)) {
      ui.set({ player: { ...cur, partyCode: undefined, partyHostToken: undefined } });
    }
  }, []);

  const handleLeaveParty = useCallback((): void => {
    window.dispatchEvent(new CustomEvent('easyplay:party-request-leave'));
    onPartyExited();
  }, [onPartyExited]);

  const handlePlayerClose = useCallback((): void => {
    try {
      const w = window as unknown as { __epPartySwitch?: unknown };
      delete w.__epPartySwitch;
    } catch { /* ignore */ }
    onCloseRef.current();
  }, []);

  const handlePlayerBack = useCallback((): void => {
    if (isFs && nativeAndroidBridge()) {
      // Android fullscreen is immersive + landscape (no DOM fullscreen), so Back leaves it first.
      setIsFs(false);
      try { nativeAndroidBridge()?.setOrientation?.('auto'); } catch { /* ignore */ }
      return;
    }
    if (zapDigitsRef.current) {
      window.clearTimeout(zapTimerRef.current);
      zapTimerRef.current = 0;
      zapDigitsRef.current = '';
      setZapDigits('');
      return;
    }
    if (shortcutsOpenRef.current) setShortcutsOpen(false);
    else if (menuRef.current !== 'none') setMenu('none');
    else if (epgOpenRef.current) setEpgOpen(false);
    else if (partyOpenRef.current) setPartyOpen(false);
    else if (episodesOpenRef.current) setEpisodesOpen(false);
    else if (upNextSecRef.current !== null) setUpNextSec(null);
    else onCloseRef.current();
  }, [isFs]);

  const commitPendingSeek = useCallback((): void => {
    window.clearTimeout(seekCommitTimerRef.current);
    seekCommitTimerRef.current = undefined;
    const delta = pendingSeek.current;
    if (!delta) {
      setSeekHint(0);
      return;
    }
    pendingSeek.current = 0;
    const v = videoRef.current;
    if ((v || exoActiveRef.current || iosAvActiveRef.current) && !liveRef.current) {
      const basePos = exoActiveRef.current || iosAvActiveRef.current
        ? lastTimeRef.current
        : (v?.currentTime ?? lastTimeRef.current);
      mediaSeek(basePos + delta);
    }
    window.clearTimeout(seekBadgeTimerRef.current);
    seekBadgeTimerRef.current = window.setTimeout(() => {
      if (pendingSeek.current === 0) setSeekHint(0);
    }, 550);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const nudgeSeek = useCallback((dir: -1 | 1, isRepeat = false): void => {
    if (liveRef.current) return;
    const now = Date.now();
    const st = seekStreakRef.current;
    if (isRepeat && now - st.lastRepeatAt < 130) return;

    let nextCount = 0;
    if (st.dir === dir && now - st.lastAt <= SEEK_STREAK_WINDOW_MS) {
      if (isRepeat) {
        nextCount = now - st.lastEscAt >= 260
          ? Math.min(st.count + 1, SEEK_STEPS.length - 1)
          : st.count;
        if (nextCount !== st.count) st.lastEscAt = now;
      } else {
        nextCount = Math.min(st.count + 1, SEEK_STEPS.length - 1);
        st.lastEscAt = now;
      }
    } else {
      nextCount = 0;
      st.lastEscAt = now;
    }
    st.dir = dir;
    st.count = nextCount;
    st.lastAt = now;
    if (isRepeat) st.lastRepeatAt = now;

    const step = SEEK_STEPS[nextCount];
    pendingSeek.current += dir * step;
    setSeekStep(step);
    setSeekHint(pendingSeek.current);
    window.clearTimeout(seekBadgeTimerRef.current);
    window.clearTimeout(seekCommitTimerRef.current);
    if (pendingSeek.current === 0) {
      seekCommitTimerRef.current = undefined;
      return;
    }
    seekCommitTimerRef.current = window.setTimeout(commitPendingSeek, SEEK_HOLD_DEBOUNCE_MS);
  }, [commitPendingSeek]);

  /* Controls auto-hide + keyboard/TV remote keys + 0–9 channel zap */
  useEffect(() => {
    let timer: number | undefined;
    const scheduleHide = (): void => {
      window.clearTimeout(timer);
      if (ready && menu === 'none' && !episodesOpen && !epgOpen && controlsVisibleRef.current) {
        timer = window.setTimeout(() => setControlsVisible(false), 3500);
      }
    };
    const bump = (): void => {
      setControlsVisible(true);
      controlsVisibleRef.current = true;
      if (!exoActiveRef.current && !iosAvActiveRef.current && videoRef.current) setTime(videoRef.current.currentTime);
      scheduleHide();
    };
    bumpControlsRef.current = bump;
    scheduleHide();

    const clearZap = (): void => { window.clearTimeout(zapTimerRef.current); zapTimerRef.current = 0; zapDigitsRef.current = ''; setZapDigits(''); };
    const commitChannelZap = (): void => {
      const digits = zapDigitsRef.current;
      clearZap();
      if (!digits || !req.channels?.length) return;
      const num = parseInt(digits, 10);
      if (!Number.isFinite(num) || num < 1 || num > req.channels.length) {
        toast(`Channel #${digits} not found (1–${req.channels.length})`, 'info');
        return;
      }
      const target = req.channels[num - 1];
      if (target) zapToChannel(target);
    };

    const onKey = (ev: KeyboardEvent): void => {
      const v = videoRef.current;
      if (!v) return;
      const code = ev.keyCode, k = ev.key;
      const noMod = !ev.ctrlKey && !ev.altKey && !ev.metaKey;
      const navOverlay = menu !== 'none' || episodesOpen || partyOpen || epgOpen || shortcutsOpen || Boolean(error) || upNextSec !== null;
      const activeEl = document.activeElement as HTMLElement | null;
      const typing = ['input', 'textarea', 'select'].includes((activeEl?.tagName ?? '').toLowerCase()) || Boolean(activeEl?.isContentEditable);

      if (isBackKey(ev)) {
        if (ev.defaultPrevented) return;
        ev.preventDefault();
        handlePlayerBack();
        return;
      }

      if (typing) {
        if ([MEDIA.playPauseTizen, MEDIA.playPauseStd, MEDIA.play].includes(code) || ['MediaPlayPause', 'MediaPlay'].includes(k)) {
          ev.preventDefault(); mediaTogglePlay();
        } else if (code === MEDIA.pause || k === 'MediaPause') {
          ev.preventDefault(); mediaPause();
        } else if (code === MEDIA.stop || k === 'MediaStop') {
          ev.preventDefault(); mediaPause(); onCloseRef.current();
        }
        return;
      }

      const hasPartyRoom = Boolean(partyBadgeRef.current || reqPartyCodeRef.current);
      const canTogglePartyKey = menu === 'none' && !episodesOpen && !epgOpen && !error && upNextSec === null && !shortcutsOpenRef.current;
      if (
        !ev.ctrlKey && !ev.altKey && !ev.metaKey && canTogglePartyKey &&
        (k === 'w' || k === 'W' || ((k === 'c' || k === 'C') && code !== MEDIA.captionTizen && hasPartyRoom))
      ) {
        ev.preventDefault();
        setPartyOpen((o) => !o);
        return;
      }

      const digit = !ev.ctrlKey && !ev.altKey && !ev.metaKey
        ? (k >= '0' && k <= '9' && k.length === 1 ? k : !ev.shiftKey && code >= 48 && code <= 57 ? String(code - 48) : code >= 96 && code <= 105 ? String(code - 96) : '')
        : '';
      if (digit && !navOverlay && req.channels?.length) {
        ev.preventDefault();
        const next = (zapDigitsRef.current + digit).slice(-4);
        zapDigitsRef.current = next; setZapDigits(next);
        window.clearTimeout(zapTimerRef.current);
        zapTimerRef.current = window.setTimeout(commitChannelZap, 1400);
        bump();
        return;
      }

      if ([MEDIA.playPauseTizen, MEDIA.playPauseStd, MEDIA.play].includes(code) || ['MediaPlayPause', 'MediaPlay'].includes(k) || (!navOverlay && noMod && (k === ' ' || k === 'k' || k === 'K'))) {
        ev.preventDefault(); mediaTogglePlay();
      } else if (noMod && req.channels?.length && (k === 'g' || k === 'G') && menu === 'none' && !episodesOpen && !partyOpen && !shortcutsOpen && !error && upNextSec === null) {
        ev.preventDefault(); setEpgOpen((o) => !o);
      } else if (k === 'Enter') {
        if (!navOverlay && zapDigitsRef.current) { ev.preventDefault(); commitChannelZap(); }
        else if (!navOverlay && skipActionRef.current) { ev.preventDefault(); skipActionRef.current(); }
      } else if (code === MEDIA.pause || k === 'MediaPause') {
        ev.preventDefault(); mediaPause();
      } else if (code === MEDIA.stop || k === 'MediaStop') {
        ev.preventDefault(); mediaPause(); onCloseRef.current(); return;
      } else if (code === MEDIA.ff || code === MEDIA.ffAndroid || k === 'MediaFastForward' || (!navOverlay && k === 'ArrowRight')) {
        nudgeSeek(1, ev.repeat);
      } else if (code === MEDIA.rw || code === MEDIA.rwAndroid || k === 'MediaRewind' || (!navOverlay && k === 'ArrowLeft')) {
        nudgeSeek(-1, ev.repeat);
      } else if (!navOverlay && (k === 'ArrowUp' || k === 'ArrowDown')) {
        applyVolume(volumeRef.current + (k === 'ArrowUp' ? 0.1 : -0.1), k === 'ArrowUp');
      } else if (!navOverlay && (k === 'MediaTrackNext' || code === 425 || code === MEDIA.trackNextTizen)) {
        ev.preventDefault(); centerNextRef.current();
      } else if (!navOverlay && (k === 'MediaTrackPrevious' || code === 424 || code === MEDIA.trackPrevTizen)) {
        ev.preventDefault(); centerPrevRef.current();
      } else if (!navOverlay && (k === 'ContextMenu' || code === 93 || code === MEDIA.menuTizen)) {
        ev.preventDefault(); setMenu((m) => (m === 'settings' ? 'none' : 'settings'));
      } else if (!navOverlay && (k === 'c' || k === 'C' || k === 'Caption' || code === MEDIA.captionTizen)) {
        ev.preventDefault(); setMenu((m) => (m === 'subs' ? 'none' : 'subs'));
      } else if (!navOverlay && (k === 'i' || k === 'I' || k === 'Info' || code === MEDIA.infoTizen)) {
        ev.preventDefault(); setDebug((d) => !d);
      } else if (k === '?') {
        ev.preventDefault(); setShortcutsOpen((o) => !o);
      } else if (!navOverlay && (k === 'e' || k === 'E')) {
        ev.preventDefault(); setMenu((m) => (m === 'enhance' ? 'none' : 'enhance'));
      } else if (!navOverlay && (k === 'b' || k === 'B')) {
        ev.preventDefault();
        const nextB = BOOST_CYCLE[(BOOST_CYCLE.indexOf(boostRef.current) + 1) % BOOST_CYCLE.length];
        applyBoost(nextB, true);
        showHud(nextB > 100 ? `Volume Boost · ${formatBoostLabel(nextB)}` : 'Volume · 100%');
      } else if (!navOverlay && (k === 'v' || k === 'V')) {
        ev.preventDefault();
        setVideoCfg((cur) => {
          const idx = VIDEO_PRESET_CYCLE.indexOf(cur.preset as Exclude<VideoPresetId, 'custom'>);
          const nextPreset = VIDEO_PRESET_CYCLE[(idx + 1) % VIDEO_PRESET_CYCLE.length];
          const next: VideoEnhanceConfig = { ...cur, preset: nextPreset, ...VIDEO_PRESETS[nextPreset], sharpen: lowMemTv ? 0 : VIDEO_PRESETS[nextPreset].sharpen };
          saveVideoEnhance(next);
          showHud(`Picture · ${VIDEO_PRESET_LABELS.find((p) => p[0] === nextPreset)?.[1] ?? nextPreset}`);
          return next;
        });
      } else if (!navOverlay && (k === 's' || k === 'S')) {
        ev.preventDefault(); setMenu((m) => (m === 'servers' ? 'none' : 'servers'));
      } else if (!navOverlay && noMod && (k === 'm' || k === 'M')) {
        mediaToggleMute();
      } else if (!navOverlay && noMod && (k === 'f' || k === 'F')) {
        void toggleFullscreen();
      } else if (!navOverlay && noMod && (k === 'p' || k === 'P')) {
        void togglePipRef.current();
      } else if (!navOverlay && !live && (k === ',' || k === '.')) {
        ev.preventDefault();
        stepFrame(k === '.' ? 1 : -1);
      } else if (!navOverlay && !live && k === '[') {
        ev.preventDefault();
        const cur = exoActiveRef.current || iosAvActiveRef.current ? lastTimeRef.current : v.currentTime;
        setLoopA(cur);
        showHud(`Loop A · ${fmt(cur)}`);
      } else if (!navOverlay && !live && k === ']') {
        ev.preventDefault();
        const cur = exoActiveRef.current || iosAvActiveRef.current ? lastTimeRef.current : v.currentTime;
        setLoopB(cur);
        showHud(`Loop B · ${fmt(cur)}`);
      } else if (!navOverlay && !live && k === '\\') {
        ev.preventDefault();
        setLoopA(null); setLoopB(null);
        showHud('A-B Loop cleared');
      } else if (!navOverlay && code === TV_COLOR_KEYS.RED) {
        ev.preventDefault();
        setMenu((m) => (m === 'subs' ? 'none' : 'subs'));
      } else if (!navOverlay && code === TV_COLOR_KEYS.GREEN) {
        ev.preventDefault();
        setVideoCfg((cur) => {
          const idx = VIDEO_PRESET_CYCLE.indexOf(cur.preset as Exclude<VideoPresetId, 'custom'>);
          const nextPreset = VIDEO_PRESET_CYCLE[(idx + 1) % VIDEO_PRESET_CYCLE.length];
          const next: VideoEnhanceConfig = { ...cur, preset: nextPreset, ...VIDEO_PRESETS[nextPreset], sharpen: lowMemTv ? 0 : VIDEO_PRESETS[nextPreset].sharpen };
          saveVideoEnhance(next);
          showHud(`Picture · ${VIDEO_PRESET_LABELS.find((p) => p[0] === nextPreset)?.[1] ?? nextPreset}`);
          return next;
        });
      } else if (!navOverlay && code === TV_COLOR_KEYS.YELLOW) {
        ev.preventDefault();
        setZoom((cur) => {
          const nz = ZOOM_ORDER[(ZOOM_ORDER.indexOf(cur) + 1) % ZOOM_ORDER.length];
          showHud(`Aspect · ${ZOOM_LABELS[nz]}`);
          return nz;
        });
      } else if (!navOverlay && code === TV_COLOR_KEYS.BLUE) {
        ev.preventDefault();
        if (req.channels && req.channels.length > 0) setEpgOpen((o) => !o);
        else setDebug((d) => !d);
      } else if ((code === MEDIA.chUp || code === MEDIA.chDown || ['ChannelUp', 'ChannelDown', 'PageUp', 'PageDown'].includes(k)) && (req.channels?.length ?? 0) > 1) {
        ev.preventDefault();
        const chs = req.channels!;
        const idx = chs.findIndex((c) => (req.channelId ? c.id === req.channelId : c.url === req.url));
        const delta = code === MEDIA.chUp || k === 'ChannelUp' || k === 'PageUp' ? 1 : -1;
        const target = idx >= 0 ? chs[(idx + delta + chs.length) % chs.length] : chs[0];
        if (target) zapToChannel(target);
      }
      bump();
    };

    const onKeyUp = (ev: KeyboardEvent): void => {
      const isSeek = ['ArrowLeft', 'ArrowRight', 'MediaFastForward', 'MediaRewind'].includes(ev.key) ||
        [MEDIA.ff, MEDIA.rw, MEDIA.ffAndroid, MEDIA.rwAndroid].includes(ev.keyCode);
      if (!isSeek || pendingSeek.current === 0) return;
      window.clearTimeout(seekCommitTimerRef.current);
      seekCommitTimerRef.current = window.setTimeout(commitPendingSeek, SEEK_RELEASE_DEBOUNCE_MS);
    };

    window.addEventListener('keydown', onKey);
    window.addEventListener('keyup', onKeyUp);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('keyup', onKeyUp);
      window.clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [menu, live, onClose, ready, episodesOpen, partyOpen, epgOpen, shortcutsOpen, error, upNextSec, req.channels, req.channelId, req.url, handlePlayerBack]);

  /* Auto-hide extended menus (.p-menu, .p-episodes, .p-epg-drawer) after 7000ms of inactivity */
  useEffect(() => {
    if (menu === 'none' && !episodesOpen && !epgOpen) return;
    const MENU_SEL = '.p-menu, .p-episodes, .p-epg-drawer';
    let timer = 0;
    const hasFocusedField = (): boolean => {
      const active = typeof document !== 'undefined' ? (document.activeElement as HTMLElement | null) : null;
      if (!active || !active.closest(MENU_SEL)) return false;
      const tag = active.tagName.toLowerCase();
      return tag === 'input' || tag === 'select' || tag === 'textarea' || Boolean(active.isContentEditable);
    };
    // A menu must never close while the pointer is resting on it: moving towards a row
    // and pausing used to burn the whole 7000ms budget, so the row detached mid-click
    // (reported on desktop-win32 by the end-user agent QA). Hover now counts as activity
    // and pauses the countdown outright.
    let hovering = false;
    const schedule = (): void => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        if (hasFocusedField() || hovering) {
          schedule();
          return;
        }
        setMenu('none');
        setEpisodesOpen(false);
        setEpgOpen(false);
      }, 7000);
    };
    const inside = (node: EventTarget | null): boolean => {
      const el = node as HTMLElement | null;
      return Boolean(el && typeof el.closest === 'function' && el.closest(MENU_SEL));
    };
    const onActivity = (ev: Event): void => {
      if (inside(ev.target)) schedule();
    };
    const onPointerMove = (ev: Event): void => {
      if (inside(ev.target)) schedule();
    };
    const onPointerOver = (ev: Event): void => {
      if (inside(ev.target)) {
        hovering = true;
        schedule();
      }
    };
    const onPointerOut = (ev: Event): void => {
      const next = (ev as PointerEvent).relatedTarget;
      if (inside(next)) return;
      hovering = false;
      schedule();
    };
    schedule();
    const shell = shellRef.current;
    if (shell) {
      shell.addEventListener('pointerdown', onActivity, true);
      shell.addEventListener('keydown', onActivity, true);
      shell.addEventListener('scroll', onActivity, true);
      shell.addEventListener('input', onActivity, true);
      shell.addEventListener('focusout', onActivity, true);
      shell.addEventListener('pointermove', onPointerMove, true);
      shell.addEventListener('pointerover', onPointerOver, true);
      shell.addEventListener('pointerout', onPointerOut, true);
    }
    return () => {
      window.clearTimeout(timer);
      if (shell) {
        shell.removeEventListener('pointerdown', onActivity, true);
        shell.removeEventListener('keydown', onActivity, true);
        shell.removeEventListener('scroll', onActivity, true);
        shell.removeEventListener('input', onActivity, true);
        shell.removeEventListener('focusout', onActivity, true);
        shell.removeEventListener('pointermove', onPointerMove, true);
        shell.removeEventListener('pointerover', onPointerOver, true);
        shell.removeEventListener('pointerout', onPointerOut, true);
      }
    };
  }, [menu, episodesOpen, epgOpen]);

  useEffect(() => {
    return () => {
      window.clearTimeout(zapTimerRef.current);
      zapTimerRef.current = 0;
      zapDigitsRef.current = '';
      setZapDigits('');
    };
  }, [req.channelId, req.url]);

  useEffect(() => {
    if (!isTvClassic && dispatchNativeVolume(exoActive, iosAvActive, muted ? 0 : volume, boostRef.current)) return;
    const v = videoRef.current;
    if (!v) return;
    try { v.volume = volume; } catch { /* ignore */ }
    v.muted = muted;
    if (softwareVolumeRef.current) syncGain();
  }, [volume, muted, exoActive, iosAvActive]);

  /* ---- Pro Audio DSP Rack, volume, speed, persistence, wheel volume ---- */
  const syncGain = (): void => {
    dspRackRef.current?.apply(dspCfgRef.current, volumeRef.current, softwareVolumeRef.current);
  };

  const ensureAudioChain = (): void => {
    const rack = dspRackRef.current;
    if (!rack) return;
    if (rack.isAttached()) {
      rack.resumeIfSuspended();
      rack.apply(dspCfgRef.current, volumeRef.current, softwareVolumeRef.current);
      return;
    }
    const video = videoRef.current;
    if (!video) return;
    const curSrc = video.currentSrc || urlRef.current;
    if (!curSrc.startsWith('blob:') && !proxiedRef.current && !isLocalOrBlobStreamUrl(curSrc) && curSrc.indexOf('/api/downloads/') < 0 && /^https?:/i.test(curSrc) && !curSrc.startsWith(window.location.origin)) {
      if (!isStandaloneMode() && playUrl({ ...req, forceProxy: true }).proxied) {
        if (video.currentTime > 1 && !liveRef.current) proxyResumeSecRef.current = video.currentTime;
        proxyRetryRef.current = true; directProxyRetriedRef.current = true; setForcedProxy(true);
        return;
      }
      if (!dspWarnedNoProxyRef.current) {
        dspWarnedNoProxyRef.current = true;
        toast('Audio boost & EQ need proxy mode for cross-origin streams', 'info');
      }
      return;
    }
    if (rack.attach(video)) {
      rack.apply(dspCfgRef.current, volumeRef.current, softwareVolumeRef.current);
    }
  };

  const updateVideoCfg = (patch: Partial<VideoEnhanceConfig>): void => {
    setVideoCfg((cur) => {
      const next: VideoEnhanceConfig = { ...cur, ...patch };
      if (lowMemTv) { next.sharpen = 0; next.ambientGlow = false; }
      brightnessRef.current = next.brightness;
      saveVideoEnhance(next);
      return next;
    });
  };

  const selectVideoPreset = (preset: Exclude<VideoPresetId, 'custom'>): void => {
    const vals = VIDEO_PRESETS[preset];
    updateVideoCfg({ preset, ...vals, sharpen: lowMemTv ? 0 : vals.sharpen });
    showHud(`Picture · ${VIDEO_PRESET_LABELS.find((p) => p[0] === preset)?.[1] ?? preset}`);
  };

  const updateDspCfg = (patch: Partial<AudioDspConfig>, persist = true): void => {
    setDspCfg((cur) => {
      const next: AudioDspConfig = { ...cur, ...patch };
      boostRef.current = next.boost;
      dspCfgRef.current = next;
      if (persist) saveAudioDsp(next);
      return next;
    });
  };

  const applyVolume = (nextVol: number, unmute = true): void => {
    const clamped = clamp(nextVol, 0, 1);
    volumeRef.current = clamped; setVolume(clamped);
    if (!isTvClassic && nativeActiveRef.current) {
      const nextMuted = !(unmute && clamped > 0);
      mutedRef.current = nextMuted;
      setMuted(nextMuted);
      dispatchNativeVolume(exoActiveRef.current, iosAvActiveRef.current, nextMuted ? 0 : clamped, boostRef.current);
      return;
    }
    const v = videoRef.current;
    if (!v) return;
    if (unmute && clamped > 0) { v.muted = false; autoplayMutedRef.current = false; mutedRef.current = false; setMuted(false); setAutoplayMuted(false); }
    else if (clamped <= 0) { v.muted = true; autoplayMutedRef.current = false; mutedRef.current = true; setMuted(true); setAutoplayMuted(false); }
    try { v.volume = clamped; } catch { /* ignore */ }
    if (clamped < 0.98 && Math.abs(v.volume - clamped) > 0.02) { softwareVolumeRef.current = true; ensureAudioChain(); }
    syncGain();
    dspRackRef.current?.resumeIfSuspended();
  };

  const applyBoost = (next: number, persist = true): void => {
    const clamped = clamp(Math.round(next), 100, 400);
    boostRef.current = clamped;
    updateDspCfg({ boost: clamped }, persist);
    if (!isTvClassic && exoActiveRef.current) {
      nativeAndroidBridge()?.exoSetVolume?.(mutedRef.current ? 0 : volumeRef.current, clamped);
      return;
    }
    if (!isTvClassic && iosAvActiveRef.current) {
      iosNativeBridge()?.avSetVolume?.(mutedRef.current ? 0 : volumeRef.current, clamped);
      return;
    }
    if (clamped > 100) ensureAudioChain();
    syncGain();
  };

  useEffect(() => {
    lsSet('easyplay.speed', String(speed));
    if (live) return;
    if (!isTvClassic && dispatchNativeSpeed(exoActive, iosAvActive, speed)) return;
    const v = videoRef.current;
    if (!v) return;
    v.playbackRate = speed;
    const applyRate = (): void => { v.playbackRate = speed; };
    v.addEventListener('loadedmetadata', applyRate);
    return () => v.removeEventListener('loadedmetadata', applyRate);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [speed, exoActive, iosAvActive]);

  useEffect(() => {
    setDebug(lsGet('easyplay.debug') === '1');
    void tvNativeBridge().getDisplayCaps().then(setTvCaps).catch(() => undefined);
  }, []);

  useEffect(() => { lsSet(SUB_STYLE_KEY, JSON.stringify(subStyle)); }, [subStyle]);
  useEffect(() => {
    lsSet('easyplay.zoom', zoom);
    lsSet('easyplay.debug', debug ? '1' : '0');
    if (!isTvClassic) dispatchNativeZoom(exoActive, iosAvActive, zoom);
  }, [zoom, debug, exoActive, iosAvActive]);
  useEffect(() => {
    lsSet('easyplay.frameRateMatch', frameRateMatch ? '1' : '0');
    if (!isTvClassic && exoActive) nativeAndroidBridge()?.exoSetFrameRateMatch?.(frameRateMatch);
  }, [frameRateMatch, exoActive]);

  /* Sync Pro Audio DSP Rack (lazily attached only when enabled or boost > 100%), Android ExoPlayer & iOS AVPlayer */
  useEffect(() => {
    boostRef.current = dspCfg.boost;
    const dspNeeded = isDspActive(dspCfg, softwareVolumeRef.current);
    if (!isTvClassic && exoActive) {
      nativeAndroidBridge()?.exoSetVolume?.(muted ? 0 : volumeRef.current, dspCfg.boost);
      syncAndroidAudioDsp(dspCfg);
      return;
    }
    if (!isTvClassic && iosAvActive) {
      const canWebDspOnIos =
        !url.startsWith('file:') &&
        ((req.type && req.type !== 'hls' && req.type !== 'unknown') ||
          (typeof window !== 'undefined' && ('ManagedMediaSource' in window || 'MediaSource' in window)));
      if (dspNeeded && canWebDspOnIos) {
        if (lastTimeRef.current > 1.5 && !liveRef.current) proxyResumeSecRef.current = lastTimeRef.current;
        setIosDspWebMode(true);
        return;
      }
      iosNativeBridge()?.avSetVolume?.(muted ? 0 : volumeRef.current, dspCfg.boost);
      syncIosAudioDsp(dspCfg);
      return;
    }
    if (!dspNeeded && !dspRackRef.current?.isAttached()) return;
    ensureAudioChain();
    dspRackRef.current?.apply(dspCfg, volumeRef.current, softwareVolumeRef.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dspCfg, proxied, exoActive, iosAvActive, muted]);

  /* Sync hardware GPU picture filters on Android ExoPlayer & iOS CoreImage/Metal AVPlayer */
  const effectiveVideoCfg = compareOriginal ? VIDEO_DEFAULTS : videoCfg;
  useEffect(() => {
    if (isTvClassic) return;
    if (exoActive) syncAndroidVideoFilter(effectiveVideoCfg);
    else if (iosAvActive) syncIosVideoFilter(effectiveVideoCfg);
  }, [effectiveVideoCfg, exoActive, iosAvActive, isTvClassic]);

  // One 50 ms clock drives both the light and the less frequent canvas reads.
  const { reducedMotion } = useTheme();
  useEffect(() => {
    setAmbientRgb('');
    const video = videoRef.current;
    if (!video || !videoCfg.ambientGlow || reducedMotion || lowMemTv || !playing || exoActive || iosAvActive) return;
    let ctx2d: CanvasRenderingContext2D | null = null;
    try {
      const canvas = document.createElement('canvas');
      canvas.width = 32;
      canvas.height = 18;
      ctx2d = canvas.getContext('2d', { willReadFrequently: true });
    } catch {
      return;
    }
    if (!ctx2d) return;
    const samples = new AmbientSampleBuffer();
    const motion = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    let timer = 0;
    let current = '';
    let nextSample = 0;
    const sample = (now: number): void => {
      if (video.readyState < 2 || video.paused || video.seeking || !ctx2d) return;
      try {
        ctx2d.drawImage(video, 0, 0, 32, 18);
        const data = ctx2d.getImageData(0, 0, 32, 18).data;
        let r = 0, g = 0, b = 0, n = 0;
        for (let i = 0; i < data.length; i += 16) {
          r += data[i]; g += data[i + 1]; b += data[i + 2]; n += 1;
        }
        if (!n) return;
        samples.push(now, `${Math.round(r / n)}, ${Math.round(g / n)}, ${Math.round(b / n)}`);
      } catch {
        // Cross-origin canvas without CORS — keep the gentle accent fallback
        samples.push(now, '96, 120, 220');
      }
    };
    const tick = (): void => {
      const now = performance.now();
      if (now >= nextSample) {
        sample(now);
        nextSample = now + AMBIENT_SAMPLE_MS;
      }
      // Read the current setting without dropping history as the slider moves.
      const target = samples.colorAt(now, videoCfgRef.current.lightShift);
      if (target && target !== current) {
        current = stepAmbientRgb(current, target).rgb;
        setAmbientRgb(current);
      }
    };
    const reset = (): void => {
      samples.clear();
      nextSample = 0;
      current = '';
      setAmbientRgb('');
    };
    const syncMotion = (): void => {
      window.clearInterval(timer);
      reset();
      if (motion?.matches) return;
      tick();
      timer = window.setInterval(tick, AMBIENT_STEP_MS);
    };
    syncMotion();
    video.addEventListener('seeking', reset);
    if (motion?.addEventListener) motion.addEventListener('change', syncMotion);
    else motion?.addListener?.(syncMotion);
    return () => {
      window.clearInterval(timer);
      video.removeEventListener('seeking', reset);
      if (motion?.removeEventListener) motion.removeEventListener('change', syncMotion);
      else motion?.removeListener?.(syncMotion);
    };
  }, [videoCfg.ambientGlow, reducedMotion, lowMemTv, playing, exoActive, iosAvActive, url, req.type, reconnectTick, forcedProxy]);

  /* Pre-warm adjacent Live TV HLS manifests only (never open extra live .ts streams on 1-connection IPTV accounts) */
  useEffect(() => {
    if (!live || !req.channels || req.channels.length < 2) return;
    const chs = req.channels;
    const idx = chs.findIndex((c) => (req.channelId ? c.id === req.channelId : c.url === req.url));
    if (idx < 0) return;
    const targets = [chs[idx + 1], chs[idx - 1], chs[idx + 2]]
      .filter((c): c is ChannelItem => Boolean(c && c.url && c.url !== req.url && isHlsPrewarmSafeUrl(c.url)))
      .map((c) => ({ url: c.url, headers: c.headers }));
    if (targets.length) void api.iptv.prewarm(targets).catch(() => undefined);
  }, [live, req.channels, req.channelId, req.url]);

  useEffect(() => {
    const shell = shellRef.current;
    if (!shell) return;
    const onWheel = (e: WheelEvent): void => {
      if ((e.target as HTMLElement | null)?.closest('.p-menu, .p-episodes, .p-party, .p-epg-drawer')) return;
      e.preventDefault();
      if (!videoRef.current) return;
      const next = clamp(volumeRef.current + (e.deltaY < 0 ? 0.05 : -0.05), 0, 1);
      applyVolume(next, true);
      showGesture('volume', Math.round(next * 100));
    };
    shell.addEventListener('wheel', onWheel, { passive: false });
    return () => shell.removeEventListener('wheel', onWheel);
  }, [showGesture]);

  useEffect(() => () => { dspRackRef.current?.dispose(); }, []);

  /* Episodes + similar titles */
  useEffect(() => {
    if (!req.imdb) return;
    let cancelled = false;
    const isSeries = Boolean(req.episode || req.season || req.seriesKey);
    if (isSeries) {
      void api.catalog.meta('series', req.imdb).then((m) => { if (!cancelled) setEpisodes(m.episodes ?? []); }).catch(() => undefined);
    } else {
      setEpisodes([]);
    }
    void api.catalog.similar(isSeries ? 'series' : 'movie', req.imdb).then((l) => { if (!cancelled) setMoreLike(l.slice(0, 16)); }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [req.imdb, req.episode, req.season, req.seriesKey]);

  const flatEpisodes = useMemo(() => [...episodes].sort((a, b) => a.season - b.season || a.number - b.number), [episodes]);
  const currentEpIdx = useMemo(() => flatEpisodes.findIndex((e) => e.season === epSeason && e.number === Number(req.episode ?? 0)), [flatEpisodes, epSeason, req.episode]);
  const prevEp = currentEpIdx > 0 ? flatEpisodes[currentEpIdx - 1] : null;
  const nextEp = currentEpIdx >= 0 && currentEpIdx < flatEpisodes.length - 1 ? flatEpisodes[currentEpIdx + 1] : null;
  nextEpRef.current = nextEp;
  const seasonEpisodes = useMemo(() => flatEpisodes.filter((e) => e.season === epSeason), [flatEpisodes, epSeason]);
  const seasons = useMemo(() => [...new Set(flatEpisodes.map((e) => e.season))].sort((a, b) => a - b), [flatEpisodes]);

  /* Poll other screens ONLY when Cast menu is open & not in standalone mode */
  useEffect(() => {
    if (menu !== 'cast' || isStandaloneMode()) return;
    let alive = true;
    const poll = (): void => {
      void screenClients.list().then((list) => {
        if (!alive) return;
        const me = clientIdentity().id;
        setScreens(list.filter((c) => c.id !== me));
      }).catch(() => undefined);
    };
    poll();
    const tmr = window.setInterval(poll, 5000);
    return () => { alive = false; window.clearInterval(tmr); };
  }, [menu]);

  const castToScreen = (target: { id: string; name: string }): void => {
    const me = clientIdentity();
    const curSec = exoActiveRef.current || iosAvActiveRef.current ? lastTimeRef.current : (videoRef.current?.currentTime ?? lastTimeRef.current);
    const isSeries = Boolean(req.season || req.episode || req.seriesKey);
    void screenClients
      .castTo(target.id, { id: me.id, name: me.name }, {
        url: req.url,
        title: req.title,
        type: req.type,
        headers: req.headers,
        site: req.site,
        ...(!live && Number.isFinite(curSec) && curSec > 2 ? { startSec: Math.floor(curSec) } : {}),
        ...(req.imdb ? { imdb: req.imdb } : {}),
        ...(req.tmdb ? { tmdb: req.tmdb } : {}),
        ...(isSeries ? { mediaType: 'series' as const } : req.imdb || req.tmdb ? { mediaType: 'movie' as const } : {}),
        ...(req.season ? { season: req.season } : {}),
        ...(req.episode ? { episode: req.episode } : {}),
        ...(req.poster ? { poster: req.poster } : {}),
        ...(req.backdrop ? { backdrop: req.backdrop } : {}),
        ...(live ? { live: true } : {}),
        ...(req.subtitles?.length ? { subtitles: req.subtitles.map((s) => ({ url: s.url, label: s.label })) } : {})
      })
      .then((r) => {
        if (!r.ok) { toast(`${target.name} — ${t('pl.needBrowser')}`, 'error'); return; }
        ui.set({ remote: { id: target.id, name: target.name } });
        toast(`${t('pl.waiting')} ${r.target} ${t('pl.accept')}`, 'info');
        setMenu('none');
        onClose();
      })
      .catch((err) => toast((err as Error).message, 'error'));
  };

  /* Remote commands + native headphone unplug pause */
  useEffect(() => {
    const onRemote = (ev: Event): void => {
      const detail = (ev as CustomEvent<{ action?: string; value?: number }>).detail;
      if (!detail) return;
      if (detail.action === 'play') { mediaPlay(); bumpControlsRef.current(); }
      else if (detail.action === 'pause') { mediaPause(); bumpControlsRef.current(); }
      else if (detail.action === 'seek') {
        if (liveRef.current) return;
        const delta = Number(detail.value ?? 0);
        if (!delta) return;
        const cur = exoActiveRef.current || iosAvActiveRef.current ? lastTimeRef.current : (videoRef.current?.currentTime ?? lastTimeRef.current);
        mediaSeek(cur + delta);
        setSeekHint(delta);
        window.clearTimeout(remoteSeekTimerRef.current);
        remoteSeekTimerRef.current = window.setTimeout(() => setSeekHint(0), 850);
        bumpControlsRef.current();
      } else if (detail.action === 'stop') onCloseRef.current();
    };
    const onNativePause = (): void => { mediaPause(); };
    const onNativeDuck = (ev: Event): void => {
      const duck = Boolean((ev as CustomEvent<boolean>).detail);
      const v = videoRef.current;
      if (!v || exoActiveRef.current || iosAvActiveRef.current) return;
      v.volume = clamp(duck ? volumeRef.current * 0.2 : volumeRef.current, 0, 1);
    };
    const onTvVisibility = (): void => {
      if (document.hidden && getPlatformInfo().isTv) mediaPause();
    };
    window.addEventListener('easyplay:remote', onRemote);
    window.addEventListener('easyplay:pause', onNativePause);
    window.addEventListener('easyplay:duck', onNativeDuck);
    document.addEventListener('visibilitychange', onTvVisibility);
    return () => {
      window.removeEventListener('easyplay:remote', onRemote);
      window.removeEventListener('easyplay:pause', onNativePause);
      window.removeEventListener('easyplay:duck', onNativeDuck);
      document.removeEventListener('visibilitychange', onTvVisibility);
      window.clearTimeout(remoteSeekTimerRef.current);
      remoteSeekTimerRef.current = 0;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /* Measured FPS via requestVideoFrameCallback */
  useEffect(() => {
    const v = videoRef.current as (HTMLVideoElement & { requestVideoFrameCallback?: (cb: (n: number, m: { mediaTime?: number }) => void) => number; cancelVideoFrameCallback?: (id: number) => void }) | null;
    if (!v || typeof v.requestVideoFrameCallback !== 'function') return;
    let active = true, cbId = 0, lastMedia = -1, minGap = Infinity, count = 0;
    const RATES = [23.976, 24, 25, 29.97, 30, 48, 50, 59.94, 60, 100, 119.88, 120];
    const onFrame = (_now: number, meta: { mediaTime?: number }): void => {
      if (!active) return;
      const mt = meta?.mediaTime ?? -1;
      if (lastMedia >= 0 && mt > lastMedia) {
        const gap = mt - lastMedia;
        if (gap > 0.004 && gap < 0.2) minGap = Math.min(minGap, gap);
        if (++count >= 24 && isFinite(minGap) && minGap > 0) {
          const fps = 1 / minGap;
          let best = fps;
          for (const r of RATES) if (Math.abs(r - fps) / r < 0.03) best = r;
          setMeasuredFps((prev) => Math.max(prev, Math.round(best)));
          active = false;
          return;
        }
      }
      lastMedia = mt;
      cbId = v.requestVideoFrameCallback!(onFrame);
    };
    cbId = v.requestVideoFrameCallback(onFrame);
    return () => { active = false; if (cbId) v.cancelVideoFrameCallback?.(cbId); };
  }, [url, req.type]);

  /* Immersive mode, fullscreen, AirPlay, error focus */
  useEffect(() => {
    nativeAndroidBridge()?.setImmersive?.(true);
    return () => {
      // During Case 2 stream/episode switches, ui.get().player stays truthy; keep immersive mode & orientation intact.
      if (ui.get().player) return;
      const android = nativeAndroidBridge();
      const iosNative = iosNativeBridge();
      document.documentElement.classList.remove('native-video-active');
      android?.setImmersive?.(false);
      android?.setScreenBrightness?.(-1);
      android?.setOrientation?.('auto');
      iosNative?.avSetBrightness?.(-1);
      iosNative?.avSetOrientation?.('auto');
      if (!android && !iosNative) {
        try { (screen.orientation as { unlock?: () => void } | undefined)?.unlock?.(); } catch { /* ignore */ }
      }
    };
  }, []);

  useEffect(() => {
    const desktop = desktopBridge();
    const updateFs = (): void => {
      if (desktop?.isFullscreen) void desktop.isFullscreen().then(setIsFs).catch(() => undefined);
      else if (nativeAndroidBridge() || (iosAvActiveRef.current && iosNativeBridge())) {
        if (!isTvClassic) {
          const w = window.innerWidth || 0;
          const h = window.innerHeight || 0;
          if (w > 0 && h > 0) setIsFs(w > h);
        }
      } else {
        setIsFs(Boolean(document.fullscreenElement || (document as Document & { webkitFullscreenElement?: Element | null }).webkitFullscreenElement));
      }
    };
    if (desktop?.isFullscreen) void desktop.isFullscreen().then(setIsFs).catch(() => undefined);
    else if (!nativeAndroidBridge() && !(iosAvActiveRef.current && iosNativeBridge())) updateFs();
    const unsubDesktopFs = desktop?.onFullscreenChange?.((fs) => setIsFs(Boolean(fs)));
    const onOrientChange = (): void => {
      if (!nativeAndroidBridge() || isTvClassic) return;
      if (Date.now() - lastFsToggleAtRef.current < 700) return;
      window.requestAnimationFrame(() => {
        const w = window.innerWidth || 0;
        const h = window.innerHeight || 0;
        if (w > 0 && h > 0) setIsFs(w > h);
      });
    };
    document.addEventListener('fullscreenchange', updateFs);
    document.addEventListener('webkitfullscreenchange', updateFs);
    window.addEventListener('orientationchange', onOrientChange);
    return () => {
      if (typeof unsubDesktopFs === 'function') unsubDesktopFs();
      document.removeEventListener('fullscreenchange', updateFs);
      document.removeEventListener('webkitfullscreenchange', updateFs);
      window.removeEventListener('orientationchange', onOrientChange);
    };
  }, [isTvClassic]);

  useEffect(() => {
    const onBarPins = (ev: Event): void => {
      const next = (ev as CustomEvent<unknown>).detail;
      if (Array.isArray(next)) setBarPins(normalizePlayerBarPins(next));
    };
    window.addEventListener('easyplay:barpins', onBarPins);
    return () => window.removeEventListener('easyplay:barpins', onBarPins);
  }, []);

  useEffect(() => {
    const v = videoRef.current as (HTMLVideoElement & {
      webkitShowPlaybackTargetPicker?: () => void;
      webkitDisplayingFullscreen?: boolean;
      remote?: {
        watchAvailability?: (cb: (avail: boolean) => void) => Promise<number>;
        cancelWatchAvailability?: (id?: number) => Promise<void>;
        prompt?: () => Promise<void>;
      };
    }) | null;
    if (!v) return;
    const checkAir = (): void => setAirPlayAvailable(typeof v.webkitShowPlaybackTargetPicker === 'function');
    const onAvail = (ev: Event): void => {
      const avail = (ev as Event & { availability?: string }).availability;
      if (avail) setAirPlayAvailable(avail === 'available'); else checkAir();
    };
    const onWebkitFs = (): void => {
      const doc = document as Document & { webkitFullscreenElement?: Element | null };
      setIsFs(Boolean(doc.fullscreenElement || doc.webkitFullscreenElement || v.webkitDisplayingFullscreen));
    };
    const onTrackChange = (): void => setTrackTick((x) => x + 1);
    checkAir();
    setRemotePlaybackAvailable(Boolean(v.remote && typeof v.remote.prompt === 'function'));
    let watchAvailId: number | undefined;
    let watchCancelled = false;
    if (v.remote && typeof v.remote.watchAvailability === 'function') {
      void v.remote.watchAvailability((avail) => {
        if (!watchCancelled) setRemotePlaybackAvailable(avail);
      }).then((id) => {
        if (watchCancelled) void v.remote?.cancelWatchAvailability?.(id).catch(() => undefined);
        else watchAvailId = id;
      }).catch(() => undefined);
    }
    v.addEventListener('webkitplaybacktargetavailabilitychanged', onAvail);
    v.addEventListener('webkitbeginfullscreen', onWebkitFs);
    v.addEventListener('webkitendfullscreen', onWebkitFs);
    v.textTracks?.addEventListener?.('addtrack', onTrackChange);
    return () => {
      watchCancelled = true;
      if (watchAvailId !== undefined) void v.remote?.cancelWatchAvailability?.(watchAvailId).catch(() => undefined);
      v.removeEventListener('webkitplaybacktargetavailabilitychanged', onAvail);
      v.removeEventListener('webkitbeginfullscreen', onWebkitFs);
      v.removeEventListener('webkitendfullscreen', onWebkitFs);
      v.textTracks?.removeEventListener?.('addtrack', onTrackChange);
    };
  }, [url]);

  useEffect(() => {
    if (!error) return;
    const tmr = window.setTimeout(() => document.querySelector<HTMLElement>('.p-error button[data-nav]')?.focus(), 30);
    return () => window.clearTimeout(tmr);
  }, [error]);

  /* Site session servers (WS-first + 12s offline poll) */
  useEffect(() => {
    const id = req.siteSession;
    if (!id) return;
    let cancelled = false, gone = false;
    const poll = (): void => {
      if (gone) return;
      void api.site.get(id).then((s) => { if (!cancelled) setSiteNow(s); }).catch((err: Error) => { if (/404|not found/i.test(err.message)) gone = true; });
    };
    const onSite = (ev: Event): void => { const next = (ev as CustomEvent<SiteSnapshot>).detail; if (!cancelled && next?.id === id) setSiteNow(next); };
    window.addEventListener('easyplay:site', onSite);
    poll();
    const tmr = window.setInterval(() => { if (!ui.get().connected) poll(); }, 12000);
    return () => { cancelled = true; window.removeEventListener('easyplay:site', onSite); window.clearInterval(tmr); };
  }, [req.siteSession]);

  useEffect(() => {
    if (!pendingSwitch || !siteNow) return;
    const fresh = siteNow.streams[0];
    if (!fresh || fresh.url === req.url) return;
    setPendingSwitch(null);
    toast(t('pl.newServer'), 'ok');
    const partyMeta = partySwitchMeta('mirror');
    openPlayer({ ...req, url: fresh.url, type: fresh.type as StreamType, headers: fresh.headers, fromStart: undefined, ...partyMeta });
  }, [pendingSwitch, siteNow, req]);

  useEffect(() => {
    if (!debug) return;
    if (exoActive || iosAvActive) return;
    const tick = (): void => {
      const v = videoRef.current;
      if (!v) return;
      const q = v.getVideoPlaybackQuality?.();
      const dashCur = dashRef.current?.getQualityFor?.('video') ?? -1;
      const activeIdx = levelIdx >= 0 ? levelIdx : (dashCur >= 0 ? dashCur : 0);
      const level = levels[activeIdx];
      const netKbps = Math.round(((hlsRef.current?.bandwidthEstimate ?? 0) || ((dashRef.current?.getAverageThroughput?.('video') ?? 0) * 1000)) / 1000);
      setStats({
        w: v.videoWidth, h: v.videoHeight,
        fps: Math.round(Number((level as unknown as { frameRate?: number })?.frameRate ?? 0)),
        bitrate: Math.round((level?.bitrate ?? 0) / 1000),
        buffer: Math.max(0, (v.buffered.length ? v.buffered.end(v.buffered.length - 1) : 0) - v.currentTime),
        dropped: q?.droppedVideoFrames ?? 0,
        codec: String((level as unknown as { codecs?: string })?.codecs ?? '') || undefined,
        net: netKbps
      });
    };
    tick();
    const tmr = window.setInterval(tick, 1000);
    return () => window.clearInterval(tmr);
  }, [debug, levels, levelIdx, exoActive, iosAvActive]);

  const activeSubText = (v: HTMLVideoElement, at: number, timingOverride?: number): string => {
    const timing = timingOverride !== undefined ? timingOverride : subTimingRef.current;
    const want = at - timing;
    if (cuesRef.current.length) return findCueBinary(cuesRef.current, want);
    for (let i = 0; i < v.textTracks.length; i++) {
      const tr = v.textTracks[i];
      if (tr.mode === 'disabled') continue;
      if (timing === 0 && tr.activeCues && tr.activeCues.length) {
        const activeLines: string[] = [];
        for (let j = 0; j < tr.activeCues.length; j++) {
          const txt = String((tr.activeCues[j] as VTTCue).text ?? '');
          if (txt) activeLines.push(txt);
        }
        if (activeLines.length) return activeLines.join('\n');
      }
      if (!tr.cues) continue;
      const trackLines: string[] = [];
      for (let j = 0; j < tr.cues.length; j++) {
        const cue = tr.cues[j] as VTTCue;
        if (want >= cue.startTime && want <= cue.endTime) {
          const txt = String(cue.text ?? '');
          if (txt) trackLines.push(txt);
        }
      }
      if (trackLines.length) return trackLines.join('\n');
    }
    return '';
  };

  /* Back handler: cancel zapDigits → close menu/DSP → close Mini-EPG → close Watch Party → close shelf → cancel up-next → close player */
  useEffect(() => {
    const onPlayerBack = (ev: Event): void => {
      if (ev.defaultPrevented) return;
      ev.preventDefault();
      handlePlayerBack();
    };
    document.addEventListener('easyplay:back', onPlayerBack);
    return () => document.removeEventListener('easyplay:back', onPlayerBack);
  }, [handlePlayerBack]);

  /* Hold Back 1.5s goes Home */
  useEffect(() => {
    let tmr: number | undefined;
    const down = (e: KeyboardEvent): void => {
      if (!isBackKey(e) || e.repeat) return;
      window.clearTimeout(tmr);
      tmr = window.setTimeout(() => { onCloseRef.current(); navigate('/home'); }, 1500);
    };
    const up = (e: KeyboardEvent): void => { if (isBackKey(e)) window.clearTimeout(tmr); };
    window.addEventListener('keydown', down, true);
    window.addEventListener('keyup', up, true);
    return () => { window.clearTimeout(tmr); window.removeEventListener('keydown', down, true); window.removeEventListener('keyup', up, true); };
  }, []);

  useEffect(() => {
    const unsub = desktopBridge()?.onSiteSubtitles?.((list) => setDesktopSubs(list));
    return () => { if (typeof unsub === 'function') unsub(); };
  }, []);

  const pageSubtitles = useMemo(() => {
    const out: SiteSubtitle[] = [], seen = new Set<string>();
    for (const s of [...(req.subtitles ?? []), ...(siteNow?.subtitles ?? []), ...desktopSubs]) {
      if (s?.url && !seen.has(s.url)) { seen.add(s.url); out.push(s); }
    }
    return out;
  }, [req.subtitles, siteNow?.subtitles, desktopSubs]);
  const pageSubKey = useMemo(() => pageSubtitles.map((s) => s.url).join('|'), [pageSubtitles]);

  /* Auto subtitles */
  useEffect(() => {
    if (autoSubsDoneRef.current) return;
    let cancelled = false;
    void api.settings.get().then(async (s) => {
      if (cancelled || autoSubsDoneRef.current) return;
      const saved = loadSavedSubPref(req);
      if (saved?.off) {
        autoSubsDoneRef.current = true;
        const v = videoRef.current;
        if (v) for (let i = 0; i < v.textTracks.length; i++) v.textTracks[i].mode = 'disabled';
        if (!isTvClassic && exoActiveRef.current) nativeAndroidBridge()?.exoSetSubtitleTrack?.(-1);
        if (!isTvClassic && iosAvActiveRef.current) iosNativeBridge()?.avSetSubtitleTrack?.(-1);
        setNativeSubIdx(-1); setSelectedSiteTrackIdx(-1); setActiveSubKey('');
        setCues([]); setCueSource(''); setSubText('');
        return;
      }
      const savedLang = String(saved?.lang ?? '').split(',')[0].trim().toLowerCase();
      const savedLabel = String(saved?.label ?? '').trim().toLowerCase();
      const want = savedLang || String(s.autoSubsLang || (s.autoSubs ? (s.preferredLanguage || 'en') : '')).split(',')[0].trim().toLowerCase();
      if (!want) { autoSubsDoneRef.current = true; return; }
      const matchesLang = (lang?: string, label?: string): boolean => subLangMatches(want, lang, label);
      const matchesLabel = (label?: string): boolean => Boolean(savedLabel && label && label.trim().toLowerCase() === savedLabel);
      const sitePick = pageSubtitles.find((sub) => matchesLabel(sub.label)) || pageSubtitles.find((sub) => matchesLang(sub.lang, sub.label));
      if (sitePick) {
        const vtt = await api.subs.proxyVtt(sitePick.url, req.headers).catch(() => '');
        if (!cancelled && !autoSubsDoneRef.current && vtt) {
          autoSubsDoneRef.current = true;
          applyVttCues(vtt, `site:${sitePick.url}`, `${sitePick.label} (site)`, sitePick.label, 'info');
          return;
        }
      }
      if (nativeSubTracks.length > 0 && (exoActiveRef.current || iosAvActiveRef.current)) {
        let ntIdx = nativeSubTracks.findIndex((tr) => matchesLabel(tr.name));
        if (ntIdx < 0) ntIdx = nativeSubTracks.findIndex((tr) => matchesLang(tr.lang, tr.name));
        if (ntIdx >= 0) {
          const nt = nativeSubTracks[ntIdx];
          autoSubsDoneRef.current = true;
          setCues([]); setSubText(''); setActiveSubKey(''); setSelectedSiteTrackIdx(-1); setNativeSubIdx(nt.id); setCueSource(nt.name);
          if (exoActiveRef.current) nativeAndroidBridge()?.exoSetSubtitleTrack?.(nt.id);
          if (iosAvActiveRef.current) iosNativeBridge()?.avSetSubtitleTrack?.(nt.id);
          toast(`${t('pl.subs')}: ${nt.name}`, 'info');
          return;
        }
      }
      const v = videoRef.current;
      if (v) {
        for (let i = 0; i < v.textTracks.length; i++) {
          const tr = v.textTracks[i];
          if ((tr.kind === 'subtitles' || tr.kind === 'captions') && matchesLabel(tr.label)) {
            autoSubsDoneRef.current = true;
            pickTrack(i);
            toast(`${t('pl.subs')}: ${tr.label || tr.language || want}`, 'info');
            return;
          }
        }
        for (let i = 0; i < v.textTracks.length; i++) {
          const tr = v.textTracks[i];
          if ((tr.kind === 'subtitles' || tr.kind === 'captions') && matchesLang(tr.language, tr.label)) {
            autoSubsDoneRef.current = true;
            pickTrack(i);
            toast(`${t('pl.subs')}: ${tr.label || tr.language || want}`, 'info');
            return;
          }
        }
      }
      const cleanName = req.name || req.raceContext?.title || cleanSubtitleQuery(req.title);
      if ((!req.imdb && !req.tmdb && !cleanName) || autoSearchTriedRef.current) return;
      autoSearchTriedRef.current = true;
      const list = await api.subs.search(cleanName, req.season, req.episode, req.imdb, want, req.tmdb).catch(() => []);
      if (cancelled || autoSubsDoneRef.current || !list.length) return;
      const exactMatches = list.filter((c) => matchesLang(c.language, c.title));
      const candidates = exactMatches.slice(0, 3);
      for (let i = 0; i < candidates.length; i++) {
        const pick = candidates[i];
        const vtt = await api.subs.vtt(pick.id, { season: req.season, episode: req.episode, lang: pick.language }).catch(() => '');
        if (!cancelled && vtt && !autoSubsDoneRef.current) {
          autoSubsDoneRef.current = true;
          applyVttCues(vtt, `ext:${pick.id}`, `${pick.language} · ${pick.provider}`, `${pick.language} (${pick.provider})`, 'info');
          return;
        }
      }
    }).catch(() => undefined);
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [req.url, req.imdb, req.tmdb, req.title, req.season, req.episode, pageSubKey, trackTick, nativeSubTracks.length]);

  /* Touch gestures: hold 2×, left drag brightness, right drag volume, swipe-left Watch Party, double-tap ±10s, tap dismiss/controls */
  useEffect(() => {
    const shell = shellRef.current;
    if (!shell) return;
    const IGNORE_SEL = 'button, input, select, textarea, a, .p-seek, .p-menu, .p-episodes, .p-party, .p-epg-drawer, .p-unmute-pill, .p-call-tiles, .p-party-toast, .p-party-edge-pill, .p-call-stash-tab, .p-call-shape-picker, .p-party-close-handle';
    let start: { id: number; x: number; y: number; t0: number; side: 'l' | 'r'; rightZone: boolean; rH: number; rW: number; rL: number } | null = null;
    let holdTimer: number | undefined, gestureClearTimer: number | undefined;
    let boosted = false, dragged = false, horizLocked = false, partySwiped = false, base = 0, lastTap = { at: 0, x: 0 };
    let gestureRafId = 0;
    const touches = new Map<number, { x: number; y: number }>();
    let pinchStart: { dist: number; midX: number; midY: number; scale: number; x: number; y: number } | null = null;
    let pendingBrightWeb: number | null = null;
    let pendingBrightNative: number | null = null;
    let pendingVolCombined: number | null = null;
    let gestureVideoDirty = false;
    let gestureBoostDirty = false;

    const applyGestureFrame = (): void => {
      gestureRafId = 0;
      if (pendingBrightNative !== null) {
        const next = pendingBrightNative;
        pendingBrightNative = null;
        nativeScreenBrightRef.current = next;
        if (!isTvClassic) dispatchNativeBrightness(exoActiveRef.current, iosAvActiveRef.current, clamp((next - 20) / 80, 0.02, 1));
        showGesture('brightness', next);
      } else if (pendingBrightWeb !== null) {
        const next = pendingBrightWeb;
        pendingBrightWeb = null;
        brightnessRef.current = next;
        gestureVideoDirty = true;
        setVideoCfg((cur) => ({ ...cur, preset: 'custom' as VideoPresetId, brightness: next }));
        showGesture('brightness', next);
      }
      if (pendingVolCombined !== null) {
        const combined = pendingVolCombined;
        pendingVolCombined = null;
        applyVolume(clamp(combined / 100, 0, 1), combined > 0);
        const targetBoost = combined > 100 ? combined : 100;
        if (targetBoost !== boostRef.current) {
          gestureBoostDirty = true;
          applyBoost(targetBoost, false);
        }
        showGesture('volume', combined);
      }
    };

    const scheduleGestureFrame = (): void => {
      if (!gestureRafId) gestureRafId = window.requestAnimationFrame(applyGestureFrame);
    };

    const markDidGesture = (ms = 280): void => {
      didGestureRef.current = true;
      window.clearTimeout(gestureClearTimer);
      gestureClearTimer = window.setTimeout(() => { didGestureRef.current = false; }, ms);
    };
    const applyPinch = (): void => {
      const p = pinchRef.current;
      if (!isTvClassic && exoActiveRef.current) nativeAndroidBridge()?.exoSetPinch?.(p.scale, p.x, p.y);
      else if (!isTvClassic && iosAvActiveRef.current) iosNativeBridge()?.avSetPinch?.(p.scale, p.x, p.y);
      setPinch({ ...p });
    };
    const down = (e: PointerEvent): void => {
      if ((e.target as HTMLElement | null)?.closest(IGNORE_SEL)) return;
      if (e.pointerType === 'mouse') return;
      touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (touches.size >= 2) {
        const pts = [...touches.values()];
        const a = pts[0], b = pts[1];
        pinchStart = {
          dist: Math.hypot(a.x - b.x, a.y - b.y) || 1,
          midX: (a.x + b.x) / 2, midY: (a.y + b.y) / 2,
          scale: pinchRef.current.scale, x: pinchRef.current.x, y: pinchRef.current.y
        };
        window.clearTimeout(holdTimer);
        start = null; dragged = false; boosted = false; horizLocked = false; partySwiped = false;
        markDidGesture(320);
        return;
      }
      if (!e.isPrimary) return;
      const r = shell.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return;
      const relX = e.clientX - r.left;
      const side: 'l' | 'r' = relX < r.width / 2 ? 'l' : 'r';
      const rightZone = relX >= r.width * 0.55;
      start = { id: e.pointerId, x: e.clientX, y: e.clientY, t0: Date.now(), side, rightZone, rH: r.height, rW: r.width, rL: r.left };
      dragged = false; boosted = false; horizLocked = false; partySwiped = false;
      gestureVideoDirty = false; gestureBoostDirty = false;
      pendingBrightWeb = null; pendingBrightNative = null; pendingVolCombined = null;
      const brightBase = !isTvClassic && nativeActiveRef.current ? nativeScreenBrightRef.current : brightnessRef.current;
      base = side === 'l' ? brightBase : (volumeRef.current < 0.99 ? Math.round(volumeRef.current * 100) : boostRef.current);
      try { shell.setPointerCapture?.(e.pointerId); } catch { /* optional */ }
      holdTimer = window.setTimeout(() => {
        const v = videoRef.current;
        if (!start || dragged || horizLocked || partySwiped || (!v && !nativeActiveRef.current)) return;
        boosted = true; didGestureRef.current = true;
        if (isTvClassic || !dispatchNativeSpeed(exoActiveRef.current, iosAvActiveRef.current, 2)) {
          if (v) v.playbackRate = 2;
        }
        showHud('2× Speed');
      }, 400);
    };
    const move = (e: PointerEvent): void => {
      if (touches.has(e.pointerId)) touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pinchStart && touches.size >= 2) {
        const pts = [...touches.values()];
        const a = pts[0], b = pts[1];
        const r = shell.getBoundingClientRect();
        const dist = Math.hypot(a.x - b.x, a.y - b.y) || 1;
        const midX = (a.x + b.x) / 2, midY = (a.y + b.y) / 2;
        const scale = clamp(pinchStart.scale * (dist / pinchStart.dist), 0.5, 3);
        const x = clamp(pinchStart.x + (midX - pinchStart.midX) / Math.max(1, r.width), -1, 1);
        const y = clamp(pinchStart.y + (midY - pinchStart.midY) / Math.max(1, r.height), -1, 1);
        pinchRef.current = { scale, x, y };
        applyPinch();
        return;
      }
      if (!start || e.pointerId !== start.id) return;
      const dx = e.clientX - start.x, dy = start.y - e.clientY;
      const absDx = Math.abs(dx), absDy = Math.abs(dy);
      const canSwipeParty = start.rightZone && !partyOpenRef.current && Boolean(partyBadgeRef.current || reqPartyCodeRef.current);
      if (!dragged && !partySwiped && canSwipeParty && dx < -12 && absDx > absDy * 1.25) {
        horizLocked = true;
        window.clearTimeout(holdTimer);
        if (boosted) {
          boosted = false;
          if (isTvClassic || !dispatchNativeSpeed(exoActiveRef.current, iosAvActiveRef.current, speedRef.current)) {
            if (videoRef.current) videoRef.current.playbackRate = speedRef.current;
          }
        }
        if (dx <= -42) {
          partySwiped = true;
          didGestureRef.current = true;
          setPartyOpen(true);
        }
        return;
      }
      if (horizLocked || partySwiped) return;
      if (!dragged && absDy >= 12 && absDy >= absDx * 0.9) {
        dragged = true; didGestureRef.current = true; window.clearTimeout(holdTimer);
        if (boosted) {
          boosted = false;
          if (isTvClassic || !dispatchNativeSpeed(exoActiveRef.current, iosAvActiveRef.current, speedRef.current)) {
            if (videoRef.current) videoRef.current.playbackRate = speedRef.current;
          }
        }
      }
      if (!dragged || !swipeEnabledRef.current) return;
      const span = Math.max(180, start.rH * 0.55);
      if (start.side === 'l') {
        if (!isTvClassic && nativeActiveRef.current) {
          pendingBrightNative = clamp(Math.round(base + (dy / span) * 100), 20, 100);
        } else {
          pendingBrightWeb = clamp(Math.round(base + (dy / span) * 160), 20, 200);
        }
      } else {
        const deltaPct = (dy / span) * (dy > 0 && base >= 98 ? 260 : 120);
        pendingVolCombined = clamp(Math.round(base + deltaPct), 0, 400);
      }
      scheduleGestureFrame();
    };
    const finish = (e: PointerEvent, canceled: boolean): void => {
      if (touches.has(e.pointerId)) {
        touches.delete(e.pointerId);
        if (pinchStart) {
          if (touches.size < 2) {
            pinchStart = null;
            let p = pinchRef.current;
            if (Math.abs(p.scale - 1) < 0.08) p = { scale: 1, x: 0, y: 0 };
            pinchRef.current = p;
            applyPinch();
          }
          return;
        }
      }
      if (!start || e.pointerId !== start.id) return;
      window.clearTimeout(holdTimer);
      if (gestureRafId) {
        window.cancelAnimationFrame(gestureRafId);
        gestureRafId = 0;
        applyGestureFrame();
      }
      if (gestureVideoDirty) {
        gestureVideoDirty = false;
        saveVideoEnhance({ ...videoCfgRef.current, preset: 'custom' as VideoPresetId, brightness: brightnessRef.current });
      }
      if (gestureBoostDirty) {
        gestureBoostDirty = false;
        saveAudioDsp({ ...dspCfgRef.current, boost: boostRef.current });
      }
      try { shell.releasePointerCapture?.(e.pointerId); } catch { /* ignore */ }
      const v = videoRef.current;
      if (boosted && (isTvClassic || !dispatchNativeSpeed(exoActiveRef.current, iosAvActiveRef.current, speedRef.current))) {
        if (v) v.playbackRate = speedRef.current;
      }
      const rawDx = e.clientX - start.x, rawDy = e.clientY - start.y;
      const dt = Math.max(1, Date.now() - start.t0);
      const canSwipeParty = start.rightZone && !partyOpenRef.current && Boolean(partyBadgeRef.current || reqPartyCodeRef.current);
      const velocitySwipeLeft = !canceled && !dragged && !boosted && !partySwiped && canSwipeParty &&
        rawDx <= -18 && Math.abs(rawDx) > Math.abs(rawDy) * 1.25 &&
        (rawDx <= -42 || Math.abs(rawDx) / dt > 0.25);
      const wasGesture = dragged || boosted || partySwiped, info = start;
      start = null; boosted = false; dragged = false; horizLocked = false; partySwiped = false;
      if (canceled) return;
      if (velocitySwipeLeft) {
        markDidGesture(320);
        setPartyOpen(true);
        return;
      }
      if (wasGesture) { markDidGesture(280); return; }
      markDidGesture(320);
      if (dismissOpenPlayerOverlays(true)) {
        lastTap = { at: 0, x: 0 };
        return;
      }
      if (autoplayMutedRef.current) applyVolume(volumeRef.current > 0 ? volumeRef.current : 1, true);
      const now = Date.now(), frac = info.rW > 0 ? (e.clientX - info.rL) / info.rW : 0.5;
      if (!liveRef.current && now - lastTap.at < 280 && Math.abs(e.clientX - lastTap.x) < 90 && (frac < 0.4 || frac > 0.6)) {
        lastTap = { at: 0, x: 0 };
        const delta = frac < 0.4 ? -10 : 10;
        if (nativeActiveRef.current || v) {
          mediaSeek(resolveCurrentPosSec(nativeActiveRef.current, lastTimeRef.current, v) + delta);
          showHud(delta > 0 ? '+10s' : '-10s');
        }
        return;
      }
      lastTap = { at: now, x: e.clientX };
      if (controlsVisibleRef.current) setControlsVisible(false);
      else bumpControlsRef.current();
    };
    const onUp = (e: PointerEvent) => finish(e, false), onCancel = (e: PointerEvent) => finish(e, true);
    const onTouchMove = (e: TouchEvent) => {
      const inMenu = Boolean((e.target as HTMLElement | null)?.closest('.p-menu, .p-episodes, .p-seek, input, select, textarea'));
      if (!inMenu && (e.touches.length >= 2 || (e.touches.length === 1 && start))) e.preventDefault();
    };
    shell.addEventListener('pointerdown', down); shell.addEventListener('pointermove', move);
    shell.addEventListener('pointerup', onUp); shell.addEventListener('pointercancel', onCancel);
    shell.addEventListener('touchmove', onTouchMove, { passive: false });
    return () => {
      window.clearTimeout(holdTimer); window.clearTimeout(gestureClearTimer);
      if (gestureRafId) { window.cancelAnimationFrame(gestureRafId); gestureRafId = 0; }
      shell.removeEventListener('pointerdown', down); shell.removeEventListener('pointermove', move);
      shell.removeEventListener('pointerup', onUp); shell.removeEventListener('pointercancel', onCancel);
      shell.removeEventListener('touchmove', onTouchMove);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const pickTrack = (index: number): void => {
    const v = videoRef.current;
    if (!v) return;
    for (let i = 0; i < v.textTracks.length; i++) v.textTracks[i].mode = i === index ? 'hidden' : 'disabled';
    setCues([]); setActiveSubKey(''); setSelectedSiteTrackIdx(index);
    const tr = index >= 0 ? v.textTracks[index] : undefined;
    setCueSource(tr?.label || tr?.language || (index >= 0 ? `Track ${index + 1}` : ''));
    if (tr) saveSavedSubPref(req, { ...(tr.language ? { lang: tr.language } : {}), ...(tr.label ? { label: tr.label } : {}) });
    setMenu('none');
  };

  const loadSiteSubtitle = async (sub: SiteSubtitle, slot: 'primary' | 'secondary' = 'primary'): Promise<void> => {
    try {
      applyVttCues(await api.subs.proxyVtt(sub.url, req.headers), `site:${sub.url}`, `${sub.label} (site)`, sub.label, 'ok', slot === 'primary', slot);
      if (slot === 'primary') saveSavedSubPref(req, { ...(sub.lang ? { lang: sub.lang } : {}), ...(sub.label ? { label: sub.label } : {}) });
    } catch (err) { toast((err as Error).message, 'error'); }
  };

  const loadExternal = async (id: string, title: string, slot: 'primary' | 'secondary' = 'primary', lang?: string): Promise<void> => {
    try {
      applyVttCues(await api.subs.vtt(id, { season: req.season, episode: req.episode, lang }), `ext:${id}`, title, title, 'ok', slot === 'primary', slot);
      if (slot === 'primary') saveSavedSubPref(req, { ...(lang ? { lang } : {}), ...(title ? { label: title } : {}) });
    } catch (err) { toast((err as Error).message, 'error'); }
  };

  const switchServer = (s: { k: string; label: string; kind: string }, keepMenu = false): void => {
    if (!req.siteSession) {
      const bridge = desktopBridge();
      if (bridge?.chooseServer) {
        ui.set({ pendingSiteSwitch: true });
        if (!keepMenu) setMenu('none');
        bridge.chooseServer(s);
        toast(`${t('pl.switching')} ${s.label}…`, 'info');
      } else toast(t('pl.needBrowser'), 'info');
      return;
    }
    setPendingSwitch('hls');
    if (!keepMenu) setMenu('none');
    toast(`${t('pl.switching')} ${s.label}…`, 'info');
    void api.site.choose(req.siteSession, s.k, s.label, s.kind).catch(() => undefined);
  };

  const toggleFullscreen = (): void => {
    const res = runFullscreenToggle({
      isTvClassic,
      isFs,
      lastToggleAt: lastFsToggleAtRef.current,
      desktop: desktopBridge(),
      android: nativeAndroidBridge(),
      iosAvActive: iosAvActiveRef.current,
      ios: iosNativeBridge(),
      shellEl: shellRef.current as (HTMLDivElement & { webkitRequestFullscreen?: () => Promise<void> | void }) | null,
      videoEl: videoRef.current as (HTMLVideoElement & { webkitEnterFullscreen?: () => void }) | null,
      setIsFs,
      onEnterNativeFs: () => { bumpControlsRef.current(); setControlsVisible(true); }
    });
    if (res.handled) lastFsToggleAtRef.current = res.toggledAt;
  };

  const markInternalPipExit = (): void => {
    internalPipExitRef.current = true;
    window.clearTimeout(internalPipExitTimerRef.current);
    internalPipExitTimerRef.current = window.setTimeout(() => {
      internalPipExitRef.current = false;
    }, 1200);
  };

  const pauseOnExternalPipDismiss = (): void => {
    const v = videoRef.current;
    const isPlayingNow = playingRef.current || Boolean(!nativeActiveRef.current && v && !v.paused);
    if (!isPlayingNow) return;
    mediaPause();
    playingRef.current = false;
    setPlaying(false);
  };

  const togglePip = useCallback(async (): Promise<void> => {
    if (isTvClassic) return;
    const ios = iosNativeBridge();
    if (iosAvActiveRef.current && ios) {
      if (inPipRef.current && ios.avStopPiP) {
        markInternalPipExit();
        ios.avStopPiP();
        return;
      }
      if (ios.avStartPiP) {
        ios.avStartPiP();
        return;
      }
    }
    const v = videoRef.current as (HTMLVideoElement & {
      disablePictureInPicture?: boolean; webkitSupportsPresentationMode?: (m: string) => boolean;
      webkitSetPresentationMode?: (m: string) => void; webkitPresentationMode?: string;
    }) | null;
    if (!v) return;
    const android = nativeAndroidBridge();
    if (android?.enterPictureInPicture) {
      let entered = false;
      const pipW = Math.round((exoActiveRef.current && statsRef.current?.w ? statsRef.current.w : v.videoWidth) || 16);
      const pipH = Math.round((exoActiveRef.current && statsRef.current?.h ? statsRef.current.h : v.videoHeight) || 9);
      try { entered = Boolean(android.enterPictureInPicture(pipW, pipH)); }
      catch { try { entered = Boolean(android.enterPictureInPicture()); } catch { entered = false; } }
      if (entered) return;
    }
    if (document.pictureInPictureElement) {
      markInternalPipExit();
      try { await document.exitPictureInPicture(); }
      catch { internalPipExitRef.current = false; }
      return;
    }
    if (typeof v.requestPictureInPicture === 'function') {
      try { v.disablePictureInPicture = false; await v.requestPictureInPicture(); return; } catch { /* fallback */ }
    }
    if (v.webkitSupportsPresentationMode?.('picture-in-picture')) {
      const exiting = v.webkitPresentationMode === 'picture-in-picture';
      if (exiting) markInternalPipExit();
      v.webkitSetPresentationMode?.(exiting ? 'inline' : 'picture-in-picture');
      return;
    }
    toast(`${t('player.pip')} is not available here`, 'info');
  }, []);
  togglePipRef.current = togglePip;

  useEffect(() => {
    const v = videoRef.current as (HTMLVideoElement & { webkitPresentationMode?: string }) | null;
    let webkitWasPip = v?.webkitPresentationMode === 'picture-in-picture';
    const consumeInternalPipExit = (): boolean => {
      const wasInternal = internalPipExitRef.current;
      internalPipExitRef.current = false;
      window.clearTimeout(internalPipExitTimerRef.current);
      return wasInternal;
    };
    const isHiddenOrUnfocused = (): boolean =>
      Boolean(document.hidden || (typeof document.hasFocus === 'function' && !document.hasFocus()));

    const onEnter = (): void => {
      consumeInternalPipExit();
      setInPip(true);
    };
    const onLeave = (): void => {
      setInPip(false);
      const wasInternal = consumeInternalPipExit();
      if (!wasInternal && isHiddenOrUnfocused()) pauseOnExternalPipDismiss();
    };
    const onWebkitMode = (): void => {
      if (!v) return;
      const nowPip = v.webkitPresentationMode === 'picture-in-picture';
      setInPip(nowPip);
      if (webkitWasPip && !nowPip) {
        const wasInternal = consumeInternalPipExit();
        if (!wasInternal && isHiddenOrUnfocused()) pauseOnExternalPipDismiss();
      }
      webkitWasPip = nowPip;
    };
    const onNativePip = (ev: Event): void => {
      const detail = (ev as CustomEvent<boolean | { active?: boolean; pipActive?: boolean; dismissed?: boolean }>).detail;
      const isObj = detail !== null && typeof detail === 'object';
      const on = isObj ? Boolean(detail.active ?? detail.pipActive) : Boolean(detail);
      const explicitDismiss = isObj && Boolean(detail.dismissed);
      setNativePip(on);
      setInPip(on);
      if (on) {
        consumeInternalPipExit();
        setMenu('none');
        setEpisodesOpen(false);
        setPartyOpen(false);
        setEpgOpen(false);
        setShortcutsOpen(false);
        setControlsVisible(false);
      } else {
        const wasInternal = consumeInternalPipExit();
        if (explicitDismiss || (!wasInternal && isHiddenOrUnfocused())) pauseOnExternalPipDismiss();
      }
    };
    const onPipDismissed = (): void => {
      consumeInternalPipExit();
      setNativePip(false);
      setInPip(false);
      pauseOnExternalPipDismiss();
    };
    v?.addEventListener('enterpictureinpicture', onEnter);
    v?.addEventListener('leavepictureinpicture', onLeave);
    v?.addEventListener('webkitpresentationmodechanged', onWebkitMode);
    window.addEventListener('easyplay:pip', onNativePip);
    window.addEventListener('easyplay:pip-dismissed', onPipDismissed);
    return () => {
      window.clearTimeout(internalPipExitTimerRef.current);
      v?.removeEventListener('enterpictureinpicture', onEnter);
      v?.removeEventListener('leavepictureinpicture', onLeave);
      v?.removeEventListener('webkitpresentationmodechanged', onWebkitMode);
      window.removeEventListener('easyplay:pip', onNativePip);
      window.removeEventListener('easyplay:pip-dismissed', onPipDismissed);
      const pipDoc = document as Document & { pictureInPictureElement?: Element | null; exitPictureInPicture?: () => Promise<void> };
      const pipVideo = v as (HTMLVideoElement & { webkitPresentationMode?: string; webkitSetPresentationMode?: (m: string) => void }) | null;
      if (!isTvClassic && iosAvActiveRef.current && inPipRef.current) {
        markInternalPipExit();
        try { iosNativeBridge()?.avStopPiP?.(); } catch { /* ignore */ }
      } else if (pipDoc.pictureInPictureElement === v && typeof pipDoc.exitPictureInPicture === 'function') {
        markInternalPipExit();
        void pipDoc.exitPictureInPicture().catch(() => undefined);
      } else if (pipVideo && pipVideo.webkitPresentationMode === 'picture-in-picture' && typeof pipVideo.webkitSetPresentationMode === 'function') {
        markInternalPipExit();
        try { pipVideo.webkitSetPresentationMode('inline'); } catch { /* ignore */ }
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const cl = document.documentElement.classList;
    cl.add('is-player-active');
    return () => {
      cl.remove('is-player-active', 'is-native-pip', 'is-party-open');
    };
  }, []);

  useEffect(() => {
    const pipOn = Boolean(nativePip || inPip);
    const cl = document.documentElement.classList;
    cl.toggle('is-native-pip', pipOn);
    cl.toggle('is-party-open', Boolean(partyOpen && !pipOn));
  }, [nativePip, inPip, partyOpen]);

  /* Media Session API */
  const syncMediaSessionPosition = (): void => {
    try {
      const ms = (navigator as Navigator & { mediaSession?: { setPositionState?: (s?: { duration?: number; playbackRate?: number; position?: number }) => void } }).mediaSession;
      const v = videoRef.current;
      if (!ms || typeof ms.setPositionState !== 'function' || liveRef.current || !v || !isFinite(v.duration) || v.duration <= 0 || !isFinite(v.currentTime) || v.currentTime < 0) return;
      ms.setPositionState({ duration: v.duration, playbackRate: isFinite(v.playbackRate) && v.playbackRate > 0 ? v.playbackRate : 1, position: Math.min(v.currentTime, v.duration) });
    } catch { /* unsupported */ }
  };

  useEffect(() => {
    const ms = (navigator as Navigator & {
      mediaSession?: {
        metadata: MediaMetadata | null; playbackState?: 'none' | 'paused' | 'playing';
        setActionHandler?: (a: string, cb: ((d?: { seekOffset?: number; seekTime?: number; fastSeek?: boolean }) => void) | null) => void;
        setPositionState?: (s?: { duration?: number; playbackRate?: number; position?: number }) => void;
      };
    }).mediaSession;
    if (!ms) return;
    const { title, artist, artwork } = formatNowPlayingMeta(req, live);
    try {
      if (typeof MediaMetadata === 'function') ms.metadata = new MediaMetadata({ title, artist, album: 'easyPLAY', ...(artwork.length ? { artwork } : {}) });
    } catch { /* ignore */ }
    const setH = (a: string, fn: ((d?: { seekOffset?: number; seekTime?: number; fastSeek?: boolean }) => void) | null): void => {
      try { ms.setActionHandler?.(a, fn); } catch { /* unsupported */ }
    };
    const safeOffset = (d?: { seekOffset?: number }) => (typeof d?.seekOffset === 'number' && Number.isFinite(d.seekOffset) && d.seekOffset > 0 ? d.seekOffset : 10);
    setH('play', () => { mediaPlay(); syncMediaSessionPosition(); });
    setH('pause', () => { mediaPause(); syncMediaSessionPosition(); });
    setH('seekbackward', (d) => {
      if (liveRef.current) return;
      const cur = exoActiveRef.current || iosAvActiveRef.current ? lastTimeRef.current : (videoRef.current?.currentTime ?? lastTimeRef.current);
      mediaSeek(Math.max(0, cur - safeOffset(d)));
      syncMediaSessionPosition();
    });
    setH('seekforward', (d) => {
      if (liveRef.current) return;
      const cur = exoActiveRef.current || iosAvActiveRef.current ? lastTimeRef.current : (videoRef.current?.currentTime ?? lastTimeRef.current);
      mediaSeek(cur + safeOffset(d));
      syncMediaSessionPosition();
    });
    setH('seekto', (d) => {
      if (liveRef.current || typeof d?.seekTime !== 'number' || !isFinite(d.seekTime)) return;
      if (exoActiveRef.current || iosAvActiveRef.current) {
        mediaSeek(d.seekTime);
        syncMediaSessionPosition();
        return;
      }
      const v = videoRef.current;
      if (!v) return;
      const target = clamp(d.seekTime, 0, isFinite(v.duration) && v.duration > 0 ? v.duration : d.seekTime);
      if (d.fastSeek && typeof v.fastSeek === 'function') { try { v.fastSeek(target); } catch { v.currentTime = target; } } else v.currentTime = target;
      syncMediaSessionPosition();
    });
    setH('previoustrack', () => centerPrevRef.current());
    setH('nexttrack', () => centerNextRef.current());
    setH('stop', () => { mediaPause(); onCloseRef.current(); });
    setH('enterpictureinpicture', () => { if (autoPipRef.current) void togglePipRef.current(); });
    return () => {
      for (const a of ['play', 'pause', 'seekbackward', 'seekforward', 'seekto', 'previoustrack', 'nexttrack', 'stop', 'enterpictureinpicture']) setH(a, null);
      try { ms.playbackState = 'none'; } catch { /* ignore */ }
      try { ms.metadata = null; } catch { /* ignore */ }
      try { ms.setPositionState?.(); } catch { /* ignore */ }
    };
  }, [req.title, req.name, req.site, req.poster, req.backdrop, req.season, req.episode, live, onClose]);

  useEffect(() => {
    try {
      const ms = (navigator as Navigator & { mediaSession?: { playbackState?: 'none' | 'paused' | 'playing' } }).mediaSession;
      if (ms) ms.playbackState = playing ? 'playing' : 'paused';
    } catch { /* ignore */ }
    syncMediaSessionPosition();
  }, [playing, duration, speed, live]);

  /* Screen wake lock + Tizen screenSaver + Electron powerSaveBlocker + Android Now Playing */
  useEffect(() => {
    let cancelled = false;
    type WLSentinel = { release(): Promise<void>; addEventListener?: (t: string, cb: () => void) => void };
    let sentinel: WLSentinel | null = null;
    const { title: nowTitle, subtitle, artist } = formatNowPlayingMeta(req, live);
    const nowSub = subtitle || artist;
    const setSaver = (mode: 0 | 1): void => {
      try { tvNativeBridge().preventScreensaver(mode === 1); } catch { /* ignore */ }
    };
    const notifyNative = (active: boolean): void => {
      try {
        const desk = desktopBridge();
        const epDesk = (window as unknown as { easyplayDesktop?: { setPlaybackActive?: (a: boolean) => void; setDiscordPresence?: (p: unknown) => Promise<boolean> } }).easyplayDesktop;
        (desk ?? epDesk)?.setPlaybackActive?.(active);
        const setRpc = desk?.setDiscordPresence ?? epDesk?.setDiscordPresence;
        if (setRpc) {
          if (active) {
            const nowMs = Date.now();
            const curSec = lastTimeRef.current || 0;
            const durSec = lastDurRef.current || 0;
            void setRpc({
              title: nowTitle,
              subtitle: nowSub,
              playing: true,
              startMs: nowMs - Math.round(curSec * 1000),
              endMs: !live && durSec > curSec ? nowMs + Math.round((durSec - curSec) * 1000) : undefined
            }).catch(() => undefined);
          } else {
            void setRpc(null).catch(() => undefined);
          }
        }
      } catch { /* non-desktop */ }
      try { nativeAndroidBridge()?.setNowPlaying?.(nowTitle, nowSub, active); } catch { /* non-native */ }
      try { iosNativeBridge()?.setNowPlaying?.(JSON.stringify({ title: nowTitle, subtitle: nowSub, playing: active, time: lastTimeRef.current, duration: lastDurRef.current })); } catch { /* non-iOS */ }
    };
    const acquire = async (): Promise<void> => {
      if (!playing || cancelled) return;
      setSaver(1); notifyNative(true);
      nativeAndroidBridge()?.setKeepScreenOn?.(true);
      nativeAndroidBridge()?.setPlaybackActive?.(true, autoPipRef.current);
      try {
        const wl = (navigator as unknown as { wakeLock?: { request(k: 'screen'): Promise<WLSentinel> } }).wakeLock;
        if (wl && !sentinel) {
          const s = await wl.request('screen');
          if (cancelled || !playing) { void s.release().catch(() => undefined); return; }
          sentinel = s;
          s.addEventListener?.('release', () => { if (sentinel === s) sentinel = null; });
        }
      } catch { /* Wake Lock unavailable */ }
    };
    const release = (isUnmount = false): void => {
      setSaver(0); notifyNative(false);
      nativeAndroidBridge()?.setKeepScreenOn?.(false);
      // Preserve autoPipRef.current across brief pause/buffering so resuming never loses auto-PiP;
      // skip dropping playbackActive during transient buffering stalls.
      if (isUnmount || !bufferingRef.current) {
        nativeAndroidBridge()?.setPlaybackActive?.(false, autoPipRef.current);
      }
      const cur = sentinel; sentinel = null;
      if (cur) void cur.release().catch(() => undefined);
    };
    const onVis = (): void => { if (document.visibilityState === 'visible' && playing) void acquire(); };
    if (playing) { void acquire(); document.addEventListener('visibilitychange', onVis); } else release(false);
    return () => { cancelled = true; document.removeEventListener('visibilitychange', onVis); release(true); };
  }, [playing, req.name, req.title, req.site, req.season, req.episode, live]);

  /* Video element handlers */
  const punch = (action: 'start' | 'pause' | 'stop'): void => {
    const v = videoRef.current;
    if ((!v && !exoActiveRef.current && !iosAvActiveRef.current) || !req.imdb) return;
    void api.tracking.punchplayScrobble({
      action, imdb: req.imdb, title: req.title, type: req.episode ? 'series' : 'movie',
      season: req.season, episode: req.episode,
      position: Math.round((lastTimeRef.current || v?.currentTime || 0) * 1000),
      duration: Math.round((lastDurRef.current || v?.duration || 0) * 1000), session: sessionRef.current
    }).catch(() => undefined);
  };
  punchRef.current = punch;

  const activePart = skipParts.find((p) => ['intro', 'recap', 'credits'].includes(p.kind) && time >= p.start && time < (p.end < 0 ? duration : p.end));
  const skipTarget = activePart ? (activePart.end < 0 || activePart.end <= time ? 0 : activePart.end) : 0;

  sleepModeRef.current = sleepMode;

  useEffect(() => {
    skippedSegmentsRef.current.clear();
  }, [req.url]);

  useEffect(() => {
    if (sleepMode !== 'timer') return;
    const tick = (): void => {
      const left = Math.max(0, Math.ceil((sleepTargetMsRef.current - Date.now()) / 1000));
      if (left <= 0) {
        sleepTargetMsRef.current = 0;
        persistedSleep = { mode: 'off', targetMs: 0, presetMin: 0 };
        setSleepRemainingSec(0);
        setSleepPresetMin(0);
        setSleepMode('off');
        mediaPause();
        bumpControlsRef.current();
        setControlsVisible(true);
        toast('Sleep timer — playback paused', 'info');
      } else {
        setSleepRemainingSec(left);
      }
    };
    const tmr = window.setInterval(tick, 1000);
    return () => window.clearInterval(tmr);
  }, [sleepMode]);

  const effectiveAutoSkip = autoSkipIntro || (introAutoskip && lsGet('easyplay.autoSkipIntro') !== '0');

  useEffect(() => {
    if (live) return;
    if (!effectiveAutoSkip) return;
    if (!exoActiveRef.current && !iosAvActiveRef.current && !videoRef.current) return;
    if (activePart && (activePart.kind === 'intro' || activePart.kind === 'recap') && skipTarget > 0) {
      const segKey = `${activePart.kind}:${Math.round(activePart.start)}:${Math.round(activePart.end)}`;
      if (!skippedSegmentsRef.current.has(segKey)) {
        skippedSegmentsRef.current.add(segKey);
        mediaSeek(skipTarget);
        toast(`Auto-skipped ${activePart.kind}`, 'info');
      }
      return;
    }
    if (intro && time >= intro.start && time < intro.end) {
      const segKey = `intro:${Math.round(intro.start)}:${Math.round(intro.end)}`;
      if (!skippedSegmentsRef.current.has(segKey)) {
        skippedSegmentsRef.current.add(segKey);
        mediaSeek(intro.end);
        toast('Auto-skipped intro', 'info');
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [effectiveAutoSkip, live, activePart, skipTarget, intro, time]);

  const toggleAutoSkipIntro = (): void => {
    const next = !effectiveAutoSkip;
    setAutoSkipIntro(next);
    setIntroAutoskip(next);
    lsSet('easyplay.autoSkipIntro', next ? '1' : '0');
    void api.settings.save({ introAutoskip: next }).catch(() => undefined);
    toast(next ? 'Auto-skip intro: On' : 'Auto-skip intro: Off', 'info');
  };

  const applySubTiming = (nextRaw: number): void => {
    const rounded = +clamp(nextRaw, -90, 90).toFixed(1);
    const nextVal = Math.abs(rounded) < 0.05 ? 0 : rounded;
    const nextStyle = { ...subStyleRef.current, timing: nextVal };
    subStyleRef.current = nextStyle;
    subTimingRef.current = nextVal;
    setSubStyle(nextStyle);
    lsSet(SUB_STYLE_KEY, JSON.stringify(nextStyle));
    if (activeSubKeyRef.current) saveRememberedSubTiming(subVideoKeys(req), activeSubKeyRef.current, nextVal);
    const curTime = exoActiveRef.current || iosAvActiveRef.current ? lastTimeRef.current : (videoRef.current?.currentTime ?? lastTimeRef.current);
    const v = videoRef.current;
    if (cuesRef.current.length) setSubText(findCueBinary(cuesRef.current, curTime - nextVal));
    else if (v) setSubText(activeSubText(v, curTime, nextVal));
  };

  const applySecSubTiming = (nextRaw: number): void => {
    const rounded = +clamp(nextRaw, -90, 90).toFixed(1);
    const nextVal = Math.abs(rounded) < 0.05 ? 0 : rounded;
    secSubTimingRef.current = nextVal;
    setSecSubTiming(nextVal);
    if (secActiveSubKey) saveRememberedSubTiming(subVideoKeys(req), `sec:${secActiveSubKey}`, nextVal);
    const curTime = exoActiveRef.current || iosAvActiveRef.current ? lastTimeRef.current : (videoRef.current?.currentTime ?? lastTimeRef.current);
    if (secCuesRef.current.length) setSecSubText(findCueBinary(secCuesRef.current, curTime - nextVal));
  };

  const setSleepMinutes = (mins: number): void => {
    const targetMs = Date.now() + mins * 60 * 1000;
    sleepTargetMsRef.current = targetMs;
    persistedSleep = { mode: 'timer', targetMs, presetMin: mins };
    setSleepPresetMin(mins);
    setSleepRemainingSec(mins * 60);
    setSleepMode('timer');
    setMenu('none');
    toast(`Sleep timer set for ${mins} min`, 'info');
  };

  const setSleepEndOfEpisode = (): void => {
    sleepTargetMsRef.current = 0;
    persistedSleep = { mode: 'end', targetMs: 0, presetMin: 0 };
    setSleepPresetMin(0);
    setSleepRemainingSec(0);
    setSleepMode('end');
    setMenu('none');
    toast('Sleep timer set for end of episode', 'info');
  };

  const clearSleepTimer = (): void => {
    sleepTargetMsRef.current = 0;
    persistedSleep = { mode: 'off', targetMs: 0, presetMin: 0 };
    setSleepPresetMin(0);
    setSleepRemainingSec(0);
    setSleepMode('off');
    setMenu('none');
    toast('Sleep timer off', 'info');
  };

  const onTimeUpdate = (): void => {
    const v = videoRef.current!;
    const nowMs = Date.now();
    if (controlsVisibleRef.current || nowMs - lastUiTimeRef.current >= 950) {
      lastUiTimeRef.current = nowMs;
      setTime(v.currentTime);
    }
    if (v.currentTime > 0 && !v.paused && (videoRef.current?.videoWidth || 0) > 0) {
      setReady((r) => (r ? r : true));
    } else if (!live && v.currentTime > 2.5 && !v.paused && (v.videoWidth === 0 && v.videoHeight === 0)
      && !/\.(?:mp3|aac|flac|ogg|m4a|wav|opus)(?:$|[?#])/i.test(url) && !errorRef.current) {
      // Audio plays with zero decoded video frames -> fail over to compatible mirror instead of permanent black screen
      void handleFatalPlaybackErrorRef.current(undefined, 'Video decoder produced no frames', 'decode');
    }
    lastTimeRef.current = v.currentTime; lastDurRef.current = v.duration || 0;
    if (nowMs - lastMsPosUpdateRef.current >= 1000) { lastMsPosUpdateRef.current = nowMs; syncMediaSessionPosition(); }
    const line = activeSubText(v, v.currentTime);
    setSubText((cur) => (cur === line ? cur : line));
    if (secCuesRef.current.length) {
      const secLine = findCueBinary(secCuesRef.current, v.currentTime - secSubTimingRef.current);
      setSecSubText((cur) => (cur === secLine ? cur : secLine));
    }
    if (loopARef.current !== null && loopBRef.current !== null && loopBRef.current > loopARef.current && v.currentTime >= loopBRef.current) {
      v.currentTime = loopARef.current;
    }
    if (!live && !trackedRef.current && v.duration > 0 && (req.imdb || req.tmdb) && v.currentTime / v.duration >= 0.8) {
      trackedRef.current = true;
      void api.tracking.mark({
        imdb: req.imdb, type: req.episode ? 'series' : 'movie', season: req.season, episode: req.episode,
        anime: req.anime, progress: Math.round((v.currentTime / v.duration) * 100)
      }).then(() => toast(t('pl.marked'), 'ok')).catch(() => undefined);
    }
  };

  const syncToAudio = async (): Promise<void> => {
    const v = videoRef.current;
    const list: Cue[] = cuesRef.current.length ? cuesRef.current : (() => {
      const out: Cue[] = [];
      if (v) for (let i = 0; i < v.textTracks.length; i++) {
        const tr = v.textTracks[i];
        if (tr.mode !== 'disabled' && tr.cues) for (let j = 0; j < tr.cues.length; j++) {
          const c = tr.cues[j] as VTTCue;
          out.push({ start: c.startTime, end: c.endTime, text: String(c.text ?? '') });
        }
      }
      return out;
    })();
    if (!list.length) { toast(t('pl.pickSub'), 'info'); return; }
    const capturedUrl = req.url;
    const capturedSubKey = activeSubKeyRef.current;
    const capturedTrackIdx = selectedSiteTrackIdxRef.current;
    const seq = ++syncSeqRef.current;
    setMenu('none'); setSyncingBanner(true);
    try {
      const res = await api.subs.sync(capturedUrl, req.headers, list.map((c) => ({ start: c.start, end: c.end })));
      if (!mountedRef.current || seq !== syncSeqRef.current) return;
      if (reqUrlRef.current !== capturedUrl || activeSubKeyRef.current !== capturedSubKey || selectedSiteTrackIdxRef.current !== capturedTrackIdx) {
        return;
      }
      const typedRes = res as { offset?: number; score?: number; driftRatio?: number };
      if (!Number.isFinite(typedRes.score) || !Number.isFinite(typedRes.offset) || (typedRes.score as number) < 0.05) {
        toast(t('pl.syncFail'), 'error'); return;
      }
      const driftRatio = typeof typedRes.driftRatio === 'number' && isFinite(typedRes.driftRatio) && typedRes.driftRatio > 0.5 && typedRes.driftRatio < 2.0 ? typedRes.driftRatio : 1;
      if (Math.abs(driftRatio - 1) > 1e-4) {
        if (cuesRef.current.length) {
          const scaled = cuesRef.current.map((c) => ({ ...c, start: c.start * driftRatio, end: c.end * driftRatio }));
          cuesRef.current = scaled;
          setCues(scaled);
        } else if (v) {
          for (let i = 0; i < v.textTracks.length; i++) {
            const tr = v.textTracks[i];
            if (tr.mode !== 'disabled' && tr.cues) {
              for (let j = 0; j < tr.cues.length; j++) {
                const c = tr.cues[j] as VTTCue;
                c.startTime = c.startTime * driftRatio;
                c.endTime = c.endTime * driftRatio;
              }
            }
          }
        }
      }
      const absOffset = +clamp(typedRes.offset as number, -90, 90).toFixed(1);
      applySubTiming(absOffset);
      const curTime = exoActiveRef.current || iosAvActiveRef.current ? lastTimeRef.current : (videoRef.current?.currentTime ?? lastTimeRef.current);
      const updatedLine = cuesRef.current.length
        ? findCueBinary(cuesRef.current, curTime - subTimingRef.current)
        : (videoRef.current ? activeSubText(videoRef.current, curTime, subTimingRef.current) : '');
      setSubText(updatedLine);
      toast(`${t('pl.synced')} (${absOffset > 0 ? '+' : ''}${absOffset}s)`, 'ok');
    } catch (err) {
      if (mountedRef.current && seq === syncSeqRef.current && reqUrlRef.current === capturedUrl) {
        toast((err as Error).message, 'error');
      }
    } finally {
      if (mountedRef.current && seq === syncSeqRef.current) setSyncingBanner(false);
    }
  };

  const searchSubs = async (): Promise<void> => {
    setSubSearchBusy(true);
    setSubSearched(false);
    try {
      const label: Record<string, string> = { subdl: 'SubDL · ', thesubtitledb: 'TheSubtitleDB · ', subsource: 'Subsource · ', addon: 'Addon · ', wyzie: 'Wyzie · ', opensubtitles: 'OpenSubtitles · ', stremio: 'Addon · ' };
      const q = subSearch.trim() || req.name || req.raceContext?.title || cleanSubtitleQuery(req.title);
      const prefLang = lsGet('easyplay.subLang') || undefined;
      const results = await api.subs.search(q, req.season, req.episode, req.imdb, prefLang, req.tmdb);
      setSubResults(results.map((r) => ({ id: r.id, title: `${label[r.provider] ?? ''}${r.title}`, language: r.language })));
      setSubSearched(true);
      if (!results.length) toast('No subtitles found — try another title or upload a file', 'info');
    } catch (err) { toast((err as Error).message, 'error'); }
    finally { setSubSearchBusy(false); }
  };

  const onUploadSubtitle = async (file: File, slot: 'primary' | 'secondary' = 'primary'): Promise<void> => {
    try {
      const buf = new Uint8Array(await file.arrayBuffer());
      const text = decodeSubtitleBytes(buf, lsGet('easyplay.subLang') || undefined);
      const vtt = normalizeAndConvertSubtitleToVtt(text);
      applyVttCues(vtt, `upload:${file.name}`, file.name, file.name, 'ok', slot === 'primary', slot);
    } catch (err) {
      toast((err as Error).message || 'Could not load subtitle file', 'error');
    }
  };

  const persistBarPins = (next: PlayerBarControlId[]): void => {
    const saved = savePlayerBarPinsLocal(next);
    setBarPins(saved);
    void api.settings.save({ playerBarPins: saved }).catch(() => undefined);
  };
  const onToggleBarPin = (id: PlayerBarControlId): void => persistBarPins(togglePlayerBarPin(barPins, id));
  const onMoveBarPin = (id: PlayerBarControlId, delta: -1 | 1): void => persistBarPins(reorderPlayerBarPin(barPins, id, delta));
  const onResetBarPins = (): void => {
    persistBarPins(resetPlayerBarPins());
    toast('Player bar controls reset to defaults', 'info');
  };

  const onSelectQuality = (idx: number): void => {
    if (!isTvClassic && dispatchNativeQuality(exoActive, iosAvActive, maxQualityCap(), idx)) {
      setLevelIdx(idx);
      setMenu('none');
      return;
    }
    if (hlsRef.current) {
      hlsRef.current.currentLevel = idx;
      setLevelIdx(idx);
      setMenu('none');
      return;
    }
    if (dashRef.current) {
      dashRef.current.updateSettings?.({ streaming: { abr: { autoSwitchBitrate: { video: idx < 0 } } } });
      if (idx >= 0) dashRef.current.setQualityFor?.('video', idx, true);
      setLevelIdx(idx);
      setTrackTick((x) => x + 1);
      setMenu('none');
      return;
    }
    setLevelIdx(idx);
    setMenu('none');
  };

  const onSelectAudio = (tr: { id: number; name: string; lang?: string }): void => {
    if (!isTvClassic && exoActive) nativeAndroidBridge()?.exoSetAudioTrack?.(tr.id);
    else if (!isTvClassic && iosAvActive) iosNativeBridge()?.avSetAudioTrack?.(tr.id);
    else if (hlsRef.current) hlsRef.current.audioTrack = tr.id;
    else if (dashRef.current) {
      const tracks = dashRef.current.getTracksFor?.('audio') ?? [];
      const target = tracks[tr.id];
      if (target) dashRef.current.setCurrentTrack?.(target);
    }
    manualAudioSelectedRef.current = true;
    const pref = tr.lang || tr.name;
    prefAudioLangRef.current = pref;
    setAudioIdx(tr.id);
    lsSet('easyplay.audioLang', pref);
    saveTitleAudioLang(req, pref);
    setMenu('none');
  };

  const promptRemotePlayback = async (): Promise<void> => {
    const v = videoRef.current as (HTMLVideoElement & { remote?: { prompt?: () => Promise<void> } }) | null;
    if (!v?.remote?.prompt) {
      toast('Browser cast is not available here — try scanning LAN or AirPlay', 'info');
      return;
    }
    try {
      await v.remote.prompt();
      setMenu('none');
    } catch (err) {
      const name = (err as { name?: string })?.name || '';
      if (name === 'AbortError' || name === 'NotAllowedError') return;
      toast('No browser cast devices found on your network', 'info');
    }
  };

  const refreshCast = async (): Promise<void> => {
    setCastScanning(true);
    try {
      const list = await api.cast.devices();
      setCastDevices(list);
      if (!list.length) toast('No Chromecast / DLNA devices found on your Wi-Fi network', 'info');
    } catch (err) { toast((err as Error).message, 'error'); }
    finally { setCastScanning(false); }
  };

  const castTo = async (id: string): Promise<void> => {
    const dev = castDevices.find((d) => d.id === id);
    if (!dev) return;
    try {
      const res = await api.cast.play(dev, playUrl({ ...req, forceProxy: true }).url, req.title, req.type ?? 'unknown');
      toast(res.ok ? `${t('pl.casting')} ${dev.name}` : (res.error ?? t('pl.castFail')), res.ok ? 'ok' : 'error');
    } catch (err) { toast((err as Error).message, 'error'); }
  };

  const startDownload = async (): Promise<void> => {
    if (isTvClassic) return;
    try {
      await api.downloads.add(
        req.url,
        req.title,
        req.type === 'hls' ? 'hls' : req.type === 'dash' ? 'dash' : 'file',
        { headers: req.headers }
      );
      toast(t('pl.dlStarted'), 'ok'); setMenu('none');
    } catch (err) { toast((err as Error).message, 'error'); }
  };

  const openInExternal = async (target: { desktopId?: string; androidPkg?: string; scheme?: 'vlc' | 'infuse' | 'outplayer' | 'iina' | 'copy'; label: string }): Promise<void> => {
    if (isTvClassic) return;
    await launchExternalPlayer(req, target, playUrl, mediaPause, toast, () => setMenu('none'));
  };

  const playSeriesEpisode = async (targetSeason: number, targetEp: number): Promise<void> => {
    if (switchingEp) return;
    if (!req.imdb && !req.tmdb) { requestEpisode(targetSeason, targetEp); return; }
    setSwitchingEp(true); setUpNextSec(null);
    toast(`Loading S${targetSeason}:E${targetEp}…`, 'info');
    try {
      const links = req.tmdb
        ? await api.catalog.deeplinks(req.tmdb, 'series', targetSeason, targetEp, Boolean(req.anime)).catch(() => [])
        : [];
      const sites = [...mapDeeplinksToRaceSites(links), ...(req.raceContext?.sites ?? []).filter((s) => s.search)];
      const baseTitle = req.name || req.title.split(' · ')[0];
      const payload = buildNextEpisodeRacePayload({
        sites,
        title: baseTitle,
        year: req.raceContext?.year,
        imdb: req.imdb,
        tmdb: req.tmdb,
        season: targetSeason,
        episode: targetEp,
        preferredHost: req.site,
        maxQuality: maxQualityCap() || undefined,
        streamAddons: req.raceContext?.streamAddons,
        autoPlayProfile: req.raceContext?.autoPlayProfile
      });
      const d = desktopBridge();
      const res = d?.raceSites ? await d.raceSites(payload) : await api.site.race(payload);
      if (res.ok && res.winner) {
        toast(`${res.winner.host} · S${targetSeason}:E${targetEp} · ${res.winner.qualityLabel || 'Auto'}${res.fromCache ? ' · instant' : ''}`, 'ok');
        openRaceWinner(res.winner, res.backups, {
          title: `${res.winner.host} · S${targetSeason}:E${targetEp}`, season: targetSeason, episode: targetEp,
          seriesKey: `${req.imdb || req.tmdb || baseTitle}-s${targetSeason}`, fromStart: true, startSec: 0,
          raceContext: {
            ...req.raceContext,
            sites,
            cacheKey: payload.cacheKey || `${req.imdb}:series:${targetSeason}:${targetEp}`,
            titleKey: payload.titleKey,
            title: baseTitle,
            imdb: req.imdb,
            tmdb: req.tmdb,
            anime: req.anime,
            mediaType: 'series',
            season: targetSeason,
            episode: targetEp
          }
        });
        return;
      }
      if (req.siteSession) { requestEpisode(targetSeason, targetEp); return; }
      toast(`No working stream found for S${targetSeason}:E${targetEp}`, 'error');
    } catch (err) {
      if (req.siteSession) requestEpisode(targetSeason, targetEp);
      else toast((err as Error).message || `Could not open S${targetSeason}:E${targetEp}`, 'error');
    } finally { setSwitchingEp(false); }
  };
  playSeriesEpRef.current = (s, e) => void playSeriesEpisode(s, e);

  const reRaceBetterSource = async (): Promise<void> => {
    if (!req.raceContext || reRacing) return;
    const payload = buildReRacePayload(req.raceContext, { maxQuality: maxQualityCap() || undefined });
    if (!payload) return;
    setReRacing(true);
    toast('Racing for a faster HD mirror…', 'info');
    try {
      const curSec = !liveRef.current ? (lastTimeRef.current || videoRef.current?.currentTime || 0) : 0;
      const curDur = lastDurRef.current || videoRef.current?.duration || 0;
      if (!liveRef.current && curSec > 5 && isFinite(curDur) && curDur > 0) saveLocalResume(req, curSec, curDur);
      const d = desktopBridge();
      const res = d?.raceSites ? await d.raceSites(payload) : await api.site.race(payload);
      if (res.ok && res.winner) {
        const epSuffix = req.season && req.episode ? ` · S${req.season}:E${req.episode}` : '';
        toast(`${res.winner.host} · ${res.winner.qualityLabel || 'Auto'} · ${(res.winner.ttfbMs / 1000).toFixed(2)}s`, 'ok');
        openRaceWinner(res.winner, res.backups, {
          title: `${res.winner.host}${epSuffix}`,
          startSec: curSec > 0.5 ? curSec : req.startSec,
          fromStart: false
        });
        return;
      }
      toast(res.error || 'No faster source found right now', 'info');
    } catch (err) { toast((err as Error).message || 'Source race failed', 'error'); } finally { setReRacing(false); }
  };

  const scanInPlayerSources = async (): Promise<void> => {
    if (!req.raceContext || sourceScanBusy) return;
    const payload = buildReRacePayload(req.raceContext, {
      maxQuality: maxQualityCap() || undefined,
      enumerate: true,
      maxResults: 12,
      enumerateBudgetMs: 12_000
    });
    if (!payload) return;
    setSourceScanBusy(true);
    try {
      const d = desktopBridge();
      const res = d?.raceSites ? await d.raceSites(payload) : await api.site.race(payload);
      const pool: RaceStreamCandidate[] = [];
      const seen = new Set<string>([req.url]);
      if (res.winner && !seen.has(res.winner.url)) { seen.add(res.winner.url); pool.push(res.winner); }
      for (const b of res.backups ?? []) {
        if (b?.url && !seen.has(b.url)) { seen.add(b.url); pool.push(b); }
      }
      setScannedSources(pool);
      if (!pool.length) toast('No additional streams found right now', 'info');
    } catch (err) {
      toast((err as Error).message || 'Could not scan sources', 'error');
    } finally {
      setSourceScanBusy(false);
    }
  };

  useEffect(() => {
    if (upNextSec !== 8 && upNextSec !== -1) return;
    const f = window.setTimeout(() => document.querySelector<HTMLElement>('.p-upnext button.primary')?.focus(), 30);
    return () => window.clearTimeout(f);
  }, [upNextSec]);

  useEffect(() => {
    if (upNextSec === null || upNextSec < 0) return;
    if (upNextSec <= 0) {
      setUpNextSec(null);
      if (nextEpRef.current) playSeriesEpRef.current(nextEpRef.current.season, nextEpRef.current.number);
      return;
    }
    const tmr = window.setTimeout(() => setUpNextSec((s) => (s === null ? null : s - 1)), 1000);
    return () => window.clearTimeout(tmr);
  }, [upNextSec]);

  /* Derived display state */
  const manualIntro = Boolean(intro && !live && time >= intro.start && time < intro.end);
  const triggerSkip = (): void => { mediaSeek(activePart && skipTarget ? skipTarget : (intro?.end ?? 0)); };
  const triggerNextAction = (): void => {
    if (req.next) { const nextItem = req.next; onClose(); toast(`${t('pl.upNext')}: ${nextItem.title}`); window.dispatchEvent(new CustomEvent('easyplay:playnext', { detail: nextItem })); }
    else if (nextEp) playSeriesEpRef.current(nextEp.season, nextEp.number);
  };
  const hasSkipBtn = manualIntro || Boolean(activePart && skipTarget > 0);
  const atCredits = Boolean(activePart?.kind === 'credits');
  const hasNextBtn = !live && duration > 0 && Boolean(req.next || nextEp) && (atCredits || (duration - time < 30 && duration - time > 0));
  skipActionRef.current = hasSkipBtn ? triggerSkip : hasNextBtn ? triggerNextAction : null;

  const pageServers = (siteNow?.servers?.length ? siteNow.servers : siteServers) ?? [];
  pageServersRef.current = pageServers; switchServerRef.current = switchServer;
  const pageQualities = pageServers.filter((s) => s.kind === 'q');
  const dubOptions = pageServers.filter((s) => s.kind === 'a' && isAudioLabel(cleanAudioLabel(s.label)) && !looksLikeQualityOrServer(s.label));
  const currentDub = dubOptions.find((s) => s.on) ?? dubOptions[0];
  const audioFromPage = dubOptions.length >= 2 && (Boolean(req.anime) || audioTracks.length < 2);
  const currentAudioTrack = audioTracks[audioIdx >= 0 ? audioIdx : 0];
  const langLabelFull = cleanAudioLabel(audioFromPage ? (currentDub?.label ?? 'Sub') : (currentAudioTrack?.name ?? currentDub?.label ?? ''));
  const langBadge = audioFromPage
    ? formatAudioBadge(undefined, currentDub?.label, req.anime ? 'SUB' : 'AUD')
    : formatAudioBadge(currentAudioTrack?.lang, currentAudioTrack?.name ?? currentDub?.label, req.anime && dubOptions.length ? 'SUB' : 'AUD');

  const siblingChannels = req.channels ?? [];
  const currentChannelIdx = siblingChannels.findIndex((c) => (req.channelId ? c.id === req.channelId : c.url === req.url));
  const prevChannel = currentChannelIdx > 0 ? siblingChannels[currentChannelIdx - 1] : null;
  const nextChannel = currentChannelIdx >= 0 && currentChannelIdx < siblingChannels.length - 1 ? siblingChannels[currentChannelIdx + 1] : null;
  const hasCenterPrev = Boolean(prevEp || prevChannel), hasCenterNext = Boolean(nextEp || nextChannel);
  const triggerCenterPrev = (): void => { if (prevChannel) zapToChannel(prevChannel); else if (prevEp) void playSeriesEpisode(prevEp.season, prevEp.number); };
  const triggerCenterNext = (): void => { if (nextChannel) zapToChannel(nextChannel); else if (nextEp) void playSeriesEpisode(nextEp.season, nextEp.number); };
  centerPrevRef.current = triggerCenterPrev; centerNextRef.current = triggerCenterNext;

  const siteTracks = useMemo(() => {
    void trackTick; void url;
    return videoRef.current ? Array.from(videoRef.current.textTracks).map((tr, i) => ({ t: tr, i })).filter(({ t: tr }) => tr.kind === 'subtitles' || tr.kind === 'captions') : [];
  }, [trackTick, url]);

  const seekPct = duration > 0 ? (time / duration) * 100 : 0;
  const bufPct = duration > 0 ? (buffered / duration) * 100 : 0;
  const activePageSrv = pageServers.find((s) => s.on && s.kind === 's')?.label ?? '';
  const hasHdrCap = Boolean(androidCaps?.hdr || tvCaps?.hdr);
  const currentActiveLevel = hlsRef.current?.currentLevel ?? dashRef.current?.getQualityFor?.('video') ?? -1;
  const { lvlHeight, qualityBadge, qualityLabel, streamSpecText } = computeStreamSpecMeta({
    req,
    levels,
    levelIdx,
    currentHlsLevel: currentActiveLevel,
    videoHeight: videoRef.current?.videoHeight ?? 0,
    measuredFps,
    live,
    hasHdrCap,
    exoActive,
    iosAvActive
  });
  const sleepTimerText = sleepMode === 'end'
    ? 'End of ep'
    : sleepMode === 'timer'
      ? (sleepRemainingSec >= 60 ? `${Math.ceil(sleepRemainingSec / 60)}m` : `${Math.max(1, sleepRemainingSec)}s`)
      : 'Off';
  const subTimingSigned = `${subStyle.timing >= 0 ? '+' : ''}${Number(subStyle.timing).toFixed(1)}s`;
  const subtitleParts = [
    req.season && req.episode ? `Season ${req.season} · Episode ${req.episode}` : '', qualityLabel,
    langLabelFull && (audioFromPage || audioTracks.length > 1) ? langLabelFull : '',
    cueSource ? `CC ${cueSource}` : '', activePageSrv, speed !== 1 ? `${speed}×` : ''
  ].filter(Boolean);
  const canShelf = Boolean(prevEp || nextEp || flatEpisodes.length > 0 || pageServers.length > 0 || moreLike.length > 0 || siblingChannels.length > 1);
  const activeServerCount = pageServers.filter((s) => s.kind === 's').length;
  const effectiveSubText = subText || (menu === 'substyle' ? 'Subtitles show here' : '');
  const videoFilter = buildVideoCssFilter(effectiveVideoCfg, lowMemTv, 'ep-cinema-sharpen', 'ep-cinema-gamma');
  const videoAspectStyle = useMemo(() => {
    const base = computeVideoAspectStyle(videoFilter, zoom);
    if (pinch.scale === 1 && pinch.x === 0 && pinch.y === 0) return base;
    const transform = `${base.transform ? `${base.transform} ` : ''}translate(${pinch.x * 100}%, ${pinch.y * 100}%) scale(${pinch.scale})`;
    return { ...base, transform, transformOrigin: 'center center' };
  }, [videoFilter, zoom, pinch]);
  const videoEnhanceActive = isVideoEnhanceActive(videoCfg);
  const audioDspActive = isDspActive(dspCfg, false);
  const enhanceActive = videoEnhanceActive || audioDspActive;
  const enhanceBadge = dspCfg.boost > 100
    ? `${dspCfg.boost}%`
    : videoCfg.preset !== 'off' && videoCfg.preset !== 'custom'
      ? ({ cinema: 'CIN', vivid: 'VIV', anime: 'ANI', night: 'NGT', hdrPop: 'HDR' }[videoCfg.preset] ?? 'PIC')
      : dspCfg.dialogueBoost
        ? 'DLG'
        : dspCfg.eqPreset !== 'flat'
          ? 'EQ'
          : dspCfg.nightMode
            ? 'NGT'
            : dspCfg.mono
              ? 'MONO'
              : '';

  const timelineSegments = useMemo(
    () => buildTimelineSegments(duration, intro, skipParts, req.chapters),
    [duration, intro, skipParts, req.chapters]
  );

  const seekHoverLabel = useMemo(() => {
    if (!seekHover) return '';
    const hit = timelineSegments.find((s) => seekHover.sec >= s.start && seekHover.sec <= s.end);
    return hit ? `${hit.label} · ${fmt(seekHover.sec)}` : fmt(seekHover.sec);
  }, [seekHover, timelineSegments]);

  const openExternalMenu = (): void => {
    if (isTvClassic) return;
    setMenu('external');
    void desktopBridge()?.detectExternalPlayers?.().then(setExternalPlayers).catch(() => undefined);
  };

  const externalQuickActions: ExternalPlayerAction[] = useMemo(
    () => buildExternalQuickActions(isTvClassic, externalPlayers, (target) => { void openInExternal(target); }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [externalPlayers, req.url, req.title, req.name]
  );

  const zoomOptions = useMemo(() => ZOOM_ORDER.map((z) => ({ id: z, label: ZOOM_LABELS[z] })), []);
  const cycleZoom = (): void => {
    const nz = ZOOM_ORDER[(ZOOM_ORDER.indexOf(zoom) + 1) % ZOOM_ORDER.length];
    setZoom(nz);
    showHud(`Zoom · ${ZOOM_LABELS[nz]}`);
  };
  const hudOpen = controlsVisible || episodesOpen;
  const seekTargetLabel = seekHint !== 0 && !live && duration > 0 ? fmt(clamp(time + seekHint, 0, duration)) : undefined;
  const skipBtnLabel = `Skip ${activePart && skipTarget && activePart.kind === 'credits' ? 'credits' : 'intro'} →`;
  const nextBtnLabel = `${atCredits ? 'Next episode' : (req.next ? `Next: ${req.next.title}` : `Next · S${nextEp?.season}:E${nextEp?.number}`)} →`;

  useEffect(() => {
    if (isTvClassic || (!exoActive && !iosAvActive)) return;
    // Keep native ExoPlayer / AVPlayer 100% edge-to-edge full-screen at all times (never shrink for Watch Party or PiP).
    if (exoActive) nativeAndroidBridge()?.exoSetViewportInsets?.(0, 0, 0, 0);
    if (iosAvActive) iosNativeBridge()?.avSetViewportInsets?.(0, 0, 0, 0);
    return () => {
      if (exoActive) nativeAndroidBridge()?.exoSetViewportInsets?.(0, 0, 0, 0);
      if (iosAvActive) iosNativeBridge()?.avSetViewportInsets?.(0, 0, 0, 0);
    };
  }, [exoActive, iosAvActive, isTvClassic]);

  const handleStageClick = (): void => {
    if (didGestureRef.current) return;
    if (dismissOpenPlayerOverlays(false)) return;
    if (exoActiveRef.current || iosAvActiveRef.current) {
      mediaTogglePlay();
      return;
    }
    const v = videoRef.current;
    if (!v) return;
    if (autoplayMutedRef.current) {
      v.muted = false; autoplayMutedRef.current = false; mutedRef.current = false; setMuted(false); setAutoplayMuted(false);
      if (v.paused) safeVideoPlay(v);
      return;
    }
    if (v.paused) safeVideoPlay(v); else v.pause();
  };

  return (
    <div
      className={`player${hudOpen ? ' p-hud-open' : ''}${nativePip || inPip ? ' is-native-pip' : ''}${exoActive || iosAvActive ? ' is-exo' : ''}${partyOpen && !nativePip && !inPip ? ' is-party-open' : ''}`}
      ref={shellRef}
      onMouseMove={() => bumpControlsRef.current()}
      onPointerDown={(e) => {
        if (e.pointerType === 'mouse' || controlsVisibleRef.current || (e.target as HTMLElement | null)?.closest('.p-top, .p-bottom, .p-center, .p-menu, .p-episodes, .p-epg-drawer')) {
          bumpControlsRef.current();
        }
        dspRackRef.current?.resumeIfSuspended();
      }}
    >
      {!lowMemTv && (effectiveVideoCfg.sharpen > 0 || effectiveVideoCfg.gamma !== 100) && (
        <svg width="0" height="0" style={{ position: 'absolute', width: 0, height: 0, pointerEvents: 'none' }} aria-hidden="true">
          <defs>
            {effectiveVideoCfg.sharpen > 0 && (
              <filter id="ep-cinema-sharpen">
                <feConvolveMatrix order="3" kernelMatrix={sharpenMatrixValues(effectiveVideoCfg.sharpen)} preserveAlpha="true" />
              </filter>
            )}
            {effectiveVideoCfg.gamma !== 100 && (
              <filter id="ep-cinema-gamma">
                <feComponentTransfer>
                  <feFuncR type="gamma" exponent={gammaExponent(effectiveVideoCfg.gamma)} />
                  <feFuncG type="gamma" exponent={gammaExponent(effectiveVideoCfg.gamma)} />
                  <feFuncB type="gamma" exponent={gammaExponent(effectiveVideoCfg.gamma)} />
                </feComponentTransfer>
              </filter>
            )}
          </defs>
        </svg>
      )}
      {!lowMemTv && videoCfg.ambientGlow && ambientRgb && (
        <div
          className="p-ambient-glow"
          aria-hidden="true"
          style={{
            boxShadow: `inset 0 0 110px 28px rgba(${ambientRgb}, 0.55)`,
            background: `radial-gradient(ellipse at center, rgba(${ambientRgb}, 0.08) 45%, rgba(${ambientRgb}, 0.34) 100%)`,
            ...(typeof videoAspectStyle.transform === 'string' && videoAspectStyle.transform ? { transform: videoAspectStyle.transform, transformOrigin: typeof videoAspectStyle.transformOrigin === 'string' ? videoAspectStyle.transformOrigin : 'center center' } : null)
          }}
        />
      )}
      {(exoActive || iosAvActive) && <div className="p-exo-tap" onClick={handleStageClick} />}
      <video
        key={`${url}|${req.type ?? ''}|${reconnectTick}|${forcedProxy ? 1 : 0}`}
        ref={videoRef}
        playsInline
        webkit-playsinline="true"
        x-webkit-airplay={iosDspWebMode ? undefined : 'allow'}
        disableRemotePlayback={iosDspWebMode ? true : undefined}
        autoPlay
        preload="auto"
        crossOrigin={proxied || url.indexOf('/api/local/stream/') >= 0 || url.indexOf('/api/downloads/') >= 0 ? 'anonymous' : undefined}
        style={videoAspectStyle}
        onClick={handleStageClick}
        onDoubleClick={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          const zone = classifyDoubleClickZone(e.clientX, r.left, r.width);
          if (zone === 'center' || live) {
            void toggleFullscreen();
            return;
          }
          const delta = zone === 'left' ? -10 : 10;
          const cur = resolveCurrentPosSec(nativeActiveRef.current, lastTimeRef.current, videoRef.current);
          const nextSec = duration > 0 ? clamp(cur + delta, 0, duration) : Math.max(0, cur + delta);
          mediaSeek(nextSec);
          setSeekHint(delta);
          window.clearTimeout(remoteSeekTimerRef.current);
          remoteSeekTimerRef.current = window.setTimeout(() => setSeekHint(0), 650);
          bumpControlsRef.current();
        }}
        onTimeUpdate={onTimeUpdate}
        onWaiting={() => setBuffering(true)}
        onCanPlay={() => setBuffering(false)}
        onDurationChange={() => {
          const d = videoRef.current?.duration ?? 0;
          setDuration(isFinite(d) ? d : 0);
          setLive(!isFinite(videoRef.current?.duration ?? NaN) && Boolean(videoRef.current));
        }}
        onProgress={() => { const v = videoRef.current; if (v && v.buffered.length) setBuffered(v.buffered.end(v.buffered.length - 1)); }}
        onPlay={() => {
          setPlaying(true);
          dspRackRef.current?.resumeIfSuspended();
          if (req.imdb) punch('start');
        }}
        onPause={() => { setPlaying(false); if (req.imdb) punch('pause'); }}
        onEnded={() => {
          if (req.imdb) punch('stop');
          if (videoRef.current) saveContinueEntry(videoRef.current, true);
          if (sleepModeRef.current === 'end') {
            if (videoRef.current) videoRef.current.pause();
            sleepTargetMsRef.current = 0;
            persistedSleep = { mode: 'off', targetMs: 0, presetMin: 0 };
            setSleepMode('off');
            setSleepPresetMin(0);
            setSleepRemainingSec(0);
            setUpNextSec(null);
            bumpControlsRef.current();
            setControlsVisible(true);
            toast('Sleep timer — playback paused', 'info');
            return;
          }
          if (req.next) {
            const nextItem = req.next;
            onClose();
            window.dispatchEvent(new CustomEvent('easyplay:playnext', { detail: nextItem }));
          } else if (!live && nextEpRef.current && !switchingEp) setUpNextSec(autoNextEpisodeRef.current ? 8 : -1);
        }}
      />

      <PlayerControls
        req={req} isTvClassic={isTvClassic} ready={ready} playing={playing} buffering={buffering} live={live}
        error={error} decodeNotice={decodeNotice} setDecodeNotice={setDecodeNotice}
        externalQuickActions={externalQuickActions} openExternalMenu={openExternalMenu}
        browseChain={browseChain} pageServers={pageServers} reRacing={reRacing}
        reRaceBetterSource={reRaceBetterSource} retryPlayback={() => setReconnectTick((k) => k + 1)}
        nativeActive={exoActive || iosAvActive} brightness={effectiveVideoCfg.brightness}
        enhanceActive={enhanceActive} enhanceBadge={enhanceBadge}
        dlSpeed={dlSpeed} syncingBanner={syncingBanner} hudText={hudText}
        autoplayMuted={autoplayMuted} muted={muted}
        onUnmutePill={() => {
          const v = videoRef.current;
          if (v) { v.muted = false; if (v.paused) safeVideoPlay(v); }
          autoplayMutedRef.current = false; mutedRef.current = false; setMuted(false); setAutoplayMuted(false);
          dspRackRef.current?.resumeIfSuspended();
        }}
        gestureHud={gestureHud} reconnecting={reconnecting} secSubText={secSubText} effectiveSubText={effectiveSubText}
        subStyle={subStyle} debug={debug} stats={stats} proxied={proxied}
        hasSkipBtn={hasSkipBtn} skipBtnLabel={skipBtnLabel} triggerSkip={triggerSkip}
        hasNextBtn={hasNextBtn} nextBtnLabel={nextBtnLabel} triggerNextAction={triggerNextAction}
        upNextSec={upNextSec} nextEp={nextEp} switchingEp={switchingEp} setUpNextSec={setUpNextSec}
        playSeriesEpisode={playSeriesEpisode} seekHint={seekHint} seekStep={seekStep} seekTargetLabel={seekTargetLabel}
        zapDigits={zapDigits} siblingChannels={siblingChannels} zapToChannel={zapToChannel}
        controlsVisible={controlsVisible} episodesOpen={episodesOpen} setEpisodesOpen={setEpisodesOpen}
        epgOpen={epgOpen} setEpgOpen={setEpgOpen} partyOpen={partyOpen} setPartyOpen={setPartyOpen}
        partyBadge={partyBadge} setPartyBadge={setPartyBadge} effectiveReqPartyCode={effectiveReqPartyCode}
        onLeaveParty={handleLeaveParty} onPartyExited={onPartyExited}
        shortcutsOpen={shortcutsOpen} setShortcutsOpen={setShortcutsOpen}
        menu={menu} setMenu={setMenu} streamSpecText={streamSpecText} subtitleParts={subtitleParts}
        loopA={loopA} loopB={loopB} sleepMode={sleepMode} sleepTimerText={sleepTimerText}
        hasCenterPrev={hasCenterPrev} hasCenterNext={hasCenterNext} triggerCenterPrev={triggerCenterPrev} triggerCenterNext={triggerCenterNext}
        time={time} duration={duration} speed={speed} mediaSeek={mediaSeek} mediaPlay={mediaPlay} mediaPause={mediaPause}
        mediaTogglePlay={mediaTogglePlay} mediaToggleMute={mediaToggleMute} applyVolume={applyVolume} volume={volume}
        tipText={tipText} setTipText={setTipText} showRemaining={showRemaining} setShowRemaining={setShowRemaining}
        seekHover={seekHover} setSeekHover={setSeekHover} seekHoverLabel={seekHoverLabel} seekPct={seekPct} bufPct={bufPct}
        timelineSegments={timelineSegments} seekCleanupRef={seekCleanupRef} videoRef={videoRef}
        nativeActiveRef={nativeActiveRef} lastDurRef={lastDurRef} lastTimeRef={lastTimeRef}
        playingRef={playingRef} speedRef={speedRef} setTime={setTime} setSpeed={setSpeed}
        canShelf={canShelf} flatEpisodes={flatEpisodes} seasons={seasons} epSeason={epSeason} setEpSeason={setEpSeason}
        seasonEpisodes={seasonEpisodes} moreLike={moreLike} switchServer={switchServer} activeServerCount={activeServerCount}
        activePageSrv={activePageSrv} levels={levels} lvlHeight={lvlHeight} qualityBadge={qualityBadge} qualityLabel={qualityLabel}
        langBadge={langBadge} langLabelFull={langLabelFull} pageSubtitles={pageSubtitles} siteTracksLength={siteTracks.length}
        nativeSubTracks={nativeSubTracks} nativeSubIdx={nativeSubIdx} cueSource={cueSource}
        barPins={barPins} zoom={zoom} zoomLabel={ZOOM_LABELS[zoom]} cycleZoom={cycleZoom}
        inPip={inPip} togglePip={togglePip} isFs={isFs} toggleFullscreen={toggleFullscreen}
        setCastOrigin={setCastOrigin} refreshCast={refreshCast} fmt={fmt} onClose={handlePlayerClose}
      />

      <PlayerMenus
        ui={MENU_UI}
        menu={menu} setMenu={setMenu} req={req} isTvClassic={isTvClassic} live={live} lowMemTv={lowMemTv} proxied={proxied}
        androidHasExo={androidHasExo} exoActive={exoActive} iosAvActive={iosAvActive}
        airPlayAvailable={airPlayAvailable} remotePlaybackAvailable={remotePlaybackAvailable} promptRemotePlayback={promptRemotePlayback}
        videoRef={videoRef} levels={levels} levelIdx={levelIdx} onSelectQuality={onSelectQuality}
        audioTracks={audioTracks} audioIdx={audioIdx} onSelectAudio={onSelectAudio}
        nativeSubTracks={nativeSubTracks} nativeSubIdx={nativeSubIdx}
        cuesLength={cues.length} cueSource={cueSource} secCueSource={secCueSource}
        activeSubKey={activeSubKey} secActiveSubKey={secActiveSubKey}
        secSubTiming={secSubTiming} applySecSubTiming={applySecSubTiming}
        selectedSiteTrackIdx={selectedSiteTrackIdx}
        onClearSecondarySub={() => { setSecCues([]); setSecCueSource(''); setSecActiveSubKey(''); secSubTimingRef.current = 0; setSecSubTiming(0); setSecSubText(''); toast('Secondary subtitle off', 'info'); }}
        onClearPrimarySub={() => {
          const v = videoRef.current; if (v) for (let i = 0; i < v.textTracks.length; i++) v.textTracks[i].mode = 'disabled';
          if (!isTvClassic && exoActive) nativeAndroidBridge()?.exoSetSubtitleTrack?.(-1);
          if (!isTvClassic && iosAvActive) iosNativeBridge()?.avSetSubtitleTrack?.(-1);
          setNativeSubIdx(-1); setSelectedSiteTrackIdx(-1); setActiveSubKey(''); setCues([]); setCueSource(''); setSubText(''); setMenu('none');
          saveSavedSubPref(req, { off: true });
        }}
        onPickNativeSub={(tr) => {
          setCues([]); setSubText(''); setActiveSubKey(''); setSelectedSiteTrackIdx(-1); setNativeSubIdx(tr.id); setCueSource(tr.name);
          if (!isTvClassic && exoActive) nativeAndroidBridge()?.exoSetSubtitleTrack?.(tr.id);
          else if (!isTvClassic && iosAvActive) iosNativeBridge()?.avSetSubtitleTrack?.(tr.id);
          saveSavedSubPref(req, { ...(tr.lang ? { lang: tr.lang } : {}), ...(tr.name ? { label: tr.name } : {}) });
          setMenu('none');
        }}
        onUploadSubtitle={onUploadSubtitle}
        pageServers={pageServers} pageQualities={pageQualities} dubOptions={dubOptions}
        hasSeriesOrShelf={canShelf} setEpisodesOpen={setEpisodesOpen}
        barPins={barPins} onToggleBarPin={onToggleBarPin} onMoveBarPin={onMoveBarPin} onResetBarPins={onResetBarPins}
        langLabelFull={langLabelFull} qualityLabel={qualityLabel}
        speed={speed} speeds={SPEEDS} defaultSpeed={1} setSpeed={setSpeed}
        zoom={zoom} zoomOptions={zoomOptions} setZoom={setZoom}
        loopA={loopA} loopB={loopB} setLoopA={setLoopA} setLoopB={setLoopB} time={menu === 'tools' ? time : 0}
        effectiveAutoSkip={effectiveAutoSkip} toggleAutoSkipIntro={toggleAutoSkipIntro}
        sleepMode={sleepMode} sleepPresetMin={sleepPresetMin} sleepTimerText={sleepTimerText} sleepPresets={SLEEP_PRESETS}
        setSleepMinutes={setSleepMinutes} setSleepEndOfEpisode={setSleepEndOfEpisode} clearSleepTimer={clearSleepTimer}
        frameRateMatch={frameRateMatch} setFrameRateMatch={setFrameRateMatch}
        externalPlayers={externalPlayers} openInExternal={openInExternal} togglePip={togglePip}
        onToggleExo={() => {
          const next = !exoActive;
          lsSet('easyplay.androidExo', next ? '1' : '0');
          setExoFallback(false);
          setUseNativeExo(next);
          setMenu('none');
          toast(next ? 'Switched to native ExoPlayer (hardware)' : 'Switched to WebView player', 'ok');
        }}
        onFromStart={() => { mediaSeek(0); mediaPlay(); setMenu('none'); toast(t('player.fromStart')); }}
        videoCfg={videoCfg} dspCfg={dspCfg} boost={boost} dialogBoost={dialogBoost}
        brightness={brightness} contrast={contrast} saturation={saturation} hue={hue}
        updateVideoCfg={updateVideoCfg} selectVideoPreset={selectVideoPreset} updateDspCfg={updateDspCfg} applyBoost={applyBoost}
        compareOriginal={compareOriginal} setCompareOriginal={setCompareOriginal}
        partyBadge={partyBadge} setPartyOpen={setPartyOpen} onLeaveParty={handleLeaveParty} setControlsVisible={setControlsVisible}
        screens={screens} castDevices={castDevices} castOrigin={castOrigin} castScanning={castScanning}
        setCastOrigin={setCastOrigin} refreshCast={refreshCast} castToScreen={castToScreen} castTo={castTo}
        startDownload={startDownload} setShortcutsOpen={setShortcutsOpen} debug={debug} setDebug={setDebug}
        switchServer={switchServer} openBackupMirror={openBackupMirror} scannedSources={scannedSources}
        browseChain={browseChain} sourceScanBusy={sourceScanBusy} scanInPlayerSources={scanInPlayerSources}
        reRacing={reRacing} reRaceBetterSource={reRaceBetterSource}
        subPickTarget={subPickTarget} setSubPickTarget={setSubPickTarget}
        pageSubtitles={pageSubtitles} siteTracks={siteTracks} subStyle={subStyle} setSubStyle={setSubStyle}
        subTimingSigned={subTimingSigned} applySubTiming={applySubTiming}
        onSaveSubTimingRemembered={(nextVal) => { if (activeSubKey) saveRememberedSubTiming(subVideoKeys(req), activeSubKey, nextVal); }}
        subSearch={subSearch} setSubSearch={setSubSearch} subSearchBusy={subSearchBusy} subSearched={subSearched} subResults={subResults}
        loadSiteSubtitle={loadSiteSubtitle} loadExternal={loadExternal} pickTrack={pickTrack}
        syncToAudio={syncToAudio} searchSubs={searchSubs}
        resolveBackupMeta={resolveBackupMeta} cleanAudioLabel={cleanAudioLabel}
        fmt={fmt} stepFrame={stepFrame} showHud={showHud} lsSet={lsSet} onClose={onClose}
      />
    </div>
  );
}
