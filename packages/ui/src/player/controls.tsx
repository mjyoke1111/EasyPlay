import { Suspense, lazy, memo, useCallback, useEffect, useRef, useState, type MutableRefObject, type RefObject } from 'react';
import type { CatalogEpisode, CatalogTitle, PlayerBarControlId, SiteSubtitle } from '@easyplay/core';
import type { Level } from 'hls.js';
import type { PlayerRequest, SiteSnapshot } from '../api';
import { CodecFailoverNotice, SeekDeltaPill, type ExternalPlayerAction } from '../components/PlayerPills';
import { t } from '../i18n';
import {
  IconBack, IconCast, IconClose, IconEpisodes, IconEqualizer, IconFf10, IconFullscreen, IconFullscreenExit,
  IconGear, IconNext, IconPause, IconPip, IconPlay, IconPlayerHome, IconPrev,
  IconRw10, IconServers, IconSliders, IconSpeed, IconSubs, IconSun, IconVolume, IconWatchParty, IconZoom
} from '../icons';
import type { SubStyle } from '../theme';
import { navigate } from '../store';
import { formatEndsAtClock } from '../ux-helpers';
import {
  clampVal,
  getVisiblePlayerBarPins,
  type ChannelItem,
  type PlayerMenu,
  type PlayerStats,
  type PlayerTrackItem,
  type PlayerZoom,
  type SleepMode,
  type TimelineSegment
} from './helpers';

const LazyWatchPartyOverlay = lazy(() =>
  import('../components/PlayerOverlays').then((m) => ({ default: m.WatchPartyOverlay }))
);
const LazyMiniEpgDrawer = lazy(() =>
  import('../components/PlayerOverlays').then((m) => ({ default: m.MiniEpgDrawer }))
);
const LazyPlayerShortcutsOverlay = lazy(() =>
  import('../components/PlayerOverlays').then((m) => ({ default: m.PlayerShortcutsOverlay }))
);

export interface PlayerControlsProps {
  req: PlayerRequest;
  isTvClassic: boolean;
  ready: boolean;
  playing: boolean;
  buffering: boolean;
  live: boolean;
  error: string | null;
  decodeNotice: { title: string; detail: string } | null;
  setDecodeNotice: (v: { title: string; detail: string } | null) => void;
  externalQuickActions: ExternalPlayerAction[];
  openExternalMenu: () => void;
  browseChain: { idx: number; sites: Array<{ host: string }> } | null;
  pageServers: NonNullable<SiteSnapshot['servers']>;
  reRacing: boolean;
  reRaceBetterSource: () => Promise<void>;
  retryPlayback: () => void;
  nativeActive: boolean;
  brightness: number;
  enhanceActive: boolean;
  enhanceBadge: string;
  dlSpeed: string;
  syncingBanner: boolean;
  hudText: string;
  autoplayMuted: boolean;
  muted: boolean;
  onUnmutePill: () => void;
  gestureHud: { kind: 'brightness' | 'volume'; value: number } | null;
  reconnecting: string | null;
  secSubText: string;
  effectiveSubText: string;
  subStyle: SubStyle;
  debug: boolean;
  stats: PlayerStats | null;
  proxied: boolean;
  hasSkipBtn: boolean;
  skipBtnLabel: string;
  triggerSkip: () => void;
  hasNextBtn: boolean;
  nextBtnLabel: string;
  triggerNextAction: () => void;
  upNextSec: number | null;
  nextEp: CatalogEpisode | null;
  switchingEp: boolean;
  setUpNextSec: (v: number | null) => void;
  playSeriesEpisode: (s: number, e: number) => Promise<void>;
  seekHint: number;
  seekStep: number;
  seekTargetLabel: string | undefined;
  zapDigits: string;
  siblingChannels: ChannelItem[];
  zapToChannel: (c: ChannelItem) => void;
  controlsVisible: boolean;
  episodesOpen: boolean;
  setEpisodesOpen: (open: boolean) => void;
  epgOpen: boolean;
  setEpgOpen: (fn: (o: boolean) => boolean) => void;
  partyOpen: boolean;
  setPartyOpen: (v: boolean | ((o: boolean) => boolean)) => void;
  partyBadge: { code: string; members: number; hostToken?: string } | null;
  setPartyBadge: (info: { code: string; members: number; hostToken?: string } | null) => void;
  effectiveReqPartyCode: string;
  onLeaveParty: () => void;
  onPartyExited: () => void;
  shortcutsOpen: boolean;
  setShortcutsOpen: (open: boolean) => void;
  menu: PlayerMenu;
  setMenu: (m: PlayerMenu) => void;
  streamSpecText: string;
  subtitleParts: string[];
  loopA: number | null;
  loopB: number | null;
  sleepMode: SleepMode;
  sleepTimerText: string;
  hasCenterPrev: boolean;
  hasCenterNext: boolean;
  triggerCenterPrev: () => void;
  triggerCenterNext: () => void;
  time: number;
  duration: number;
  speed: number;
  mediaSeek: (sec: number) => void;
  mediaPlay: () => void;
  mediaPause: () => void;
  mediaTogglePlay: () => void;
  mediaToggleMute: () => void;
  applyVolume: (next: number, unmute?: boolean) => void;
  volume: number;
  tipText: string;
  setTipText: (fn: string | ((c: string) => string)) => void;
  showRemaining: boolean;
  setShowRemaining: (fn: (r: boolean) => boolean) => void;
  seekHover: { pct: number; sec: number } | null;
  setSeekHover: (v: { pct: number; sec: number } | null) => void;
  seekHoverLabel: string;
  seekPct: number;
  bufPct: number;
  timelineSegments: TimelineSegment[];
  seekCleanupRef: MutableRefObject<(() => void) | null>;
  videoRef: RefObject<HTMLVideoElement | null>;
  nativeActiveRef: MutableRefObject<boolean>;
  lastDurRef: MutableRefObject<number>;
  lastTimeRef: MutableRefObject<number>;
  playingRef: MutableRefObject<boolean>;
  speedRef: MutableRefObject<number>;
  setTime: (t: number) => void;
  setSpeed: (s: number) => void;
  canShelf: boolean;
  flatEpisodes: CatalogEpisode[];
  seasons: number[];
  epSeason: number;
  setEpSeason: (s: number) => void;
  seasonEpisodes: CatalogEpisode[];
  moreLike: CatalogTitle[];
  switchServer: (s: { k: string; label: string; kind: string }, keepMenu?: boolean) => void;
  activeServerCount: number;
  activePageSrv: string;
  levels: Level[];
  lvlHeight: number;
  qualityBadge: string;
  qualityLabel: string;
  langBadge: string;
  langLabelFull: string;
  pageSubtitles: SiteSubtitle[];
  siteTracksLength: number;
  nativeSubTracks: PlayerTrackItem[];
  nativeSubIdx: number;
  cueSource: string;
  barPins: PlayerBarControlId[];
  zoom: PlayerZoom;
  zoomLabel: string;
  cycleZoom: () => void;
  inPip: boolean;
  togglePip: () => Promise<void>;
  isFs: boolean;
  toggleFullscreen: () => void;
  setCastOrigin: (orig: 'main' | 'settings') => void;
  refreshCast: () => Promise<void>;
  fmt: (sec: number) => string;
  onClose: () => void;
}

export const PlayerControls = memo(function PlayerControls(p: PlayerControlsProps): JSX.Element {
  const [curtainMounted, setCurtainMounted] = useState(() => !p.ready);
  useEffect(() => {
    if (!p.ready) {
      setCurtainMounted(true);
      return;
    }
    const tmr = window.setTimeout(() => setCurtainMounted(false), 300);
    return () => window.clearTimeout(tmr);
  }, [p.ready]);

  const tipHandlers = (label: string) => ({
    onMouseEnter: () => p.setTipText(label),
    onMouseLeave: () => p.setTipText((c) => (c === label ? '' : c)),
    onFocus: () => p.setTipText(label),
    onBlur: () => p.setTipText((c) => (c === label ? '' : c))
  });
  const toggleMenu = (target: PlayerMenu): void => p.setMenu(p.menu === target ? 'none' : target);
  const visiblePins = getVisiblePlayerBarPins(p.barPins, { isTvClassic: p.isTvClassic, live: p.live });

  // Stable handlers so memoized overlays skip re-renders on 4 Hz time updates.
  const pRef = useRef(p);
  pRef.current = p;
  const closeParty = useCallback(() => pRef.current.setPartyOpen(false), []);
  const reopenParty = useCallback(() => pRef.current.setPartyOpen(true), []);
  const partyTime = useCallback(() => pRef.current.lastTimeRef.current, []);
  const syncParty = useCallback((targetSec: number, shouldPlay: boolean, rate: number) => {
    const cur = pRef.current;
    if (Math.abs(targetSec - cur.lastTimeRef.current) > 1.2) cur.mediaSeek(targetSec);
    if (rate && Math.abs(rate - cur.speedRef.current) > 0.05) cur.setSpeed(rate);
    if (shouldPlay && !cur.playingRef.current) cur.mediaPlay();
    else if (!shouldPlay && cur.playingRef.current) cur.mediaPause();
  }, []);
  const closeEpg = useCallback(() => pRef.current.setEpgOpen(() => false), []);
  const closeShortcuts = useCallback(() => pRef.current.setShortcutsOpen(false), []);

  type CornerBtnSpec = {
    cls?: string;
    active?: boolean;
    title: string;
    tip?: string;
    ariaLabel?: string;
    onClick: () => void;
    content: JSX.Element;
  };
  const epTitle = p.siblingChannels.length > 1 ? 'Channels' : p.flatEpisodes.length > 0 ? t('player.episodes') : 'More like this';
  const cornerSpecs: Record<PlayerBarControlId, CornerBtnSpec> = {
    subtitles: {
      cls: 'p-badge',
      active: Boolean(p.cueSource || p.nativeSubIdx >= 0),
      title: t('player.subtitles'),
      tip: p.cueSource ? `Subtitles · ${p.cueSource}` : t('player.subtitles'),
      onClick: () => toggleMenu('subs'),
      content: <IconSubs size={23} />
    },
    audio: {
      cls: 'p-badge',
      active: p.menu === 'audio',
      title: 'Language / Sub / Dub',
      tip: p.langLabelFull ? `Audio · ${p.langLabelFull}` : 'Audio & Language',
      onClick: () => toggleMenu('audio'),
      content: <span className="p-cutout">{p.langBadge || 'AUD'}</span>
    },
    quality: {
      cls: 'p-badge',
      active: p.menu === 'quality',
      title: t('player.quality'),
      tip: p.qualityLabel ? `Quality · ${p.qualityLabel}` : t('player.quality'),
      onClick: () => toggleMenu('quality'),
      content: <span className="p-cutout">{p.qualityBadge || 'Auto'}</span>
    },
    cast: {
      active: p.menu === 'cast',
      title: 'Cast to TV / Chromecast / DLNA',
      ariaLabel: 'Cast to TV / Chromecast / DLNA',
      onClick: () => {
        if (p.menu === 'cast') p.setMenu('none');
        else { p.setCastOrigin('main'); p.setMenu('cast'); void p.refreshCast(); }
      },
      content: <IconCast size={21} />
    },
    pip: {
      cls: 'p-pip-btn',
      active: p.inPip,
      title: t('player.pip'),
      ariaLabel: t('player.pip'),
      onClick: () => void p.togglePip(),
      content: <IconPip size={21} />
    },
    fullscreen: {
      active: p.isFs,
      title: p.isFs ? 'Exit full screen' : t('player.fullscreen'),
      onClick: p.toggleFullscreen,
      content: p.isFs ? <IconFullscreenExit size={22} /> : <IconFullscreen size={22} />
    },
    episodes: {
      active: p.episodesOpen,
      title: epTitle,
      onClick: () => p.setEpisodesOpen(!p.episodesOpen),
      content: <IconEpisodes size={22} />
    },
    servers: {
      active: p.menu === 'servers',
      title: t('player.servers'),
      tip: p.activePageSrv ? `Servers · ${p.activePageSrv}` : t('player.servers'),
      onClick: () => toggleMenu('servers'),
      content: <IconServers size={21} />
    },
    enhance: {
      cls: p.enhanceBadge ? 'p-badge' : undefined,
      active: p.enhanceActive || p.menu === 'enhance',
      title: 'Picture & Sound',
      ariaLabel: 'Picture & Sound',
      onClick: () => toggleMenu('enhance'),
      content: p.enhanceBadge ? <span className="p-cutout">{p.enhanceBadge}</span> : <IconEqualizer size={21} />
    },
    speed: {
      cls: 'p-badge',
      active: p.menu === 'speed' || p.speed !== 1,
      title: 'Playback speed',
      tip: `Speed · ${p.speed}×`,
      onClick: () => toggleMenu('speed'),
      content: p.speed !== 1 ? <span className="p-cutout">{p.speed}×</span> : <IconSpeed size={21} />
    },
    zoom: {
      cls: p.zoom !== 'fit' ? 'p-badge' : undefined,
      active: p.zoom !== 'fit',
      title: `Zoom · ${p.zoomLabel}`,
      onClick: p.cycleZoom,
      content: p.zoom !== 'fit' ? <span className="p-cutout">{p.zoomLabel.toUpperCase()}</span> : <IconZoom size={21} />
    },
    tools: {
      cls: p.loopA !== null ? 'p-badge' : undefined,
      active: p.menu === 'tools' || p.loopA !== null,
      title: 'A-B Loop & Frame Step',
      onClick: () => toggleMenu('tools'),
      content: p.loopA !== null ? <span className="p-cutout">A-B</span> : <IconSliders size={21} />
    }
  };

  return (
    <>
      {!p.nativeActive && p.brightness < 100 && <div className="p-bright-dim" style={{ opacity: (100 - p.brightness) / 100 }} aria-hidden />}

      {!p.error && curtainMounted && (
        <div className={`p-curtain${p.ready ? ' gone' : ''}`}>
          {(p.req.backdrop || p.req.poster) && <div className="curtain-bg" style={{ backgroundImage: `url(${p.req.backdrop || p.req.poster})` }} />}
          <div className="curtain-vignette" />
          <div className="curtain-card">
            {p.req.poster ? <img className="curtain-poster" src={p.req.poster} alt="" decoding="async" onError={(e) => (e.currentTarget.style.display = 'none')} /> : <div className="curtain-emblem"><IconPlay size={28} /></div>}
            <div className="curtain-info">
              <h2>{p.req.name || p.req.title}</h2>
              {p.req.season && p.req.episode ? <span className="curtain-ep">Season {p.req.season} · Episode {p.req.episode}</span> : null}
              <div className="curtain-status-row">
                <div className="curtain-rings"><span className="ring-a" /><span className="ring-b" /></div>
                <span>Starting playback…{p.dlSpeed ? ` · ${p.dlSpeed}` : ''}</span>
              </div>
              {p.req.site && <div className="curtain-meta"><span className="curtain-host">{p.req.site}</span></div>}
            </div>
          </div>
        </div>
      )}

      {p.ready && p.buffering && !p.error && (
        <div className="p-buf-ring" aria-label="Buffering">
          <div className="curtain-rings"><span className="ring-a" /><span className="ring-b" /></div>
          {p.dlSpeed && <span className="p-buf-speed">{p.dlSpeed}</span>}
        </div>
      )}

      {p.syncingBanner && <div className="p-sync-banner">Syncing subtitles…</div>}
      {p.hudText && <div className="p-hud">{p.hudText}</div>}
      {p.autoplayMuted && p.muted && !p.error && (
        <button type="button" className="p-unmute-pill" data-nav onClick={(e) => { e.stopPropagation(); p.onUnmutePill(); }}>
          🔇 Tap for sound
        </button>
      )}
      {p.gestureHud && (() => {
        const isBright = p.gestureHud.kind === 'brightness';
        const isBoost = !isBright && p.gestureHud.value > 100;
        const pct = isBright
          ? ((p.gestureHud.value - 20) / 180) * 100
          : isBoost
            ? (p.gestureHud.value / 400) * 100
            : p.gestureHud.value;
        return (
          <div className={`p-gesture ${isBright ? 'p-gesture-left' : 'p-gesture-right'}`} role="status">
            {isBright ? <IconSun size={26} /> : <IconVolume size={26} />}
            <div className="p-gesture-track">
              <div className={`p-gesture-fill${isBoost ? ' is-boost' : ''}`} style={{ height: `${clampVal(pct, 0, 100)}%` }} />
            </div>
            <span>{p.gestureHud.value}%</span>
            <small className="p-gesture-lbl">{isBright ? t('pl.brightness') : isBoost ? 'Volume · Boost' : 'Volume'}</small>
          </div>
        );
      })()}
      {p.reconnecting && <div className="p-reconnect">{p.reconnecting}</div>}

      {p.decodeNotice && !p.error && (
        <CodecFailoverNotice
          title={p.decodeNotice.title}
          detail={p.decodeNotice.detail}
          actions={p.externalQuickActions}
          onOpenExternalMenu={p.openExternalMenu}
          onDismiss={() => p.setDecodeNotice(null)}
        />
      )}

      {p.error && (
        <div className="p-error">
          {p.decodeNotice ? (
            <CodecFailoverNotice
              inline
              title={p.decodeNotice.title}
              detail={p.decodeNotice.detail}
              actions={p.externalQuickActions}
              onOpenExternalMenu={p.openExternalMenu}
            />
          ) : (
            <div>⚠ {p.error}</div>
          )}
          <div className="toolbar">
            {!p.decodeNotice && <button data-nav onClick={p.openExternalMenu}>External player</button>}
            {p.browseChain && p.browseChain.idx + 1 < p.browseChain.sites.length && (
              <button className="primary" data-nav onClick={() => { p.onClose(); window.dispatchEvent(new CustomEvent('easyplay:next-source')); }}>Next source ⏭</button>
            )}
            {p.pageServers.length > 0 && <button data-nav onClick={() => p.setMenu('servers')}>{t('player.servers')}</button>}
            {p.req.raceContext && <button data-nav disabled={p.reRacing} onClick={() => void p.reRaceBetterSource()}>{p.reRacing ? 'Racing…' : '⚡ Find faster source'}</button>}
            <button data-nav onClick={p.retryPlayback}>Retry</button>
            <button data-nav onClick={p.onClose}>Back</button>
          </div>
        </div>
      )}

      {p.secSubText && (
        <div className="p-subs p-subs-secondary" style={{ fontSize: Math.max(14, p.subStyle.size - 2), color: '#FFE88A', background: p.subStyle.background > 0 ? `rgba(0,0,0,${p.subStyle.background / 100})` : 'transparent' }}>
          {p.secSubText}
        </div>
      )}

      {p.effectiveSubText && (
        <div className="p-sub-box" style={{ bottom: p.subStyle.pos }}>
          <div className="p-subs" style={{ fontSize: p.subStyle.size, color: p.subStyle.color, background: p.subStyle.background > 0 ? `rgba(0,0,0,${p.subStyle.background / 100})` : 'transparent' }}>
            {p.effectiveSubText}
          </div>
        </div>
      )}

      {p.debug && p.stats && (
        <div className="p-debug">
          <div>{p.stats.w}×{p.stats.h}{p.stats.fps ? ` @ ${p.stats.fps}fps` : ''}</div>
          <div>{p.stats.bitrate || '—'} kbps · buffer {p.stats.buffer.toFixed(1)}s</div>
          <div>{p.stats.codec ? `${p.stats.codec} · ` : ''}{p.stats.net ? `net ${p.stats.net} kbps` : 'net —'}</div>
          <div>dropped {p.stats.dropped}</div>
          <div>{p.proxied ? 'proxy' : 'direct'} · {p.req.type ?? 'auto'}</div>
        </div>
      )}

      {p.hasSkipBtn && <button className="p-skipintro" data-nav onClick={p.triggerSkip}>{p.skipBtnLabel}</button>}
      {p.hasNextBtn && <button className="p-next" data-nav onClick={p.triggerNextAction}>{p.nextBtnLabel}</button>}
      {p.upNextSec !== null && p.nextEp && (
        <div className="p-upnext" role="dialog" aria-label="Up next">
          <div className="p-upnext-card">
            {p.nextEp.thumb && <img className="p-upnext-thumb" src={p.nextEp.thumb} alt="" loading="lazy" decoding="async" onError={(e) => { e.currentTarget.style.display = 'none'; }} />}
            <div className="p-upnext-meta">
              <div className="p-upnext-kicker">{p.upNextSec > 0 ? `Up next in ${p.upNextSec}s` : 'Up next'}</div>
              <div className="p-upnext-series">{p.req.name || p.req.title}</div>
              <div className="p-upnext-title">S{p.nextEp.season}:E{p.nextEp.number} · {p.nextEp.title}</div>
              {p.nextEp.overview && <div className="p-upnext-desc">{p.nextEp.overview}</div>}
            </div>
          </div>
          <div className="p-upnext-actions">
            <button className="primary" data-nav disabled={p.switchingEp} onClick={() => { p.setUpNextSec(null); void p.playSeriesEpisode(p.nextEp!.season, p.nextEp!.number); }}>
              {p.upNextSec > 0 ? '▶ Play now' : '▶ Play next episode'}
            </button>
            <button data-nav onClick={() => p.setUpNextSec(null)}>Not now</button>
          </div>
        </div>
      )}
      {p.seekHint !== 0 && (
        <SeekDeltaPill deltaSec={p.seekHint} stepSec={p.seekStep} targetTimeLabel={p.seekTargetLabel} />
      )}
      {p.live && <div className="p-live">● LIVE</div>}
      {p.zapDigits && p.siblingChannels.length > 0 && (() => {
        const idx = parseInt(p.zapDigits, 10) - 1;
        const preview = idx >= 0 && idx < p.siblingChannels.length ? p.siblingChannels[idx] : null;
        return (
          <div className="p-zap-osd" role="status" aria-live="polite">
            <span className="p-zap-num">CH {p.zapDigits}</span>
            <span className="p-zap-name">{preview ? preview.name : `1–${p.siblingChannels.length}`}</span>
          </div>
        );
      })()}

      <div className={`p-top ${p.controlsVisible || p.episodesOpen ? '' : 'hidden'}`}>
        <button className="p-back" data-nav onClick={p.onClose} title="Back"><IconBack size={22} /></button>
        <div className="p-title">
          <div className="p-title-row">
            <span className="t">{p.req.name || p.req.title}</span>
            {p.streamSpecText && <span className="p-spec-pill">{p.streamSpecText}</span>}
          </div>
          {p.subtitleParts.length > 0 && <span className="q">{p.subtitleParts.join(' · ')}</span>}
        </div>
        <div className="p-top-pills">
          {p.partyBadge && (
            <div className="p-party-pill-group">
              <button type="button" className="p-sleep-pill p-party-pill" data-nav onClick={() => p.setPartyOpen((o) => !o)} title="Watch Party">
                <IconWatchParty size={14} /> <span>{p.partyBadge.code} · {p.partyBadge.members}</span>
              </button>
              <button
                type="button"
                className="p-sleep-pill p-party-pill p-party-pill-leave"
                data-nav
                onClick={p.onLeaveParty}
                title={p.partyBadge.hostToken ? 'End Watch Party' : 'Leave Watch Party'}
                aria-label={p.partyBadge.hostToken ? 'End Watch Party' : 'Leave Watch Party'}
              >
                <IconClose size={12} />
              </button>
            </div>
          )}
          {p.loopA !== null && (
            <button type="button" className="p-sleep-pill" data-nav onClick={() => p.setMenu('tools')} title="A-B Loop active">
              🔁 {p.fmt(p.loopA)}{p.loopB !== null ? `–${p.fmt(p.loopB)}` : '…'}
            </button>
          )}
          {p.sleepMode !== 'off' && (
            <button type="button" className="p-sleep-pill" data-nav onClick={() => p.setMenu(p.menu === 'sleep' ? 'none' : 'sleep')} title="Sleep timer">
              🌙 {p.sleepTimerText}
            </button>
          )}
        </div>
        <button className="p-home-btn" data-nav onClick={() => { p.onClose(); navigate('/home'); }} title="Home"><IconPlayerHome size={20} /></button>
      </div>

      <div className={`p-center ${p.controlsVisible && p.ready && !p.error && !p.episodesOpen ? '' : 'hidden'}`}>
        {(p.hasCenterPrev || p.hasCenterNext) && (p.hasCenterPrev
          ? <button className="p-round small p-center-nav" data-nav onClick={p.triggerCenterPrev} title="Previous"><IconPrev size={24} /></button>
          : <span className="p-center-nav p-center-gap" aria-hidden="true" />)}
        {!p.live && <button className="p-round small" data-nav onClick={() => p.mediaSeek(Math.max(0, p.time - 10))} title="Back 10s"><IconRw10 size={28} /></button>}
        <button className="p-round" data-nav onClick={p.mediaTogglePlay} title="Play / Pause">
          {p.playing ? <IconPause size={36} /> : <IconPlay size={36} />}
        </button>
        {!p.live && (
          <button className="p-round small" data-nav onClick={() => p.mediaSeek(p.duration > 0 ? Math.min(p.duration, p.time + 10) : p.time + 10)} title="Forward 10s">
            <IconFf10 size={28} />
          </button>
        )}
        {(p.hasCenterPrev || p.hasCenterNext) && (p.hasCenterNext
          ? <button className="p-round small p-center-nav" data-nav onClick={p.triggerCenterNext} title="Next"><IconNext size={24} /></button>
          : <span className="p-center-nav p-center-gap" aria-hidden="true" />)}
      </div>

      <div className={`p-bottom ${p.controlsVisible || p.episodesOpen ? '' : 'hidden'} ${p.episodesOpen ? 'shelf-open' : ''}`}>
        {p.tipText && !p.episodesOpen && <div className="p-tip">{p.tipText}</div>}
        <div className="p-timerow">
          <span className="p-time">{p.live ? '' : p.fmt(p.time)}</span>
          {!p.live && (
            <div
              className="p-seek" data-nav="native" role="slider" aria-label="Seek" tabIndex={0}
              onPointerDown={(e) => {
                const el = e.currentTarget as HTMLElement;
                let latestTarget = -1;
                let scrubTimer: number | undefined;
                const computeTarget = (cx: number): number => {
                  const r = el.getBoundingClientRect();
                  const pct = clampVal((cx - r.left) / Math.max(1, r.width), 0, 1);
                  const dur = p.nativeActiveRef.current ? p.lastDurRef.current : (p.videoRef.current?.duration ?? 0);
                  return isFinite(dur) && dur > 0 ? pct * dur : -1;
                };
                const seekAt = (cx: number, immediate: boolean): void => {
                  const target = computeTarget(cx);
                  if (target < 0) return;
                  latestTarget = target;
                  p.setTime(target);
                  p.lastTimeRef.current = target;
                  if (immediate) {
                    window.clearTimeout(scrubTimer);
                    scrubTimer = undefined;
                    p.mediaSeek(target);
                  } else if (scrubTimer === undefined) {
                    scrubTimer = window.setTimeout(() => {
                      scrubTimer = undefined;
                      if (latestTarget >= 0) p.mediaSeek(latestTarget);
                    }, 110);
                  }
                };
                seekAt(e.clientX, true);
                const onMove = (ev: PointerEvent) => seekAt(ev.clientX, false);
                const cleanup = (): void => {
                  window.clearTimeout(scrubTimer);
                  scrubTimer = undefined;
                  if (latestTarget >= 0) p.mediaSeek(latestTarget);
                  window.removeEventListener('pointermove', onMove);
                  window.removeEventListener('pointerup', cleanup);
                  window.removeEventListener('pointercancel', cleanup);
                  if (p.seekCleanupRef.current === cleanup) p.seekCleanupRef.current = null;
                };
                p.seekCleanupRef.current?.();
                p.seekCleanupRef.current = cleanup;
                window.addEventListener('pointermove', onMove);
                window.addEventListener('pointerup', cleanup);
                window.addEventListener('pointercancel', cleanup);
              }}
              onMouseMove={(e) => {
                if (!p.duration) return;
                const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
                const pct = clampVal((e.clientX - r.left) / Math.max(1, r.width), 0, 1);
                p.setSeekHover({ pct: pct * 100, sec: pct * p.duration });
              }}
              onMouseLeave={() => p.setSeekHover(null)}
            >
              <div className="p-seek-track" />
              <div className="p-seek-buf" style={{ width: `${p.bufPct}%` }} />
              {p.timelineSegments.map((s, idx) => (
                <div
                  key={`${s.kind}-${idx}`}
                  className={`p-seek-seg seg-${s.kind}`}
                  title={`${s.label} (${p.fmt(s.start)}–${p.fmt(s.end)})`}
                  style={{ left: `${clampVal((s.start / p.duration) * 100, 0, 100)}%`, width: `${clampVal(((Math.min(p.duration, s.end) - s.start) / p.duration) * 100, 0.5, 100)}%` }}
                />
              ))}
              {p.duration > 0 && p.loopA !== null && (
                <div
                  className="p-seek-ab"
                  style={{
                    left: `${clampVal((p.loopA / p.duration) * 100, 0, 100)}%`,
                    width: p.loopB !== null && p.loopB > p.loopA ? `${clampVal(((p.loopB - p.loopA) / p.duration) * 100, 0.6, 100)}%` : '3px'
                  }}
                />
              )}
              <div className="p-seek-fill" style={{ width: `${p.seekPct}%` }} />
              <div className="p-seek-dot" style={{ left: `${p.seekPct}%` }} />
              {p.seekHover && <div className="p-seek-hover" style={{ left: `${p.seekHover.pct}%` }}>{p.seekHoverLabel}</div>}
            </div>
          )}
          {p.live ? <span className="p-time">LIVE</span> : (
            <span className="p-time-group">
              <button type="button" className="p-time p-time-btn" onClick={() => p.setShowRemaining((r) => !r)} title={p.showRemaining ? 'Show total duration' : 'Show remaining time'}>
                {p.showRemaining && p.duration > 0 ? `-${p.fmt(Math.max(0, p.duration - p.time))}` : p.fmt(p.duration)}
              </button>
              {p.duration > 60 && (() => {
                const endsAt = formatEndsAtClock(Math.max(0, p.duration - p.time), p.speed);
                return endsAt ? <span className="p-ends-at p-hide-phone" title="Estimated finish time">{endsAt}</span> : null;
              })()}
            </span>
          )}
        </div>

        <div className="p-corner">
          <div className="p-vol p-hide-phone">
            <button
              className={`p-icon-btn ${p.muted ? 'on' : ''}`} data-nav
              onClick={p.mediaToggleMute}
              title={p.muted ? t('player.unmute') : t('player.mute')} {...tipHandlers(p.muted ? t('player.unmute') : t('player.mute'))}
            ><IconVolume size={21} /></button>
            <input type="range" min={0} max={100} value={p.muted ? 0 : Math.round(p.volume * 100)} aria-label="Volume" className="p-vol-range" onChange={(e) => { const val = clampVal(Number(e.target.value) / 100, 0, 1); p.applyVolume(val, val > 0); }} />
          </div>
          {p.hasCenterPrev && <button className="p-icon-btn p-hide-phone" data-nav onClick={p.triggerCenterPrev} title={t('player.previous')} {...tipHandlers(t('player.previous'))}><IconPrev size={22} /></button>}
          {p.hasCenterNext && <button className="p-icon-btn p-hide-phone" data-nav onClick={p.triggerCenterNext} title={t('player.next')} {...tipHandlers(t('player.next'))}><IconNext size={22} /></button>}
          {p.siblingChannels.length > 0 && (
            <button data-nav className={`p-icon-btn ${p.epgOpen ? 'on' : ''}`} onClick={() => p.setEpgOpen((o) => !o)} title="TV Guide (EPG)" {...tipHandlers('TV Guide (EPG)')}>
              <span className="p-cutout">EPG</span>
            </button>
          )}
          <div className="p-corner-spacer" />
          {visiblePins.map((id) => {
            const spec = cornerSpecs[id];
            if (!spec) return null;
            return (
              <button
                key={id}
                type="button"
                className={`p-icon-btn${spec.cls ? ` ${spec.cls}` : ''}${spec.active ? ' on' : ''}`}
                data-nav
                onClick={spec.onClick}
                title={spec.title}
                aria-label={spec.ariaLabel}
                {...tipHandlers(spec.tip ?? spec.title)}
              >
                {spec.content}
              </button>
            );
          })}
          <button className={`p-icon-btn ${p.menu === 'settings' ? 'on' : ''}`} data-nav onClick={() => toggleMenu('settings')} title="Settings" {...tipHandlers(t('player.settings'))}><IconGear size={22} /></button>
        </div>
      </div>

      {p.episodesOpen && (
        <div className="p-episodes">
          {p.siblingChannels.length > 1 && (
            <>
              <div className="p-menu-title">
                Channels · {p.siblingChannels.length}
                <button data-nav className="p-epclose" onClick={() => p.setEpisodesOpen(false)}>✕</button>
              </div>
              <div className="p-epstrip">
                {p.siblingChannels.map((c) => (
                  <button key={c.id} data-nav className={`p-epcard ${(p.req.channelId ? c.id === p.req.channelId : c.url === p.req.url) ? 'on' : ''}`} onClick={() => p.zapToChannel(c)}>
                    {c.logo ? <img src={c.logo} alt="" loading="lazy" decoding="async" /> : <span className="p-epthumb">📺</span>}
                    <span className="p-eptitle">{c.name}</span>
                  </button>
                ))}
              </div>
            </>
          )}
          {(p.flatEpisodes.length > 0 || p.siblingChannels.length <= 1) && (
            <>
              <div className="p-menu-title">
                Episodes{p.seasons.length > 0 ? ` · S${p.epSeason}` : ''}
                {p.siblingChannels.length <= 1 && <button data-nav className="p-epclose" onClick={() => p.setEpisodesOpen(false)}>✕</button>}
              </div>
              {p.seasons.length > 1 && (
                <div className="p-epseasons">
                  {p.seasons.map((s) => <button key={s} data-nav className={s === p.epSeason ? 'on' : ''} onClick={() => p.setEpSeason(s)}>Season {s}</button>)}
                </div>
              )}
              <div className="p-epstrip">
                {p.seasonEpisodes.map((e) => (
                  <button key={`${e.season}-${e.number}`} data-nav className={`p-epcard ${e.number === Number(p.req.episode ?? 0) && e.season === p.epSeason ? 'on' : ''}`} onClick={() => { p.setEpisodesOpen(false); void p.playSeriesEpisode(e.season, e.number); }}>
                    {e.thumb ? <img src={e.thumb} alt="" loading="lazy" decoding="async" /> : <span className="p-epthumb">E{e.number}</span>}
                    <span className="p-eptitle">{e.number}. {e.title}</span>
                  </button>
                ))}
                {!p.seasonEpisodes.length && p.siblingChannels.length <= 1 && <div className="p-menu-note">{t('pl.noEpisodes')}</div>}
              </div>
            </>
          )}
          {p.pageServers.length > 0 && (
            <>
              <div className="p-menu-title">{t('player.servers')}</div>
              <div className="p-epseasons">
                {p.pageServers.map((s) => <button key={s.k + s.label} data-nav className={s.on ? 'on' : ''} onClick={() => p.switchServer(s)}>{s.kind === 'q' ? '⚙' : s.kind === 'a' ? '🔊' : '🗄'} {s.label}</button>)}
              </div>
            </>
          )}
          {p.moreLike.length > 0 && (
            <>
              <div className="p-menu-title" style={{ marginTop: 10 }}>{t('title.moreLikeThis')}</div>
              <div className="p-epstrip p-recs">
                {p.moreLike.map((m) => (
                  <button key={`${m.type}:${m.id}`} data-nav className="p-epcard" onClick={() => { p.setEpisodesOpen(false); p.onClose(); navigate(`/title/${m.type}/${m.id}`); }}>
                    {m.poster ? <img src={m.poster} alt="" loading="lazy" decoding="async" /> : <span className="p-epthumb">🎬</span>}
                    <span className="p-eptitle">{m.name} {m.year ? `(${m.year.split('–')[0]})` : ''}</span>
                  </button>
                ))}
              </div>
            </>
          )}
        </div>
      )}

      {(p.partyOpen || Boolean(p.partyBadge) || Boolean(p.effectiveReqPartyCode)) && (
        <Suspense fallback={null}>
          <LazyWatchPartyOverlay
            open={p.partyOpen}
            onClose={closeParty}
            onReopen={reopenParty}
            onLeaveParty={p.onPartyExited}
            req={p.req}
            playing={p.playing}
            getTime={partyTime}
            speed={p.speed}
            onPartyChange={p.setPartyBadge}
            onSyncApply={syncParty}
          />
        </Suspense>
      )}

      {p.epgOpen && (
        <Suspense fallback={null}>
          <LazyMiniEpgDrawer
            open={p.epgOpen}
            onClose={closeEpg}
            channels={p.siblingChannels}
            activeChannelId={p.req.channelId}
            activeUrl={p.req.url}
            onZap={p.zapToChannel}
          />
        </Suspense>
      )}

      {p.shortcutsOpen && (
        <Suspense fallback={null}>
          <LazyPlayerShortcutsOverlay
            open={p.shortcutsOpen}
            live={p.live}
            onClose={closeShortcuts}
          />
        </Suspense>
      )}
    </>
  );
});
