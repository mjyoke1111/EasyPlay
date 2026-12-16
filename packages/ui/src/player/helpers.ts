import type { Level } from 'hls.js';
import type { JSX, ReactNode } from 'react';
import { cleanHost, detectStreamType, type StreamMetaTags } from '@easyplay/core';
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
  | 'tools';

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
}): { lvlHeight: number; qualityLabel: string; streamSpecText: string } {
  const { req, levels, levelIdx, currentHlsLevel, videoHeight, measuredFps, live, hasHdrCap, exoActive, iosAvActive } = opts;
  const lvlHeight = (levelIdx >= 0 ? levels[levelIdx] : undefined)?.height ?? 0;
  const qualityLabel = lvlHeight
    ? `${lvlHeight >= 2160 ? '4K' : `${lvlHeight}p`}${measuredFps > 0 ? String(measuredFps) : ''}`
    : levels.length ? 'Auto' : live ? 'LIVE' : req.qualityHint && req.qualityHint !== 'Auto' ? req.qualityHint : '';
  const activeHlsIdx = levelIdx >= 0 ? levelIdx : currentHlsLevel;
  const activeHlsHeight = activeHlsIdx >= 0 ? (levels[activeHlsIdx]?.height ?? 0) : 0;
  const specHeight = lvlHeight || activeHlsHeight || videoHeight;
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
  return { lvlHeight, qualityLabel, streamSpecText };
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
    const res = await d.openExternalPlayer({ url: fullUrl, playerId: target.desktopId, title, headers: req.headers });
    notify(res.ok ? `Opened in ${res.player || target.label}` : (res.error || `Could not open ${target.label}`), res.ok ? 'ok' : 'error');
    closeMenu();
    return;
  }
  const android = nativeAndroidBridge();
  if (android?.openExternalPlayer && target.androidPkg !== undefined) {
    const ok = android.openExternalPlayer(fullUrl, title, target.androidPkg);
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
