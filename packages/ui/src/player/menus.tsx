import { memo, useEffect, useRef, useState, type JSX, type ReactNode, type RefObject } from 'react';
import type { Level } from 'hls.js';
import type { PlayerBarControlId, RaceStreamCandidate, SiteSubtitle, StreamMetaTags } from '@easyplay/core';
import { api, desktopBridge, isStandaloneMode, nativeAndroidBridge, type CastDeviceInfo, type PlayerRequest, type SiteSnapshot } from '../api';
import { t } from '../i18n';
import {
  IconCast, IconCheck, IconClose, IconDownload, IconEpisodes, IconEqualizer, IconInfo, IconNext, IconPip, IconPlay, IconQuality, IconRestart,
  IconServers, IconSliders, IconSpeed, IconSubs, IconSun, IconVoice, IconVolume, IconWatchParty, IconZoom
} from '../icons';
import {
  AUDIO_DSP_DEFAULTS, BOOST_PRESETS, EQ_BAND_LABELS, EQ_PRESET_LABELS, EQ_PRESET_GAINS,
  LIGHT_SHIFT_MAX, LIGHT_SHIFT_MIN, LIGHT_SHIFT_STEP, PICTURE_SLIDERS, VIDEO_DEFAULTS, VIDEO_PRESET_LABELS,
  effectiveEqGains, formatBoostLabel, formatLightShift, normalizeLightShift,
  type AudioDspConfig, type EqGains5, type EqPresetId, type VideoEnhanceConfig, type VideoPresetId
} from '../player-dsp';
import { SUB_COLOR_CHOICES, SUB_STYLE_DEFAULT, type SubStyle } from '../theme';
import { iosNativeBridge } from '../tv-native';
import { parseStreamSourceExtras } from '../ux-helpers';
import {
  clampVal,
  getAvailablePlayerBarControls,
  getPlayerBarControlMeta,
  getVisiblePlayerBarPins,
  isPlayerBarPinned,
  type BackupItem,
  type BackupWithMeta,
  type ExternalLaunchTarget,
  type MenuPrimitives,
  type PlayerMenu,
  type PlayerTrackItem,
  type PlayerZoom,
  type SleepMode
} from './helpers';

export interface PlayerMenusProps {
  ui: MenuPrimitives;
  menu: PlayerMenu;
  setMenu: (m: PlayerMenu) => void;
  req: PlayerRequest;
  isTvClassic: boolean;
  live: boolean;
  lowMemTv: boolean;
  proxied: boolean;
  androidHasExo: boolean;
  exoActive: boolean;
  iosAvActive: boolean;
  airPlayAvailable: boolean;
  remotePlaybackAvailable: boolean;
  promptRemotePlayback: () => Promise<void>;
  videoRef: RefObject<HTMLVideoElement | null>;
  levels: Level[];
  levelIdx: number;
  onSelectQuality: (idx: number) => void;
  audioTracks: PlayerTrackItem[];
  audioIdx: number;
  onSelectAudio: (tr: PlayerTrackItem) => void;
  nativeSubTracks: PlayerTrackItem[];
  nativeSubIdx: number;
  cuesLength: number;
  cueSource: string;
  secCueSource: string;
  activeSubKey: string;
  secActiveSubKey?: string;
  secSubTiming?: number;
  applySecSubTiming?: (nextRaw: number) => void;
  selectedSiteTrackIdx: number;
  onClearPrimarySub: () => void;
  onClearSecondarySub: () => void;
  onPickNativeSub: (tr: PlayerTrackItem) => void;
  onUploadSubtitle: (file: File, slot: 'primary' | 'secondary') => Promise<void>;
  pageServers: NonNullable<SiteSnapshot['servers']>;
  pageQualities: NonNullable<SiteSnapshot['servers']>;
  dubOptions: Array<NonNullable<SiteSnapshot['servers']>[number]>;
  hasSeriesOrShelf: boolean;
  setEpisodesOpen: (open: boolean) => void;
  barPins: PlayerBarControlId[];
  onToggleBarPin: (id: PlayerBarControlId) => void;
  onMoveBarPin: (id: PlayerBarControlId, delta: -1 | 1) => void;
  onResetBarPins: () => void;
  langLabelFull: string;
  qualityLabel: string;
  speed: number;
  speeds: readonly number[];
  defaultSpeed: number;
  setSpeed: (s: number) => void;
  zoom: PlayerZoom;
  zoomOptions: Array<{ id: PlayerZoom; label: string }>;
  setZoom: (z: PlayerZoom) => void;
  loopA: number | null;
  loopB: number | null;
  setLoopA: (v: number | null) => void;
  setLoopB: (v: number | null) => void;
  time: number;
  effectiveAutoSkip: boolean;
  toggleAutoSkipIntro: () => void;
  sleepMode: SleepMode;
  sleepPresetMin: number;
  sleepTimerText: string;
  sleepPresets: readonly number[];
  setSleepMinutes: (mins: number) => void;
  setSleepEndOfEpisode: () => void;
  clearSleepTimer: () => void;
  frameRateMatch: boolean;
  setFrameRateMatch: (fn: (v: boolean) => boolean) => void;
  externalPlayers: Array<{ id: string; name: string }>;
  openInExternal: (target: ExternalLaunchTarget) => Promise<void>;
  togglePip: () => Promise<void>;
  onToggleExo: () => void;
  onFromStart: () => void;
  videoCfg: VideoEnhanceConfig;
  dspCfg: AudioDspConfig;
  boost: number;
  dialogBoost: boolean;
  brightness: number;
  contrast: number;
  saturation: number;
  hue: number;
  updateVideoCfg: (patch: Partial<VideoEnhanceConfig>) => void;
  selectVideoPreset: (preset: Exclude<VideoPresetId, 'custom'>) => void;
  updateDspCfg: (patch: Partial<AudioDspConfig>, markTouched?: boolean) => void;
  applyBoost: (next: number, markTouched?: boolean) => void;
  compareOriginal: boolean;
  setCompareOriginal: (v: boolean) => void;
  partyBadge: { code: string; members: number; hostToken?: string } | null;
  setPartyOpen: (open: boolean) => void;
  onLeaveParty: () => void;
  setControlsVisible: (visible: boolean) => void;
  screens: Array<{ id: string; name: string; kind: string }>;
  castDevices: CastDeviceInfo[];
  castOrigin: 'main' | 'settings';
  castScanning: boolean;
  setCastOrigin: (orig: 'main' | 'settings') => void;
  refreshCast: () => Promise<void>;
  castToScreen: (s: { id: string; name: string }) => void;
  castTo: (id: string) => Promise<void>;
  startDownload: () => Promise<void>;
  setShortcutsOpen: (open: boolean) => void;
  debug: boolean;
  setDebug: (d: boolean) => void;
  switchServer: (s: { k: string; label: string; kind: string }, keepMenu?: boolean) => void;
  openBackupMirror: (b: BackupItem) => void;
  scannedSources: RaceStreamCandidate[];
  browseChain: { idx: number; sites: Array<{ host: string }> } | null;
  sourceScanBusy: boolean;
  scanInPlayerSources: () => Promise<void>;
  reRacing: boolean;
  reRaceBetterSource: () => Promise<void>;
  subPickTarget: 'primary' | 'secondary';
  setSubPickTarget: (p: 'primary' | 'secondary') => void;
  pageSubtitles: SiteSubtitle[];
  siteTracks: Array<{ t: TextTrack; i: number }>;
  subStyle: SubStyle;
  setSubStyle: (s: SubStyle) => void;
  subTimingSigned: string;
  applySubTiming: (nextRaw: number) => void;
  onSaveSubTimingRemembered: (nextVal: number) => void;
  subSearch: string;
  setSubSearch: (q: string) => void;
  subSearchBusy: boolean;
  subSearched: boolean;
  subResults: Array<{ id: string; title: string; language: string }>;
  loadSiteSubtitle: (s: SiteSubtitle, slot: 'primary' | 'secondary') => Promise<void>;
  loadExternal: (id: string, title: string, slot: 'primary' | 'secondary', lang?: string) => Promise<void>;
  pickTrack: (i: number) => void;
  syncToAudio: () => Promise<void>;
  searchSubs: () => Promise<void>;
  resolveBackupMeta: (b: BackupWithMeta) => StreamMetaTags | undefined;
  cleanAudioLabel: (s: string) => string;
  fmt: (sec: number) => string;
  stepFrame: (dir: -1 | 1) => void;
  showHud: (msg: string) => void;
  lsSet: (k: string, v: string) => void;
  onClose: () => void;
}

function PinGlyph({ pinned }: { pinned: boolean }): JSX.Element {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill={pinned ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 17v5" />
      <path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z" />
    </svg>
  );
}

type SettingsRowDesc = {
  id: string;
  icon: ReactNode;
  label: string;
  value?: string | number;
  active?: boolean;
  checked?: boolean;
  pinId?: PlayerBarControlId;
  show?: boolean;
  onClick: () => void;
};

export const PlayerMenus = memo(function PlayerMenus(p: PlayerMenusProps): JSX.Element | null {
  const [enhanceTab, setEnhanceTab] = useState<'sound' | 'picture'>('sound');
  const subFileInputRef = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    if (p.menu !== 'enhance' && enhanceTab !== 'sound') setEnhanceTab('sound');
  }, [p.menu, enhanceTab]);

  if (p.menu === 'none') return null;
  const { MenuHead, MenuRow, RangeRow, StepperRow } = p.ui;
  const enhanceVal = [
    p.boost > 100 ? `${p.boost}%` : '',
    p.videoCfg.preset !== 'off' ? p.videoCfg.preset : '',
    p.dialogBoost ? 'Dialog' : '',
    p.dspCfg.nightMode ? 'Night' : '',
    p.dspCfg.mono ? 'Mono' : '',
    p.dspCfg.eqPreset !== 'flat' ? p.dspCfg.eqPreset : ''
  ].filter(Boolean).slice(0, 2).join(' · ');
  const curEqGains = effectiveEqGains(p.dspCfg);
  const visiblePins = getVisiblePlayerBarPins(p.barPins, { isTvClassic: p.isTvClassic });

  const renderSettingsRows = (rows: SettingsRowDesc[]): JSX.Element[] =>
    rows
      .filter((r) => r.show !== false)
      .map((r) => {
        if (!r.pinId) {
          return <MenuRow key={r.id} icon={r.icon} label={r.label} value={r.value} active={r.active} checked={r.checked} onClick={r.onClick} />;
        }
        const pinId = r.pinId;
        const pinned = isPlayerBarPinned(p.barPins, pinId);
        const meta = getPlayerBarControlMeta(pinId);
        return (
          <div key={r.id} className="p-mi-row">
            <MenuRow icon={r.icon} label={r.label} value={r.value} active={r.active} checked={r.checked} onClick={r.onClick} />
            <button
              type="button"
              data-nav
              className={`p-mi-pin${pinned ? ' on' : ''}`}
              title={pinned ? `Unpin ${meta.shortLabel} from bar` : `Pin ${meta.shortLabel} to bar`}
              aria-label={pinned ? `Unpin ${meta.shortLabel} from bar` : `Pin ${meta.shortLabel} to bar`}
              aria-pressed={pinned}
              onClick={() => p.onToggleBarPin(pinId)}
            >
              <PinGlyph pinned={pinned} />
            </button>
          </div>
        );
      });

  const streamRows: SettingsRowDesc[] = [
    {
      id: 'enhance', icon: <IconEqualizer size={20} />, label: 'Picture & Sound', value: enhanceVal, active: Boolean(enhanceVal), pinId: 'enhance',
      onClick: () => { setEnhanceTab('sound'); p.setMenu('enhance'); }
    },
    { id: 'quality', icon: <IconQuality size={20} />, label: 'Quality', value: p.qualityLabel, pinId: 'quality', onClick: () => p.setMenu('quality') },
    { id: 'audio', icon: <IconVolume size={20} />, label: 'Audio & Language', value: p.langLabelFull, pinId: 'audio', onClick: () => p.setMenu('audio') },
    { id: 'subs', icon: <IconSubs size={20} />, label: 'Subtitles', value: p.cueSource, pinId: 'subtitles', onClick: () => p.setMenu('subs') },
    {
      id: 'servers', icon: <IconServers size={20} />, label: 'Servers',
      value: p.pageServers.length || p.req.backups?.length || (p.req.raceContext ? 'Auto' : undefined),
      pinId: 'servers', onClick: () => p.setMenu('servers')
    },
    {
      id: 'episodes', icon: <IconEpisodes size={20} />, label: (p.req.channels?.length ?? 0) > 1 ? 'Channels' : 'Episodes',
      pinId: 'episodes', show: p.hasSeriesOrShelf,
      onClick: () => { p.setMenu('none'); p.setEpisodesOpen(true); }
    }
  ];

  const playbackRows: SettingsRowDesc[] = [
    { id: 'speed', icon: <IconSpeed size={20} />, label: 'Speed', value: `${p.speed}×`, pinId: 'speed', show: !p.live, onClick: () => p.setMenu('speed') },
    {
      id: 'zoom', icon: <IconZoom size={20} />, label: `Zoom · ${p.zoomOptions.find((z) => z.id === p.zoom)?.label ?? p.zoom}`, pinId: 'zoom',
      onClick: () => {
        const idx = p.zoomOptions.findIndex((z) => z.id === p.zoom);
        const nz = p.zoomOptions[(idx + 1) % p.zoomOptions.length];
        p.setZoom(nz.id);
        p.showHud(`Zoom · ${nz.label}`);
      }
    },
    {
      id: 'tools', icon: <IconSliders size={20} />, label: 'A-B Loop & Frame Step', pinId: 'tools', show: !p.live,
      value: p.loopA !== null ? `${p.fmt(p.loopA)}${p.loopB !== null ? `–${p.fmt(p.loopB)}` : '…'}` : undefined,
      active: p.loopA !== null, onClick: () => p.setMenu('tools')
    },
    {
      id: 'autoskip', icon: <IconNext size={20} />, label: 'Auto-skip intro', show: !p.live,
      value: p.effectiveAutoSkip ? 'On' : 'Off', active: p.effectiveAutoSkip, checked: p.effectiveAutoSkip,
      onClick: p.toggleAutoSkipIntro
    },
    {
      id: 'sleep', icon: <span aria-hidden style={{ fontSize: '1.05rem', lineHeight: 1 }}>🌙</span>, label: 'Sleep timer',
      value: p.sleepTimerText, active: p.sleepMode !== 'off', onClick: () => p.setMenu('sleep')
    },
    { id: 'fromStart', icon: <IconRestart size={20} />, label: t('player.fromStart'), show: !p.live, onClick: p.onFromStart },
    {
      id: 'pip', icon: <IconPip size={20} />, label: t('player.pip'), pinId: 'pip', show: !p.isTvClassic,
      onClick: () => { void p.togglePip(); p.setMenu('none'); }
    }
  ];

  const moreRows: SettingsRowDesc[] = [
    {
      id: 'exo', icon: <IconQuality size={20} />, label: 'Hardware player (ExoPlayer)', show: !p.isTvClassic && p.androidHasExo,
      value: p.exoActive ? 'On' : 'WebView', active: p.exoActive, checked: p.exoActive, onClick: p.onToggleExo
    },
    {
      id: 'external', icon: <IconCast size={20} />, label: 'Open in external player', show: !p.isTvClassic,
      value: desktopBridge() ? 'mpv · VLC' : nativeAndroidBridge() ? 'VLC · MX · Kodi' : 'VLC · Infuse',
      onClick: () => { p.setMenu('external'); void desktopBridge()?.detectExternalPlayers?.().catch(() => undefined); }
    },
    {
      id: 'party', icon: <IconWatchParty size={18} />, label: 'Watch Party',
      value: p.partyBadge ? `${p.partyBadge.code} (${p.partyBadge.members})` : undefined,
      active: Boolean(p.partyBadge), onClick: () => { p.setMenu('none'); p.setPartyOpen(true); p.setControlsVisible(false); }
    },
    {
      id: 'party-leave', icon: <IconClose size={18} />,
      label: p.partyBadge?.hostToken ? 'End Watch Party' : 'Leave Watch Party',
      value: p.partyBadge?.code, show: Boolean(p.partyBadge),
      onClick: () => { p.setMenu('none'); p.onLeaveParty(); }
    },
    {
      id: 'cast', icon: <IconCast size={20} />, label: 'Cast & Screens', pinId: 'cast',
      value: p.screens.length + p.castDevices.length || undefined,
      onClick: () => { p.setCastOrigin('settings'); p.setMenu('cast'); void p.refreshCast(); }
    },
    { id: 'download', icon: <IconDownload size={20} />, label: t('player.download'), onClick: () => void p.startDownload() },
    { id: 'barpins', icon: <IconSliders size={20} />, label: 'Customize player bar', value: `${visiblePins.length} pinned`, onClick: () => p.setMenu('barpins') },
    { id: 'shortcuts', icon: <IconInfo size={20} />, label: 'Keyboard & TV shortcuts', value: '?', onClick: () => { p.setMenu('none'); p.setShortcutsOpen(true); } },
    { id: 'debug', icon: <IconInfo size={20} />, label: 'Debug overlay', value: p.debug ? 'On' : 'Off', active: p.debug, checked: p.debug, onClick: () => p.setDebug(!p.debug) }
  ];

  return (
    <div className={`p-menu ${p.menu === 'substyle' ? 'p-menu-top' : ''}`}>
      {p.menu === 'settings' && (
        <>
          <MenuHead title={t('player.settings')} setMenu={p.setMenu} />
          <div className="p-menu-sec">Stream</div>
          {renderSettingsRows(streamRows)}
          <div className="p-menu-sec">Playback</div>
          {renderSettingsRows(playbackRows)}
          <div className="p-menu-sec">More</div>
          {renderSettingsRows(moreRows)}
        </>
      )}

      {p.menu === 'barpins' && (() => {
        const allCtrls = getAvailablePlayerBarControls(p.isTvClassic);
        const unpinned = allCtrls.filter((c) => !isPlayerBarPinned(visiblePins, c.id));
        return (
          <>
            <MenuHead title="Customize player bar" backTo="settings" setMenu={p.setMenu} />
            <div className="p-menu-note">Pin controls to the bottom bar, reorder left/right, or reset to defaults.</div>
            <div className="p-menu-sec">Pinned on bar ({visiblePins.length})</div>
            {visiblePins.length === 0 && <div className="p-menu-note">No buttons pinned — only Settings (⚙) stays on the bar.</div>}
            {visiblePins.map((id, idx) => {
              const meta = getPlayerBarControlMeta(id);
              return (
                <div key={id} className="p-barpin-row">
                  <span className="p-barpin-lbl">{idx + 1}. {meta.shortLabel}</span>
                  <button type="button" data-nav className="p-barpin-btn" disabled={idx === 0} title={`Move ${meta.shortLabel} left`} aria-label={`Move ${meta.shortLabel} left`} onClick={() => p.onMoveBarPin(id, -1)}>←</button>
                  <button type="button" data-nav className="p-barpin-btn" disabled={idx === visiblePins.length - 1} title={`Move ${meta.shortLabel} right`} aria-label={`Move ${meta.shortLabel} right`} onClick={() => p.onMoveBarPin(id, 1)}>→</button>
                  <button type="button" data-nav className="p-barpin-btn on" title={`Unpin ${meta.shortLabel}`} onClick={() => p.onToggleBarPin(id)}>Pinned</button>
                </div>
              );
            })}
            {unpinned.length > 0 && (
              <>
                <div className="p-menu-sec">Available controls</div>
                {unpinned.map((c) => (
                  <div key={c.id} className="p-barpin-row is-unpinned">
                    <span className="p-barpin-lbl">{c.shortLabel}</span>
                    <button type="button" data-nav className="p-barpin-btn" onClick={() => p.onToggleBarPin(c.id)}>+ Pin</button>
                  </div>
                ))}
              </>
            )}
            <button type="button" data-nav onClick={p.onResetBarPins}>↻ Reset to defaults</button>
          </>
        );
      })()}

      {p.menu === 'servers' && (() => {
        const list = p.pageServers.filter((s) => s.kind === 's');
        const display = list.length ? list : p.pageServers;
        return (
          <>
            <MenuHead title={t('player.servers')} backTo="settings" setMenu={p.setMenu} />
            {display.map((s) => (
              <MenuRow key={s.k + s.label} icon={s.kind === 'q' ? <IconQuality size={18} /> : s.kind === 'a' ? <IconVolume size={18} /> : <IconServers size={18} />} label={s.label} active={s.on} checked={s.on} onClick={() => p.switchServer(s)} />
            ))}
            {!display.length && !(p.req.backups?.length) && <div className="p-menu-note">{t('pl.noServers')}</div>}
            {p.req.backups && p.req.backups.length > 0 && (
              <>
                <div className="p-menu-sec">Instant mirrors (verified)</div>
                {p.req.backups.map((b) => {
                  const meta = p.resolveBackupMeta(b);
                  const detail = [
                    b.qualityLabel,
                    meta?.hdr,
                    meta?.cached ? '⚡' : '',
                    meta?.sizeLabel,
                    b.ttfbMs ? `${(b.ttfbMs / 1000).toFixed(2)}s` : ''
                  ].filter(Boolean).join(' · ');
                  return (
                    <MenuRow key={`${b.host}:${b.url}`} icon={<IconServers size={18} />} label={b.host} value={detail} onClick={() => { p.setMenu('none'); p.openBackupMirror(b); }} />
                  );
                })}
              </>
            )}
            {p.scannedSources.length > 0 && (
              <>
                <div className="p-menu-sec">Live sources ({p.scannedSources.length})</div>
                {p.scannedSources.map((s) => {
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
                        p.setMenu('none');
                        p.openBackupMirror({
                          url: s.url, type: s.type, headers: s.headers, subtitles: s.subtitles,
                          host: s.host, pageUrl: s.pageUrl, qualityLabel: s.qualityLabel, ttfbMs: s.ttfbMs
                        });
                      }}
                    />
                  );
                })}
              </>
            )}
            {p.browseChain && p.browseChain.idx + 1 < p.browseChain.sites.length && (
              <button data-nav onClick={() => { p.setMenu('none'); p.onClose(); window.dispatchEvent(new CustomEvent('easyplay:next-source')); }}>⏭ Next source ({p.browseChain.sites[p.browseChain.idx + 1]?.host})</button>
            )}
            {p.req.raceContext && (
              <button data-nav disabled={p.sourceScanBusy} onClick={() => void p.scanInPlayerSources()}>
                {p.sourceScanBusy ? 'Scanning all addons & sources…' : (p.scannedSources.length ? '↻ Rescan all sources' : '🔎 Browse all sources in-player')}
              </button>
            )}
            {p.req.raceContext && <button data-nav disabled={p.reRacing} onClick={() => { p.setMenu('none'); void p.reRaceBetterSource(); }}>{p.reRacing ? 'Racing for faster HD mirror…' : '⚡ Auto-pick faster / HD source'}</button>}
            <button data-nav onClick={() => { p.setMenu('none'); if (p.req.siteSession) void api.site.scan(p.req.siteSession).catch(() => undefined); else desktopBridge()?.scanServers(); }}>↻ Scan the page again</button>
          </>
        );
      })()}

      {p.menu === 'speed' && (
        <>
          <MenuHead title={t('player.speed')} backTo="settings" setMenu={p.setMenu} />
          {p.speeds.map((s) => <MenuRow key={s} label={`${s}×${s === 1 ? ' (Normal)' : ''}`} active={p.speed === s} checked={p.speed === s} onClick={() => { p.setSpeed(s); p.setMenu('none'); }} />)}
        </>
      )}

      {p.menu === 'sleep' && (
        <>
          <MenuHead title="Sleep timer" backTo="settings" setMenu={p.setMenu} />
          <MenuRow label="Off" active={p.sleepMode === 'off'} checked={p.sleepMode === 'off'} onClick={p.clearSleepTimer} />
          {p.sleepPresets.map((mins) => (
            <MenuRow
              key={mins}
              label={`${mins} min`}
              active={p.sleepMode === 'timer' && p.sleepPresetMin === mins}
              checked={p.sleepMode === 'timer' && p.sleepPresetMin === mins}
              onClick={() => p.setSleepMinutes(mins)}
            />
          ))}
          {!p.live && (
            <MenuRow label="End of episode" active={p.sleepMode === 'end'} checked={p.sleepMode === 'end'} onClick={p.setSleepEndOfEpisode} />
          )}
        </>
      )}

      {!p.isTvClassic && p.menu === 'external' && (
        <>
          <MenuHead title="External player" backTo="settings" setMenu={p.setMenu} />
          <div className="p-menu-note">Hand off 4K HDR / MKV / Atmos / DTS streams to a native desktop or mobile player.</div>
          {desktopBridge()?.openExternalPlayer && (
            <>
              {p.externalPlayers.map((ep) => (
                <MenuRow key={ep.id} icon={<IconPlay size={18} />} label={ep.name} value="Detected" onClick={() => void p.openInExternal({ desktopId: ep.id, label: ep.name })} />
              ))}
              {!p.externalPlayers.length && <div className="p-menu-note">Install mpv, VLC, IINA, Kodi, or PotPlayer for 1-click launch.</div>}
              <MenuRow icon={<IconCast size={18} />} label="System default player" onClick={() => void p.openInExternal({ desktopId: 'default', label: 'System default' })} />
            </>
          )}
          {nativeAndroidBridge()?.openExternalPlayer && (
            <>
              <MenuRow icon={<IconPlay size={18} />} label="Choose Android player…" value="System" onClick={() => void p.openInExternal({ androidPkg: '', label: 'Android player' })} />
              <MenuRow icon={<IconPlay size={18} />} label="VLC for Android" onClick={() => void p.openInExternal({ androidPkg: 'org.videolan.vlc', label: 'VLC' })} />
              <MenuRow icon={<IconPlay size={18} />} label="Just Player (ExoPlayer)" onClick={() => void p.openInExternal({ androidPkg: 'com.brouken.player', label: 'Just Player' })} />
              <MenuRow icon={<IconPlay size={18} />} label="MX Player" onClick={() => void p.openInExternal({ androidPkg: 'com.mxtech.videoplayer.ad', label: 'MX Player' })} />
              <MenuRow icon={<IconPlay size={18} />} label="Nova Video Player" onClick={() => void p.openInExternal({ androidPkg: 'org.courville.nova', label: 'Nova' })} />
              <MenuRow icon={<IconPlay size={18} />} label="Kodi" onClick={() => void p.openInExternal({ androidPkg: 'org.xbmc.kodi', label: 'Kodi' })} />
            </>
          )}
          {!desktopBridge()?.openExternalPlayer && !nativeAndroidBridge()?.openExternalPlayer && (
            <>
              <MenuRow icon={<IconPlay size={18} />} label="VLC" value="iOS / Desktop" onClick={() => void p.openInExternal({ scheme: 'vlc', label: 'VLC' })} />
              <MenuRow icon={<IconPlay size={18} />} label="Infuse" value="iOS / macOS" onClick={() => void p.openInExternal({ scheme: 'infuse', label: 'Infuse' })} />
              <MenuRow icon={<IconPlay size={18} />} label="Outplayer" value="iOS" onClick={() => void p.openInExternal({ scheme: 'outplayer', label: 'Outplayer' })} />
              <MenuRow icon={<IconPlay size={18} />} label="IINA" value="macOS" onClick={() => void p.openInExternal({ scheme: 'iina', label: 'IINA' })} />
            </>
          )}
          <MenuRow icon={<IconDownload size={18} />} label="Copy direct stream URL" onClick={() => void p.openInExternal({ scheme: 'copy', label: 'Clipboard' })} />
        </>
      )}

      {p.menu === 'quality' && (() => {
        const sortedLevels = p.levels
          .map((l, index) => ({ l, index }))
          .sort((a, b) => (b.l.height - a.l.height) || (b.l.bitrate - a.l.bitrate));
        const singleResText = p.qualityLabel && p.qualityLabel !== 'Auto'
          ? `${p.qualityLabel} · ${p.proxied ? 'Relay' : 'Direct'}`
          : `Auto · ${p.proxied ? 'Relay' : 'Direct'}`;
        return (
          <>
            <MenuHead title={t('player.quality')} backTo="settings" setMenu={p.setMenu} />
            {sortedLevels.length > 0 && (
              <MenuRow
                label="Auto"
                value={p.levelIdx === -1 && p.qualityLabel && p.qualityLabel.indexOf('Auto · ') === 0 ? p.qualityLabel.slice(7) : undefined}
                active={p.levelIdx === -1}
                checked={p.levelIdx === -1}
                onClick={() => p.onSelectQuality(-1)}
              />
            )}
            {sortedLevels.map(({ l, index }) => {
              const nameLbl = (l as unknown as { name?: string }).name;
              const lbl = l.height
                ? `${l.height >= 2160 ? '4K' : `${l.height}p`}${l.frameRate ? Math.round(l.frameRate) : ''}`
                : nameLbl || (l.bitrate ? `${Math.round(l.bitrate / 1000)} kbps` : `Level ${index + 1}`);
              return (
                <MenuRow
                  key={index}
                  label={lbl}
                  value={l.bitrate ? `${Math.round(l.bitrate / 1000)} kbps` : undefined}
                  active={p.levelIdx === index}
                  checked={p.levelIdx === index}
                  onClick={() => p.onSelectQuality(index)}
                />
              );
            })}
            {p.pageQualities.length > 0 && (
              <>
                {p.levels.length > 0 && <div className="p-menu-note">On the page (reloads stream)</div>}
                {p.pageQualities.map((q) => <MenuRow key={q.k + q.label} icon={<IconQuality size={18} />} label={q.label} active={q.on} checked={q.on} onClick={() => p.switchServer(q)} />)}
              </>
            )}
            {!p.levels.length && !p.pageQualities.length && (
              <>
                <div className="p-mi on" style={{ padding: '10px 12px', borderRadius: 10 }}>
                  <span className="p-mi-ic"><IconQuality size={18} /></span>
                  <span className="p-mi-lbl">{singleResText}</span>
                  <span className="p-mi-chk"><IconCheck size={18} /></span>
                </div>
                <div className="p-menu-note">{t('pl.singleQuality')}</div>
              </>
            )}
          </>
        );
      })()}

      {p.menu === 'audio' && (() => {
        const altLangBackups = (p.req.backups ?? []).filter((b) => {
          if (!b.url || b.url === p.req.url) return false;
          const meta = p.resolveBackupMeta(b as BackupWithMeta);
          return Boolean((meta?.languages && meta.languages.length > 0) || /\b(dual|hindi|english|spanish|french|japanese|dub|sub)\b/i.test(`${b.label || ''} ${b.qualityLabel || ''}`));
        });
        return (
          <>
            <MenuHead title={t('player.audio')} backTo="settings" setMenu={p.setMenu} />
            {p.audioTracks.map((tr) => (
              <MenuRow
                key={tr.id}
                label={tr.name}
                value={tr.lang ? tr.lang.toUpperCase() : undefined}
                active={p.audioIdx === tr.id || (p.audioTracks.length === 1 && p.audioIdx < 0)}
                checked={p.audioIdx === tr.id || (p.audioTracks.length === 1 && p.audioIdx < 0)}
                onClick={() => p.onSelectAudio(tr)}
              />
            ))}
            {p.dubOptions.length > 0 && (
              <>
                {p.audioTracks.length > 0 && <div className="p-menu-note">On the page (reloads stream)</div>}
                {p.dubOptions.map((s) => <MenuRow key={s.k + s.label} icon={<IconVolume size={18} />} label={p.cleanAudioLabel(s.label)} active={s.on} checked={s.on} onClick={() => p.switchServer(s)} />)}
              </>
            )}
            {altLangBackups.length > 0 && (
              <>
                <div className="p-menu-sec">Alternative language / dub sources</div>
                {altLangBackups.map((b) => {
                  const meta = p.resolveBackupMeta(b as BackupWithMeta);
                  const langInfo = meta?.languages?.length ? meta.languages.join(', ') : (b.qualityLabel || b.label || '');
                  return (
                    <MenuRow
                      key={`lang-bak:${b.url}`}
                      icon={<IconVolume size={18} />}
                      label={b.label || b.host}
                      value={langInfo}
                      onClick={() => { p.setMenu('none'); p.openBackupMirror(b); }}
                    />
                  );
                })}
              </>
            )}
            {!p.audioTracks.length && !p.dubOptions.length && !altLangBackups.length && (
              <div className="p-menu-note">{t('pl.noAudio')}</div>
            )}
            <div className="p-menu-sec">Volume &amp; Sound Boost</div>
            <div className="p-chip-grid" style={{ padding: '4px 10px' }}>
              {BOOST_PRESETS.map((pct) => (
                <button key={pct} data-nav className={`p-sitechip${p.boost === pct ? ' on' : ''}`} style={{ padding: '5px 10px' }} onClick={() => p.applyBoost(pct, true)}>
                  {pct}%
                </button>
              ))}
            </div>
            <MenuRow icon={<IconVoice size={20} />} label="Dialog boost" value={p.dialogBoost ? 'On' : 'Off'} active={p.dialogBoost} checked={p.dialogBoost} onClick={() => p.updateDspCfg({ dialogueBoost: !p.dialogBoost })} />
            <MenuRow icon={<span aria-hidden style={{ fontSize: '1.05rem', lineHeight: 1 }}>🌙</span>} label="Night mode" value={p.dspCfg.nightMode ? 'On' : 'Off'} active={p.dspCfg.nightMode} checked={p.dspCfg.nightMode} onClick={() => p.updateDspCfg({ nightMode: !p.dspCfg.nightMode })} />
            <MenuRow icon={<IconVolume size={20} />} label="Mono audio" value={p.dspCfg.mono ? 'On' : 'Off'} active={p.dspCfg.mono} checked={p.dspCfg.mono} onClick={() => p.updateDspCfg({ mono: !p.dspCfg.mono })} />
            <MenuRow icon={<IconEqualizer size={20} />} label="5-Band EQ & Picture Studio…" value={p.dspCfg.eqPreset !== 'flat' ? p.dspCfg.eqPreset : undefined} onClick={() => { setEnhanceTab('sound'); p.setMenu('enhance'); }} />
          </>
        );
      })()}

      {p.menu === 'tools' && (
        <>
          <MenuHead title="A-B Loop & Frame Step" backTo="settings" setMenu={p.setMenu} />
          <div className="p-menu-sec">A-B Loop ([ / ] / \)</div>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 8 }}>
            <button data-nav className={`p-sitechip${p.loopA !== null ? ' on' : ''}`} onClick={() => { p.setLoopA(p.time); p.showHud(`Loop A · ${p.fmt(p.time)}`); }}>
              Set [A]{p.loopA !== null ? ` ${p.fmt(p.loopA)}` : ''}
            </button>
            <button data-nav className={`p-sitechip${p.loopB !== null ? ' on' : ''}`} onClick={() => { p.setLoopB(p.time); p.showHud(`Loop B · ${p.fmt(p.time)}`); }}>
              Set [B]{p.loopB !== null ? ` ${p.fmt(p.loopB)}` : ''}
            </button>
            <button data-nav className="p-sitechip" disabled={p.loopA === null && p.loopB === null} onClick={() => { p.setLoopA(null); p.setLoopB(null); p.showHud('Loop cleared'); }}>
              Clear
            </button>
          </div>
          <div className="p-menu-sec">Frame-by-Frame (, / .)</div>
          <div style={{ display: 'flex', gap: 6, marginBottom: 8 }}>
            <button data-nav className="p-sitechip" style={{ flex: 1 }} onClick={() => p.stepFrame(-1)}>◀ −1 Frame</button>
            <button data-nav className="p-sitechip" style={{ flex: 1 }} onClick={() => p.stepFrame(1)}>+1 Frame ▶</button>
          </div>
          <div className="p-menu-sec">Aspect Ratio / Zoom</div>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 8 }}>
            {p.zoomOptions.map((z) => (
              <button key={z.id} data-nav className={`p-sitechip${p.zoom === z.id ? ' on' : ''}`} onClick={() => { p.setZoom(z.id); p.showHud(`Aspect · ${z.label}`); }}>
                {z.label}
              </button>
            ))}
          </div>
          {!p.isTvClassic && p.exoActive && (
            <MenuRow
              icon={<IconQuality size={18} />}
              label="Match display frame rate"
              value={p.frameRateMatch ? 'On' : 'Off'}
              active={p.frameRateMatch}
              checked={p.frameRateMatch}
              onClick={() => p.setFrameRateMatch((v) => !v)}
            />
          )}
        </>
      )}

      {p.menu === 'subs' && (
        <>
          <MenuHead title={`Subtitles${p.cueSource ? ` · ${p.cueSource}` : ''}`} backTo="settings" setMenu={p.setMenu} />
          <div style={{ display: 'flex', gap: 6, marginBottom: 6 }}>
            <button data-nav className={`p-sitechip${p.subPickTarget === 'primary' ? ' on' : ''}`} style={{ flex: 1 }} onClick={() => p.setSubPickTarget('primary')}>
              Primary (Bottom)
            </button>
            <button data-nav className={`p-sitechip${p.subPickTarget === 'secondary' ? ' on' : ''}`} style={{ flex: 1 }} onClick={() => p.setSubPickTarget('secondary')}>
              2nd Sub (Top){p.secCueSource ? ' ●' : ''}
            </button>
          </div>
          <button
            data-nav
            onClick={() => {
              if (p.subPickTarget === 'secondary') { p.onClearSecondarySub(); return; }
              p.onClearPrimarySub();
            }}
          >{p.subPickTarget === 'secondary' ? 'Turn off 2nd subtitle' : 'Off'}</button>
          {p.nativeSubTracks.map((tr) => (
            <button
              key={`nat-sub-${tr.id}`}
              data-nav
              className={p.nativeSubIdx === tr.id && !p.cuesLength ? 'on' : undefined}
              onClick={() => p.onPickNativeSub(tr)}
            >🎬 {tr.name}{tr.lang && !tr.name.toLowerCase().includes(tr.lang.toLowerCase()) ? ` (${tr.lang})` : ''}</button>
          ))}
          {p.pageSubtitles.map((s) => {
            const isLocalSub = s.url.startsWith('blob:') || s.url.indexOf('/api/local/sub/') >= 0;
            const curSubKey = p.subPickTarget === 'secondary' ? (p.secActiveSubKey || '') : p.activeSubKey;
            const isOn = curSubKey === `site:${s.url}`;
            return (
              <button key={`site-${s.url}`} data-nav className={isOn ? 'on' : undefined} onClick={() => void p.loadSiteSubtitle(s, p.subPickTarget)}>
                {isLocalSub ? `📄 ${s.label} (local)` : `🌐 ${s.label} (site)`}
              </button>
            );
          })}
          {p.siteTracks.map(({ t: tr, i }) => (
            <button key={`track-${i}`} data-nav className={p.selectedSiteTrackIdx === i ? 'on' : undefined} onClick={() => p.pickTrack(i)}>
              🎬 {tr.label || tr.language || `Track ${i + 1}`}
            </button>
          ))}
          {(() => {
            const isSec = p.subPickTarget === 'secondary' && typeof p.applySecSubTiming === 'function';
            const curTiming = isSec ? (p.secSubTiming ?? 0) : p.subStyle.timing;
            const signed = curTiming > 0 ? `+${curTiming.toFixed(1)}s` : `${curTiming.toFixed(1)}s`;
            const apply = isSec ? p.applySecSubTiming! : p.applySubTiming;
            return (
              <div className="p-sub-quick">
                <button type="button" data-nav onClick={() => apply(curTiming - 0.5)} title="Show subtitles 0.5s earlier">-0.5s</button>
                <button type="button" data-nav className={curTiming !== 0 ? 'on' : undefined} onClick={() => apply(0)} title="Reset subtitle timing to 0s">
                  {isSec ? `2nd Timing: ${signed}` : `Timing: ${p.subTimingSigned}`}
                </button>
                <button type="button" data-nav onClick={() => apply(curTiming + 0.5)} title="Show subtitles 0.5s later">+0.5s</button>
              </div>
            );
          })()}
          <button data-nav onClick={() => p.setMenu('substyle')}>Subtitle settings · {p.subStyle.size}px</button>
          {!p.isTvClassic && (
            <>
              <input
                ref={subFileInputRef}
                type="file"
                accept=".srt,.vtt,.ass,.ssa,text/vtt,application/x-subrip"
                style={{ display: 'none' }}
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  e.target.value = '';
                  if (file) void p.onUploadSubtitle(file, p.subPickTarget);
                }}
              />
              <button type="button" data-nav onClick={() => subFileInputRef.current?.click()}>
                📁 Upload subtitle (.srt / .vtt / .ass)
              </button>
            </>
          )}
          <button data-nav onClick={() => void p.syncToAudio()}>🎧 Sync to audio</button>
          <div className="p-subsearch">
            <input data-nav="native" value={p.subSearch} placeholder={p.req.title} onChange={(e) => p.setSubSearch(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { e.stopPropagation(); void p.searchSubs(); } }} />
            <button data-nav disabled={p.subSearchBusy} onClick={() => void p.searchSubs()}>{p.subSearchBusy ? 'Searching…' : t('player.searchSubs')}</button>
          </div>
          {p.subResults.map((r) => {
            const curSubKey = p.subPickTarget === 'secondary' ? (p.secActiveSubKey || '') : p.activeSubKey;
            return (
              <button key={r.id} data-nav className={curSubKey === `ext:${r.id}` ? 'on' : undefined} onClick={() => void p.loadExternal(r.id, `${r.language} · ${r.title}`.slice(0, 40), p.subPickTarget, r.language)}>
                {r.language} · {r.title.slice(0, 42)}
              </button>
            );
          })}
          {!p.subResults.length && (
            <div className="p-menu-note">{p.subSearched ? 'No subtitles found for this query — try editing the title or upload a .srt/.vtt file.' : t('pl.osHint')}</div>
          )}
        </>
      )}

      {p.menu === 'substyle' && (
        <>
          <MenuHead title={t('player.subSettings')} backTo="subs" backLabel="Back to Subtitles" setMenu={p.setMenu} />
          <div className="p-menu-note">{t('pl.subHint')}</div>
          {([['Size', 'size', 14, 46, 2, 'px'], ['Position', 'pos', 0, 400, 12, 'px'], ['Background', 'background', 0, 100, 10, '%'], ['Timing', 'timing', -90, 90, 0.1, 's']] as Array<[string, keyof SubStyle, number, number, number, string]>).map(([label, key, min, max, step, unit]) => {
            const adj = (dir: -1 | 1): void => {
              const v = clampVal(Number(p.subStyle[key]) + dir * step, min, max);
              const nextVal = key === 'timing' ? +v.toFixed(1) : v;
              if (key === 'timing') p.applySubTiming(nextVal);
              else p.setSubStyle({ ...p.subStyle, [key]: nextVal });
            };
            return <StepperRow key={key} label={label} display={`${key === 'timing' ? Number(p.subStyle.timing).toFixed(1) : Math.round(Number(p.subStyle[key]))}${unit}`} onDec={() => adj(-1)} onInc={() => adj(1)} />;
          })}
          <div className="p-menu-note">{t('pl.color')}</div>
          <div className="p-epseasons">
            {SUB_COLOR_CHOICES.map(([hex, name]) => <button key={hex} data-nav className={p.subStyle.color === hex ? 'on' : ''} style={{ color: hex }} onClick={() => p.setSubStyle({ ...p.subStyle, color: hex })}>{name}</button>)}
          </div>
          <button data-nav onClick={() => p.setSubStyle(SUB_STYLE_DEFAULT)}>Reset</button>
          <button data-nav onClick={() => p.setMenu('none')}>Done</button>
        </>
      )}

      {p.menu === 'enhance' && (
        <>
          <MenuHead title="Picture & Sound" backTo="settings" setMenu={p.setMenu} />
          <div className="p-tabs" role="tablist">
            <button type="button" role="tab" aria-selected={enhanceTab === 'sound'} data-nav className={`p-tab${enhanceTab === 'sound' ? ' on' : ''}`} onClick={() => setEnhanceTab('sound')}>
              Sound{p.boost > 100 || p.dialogBoost || p.dspCfg.nightMode || p.dspCfg.mono || p.dspCfg.eqPreset !== 'flat' ? ' ●' : ''}
            </button>
            <button type="button" role="tab" aria-selected={enhanceTab === 'picture'} data-nav className={`p-tab${enhanceTab === 'picture' ? ' on' : ''}`} onClick={() => setEnhanceTab('picture')}>
              Picture{p.videoCfg.preset !== 'off' ? ' ●' : ''}
            </button>
          </div>

          {enhanceTab === 'sound' && (
            <>
              <div className="p-menu-sec">Volume Booster</div>
              <div className="p-chip-grid" style={{ padding: '4px 10px' }}>
                {BOOST_PRESETS.map((pct) => (
                  <button key={pct} data-nav className={`p-sitechip${p.boost === pct ? ' on' : ''}`} style={{ padding: '5px 10px' }} onClick={() => p.applyBoost(pct, true)}>
                    {pct}%
                  </button>
                ))}
              </div>
              <RangeRow
                label={t('pl.boost')}
                min={100} max={400} step={10} value={p.boost} defaultValue={100}
                displayValue={p.boost > 100 ? `${formatBoostLabel(p.boost)} · Limiter` : '100%'}
                onChange={(v) => p.applyBoost(v, true)}
                onReset={() => p.applyBoost(100, true)}
              />
              <MenuRow icon={<IconVoice size={20} />} label="Dialog boost" value={p.dialogBoost ? 'On' : 'Off'} active={p.dialogBoost} checked={p.dialogBoost} onClick={() => p.updateDspCfg({ dialogueBoost: !p.dialogBoost })} />
              <MenuRow icon={<span aria-hidden style={{ fontSize: '1.05rem', lineHeight: 1 }}>🌙</span>} label="Night mode compressor" value={p.dspCfg.nightMode ? 'On' : 'Off'} active={p.dspCfg.nightMode} checked={p.dspCfg.nightMode} onClick={() => p.updateDspCfg({ nightMode: !p.dspCfg.nightMode })} />
              <MenuRow icon={<IconVolume size={20} />} label="Mono audio downmix" value={p.dspCfg.mono ? 'On' : 'Off'} active={p.dspCfg.mono} checked={p.dspCfg.mono} onClick={() => p.updateDspCfg({ mono: !p.dspCfg.mono })} />

              <div className="p-menu-sec">5-Band Cinema EQ</div>
              <div className="p-chip-grid" style={{ padding: '4px 10px' }}>
                {EQ_PRESET_LABELS.map(([id, label]) => (
                  <button
                    key={id} data-nav className={`p-sitechip${p.dspCfg.eqPreset === id ? ' on' : ''}`} style={{ padding: '5px 10px' }}
                    onClick={() => {
                      const nextGains = id === 'custom'
                        ? curEqGains
                        : ([...(EQ_PRESET_GAINS[id] ?? EQ_PRESET_GAINS.flat)] as EqGains5);
                      p.updateDspCfg({ eqPreset: id as EqPresetId, eqGains: nextGains });
                    }}
                  >{label}</button>
                ))}
              </div>
              {EQ_BAND_LABELS.map((bandLbl, idx) => (
                <RangeRow
                  key={bandLbl}
                  label={bandLbl}
                  min={-12} max={12} step={0.5} value={curEqGains[idx]} defaultValue={0}
                  displayValue={`${curEqGains[idx] > 0 ? '+' : ''}${curEqGains[idx].toFixed(1)} dB`}
                  onChange={(val) => {
                    const nextGains = [...curEqGains] as EqGains5;
                    nextGains[idx] = val;
                    p.updateDspCfg({ eqPreset: 'custom', eqGains: nextGains });
                  }}
                />
              ))}

              <StepperRow
                label="Audio sync delay"
                display={`${p.dspCfg.delayMs >= 0 ? '+' : ''}${(p.dspCfg.delayMs / 1000).toFixed(2)}s`}
                onDec={() => p.updateDspCfg({ delayMs: clampVal(p.dspCfg.delayMs - 50, -5000, 5000) })}
                onInc={() => p.updateDspCfg({ delayMs: clampVal(p.dspCfg.delayMs + 50, -5000, 5000) })}
                onReset={() => p.updateDspCfg({ delayMs: 0 })}
              />
              {!p.exoActive && p.dspCfg.delayMs < 0 && (
                <div className="p-menu-note">Web Audio applies 0 to +5.0s delay (negative offset requires Android ExoPlayer).</div>
              )}
              {!p.live && (
                <>
                  <div className="p-menu-sec">{t('player.speed')}</div>
                  <div className="p-chip-grid" style={{ padding: '4px 10px' }}>
                    {p.speeds.map((s) => (
                      <button key={s} data-nav className={`p-sitechip${p.speed === s ? ' on' : ''}`} style={{ padding: '5px 10px' }} onClick={() => p.setSpeed(s)}>
                        {s}×
                      </button>
                    ))}
                  </div>
                </>
              )}
              <button data-nav onClick={() => { p.updateDspCfg({ ...AUDIO_DSP_DEFAULTS, eqGains: [0, 0, 0, 0, 0] }, true); p.setSpeed(p.defaultSpeed); }}>
                Reset Sound
              </button>
            </>
          )}

          {enhanceTab === 'picture' && (
            <>
              <div className="p-menu-sec">Cinema Video Engine</div>
              <div className="p-chip-grid" style={{ padding: '4px 10px' }}>
                {VIDEO_PRESET_LABELS.filter(([id]) => id !== 'custom').map(([id, label]) => (
                  <button key={id} data-nav className={`p-sitechip${p.videoCfg.preset === id ? ' on' : ''}`} style={{ padding: '5px 10px' }} onClick={() => p.selectVideoPreset(id as Exclude<VideoPresetId, 'custom'>)}>
                    {label}
                  </button>
                ))}
                <button
                  type="button" data-nav className={`p-sitechip${p.compareOriginal ? ' on' : ''}`} style={{ padding: '5px 10px' }}
                  onPointerDown={() => p.setCompareOriginal(true)}
                  onPointerUp={() => p.setCompareOriginal(false)}
                  onPointerLeave={() => p.setCompareOriginal(false)}
                  onPointerCancel={() => p.setCompareOriginal(false)}
                  onBlur={() => p.setCompareOriginal(false)}
                  onKeyDown={(e) => { if (e.key === ' ' || e.key === 'Enter') p.setCompareOriginal(true); }}
                  onKeyUp={() => p.setCompareOriginal(false)}
                >{p.compareOriginal ? 'Original (Hold)' : 'Compare A/B'}</button>
              </div>

              <div className="p-menu-sec">Fine Picture Tuning</div>
              {PICTURE_SLIDERS.map((sl) => {
                if (sl.nonTvOnly && p.lowMemTv) return null;
                const val = Number(p.videoCfg[sl.key] ?? sl.def);
                const disp = `${sl.key === 'warmth' && val > 0 ? `+${val}` : val}${sl.unit}`;
                return (
                  <RangeRow
                    key={sl.key}
                    label={sl.label}
                    min={sl.min} max={sl.max} step={sl.step} value={val} defaultValue={sl.def}
                    displayValue={disp}
                    onChange={(v) => p.updateVideoCfg({ preset: 'custom', [sl.key]: v })}
                  />
                );
              })}
              {!p.lowMemTv && (
                <MenuRow icon={<IconSun size={18} />} label="Ambient cinema glow" value={p.videoCfg.ambientGlow ? 'On' : 'Off'} active={p.videoCfg.ambientGlow} checked={p.videoCfg.ambientGlow} onClick={() => p.updateVideoCfg({ ambientGlow: !p.videoCfg.ambientGlow })} />
              )}
              {!p.lowMemTv && p.videoCfg.ambientGlow && (
                <>
                  <RangeRow
                    label="Light timing"
                    min={LIGHT_SHIFT_MIN} max={LIGHT_SHIFT_MAX} step={LIGHT_SHIFT_STEP}
                    value={normalizeLightShift(p.videoCfg.lightShift)}
                    defaultValue={0}
                    displayValue={formatLightShift(p.videoCfg.lightShift)}
                    onChange={(v) => p.updateVideoCfg({ lightShift: normalizeLightShift(v) })}
                  />
                  <p className="muted small" style={{ padding: '0 14px 8px' }}>− holds the light back, + pushes it forward (up to 0.05 s steps).</p>
                </>
              )}
              <div className="p-menu-sec">Aspect Ratio / Zoom</div>
              <div className="p-chip-grid" style={{ padding: '4px 10px' }}>
                {p.zoomOptions.map((z) => (
                  <button key={z.id} data-nav className={`p-sitechip${p.zoom === z.id ? ' on' : ''}`} style={{ padding: '5px 10px' }} onClick={() => { p.setZoom(z.id); p.showHud(`Aspect · ${z.label}`); }}>
                    {z.label}
                  </button>
                ))}
              </div>
              <button data-nav onClick={() => { p.updateVideoCfg({ ...VIDEO_DEFAULTS }); p.setZoom('fit'); }}>
                Reset Picture
              </button>
            </>
          )}
        </>
      )}

      {p.menu === 'cast' && (
        <>
          <MenuHead title="Cast & Screens" backTo={p.castOrigin === 'settings' ? 'settings' : undefined} backLabel="Back to Settings" setMenu={p.setMenu} />
          {p.screens.length > 0 && (
            <>
              <div className="p-menu-sec">{t('pl.otherScreens')}</div>
              {p.screens.map((sc) => <MenuRow key={sc.id} icon={<IconCast size={20} />} label={sc.name} onClick={() => p.castToScreen(sc)} />)}
            </>
          )}
          {!p.isTvClassic && (p.airPlayAvailable || Boolean(iosNativeBridge()?.avShowAirPlayPicker)) && (
            <>
              <div className="p-menu-sec">AirPlay</div>
              <MenuRow
                icon={<IconCast size={20} />}
                label="Choose AirPlay speaker / TV"
                onClick={() => {
                  const ios = iosNativeBridge();
                  if (ios?.avShowAirPlayPicker) ios.avShowAirPlayPicker();
                  else (p.videoRef.current as (HTMLVideoElement & { webkitShowPlaybackTargetPicker?: () => void }) | null)?.webkitShowPlaybackTargetPicker?.();
                  p.setMenu('none');
                }}
              />
            </>
          )}
          {!p.isTvClassic && !p.exoActive && !p.iosAvActive && p.remotePlaybackAvailable && (
            <>
              <div className="p-menu-sec">Browser Cast</div>
              <MenuRow
                icon={<IconCast size={20} />}
                label="Cast from this browser (Chromecast / TV)"
                onClick={() => void p.promptRemotePlayback()}
              />
            </>
          )}
          <div className="p-menu-sec">Chromecast / DLNA</div>
          <button data-nav disabled={p.castScanning} onClick={() => void p.refreshCast()}>
            {p.castScanning ? 'Scanning Wi-Fi network…' : (p.castDevices.length ? '↻ Rescan Wi-Fi network' : '↻ Scan Wi-Fi network')}
          </button>
          {p.castDevices.map((d) => <MenuRow key={d.id} icon={<IconCast size={20} />} label={`${d.name} (${d.kind})`} onClick={() => void p.castTo(d.id)} />)}
          {!p.castDevices.length && !p.castScanning && (
            <div className="p-menu-note">
              {isStandaloneMode() && !nativeAndroidBridge()?.castScan
                ? 'No local LAN cast scanner here — use AirPlay / Browser Cast above, or pair with an easyPLAY host server for DLNA & Chromecast.'
                : 'No Chromecast / DLNA devices found on your Wi-Fi network. Ensure both devices are on the same Wi-Fi and tap Scan again.'}
            </div>
          )}
        </>
      )}
    </div>
  );
});
