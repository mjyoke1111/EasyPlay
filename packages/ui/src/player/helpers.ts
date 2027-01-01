import type { Level } from 'hls.js';
import type { JSX, ReactNode } from 'react';
import {
  cleanHost,
  DEFAULT_PLAYER_BAR_PINS,
  detectStreamType,
  isAudioLabel,
  normalizePlayerBarPins,
  normalizeVideoHeight,
  PLAYER_BAR_CONTROL_IDS,
  type PlayerBarControlId,
  type StreamMetaTags
} from '@easyplay/core';
import { copyText, desktopBridge, nativeAndroidBridge, type PlayerRequest } from '../api';
import { parseSafeHttpUrl } from '../screens/shared';
import type { ExternalPlayerAction } from '../components/PlayerOverlays';

export type PlayerMenu =
  | 'none'
  | 'settings'
  | 'quality'
  | 'audio'
  | 'subs'
  | 'speed'
  | 'cast'
  | 'enhance'
  | 'substyle'
  | 'servers'
  | 'sleep'
  | 'external'
  | 'tools'
  | 'barpins';

export const PLAYER_BAR_PINS_KEY = 'easyplay.playerBarPins';

export interface PlayerBarControlMeta {
  id: PlayerBarControlId;
  label: string;
  shortLabel: string;
  desc: string;
  tvHidden?: boolean;
  vodOnly?: boolean;
}

export const PLAYER_BAR_CONTROLS: readonly PlayerBarControlMeta[] = [
  { id: 'subtitles', label: 'Subtitles', shortLabel: 'Subtitles', desc: 'Subtitle tracks, search, upload & styling' },
  { id: 'audio', label: 'Audio & Language', shortLabel: 'Audio', desc: 'Audio tracks, dubs & sound boost' },
  { id: 'quality', label: 'Video Quality', shortLabel: 'Quality', desc: 'Resolution / bitrate selector' },
  { id: 'cast', label: 'Cast & Screens', shortLabel: 'Cast', desc: 'Chromecast, DLNA, AirPlay & screens' },
  { id: 'pip', label: 'Picture in Picture', shortLabel: 'PiP', desc: 'Floating mini-player window', tvHidden: true },
  { id: 'fullscreen', label: 'Fullscreen', shortLabel: 'Fullscreen', desc: 'Expand or exit fullscreen', tvHidden: true },
  { id: 'episodes', label: 'Episodes / Channels', shortLabel: 'Episodes', desc: 'Episode shelf, live channels & similar titles' },
  { id: 'servers', label: 'Servers', shortLabel: 'Servers', desc: 'Switch stream host or mirror' },
  { id: 'enhance', label: 'Picture & Sound', shortLabel: 'Enhance', desc: 'Volume booster, EQ & picture tuning' },
  { id: 'speed', label: 'Playback Speed', shortLabel: 'Speed', desc: 'Adjust playback speed (0.5×–2×)', vodOnly: true },
  { id: 'zoom', label: 'Zoom / Aspect', shortLabel: 'Zoom', desc: 'Cycle Fit, Fill, 16:9, 21:9, 4:3, Stretch' },
  { id: 'tools', label: 'A-B Loop & Frame Step', shortLabel: 'Tools', desc: 'A-B loop, frame step & display match', vodOnly: true }
];

export function isValidPlayerBarControlId(val: unknown): val is PlayerBarControlId {
  return typeof val === 'string' && (PLAYER_BAR_CONTROL_IDS as readonly string[]).indexOf(val) >= 0;
}

export function getPlayerBarControlMeta(id: PlayerBarControlId): PlayerBarControlMeta {
  for (let i = 0; i < PLAYER_BAR_CONTROLS.length; i++) {
    if (PLAYER_BAR_CONTROLS[i].id === id) return PLAYER_BAR_CONTROLS[i];
  }
  return PLAYER_BAR_CONTROLS[0];
}

export function getAvailablePlayerBarControls(isTvClassic = false): PlayerBarControlMeta[] {
  return isTvClassic ? PLAYER_BAR_CONTROLS.filter((c) => !c.tvHidden) : PLAYER_BAR_CONTROLS.slice();
}

export function isPlayerBarPinned(pins: readonly PlayerBarControlId[], id: PlayerBarControlId): boolean {
  return pins.indexOf(id) >= 0;
}

export function togglePlayerBarPin(pins: readonly PlayerBarControlId[], id: PlayerBarControlId): PlayerBarControlId[] {
  const cur = normalizePlayerBarPins(pins);
  if (!isValidPlayerBarControlId(id)) return cur;
  const idx = cur.indexOf(id);
  if (idx >= 0) return cur.filter((x) => x !== id);
  return cur.concat([id]);
}

export function reorderPlayerBarPin(
  pins: readonly PlayerBarControlId[],
  id: PlayerBarControlId,
  delta: -1 | 1
): PlayerBarControlId[] {
  const cur = normalizePlayerBarPins(pins);
  const idx = cur.indexOf(id);
  const target = idx + delta;
  if (idx < 0 || target < 0 || target >= cur.length) return cur;
  const next = cur.slice();
  const tmp = next[idx];
  next[idx] = next[target];
  next[target] = tmp;
  return next;
}

export function resetPlayerBarPins(): PlayerBarControlId[] {
  return DEFAULT_PLAYER_BAR_PINS.slice();
}

export function getVisiblePlayerBarPins(
  pins: readonly PlayerBarControlId[],
  opts?: { isTvClassic?: boolean; live?: boolean }
): PlayerBarControlId[] {
  const cur = normalizePlayerBarPins(pins);
  return cur.filter((id) => {
    const meta = getPlayerBarControlMeta(id);
    if (opts?.isTvClassic && meta.tvHidden) return false;
    if (opts?.live && id === 'speed') return false;
    return true;
  });
}

export function loadPlayerBarPins(): PlayerBarControlId[] {
  try {
    if (typeof localStorage === 'undefined') return DEFAULT_PLAYER_BAR_PINS.slice();
    const raw = localStorage.getItem(PLAYER_BAR_PINS_KEY);
    if (!raw) return DEFAULT_PLAYER_BAR_PINS.slice();
    return normalizePlayerBarPins(JSON.parse(raw));
  } catch {
    return DEFAULT_PLAYER_BAR_PINS.slice();
  }
}

export function savePlayerBarPinsLocal(pins: readonly PlayerBarControlId[]): PlayerBarControlId[] {
  const next = normalizePlayerBarPins(pins);
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(PLAYER_BAR_PINS_KEY, JSON.stringify(next));
    }
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
      window.dispatchEvent(new CustomEvent('easyplay:barpins', { detail: next }));
    }
  } catch {
    /* ignore storage limits */
  }
  return next;
}

export type PlayerZoom = 'fit' | 'crop' | '16:9' | '21:9' | '4:3' | 'stretch';
export interface PlayerCue { start: number; end: number; text: string; }
export type BackupItem = NonNullable<PlayerRequest['backups']>[number];
export type BackupWithMeta = BackupItem & { meta?: StreamMetaTags; label?: string };
export type ChannelItem = NonNullable<PlayerRequest['channels']>[number];
export type PlayerTrackItem = { id: number; name: string; lang?: string };
export type SleepMode = 'off' | 'timer' | 'end';

export interface PlayerStats {
  w: number;
  h: number;
  fps: number;
  bitrate: number;
  buffer: number;
  dropped: number;
  codec?: string;
  net?: number;
}

export interface TimelineSegment {
  kind: string;
  label: string;
  start: number;
  end: number;
}

export interface MenuPrimitives {
  MenuHead: (p: { title: string; backTo?: PlayerMenu; backLabel?: string; setMenu: (m: PlayerMenu) => void }) => JSX.Element;
  MenuRow: (p: { icon?: ReactNode; label: string; value?: string | number; active?: boolean; checked?: boolean; onClick: () => void }) => JSX.Element;
  RangeRow: (p: {
    label: string;
    min: number;
    max: number;
    step?: number;
    value: number;
    defaultValue?: number;
    displayValue?: string;
    onChange: (n: number) => void;
    onReset?: () => void;
  }) => JSX.Element;
  StepperRow: (p: { label: string; display: string; onDec: () => void; onInc: () => void; onReset?: () => void }) => JSX.Element;
}

export const clampVal = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v));

export function isLocalOrBlobStreamUrl(rawUrl: string): boolean {
  return (
    rawUrl.startsWith('blob:') ||
    rawUrl.startsWith('data:') ||
    rawUrl.startsWith('file:') ||
    rawUrl.startsWith('/api/local/stream/') ||
    rawUrl.indexOf('/api/local/stream/') >= 0 ||
    rawUrl.indexOf('/api/downloads/') >= 0
  );
}

export function computeStartPositionSec(
  proxyResumeSec: number,
  initialResumeSec: number,
  fromStart?: boolean,
  live?: boolean,
  fallback = 0
): number {
  if (proxyResumeSec > 0.5) return proxyResumeSec;
  if (!fromStart && !live && initialResumeSec > 2) return initialResumeSec;
  return fallback;
}

export function hasAlternatePlaybackSource(
  req: PlayerRequest,
  browseChain: { idx: number; sites: unknown[] } | null
): boolean {
  return (
    Boolean(req.backups?.some((b) => b.url !== req.url)) ||
    Boolean(req.raceContext && !req.autoReRaced) ||
    Boolean(browseChain && browseChain.idx + 1 < browseChain.sites.length)
  );
}

export function formatNowPlayingMeta(
  req: PlayerRequest,
  live: boolean
): { epTag: string; title: string; subtitle: string; artist: string; artwork: Array<{ src: string }> } {
  const epTag = req.season && req.episode ? `S${req.season}:E${req.episode}` : '';
  const title = req.name || req.title || 'easyPLAY';
  const parts = [epTag, req.site || (live ? 'Live TV' : '')].filter(Boolean).join(' · ');
  const subtitle = parts;
  const artist = parts || 'easyPLAY';
  const artwork = [req.poster, req.backdrop !== req.poster ? req.backdrop : undefined]
    .filter((u): u is string => Boolean(u))
    .map((src) => ({ src }));
  return { epTag, title, subtitle, artist, artwork };
}

export function resolveCurrentPosSec(
  nativeActive: boolean,
  lastTime: number,
  video: HTMLVideoElement | null
): number {
  return nativeActive ? lastTime : (video?.currentTime ?? lastTime);
}

export function buildTimelineSegments(
  duration: number,
  intro: { start: number; end: number } | null,
  skipParts: Array<{ kind: string; start: number; end: number }>,
  chapters?: PlayerRequest['chapters']
): TimelineSegment[] {
  if (duration <= 0) return [];
  const segs: TimelineSegment[] = [];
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
  if (chapters?.length) {
    for (let i = 0; i < chapters.length; i++) {
      const ch = chapters[i];
      const nextStart = chapters[i + 1]?.start ?? duration;
      const end = ch.end ?? Math.min(duration, nextStart);
      if (end > ch.start) segs.push({ kind: 'chapter', label: ch.title || `Chapter ${i + 1}`, start: ch.start, end });
    }
  }
  return segs;
}

export function computeVideoAspectStyle(
  videoFilter: string | undefined,
  zoom: PlayerZoom
): Record<string, string | number> {
  const base: Record<string, string | number> = {};
  if (videoFilter) base.filter = videoFilter;
  if (zoom === 'crop') base.objectFit = 'cover';
  else if (zoom === 'stretch') base.objectFit = 'fill';
  else if (zoom === '16:9') { base.objectFit = 'fill'; base.aspectRatio = '16 / 9'; base.maxHeight = '100%'; base.maxWidth = '100%'; }
  else if (zoom === '21:9') { base.objectFit = 'cover'; base.transform = 'scale(1.32)'; }
  else if (zoom === '4:3') { base.objectFit = 'fill'; base.aspectRatio = '4 / 3'; base.maxHeight = '100%'; base.maxWidth = '100%'; }
  else base.objectFit = 'contain';
  return base;
}

const AUDIO_BADGE_MAP: Record<string, string> = {
  english: 'EN', eng: 'EN', en: 'EN',
  japanese: 'JA', jpn: 'JA', ja: 'JA',
  hindi: 'HI', hin: 'HI', hi: 'HI',
  spanish: 'ES', spa: 'ES', es: 'ES',
  french: 'FR', fra: 'FR', fre: 'FR', fr: 'FR',
  german: 'DE', deu: 'DE', ger: 'DE', de: 'DE',
  portuguese: 'PT', por: 'PT', pt: 'PT',
  arabic: 'AR', ara: 'AR', ar: 'AR',
  korean: 'KO', kor: 'KO', ko: 'KO',
  chinese: 'ZH', zho: 'ZH', chi: 'ZH', zh: 'ZH', mandarin: 'ZH', cantonese: 'ZH',
  russian: 'RU', rus: 'RU', ru: 'RU',
  italian: 'IT', ita: 'IT', it: 'IT',
  turkish: 'TR', tur: 'TR', tr: 'TR',
  tamil: 'TA', tam: 'TA', ta: 'TA',
  telugu: 'TE', tel: 'TE', te: 'TE',
  bengali: 'BN', ben: 'BN', bn: 'BN',
  urdu: 'UR', urd: 'UR', ur: 'UR',
  dutch: 'NL', nld: 'NL', dut: 'NL', nl: 'NL',
  polish: 'PL', pol: 'PL', pl: 'PL',
  indonesian: 'ID', ind: 'ID', id: 'ID',
  thai: 'TH', tha: 'TH', th: 'TH',
  vietnamese: 'VI', vie: 'VI', vi: 'VI',
  sub: 'SUB', subbed: 'SUB', subtitulado: 'SUB',
  dub: 'DUB', dubbed: 'DUB', dual: 'DUAL'
};

export function formatAudioBadge(lang?: string, name?: string, fallback = 'AUD'): string {
  const cleanLang = (lang ?? '').trim().toLowerCase();
  if (cleanLang && cleanLang !== 'und') {
    const primary = cleanLang.split(/[-_\s]+/)[0];
    if (AUDIO_BADGE_MAP[primary]) return AUDIO_BADGE_MAP[primary];
    if (/^[a-z]{2,3}$/.test(primary)) return primary.toUpperCase();
  }
  const cleanName = (name ?? '').trim().replace(/^\d+\s*[.)\-:]\s*/, '').toLowerCase();
  if (cleanName && !/^(audio|track|stream|default|main|stereo|aac|ac3|eac3)\b/.test(cleanName)) {
    const words = cleanName.split(/[^a-z0-9]+/).filter(Boolean);
    for (let i = 0; i < words.length; i++) {
      if (AUDIO_BADGE_MAP[words[i]]) return AUDIO_BADGE_MAP[words[i]];
    }
    const alnum = cleanName.replace(/[^a-z0-9]/g, '');
    if (alnum.length >= 2) return alnum.slice(0, 3).toUpperCase();
  }
  return fallback;
}

const QUALITY_LABEL_RE = /^(\d{3,4}[pi](\d{2})?|4k|8k|2k|uhd|fhd|hd|sd|auto(\s*\(.*\))?|original|full\s*hd|high|medium|low|best|worst|source)$/i;
const SERVER_LABEL_RE = /\.(com|net|org|io|tv|me|to|cc|xyz|vip|top|site|club|live|pro|info|co)$|^server\s*\d|^srv\s*\d|^vids?stream|^filemoon|^streamtape|^mp4upload|^dood/i;

/** "1. Hindi" / "2) English" -> "Hindi" / "English" so language badges never show a list number. */
export const cleanAudioLabel = (label: string): string => (label ?? '').trim().replace(/^\d+\s*[.)\-:]\s*/, '');

export const looksLikeQualityOrServer = (label: string): boolean => {
  const v = (label ?? '').trim();
  return QUALITY_LABEL_RE.test(v) || SERVER_LABEL_RE.test(v);
};

export interface PageServerLike {
  k: string;
  label: string;
  kind: string;
  on?: boolean;
}

export interface PageServerOptions<T extends PageServerLike> {
  qualities: T[];
  dubs: T[];
  currentDub: T | undefined;
  activeServerCount: number;
  activeServerLabel: string;
}

/** Single pass over a site's server list instead of four filter/find passes per render. */
export function derivePageServerOptions<T extends PageServerLike>(servers: readonly T[]): PageServerOptions<T> {
  const qualities: T[] = [];
  const dubs: T[] = [];
  let currentDub: T | undefined;
  let activeServerCount = 0;
  let activeServerLabel = '';
  let activeServerFound = false;
  for (let i = 0; i < servers.length; i++) {
    const s = servers[i];
    if (s.kind === 'q') qualities.push(s);
    else if (s.kind === 'a') {
      if (isAudioLabel(cleanAudioLabel(s.label)) && !looksLikeQualityOrServer(s.label)) {
        dubs.push(s);
        if (!currentDub || (s.on && !currentDub.on)) currentDub = s;
      }
    } else if (s.kind === 's') {
      activeServerCount += 1;
      if (s.on && !activeServerFound) { activeServerFound = true; activeServerLabel = s.label; }
    }
  }
  return { qualities, dubs, currentDub, activeServerCount, activeServerLabel };
}

export function formatQualityBadge(opts: {
  lvlHeight: number;
  activeHeight: number;
  qualityHint?: string;
}): string {
  const h = opts.lvlHeight > 0 ? opts.lvlHeight : opts.activeHeight;
  if (h >= 2160) return '4K';
  if (h >= 100) return `${h}p`;
  const hint = (opts.qualityHint ?? '').trim();
  if (hint && !/^auto$/i.test(hint)) {
    if (/\b(4k|uhd|2160p?)\b/i.test(hint)) return '4K';
    const m = /\b(\d{3,4}p)\b/i.exec(hint);
    if (m) return m[1].toLowerCase();
  }
  return 'Auto';
}

function effectiveLevelHeight(lvl?: Level): number {
  if (!lvl) return 0;
  const norm = normalizeVideoHeight(lvl.width ?? 0, lvl.height ?? 0);
  if (norm > 0) return norm;
  const bw = lvl.bitrate ?? 0;
  if (bw <= 0) return 0;
  return bw >= 9_000_000 ? 2160 : bw >= 6_000_000 ? 1440 : bw >= 2_500_000 ? 1080 : bw >= 1_000_000 ? 720 : 480;
}

export function computeStreamSpecMeta(opts: {
  req: PlayerRequest;
  levels: Level[];
  levelIdx: number;
  currentHlsLevel: number;
  videoHeight: number;
  measuredFps: number;
  live: boolean;
  hasHdrCap: boolean;
  exoActive: boolean;
  iosAvActive: boolean;
}): { lvlHeight: number; activeHeight: number; qualityBadge: string; qualityLabel: string; streamSpecText: string } {
  const { req, levels, levelIdx, currentHlsLevel, videoHeight, measuredFps, live, hasHdrCap, exoActive, iosAvActive } = opts;
  const lvlHeight = effectiveLevelHeight(levelIdx >= 0 ? levels[levelIdx] : undefined);
  const activeIdx = levelIdx >= 0 ? levelIdx : currentHlsLevel;
  const activeLvlHeight = activeIdx >= 0 ? effectiveLevelHeight(levels[activeIdx]) : 0;
  const activeHeight = lvlHeight || activeLvlHeight || videoHeight;
  const qualityBadge = formatQualityBadge({ lvlHeight, activeHeight, qualityHint: req.qualityHint });
  const qualityLabel = lvlHeight
    ? `${lvlHeight >= 2160 ? '4K' : `${lvlHeight}p`}${measuredFps > 0 ? String(measuredFps) : ''}`
    : levels.length
      ? (activeHeight >= 100 ? `Auto · ${activeHeight >= 2160 ? '4K' : `${activeHeight}p`}` : 'Auto')
      : live
        ? (activeHeight >= 100 ? (activeHeight >= 2160 ? '4K' : `${activeHeight}p`) : 'LIVE')
        : activeHeight >= 100
          ? (activeHeight >= 2160 ? '4K' : `${activeHeight}p`)
          : req.qualityHint && req.qualityHint !== 'Auto'
            ? req.qualityHint
            : 'Auto';
  const specHeight = activeHeight;
  const specQuality = specHeight >= 2160 ? '4K' : specHeight >= 100 ? `${specHeight}p` : (req.qualityHint && req.qualityHint !== 'Auto' ? req.qualityHint : (live ? 'LIVE' : ''));
  const rawStreamType = req.type && req.type !== 'unknown' ? req.type : detectStreamType(req.url);
  const specProto = rawStreamType === 'hls' ? 'HLS' : rawStreamType === 'dash' ? 'DASH' : rawStreamType === 'mp4' || rawStreamType === 'webm' ? 'MP4' : rawStreamType === 'ts' ? 'TS' : '';
  const specHost = req.site ? (cleanHost(req.site) || req.site) : '';
  const specLatency = req.ttfbMs && req.ttfbMs > 0 ? `${(req.ttfbMs / 1000).toFixed(2)}s` : '';
  const streamSpecText = [
    specQuality,
    hasHdrCap && specHeight >= 1080 ? 'HDR' : '',
    specProto,
    exoActive ? 'ExoPlayer' : iosAvActive ? 'AVPlayer' : '',
    specHost || specLatency
  ].filter(Boolean).join(' · ');
  return { lvlHeight, activeHeight, qualityBadge, qualityLabel, streamSpecText };
}

export type ExternalLaunchTarget = {
  desktopId?: string;
  androidPkg?: string;
  scheme?: 'vlc' | 'infuse' | 'outplayer' | 'iina' | 'copy';
  label: string;
};

export function buildExternalQuickActions(
  isTvClassic: boolean,
  externalPlayers: Array<{ id: string; name: string }>,
  onLaunch: (target: ExternalLaunchTarget) => void
): ExternalPlayerAction[] {
  if (isTvClassic) return [];
  const desk = desktopBridge();
  if (desk?.openExternalPlayer) {
    if (externalPlayers.length > 0) {
      return externalPlayers.slice(0, 3).map((p) => ({
        id: `desk-${p.id}`,
        label: p.name,
        onLaunch: () => onLaunch({ desktopId: p.id, label: p.name })
      }));
    }
    return [{ id: 'desk-default', label: 'System Player (mpv / VLC)', onLaunch: () => onLaunch({ desktopId: 'default', label: 'System default' }) }];
  }
  if (nativeAndroidBridge()?.openExternalPlayer) {
    return [
      { id: 'and-vlc', label: 'VLC', onLaunch: () => onLaunch({ androidPkg: 'org.videolan.vlc', label: 'VLC' }) },
      { id: 'and-mx', label: 'MX Player', onLaunch: () => onLaunch({ androidPkg: 'com.mxtech.videoplayer.ad', label: 'MX Player' }) },
      { id: 'and-sys', label: 'Android Player', onLaunch: () => onLaunch({ androidPkg: '', label: 'Android player' }) }
    ];
  }
  return [
    { id: 'web-vlc', label: 'VLC', onLaunch: () => onLaunch({ scheme: 'vlc', label: 'VLC' }) },
    { id: 'web-iina', label: 'IINA', onLaunch: () => onLaunch({ scheme: 'iina', label: 'IINA' }) },
    { id: 'web-infuse', label: 'Infuse', onLaunch: () => onLaunch({ scheme: 'infuse', label: 'Infuse' }) }
  ];
}

export async function launchExternalPlayer(
  req: PlayerRequest,
  target: ExternalLaunchTarget,
  playUrlFn: (r: PlayerRequest) => { url: string; proxied: boolean },
  mediaPauseFn: () => void,
  notify: (msg: string, kind?: 'info' | 'ok' | 'error') => void,
  closeMenu: () => void
): Promise<void> {
  const resolved = playUrlFn({ ...req, forceProxy: true }).url;
  const fullUrl = resolved.startsWith('/') ? `${window.location.origin}${resolved}` : resolved;
  const title = req.name || req.title || 'easyPLAY';
  if (target.scheme === 'copy') {
    const copied = await copyText(fullUrl);
    notify(copied ? 'Direct stream URL copied' : 'Could not copy stream URL', copied ? 'ok' : 'error');
    closeMenu();
    return;
  }
  mediaPauseFn();
  const d = desktopBridge();
  if (d?.openExternalPlayer && target.desktopId) {
    const subs = Array.isArray(req.subtitles) ? req.subtitles.slice(0, 8) : undefined;
    const res = await d.openExternalPlayer({
      url: fullUrl,
      playerId: target.desktopId,
      title,
      headers: req.headers,
      ...(subs && subs.length ? { subtitles: subs } : {})
    });
    notify(res.ok ? `Opened in ${res.player || target.label}` : (res.error || `Could not open ${target.label}`), res.ok ? 'ok' : 'error');
    closeMenu();
    return;
  }
  const android = nativeAndroidBridge() as (ReturnType<typeof nativeAndroidBridge> & {
    openExternalPlayerWithSubs?: (url: string, title: string, pkg: string, subsJson: string) => boolean;
  }) | null;
  if ((android?.openExternalPlayerWithSubs || android?.openExternalPlayer) && target.androidPkg !== undefined) {
    const subsJson = Array.isArray(req.subtitles) && req.subtitles.length
      ? JSON.stringify(req.subtitles.slice(0, 8).map((s) => s.url).filter(Boolean))
      : '';
    const ok = android.openExternalPlayerWithSubs && subsJson
      ? android.openExternalPlayerWithSubs(fullUrl, title, target.androidPkg, subsJson)
      : android.openExternalPlayer!(fullUrl, title, target.androidPkg);
    notify(ok ? `Opening in ${target.label}…` : 'No external video player found', ok ? 'ok' : 'error');
    closeMenu();
    return;
  }
  const safeUrl = parseSafeHttpUrl(fullUrl);
  if (!safeUrl) {
    notify('Blocked external handoff: only http:// and https:// stream URLs are allowed', 'error');
    closeMenu();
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
  notify(`Handing off to ${target.label}…`, 'info');
  closeMenu();
}
