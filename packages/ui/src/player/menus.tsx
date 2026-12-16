import { memo, useEffect, useState, type RefObject } from 'react';
import type HlsType from 'hls.js';
import type { Level } from 'hls.js';
import type { RaceStreamCandidate, SiteSubtitle, StreamMetaTags } from '@easyplay/core';
import { api, desktopBridge, nativeAndroidBridge, type CastDeviceInfo, type PlayerRequest, type SiteSnapshot } from '../api';
import { t } from '../i18n';
import {
  IconCast, IconDownload, IconEqualizer, IconInfo, IconNext, IconPlay, IconQuality, IconRestart,
  IconServers, IconSliders, IconSpeed, IconSubs, IconSun, IconVoice, IconVolume, IconZoom
} from '../icons';
import {
  AUDIO_DSP_DEFAULTS, BOOST_PRESETS, EQ_BAND_LABELS, EQ_PRESET_LABELS, EQ_PRESET_GAINS,
  PICTURE_SLIDERS, VIDEO_DEFAULTS, VIDEO_PRESET_LABELS, effectiveEqGains, formatBoostLabel,
  type AudioDspConfig, type EqGains5, type EqPresetId, type VideoEnhanceConfig, type VideoPresetId
} from '../player-dsp';
import { SUB_COLOR_CHOICES, SUB_STYLE_DEFAULT, type SubStyle } from '../theme';
import { iosNativeBridge } from '../tv-native';
import { parseStreamSourceExtras } from '../ux-helpers';
import {
  clampVal,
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
  androidHasExo: boolean;
  exoActive: boolean;
  iosAvActive: boolean;
  airPlayAvailable: boolean;
  videoRef: RefObject<HTMLVideoElement | null>;
  hlsRef: RefObject<HlsType | null>;
  levels: Level[];
  levelIdx: number;
  setLevelIdx: (i: number) => void;
  audioTracks: PlayerTrackItem[];
  audioIdx: number;
  setAudioIdx: (i: number) => void;
  nativeSubTracks: PlayerTrackItem[];
  nativeSubIdx: number;
  setNativeSubIdx: (i: number) => void;
  cuesLength: number;
  cueSource: string;
  secCueSource: string;
  onClearPrimarySub: () => void;
  onClearSecondarySub: () => void;
  onPickNativeSub: (tr: PlayerTrackItem) => void;
  pageServers: NonNullable<SiteSnapshot['servers']>;
  pageQualities: NonNullable<SiteSnapshot['servers']>;
  dubOptions: Array<NonNullable<SiteSnapshot['servers']>[number]>;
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
  partyBadge: { code: string; members: number } | null;
  setPartyOpen: (open: boolean) => void;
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
  subResults: Array<{ id: string; title: string; language: string }>;
  loadSiteSubtitle: (s: SiteSubtitle, slot: 'primary' | 'secondary') => Promise<void>;
  loadExternal: (id: string, title: string, slot: 'primary' | 'secondary') => Promise<void>;
  pickTrack: (i: number) => void;
  syncToAudio: () => Promise<void>;
  searchSubs: () => Promise<void>;
  resolveBackupMeta: (b: BackupWithMeta) => StreamMetaTags | undefined;
  cleanAudioLabel: (s: string) => string;
  fmt: (sec: number) => string;
  maxQualityCap: () => number;
  stepFrame: (dir: -1 | 1) => void;
  showHud: (msg: string) => void;
  lsSet: (k: string, v: string) => void;
  onClose: () => void;
}

export const PlayerMenus = memo(function PlayerMenus(p: PlayerMenusProps): JSX.Element | null {
  const [enhanceTab, setEnhanceTab] = useState<'sound' | 'picture'>('sound');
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

  return (
    <div className={`p-menu ${p.menu === 'substyle' ? 'p-menu-top' : ''}`}>
      {p.menu === 'settings' && (
        <>
          <MenuHead title={t('player.settings')} setMenu={p.setMenu} />
          <div className="p-menu-sec">Stream</div>
          <MenuRow
            icon={<IconEqualizer size={20} />}
            label="Picture & Sound"
            value={enhanceVal}
            active={Boolean(enhanceVal)}
            onClick={() => { setEnhanceTab('sound'); p.setMenu('enhance'); }}
          />
          <MenuRow icon={<IconQuality size={20} />} label="Quality" value={p.qualityLabel} onClick={() => p.setMenu('quality')} />
          <MenuRow icon={<IconVolume size={20} />} label="Audio & Language" value={p.langLabelFull} onClick={() => p.setMenu('audio')} />
          <MenuRow icon={<IconSubs size={20} />} label="Subtitles" value={p.cueSource} onClick={() => p.setMenu('subs')} />
          {(p.pageServers.length > 0 || (p.req.backups?.length ?? 0) > 0 || Boolean(p.req.raceContext)) && (
            <MenuRow icon={<IconServers size={20} />} label="Servers" value={p.pageServers.length || p.req.backups?.length || 'Auto'} onClick={() => p.setMenu('servers')} />
          )}
          <div className="p-menu-sec">Playback</div>
          {!p.live && <MenuRow icon={<IconSpeed size={20} />} label="Speed" value={`${p.speed}×`} onClick={() => p.setMenu('speed')} />}
          <MenuRow
            icon={<IconZoom size={20} />}
            label={`Zoom · ${p.zoomOptions.find((z) => z.id === p.zoom)?.label ?? p.zoom}`}
            onClick={() => {
              const idx = p.zoomOptions.findIndex((z) => z.id === p.zoom);
              const nz = p.zoomOptions[(idx + 1) % p.zoomOptions.length];
              p.setZoom(nz.id);
              p.showHud(`Zoom · ${nz.label}`);
            }}
          />
          {!p.live && (
            <MenuRow
              icon={<IconSliders size={20} />}
              label="A-B Loop & Frame Step"
              value={p.loopA !== null ? `${p.fmt(p.loopA)}${p.loopB !== null ? `–${p.fmt(p.loopB)}` : '…'}` : undefined}
              active={p.loopA !== null}
              onClick={() => p.setMenu('tools')}
            />
          )}
          {!p.live && (
            <MenuRow
              icon={<IconNext size={20} />}
              label="Auto-skip intro"
              value={p.effectiveAutoSkip ? 'On' : 'Off'}
              active={p.effectiveAutoSkip}
              checked={p.effectiveAutoSkip}
              onClick={p.toggleAutoSkipIntro}
            />
          )}
          <MenuRow
            icon={<span aria-hidden style={{ fontSize: '1.05rem', lineHeight: 1 }}>🌙</span>}
            label="Sleep timer"
            value={p.sleepTimerText}
            active={p.sleepMode !== 'off'}
            onClick={() => p.setMenu('sleep')}
          />
          {!p.live && (
            <MenuRow icon={<IconRestart size={20} />} label={t('player.fromStart')} onClick={p.onFromStart} />
          )}
          {!p.isTvClassic && (
            <MenuRow icon={<IconPipMenuIcon />} label={t('player.pip')} onClick={() => { void p.togglePip(); p.setMenu('none'); }} />
          )}
          <div className="p-menu-sec">More</div>
          {!p.isTvClassic && p.androidHasExo && (
            <MenuRow
              icon={<IconQuality size={20} />}
              label="Hardware player (ExoPlayer)"
              value={p.exoActive ? 'On' : 'WebView'}
              active={p.exoActive}
              checked={p.exoActive}
              onClick={p.onToggleExo}
            />
          )}
          {!p.isTvClassic && (
            <MenuRow
              icon={<IconCast size={20} />}
              label="Open in external player"
              value={desktopBridge() ? 'mpv · VLC' : nativeAndroidBridge() ? 'VLC · MX · Kodi' : 'VLC · Infuse'}
              onClick={() => {
                p.setMenu('external');
                void desktopBridge()?.detectExternalPlayers?.().catch(() => undefined);
              }}
            />
          )}
          <MenuRow
            icon={<span aria-hidden style={{ fontSize: '1.05rem', lineHeight: 1 }}>🍿</span>}
            label="Watch Party"
            value={p.partyBadge ? `${p.partyBadge.code} (${p.partyBadge.members})` : undefined}
            active={Boolean(p.partyBadge)}
            onClick={() => { p.setMenu('none'); p.setPartyOpen(true); }}
          />
          <MenuRow
            icon={<IconCast size={20} />}
            label="Cast & Screens"
            value={p.screens.length + p.castDevices.length || undefined}
            onClick={() => { p.setCastOrigin('settings'); p.setMenu('cast'); void p.refreshCast(); }}
          />
          <MenuRow icon={<IconDownload size={20} />} label={t('player.download')} onClick={() => void p.startDownload()} />
          <MenuRow icon={<IconInfo size={20} />} label="Keyboard & TV shortcuts" value="?" onClick={() => { p.setMenu('none'); p.setShortcutsOpen(true); }} />
          <MenuRow icon={<IconInfo size={20} />} label="Debug overlay" value={p.debug ? 'On' : 'Off'} active={p.debug} checked={p.debug} onClick={() => p.setDebug(!p.debug)} />
        </>
      )}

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

      {p.menu === 'quality' && (
        <>
          <MenuHead title={t('player.quality')} backTo="settings" setMenu={p.setMenu} />
          {p.levels.length > 0 && (
            <MenuRow
              label="Auto"
              active={p.levelIdx === -1}
              checked={p.levelIdx === -1}
              onClick={() => {
                if (!p.isTvClassic && p.exoActive) nativeAndroidBridge()?.exoSetQuality?.(p.maxQualityCap(), -1);
                else if (p.hlsRef.current) p.hlsRef.current.currentLevel = -1;
                p.setLevelIdx(-1);
                p.setMenu('none');
              }}
            />
          )}
          {p.levels.map((l, i) => (
            <MenuRow
              key={i}
              label={l.height ? `${l.height >= 2160 ? '4K' : `${l.height}p`}${l.frameRate ? Math.round(l.frameRate) : ''}` : `${Math.round(l.bitrate / 1000)} kbps`}
              value={l.bitrate ? `${Math.round(l.bitrate / 1000)} kbps` : undefined}
              active={p.levelIdx === i}
              checked={p.levelIdx === i}
              onClick={() => {
                if (!p.isTvClassic && p.exoActive) nativeAndroidBridge()?.exoSetQuality?.(0, i);
                else if (p.hlsRef.current) p.hlsRef.current.currentLevel = i;
                p.setLevelIdx(i);
                p.setMenu('none');
              }}
            />
          ))}
          {p.pageQualities.length > 0 && (
            <>
              {p.levels.length > 0 && <div className="p-menu-note">On the page (reloads stream)</div>}
              {p.pageQualities.map((q) => <MenuRow key={q.k + q.label} icon={<IconQuality size={18} />} label={q.label} active={q.on} checked={q.on} onClick={() => p.switchServer(q)} />)}
            </>
          )}
          {!p.levels.length && !p.pageQualities.length && <div className="p-menu-note">{t('pl.singleQuality')}</div>}
        </>
      )}

      {p.menu === 'audio' && (
        <>
          <MenuHead title={t('player.audio')} backTo="settings" setMenu={p.setMenu} />
          {p.audioTracks.map((tr) => (
            <MenuRow
              key={tr.id}
              label={tr.name}
              active={p.audioIdx === tr.id}
              checked={p.audioIdx === tr.id}
              onClick={() => {
                if (!p.isTvClassic && p.exoActive) nativeAndroidBridge()?.exoSetAudioTrack?.(tr.id);
                else if (!p.isTvClassic && p.iosAvActive) iosNativeBridge()?.avSetAudioTrack?.(tr.id);
                else if (p.hlsRef.current) p.hlsRef.current.audioTrack = tr.id;
                p.setAudioIdx(tr.id);
                p.lsSet('easyplay.audioLang', tr.name);
                p.setMenu('none');
              }}
            />
          ))}
          {p.dubOptions.length > 0 && (
            <>
              {p.audioTracks.length > 0 && <div className="p-menu-note">On the page (reloads stream)</div>}
              {p.dubOptions.map((s) => <MenuRow key={s.k + s.label} icon={<IconVolume size={18} />} label={p.cleanAudioLabel(s.label)} active={s.on} checked={s.on} onClick={() => p.switchServer(s)} />)}
            </>
          )}
          {!p.audioTracks.length && !p.dubOptions.length && <div className="p-menu-note">{t('pl.noAudio')}</div>}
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
      )}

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
            return (
              <button key={`site-${s.url}`} data-nav onClick={() => void p.loadSiteSubtitle(s, p.subPickTarget)}>
                {isLocalSub ? `📄 ${s.label} (local)` : `🌐 ${s.label} (site)`}
              </button>
            );
          })}
          {p.siteTracks.map(({ t: tr, i }) => <button key={`track-${i}`} data-nav onClick={() => p.pickTrack(i)}>🎬 {tr.label || tr.language || `Track ${i + 1}`}</button>)}
          <div className="p-sub-quick">
            <button type="button" data-nav onClick={() => p.applySubTiming(p.subStyle.timing - 0.5)} title="Show subtitles 0.5s earlier">-0.5s</button>
            <button type="button" data-nav className={p.subStyle.timing !== 0 ? 'on' : undefined} onClick={() => p.applySubTiming(0)} title="Reset subtitle timing to 0s">Timing: {p.subTimingSigned}</button>
            <button type="button" data-nav onClick={() => p.applySubTiming(p.subStyle.timing + 0.5)} title="Show subtitles 0.5s later">+0.5s</button>
          </div>
          <button data-nav onClick={() => p.setMenu('substyle')}>Subtitle settings · {p.subStyle.size}px</button>
          <button data-nav onClick={() => void p.syncToAudio()}>🎧 Sync to audio</button>
          <div className="p-subsearch">
            <input data-nav="native" value={p.subSearch} placeholder={p.req.title} onChange={(e) => p.setSubSearch(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { e.stopPropagation(); void p.searchSubs(); } }} />
            <button data-nav onClick={() => void p.searchSubs()}>{t('player.searchSubs')}</button>
          </div>
          {p.subResults.map((r) => <button key={r.id} data-nav onClick={() => void p.loadExternal(r.id, `${r.language} · ${r.title}`.slice(0, 40), p.subPickTarget)}>{r.language} · {r.title.slice(0, 42)}</button>)}
          {!p.subResults.length && <div className="p-menu-note">{t('pl.osHint')}</div>}
        </>
      )}

      {p.menu === 'substyle' && (
        <>
          <MenuHead title={t('player.subSettings')} backTo="subs" backLabel="Back to Subtitles" setMenu={p.setMenu} />
          <div className="p-menu-note">{t('pl.subHint')}</div>
          {([['Size', 'size', 14, 46, 2, 'px'], ['Position', 'pos', 0, 400, 12, 'px'], ['Background', 'background', 0, 100, 10, '%'], ['Timing', 'timing', -15, 15, 0.1, 's']] as Array<[string, keyof SubStyle, number, number, number, string]>).map(([label, key, min, max, step, unit]) => {
            const adj = (dir: -1 | 1): void => {
              const v = clampVal(Number(p.subStyle[key]) + dir * step, min, max);
              const nextVal = key === 'timing' ? +v.toFixed(1) : v;
              p.setSubStyle({ ...p.subStyle, [key]: nextVal });
              if (key === 'timing') p.onSaveSubTimingRemembered(nextVal);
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
          <div className="p-menu-sec">Chromecast / DLNA</div>
          <button data-nav disabled={p.castScanning} onClick={() => void p.refreshCast()}>{p.castScanning ? 'Scanning Wi-Fi network…' : '↻ Scan network'}</button>
          {p.castDevices.map((d) => <MenuRow key={d.id} icon={<IconCast size={20} />} label={`${d.name} (${d.kind})`} onClick={() => void p.castTo(d.id)} />)}
          {!p.castDevices.length && !p.castScanning && <div className="p-menu-note">No Chromecast / DLNA devices found on your Wi-Fi network</div>}
        </>
      )}
    </div>
  );
});

// Re-use IconPip without circular dependency cleanly via local import
import { IconPip } from '../icons';
function IconPipMenuIcon(): JSX.Element {
  return <IconPip size={20} />;
}
