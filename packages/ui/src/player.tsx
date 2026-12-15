import { useCallback, useEffect, useMemo, useRef, useState, type JSX, type ReactNode } from 'react';
import type HlsType from 'hls.js';
import type { Level } from 'hls.js';
import {
  api, clientIdentity, copyText, desktopBridge, getPlatformInfo, isStandaloneMode, nativeAndroidBridge, peekCache, playUrl, screenClients,
  type CastDeviceInfo, type PlayerRequest, type RaceResult, type SiteSnapshot
} from './api';
import { SUB_COLOR_CHOICES, SUB_STYLE_DEFAULT, SUB_STYLE_KEY, loadSubStyle, type SubStyle } from './theme';
import { navigate, openPlayer, requestEpisode, toast, ui, useStoreSelector } from './store';
import { parseSafeHttpUrl } from './screens/shared';
import type { CatalogEpisode, CatalogTitle, RaceStreamCandidate, SiteSubtitle, StreamMetaTags, StreamType } from '@easyplay/core';
import { cleanHost, continueTitle, detectStreamType, isAudioLabel, parseStreamMetaTags } from '@easyplay/core';
import {
  IconBack, IconCast, IconCheck, IconDownload, IconEpisodes, IconFf10, IconFullscreen, IconFullscreenExit,
  IconInfo, IconNext, IconPause, IconPip, IconPlay, IconPlayerHome, IconPrev, IconQuality, IconRestart,
  IconRw10, IconServers, IconSliders, IconSpeed, IconSubs, IconSun, IconVoice, IconVolume, IconZoom
} from './icons';
import { t } from './i18n';
import { isLowMemoryTv } from './nav';
import { loadDash, loadHls, loadMpegts } from './tv-vendor';
import {
  AUDIO_DSP_DEFAULTS, AudioDspRack, EQ_PRESET_LABELS, VIDEO_DEFAULTS, VIDEO_PRESETS, VIDEO_PRESET_LABELS,
  buildVideoCssFilter, isDspActive, loadAudioDsp, loadVideoEnhance, saveAudioDsp, saveVideoEnhance,
  sharpenMatrixValues, syncAndroidAudioDsp, type AudioDspConfig, type EqPresetId, type VideoEnhanceConfig,
  type VideoPresetId
} from './player-dsp';
import {
  TV_COLOR_KEYS, getAndroidDisplayCaps, iosHaptic, iosNativeBridge, tvNativeBridge, type TvDisplayCaps
} from './tv-native';
import {
  CodecFailoverNotice, MiniEpgDrawer, PlayerShortcutsOverlay, SeekDeltaPill, WatchPartyOverlay, type ExternalPlayerAction
} from './components/PlayerOverlays';
import {
  buildNextEpisodeRacePayload, buildReRacePayload, classifyDoubleClickZone, classifyVideoMediaError,
  formatEndsAtClock, formatFriendlyPlaybackError, isHlsPrewarmSafeUrl, parseStreamSourceExtras
} from './ux-helpers';

type Menu = 'none' | 'settings' | 'quality' | 'audio' | 'subs' | 'speed' | 'cast' | 'enhance' | 'substyle' | 'servers' | 'sleep' | 'external' | 'tools';
type Zoom = 'fit' | 'crop' | '16:9' | '21:9' | '4:3' | 'stretch';
interface Cue { start: number; end: number; text: string; }
type BackupItem = NonNullable<PlayerRequest['backups']>[number];
type BackupWithMeta = BackupItem & { meta?: StreamMetaTags; label?: string };
type ChannelItem = NonNullable<PlayerRequest['channels']>[number];

const SEEK_STEPS: readonly number[] = [10, 15, 30, 60];
const SEEK_STREAK_WINDOW_MS = 650;
const SEEK_HOLD_DEBOUNCE_MS = 380;
const SEEK_RELEASE_DEBOUNCE_MS = 220;

const ZOOM_ORDER: readonly Zoom[] = ['fit', 'crop', '16:9', '21:9', '4:3', 'stretch'];
const ZOOM_LABELS: Record<Zoom, string> = { fit: 'Fit', crop: 'Fill', '16:9': '16:9', '21:9': '21:9', '4:3': '4:3', stretch: 'Stretch' };
const VIDEO_PRESET_CYCLE: readonly Exclude<VideoPresetId, 'custom'>[] = ['off', 'cinema', 'vivid', 'anime', 'night'];

function findCueBinary(list: Cue[], want: number): string {
  if (!list.length) return '';
  if (list.length <= 16) {
    for (let i = 0; i < list.length; i++) {
      if (want >= list[i].start && want <= list[i].end) return list[i].text;
    }
    return '';
  }
  let lo = 0;
  let hi = list.length - 1;
  let idx = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (list[mid].start <= want) { idx = mid; lo = mid + 1; }
    else hi = mid - 1;
  }
  for (let i = idx; i >= 0 && i >= idx - 8; i--) {
    if (want >= list[i].start && want <= list[i].end) return list[i].text;
  }
  return '';
}

const SUB_TIMING_KEY = 'easyplay.subTiming';
const RESUME_LOCAL_KEY = 'easyplay.resumeLocal';
const ENHANCE_STORAGE_KEY = 'easyplay.enhance';
const ENHANCE_DEFAULTS = { brightness: 100, contrast: 100, saturation: 100, hue: 0, boost: 100, speed: 1 };
type EnhanceSettings = typeof ENHANCE_DEFAULTS;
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
const AUTO_SUB_LANG_NAMES: Record<string, string> = {
  en: 'english', ar: 'arabic', bn: 'bengali', zh: 'chinese', cs: 'czech', da: 'danish', nl: 'dutch',
  fi: 'finnish', fr: 'french', de: 'german', el: 'greek', he: 'hebrew', hi: 'hindi', hu: 'hungarian',
  id: 'indonesian', it: 'italian', ja: 'japanese', ko: 'korean', ms: 'malay', no: 'norwegian', fa: 'persian',
  pl: 'polish', pt: 'portuguese', ro: 'romanian', ru: 'russian', si: 'sinhala', es: 'spanish', sv: 'swedish',
  ta: 'tamil', te: 'telugu', th: 'thai', tr: 'turkish', uk: 'ukrainian', ur: 'urdu', vi: 'vietnamese'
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
const lsGet = (k: string): string | null => { try { return window.localStorage.getItem(k); } catch { return null; } };
const lsSet = (k: string, v: string): void => { try { window.localStorage.setItem(k, v); } catch { /* ignore */ } };
const lsJson = <T,>(k: string, fb: T): T => { try { const r = lsGet(k); return r ? (JSON.parse(r) as T) : fb; } catch { return fb; } };
const maxQualityCap = (fallback = 0): number => Number(lsGet('easyplay.maxQuality') ?? fallback) || 0;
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

function vttTime(s: string): number {
  const m = /^(?:(\d+):)?(\d{1,2}):(\d{2})[.,](\d{1,3})$/.exec(s);
  return m ? Number(m[1] ?? 0) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4].padEnd(3, '0')) / 1000 : NaN;
}

function parseVtt(text: string): Cue[] {
  const out: Cue[] = [];
  for (const block of text.replace(/\r\n/g, '\n').replace(/^WEBVTT[^\n]*\n+/, '').split(/\n{2,}/)) {
    const lines = block.split('\n').filter((l) => l.trim() && !/^(NOTE|STYLE|REGION)\b/.test(l));
    const timing = lines.find((l) => l.includes('-->'));
    if (!timing) continue;
    const [from, to] = timing.split('-->').map((s) => s.trim().split(/\s+/)[0]);
    const start = vttTime(from), end = vttTime(to);
    const cueText = lines.slice(lines.indexOf(timing) + 1).join('\n').replace(/<[^>]+>/g, '').trim();
    if (Number.isFinite(start) && Number.isFinite(end) && cueText) out.push({ start, end, text: cueText });
  }
  return out;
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

const capAutoLevel = (hls: HlsType, levels: Level[], cap: number): void => {
  if (cap <= 0 || !levels.length) return;
  let best = -1;
  levels.forEach((l, i) => { if ((l.height ?? 0) > 0 && (l.height ?? 0) <= cap) best = i; });
  if (best >= 0) hls.autoLevelCapping = best;
};

const pickBestLevelIdx = (levels: Level[], cap: number): number => {
  let best = -1, bestH = -1, bestBw = -1;
  for (let i = 0; i < levels.length; i++) {
    const h = levels[i]?.height ?? 0;
    const bw = levels[i]?.bitrate ?? 0;
    if (cap > 0 && h > cap) continue;
    if (h > bestH || (h === bestH && bw > bestBw)) { best = i; bestH = h; bestBw = bw; }
  }
  return best >= 0 ? best : (levels.length ? levels.length - 1 : -1);
};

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

function RangeRow({ label, min, max, value, onChange }: { label: string; min: number; max: number; value: number; onChange: (n: number) => void }): JSX.Element {
  return (
    <label className="p-menu-note">
      {label}
      <input data-nav="native" type="range" min={min} max={max} value={value} onChange={(e) => onChange(Number(e.target.value))} style={{ width: '100%' }} />
    </label>
  );
}

function StepperRow({ label, display, onDec, onInc }: { label: string; display: string; onDec: () => void; onInc: () => void }): JSX.Element {
  return (
    <div className="p-step">
      <span>{label}</span>
      <button data-nav onClick={onDec}>−</button>
      <b>{display}</b>
      <button data-nav onClick={onInc}>+</button>
    </div>
  );
}

export function Player({ req, onClose }: { req: PlayerRequest; onClose: () => void }): JSX.Element {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const shellRef = useRef<HTMLDivElement | null>(null);
  const hlsRef = useRef<HlsType | null>(null);
  const dashRef = useRef<{ destroy(): void } | null>(null);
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
  const [subResults, setSubResults] = useState<Array<{ id: string; title: string; language: string }>>([]);
  const [castDevices, setCastDevices] = useState<CastDeviceInfo[]>([]);
  const [castScanning, setCastScanning] = useState(false);
  const [intro, setIntro] = useState<{ start: number; end: number } | null>(null);
  const [introAutoskip, setIntroAutoskip] = useState(false);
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
  const [speed, setSpeed] = useState(1);
  const [videoCfg, setVideoCfg] = useState<VideoEnhanceConfig>(() => loadVideoEnhance(isLowMemoryTv()));
  const [dspCfg, setDspCfg] = useState<AudioDspConfig>(() => loadAudioDsp());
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
  const [partyOpen, setPartyOpen] = useState<boolean>(() => Boolean(req.partyCode));
  const [partyBadge, setPartyBadge] = useState<{ code: string; members: number } | null>(() => (req.partyCode ? { code: req.partyCode.toUpperCase(), members: 1 } : null));
  const [epgOpen, setEpgOpen] = useState(false);
  const [frameRateMatch, setFrameRateMatch] = useState<boolean>(() => lsGet('easyplay.frameRateMatch') === '1');
  const [zoom, setZoom] = useState<Zoom>('fit');
  const [debug, setDebug] = useState(false);
  const [stats, setStats] = useState<{ w: number; h: number; fps: number; bitrate: number; buffer: number; dropped: number; codec?: string; net?: number } | null>(null);
  const [subStyle, setSubStyle] = useState<SubStyle>(loadSubStyle);
  const subStyleRef = useRef(subStyle);
  subStyleRef.current = subStyle;
  const [subText, setSubText] = useState('');
  const [cues, setCues] = useState<Cue[]>([]);
  const cuesRef = useRef(cues);
  cuesRef.current = cues;
  const [cueSource, setCueSource] = useState('');
  const [activeSubKey, setActiveSubKey] = useState('');
  const [subPickTarget, setSubPickTarget] = useState<'primary' | 'secondary'>('primary');
  const [secCues, setSecCues] = useState<Cue[]>([]);
  const secCuesRef = useRef(secCues);
  secCuesRef.current = secCues;
  const [secCueSource, setSecCueSource] = useState('');
  const [secSubText, setSecSubText] = useState('');
  const [syncingBanner, setSyncingBanner] = useState(false);
  const [dlSpeed, setDlSpeed] = useState('');
  const [hudText, setHudText] = useState('');
  const [gestureHud, setGestureHud] = useState<{ kind: 'brightness' | 'volume'; value: number } | null>(null);
  const [measuredFps, setMeasuredFps] = useState(0);
  const [isFs, setIsFs] = useState(false);
  const [inPip, setInPip] = useState(false);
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
  const iosAvActive = !isTvClassic && iosHasAv && !exoActive && !iosAvFallback && lsGet('easyplay.iosAv') !== '0';
  const iosAvActiveRef = useRef(iosAvActive);
  iosAvActiveRef.current = iosAvActive;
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
  const enhanceTouchedRef = useRef(false);
  const didGestureRef = useRef(false);
  const netBytesRef = useRef(0);
  const swipeEnabledRef = useRef(lsGet('easyplay.swipeControls') !== '0');
  const autoPipRef = useRef(lsGet('easyplay.autoPip') !== '0');
  const prefAudioLangRef = useRef('');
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
  const epgOpenRef = useRef(epgOpen); epgOpenRef.current = epgOpen;
  const controlsVisibleRef = useRef(controlsVisible); controlsVisibleRef.current = controlsVisible;
  const lastUiTimeRef = useRef(0);
  const episodesOpenRef = useRef(episodesOpen); episodesOpenRef.current = episodesOpen;
  const upNextSecRef = useRef(upNextSec); upNextSecRef.current = upNextSec;
  const onCloseRef = useRef(onClose); onCloseRef.current = onClose;

  const { url, proxied } = playUrl(forcedProxy && !req.forceProxy ? { ...req, forceProxy: true } : req);
  const urlRef = useRef(url); urlRef.current = url;
  const proxiedRef = useRef(proxied); proxiedRef.current = proxied;
  const siteServers = useStoreSelector(ui, (s) => s.siteServers);
  const browseChain = useStoreSelector(ui, (s) => s.browseChain);
  const pageServersRef = useRef<SiteSnapshot['servers']>([]);
  const switchServerRef = useRef<(s: { k: string; label: string; kind: string }, keepMenu?: boolean) => void>(() => undefined);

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

  const openRaceWinner = (
    w: NonNullable<RaceResult['winner']>,
    backups: RaceResult['backups'],
    overrides: Partial<PlayerRequest>
  ): void => {
    if (req.siteSession && req.siteSession !== w.siteSession) void api.site.close(req.siteSession).catch(() => undefined);
    openPlayer({
      ...req,
      url: w.url, type: w.type, headers: w.headers, subtitles: w.subtitles ?? req.subtitles,
      site: w.host, siteUrl: w.siteUrl, pageUrl: w.pageUrl, siteSession: w.siteSession,
      qualityHint: w.qualityLabel, ttfbMs: w.ttfbMs, via: w.via, backups: mapBackups(backups),
      ...overrides
    });
  };

  const openBackupMirror = (b: BackupItem, overrides?: Partial<PlayerRequest>): void => {
    const curSec = !liveRef.current ? (lastTimeRef.current || videoRef.current?.currentTime || 0) : 0;
    if (curSec > 2 && lastDurRef.current > 0) saveLocalResume(req, curSec, lastDurRef.current);
    openPlayer({
      ...req,
      url: b.url, type: b.type, headers: b.headers, subtitles: b.subtitles ?? req.subtitles,
      site: b.host, pageUrl: b.pageUrl, siteSession: undefined,
      qualityHint: b.qualityLabel, ttfbMs: b.ttfbMs, via: 'backup',
      startSec: curSec > 0.5 ? curSec : req.startSec,
      fromStart: curSec > 0.5 ? false : req.fromStart,
      backups: req.backups?.filter((x) => x.url !== b.url && x.url !== req.url),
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
            const sites = [...links.map((x) => ({ url: x.url, host: x.host })), ...(req.raceContext?.sites ?? []).filter((s) => s.search)];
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
              streamAddons: req.raceContext?.streamAddons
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
      setUpNextSec(6);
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
      setSecCues(parsed);
      setSecCueSource(sourceLabel);
      if (closeMenuAfter) setMenu('none');
      toast(`Secondary subtitle: ${toastLabel}`, kind);
      return;
    }
    const v = videoRef.current;
    if (v) for (let i = 0; i < v.textTracks.length; i++) v.textTracks[i].mode = 'disabled';
    const savedTiming = loadRememberedSubTiming(subVideoKeys(req), subKey);
    if (savedTiming !== null) setSubStyle((cur) => ({ ...cur, timing: savedTiming }));
    setActiveSubKey(subKey);
    setCues(parsed);
    setCueSource(sourceLabel);
    if (closeMenuAfter) setMenu('none');
    toast(`${t('pl.subs')}: ${toastLabel}`, kind);
  };

  useEffect(() => () => {
    window.clearTimeout(hudTimerRef.current);
    window.clearTimeout(gestureTimerRef.current);
    window.clearTimeout(seekCommitTimerRef.current);
    window.clearTimeout(seekBadgeTimerRef.current);
    seekCleanupRef.current?.();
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

  const mediaPlay = (): void => {
    if (exoActiveRef.current) { nativeAndroidBridge()?.exoPlay?.(); return; }
    if (iosAvActiveRef.current) { iosNativeBridge()?.avResume?.(); return; }
    safeVideoPlay(videoRef.current);
  };
  const mediaPause = (): void => {
    if (exoActiveRef.current) { nativeAndroidBridge()?.exoPause?.(); return; }
    if (iosAvActiveRef.current) { iosNativeBridge()?.avPause?.(); return; }
    videoRef.current?.pause();
  };
  const mediaToggleMute = (): void => {
    const nextMuted = !mutedRef.current;
    mutedRef.current = nextMuted;
    autoplayMutedRef.current = false;
    setMuted(nextMuted);
    setAutoplayMuted(false);
    if (exoActiveRef.current) {
      nativeAndroidBridge()?.exoSetVolume?.(nextMuted ? 0 : volumeRef.current, boostRef.current);
      return;
    }
    if (iosAvActiveRef.current) {
      iosNativeBridge()?.avSetVolume?.(nextMuted ? 0 : volumeRef.current);
      return;
    }
    const v = videoRef.current;
    if (v) v.muted = nextMuted;
  };
  const mediaTogglePlay = (): void => {
    iosHaptic('light');
    if (exoActiveRef.current) {
      if (playingRef.current) nativeAndroidBridge()?.exoPause?.();
      else nativeAndroidBridge()?.exoPlay?.();
      return;
    }
    if (iosAvActiveRef.current) {
      if (playingRef.current) iosNativeBridge()?.avPause?.();
      else iosNativeBridge()?.avResume?.();
      return;
    }
    const v = videoRef.current;
    if (!v) return;
    if (v.paused) safeVideoPlay(v);
    else v.pause();
  };
  const mediaSeek = (sec: number): void => {
    if (!isFinite(sec)) return;
    const dur = exoActiveRef.current || iosAvActiveRef.current
      ? lastDurRef.current
      : (videoRef.current && isFinite(videoRef.current.duration) ? videoRef.current.duration : lastDurRef.current);
    const target = clamp(sec, 0, dur > 0 ? dur : Math.max(0, sec));
    if (exoActiveRef.current) {
      nativeAndroidBridge()?.exoSeek?.(target);
      setTime(target);
      lastTimeRef.current = target;
      return;
    }
    if (iosAvActiveRef.current) {
      iosNativeBridge()?.avSeek?.(target);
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

  /* ---- media attachment (lazy-loaded hls.js / dashjs / mpegts.js via ./tv-vendor) ---- */
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    setError(null); setDecodeNotice(null); setReconnecting(null); setReady(false); setBuffering(false); setUpNextSec(null); setAutoplayMuted(false); setDesktopSubs([]);
    startedRef.current = false; hasPlayedRef.current = false; fallbackFiredRef.current = false; hlsNetRetriesRef.current = 0;
    mediaErrRef.current = { count: 0, lastAt: 0 }; midNetErrRef.current = { count: 0, lastAt: 0 };
    autoplayMutedRef.current = false; autoSubsDoneRef.current = false; autoSearchTriedRef.current = false;
    window.clearTimeout(retryTimerRef.current);
    let netRetryTimer: number | undefined, stallTimer: number | undefined, stallFailTimer: number | undefined;
    let stallWatchInterval: number | undefined;
    let lastWatchTime = -1;
    let stallSinceMs = 0;
    let hlsStallRecovered = false;
    let cancelled = false, handlingFatal = false;
    let exoStarted = false, iosAvStarted = false;

    const stopStallWatchdog = (): void => {
      if (stallWatchInterval !== undefined) {
        window.clearInterval(stallWatchInterval);
        stallWatchInterval = undefined;
      }
      stallSinceMs = 0;
    };

    const destroyHls = (): void => {
      stopStallWatchdog();
      const h = hlsRef.current;
      hlsRef.current = null;
      if (h) { try { h.destroy(); } catch { /* already destroyed */ } }
    };
    const destroyDash = (): void => {
      const d = dashRef.current;
      dashRef.current = null;
      if (d) { try { d.destroy(); } catch { /* already reset */ } }
    };
    const destroyMpegts = (): void => {
      const videoExt = video as unknown as { _mpegtsPlayer?: { pause?(): void; unload?(): void; detachMediaElement?(): void; destroy(): void } };
      const p = mpegtsRef.current || videoExt._mpegtsPlayer || null;
      mpegtsRef.current = null;
      if (videoExt._mpegtsPlayer) delete videoExt._mpegtsPlayer;
      if (p) {
        try { p.pause?.(); p.unload?.(); p.detachMediaElement?.(); p.destroy(); }
        catch { /* already destroyed */ }
      }
    };
    const stopExoOnce = (): void => {
      document.documentElement.classList.remove('native-video-active');
      if (!exoStarted) return;
      exoStarted = false;
      try { nativeAndroidBridge()?.exoStop?.(); } catch { /* ignore */ }
    };
    const stopIosAvOnce = (): void => {
      document.documentElement.classList.remove('native-video-active');
      if (!iosAvStarted) return;
      iosAvStarted = false;
      try { iosNativeBridge()?.avStop?.(); } catch { /* ignore */ }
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

    const isLocalOrBlobUrl = (): boolean =>
      req.url.startsWith('blob:') ||
      req.url.startsWith('data:') ||
      req.url.startsWith('file:') ||
      req.url.startsWith('/api/local/stream/') ||
      req.url.indexOf('/api/local/stream/') >= 0 ||
      req.url.indexOf('/api/downloads/') >= 0;

    const tryDirectProxyFallback = (): boolean => {
      if (cancelled || directProxyRetriedRef.current || proxyRetryRef.current) return false;
      if (proxied || url.indexOf('/api/proxy') >= 0 || req.url.indexOf('/api/proxy') >= 0) return false;
      if (isLocalOrBlobUrl() || !/^https?:\/\//i.test(req.url)) return false;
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
      clearStallWatch();
      stopStallWatchdog();
      let status = httpStatus ?? 0;
      const isLocalOrBlob = isLocalOrBlobUrl();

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
        stopExoOnce();
        stopIosAvOnce();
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

      if ((!live || !startedRef.current) && (errKind === 'network' || errKind === 'src' || !errKind) && tryDirectProxyFallback()) {
        return;
      }

      if (!status && !isLocalOrBlob && (live || req.siteSession || req.site)) {
        try {
          const r = await fetch(url, { method: 'GET', headers: { range: 'bytes=0-0' } });
          if (r.status >= 400) status = r.status;
          try { await r.body?.cancel(); } catch { /* ignore */ }
        } catch { /* probe failed */ }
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
        stopExoOnce();
        stopIosAvOnce();
        setReconnecting(null);
        const why = status > 0 ? `HTTP ${status}` : detail ?? '';
        setError(`${t('pl.channelOffline')}${why ? ` (${why})` : ''}`);
        return;
      }
      if (tryDirectProxyFallback()) return;

      if (tryFallbackSources(startedRef.current ? 'Stream dropped — seamlessly switching to {host} ({q})…' : 'Switching to {host} ({q})…')) {
        return;
      }
      if (!startedRef.current) {
        if (outcomeHost) void api.siteRules.outcome(outcomeHost, false).catch(() => undefined);
        desktopBridge()?.reportPlayFailed?.();
      }

      stopExoOnce();
      stopIosAvOnce();
      setError(formatFriendlyPlaybackError(detail, status));
    };

    const kick = (): void => tryStartPlay();
    const onLoadedMeta = (): void => {
      if (!live && proxyResumeSecRef.current > 0.5 && !hlsRef.current) {
        const target = isFinite(video.duration) && video.duration > 0
          ? clamp(proxyResumeSecRef.current, 0, video.duration)
          : proxyResumeSecRef.current;
        video.currentTime = target;
        proxyResumeSecRef.current = 0;
      } else if (!live && initialResumeRef.current > 2 && !hlsRef.current && video.currentTime < 5) {
        video.currentTime = initialResumeRef.current;
        if (initialResumeRef.current > 10) toast(`${t('pl.resumed')} ${fmt(initialResumeRef.current)}`);
        initialResumeRef.current = 0;
      }
      tryStartPlay();
      if (!video.paused) startStallWatchdog();
    };
    const onLoadedData = (): void => { if (video.readyState >= 2) { setReady(true); setBuffering(false); tryStartPlay(); } };

    const startStallWatchdog = (): void => {
      if (cancelled || exoActive || iosAvActive) return;
      if (stallWatchInterval !== undefined) return;
      lastWatchTime = video.currentTime;
      stallSinceMs = 0;
      stallWatchInterval = window.setInterval(() => {
        if (cancelled) { stopStallWatchdog(); return; }
        if (video.paused || video.ended || errorRef.current) {
          stopStallWatchdog();
          return;
        }
        const curT = video.currentTime;
        if (curT > lastWatchTime + 0.05 || Math.abs(curT - lastWatchTime) > 0.25) {
          lastWatchTime = curT;
          stallSinceMs = 0;
          hlsStallRecovered = false;
          return;
        }
        if (video.readyState >= 3) {
          stallSinceMs = 0;
          return;
        }
        const now = Date.now();
        if (!stallSinceMs) {
          stallSinceMs = now;
          return;
        }
        if (now - stallSinceMs <= 4500) return;

        const activeHls = hlsRef.current;
        if (activeHls && !hlsStallRecovered) {
          hlsStallRecovered = true;
          stallSinceMs = now;
          try {
            activeHls.recoverMediaError();
            activeHls.startLoad();
          } catch {
            try { activeHls.startLoad(); } catch { /* ignore */ }
          }
          return;
        }

        stopStallWatchdog();
        if (!live) {
          if (!tryBackupMirror('Stream stalled — seamlessly switching to {host} ({q})…')) {
            tryAutoReRace('Stream stalled — finding a faster mirror…');
          }
        } else if (activeHls) {
          try { activeHls.startLoad(); } catch { /* ignore */ }
        }
      }, 500);
    };

    const onStallWatch = (): void => {
      window.clearTimeout(stallTimer); window.clearTimeout(stallFailTimer);
      const hasBackup = !live && Boolean(req.backups?.some((b) => b.url && b.url !== req.url));
      const hlsActive = Boolean(hlsRef.current);
      stallTimer = window.setTimeout(() => {
        if (cancelled || video.paused || errorRef.current) return;
        if (!hlsActive && isFinite(video.duration) && video.currentTime + 1 < video.duration) video.currentTime += 0.1;
        const nb = (req.backups ?? []).find((b) => b.url && b.url !== req.url);
        if (!live && nb) void fetch(playUrl({ ...req, url: nb.url, type: nb.type, headers: nb.headers }).url, { method: 'GET' }).catch(() => undefined);
      }, hasBackup ? 2200 : 10000);
      if (!hlsActive && (hasBackup || (!live && req.raceContext && !req.autoReRaced))) {
        stallFailTimer = window.setTimeout(() => {
          if (cancelled || video.paused || errorRef.current) return;
          if (!tryBackupMirror('Stream stalled — seamlessly switching to {host} ({q})…')) tryAutoReRace('Stream stalled — finding a faster mirror…');
        }, hasBackup ? 4500 : 12000);
      }
    };
    const clearStallWatch = (): void => { window.clearTimeout(stallTimer); window.clearTimeout(stallFailTimer); };

    const onPlaying = (): void => {
      const firstStart = !startedRef.current;
      startedRef.current = true; hasPlayedRef.current = true;
      proxyResumeSecRef.current = 0;
      setReady(true); setBuffering(false); setReconnecting(null); setError(null); setDecodeNotice(null);
      startStallWatchdog();
      if (firstStart && initialResumeRef.current > 10 && hlsRef.current) {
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
        if (req.season && req.episode && req.imdb) void api.titleSources.save({ key: `${req.imdb}:s${req.season}:e${req.episode}`, ...common }).catch(() => undefined);
        const baseKey = req.imdb || req.tmdb || '';
        if (baseKey) void api.titleSources.save({ key: baseKey, imdb: req.imdb, tmdb: req.tmdb, ...common }).catch(() => undefined);
      }
      if (firstStart && live && req.channelId) void api.iptv.markWorking(req.channelId).catch(() => undefined);
    };
    const onPlayResumeWatch = (): void => {
      if (startedRef.current || video.readyState >= 1) startStallWatchdog();
    };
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
      if (!hlsRef.current) {
        void handleFatalPlaybackError(undefined, errMsg, cls.kind);
      }
    };

    video.addEventListener('canplay', kick, { once: true });
    video.addEventListener('loadedmetadata', onLoadedMeta, { once: true });
    video.addEventListener('loadeddata', onLoadedData, { once: true });
    video.addEventListener('waiting', onStallWatch);
    video.addEventListener('play', onPlayResumeWatch);
    video.addEventListener('playing', clearStallWatch);
    video.addEventListener('playing', onPlaying);
    video.addEventListener('pause', stopStallWatchdog);
    video.addEventListener('ended', stopStallWatchdog);
    video.addEventListener('error', onVideoError);

    const attach = async (): Promise<void> => {
      if (!isTvClassic && exoActive) {
        const android = nativeAndroidBridge();
        if (android?.exoLoad) {
          document.documentElement.classList.add('native-video-active');
          if (android.setAvoidDolbyVision) {
            const cached = peekCache<{ autoPlayProfile?: { avoidDolbyVision?: boolean } }>('/api/settings', true);
            if (cached?.autoPlayProfile) {
              android.setAvoidDolbyVision(Boolean(cached.autoPlayProfile.avoidDolbyVision));
            } else {
              void api.settings.get().then((s) => {
                if (!cancelled) android.setAvoidDolbyVision?.(Boolean((s as { autoPlayProfile?: { avoidDolbyVision?: boolean } })?.autoPlayProfile?.avoidDolbyVision));
              }).catch(() => undefined);
            }
          }
          const startPos = !live && initialResumeRef.current > 2 ? initialResumeRef.current : 0;
          const ok = android.exoLoad(url, JSON.stringify(req.headers ?? {}), startPos, live);
          if (ok) {
            exoStarted = true;
            const qCap = maxQualityCap();
            android.exoSetQuality?.(qCap, -1);
            android.exoSetSpeed?.(speedRef.current);
            android.exoSetVolume?.(mutedRef.current ? 0 : volumeRef.current, boostRef.current);
            android.exoSetZoom?.(zoomRef.current === 'crop' ? 'crop' : zoomRef.current === 'stretch' ? 'stretch' : 'fit');
            android.exoSetFrameRateMatch?.(frameRateMatch);
            syncAndroidAudioDsp(dspCfgRef.current);
            return;
          }
          document.documentElement.classList.remove('native-video-active');
          setExoFallback(true);
          return;
        }
      }
      if (!isTvClassic && iosAvActive) {
        const ios = iosNativeBridge();
        if (ios?.avPlay) {
          document.documentElement.classList.add('native-video-active');
          const startSec = !live && initialResumeRef.current > 2 ? initialResumeRef.current : 0;
          const epTag = req.season && req.episode ? `S${req.season}:E${req.episode}` : '';
          iosAvStarted = true;
          ios.avPlay(JSON.stringify({
            url,
            headers: req.headers ?? {},
            startSec,
            title: req.name || req.title || 'easyPLAY',
            subtitle: [epTag, req.site || (live ? 'Live TV' : '')].filter(Boolean).join(' · '),
            live
          }));
          ios.avSetRate?.(speedRef.current);
          ios.avSetVolume?.(mutedRef.current ? 0 : volumeRef.current);
          ios.avSetZoom?.(zoomRef.current === 'crop' ? 'crop' : zoomRef.current === 'stretch' ? 'stretch' : 'fit');
          return;
        }
      }
      let type = req.type ?? 'unknown';
      if (type === 'unknown' && /\.(png|jpe?g|webp|gif)(\?|#|$)/i.test(req.url)) type = 'ts';
      const allowWorker = typeof location === 'undefined' || location.protocol !== 'file:';

      const startMpegTs = async (): Promise<void> => {
        const mpegts = await loadMpegts();
        if (cancelled) return;
        if (!mpegts.isSupported()) { setError('This browser cannot play MPEG-TS streams. Try the desktop app.'); return; }
        destroyMpegts();
        const player = mpegts.createPlayer(
          { type: 'mpegts', isLive: live, url },
          {
            enableWorker: allowWorker, enableStashBuffer: !live, stashInitialSize: live ? 128 : 384,
            liveBufferLatencyChasing: live, liveBufferLatencyMaxLatency: 4, liveBufferLatencyMinRemain: 1, autoCleanupSourceBuffer: true
          }
        );
        mpegtsRef.current = player;
        (video as unknown as { _mpegtsPlayer?: unknown })._mpegtsPlayer = player;
        player.attachMediaElement(video);
        player.on(mpegts.Events.ERROR, (_t, detail) => {
          if (cancelled || mpegtsRef.current !== player) return;
          const info = detail as { code?: number; msg?: string } | undefined;
          void handleFatalPlaybackError(info?.code, info?.msg);
        });
        player.load();
        tryStartPlay();
      };

      if (type === 'hls' || type === 'unknown') {
        const Hls = await loadHls();
        if (cancelled) return;
        if (Hls.isSupported()) {
          destroyHls();
          const lowMemTv = isLowMemoryTv();
          const memGb = typeof navigator !== 'undefined' ? Number((navigator as unknown as { deviceMemory?: number }).deviceMemory ?? 0) : 0;
          const strictLowRam = memGb > 0 && memGb <= 1;
          const startPos = proxyResumeSecRef.current > 0.5
            ? proxyResumeSecRef.current
            : (!req.fromStart && !live && initialResumeRef.current > 2 ? initialResumeRef.current : -1);
          const hls = new Hls({
            autoStartLoad: false, lowLatencyMode: live, enableWorker: allowWorker,
            backBufferLength: lowMemTv ? 15 : 45, maxBufferLength: lowMemTv ? 18 : 30,
            maxMaxBufferLength: lowMemTv ? 30 : 60, maxBufferSize: (lowMemTv ? 30 : 60) * 1_000_000,
            // Avoid main-thread startup FPS-drop capping on workerless file:// 4K Smart TVs
            capLevelOnFPSDrop: allowWorker, startFragPrefetch: true, testBandwidth: false, progressive: true,
            fragLoadingTimeOut: 20000, manifestLoadingTimeOut: 15000, fragLoadingMaxRetry: 4, levelLoadingMaxRetry: 4,
            fragLoadingRetryDelay: 400, levelLoadingRetryDelay: 400, nudgeMaxRetry: 5, maxBufferHole: 0.5,
            startLevel: -1, abrEwmaDefaultEstimate: strictLowRam ? 12_000_000 : 35_000_000,
            abrBandWidthFactor: 0.95, abrBandWidthUpFactor: 0.85,
            abrEwmaFastVoD: 2.0, abrEwmaSlowVoD: 6.0, abrEwmaFastLive: 2.0, abrEwmaSlowLive: 6.0,
            capLevelToPlayerSize: false, startPosition: startPos
          });
          hlsRef.current = hls;
          hls.attachMedia(video);
          hls.loadSource(url);
          hls.on(Hls.Events.MANIFEST_PARSED, (_e, data) => {
            if (cancelled || hlsRef.current !== hls) return;
            setLevels(data.levels);
            const cap = maxQualityCap();
            capAutoLevel(hls, data.levels, cap);
            const bestIdx = pickBestLevelIdx(data.levels, cap);
            if (bestIdx >= 0) {
              hls.startLevel = bestIdx;
              hls.nextLoadLevel = bestIdx;
            }
            hls.startLoad(startPos);
            tryStartPlay();
          });
          hls.on(Hls.Events.LEVEL_SWITCHED, (_e, data) => {
            if (cancelled || hlsRef.current !== hls) return;
            setLevelIdx(hls.autoLevelEnabled ? -1 : data.level);
          });
          hls.on(Hls.Events.FRAG_LOADED, (_e, data) => {
            if (cancelled || hlsRef.current !== hls) return;
            const loaded = Number((data as { frag?: { stats?: { loaded?: number } } })?.frag?.stats?.loaded ?? 0);
            if (loaded > 0) netBytesRef.current += loaded;
          });
          hls.on(Hls.Events.AUDIO_TRACKS_UPDATED, (_e, data) => {
            if (cancelled || hlsRef.current !== hls) return;
            setAudioTracks(data.audioTracks.map((tr, i) => {
              const lang = tr.lang && tr.lang !== 'und' ? tr.lang : '';
              let lbl = tr.name && !/^(stream|audio|track)[ _-]?\d*$/i.test(tr.name) ? tr.name : '';
              if (lbl && lang && lbl.includes(',')) lbl = '';
              return { id: i, name: lbl || (lang ? lang.toUpperCase() : `Audio ${i + 1}`), lang };
            }));
            setAudioIdx(hls.audioTrack);
            const want = lsGet('easyplay.audioLang') || prefAudioLangRef.current;
            if (want) {
              const hit = data.audioTracks.findIndex((tr) => matchesAudioPref(want, tr.lang, tr.name));
              if (hit >= 0) hls.audioTrack = hit;
            }
          });
          hls.on(Hls.Events.SUBTITLE_TRACKS_UPDATED, () => {
            if (!cancelled && hlsRef.current === hls) setTrackTick((x) => x + 1);
          });
          hls.on(Hls.Events.ERROR, (_e, data) => {
            if (cancelled || hlsRef.current !== hls || !data.fatal) return;
            const code = (data as { response?: { code?: number } }).response?.code;
            if (type === 'unknown' && !startedRef.current && data.details === Hls.ErrorDetails.MANIFEST_PARSING_ERROR) {
              destroyHls();
              void fetch(url, { method: 'GET', headers: { range: 'bytes=0-0' } })
                .then(async (probe) => {
                  const ct = (probe.headers.get('content-type') ?? '').toLowerCase();
                  try { await probe.body?.cancel(); } catch { /* ignore */ }
                  if (cancelled) return;
                  if (ct.includes('mp2t')) { await startMpegTs(); return; }
                  video.src = url; tryStartPlay();
                })
                .catch(() => void handleFatalPlaybackError(code, data.details));
              return;
            }
            if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
              if (!proxied && !directProxyRetriedRef.current && (!code || code === 0)) {
                void handleFatalPlaybackError(code, data.details, 'network');
                return;
              }
              if ((code && code >= 400) || (live && startedRef.current)) { void handleFatalPlaybackError(code, data.details, 'network'); return; }
              const retryAfter = (ms: number): void => {
                window.clearTimeout(netRetryTimer);
                netRetryTimer = window.setTimeout(() => { if (!cancelled && hlsRef.current === hls) hls.startLoad(); }, ms);
              };
              if (!startedRef.current) {
                if (++hlsNetRetriesRef.current <= 2) retryAfter(600);
                else void handleFatalPlaybackError(code, data.details, 'network');
              } else {
                const now = Date.now();
                if (now - midNetErrRef.current.lastAt > 45_000) midNetErrRef.current.count = 0;
                midNetErrRef.current.lastAt = now;
                if (++midNetErrRef.current.count <= 3) retryAfter([600, 1500, 3000][midNetErrRef.current.count - 1]);
                else void handleFatalPlaybackError(code, data.details, 'network');
              }
            } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
              // Disguised / junk-prefixed segments: route through the unpacking proxy relay first
              if (data.details === 'fragParsingError' && !proxied && tryDirectProxyFallback()) return;
              const now = Date.now();
              if (now - mediaErrRef.current.lastAt > 60_000) mediaErrRef.current.count = 0;
              mediaErrRef.current.lastAt = now;
              const n = ++mediaErrRef.current.count;
              if (n === 1) hls.recoverMediaError();
              else if (n === 2) { hls.swapAudioCodec(); hls.recoverMediaError(); }
              else if (data.details === 'fragParsingError') {
                void handleFatalPlaybackError(code, 'This stream sends segments the in-app player cannot parse (fragParsingError) — try another source or an External Player.', 'decode');
              }
              else void handleFatalPlaybackError(code, data.details, 'decode');
            } else {
              void handleFatalPlaybackError(code, data.details);
            }
          });
          return;
        }
        if (video.canPlayType('application/vnd.apple.mpegurl') || video.canPlayType('application/x-mpegurl')) {
          video.src = url; tryStartPlay(); return;
        }
      }

      if (type === 'dash') {
        const rawDash = await loadDash();
        if (cancelled) return;
        type DashPlayer = {
          initialize(v: HTMLVideoElement, u: string, auto: boolean): void;
          updateSettings?(s: Record<string, unknown>): void;
          on?(ev: string, cb: (e: { error?: { code?: number; message?: string } }) => void): void;
          destroy(): void;
        };
        const mod = ((rawDash as { default?: unknown }).default ?? rawDash) as {
          MediaPlayer?: (() => { create(): DashPlayer }) & { events?: { ERROR?: string } };
          create?: () => DashPlayer;
        };
        const player = typeof mod.MediaPlayer === 'function' ? mod.MediaPlayer().create() : mod.create?.();
        if (!player) { setError('This browser cannot play DASH streams.'); return; }
        destroyDash();
        dashRef.current = player;
        const lowMemTv = isLowMemoryTv();
        const memGb = typeof navigator !== 'undefined' ? Number((navigator as unknown as { deviceMemory?: number }).deviceMemory ?? 0) : 0;
        const strictLowRam = memGb > 0 && memGb <= 1;
        const qCap = maxQualityCap();
        const maxVideoBitrate = qCap === 1080 ? 12000 : qCap === 720 ? 5500 : qCap === 480 ? 2500 : -1;
        player.updateSettings?.({
          streaming: {
            lowLatencyEnabled: live,
            abr: {
              initialBitrate: { video: strictLowRam ? 12000 : 35000 },
              initialRepresentationRatio: { video: 1 },
              ...(maxVideoBitrate > 0 ? { maxBitrate: { video: maxVideoBitrate } } : {}),
              limitBitrateByPortal: false
            },
            buffer: { fastSwitchEnabled: true, bufferTimeAtTopQuality: lowMemTv ? 12 : 24 }
          }
        });
        const errEv = mod.MediaPlayer?.events?.ERROR ?? 'error';
        player.on?.(errEv, (ev) => {
          if (cancelled || dashRef.current !== player) return;
          void handleFatalPlaybackError(ev?.error?.code, ev?.error?.message ?? 'DASH playback error');
        });
        const dashStart = proxyResumeSecRef.current > 0.5
          ? proxyResumeSecRef.current
          : (!req.fromStart && !live && initialResumeRef.current > 2 ? initialResumeRef.current : 0);
        const dashUrl = dashStart > 2 && !url.includes('#') ? `${url}#t=${Math.floor(dashStart)}` : url;
        player.initialize(video, dashUrl, true);
        tryStartPlay();
        return;
      }
      if (type === 'ts') { await startMpegTs(); return; }
      const mp4Start = proxyResumeSecRef.current > 0.5
        ? proxyResumeSecRef.current
        : (!req.fromStart && !live && initialResumeRef.current > 2 ? initialResumeRef.current : 0);
      video.src = mp4Start > 2 && !url.includes('#') ? `${url}#t=${Math.floor(mp4Start)}` : url;
      tryStartPlay();
    };
    let exoWasPlaying = false;
    let exoEndedFired = false;
    let iosWasPlaying = false;
    let iosEndedFired = false;
    const onExoEvent = isTvClassic ? null : ((ev: Event): void => {
      if (cancelled || !exoActive) return;
      const d = (ev as CustomEvent<Record<string, unknown>>).detail;
      if (!d || typeof d !== 'object') return;
      const kind = String(d.kind ?? '');
      if (kind === 'state') {
        const pos = Number(d.time ?? 0) || 0;
        const dur = Number(d.duration ?? 0) || 0;
        const buf = Number(d.buffered ?? 0) || 0;
        const isPlay = Boolean(d.playing);
        const isBuf = Boolean(d.buffering);
        setPlaying((cur) => (cur === isPlay ? cur : isPlay));
        setBuffering((cur) => (cur === isBuf ? cur : isBuf));
        if (!isBuf && ((d.ready && !startedRef.current) || (isPlay && !exoWasPlaying))) onPlaying();
        if (isPlay) exoEndedFired = false;
        if (isPlay && !exoWasPlaying && req.imdb) punchRef.current('start');
        if (dur > 0) setDuration((cur) => (Math.abs(cur - dur) < 0.25 ? cur : dur));
        lastTimeRef.current = pos;
        lastDurRef.current = dur;
        const nowMs = Date.now();
        if (controlsVisibleRef.current || nowMs - lastUiTimeRef.current >= 950) {
          lastUiTimeRef.current = nowMs;
          setTime(pos);
          setBuffered(pos + buf);
        }
        if (cuesRef.current.length > 0) {
          const line = findCueBinary(cuesRef.current, pos - subStyleRef.current.timing);
          setSubText((cur) => (cur === line ? cur : line));
        }
        const secLine = findCueBinary(secCuesRef.current, pos - subStyleRef.current.timing);
        setSecSubText((cur) => (cur === secLine ? cur : secLine));
        if (loopARef.current !== null && loopBRef.current !== null && loopBRef.current > loopARef.current && pos >= loopBRef.current) {
          mediaSeek(loopARef.current);
        }
        const pausedNow = !isPlay && exoWasPlaying && !isBuf && !d.ended;
        exoWasPlaying = isPlay;
        if (pausedNow) {
          if (req.imdb) punchRef.current('pause');
          persistProgressRef.current(pos, dur, true);
        } else {
          persistProgressRef.current(pos, dur, false);
        }
        if (d.ended && !exoEndedFired) {
          exoEndedFired = true;
          handleNativeEndedRef.current(dur);
        }
      } else if (kind === 'tracks') {
        const rawLvls = Array.isArray(d.levels) ? (d.levels as Array<Record<string, unknown>>) : [];
        setLevels(rawLvls.map((l) => ({
          height: Number(l.height ?? 0) || 0,
          width: Number(l.width ?? 0) || 0,
          bitrate: Number(l.bitrate ?? 0) || 0,
          frameRate: Number(l.frameRate ?? 0) || 0
        })) as unknown as Level[]);
        const rawAud = Array.isArray(d.audioTracks) ? (d.audioTracks as Array<Record<string, unknown>>) : [];
        setAudioTracks(rawAud.map((tr) => ({
          id: Number(tr.id ?? 0) || 0,
          name: String(tr.name ?? 'Audio'),
          lang: String(tr.lang ?? '')
        })));
        setAudioIdx(Number(d.selectedAudio ?? -1));
        if (Array.isArray(d.subtitleTracks)) {
          const rawSubs = d.subtitleTracks as Array<Record<string, unknown>>;
          setNativeSubTracks(rawSubs.map((tr) => ({
            id: Number(tr.id ?? 0) || 0,
            name: String(tr.name ?? 'Subtitle'),
            lang: String(tr.lang ?? '')
          })));
          setNativeSubIdx(Number(d.selectedSubtitle ?? -1));
        }
      } else if (kind === 'cues') {
        if (cuesRef.current.length === 0) {
          const line = String(d.text ?? '');
          setSubText((cur) => (cur === line ? cur : line));
        }
      } else if (kind === 'stats') {
        const w = Number(d.width ?? 0) || 0;
        const h = Number(d.height ?? 0) || 0;
        const fps = Number(d.fps ?? 0) || 0;
        if (fps > 0) setMeasuredFps(fps);
        setStats({
          w, h, fps,
          bitrate: Number(d.bitrate ?? 0) || 0,
          buffer: Number(d.buffer ?? 0) || 0,
          dropped: 0,
          codec: String(d.codec ?? '') || undefined,
          net: Number(d.netKbps ?? 0) || undefined
        });
        const bps = Number(d.netBps ?? 0) || 0;
        if (bps > 0) setDlSpeed(fmtSpeedBps(bps));
      } else if (kind === 'error') {
        const msg = String(d.message ?? 'Hardware player error');
        const code = Number(d.code ?? 0) || undefined;
        const curChain = ui.get().browseChain;
        const hasAlternateSource =
          Boolean(req.backups?.some((b) => b.url !== req.url)) ||
          Boolean(req.raceContext && !req.autoReRaced) ||
          Boolean(curChain && curChain.idx + 1 < curChain.sites.length);
        const isIoNetworkError = typeof code === 'number' && code >= 2000 && code < 3000;
        if (!startedRef.current && !hasAlternateSource && !isIoNetworkError) {
          stopExoOnce();
          setExoFallback(true);
          toast('Hardware decoder error — switching to WebView player…', 'info');
          return;
        }
        stopExoOnce();
        void handleFatalPlaybackError(undefined, msg, isIoNetworkError ? 'network' : undefined);
      }
    });
    const onIosAvEvent = isTvClassic ? null : ((ev: Event): void => {
      if (cancelled || !iosAvActive) return;
      const d = (ev as CustomEvent<Record<string, unknown>>).detail;
      if (!d || typeof d !== 'object') return;
      const kind = String(d.type ?? '');
      if (kind === 'state') {
        const pos = Number(d.time ?? 0) || 0;
        const dur = Number(d.duration ?? 0) || 0;
        const isPlay = Boolean(d.playing);
        const isBuf = Boolean(d.buffering);
        setPlaying((cur) => (cur === isPlay ? cur : isPlay));
        setBuffering((cur) => (cur === isBuf ? cur : isBuf));
        if (isPlay) {
          iosEndedFired = false;
          if (!startedRef.current || !iosWasPlaying) onPlaying();
        }
        if (isPlay && !iosWasPlaying && req.imdb) punchRef.current('start');
        if (dur > 0) setDuration((cur) => (Math.abs(cur - dur) < 0.25 ? cur : dur));
        lastTimeRef.current = pos;
        lastDurRef.current = dur;
        const nowMs = Date.now();
        if (controlsVisibleRef.current || nowMs - lastUiTimeRef.current >= 950) {
          lastUiTimeRef.current = nowMs;
          setTime(pos);
        }
        if (cuesRef.current.length > 0) {
          const line = findCueBinary(cuesRef.current, pos - subStyleRef.current.timing);
          setSubText((cur) => (cur === line ? cur : line));
        }
        const secLine = findCueBinary(secCuesRef.current, pos - subStyleRef.current.timing);
        setSecSubText((cur) => (cur === secLine ? cur : secLine));
        if (loopARef.current !== null && loopBRef.current !== null && loopBRef.current > loopARef.current && pos >= loopBRef.current) {
          mediaSeek(loopARef.current);
        }
        const pausedNow = !isPlay && iosWasPlaying && !isBuf;
        iosWasPlaying = isPlay;
        if (pausedNow) {
          if (req.imdb) punchRef.current('pause');
          persistProgressRef.current(pos, dur, true);
        } else {
          persistProgressRef.current(pos, dur, false);
        }
      } else if (kind === 'tracks') {
        if (Array.isArray(d.audioTracks)) {
          const rawAud = d.audioTracks as Array<Record<string, unknown>>;
          setAudioTracks(rawAud.map((tr) => ({
            id: Number(tr.id ?? 0) || 0,
            name: String(tr.name ?? 'Audio'),
            lang: String(tr.lang ?? '')
          })));
          setAudioIdx(Number(d.selectedAudio ?? -1));
        }
        if (Array.isArray(d.subtitleTracks)) {
          const rawSubs = d.subtitleTracks as Array<Record<string, unknown>>;
          setNativeSubTracks(rawSubs.map((tr) => ({
            id: Number(tr.id ?? 0) || 0,
            name: String(tr.name ?? 'Subtitle'),
            lang: String(tr.lang ?? '')
          })));
          setNativeSubIdx(Number(d.selectedSubtitle ?? -1));
        }
      } else if (kind === 'pip') {
        const active = Boolean(d.pipActive);
        setNativePip(active);
        setInPip(active);
      } else if (kind === 'ended') {
        iosWasPlaying = false;
        if (!iosEndedFired) {
          iosEndedFired = true;
          handleNativeEndedRef.current(Number(d.duration ?? 0) || lastDurRef.current);
        }
      } else if (kind === 'error') {
        const msg = String(d.error ?? 'AVPlayer error');
        const curChain = ui.get().browseChain;
        const hasAlternateSource =
          Boolean(req.backups?.some((b) => b.url !== req.url)) ||
          Boolean(req.raceContext && !req.autoReRaced) ||
          Boolean(curChain && curChain.idx + 1 < curChain.sites.length);
        if (!startedRef.current && !hasAlternateSource) {
          stopIosAvOnce();
          setIosAvFallback(true);
          return;
        }
        stopIosAvOnce();
        void handleFatalPlaybackError(undefined, msg);
      }
    });
    if (!isTvClassic && exoActive && onExoEvent) window.addEventListener('easyplay:exo', onExoEvent);
    if (!isTvClassic && iosAvActive && onIosAvEvent) window.addEventListener('easyplay:av', onIosAvEvent);
    void attach().catch((err: Error) => { if (!cancelled) setError(err.message); });

    return () => {
      cancelled = true;
      if (!isTvClassic && (exoActive || iosAvActive) && hasPlayedRef.current && lastTimeRef.current >= 2 && lastDurRef.current > 0) {
        persistProgressRef.current(lastTimeRef.current, lastDurRef.current, true);
      }
      if (!isTvClassic && exoActive && onExoEvent) {
        window.removeEventListener('easyplay:exo', onExoEvent);
        stopExoOnce();
      }
      if (!isTvClassic && iosAvActive && onIosAvEvent) {
        window.removeEventListener('easyplay:av', onIosAvEvent);
        stopIosAvOnce();
      }
      window.clearTimeout(retryTimerRef.current); window.clearTimeout(netRetryTimer); clearStallWatch(); stopStallWatchdog();
      video.removeEventListener('canplay', kick); video.removeEventListener('loadedmetadata', onLoadedMeta);
      video.removeEventListener('loadeddata', onLoadedData); video.removeEventListener('waiting', onStallWatch);
      video.removeEventListener('play', onPlayResumeWatch);
      video.removeEventListener('playing', clearStallWatch); video.removeEventListener('playing', onPlaying);
      video.removeEventListener('pause', stopStallWatchdog); video.removeEventListener('ended', stopStallWatchdog);
      video.removeEventListener('error', onVideoError);
      destroyMpegts();
      destroyHls();
      destroyDash();
      video.removeAttribute('src');
      try { video.load(); } catch { /* ignore */ }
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
        introAutoskip?: boolean; swipeControls?: boolean; autoPip?: boolean; audioLanguage?: string;
        maxQuality?: number; defaultVolumeBoost?: number; defaultDialogBoost?: boolean;
        autoPlayProfile?: { avoidDolbyVision?: boolean };
      };
      setIntroAutoskip(Boolean(s.introAutoskip));
      swipeEnabledRef.current = s.swipeControls !== false;
      autoPipRef.current = s.autoPip !== false;
      if ((videoRef.current && !videoRef.current.paused) || ((exoActiveRef.current || iosAvActiveRef.current) && playingRef.current)) {
        nativeAndroidBridge()?.setPlaybackActive?.(true, autoPipRef.current);
      }
      if (s.autoPlayProfile && typeof s.autoPlayProfile === 'object') {
        nativeAndroidBridge()?.setAvoidDolbyVision?.(Boolean(s.autoPlayProfile.avoidDolbyVision));
      }
      const prefLang = String(s.audioLanguage ?? '').trim();
      prefAudioLangRef.current = prefLang;
      if (prefLang && hlsRef.current && Array.isArray(hlsRef.current.audioTracks) && hlsRef.current.audioTracks.length > 1) {
        const want = prefLang.toLowerCase();
        const idx = hlsRef.current.audioTracks.findIndex((tr) => (tr.lang ?? '').toLowerCase().startsWith(want) || (tr.name ?? '').toLowerCase().includes(want));
        if (idx >= 0 && hlsRef.current.audioTrack !== idx) {
          hlsRef.current.audioTrack = idx;
          setAudioIdx(idx);
        }
      }
      if (s.maxQuality != null && hlsRef.current) capAutoLevel(hlsRef.current, hlsRef.current.levels ?? [], maxQualityCap(s.maxQuality));
      const savedEnhance = lsJson<Partial<EnhanceSettings> | null>(ENHANCE_STORAGE_KEY, null);
      const defBoost = Number(s.defaultVolumeBoost ?? 100);
      if (isFinite(defBoost) && defBoost > 100 && (!savedEnhance || savedEnhance.boost === undefined || savedEnhance.boost === 100)) {
        applyBoost(defBoost, false);
      }
      if (s.defaultDialogBoost) setDspCfg((cur) => (cur.dialogueBoost ? cur : { ...cur, dialogueBoost: true }));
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
    if (resumeAt > 0 && (exoActive || iosAvActive || (videoRef.current && isFinite(videoRef.current.duration)))) {
      mediaSeek(resumeAt);
      toast(`${t('pl.resumed')} ${fmt(resumeAt)}`);
      setResumeAt(0);
    }
  }, [resumeAt, duration, exoActive, iosAvActive]);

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

  const handlePlayerBack = useCallback((): void => {
    if (isFs && nativeAndroidBridge()) {
      // Android fullscreen is immersive + landscape (no DOM fullscreen), so Back leaves it first.
      setIsFs(false);
      try { nativeAndroidBridge()?.setOrientation?.('auto'); } catch { /* ignore */ }
      try { (screen.orientation as { unlock?: () => void } | undefined)?.unlock?.(); } catch { /* ignore */ }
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
    const bump = (): void => {
      setControlsVisible(true);
      if (!exoActiveRef.current && !iosAvActiveRef.current && videoRef.current) setTime(videoRef.current.currentTime);
      window.clearTimeout(timer);
      if (ready && menu === 'none' && !episodesOpen && !partyOpen && !epgOpen) {
        timer = window.setTimeout(() => setControlsVisible(false), 3500);
      }
    };
    bumpControlsRef.current = bump;
    bump();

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
      const navOverlay = menu !== 'none' || episodesOpen || partyOpen || epgOpen || Boolean(error) || upNextSec !== null;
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

      if ([MEDIA.playPauseTizen, MEDIA.playPauseStd, MEDIA.play].includes(code) || ['MediaPlayPause', 'MediaPlay', ' ', 'k'].includes(k)) {
        ev.preventDefault(); mediaTogglePlay();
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
      } else if (!navOverlay && (k === 'c' || k === 'C')) {
        ev.preventDefault(); setMenu((m) => (m === 'subs' ? 'none' : 'subs'));
      } else if (!navOverlay && (k === 's' || k === 'S')) {
        ev.preventDefault(); setMenu((m) => (m === 'servers' ? 'none' : 'servers'));
      } else if (k === 'm') {
        mediaToggleMute();
      } else if (k === 'f') {
        void toggleFullscreen();
      } else if (!navOverlay && (k === 'p' || k === 'P')) {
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
  }, [menu, live, onClose, ready, episodesOpen, partyOpen, epgOpen, error, upNextSec, req.channels, req.channelId, req.url, handlePlayerBack]);

  useEffect(() => {
    return () => {
      window.clearTimeout(zapTimerRef.current);
      zapTimerRef.current = 0;
      zapDigitsRef.current = '';
      setZapDigits('');
    };
  }, [req.channelId, req.url]);

  useEffect(() => {
    if (exoActive) {
      nativeAndroidBridge()?.exoSetVolume?.(muted ? 0 : volume, boostRef.current);
      return;
    }
    if (iosAvActive) {
      iosNativeBridge()?.avSetVolume?.(muted ? 0 : volume);
      return;
    }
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
    const curUrl = urlRef.current;
    const isLocalOrBlob =
      curUrl.startsWith('blob:') ||
      curUrl.indexOf('/api/local/stream/') >= 0 ||
      curUrl.indexOf('/api/downloads/') >= 0;
    if (!proxiedRef.current && !isLocalOrBlob && /^https?:/i.test(curUrl) && !curUrl.startsWith(window.location.origin)) {
      proxyRetryRef.current = true; directProxyRetriedRef.current = true; setForcedProxy(true); return;
    }
    const video = videoRef.current;
    if (!video) return;
    if (rack.attach(video)) {
      rack.apply(dspCfgRef.current, volumeRef.current, softwareVolumeRef.current);
    }
  };

  const updateVideoCfg = (patch: Partial<VideoEnhanceConfig>): void => {
    enhanceTouchedRef.current = true;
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

  const updateDspCfg = (patch: Partial<AudioDspConfig>, markTouched = true): void => {
    if (markTouched) enhanceTouchedRef.current = true;
    setDspCfg((cur) => {
      const next: AudioDspConfig = { ...cur, ...patch };
      boostRef.current = next.boost;
      dspCfgRef.current = next;
      saveAudioDsp(next);
      return next;
    });
  };

  const applyVolume = (nextVol: number, unmute = true): void => {
    const clamped = clamp(nextVol, 0, 1);
    volumeRef.current = clamped; setVolume(clamped);
    if (exoActiveRef.current) {
      const nextMuted = !(unmute && clamped > 0);
      mutedRef.current = nextMuted;
      setMuted(nextMuted);
      nativeAndroidBridge()?.exoSetVolume?.(nextMuted ? 0 : clamped, boostRef.current);
      return;
    }
    if (iosAvActiveRef.current) {
      const nextMuted = !(unmute && clamped > 0);
      mutedRef.current = nextMuted;
      setMuted(nextMuted);
      iosNativeBridge()?.avSetVolume?.(nextMuted ? 0 : clamped);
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

  const applyBoost = (next: number, markTouched = true): void => {
    const clamped = clamp(Math.round(next), 100, 300);
    boostRef.current = clamped;
    updateDspCfg({ boost: clamped }, markTouched);
    if (exoActiveRef.current) {
      nativeAndroidBridge()?.exoSetVolume?.(muted ? 0 : volumeRef.current, clamped);
      return;
    }
    if (clamped > 100) ensureAudioChain();
    syncGain();
  };

  useEffect(() => {
    if (live) return;
    if (exoActive) { nativeAndroidBridge()?.exoSetSpeed?.(speed); return; }
    if (iosAvActive) { iosNativeBridge()?.avSetRate?.(speed); return; }
    const v = videoRef.current;
    if (!v) return;
    v.playbackRate = speed;
    const applyRate = (): void => { v.playbackRate = speed; };
    v.addEventListener('loadedmetadata', applyRate);
    return () => v.removeEventListener('loadedmetadata', applyRate);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [speed, exoActive, iosAvActive]);

  useEffect(() => {
    const saved = lsJson<Partial<EnhanceSettings> | null>(ENHANCE_STORAGE_KEY, null);
    if (saved) {
      const n = (v: unknown, d: number) => (typeof v === 'number' && isFinite(v) ? v : d);
      const sp = n(saved.speed, 1);
      setSpeed(SPEEDS.includes(sp) ? sp : 1);
    }
    const z = lsGet('easyplay.zoom') as Zoom | null;
    if (z && ZOOM_ORDER.indexOf(z) >= 0) setZoom(z);
    setDebug(lsGet('easyplay.debug') === '1');
    void tvNativeBridge().getDisplayCaps().then(setTvCaps).catch(() => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (enhanceTouchedRef.current) lsSet(ENHANCE_STORAGE_KEY, JSON.stringify({ brightness, contrast, saturation, hue, boost, speed }));
  }, [brightness, contrast, saturation, hue, boost, speed]);
  useEffect(() => { lsSet(SUB_STYLE_KEY, JSON.stringify(subStyle)); }, [subStyle]);
  useEffect(() => {
    lsSet('easyplay.zoom', zoom);
    lsSet('easyplay.debug', debug ? '1' : '0');
    const nativeMode = zoom === 'crop' ? 'crop' : zoom === 'stretch' ? 'stretch' : 'fit';
    if (exoActive) nativeAndroidBridge()?.exoSetZoom?.(nativeMode);
    if (iosAvActive) iosNativeBridge()?.avSetZoom?.(nativeMode);
  }, [zoom, debug, exoActive, iosAvActive]);
  useEffect(() => {
    lsSet('easyplay.frameRateMatch', frameRateMatch ? '1' : '0');
    if (exoActive) nativeAndroidBridge()?.exoSetFrameRateMatch?.(frameRateMatch);
  }, [frameRateMatch, exoActive]);

  /* Sync Pro Audio DSP Rack (lazily attached only when enabled or boost > 100%) & Android ExoPlayer */
  useEffect(() => {
    boostRef.current = dspCfg.boost;
    if (exoActive) {
      nativeAndroidBridge()?.exoSetVolume?.(muted ? 0 : volumeRef.current, dspCfg.boost);
      syncAndroidAudioDsp(dspCfg);
      return;
    }
    if (!isDspActive(dspCfg, softwareVolumeRef.current) && !dspRackRef.current?.isAttached()) return;
    ensureAudioChain();
    dspRackRef.current?.apply(dspCfg, volumeRef.current, softwareVolumeRef.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dspCfg, proxied, exoActive, muted]);

  /* Ambient Cinema Glow sampler (auto-disabled on TV/low-RAM; zero cost when off) */
  useEffect(() => {
    if (!videoCfg.ambientGlow || lowMemTv || !playing || exoActive || iosAvActive) {
      if (!videoCfg.ambientGlow || lowMemTv) setAmbientRgb('');
      return;
    }
    let canvas: HTMLCanvasElement | null = null;
    let ctx2d: CanvasRenderingContext2D | null = null;
    try {
      canvas = document.createElement('canvas');
      canvas.width = 16;
      canvas.height = 9;
      ctx2d = canvas.getContext('2d', { willReadFrequently: true });
    } catch {
      return;
    }
    if (!ctx2d) return;
    const sample = (): void => {
      const v = videoRef.current;
      if (!v || v.readyState < 2 || v.paused || !ctx2d) return;
      try {
        ctx2d.drawImage(v, 0, 0, 16, 9);
        const data = ctx2d.getImageData(0, 0, 16, 9).data;
        let r = 0, g = 0, b = 0, n = 0;
        for (let i = 0; i < data.length; i += 16) {
          r += data[i]; g += data[i + 1]; b += data[i + 2]; n += 1;
        }
        if (n > 0) setAmbientRgb(`${Math.round(r / n)}, ${Math.round(g / n)}, ${Math.round(b / n)}`);
      } catch {
        // Cross-origin canvas without CORS — keep gentle accent fallback
        setAmbientRgb('96, 120, 220');
      }
    };
    sample();
    const tmr = window.setInterval(sample, 700);
    return () => window.clearInterval(tmr);
  }, [videoCfg.ambientGlow, lowMemTv, playing, exoActive, iosAvActive]);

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
      nativeAndroidBridge()?.setImmersive?.(false);
      nativeAndroidBridge()?.setScreenBrightness?.(-1);
      nativeAndroidBridge()?.setOrientation?.('auto');
      iosNativeBridge()?.avSetBrightness?.(-1);
      try { (screen.orientation as { unlock?: () => void } | undefined)?.unlock?.(); } catch { /* ignore */ }
    };
  }, []);

  useEffect(() => {
    const updateFs = (): void => {
      const desktop = desktopBridge();
      if (desktop?.isFullscreen) void desktop.isFullscreen().then(setIsFs).catch(() => undefined);
      else setIsFs(Boolean(document.fullscreenElement || (document as Document & { webkitFullscreenElement?: Element | null }).webkitFullscreenElement));
    };
    updateFs();
    document.addEventListener('fullscreenchange', updateFs);
    document.addEventListener('webkitfullscreenchange', updateFs);
    return () => { document.removeEventListener('fullscreenchange', updateFs); document.removeEventListener('webkitfullscreenchange', updateFs); };
  }, []);

  useEffect(() => {
    const v = videoRef.current as (HTMLVideoElement & { webkitShowPlaybackTargetPicker?: () => void; webkitDisplayingFullscreen?: boolean }) | null;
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
    checkAir();
    v.addEventListener('webkitplaybacktargetavailabilitychanged', onAvail);
    v.addEventListener('webkitbeginfullscreen', onWebkitFs);
    v.addEventListener('webkitendfullscreen', onWebkitFs);
    return () => {
      v.removeEventListener('webkitplaybacktargetavailabilitychanged', onAvail);
      v.removeEventListener('webkitbeginfullscreen', onWebkitFs);
      v.removeEventListener('webkitendfullscreen', onWebkitFs);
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
    openPlayer({ ...req, url: fresh.url, type: fresh.type as StreamType, headers: fresh.headers, fromStart: undefined });
  }, [pendingSwitch, siteNow, req]);

  useEffect(() => {
    if (!debug) return;
    if (exoActive || iosAvActive) return;
    const tick = (): void => {
      const v = videoRef.current;
      if (!v) return;
      const q = v.getVideoPlaybackQuality?.(), level = levels[levelIdx >= 0 ? levelIdx : 0];
      setStats({
        w: v.videoWidth, h: v.videoHeight,
        fps: Math.round(Number((level as unknown as { frameRate?: number })?.frameRate ?? 0)),
        bitrate: Math.round((level?.bitrate ?? 0) / 1000),
        buffer: Math.max(0, (v.buffered.length ? v.buffered.end(v.buffered.length - 1) : 0) - v.currentTime),
        dropped: q?.droppedVideoFrames ?? 0,
        codec: String((level as unknown as { codecs?: string })?.codecs ?? '') || undefined,
        net: Math.round((hlsRef.current?.bandwidthEstimate ?? 0) / 1000)
      });
    };
    tick();
    const tmr = window.setInterval(tick, 1000);
    return () => window.clearInterval(tmr);
  }, [debug, levels, levelIdx, exoActive, iosAvActive]);

  const activeSubText = (v: HTMLVideoElement, at: number): string => {
    const want = at - subStyle.timing;
    if (cues.length) return findCueBinary(cues, want);
    for (let i = 0; i < v.textTracks.length; i++) {
      const tr = v.textTracks[i];
      if (tr.mode === 'disabled' || !tr.cues) continue;
      for (let j = 0; j < tr.cues.length; j++) {
        const cue = tr.cues[j] as VTTCue;
        if (want >= cue.startTime && want <= cue.endTime) return String(cue.text ?? '');
      }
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
      const want = String(s.autoSubsLang || (s.autoSubs ? (s.preferredLanguage || 'en') : '')).split(',')[0].trim().toLowerCase();
      if (!want) { autoSubsDoneRef.current = true; return; }
      const wantName = AUTO_SUB_LANG_NAMES[want] ?? want;
      const matchesLang = (lang?: string, label?: string): boolean => {
        const l = (lang ?? '').toLowerCase(), lb = (label ?? '').toLowerCase();
        return l === want || l.startsWith(want) || lb === want || lb.includes(wantName);
      };
      const sitePick = pageSubtitles.find((sub) => matchesLang(sub.lang, sub.label));
      if (sitePick) {
        const vtt = await api.subs.proxyVtt(sitePick.url, req.headers).catch(() => '');
        if (!cancelled && !autoSubsDoneRef.current && vtt) {
          autoSubsDoneRef.current = true;
          applyVttCues(vtt, `site:${sitePick.url}`, `${sitePick.label} (site)`, sitePick.label, 'info');
          return;
        }
      }
      const v = videoRef.current;
      if (v) {
        for (let i = 0; i < v.textTracks.length; i++) {
          const tr = v.textTracks[i];
          if ((tr.kind === 'subtitles' || tr.kind === 'captions') && matchesLang(tr.language, tr.label)) {
            autoSubsDoneRef.current = true;
            pickTrack(i);
            toast(`${t('pl.subs')}: ${tr.label || tr.language || wantName}`, 'info');
            return;
          }
        }
      }
      if (!req.imdb || autoSearchTriedRef.current) return;
      autoSearchTriedRef.current = true;
      const list = await api.subs.search(req.title, req.season, req.episode, req.imdb, want).catch(() => []);
      if (cancelled || autoSubsDoneRef.current || !list.length) return;
      const pick = list.find((c) => matchesLang(c.language, c.title)) || list[0];
      const vtt = await api.subs.vtt(pick.id).catch(() => '');
      if (!cancelled && vtt && !autoSubsDoneRef.current) {
        autoSubsDoneRef.current = true;
        applyVttCues(vtt, `ext:${pick.id}`, `${pick.language} · ${pick.provider}`, `${pick.language} (${pick.provider})`, 'info');
      }
    }).catch(() => undefined);
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [req.url, req.imdb, req.title, req.season, req.episode, pageSubKey, trackTick]);

  /* Touch gestures: hold 2×, left drag brightness, right drag volume, double-tap ±10s, tap controls */
  useEffect(() => {
    const shell = shellRef.current;
    if (!shell) return;
    const IGNORE_SEL = 'button, input, select, textarea, a, .p-seek, .p-menu, .p-episodes, .p-party, .p-epg-drawer, .p-unmute-pill';
    let start: { id: number; x: number; y: number; side: 'l' | 'r'; rH: number; rW: number; rL: number } | null = null;
    let holdTimer: number | undefined, gestureClearTimer: number | undefined;
    let boosted = false, dragged = false, base = 0, lastTap = { at: 0, x: 0 };

    const markDidGesture = (ms = 280): void => {
      didGestureRef.current = true;
      window.clearTimeout(gestureClearTimer);
      gestureClearTimer = window.setTimeout(() => { didGestureRef.current = false; }, ms);
    };
    const down = (e: PointerEvent): void => {
      if (e.pointerType === 'mouse' || !e.isPrimary || (e.target as HTMLElement | null)?.closest(IGNORE_SEL)) return;
      const r = shell.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return;
      const side: 'l' | 'r' = e.clientX - r.left < r.width / 2 ? 'l' : 'r';
      start = { id: e.pointerId, x: e.clientX, y: e.clientY, side, rH: r.height, rW: r.width, rL: r.left };
      dragged = false; boosted = false;
      base = side === 'l' ? brightnessRef.current : volumeRef.current;
      try { shell.setPointerCapture?.(e.pointerId); } catch { /* optional */ }
      holdTimer = window.setTimeout(() => {
        const v = videoRef.current;
        if (!start || dragged || (!v && !exoActiveRef.current && !iosAvActiveRef.current)) return;
        boosted = true; didGestureRef.current = true;
        if (exoActiveRef.current) nativeAndroidBridge()?.exoSetSpeed?.(2);
        else if (iosAvActiveRef.current) iosNativeBridge()?.avSetRate?.(2);
        else if (v) v.playbackRate = 2;
        showHud('2× Speed');
      }, 400);
    };
    const move = (e: PointerEvent): void => {
      if (!start || e.pointerId !== start.id) return;
      const dx = e.clientX - start.x, dy = start.y - e.clientY;
      if (!dragged && Math.abs(dy) >= 12 && Math.abs(dy) >= Math.abs(dx) * 0.9) {
        dragged = true; didGestureRef.current = true; window.clearTimeout(holdTimer);
        if (boosted) {
          boosted = false;
          if (exoActiveRef.current) nativeAndroidBridge()?.exoSetSpeed?.(speedRef.current);
          else if (iosAvActiveRef.current) iosNativeBridge()?.avSetRate?.(speedRef.current);
          else if (videoRef.current) videoRef.current.playbackRate = speedRef.current;
        }
      }
      if (!dragged || !swipeEnabledRef.current) return;
      const span = Math.max(180, start.rH * 0.55);
      if (start.side === 'l') {
        const next = clamp(Math.round(base + (dy / span) * 120), 20, 140);
        brightnessRef.current = next; enhanceTouchedRef.current = true;
        const hwLevel = clamp((next - 20) / 120, 0.02, 1);
        if (exoActiveRef.current) nativeAndroidBridge()?.setScreenBrightness?.(hwLevel);
        if (iosAvActiveRef.current) iosNativeBridge()?.avSetBrightness?.(hwLevel);
        setVideoCfg((cur) => { const upd = { ...cur, preset: 'custom' as VideoPresetId, brightness: next }; saveVideoEnhance(upd); return upd; });
        showGesture('brightness', next);
      } else {
        const next = clamp(base + dy / span, 0, 1);
        applyVolume(next, true); showGesture('volume', Math.round(next * 100));
      }
    };
    const finish = (e: PointerEvent, canceled: boolean): void => {
      if (!start || e.pointerId !== start.id) return;
      window.clearTimeout(holdTimer);
      try { shell.releasePointerCapture?.(e.pointerId); } catch { /* ignore */ }
      const v = videoRef.current;
      if (boosted) {
        if (exoActiveRef.current) nativeAndroidBridge()?.exoSetSpeed?.(speedRef.current);
        else if (iosAvActiveRef.current) iosNativeBridge()?.avSetRate?.(speedRef.current);
        else if (v) v.playbackRate = speedRef.current;
      }
      const wasGesture = dragged || boosted, info = start;
      start = null; boosted = false; dragged = false;
      if (canceled) return;
      if (wasGesture) { markDidGesture(280); return; }
      markDidGesture(320);
      if (autoplayMutedRef.current) applyVolume(volumeRef.current > 0 ? volumeRef.current : 1, true);
      const now = Date.now(), frac = info.rW > 0 ? (e.clientX - info.rL) / info.rW : 0.5;
      if (!liveRef.current && now - lastTap.at < 280 && Math.abs(e.clientX - lastTap.x) < 90 && (frac < 0.4 || frac > 0.6)) {
        lastTap = { at: 0, x: 0 };
        const delta = frac < 0.4 ? -10 : 10;
        if (exoActiveRef.current || iosAvActiveRef.current) {
          mediaSeek(lastTimeRef.current + delta);
          showHud(delta > 0 ? '+10s' : '-10s');
        } else if (v) {
          mediaSeek(v.currentTime + delta);
          showHud(delta > 0 ? '+10s' : '-10s');
        }
        return;
      }
      lastTap = { at: now, x: e.clientX };
      setControlsVisible((c) => !c);
    };
    const onUp = (e: PointerEvent) => finish(e, false), onCancel = (e: PointerEvent) => finish(e, true);
    const onTouchMove = (e: TouchEvent) => {
      if (!(e.target as HTMLElement | null)?.closest('.p-menu, .p-episodes, .p-seek, input, select, textarea') && e.touches.length === 1 && start) e.preventDefault();
    };
    shell.addEventListener('pointerdown', down); shell.addEventListener('pointermove', move);
    shell.addEventListener('pointerup', onUp); shell.addEventListener('pointercancel', onCancel);
    shell.addEventListener('touchmove', onTouchMove, { passive: false });
    return () => {
      window.clearTimeout(holdTimer); window.clearTimeout(gestureClearTimer);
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
    setCues([]); setActiveSubKey('');
    setCueSource(index >= 0 ? v.textTracks[index]?.label || v.textTracks[index]?.language || `Track ${index + 1}` : '');
    setMenu('none');
  };

  const loadSiteSubtitle = async (sub: SiteSubtitle, slot: 'primary' | 'secondary' = 'primary'): Promise<void> => {
    try {
      applyVttCues(await api.subs.proxyVtt(sub.url, req.headers), `site:${sub.url}`, `${sub.label} (site)`, sub.label, 'ok', slot === 'primary', slot);
    } catch (err) { toast((err as Error).message, 'error'); }
  };

  const loadExternal = async (id: string, title: string, slot: 'primary' | 'secondary' = 'primary'): Promise<void> => {
    try {
      applyVttCues(await api.subs.vtt(id), `ext:${id}`, title, title, 'ok', slot === 'primary', slot);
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
    if (isTvClassic) return;
    const desktop = desktopBridge();
    if (desktop?.toggleFullscreen) { void desktop.toggleFullscreen(); return; }
    const el = shellRef.current as (HTMLDivElement & { webkitRequestFullscreen?: () => Promise<void> | void }) | null;
    const doc = document as Document & { webkitFullscreenElement?: Element | null; webkitExitFullscreen?: () => Promise<void> | void };
    const isTouch = Boolean(nativeAndroidBridge() || (typeof window !== 'undefined' && window.matchMedia?.('(pointer: coarse)')?.matches));
    const setOrient = (entering: boolean): void => {
      if (!isTouch) return;
      try {
        nativeAndroidBridge()?.setOrientation?.(entering ? 'landscape' : 'auto');
        const so = screen.orientation as { lock?: (m: string) => Promise<void>; unlock?: () => void } | undefined;
        if (entering) void so?.lock?.('landscape')?.catch?.(() => undefined); else so?.unlock?.();
      } catch { /* unsupported */ }
    };
    const android = nativeAndroidBridge();
    const iosNative = iosAvActiveRef.current ? iosNativeBridge() : null;
    // WebView fullscreen moves the page into a separate surface that sits above the native
    // ExoPlayer/AVPlayer layer -> black picture with audio. Use the shell's immersive/landscape
    // state instead whenever a native player owns the video.
    if (!isTvClassic && (android || iosNative)) {
      const next = !isFs;
      setIsFs(next);
      setOrient(next);
      try { android?.setImmersive?.(true); } catch { /* ignore */ }
      if (next) { bumpControlsRef.current(); setControlsVisible(true); }
      return;
    }
    if (doc.fullscreenElement || doc.webkitFullscreenElement) {
      setOrient(false);
      if (typeof doc.exitFullscreen === 'function') void doc.exitFullscreen().catch(() => undefined);
      else doc.webkitExitFullscreen?.();
      return;
    }
    const v = videoRef.current as (HTMLVideoElement & { webkitEnterFullscreen?: () => void }) | null;
    setOrient(true);
    if (el && typeof el.requestFullscreen === 'function') void el.requestFullscreen().catch(() => v?.webkitEnterFullscreen?.());
    else if (el && typeof el.webkitRequestFullscreen === 'function') void Promise.resolve(el.webkitRequestFullscreen()).catch(() => undefined);
    else v?.webkitEnterFullscreen?.();
  };

  const togglePip = useCallback(async (): Promise<void> => {
    if (isTvClassic) return;
    const ios = iosNativeBridge();
    if (iosAvActiveRef.current && ios?.avStartPiP) {
      ios.avStartPiP();
      return;
    }
    const v = videoRef.current as (HTMLVideoElement & {
      disablePictureInPicture?: boolean; webkitSupportsPresentationMode?: (m: string) => boolean;
      webkitSetPresentationMode?: (m: string) => void; webkitPresentationMode?: string;
    }) | null;
    if (!v) return;
    const android = nativeAndroidBridge();
    if (android?.enterPictureInPicture) {
      let entered = false;
      try { entered = Boolean(android.enterPictureInPicture(Math.round(v.videoWidth) || 16, Math.round(v.videoHeight) || 9)); }
      catch { try { entered = Boolean(android.enterPictureInPicture()); } catch { entered = false; } }
      if (entered) return;
    }
    if (document.pictureInPictureElement) { await document.exitPictureInPicture().catch(() => undefined); return; }
    if (typeof v.requestPictureInPicture === 'function') {
      try { v.disablePictureInPicture = false; await v.requestPictureInPicture(); return; } catch { /* fallback */ }
    }
    if (v.webkitSupportsPresentationMode?.('picture-in-picture')) {
      v.webkitSetPresentationMode?.(v.webkitPresentationMode === 'picture-in-picture' ? 'inline' : 'picture-in-picture');
      return;
    }
    toast(`${t('player.pip')} is not available here`, 'info');
  }, []);
  togglePipRef.current = togglePip;

  useEffect(() => {
    const v = videoRef.current as (HTMLVideoElement & { webkitPresentationMode?: string }) | null;
    const onEnter = () => setInPip(true), onLeave = () => setInPip(false);
    const onWebkitMode = () => { if (v) setInPip(v.webkitPresentationMode === 'picture-in-picture'); };
    const onNativePip = (ev: Event) => {
      const on = Boolean((ev as CustomEvent<boolean>).detail);
      setNativePip(on); setInPip(on);
      if (on) { setMenu('none'); setEpisodesOpen(false); setControlsVisible(false); }
    };
    v?.addEventListener('enterpictureinpicture', onEnter); v?.addEventListener('leavepictureinpicture', onLeave);
    v?.addEventListener('webkitpresentationmodechanged', onWebkitMode); window.addEventListener('easyplay:pip', onNativePip);
    return () => {
      v?.removeEventListener('enterpictureinpicture', onEnter); v?.removeEventListener('leavepictureinpicture', onLeave);
      v?.removeEventListener('webkitpresentationmodechanged', onWebkitMode); window.removeEventListener('easyplay:pip', onNativePip);
    };
  }, []);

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
    const epTag = req.season && req.episode ? `S${req.season}:E${req.episode}` : '';
    const artist = [epTag, req.site || (live ? 'Live TV' : '')].filter(Boolean).join(' · ') || 'easyPLAY';
    const artwork = [req.poster, req.backdrop !== req.poster ? req.backdrop : undefined].filter((u): u is string => Boolean(u)).map((src) => ({ src }));
    try {
      if (typeof MediaMetadata === 'function') ms.metadata = new MediaMetadata({ title: req.name || req.title || 'easyPLAY', artist, album: 'easyPLAY', ...(artwork.length ? { artwork } : {}) });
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
    const epTag = req.season && req.episode ? `S${req.season}:E${req.episode}` : '';
    const nowTitle = req.name || req.title || 'easyPLAY';
    const nowSub = [epTag, req.site || (live ? 'Live TV' : '')].filter(Boolean).join(' · ') || 'easyPLAY';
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
    const rounded = +clamp(nextRaw, -15, 15).toFixed(1);
    const nextVal = Math.abs(rounded) < 0.05 ? 0 : rounded;
    const nextStyle = { ...subStyle, timing: nextVal };
    setSubStyle(nextStyle);
    lsSet(SUB_STYLE_KEY, JSON.stringify(nextStyle));
    if (activeSubKey) saveRememberedSubTiming(subVideoKeys(req), activeSubKey, nextVal);
    const curTime = exoActiveRef.current || iosAvActiveRef.current ? lastTimeRef.current : (videoRef.current?.currentTime ?? lastTimeRef.current);
    const want = curTime - nextVal;
    if (cuesRef.current.length) setSubText(findCueBinary(cuesRef.current, want));
    if (secCuesRef.current.length) setSecSubText(findCueBinary(secCuesRef.current, want));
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
    if (v.currentTime > 0 && !v.paused) setReady((r) => (r ? r : true));
    lastTimeRef.current = v.currentTime; lastDurRef.current = v.duration || 0;
    if (nowMs - lastMsPosUpdateRef.current >= 1000) { lastMsPosUpdateRef.current = nowMs; syncMediaSessionPosition(); }
    const line = activeSubText(v, v.currentTime);
    setSubText((cur) => (cur === line ? cur : line));
    if (secCuesRef.current.length) {
      const secLine = findCueBinary(secCuesRef.current, v.currentTime - subStyleRef.current.timing);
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
    const list: Cue[] = cues.length ? cues : (() => {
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
    setMenu('none'); setSyncingBanner(true);
    try {
      const res = await api.subs.sync(req.url, req.headers, list.map((c) => ({ start: c.start, end: c.end })));
      if (res.score < 0.05) { toast(t('pl.syncFail'), 'error'); return; }
      const nextTiming = +(subStyle.timing + res.offset).toFixed(1);
      setSubStyle((s) => ({ ...s, timing: nextTiming }));
      if (activeSubKey) saveRememberedSubTiming(subVideoKeys(req), activeSubKey, nextTiming);
      toast(`${t('pl.synced')} (${res.offset > 0 ? '+' : ''}${res.offset}s)`, 'ok');
    } catch (err) { toast((err as Error).message, 'error'); } finally { setSyncingBanner(false); }
  };

  const searchSubs = async (): Promise<void> => {
    try {
      const label: Record<string, string> = { subdl: 'SubDL · ', thesubtitledb: 'TheSubtitleDB · ', subsource: 'Subsource · ', addon: 'Addon · ' };
      const results = await api.subs.search(subSearch || req.title, req.season, req.episode, req.imdb);
      setSubResults(results.map((r) => ({ id: r.id, title: `${label[r.provider] ?? ''}${r.title}`, language: r.language })));
    } catch (err) { toast((err as Error).message, 'error'); }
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
    const resolved = playUrl({ ...req, forceProxy: true }).url;
    const fullUrl = resolved.startsWith('/') ? `${window.location.origin}${resolved}` : resolved;
    const title = req.name || req.title || 'easyPLAY';
    if (target.scheme === 'copy') {
      const copied = await copyText(fullUrl);
      toast(copied ? 'Direct stream URL copied' : 'Could not copy stream URL', copied ? 'ok' : 'error');
      setMenu('none');
      return;
    }
    mediaPause();
    const d = desktopBridge();
    if (d?.openExternalPlayer && target.desktopId) {
      const res = await d.openExternalPlayer({ url: fullUrl, playerId: target.desktopId, title, headers: req.headers });
      toast(res.ok ? `Opened in ${res.player || target.label}` : (res.error || `Could not open ${target.label}`), res.ok ? 'ok' : 'error');
      setMenu('none');
      return;
    }
    const android = nativeAndroidBridge();
    if (android?.openExternalPlayer && target.androidPkg !== undefined) {
      const ok = android.openExternalPlayer(fullUrl, title, target.androidPkg);
      toast(ok ? `Opening in ${target.label}…` : 'No external video player found', ok ? 'ok' : 'error');
      setMenu('none');
      return;
    }
    const safeUrl = parseSafeHttpUrl(fullUrl);
    if (!safeUrl) {
      toast('Blocked external handoff: only http:// and https:// stream URLs are allowed', 'error');
      setMenu('none');
      return;
    }
    const encUrl = encodeURIComponent(safeUrl);
    const href = target.scheme === 'vlc'
      ? `vlc-x-callback://x-callback-url/stream?url=${encUrl}`
      : target.scheme === 'infuse'
        ? `infuse://x-callback-url/play?url=${encUrl}`
        : target.scheme === 'outplayer'
          ? `outplayer://${encUrl}`
          : target.scheme === 'iina'
            ? `iina://weblink?url=${encUrl}`
            : safeUrl;
    window.open(href, '_blank', 'noopener,noreferrer');
    toast(`Handing off to ${target.label}…`, 'info');
    setMenu('none');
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
      const sites = [...links.map((x) => ({ url: x.url, host: x.host })), ...(req.raceContext?.sites ?? []).filter((s) => s.search)];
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
        streamAddons: req.raceContext?.streamAddons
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
    if (upNextSec !== 6) return;
    const f = window.setTimeout(() => document.querySelector<HTMLElement>('.p-upnext button.primary')?.focus(), 30);
    return () => window.clearTimeout(f);
  }, [upNextSec]);

  useEffect(() => {
    if (upNextSec === null) return;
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
  const langBadge = !audioFromPage && !dubOptions.length && audioTracks.length <= 1 ? '' :
    (cleanAudioLabel(audioFromPage ? (currentDub?.label ?? 'SUB') : (currentAudioTrack?.lang || currentAudioTrack?.name || 'AUD')).replace(/[^a-z0-9]/gi, '').slice(0, 3).toUpperCase() || (req.anime ? 'SUB' : 'AUD'));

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
  const lvlHeight = (levelIdx >= 0 ? levels[levelIdx] : undefined)?.height ?? 0;
  const qualityLabel = lvlHeight
    ? `${lvlHeight >= 2160 ? '4K' : `${lvlHeight}p`}${measuredFps > 0 ? String(measuredFps) : ''}`
    : levels.length ? 'Auto' : live ? 'LIVE' : req.qualityHint && req.qualityHint !== 'Auto' ? req.qualityHint : '';
  const activePageSrv = pageServers.find((s) => s.on && s.kind === 's')?.label ?? '';
  const activeHlsIdx = levelIdx >= 0 ? levelIdx : (hlsRef.current?.currentLevel ?? -1);
  const activeHlsHeight = activeHlsIdx >= 0 ? (levels[activeHlsIdx]?.height ?? 0) : 0;
  const specHeight = lvlHeight || activeHlsHeight || (videoRef.current?.videoHeight ?? 0);
  const specQuality = specHeight >= 2160 ? '4K' : specHeight >= 100 ? `${specHeight}p` : (req.qualityHint && req.qualityHint !== 'Auto' ? req.qualityHint : (live ? 'LIVE' : ''));
  const rawStreamType = req.type && req.type !== 'unknown' ? req.type : detectStreamType(req.url);
  const specProto = rawStreamType === 'hls' ? 'HLS' : rawStreamType === 'dash' ? 'DASH' : rawStreamType === 'mp4' || rawStreamType === 'webm' ? 'MP4' : rawStreamType === 'ts' ? 'TS' : '';
  const specHost = req.site ? (cleanHost(req.site) || req.site) : '';
  const specLatency = req.ttfbMs && req.ttfbMs > 0 ? `${(req.ttfbMs / 1000).toFixed(2)}s` : '';
  const hasHdrCap = Boolean(androidCaps?.hdr || tvCaps?.hdr);
  const streamSpecText = [
    specQuality,
    hasHdrCap && specHeight >= 1080 ? 'HDR' : '',
    specProto,
    exoActive ? 'ExoPlayer' : iosAvActive ? 'AVPlayer' : '',
    specHost || specLatency
  ].filter(Boolean).join(' · ');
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
  const tipHandlers = (label: string) => ({
    onMouseEnter: () => setTipText(label), onMouseLeave: () => setTipText((c) => (c === label ? '' : c)),
    onFocus: () => setTipText(label), onBlur: () => setTipText((c) => (c === label ? '' : c))
  });
  const effectiveSubText = subText || (menu === 'substyle' ? 'Subtitles show here' : '');
  const videoFilter = buildVideoCssFilter(videoCfg, lowMemTv, 'ep-cinema-sharpen');
  const videoAspectStyle = useMemo(() => {
    const base: Record<string, string | number> = {};
    if (videoFilter) base.filter = videoFilter;
    if (zoom === 'crop') base.objectFit = 'cover';
    else if (zoom === 'stretch') base.objectFit = 'fill';
    else if (zoom === '16:9') { base.objectFit = 'fill'; base.aspectRatio = '16 / 9'; base.maxHeight = '100%'; base.maxWidth = '100%'; }
    else if (zoom === '21:9') { base.objectFit = 'cover'; base.transform = 'scale(1.32)'; }
    else if (zoom === '4:3') { base.objectFit = 'fill'; base.aspectRatio = '4 / 3'; base.maxHeight = '100%'; base.maxWidth = '100%'; }
    else base.objectFit = 'contain';
    return base;
  }, [videoFilter, zoom]);

  const timelineSegments = useMemo(() => {
    if (duration <= 0) return [] as Array<{ kind: string; label: string; start: number; end: number }>;
    const segs: Array<{ kind: string; label: string; start: number; end: number }> = [];
    if (intro && intro.end > intro.start) {
      segs.push({ kind: 'intro', label: 'Intro', start: intro.start, end: intro.end });
    }
    for (const sp of skipParts) {
      const end = sp.end < 0 ? duration : sp.end;
      if (end > sp.start && end <= duration + 1) {
        const lbl = sp.kind === 'recap' ? 'Recap' : sp.kind === 'credits' ? 'Credits' : sp.kind === 'preview' ? 'Preview' : 'Intro';
        segs.push({ kind: sp.kind, label: lbl, start: sp.start, end });
      }
    }
    if (req.chapters?.length) {
      for (let i = 0; i < req.chapters.length; i++) {
        const ch = req.chapters[i];
        const nextStart = req.chapters[i + 1]?.start ?? duration;
        const end = ch.end ?? Math.min(duration, nextStart);
        if (end > ch.start) segs.push({ kind: 'chapter', label: ch.title || `Chapter ${i + 1}`, start: ch.start, end });
      }
    }
    return segs;
  }, [duration, intro, skipParts, req.chapters]);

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

  const externalQuickActions: ExternalPlayerAction[] = useMemo(() => {
    if (isTvClassic) return [];
    const desk = desktopBridge();
    if (desk?.openExternalPlayer) {
      if (externalPlayers.length > 0) {
        return externalPlayers.slice(0, 3).map((p) => ({
          id: `desk-${p.id}`,
          label: p.name,
          onLaunch: () => { void openInExternal({ desktopId: p.id, label: p.name }); }
        }));
      }
      return [
        { id: 'desk-default', label: 'System Player (mpv / VLC)', onLaunch: () => { void openInExternal({ desktopId: 'default', label: 'System default' }); } }
      ];
    }
    const android = nativeAndroidBridge();
    if (android?.openExternalPlayer) {
      return [
        { id: 'and-vlc', label: 'VLC', onLaunch: () => { void openInExternal({ androidPkg: 'org.videolan.vlc', label: 'VLC' }); } },
        { id: 'and-mx', label: 'MX Player', onLaunch: () => { void openInExternal({ androidPkg: 'com.mxtech.videoplayer.ad', label: 'MX Player' }); } },
        { id: 'and-sys', label: 'Android Player', onLaunch: () => { void openInExternal({ androidPkg: '', label: 'Android player' }); } }
      ];
    }
    return [
      { id: 'web-vlc', label: 'VLC', onLaunch: () => { void openInExternal({ scheme: 'vlc', label: 'VLC' }); } },
      { id: 'web-iina', label: 'IINA', onLaunch: () => { void openInExternal({ scheme: 'iina', label: 'IINA' }); } },
      { id: 'web-infuse', label: 'Infuse', onLaunch: () => { void openInExternal({ scheme: 'infuse', label: 'Infuse' }); } }
    ];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [externalPlayers, req.url, req.title, req.name]);

  const hudOpen = controlsVisible || episodesOpen;
  const seekTargetLabel = seekHint !== 0 && !live && duration > 0
    ? fmt(clamp(time + seekHint, 0, duration))
    : undefined;

  return (
    <div
      className={`player${hudOpen ? ' p-hud-open' : ''}${nativePip ? ' is-native-pip' : ''}${exoActive || iosAvActive ? ' is-exo' : ''}`}
      ref={shellRef}
      onMouseMove={() => bumpControlsRef.current()}
      onPointerDown={() => {
        bumpControlsRef.current();
        dspRackRef.current?.resumeIfSuspended();
      }}
    >
      {!lowMemTv && videoCfg.sharpen > 0 && (
        <svg width="0" height="0" style={{ position: 'absolute', width: 0, height: 0, pointerEvents: 'none' }} aria-hidden="true">
          <defs>
            <filter id="ep-cinema-sharpen">
              <feConvolveMatrix order="3" kernelMatrix={sharpenMatrixValues(videoCfg.sharpen)} preserveAlpha="true" />
            </filter>
          </defs>
        </svg>
      )}
      {!lowMemTv && videoCfg.ambientGlow && ambientRgb && (
        <div
          className="p-ambient-glow"
          aria-hidden="true"
          style={{
            boxShadow: `inset 0 0 110px 28px rgba(${ambientRgb}, 0.55)`,
            background: `radial-gradient(ellipse at center, rgba(${ambientRgb}, 0.08) 45%, rgba(${ambientRgb}, 0.34) 100%)`
          }}
        />
      )}
      {(exoActive || iosAvActive) && <div className="p-exo-tap" onClick={() => { if (!didGestureRef.current) mediaTogglePlay(); }} />}
      <video
        ref={videoRef}
        playsInline
        webkit-playsinline="true"
        x-webkit-airplay="allow"
        autoPlay
        preload="auto"
        crossOrigin={proxied || url.indexOf('/api/local/stream/') >= 0 ? 'anonymous' : undefined}
        style={videoAspectStyle}
        onClick={() => {
          if (didGestureRef.current || !videoRef.current) return;
          const v = videoRef.current;
          if (autoplayMutedRef.current) {
            v.muted = false; autoplayMutedRef.current = false; mutedRef.current = false; setMuted(false); setAutoplayMuted(false);
            if (v.paused) safeVideoPlay(v);
            return;
          }
          if (v.paused) safeVideoPlay(v); else v.pause();
        }}
        onDoubleClick={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          const zone = classifyDoubleClickZone(e.clientX, r.left, r.width);
          if (zone === 'center' || live) {
            void toggleFullscreen();
            return;
          }
          const delta = zone === 'left' ? -10 : 10;
          const cur = exoActiveRef.current || iosAvActiveRef.current ? lastTimeRef.current : (videoRef.current?.currentTime ?? lastTimeRef.current);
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
          } else if (!live && nextEpRef.current && !switchingEp) setUpNextSec(6);
        }}
      />

      {brightness < 100 && <div className="p-bright-dim" style={{ opacity: (100 - brightness) / 100 }} aria-hidden />}

      {!error && (
        <div className={`p-curtain${ready ? ' gone' : ''}`}>
          {(req.backdrop || req.poster) && <div className="curtain-bg" style={{ backgroundImage: `url(${req.backdrop || req.poster})` }} />}
          <div className="curtain-vignette" />
          <div className="curtain-card">
            {req.poster ? <img className="curtain-poster" src={req.poster} alt="" decoding="async" onError={(e) => (e.currentTarget.style.display = 'none')} /> : <div className="curtain-emblem"><IconPlay size={28} /></div>}
            <div className="curtain-info">
              <h2>{req.name || req.title}</h2>
              {req.season && req.episode ? <span className="curtain-ep">Season {req.season} · Episode {req.episode}</span> : null}
              <div className="curtain-status-row">
                <div className="curtain-rings"><span className="ring-a" /><span className="ring-b" /></div>
                <span>Starting playback…{dlSpeed ? ` · ${dlSpeed}` : ''}</span>
              </div>
              {req.site && <div className="curtain-meta"><span className="curtain-host">{req.site}</span></div>}
            </div>
          </div>
        </div>
      )}

      {ready && buffering && !error && (
        <div className="p-buf-ring" aria-label="Buffering">
          <div className="curtain-rings"><span className="ring-a" /><span className="ring-b" /></div>
          {dlSpeed && <span className="p-buf-speed">{dlSpeed}</span>}
        </div>
      )}

      {syncingBanner && <div className="p-sync-banner">Syncing subtitles…</div>}
      {hudText && <div className="p-hud">{hudText}</div>}
      {autoplayMuted && muted && !error && (
        <button
          type="button" className="p-unmute-pill" data-nav
          onClick={(e) => {
            e.stopPropagation();
            const v = videoRef.current;
            if (v) { v.muted = false; if (v.paused) safeVideoPlay(v); }
            autoplayMutedRef.current = false; mutedRef.current = false; setMuted(false); setAutoplayMuted(false);
            dspRackRef.current?.resumeIfSuspended();
          }}
        >🔇 Tap for sound</button>
      )}
      {gestureHud && (
        <div className={`p-gesture ${gestureHud.kind === 'brightness' ? 'p-gesture-left' : 'p-gesture-right'}`} role="status">
          {gestureHud.kind === 'brightness' ? <IconSun size={26} /> : <IconVolume size={26} />}
          <div className="p-gesture-track">
            <div className="p-gesture-fill" style={{ height: `${clamp(gestureHud.kind === 'brightness' ? ((gestureHud.value - 20) / 120) * 100 : gestureHud.value, 0, 100)}%` }} />
          </div>
          <span>{gestureHud.value}%</span>
          <small className="p-gesture-lbl">{gestureHud.kind === 'brightness' ? t('pl.brightness') : 'Volume'}</small>
        </div>
      )}
      {reconnecting && <div className="p-reconnect">{reconnecting}</div>}

      {decodeNotice && !error && (
        <CodecFailoverNotice
          title={decodeNotice.title}
          detail={decodeNotice.detail}
          actions={externalQuickActions}
          onOpenExternalMenu={openExternalMenu}
          onDismiss={() => setDecodeNotice(null)}
        />
      )}

      {error && (
        <div className="p-error">
          {decodeNotice ? (
            <CodecFailoverNotice
              inline
              title={decodeNotice.title}
              detail={decodeNotice.detail}
              actions={externalQuickActions}
              onOpenExternalMenu={openExternalMenu}
            />
          ) : (
            <div>⚠ {error}</div>
          )}
          <div className="toolbar">
            {!decodeNotice && (
              <button data-nav onClick={openExternalMenu}>External player</button>
            )}
            {browseChain && browseChain.idx + 1 < browseChain.sites.length && (
              <button className="primary" data-nav onClick={() => { onClose(); window.dispatchEvent(new CustomEvent('easyplay:next-source')); }}>Next source ⏭</button>
            )}
            {pageServers.length > 0 && <button data-nav onClick={() => setMenu('servers')}>{t('player.servers')}</button>}
            {req.raceContext && <button data-nav disabled={reRacing} onClick={() => void reRaceBetterSource()}>{reRacing ? 'Racing…' : '⚡ Find faster source'}</button>}
            <button data-nav onClick={() => setReconnectTick((k) => k + 1)}>Retry</button>
            <button data-nav onClick={onClose}>Back</button>
          </div>
        </div>
      )}

      {secSubText && (
        <div className="p-subs p-subs-secondary" style={{ fontSize: Math.max(14, subStyle.size - 2), color: '#FFE88A', background: subStyle.background > 0 ? `rgba(0,0,0,${subStyle.background / 100})` : 'transparent' }}>
          {secSubText}
        </div>
      )}

      {effectiveSubText && (
        <div className="p-sub-box" style={{ bottom: subStyle.pos }}>
          <div className="p-subs" style={{ fontSize: subStyle.size, color: subStyle.color, background: subStyle.background > 0 ? `rgba(0,0,0,${subStyle.background / 100})` : 'transparent' }}>
            {effectiveSubText}
          </div>
        </div>
      )}

      {debug && stats && (
        <div className="p-debug">
          <div>{stats.w}×{stats.h}{stats.fps ? ` @ ${stats.fps}fps` : ''}</div>
          <div>{stats.bitrate || '—'} kbps · buffer {stats.buffer.toFixed(1)}s</div>
          <div>{stats.codec ? `${stats.codec} · ` : ''}{stats.net ? `net ${stats.net} kbps` : 'net —'}</div>
          <div>dropped {stats.dropped}</div>
          <div>{proxied ? 'proxy' : 'direct'} · {req.type ?? 'auto'}</div>
        </div>
      )}

      {hasSkipBtn && <button className="p-skipintro" data-nav onClick={triggerSkip}>Skip {activePart && skipTarget && activePart.kind === 'credits' ? 'credits' : 'intro'} →</button>}
      {hasNextBtn && (
        <button className="p-next" data-nav onClick={triggerNextAction}>
          {atCredits ? 'Next episode' : (req.next ? `Next: ${req.next.title}` : `Next · S${nextEp!.season}:E${nextEp!.number}`)} →
        </button>
      )}
      {upNextSec !== null && nextEp && (
        <div className="p-upnext" role="dialog" aria-label="Up next">
          <div className="p-upnext-kicker">Up next in {upNextSec}s</div>
          <div className="p-upnext-title">S{nextEp.season}:E{nextEp.number} · {nextEp.title}</div>
          <div className="p-upnext-actions">
            <button className="primary" data-nav disabled={switchingEp} onClick={() => { setUpNextSec(null); void playSeriesEpisode(nextEp.season, nextEp.number); }}>▶ Play now</button>
            <button data-nav onClick={() => setUpNextSec(null)}>Cancel</button>
          </div>
        </div>
      )}
      <SeekDeltaPill deltaSec={seekHint} stepSec={seekStep} targetTimeLabel={seekTargetLabel} />
      {live && <div className="p-live">● LIVE</div>}
      {zapDigits && siblingChannels.length > 0 && (() => {
        const idx = parseInt(zapDigits, 10) - 1;
        const preview = idx >= 0 && idx < siblingChannels.length ? siblingChannels[idx] : null;
        return (
          <div className="p-zap-osd" role="status" aria-live="polite">
            <span className="p-zap-num">CH {zapDigits}</span>
            <span className="p-zap-name">{preview ? preview.name : `1–${siblingChannels.length}`}</span>
          </div>
        );
      })()}

      <div className={`p-top ${controlsVisible || episodesOpen ? '' : 'hidden'}`}>
        <button className="p-back" data-nav onClick={onClose} title="Back"><IconBack size={22} /></button>
        <div className="p-title">
          <div className="p-title-row">
            <span className="t">{req.name || req.title}</span>
            {streamSpecText && <span className="p-spec-pill">{streamSpecText}</span>}
          </div>
          {subtitleParts.length > 0 && <span className="q">{subtitleParts.join(' · ')}</span>}
        </div>
        {partyBadge && (
          <button type="button" className="p-sleep-pill p-party-pill" data-nav onClick={() => setPartyOpen((o) => !o)} title="Watch Party">
            🍿 {partyBadge.code} · {partyBadge.members}
          </button>
        )}
        {loopA !== null && (
          <button type="button" className="p-sleep-pill" data-nav onClick={() => setMenu('tools')} title="A-B Loop active">
            🔁 {fmt(loopA)}{loopB !== null ? `–${fmt(loopB)}` : '…'}
          </button>
        )}
        {sleepMode !== 'off' && (
          <button type="button" className="p-sleep-pill" data-nav onClick={() => setMenu(menu === 'sleep' ? 'none' : 'sleep')} title="Sleep timer">
            🌙 {sleepTimerText}
          </button>
        )}
        <button className="p-home-btn" data-nav onClick={() => { onClose(); navigate('/home'); }} title="Home"><IconPlayerHome size={20} /></button>
      </div>

      <div className={`p-center ${controlsVisible && ready && !error && !episodesOpen ? '' : 'hidden'}`}>
        {(hasCenterPrev || hasCenterNext) && (hasCenterPrev
          ? <button className="p-round small p-center-nav" data-nav onClick={triggerCenterPrev} title="Previous"><IconPrev size={24} /></button>
          : <span className="p-center-nav p-center-gap" aria-hidden="true" />)}
        {!live && <button className="p-round small" data-nav onClick={() => mediaSeek(Math.max(0, time - 10))} title="Back 10s"><IconRw10 size={28} /></button>}
        <button className="p-round" data-nav onClick={mediaTogglePlay} title="Play / Pause">
          {playing ? <IconPause size={36} /> : <IconPlay size={36} />}
        </button>
        {!live && (
          <button className="p-round small" data-nav onClick={() => mediaSeek(duration > 0 ? Math.min(duration, time + 10) : time + 10)} title="Forward 10s">
            <IconFf10 size={28} />
          </button>
        )}
        {(hasCenterPrev || hasCenterNext) && (hasCenterNext
          ? <button className="p-round small p-center-nav" data-nav onClick={triggerCenterNext} title="Next"><IconNext size={24} /></button>
          : <span className="p-center-nav p-center-gap" aria-hidden="true" />)}
      </div>

      <div className={`p-bottom ${controlsVisible || episodesOpen ? '' : 'hidden'} ${episodesOpen ? 'shelf-open' : ''}`}>
        {tipText && !episodesOpen && <div className="p-tip">{tipText}</div>}
        <div className="p-timerow">
          <span className="p-time">{live ? '' : fmt(time)}</span>
          {!live && (
            <div
              className="p-seek" data-nav="native" role="slider" aria-label="Seek" tabIndex={0}
              onPointerDown={(e) => {
                const el = e.currentTarget as HTMLElement;
                let latestTarget = -1;
                let scrubTimer: number | undefined;
                const computeTarget = (cx: number): number => {
                  const r = el.getBoundingClientRect();
                  const pct = clamp((cx - r.left) / Math.max(1, r.width), 0, 1);
                  const dur = exoActiveRef.current || iosAvActiveRef.current ? lastDurRef.current : (videoRef.current?.duration ?? 0);
                  return isFinite(dur) && dur > 0 ? pct * dur : -1;
                };
                const seekAt = (cx: number, immediate: boolean): void => {
                  const target = computeTarget(cx);
                  if (target < 0) return;
                  latestTarget = target;
                  setTime(target);
                  lastTimeRef.current = target;
                  if (immediate) {
                    window.clearTimeout(scrubTimer);
                    scrubTimer = undefined;
                    mediaSeek(target);
                  } else if (scrubTimer === undefined) {
                    scrubTimer = window.setTimeout(() => {
                      scrubTimer = undefined;
                      if (latestTarget >= 0) mediaSeek(latestTarget);
                    }, 110);
                  }
                };
                seekAt(e.clientX, true);
                const onMove = (ev: PointerEvent) => seekAt(ev.clientX, false);
                const cleanup = (): void => {
                  window.clearTimeout(scrubTimer);
                  scrubTimer = undefined;
                  if (latestTarget >= 0) mediaSeek(latestTarget);
                  window.removeEventListener('pointermove', onMove);
                  window.removeEventListener('pointerup', cleanup);
                  window.removeEventListener('pointercancel', cleanup);
                  if (seekCleanupRef.current === cleanup) seekCleanupRef.current = null;
                };
                seekCleanupRef.current?.();
                seekCleanupRef.current = cleanup;
                window.addEventListener('pointermove', onMove);
                window.addEventListener('pointerup', cleanup);
                window.addEventListener('pointercancel', cleanup);
              }}
              onMouseMove={(e) => {
                if (!duration) return;
                const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
                const pct = clamp((e.clientX - r.left) / Math.max(1, r.width), 0, 1);
                setSeekHover({ pct: pct * 100, sec: pct * duration });
              }}
              onMouseLeave={() => setSeekHover(null)}
            >
              <div className="p-seek-track" />
              <div className="p-seek-buf" style={{ width: `${bufPct}%` }} />
              {timelineSegments.map((s, idx) => (
                <div
                  key={`${s.kind}-${idx}`}
                  className={`p-seek-seg seg-${s.kind}`}
                  title={`${s.label} (${fmt(s.start)}–${fmt(s.end)})`}
                  style={{ left: `${clamp((s.start / duration) * 100, 0, 100)}%`, width: `${clamp(((Math.min(duration, s.end) - s.start) / duration) * 100, 0.5, 100)}%` }}
                />
              ))}
              {duration > 0 && loopA !== null && (
                <div
                  className="p-seek-ab"
                  style={{
                    left: `${clamp((loopA / duration) * 100, 0, 100)}%`,
                    width: loopB !== null && loopB > loopA ? `${clamp(((loopB - loopA) / duration) * 100, 0.6, 100)}%` : '3px'
                  }}
                />
              )}
              <div className="p-seek-fill" style={{ width: `${seekPct}%` }} />
              <div className="p-seek-dot" style={{ left: `${seekPct}%` }} />
              {seekHover && <div className="p-seek-hover" style={{ left: `${seekHover.pct}%` }}>{seekHoverLabel}</div>}
            </div>
          )}
          {live ? <span className="p-time">LIVE</span> : (
            <span className="p-time-group">
              <button type="button" className="p-time p-time-btn" onClick={() => setShowRemaining((r) => !r)} title={showRemaining ? 'Show total duration' : 'Show remaining time'}>
                {showRemaining && duration > 0 ? `-${fmt(Math.max(0, duration - time))}` : fmt(duration)}
              </button>
              {duration > 60 && (() => {
                const endsAt = formatEndsAtClock(Math.max(0, duration - time), speed);
                return endsAt ? <span className="p-ends-at p-hide-phone" title="Estimated finish time">{endsAt}</span> : null;
              })()}
            </span>
          )}
        </div>

        <div className="p-corner">
          <div className="p-vol p-hide-phone">
            <button
              className={`p-icon-btn ${muted ? 'on' : ''}`} data-nav
              onClick={mediaToggleMute}
              title={muted ? t('player.unmute') : t('player.mute')} {...tipHandlers(muted ? t('player.unmute') : t('player.mute'))}
            ><IconVolume size={21} /></button>
            <input type="range" min={0} max={100} value={muted ? 0 : Math.round(volume * 100)} aria-label="Volume" className="p-vol-range" onChange={(e) => { const val = clamp(Number(e.target.value) / 100, 0, 1); applyVolume(val, val > 0); }} />
          </div>
          {hasCenterPrev && <button className="p-icon-btn p-hide-phone" data-nav onClick={triggerCenterPrev} title={t('player.previous')} {...tipHandlers(t('player.previous'))}><IconPrev size={22} /></button>}
          {hasCenterNext && <button className="p-icon-btn p-hide-phone" data-nav onClick={triggerCenterNext} title={t('player.next')} {...tipHandlers(t('player.next'))}><IconNext size={22} /></button>}
          {canShelf && (
            <button data-nav className={`p-icon-btn ${episodesOpen ? 'on' : ''}`} onClick={() => setEpisodesOpen(!episodesOpen)}
              title={siblingChannels.length > 1 ? 'Channels' : flatEpisodes.length > 0 ? t('player.episodes') : 'More like this'}
              {...tipHandlers(siblingChannels.length > 1 ? 'Channels' : flatEpisodes.length > 0 ? t('player.episodes') : 'More like this')}
            ><IconEpisodes size={22} /></button>
          )}
          {siblingChannels.length > 0 && (
            <button data-nav className={`p-icon-btn ${epgOpen ? 'on' : ''}`} onClick={() => setEpgOpen((o) => !o)} title="TV Guide (EPG)" {...tipHandlers('TV Guide (EPG)')}>
              <span className="p-cutout">EPG</span>
            </button>
          )}
          <div className="p-corner-spacer" />
          {(activeServerCount > 0 || (req.backups?.length ?? 0) > 0 || Boolean(req.raceContext)) && (
            <button className={`p-icon-btn ${menu === 'servers' ? 'on' : ''}`} data-nav onClick={() => setMenu(menu === 'servers' ? 'none' : 'servers')} title={t('player.servers')} {...tipHandlers(activePageSrv ? `Servers · ${activePageSrv}` : t('player.servers'))}><IconServers size={21} /></button>
          )}
          {(levels.length > 0 || !live) && (
            <button className={`p-icon-btn p-badge p-hide-phone ${menu === 'quality' ? 'on' : ''}`} data-nav onClick={() => setMenu(menu === 'quality' ? 'none' : 'quality')} title={t('player.quality')} {...tipHandlers(qualityLabel ? `Quality · ${qualityLabel}` : t('player.quality'))}>
              {levels.length > 0 && lvlHeight ? <span className="p-cutout">{lvlHeight >= 2160 ? '4K' : `${lvlHeight}p`}</span> : <IconQuality size={23} />}
            </button>
          )}
          {langBadge && (
            <button className={`p-icon-btn p-badge ${menu === 'audio' ? 'on' : ''}`} data-nav onClick={() => setMenu(menu === 'audio' ? 'none' : 'audio')} title="Language / Sub / Dub" {...tipHandlers(langLabelFull || 'Language / Sub / Dub')}>
              <span className="p-cutout">{langBadge}</span>
            </button>
          )}
          {(!live || pageSubtitles.length > 0 || siteTracks.length > 0 || nativeSubTracks.length > 0) && (
            <button className={`p-icon-btn p-badge ${cueSource || nativeSubIdx >= 0 ? 'on' : ''}`} data-nav onClick={() => setMenu(menu === 'subs' ? 'none' : 'subs')} title={t('player.subtitles')} {...tipHandlers(cueSource ? `Subtitles · ${cueSource}` : t('player.subtitles'))}><IconSubs size={23} /></button>
          )}
          {!live && speed !== 1 && (
            <button className="p-icon-btn p-badge on" data-nav onClick={() => setMenu(menu === 'speed' ? 'none' : 'speed')} title="Playback speed" {...tipHandlers(`Speed · ${speed}×`)}><span className="p-cutout">{speed}×</span></button>
          )}
          <button
            className={`p-icon-btn ${menu === 'cast' ? 'on' : ''}`} data-nav
            onClick={() => { if (menu === 'cast') setMenu('none'); else { setCastOrigin('main'); setMenu('cast'); void refreshCast(); } }}
            title="Cast to TV / Chromecast / DLNA" aria-label="Cast to TV / Chromecast / DLNA"
            {...tipHandlers('Cast to TV / Chromecast / DLNA')}
          ><IconCast size={21} /></button>
          {!isTvClassic && (
            <button className={`p-icon-btn p-pip-btn ${inPip ? 'on' : ''}`} data-nav onClick={() => void togglePip()} title={t('player.pip')} aria-label={t('player.pip')} {...tipHandlers(t('player.pip'))}><IconPip size={21} /></button>
          )}
          {!isTvClassic && (
            <button className="p-icon-btn" data-nav onClick={toggleFullscreen} title={isFs ? 'Exit full screen' : t('player.fullscreen')} {...tipHandlers(isFs ? 'Exit full screen' : t('player.fullscreen'))}>{isFs ? <IconFullscreenExit size={22} /> : <IconFullscreen size={22} />}</button>
          )}
          <button className={`p-icon-btn ${menu === 'settings' ? 'on' : ''}`} data-nav onClick={() => setMenu(menu === 'settings' ? 'none' : 'settings')} title="Settings" {...tipHandlers(t('player.settings'))}><IconSliders size={22} /></button>
        </div>
      </div>

      {episodesOpen && (
        <div className="p-episodes">
          {siblingChannels.length > 1 && (
            <>
              <div className="p-menu-title">
                Channels · {siblingChannels.length}
                <button data-nav className="p-epclose" onClick={() => setEpisodesOpen(false)}>✕</button>
              </div>
              <div className="p-epstrip">
                {siblingChannels.map((c) => (
                  <button key={c.id} data-nav className={`p-epcard ${(req.channelId ? c.id === req.channelId : c.url === req.url) ? 'on' : ''}`} onClick={() => zapToChannel(c)}>
                    {c.logo ? <img src={c.logo} alt="" loading="lazy" decoding="async" /> : <span className="p-epthumb">📺</span>}
                    <span className="p-eptitle">{c.name}</span>
                  </button>
                ))}
              </div>
            </>
          )}
          {(flatEpisodes.length > 0 || siblingChannels.length <= 1) && (
            <>
              <div className="p-menu-title">
                Episodes{seasons.length > 0 ? ` · S${epSeason}` : ''}
                {siblingChannels.length <= 1 && <button data-nav className="p-epclose" onClick={() => setEpisodesOpen(false)}>✕</button>}
              </div>
              {seasons.length > 1 && (
                <div className="p-epseasons">
                  {seasons.map((s) => <button key={s} data-nav className={s === epSeason ? 'on' : ''} onClick={() => setEpSeason(s)}>Season {s}</button>)}
                </div>
              )}
              <div className="p-epstrip">
                {seasonEpisodes.map((e) => (
                  <button key={`${e.season}-${e.number}`} data-nav className={`p-epcard ${e.number === Number(req.episode ?? 0) && e.season === epSeason ? 'on' : ''}`} onClick={() => { setEpisodesOpen(false); void playSeriesEpisode(e.season, e.number); }}>
                    {e.thumb ? <img src={e.thumb} alt="" loading="lazy" decoding="async" /> : <span className="p-epthumb">E{e.number}</span>}
                    <span className="p-eptitle">{e.number}. {e.title}</span>
                  </button>
                ))}
                {!seasonEpisodes.length && siblingChannels.length <= 1 && <div className="p-menu-note">{t('pl.noEpisodes')}</div>}
              </div>
            </>
          )}
          {pageServers.length > 0 && (
            <>
              <div className="p-menu-title">{t('player.servers')}</div>
              <div className="p-epseasons">
                {pageServers.map((s) => <button key={s.k + s.label} data-nav className={s.on ? 'on' : ''} onClick={() => switchServer(s)}>{s.kind === 'q' ? '⚙' : s.kind === 'a' ? '🔊' : '🗄'} {s.label}</button>)}
              </div>
            </>
          )}
          {moreLike.length > 0 && (
            <>
              <div className="p-menu-title" style={{ marginTop: 10 }}>{t('title.moreLikeThis')}</div>
              <div className="p-epstrip p-recs">
                {moreLike.map((m) => (
                  <button key={`${m.type}:${m.id}`} data-nav className="p-epcard" onClick={() => { setEpisodesOpen(false); onClose(); navigate(`/title/${m.type}/${m.id}`); }}>
                    {m.poster ? <img src={m.poster} alt="" loading="lazy" decoding="async" /> : <span className="p-epthumb">🎬</span>}
                    <span className="p-eptitle">{m.name} {m.year ? `(${m.year.split('–')[0]})` : ''}</span>
                  </button>
                ))}
              </div>
            </>
          )}
        </div>
      )}

      {menu !== 'none' && (
        <div className={`p-menu ${menu === 'substyle' ? 'p-menu-top' : ''}`}>
          {menu === 'settings' && (
            <>
              <MenuHead title={t('player.settings')} setMenu={setMenu} />
              <div className="p-menu-sec">Stream</div>
              <MenuRow icon={<IconQuality size={20} />} label="Quality" value={qualityLabel} onClick={() => setMenu('quality')} />
              <MenuRow icon={<IconVolume size={20} />} label="Audio & Language" value={langLabelFull} onClick={() => setMenu('audio')} />
              <MenuRow icon={<IconSubs size={20} />} label="Subtitles" value={cueSource} onClick={() => setMenu('subs')} />
              {(pageServers.length > 0 || (req.backups?.length ?? 0) > 0 || Boolean(req.raceContext)) && (
                <MenuRow icon={<IconServers size={20} />} label="Servers" value={pageServers.length || req.backups?.length || 'Auto'} onClick={() => setMenu('servers')} />
              )}
              <div className="p-menu-sec">Playback</div>
              {!live && <MenuRow icon={<IconSpeed size={20} />} label="Speed" value={`${speed}×`} onClick={() => setMenu('speed')} />}
              <MenuRow
                icon={<IconZoom size={20} />}
                label={`Zoom · ${ZOOM_LABELS[zoom]}`}
                onClick={() => {
                  const nz = ZOOM_ORDER[(ZOOM_ORDER.indexOf(zoom) + 1) % ZOOM_ORDER.length];
                  setZoom(nz);
                  showHud(`Zoom · ${ZOOM_LABELS[nz]}`);
                }}
              />
              {!live && (
                <MenuRow
                  icon={<IconSliders size={20} />}
                  label="A-B Loop & Frame Step"
                  value={loopA !== null ? `${fmt(loopA)}${loopB !== null ? `–${fmt(loopB)}` : '…'}` : undefined}
                  active={loopA !== null}
                  onClick={() => setMenu('tools')}
                />
              )}
              {!live && (
                <MenuRow
                  icon={<IconNext size={20} />}
                  label="Auto-skip intro"
                  value={effectiveAutoSkip ? 'On' : 'Off'}
                  active={effectiveAutoSkip}
                  checked={effectiveAutoSkip}
                  onClick={toggleAutoSkipIntro}
                />
              )}
              <MenuRow
                icon={<span aria-hidden style={{ fontSize: '1.05rem', lineHeight: 1 }}>🌙</span>}
                label="Sleep timer"
                value={sleepTimerText}
                active={sleepMode !== 'off'}
                onClick={() => setMenu('sleep')}
              />
              {!live && (
                <MenuRow
                  icon={<IconRestart size={20} />} label={t('player.fromStart')}
                  onClick={() => {
                    mediaSeek(0);
                    mediaPlay();
                    setMenu('none'); toast(t('player.fromStart'));
                  }}
                />
              )}
              {!isTvClassic && (
                <MenuRow icon={<IconPip size={20} />} label={t('player.pip')} onClick={() => { void togglePip(); setMenu('none'); }} />
              )}
              <div className="p-menu-sec">More</div>
              {androidHasExo && (
                <MenuRow
                  icon={<IconQuality size={20} />}
                  label="Hardware player (ExoPlayer)"
                  value={exoActive ? 'On' : 'WebView'}
                  active={exoActive}
                  checked={exoActive}
                  onClick={() => {
                    const next = !exoActive;
                    lsSet('easyplay.androidExo', next ? '1' : '0');
                    setExoFallback(false);
                    setUseNativeExo(next);
                    setMenu('none');
                    toast(next ? 'Switched to native ExoPlayer (hardware)' : 'Switched to WebView player', 'ok');
                  }}
                />
              )}
              {!isTvClassic && (
                <MenuRow
                  icon={<IconCast size={20} />}
                  label="Open in external player"
                  value={desktopBridge() ? 'mpv · VLC' : nativeAndroidBridge() ? 'VLC · MX · Kodi' : 'VLC · Infuse'}
                  onClick={() => {
                    setMenu('external');
                    void desktopBridge()?.detectExternalPlayers?.().then(setExternalPlayers).catch(() => undefined);
                  }}
                />
              )}
              <MenuRow icon={<IconSliders size={20} />} label="Picture & Sound" value={videoCfg.preset !== 'off' ? videoCfg.preset : boost > 100 ? `${boost}%` : dialogBoost ? 'Dialog' : dspCfg.nightMode ? 'Night' : dspCfg.eqPreset !== 'flat' ? dspCfg.eqPreset : ''} onClick={() => setMenu('enhance')} />
              <MenuRow icon={<span aria-hidden style={{ fontSize: '1.05rem', lineHeight: 1 }}>🍿</span>} label="Watch Party" value={partyBadge ? `${partyBadge.code} (${partyBadge.members})` : undefined} active={Boolean(partyBadge)} onClick={() => { setMenu('none'); setPartyOpen(true); }} />
              <MenuRow icon={<IconCast size={20} />} label="Cast & Screens" value={screens.length + castDevices.length || undefined} onClick={() => { setCastOrigin('settings'); setMenu('cast'); void refreshCast(); }} />
              <MenuRow icon={<IconDownload size={20} />} label={t('player.download')} onClick={() => void startDownload()} />
              <MenuRow icon={<IconInfo size={20} />} label="Keyboard & TV shortcuts" value="?" onClick={() => { setMenu('none'); setShortcutsOpen(true); }} />
              <MenuRow icon={<IconInfo size={20} />} label="Debug overlay" value={debug ? 'On' : 'Off'} active={debug} checked={debug} onClick={() => setDebug(!debug)} />
            </>
          )}

          {menu === 'servers' && (() => {
            const list = pageServers.filter((s) => s.kind === 's');
            const display = list.length ? list : pageServers;
            return (
              <>
                <MenuHead title={t('player.servers')} backTo="settings" setMenu={setMenu} />
                {display.map((s) => (
                  <MenuRow key={s.k + s.label} icon={s.kind === 'q' ? <IconQuality size={18} /> : s.kind === 'a' ? <IconVolume size={18} /> : <IconServers size={18} />} label={s.label} active={s.on} checked={s.on} onClick={() => switchServer(s)} />
                ))}
                {!display.length && !(req.backups?.length) && <div className="p-menu-note">{t('pl.noServers')}</div>}
                {req.backups && req.backups.length > 0 && (
                  <>
                    <div className="p-menu-sec">Instant mirrors (verified)</div>
                    {req.backups.map((b) => {
                      const meta = resolveBackupMeta(b);
                      const detail = [
                        b.qualityLabel,
                        meta?.hdr,
                        meta?.cached ? '⚡' : '',
                        meta?.sizeLabel,
                        b.ttfbMs ? `${(b.ttfbMs / 1000).toFixed(2)}s` : ''
                      ].filter(Boolean).join(' · ');
                      return (
                        <MenuRow key={`${b.host}:${b.url}`} icon={<IconServers size={18} />} label={b.host} value={detail} onClick={() => { setMenu('none'); openBackupMirror(b); }} />
                      );
                    })}
                  </>
                )}
                {scannedSources.length > 0 && (
                  <>
                    <div className="p-menu-sec">Live sources ({scannedSources.length})</div>
                    {scannedSources.map((s) => {
                      const extras = parseStreamSourceExtras(s);
                      const detail = [
                        s.qualityLabel,
                        extras.debridBadge || (s.meta?.cached ? '⚡' : ''),
                        s.meta?.hdr,
                        s.meta?.sizeLabel,
                        s.ttfbMs ? `${(s.ttfbMs / 1000).toFixed(2)}s` : ''
                      ].filter(Boolean).join(' · ');
                      return (
                        <MenuRow
                          key={`scan:${s.url}`}
                          icon={<IconServers size={18} />}
                          label={s.label || s.host}
                          value={detail}
                          onClick={() => {
                            setMenu('none');
                            openBackupMirror({
                              url: s.url, type: s.type, headers: s.headers, subtitles: s.subtitles,
                              host: s.host, pageUrl: s.pageUrl, qualityLabel: s.qualityLabel, ttfbMs: s.ttfbMs
                            });
                          }}
                        />
                      );
                    })}
                  </>
                )}
                {browseChain && browseChain.idx + 1 < browseChain.sites.length && (
                  <button data-nav onClick={() => { setMenu('none'); onClose(); window.dispatchEvent(new CustomEvent('easyplay:next-source')); }}>⏭ Next source ({browseChain.sites[browseChain.idx + 1]?.host})</button>
                )}
                {req.raceContext && (
                  <button data-nav disabled={sourceScanBusy} onClick={() => void scanInPlayerSources()}>
                    {sourceScanBusy ? 'Scanning all addons & sources…' : (scannedSources.length ? '↻ Rescan all sources' : '🔎 Browse all sources in-player')}
                  </button>
                )}
                {req.raceContext && <button data-nav disabled={reRacing} onClick={() => { setMenu('none'); void reRaceBetterSource(); }}>{reRacing ? 'Racing for faster HD mirror…' : '⚡ Auto-pick faster / HD source'}</button>}
                <button data-nav onClick={() => { setMenu('none'); if (req.siteSession) void api.site.scan(req.siteSession).catch(() => undefined); else desktopBridge()?.scanServers(); }}>↻ Scan the page again</button>
              </>
            );
          })()}

          {menu === 'speed' && (
            <>
              <MenuHead title={t('player.speed')} backTo="settings" setMenu={setMenu} />
              {SPEEDS.map((s) => <MenuRow key={s} label={`${s}×${s === 1 ? ' (Normal)' : ''}`} active={speed === s} checked={speed === s} onClick={() => { enhanceTouchedRef.current = true; setSpeed(s); setMenu('none'); }} />)}
            </>
          )}

          {menu === 'sleep' && (
            <>
              <MenuHead title="Sleep timer" backTo="settings" setMenu={setMenu} />
              <MenuRow label="Off" active={sleepMode === 'off'} checked={sleepMode === 'off'} onClick={clearSleepTimer} />
              {SLEEP_PRESETS.map((mins) => (
                <MenuRow
                  key={mins}
                  label={`${mins} min`}
                  active={sleepMode === 'timer' && sleepPresetMin === mins}
                  checked={sleepMode === 'timer' && sleepPresetMin === mins}
                  onClick={() => setSleepMinutes(mins)}
                />
              ))}
              {!live && (
                <MenuRow
                  label="End of episode"
                  active={sleepMode === 'end'}
                  checked={sleepMode === 'end'}
                  onClick={setSleepEndOfEpisode}
                />
              )}
            </>
          )}

          {!isTvClassic && menu === 'external' && (
            <>
              <MenuHead title="External player" backTo="settings" setMenu={setMenu} />
              <div className="p-menu-note">Hand off 4K HDR / MKV / Atmos / DTS streams to a native desktop or mobile player.</div>
              {desktopBridge()?.openExternalPlayer && (
                <>
                  {externalPlayers.map((p) => (
                    <MenuRow key={p.id} icon={<IconPlay size={18} />} label={p.name} value="Detected" onClick={() => void openInExternal({ desktopId: p.id, label: p.name })} />
                  ))}
                  {!externalPlayers.length && <div className="p-menu-note">Install mpv, VLC, IINA, Kodi, or PotPlayer for 1-click launch.</div>}
                  <MenuRow icon={<IconCast size={18} />} label="System default player" onClick={() => void openInExternal({ desktopId: 'default', label: 'System default' })} />
                </>
              )}
              {nativeAndroidBridge()?.openExternalPlayer && (
                <>
                  <MenuRow icon={<IconPlay size={18} />} label="Choose Android player…" value="System" onClick={() => void openInExternal({ androidPkg: '', label: 'Android player' })} />
                  <MenuRow icon={<IconPlay size={18} />} label="VLC for Android" onClick={() => void openInExternal({ androidPkg: 'org.videolan.vlc', label: 'VLC' })} />
                  <MenuRow icon={<IconPlay size={18} />} label="Just Player (ExoPlayer)" onClick={() => void openInExternal({ androidPkg: 'com.brouken.player', label: 'Just Player' })} />
                  <MenuRow icon={<IconPlay size={18} />} label="MX Player" onClick={() => void openInExternal({ androidPkg: 'com.mxtech.videoplayer.ad', label: 'MX Player' })} />
                  <MenuRow icon={<IconPlay size={18} />} label="Nova Video Player" onClick={() => void openInExternal({ androidPkg: 'org.courville.nova', label: 'Nova' })} />
                  <MenuRow icon={<IconPlay size={18} />} label="Kodi" onClick={() => void openInExternal({ androidPkg: 'org.xbmc.kodi', label: 'Kodi' })} />
                </>
              )}
              {!desktopBridge()?.openExternalPlayer && !nativeAndroidBridge()?.openExternalPlayer && (
                <>
                  <MenuRow icon={<IconPlay size={18} />} label="VLC" value="iOS / Desktop" onClick={() => void openInExternal({ scheme: 'vlc', label: 'VLC' })} />
                  <MenuRow icon={<IconPlay size={18} />} label="Infuse" value="iOS / macOS" onClick={() => void openInExternal({ scheme: 'infuse', label: 'Infuse' })} />
                  <MenuRow icon={<IconPlay size={18} />} label="Outplayer" value="iOS" onClick={() => void openInExternal({ scheme: 'outplayer', label: 'Outplayer' })} />
                  <MenuRow icon={<IconPlay size={18} />} label="IINA" value="macOS" onClick={() => void openInExternal({ scheme: 'iina', label: 'IINA' })} />
                </>
              )}
              <MenuRow icon={<IconDownload size={18} />} label="Copy direct stream URL" onClick={() => void openInExternal({ scheme: 'copy', label: 'Clipboard' })} />
            </>
          )}

          {menu === 'quality' && (
            <>
              <MenuHead title={t('player.quality')} backTo="settings" setMenu={setMenu} />
              {levels.length > 0 && <MenuRow label="Auto" active={levelIdx === -1} checked={levelIdx === -1} onClick={() => { if (exoActive) nativeAndroidBridge()?.exoSetQuality?.(maxQualityCap(), -1); else if (hlsRef.current) hlsRef.current.currentLevel = -1; setLevelIdx(-1); setMenu('none'); }} />}
              {levels.map((l, i) => (
                <MenuRow key={i} label={l.height ? `${l.height >= 2160 ? '4K' : `${l.height}p`}${l.frameRate ? Math.round(l.frameRate) : ''}` : `${Math.round(l.bitrate / 1000)} kbps`} value={l.bitrate ? `${Math.round(l.bitrate / 1000)} kbps` : undefined} active={levelIdx === i} checked={levelIdx === i} onClick={() => { if (exoActive) nativeAndroidBridge()?.exoSetQuality?.(0, i); else if (hlsRef.current) hlsRef.current.currentLevel = i; setLevelIdx(i); setMenu('none'); }} />
              ))}
              {pageQualities.length > 0 && (
                <>
                  {levels.length > 0 && <div className="p-menu-note">On the page (reloads stream)</div>}
                  {pageQualities.map((q) => <MenuRow key={q.k + q.label} icon={<IconQuality size={18} />} label={q.label} active={q.on} checked={q.on} onClick={() => switchServer(q)} />)}
                </>
              )}
              {!levels.length && !pageQualities.length && <div className="p-menu-note">{t('pl.singleQuality')}</div>}
            </>
          )}

          {menu === 'audio' && (
            <>
              <MenuHead title={t('player.audio')} backTo="settings" setMenu={setMenu} />
              {audioTracks.map((tr) => (
                <MenuRow key={tr.id} label={tr.name} active={audioIdx === tr.id} checked={audioIdx === tr.id} onClick={() => { if (exoActive) nativeAndroidBridge()?.exoSetAudioTrack?.(tr.id); else if (iosAvActive) iosNativeBridge()?.avSetAudioTrack?.(tr.id); else if (hlsRef.current) hlsRef.current.audioTrack = tr.id; setAudioIdx(tr.id); lsSet('easyplay.audioLang', tr.name); setMenu('none'); }} />
              ))}
              {dubOptions.length > 0 && (
                <>
                  {audioTracks.length > 0 && <div className="p-menu-note">On the page (reloads stream)</div>}
                  {dubOptions.map((s) => <MenuRow key={s.k + s.label} icon={<IconVolume size={18} />} label={cleanAudioLabel(s.label)} active={s.on} checked={s.on} onClick={() => switchServer(s)} />)}
                </>
              )}
              {!audioTracks.length && !dubOptions.length && <div className="p-menu-note">{t('pl.noAudio')}</div>}
            </>
          )}

          {menu === 'tools' && (
            <>
              <MenuHead title="A-B Loop & Frame Step" backTo="settings" setMenu={setMenu} />
              <div className="p-menu-sec">A-B Loop ([ / ] / \)</div>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 8 }}>
                <button data-nav className={`p-sitechip${loopA !== null ? ' on' : ''}`} onClick={() => { setLoopA(time); showHud(`Loop A · ${fmt(time)}`); }}>
                  Set [A]{loopA !== null ? ` ${fmt(loopA)}` : ''}
                </button>
                <button data-nav className={`p-sitechip${loopB !== null ? ' on' : ''}`} onClick={() => { setLoopB(time); showHud(`Loop B · ${fmt(time)}`); }}>
                  Set [B]{loopB !== null ? ` ${fmt(loopB)}` : ''}
                </button>
                <button data-nav className="p-sitechip" disabled={loopA === null && loopB === null} onClick={() => { setLoopA(null); setLoopB(null); showHud('Loop cleared'); }}>
                  Clear
                </button>
              </div>
              <div className="p-menu-sec">Frame-by-Frame (, / .)</div>
              <div style={{ display: 'flex', gap: 6, marginBottom: 8 }}>
                <button data-nav className="p-sitechip" style={{ flex: 1 }} onClick={() => stepFrame(-1)}>◀ −1 Frame</button>
                <button data-nav className="p-sitechip" style={{ flex: 1 }} onClick={() => stepFrame(1)}>+1 Frame ▶</button>
              </div>
              <div className="p-menu-sec">Aspect Ratio / Zoom</div>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 8 }}>
                {ZOOM_ORDER.map((z) => (
                  <button key={z} data-nav className={`p-sitechip${zoom === z ? ' on' : ''}`} onClick={() => { setZoom(z); showHud(`Aspect · ${ZOOM_LABELS[z]}`); }}>
                    {ZOOM_LABELS[z]}
                  </button>
                ))}
              </div>
              {exoActive && (
                <MenuRow
                  icon={<IconQuality size={18} />}
                  label="Match display frame rate"
                  value={frameRateMatch ? 'On' : 'Off'}
                  active={frameRateMatch}
                  checked={frameRateMatch}
                  onClick={() => setFrameRateMatch((v) => !v)}
                />
              )}
            </>
          )}

          {menu === 'subs' && (
            <>
              <MenuHead title={`Subtitles${cueSource ? ` · ${cueSource}` : ''}`} backTo="settings" setMenu={setMenu} />
              <div style={{ display: 'flex', gap: 6, marginBottom: 6 }}>
                <button data-nav className={`p-sitechip${subPickTarget === 'primary' ? ' on' : ''}`} style={{ flex: 1 }} onClick={() => setSubPickTarget('primary')}>
                  Primary (Bottom)
                </button>
                <button data-nav className={`p-sitechip${subPickTarget === 'secondary' ? ' on' : ''}`} style={{ flex: 1 }} onClick={() => setSubPickTarget('secondary')}>
                  2nd Sub (Top){secCueSource ? ' ●' : ''}
                </button>
              </div>
              <button data-nav onClick={() => {
                if (subPickTarget === 'secondary') { setSecCues([]); setSecCueSource(''); setSecSubText(''); toast('Secondary subtitle off', 'info'); return; }
                const v = videoRef.current; if (v) for (let i = 0; i < v.textTracks.length; i++) v.textTracks[i].mode = 'disabled';
                if (exoActive) nativeAndroidBridge()?.exoSetSubtitleTrack?.(-1);
                if (iosAvActive) iosNativeBridge()?.avSetSubtitleTrack?.(-1);
                setNativeSubIdx(-1); setCues([]); setCueSource(''); setSubText(''); setMenu('none');
              }}>{subPickTarget === 'secondary' ? 'Turn off 2nd subtitle' : 'Off'}</button>
              {nativeSubTracks.map((tr) => (
                <button key={`nat-sub-${tr.id}`} data-nav className={nativeSubIdx === tr.id && !cues.length ? 'on' : undefined} onClick={() => {
                  setCues([]); setSubText(''); setNativeSubIdx(tr.id); setCueSource(tr.name);
                  if (exoActive) nativeAndroidBridge()?.exoSetSubtitleTrack?.(tr.id);
                  else if (iosAvActive) iosNativeBridge()?.avSetSubtitleTrack?.(tr.id);
                  setMenu('none');
                }}>🎬 {tr.name}{tr.lang && !tr.name.toLowerCase().includes(tr.lang.toLowerCase()) ? ` (${tr.lang})` : ''}</button>
              ))}
              {pageSubtitles.map((s) => {
                const isLocalSub = s.url.startsWith('blob:') || s.url.indexOf('/api/local/sub/') >= 0;
                return (
                  <button key={`site-${s.url}`} data-nav onClick={() => void loadSiteSubtitle(s, subPickTarget)}>
                    {isLocalSub ? `📄 ${s.label} (local)` : `🌐 ${s.label} (site)`}
                  </button>
                );
              })}
              {siteTracks.map(({ t: tr, i }) => <button key={`track-${i}`} data-nav onClick={() => pickTrack(i)}>🎬 {tr.label || tr.language || `Track ${i + 1}`}</button>)}
              <div className="p-sub-quick">
                <button type="button" data-nav onClick={() => applySubTiming(subStyle.timing - 0.5)} title="Show subtitles 0.5s earlier">-0.5s</button>
                <button type="button" data-nav className={subStyle.timing !== 0 ? 'on' : undefined} onClick={() => applySubTiming(0)} title="Reset subtitle timing to 0s">Timing: {subTimingSigned}</button>
                <button type="button" data-nav onClick={() => applySubTiming(subStyle.timing + 0.5)} title="Show subtitles 0.5s later">+0.5s</button>
              </div>
              <button data-nav onClick={() => setMenu('substyle')}>Subtitle settings · {subStyle.size}px</button>
              <button data-nav onClick={() => void syncToAudio()}>🎧 Sync to audio</button>
              <div className="p-subsearch">
                <input data-nav="native" value={subSearch} placeholder={req.title} onChange={(e) => setSubSearch(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { e.stopPropagation(); void searchSubs(); } }} />
                <button data-nav onClick={() => void searchSubs()}>{t('player.searchSubs')}</button>
              </div>
              {subResults.map((r) => <button key={r.id} data-nav onClick={() => void loadExternal(r.id, `${r.language} · ${r.title}`.slice(0, 40), subPickTarget)}>{r.language} · {r.title.slice(0, 42)}</button>)}
              {!subResults.length && <div className="p-menu-note">{t('pl.osHint')}</div>}
            </>
          )}

          {menu === 'substyle' && (
            <>
              <MenuHead title={t('player.subSettings')} backTo="subs" backLabel="Back to Subtitles" setMenu={setMenu} />
              <div className="p-menu-note">{t('pl.subHint')}</div>
              {([['Size', 'size', 14, 46, 2, 'px'], ['Position', 'pos', 0, 400, 12, 'px'], ['Background', 'background', 0, 100, 10, '%'], ['Timing', 'timing', -15, 15, 0.1, 's']] as Array<[string, keyof SubStyle, number, number, number, string]>).map(([label, key, min, max, step, unit]) => {
                const adj = (dir: -1 | 1): void => {
                  const v = clamp(Number(subStyle[key]) + dir * step, min, max);
                  const nextVal = key === 'timing' ? +v.toFixed(1) : v;
                  setSubStyle({ ...subStyle, [key]: nextVal });
                  if (key === 'timing' && activeSubKey) saveRememberedSubTiming(subVideoKeys(req), activeSubKey, nextVal);
                };
                return <StepperRow key={key} label={label} display={`${key === 'timing' ? Number(subStyle.timing).toFixed(1) : Math.round(Number(subStyle[key]))}${unit}`} onDec={() => adj(-1)} onInc={() => adj(1)} />;
              })}
              <div className="p-menu-note">{t('pl.color')}</div>
              <div className="p-epseasons">
                {SUB_COLOR_CHOICES.map(([hex, name]) => <button key={hex} data-nav className={subStyle.color === hex ? 'on' : ''} style={{ color: hex }} onClick={() => setSubStyle({ ...subStyle, color: hex })}>{name}</button>)}
              </div>
              <button data-nav onClick={() => setSubStyle(SUB_STYLE_DEFAULT)}>Reset</button>
              <button data-nav onClick={() => setMenu('none')}>Done</button>
            </>
          )}

          {menu === 'enhance' && (
            <>
              <MenuHead title="Picture & Sound" backTo="settings" setMenu={setMenu} />
              <div className="p-menu-sec">Cinema Video Engine</div>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 6 }}>
                {VIDEO_PRESET_LABELS.filter(([id]) => id !== 'custom').map(([id, label]) => (
                  <button key={id} data-nav className={`p-sitechip${videoCfg.preset === id ? ' on' : ''}`} style={{ padding: '5px 10px' }} onClick={() => selectVideoPreset(id as Exclude<VideoPresetId, 'custom'>)}>
                    {label}
                  </button>
                ))}
              </div>
              {!lowMemTv && (
                <MenuRow
                  icon={<IconSun size={18} />}
                  label="Ambient cinema glow"
                  value={videoCfg.ambientGlow ? 'On' : 'Off'}
                  active={videoCfg.ambientGlow}
                  checked={videoCfg.ambientGlow}
                  onClick={() => updateVideoCfg({ ambientGlow: !videoCfg.ambientGlow })}
                />
              )}
              <div className="p-menu-sec">Pro Audio DSP Rack</div>
              <MenuRow icon={<IconVoice size={20} />} label="Dialog boost" value={dialogBoost ? 'On' : 'Off'} active={dialogBoost} checked={dialogBoost} onClick={() => updateDspCfg({ dialogueBoost: !dialogBoost })} />
              <MenuRow icon={<span aria-hidden style={{ fontSize: '1.05rem', lineHeight: 1 }}>🌙</span>} label="Night mode compressor" value={dspCfg.nightMode ? 'On' : 'Off'} active={dspCfg.nightMode} checked={dspCfg.nightMode} onClick={() => updateDspCfg({ nightMode: !dspCfg.nightMode })} />
              <div className="p-menu-note">5-Band Cinema EQ</div>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 6 }}>
                {EQ_PRESET_LABELS.map(([id, label]) => (
                  <button key={id} data-nav className={`p-sitechip${dspCfg.eqPreset === id ? ' on' : ''}`} style={{ padding: '5px 10px' }} onClick={() => updateDspCfg({ eqPreset: id as EqPresetId })}>
                    {label}
                  </button>
                ))}
              </div>
              <StepperRow
                label="Audio sync delay"
                display={`${dspCfg.delayMs >= 0 ? '+' : ''}${(dspCfg.delayMs / 1000).toFixed(2)}s`}
                onDec={() => updateDspCfg({ delayMs: clamp(dspCfg.delayMs - 50, -5000, 5000) })}
                onInc={() => updateDspCfg({ delayMs: clamp(dspCfg.delayMs + 50, -5000, 5000) })}
              />
              {!exoActive && dspCfg.delayMs < 0 && (
                <div className="p-menu-note">Web Audio applies 0 to +5.0s delay (negative offset requires native ExoPlayer).</div>
              )}
              <RangeRow label={`${t('pl.boost')} ${boost}%${boost > 100 ? ' · DSP' : ''}`} min={100} max={300} value={boost} onChange={(v) => applyBoost(v, true)} />
              <div className="p-menu-sec">Fine Picture Tuning</div>
              <RangeRow label={`${t('pl.brightness')} ${brightness}%`} min={20} max={140} value={brightness} onChange={(v) => updateVideoCfg({ preset: 'custom', brightness: v })} />
              <RangeRow label={`${t('pl.contrast')} ${contrast}%`} min={20} max={140} value={contrast} onChange={(v) => updateVideoCfg({ preset: 'custom', contrast: v })} />
              <RangeRow label={`${t('pl.saturation')} ${saturation}%`} min={0} max={200} value={saturation} onChange={(v) => updateVideoCfg({ preset: 'custom', saturation: v })} />
              <RangeRow label={`Warmth ${videoCfg.warmth}%`} min={0} max={40} value={videoCfg.warmth} onChange={(v) => updateVideoCfg({ preset: 'custom', warmth: v })} />
              {!lowMemTv && (
                <RangeRow label={`Sharpen ${videoCfg.sharpen}%`} min={0} max={100} value={videoCfg.sharpen} onChange={(v) => updateVideoCfg({ preset: 'custom', sharpen: v })} />
              )}
              <RangeRow label={`${t('pl.hue')} ${hue}°`} min={-180} max={180} value={hue} onChange={(v) => updateVideoCfg({ preset: 'custom', hue: v })} />
              <div className="p-menu-note">{t('player.speed')}</div>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                {SPEEDS.map((s) => (
                  <button key={s} data-nav className={`p-sitechip${speed === s ? ' on' : ''}`} style={{ padding: '6px 12px' }} onClick={() => { enhanceTouchedRef.current = true; setSpeed(s); }}>{speed === s ? '● ' : ''}{s}×</button>
                ))}
              </div>
              <button data-nav onClick={() => {
                enhanceTouchedRef.current = true;
                updateVideoCfg({ ...VIDEO_DEFAULTS });
                updateDspCfg({ ...AUDIO_DSP_DEFAULTS }, true);
                setSpeed(ENHANCE_DEFAULTS.speed);
              }}>Reset to defaults</button>
            </>
          )}

          {menu === 'cast' && (
            <>
              <MenuHead title="Cast & Screens" backTo={castOrigin === 'settings' ? 'settings' : undefined} backLabel="Back to Settings" setMenu={setMenu} />
              {screens.length > 0 && (
                <>
                  <div className="p-menu-sec">{t('pl.otherScreens')}</div>
                  {screens.map((sc) => <MenuRow key={sc.id} icon={<IconCast size={20} />} label={sc.name} onClick={() => castToScreen(sc)} />)}
                </>
              )}
              {!isTvClassic && (airPlayAvailable || Boolean(iosNativeBridge()?.avShowAirPlayPicker)) && (
                <>
                  <div className="p-menu-sec">AirPlay</div>
                  <MenuRow
                    icon={<IconCast size={20} />}
                    label="Choose AirPlay speaker / TV"
                    onClick={() => {
                      const ios = iosNativeBridge();
                      if (ios?.avShowAirPlayPicker) ios.avShowAirPlayPicker();
                      else (videoRef.current as (HTMLVideoElement & { webkitShowPlaybackTargetPicker?: () => void }) | null)?.webkitShowPlaybackTargetPicker?.();
                      setMenu('none');
                    }}
                  />
                </>
              )}
              <div className="p-menu-sec">Chromecast / DLNA</div>
              <button data-nav disabled={castScanning} onClick={() => void refreshCast()}>{castScanning ? 'Scanning Wi-Fi network…' : '↻ Scan network'}</button>
              {castDevices.map((d) => <MenuRow key={d.id} icon={<IconCast size={20} />} label={`${d.name} (${d.kind})`} onClick={() => void castTo(d.id)} />)}
              {!castDevices.length && !castScanning && <div className="p-menu-note">No Chromecast / DLNA devices found on your Wi-Fi network</div>}
            </>
          )}
        </div>
      )}

      <WatchPartyOverlay
        open={partyOpen}
        onClose={() => setPartyOpen(false)}
        req={req}
        playing={playing}
        time={time}
        speed={speed}
        onPartyChange={setPartyBadge}
        onSyncApply={(targetSec, shouldPlay, rate) => {
          if (Math.abs(targetSec - lastTimeRef.current) > 1.2) mediaSeek(targetSec);
          if (rate && Math.abs(rate - speedRef.current) > 0.05) setSpeed(rate);
          if (shouldPlay && !playingRef.current) mediaPlay();
          else if (!shouldPlay && playingRef.current) mediaPause();
        }}
      />

      <MiniEpgDrawer
        open={epgOpen}
        onClose={() => setEpgOpen(false)}
        channels={siblingChannels}
        activeChannelId={req.channelId}
        activeUrl={req.url}
        onZap={zapToChannel}
      />

      <PlayerShortcutsOverlay
        open={shortcutsOpen}
        live={live}
        onClose={() => setShortcutsOpen(false)}
      />
    </div>
  );
}
