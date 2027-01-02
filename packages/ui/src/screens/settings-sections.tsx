import { useEffect, useMemo, useRef, useState } from 'react';
import {
  api, nativeAndroidBridge, serverBase, setServerBase, isStandaloneMode, isPackagedClient,
  getRecentServers, canInstallPwa, onPwaInstallChange, promptInstallPwa, isDesktop, desktopBridge,
  getStoredPin, setStoredPin, testServerConnection, getPlatformInfo, copyText, clientIdentity, discoverLanServers,
  readLocalSyncSnapshot, applyLocalSyncSnapshot,
  type DiscoveredServer, type HealthInfo, type HostTelemetry, type PairStartResult, type UpdateCheckResult
} from '../api';
import { isLowMemoryTv, getTvOverscan, setTvOverscan } from '../nav';
import {
  AUDIO_DSP_DEFAULTS, BOOST_PRESETS, EQ_BAND_LABELS, EQ_PRESET_GAINS, EQ_PRESET_LABELS,
  LIGHT_SHIFT_HELP, LIGHT_SHIFT_MAX, LIGHT_SHIFT_MIN, LIGHT_SHIFT_STEP, PICTURE_SLIDERS, VIDEO_DEFAULTS, VIDEO_PRESETS, VIDEO_PRESET_LABELS,
  effectiveEqGains, formatLightShift, normalizeLightShift,
  formatBoostLabel, loadAudioDsp, loadVideoEnhance, saveAudioDsp, saveVideoEnhance,
  type AudioDspConfig, type EqGains5, type EqPresetId, type VideoEnhanceConfig, type VideoPresetId
} from '../player-dsp';
import { toast, navigate, ui, useStoreSelector } from '../store';
import { clearDismissedUpdate, mergeUpdateNotices, normalizeUpdateNotice } from '../update-notice';
import {
  THEMES, ACCENTS, applyThemeState, type ThemeState, SUB_COLOR_CHOICES, type SubStyle
} from '../theme';
import {
  APP_VERSION, WARP_REGIONS, defaultAutoPlayProfile, normalizePlayerBarPins, qrSvg, type AppSettings, type AutoPlayProfile, type HomeRowConfig, type NavTabConfig, type PlayerBarControlId
} from '@easyplay/core';
import {
  PLAYER_BAR_PINS_KEY, getAvailablePlayerBarControls, getPlayerBarControlMeta, getVisiblePlayerBarPins,
  isPlayerBarPinned, loadPlayerBarPins, reorderPlayerBarPin, resetPlayerBarPins, savePlayerBarPinsLocal, togglePlayerBarPin
} from '../player/helpers';
import { t, tt } from '../i18n';
import {
  IconCheck, IconDownload, IconGlobe, IconPalette, IconPlay, IconRefresh, IconShield, IconTrophy
} from '../icons';
import {
  ActionRow, ChipBar, IS_BYO_SOURCES, InputRow, SecretRow, SelectRow, ToggleRow,
  lsGet, lsJson, lsSet, lsSetJson, openSafeExternalUrl
} from './shared';
import { redactAddonUrl } from '../ux-helpers';

const TV_CLASSIC = typeof __TV_CLASSIC__ !== 'undefined' && __TV_CLASSIC__;

export const MASKED_PIN = '••••';

export function resolveConnectionPinState(rawInput: string, settingAccessPin: unknown, storedPin: string): {
  masked: boolean;
  inputValue: string;
  placeholder: string;
  qrPin: string;
} {
  const trimmedInput = rawInput.trim();
  const rawSetting = typeof settingAccessPin === 'string' ? settingAccessPin.trim() : '';
  const masked = trimmedInput === MASKED_PIN || rawSetting === MASKED_PIN;
  const inputValue = rawInput === MASKED_PIN ? '' : rawInput;
  const placeholder = masked ? 'PIN set — enter new PIN to change' : 'LAN Access PIN (optional — empty = open LAN)';
  const cleanStored = storedPin.trim() === MASKED_PIN ? '' : storedPin.trim();
  const qrPin = rawSetting === MASKED_PIN ? cleanStored : (rawSetting || cleanStored);
  return { masked, inputValue, placeholder, qrPin };
}

export const COUNTRIES = ['IN', 'US', 'GB', 'CA', 'AU', 'DE', 'FR', 'ES', 'IT', 'BR', 'MX', 'JP', 'KR', 'RU', 'TR', 'AE', 'SA', 'NL', 'PL', 'SE', 'PK', 'BD', 'PH', 'ID', 'TH', 'VN'];
export const LAN_PRESETS = ['192.168.1.', '192.168.0.', '10.0.0.'];
export const SETTINGS_SECTIONS = new Set([
  'sources', 'appearance', 'country', 'lang', 'browser', 'siteRules', 'warp',
  'connection', 'aio', 'data', 'iptv', 'player', 'tracking', 'downloads', 'diagnostics', 'updates', 'sites', 'about'
]);
export const CURSOR_LOOK_CHIPS: ReadonlyArray<readonly [number, string]> = [[0, 'Dot'], [1, 'Ring'], [2, 'Crosshair'], [3, 'Arrow'], [4, 'Finger'], [5, 'Cat'], [6, 'Rocket'], [11, 'Star']];
export const CURSOR_SIZE_CHIPS: ReadonlyArray<readonly [number, string]> = [[26, '26px'], [34, '34px'], [42, '42px'], [50, '50px']];
const QUALITY_CHIPS: ReadonlyArray<readonly [number, string]> = [[0, 'Auto'], [720, '720p'], [1080, '1080p'], [1440, '1440p'], [2160, '4K']];
const PROFILE_RES_CHIPS: ReadonlyArray<readonly [2160 | 1080 | 720 | 480, string]> = [[2160, '4K'], [1080, '1080p'], [720, '720p'], [480, '480p']];
const PROFILE_SIZE_CHIPS: ReadonlyArray<readonly [number, string]> = [[0, 'No limit'], [5, '5 GB'], [15, '15 GB'], [30, '30 GB'], [60, '60 GB']];
const BOOST_CHIPS: ReadonlyArray<readonly [number, string]> = BOOST_PRESETS.map((n) => [n, `${n}%`] as const);
const ZOOM_CHIPS: ReadonlyArray<readonly [string, string]> = [['fit', 'Fit'], ['crop', 'Fill'], ['16:9', '16:9'], ['21:9', '21:9'], ['4:3', '4:3'], ['stretch', 'Stretch']];
const SPEED_CHIPS: ReadonlyArray<readonly [number, string]> = [[0.75, '0.75×'], [1, '1×'], [1.25, '1.25×'], [1.5, '1.5×'], [2, '2×']];
const AUDIO_LANG_OPTS: ReadonlyArray<readonly [string, string]> = [
  ['', 'Auto'],
  ...['English', 'Japanese', 'Hindi', 'Spanish', 'French', 'German', 'Portuguese', 'Arabic', 'Korean', 'Chinese', 'Russian', 'Italian', 'Turkish'].map((n) => [n, n] as const)
];
const SUB_LANG_OPTS: ReadonlyArray<readonly [string, string]> = [
  ['', 'Off'], ['ar', 'Arabic'], ['bn', 'Bengali'], ['zh', 'Chinese'], ['cs', 'Czech'], ['da', 'Danish'],
  ['nl', 'Dutch'], ['en', 'English'], ['fi', 'Finnish'], ['fr', 'French'], ['de', 'German'], ['el', 'Greek'],
  ['he', 'Hebrew'], ['hi', 'Hindi'], ['hu', 'Hungarian'], ['id', 'Indonesian'], ['it', 'Italian'], ['ja', 'Japanese'],
  ['ko', 'Korean'], ['ms', 'Malay'], ['no', 'Norwegian'], ['fa', 'Persian'], ['pl', 'Polish'], ['pt', 'Portuguese'],
  ['ro', 'Romanian'], ['ru', 'Russian'], ['si', 'Sinhala'], ['es', 'Spanish'], ['sv', 'Swedish'], ['ta', 'Tamil'],
  ['te', 'Telugu'], ['th', 'Thai'], ['tr', 'Turkish'], ['uk', 'Ukrainian'], ['ur', 'Urdu'], ['vi', 'Vietnamese']
];

export type AddonProbeState = { ok?: boolean; name?: string; ms?: number; err?: string; busy?: boolean };
export type TrackingStatus = { trakt: boolean; anilist: boolean; mal: boolean; punchplay?: boolean; simkl?: { connected: boolean; hasKey: boolean } };
export type PairCode = { user: string; page: string };

export function initialSettingsSection(): string {
  try {
    const q = new URLSearchParams(window.location.hash.split('?')[1] ?? '').get('open') ?? '';
    if (q === 'homerows' || q === 'home') return 'appearance';
    if (q && SETTINGS_SECTIONS.has(q)) return q;
  } catch (_err) { /* ignore */ }
  return 'sources';
}

export function SettingsRow({ icon, label, desc, value, open, onToggle, children }: {
  icon: JSX.Element; label: string; desc?: string; value?: string; open: boolean; onToggle: () => void; children?: React.ReactNode;
}): JSX.Element {
  return (
    <>
      <button type="button" className={`set-row ${open ? 'open' : ''}`} aria-expanded={open} data-nav onClick={onToggle}>
        <span className="set-ic">{icon}</span>
        <span className="st">
          <span className="sl">{label}</span>
          {desc && <span className="sd">{desc}</span>}
        </span>
        {value !== undefined && <span className="sv">{value}</span>}
        <span className="sx">{open ? '-' : '+'}</span>
      </button>
      {open && children && <div className="set-body">{children}</div>}
    </>
  );
}

/** Shared sortable stream addon priority list reused by Sources & Player sections. */
export function StreamAddonPriorityList({
  streamAddons, addonProbes, probeStreamAddonHealth, moveStreamAddon, onRemove, heading, marginBottom = 8
}: {
  streamAddons: string[];
  addonProbes: Record<string, AddonProbeState>;
  probeStreamAddonHealth: (url: string) => Promise<void>;
  moveStreamAddon: (idx: number, delta: -1 | 1) => void;
  onRemove: (url: string) => void;
  heading?: string;
  marginBottom?: number;
}): JSX.Element | null {
  if (!streamAddons.length) return null;
  const listEl = (
    <div className="addon-list" style={heading ? undefined : { marginBottom }}>
      {streamAddons.map((u, idx) => {
        const st = addonProbes[u];
        const safeName = redactAddonUrl(u);
        return (
          <div key={u} className="addon-row">
            <span className="grow small">
              {idx + 1}. {st?.name ? <><b>{st.name}</b> <span className="muted">({safeName})</span></> : safeName}
              {st && !st.busy && (
                <span className={st.ok ? 'pill' : 'muted small'} style={{ marginLeft: 8, color: st.ok ? 'var(--ok)' : 'var(--accent)' }}>
                  {st.ok ? `✓ ${st.ms ?? 0}ms` : `✕ ${st.err || 'Offline'}`}
                </span>
              )}
            </span>
            <button data-nav className="chipbtn" disabled={Boolean(st?.busy)} title="Test addon reachability and latency" onClick={() => void probeStreamAddonHealth(u)}>
              {st?.busy ? '…' : 'Test'}
            </button>
            <button data-nav className="chipbtn" disabled={idx === 0} title="Move up" onClick={() => moveStreamAddon(idx, -1)}>↑</button>
            <button data-nav className="chipbtn" disabled={idx === streamAddons.length - 1} title="Move down" onClick={() => moveStreamAddon(idx, 1)}>↓</button>
            <button data-nav className="chipbtn" title={`Remove ${safeName}`} onClick={() => onRemove(u)}>✕</button>
          </div>
        );
      })}
    </div>
  );
  if (!heading) return listEl;
  return (
    <div style={{ marginBottom }}>
      <div className="muted small" style={{ marginBottom: 6 }}>{heading}</div>
      {listEl}
    </div>
  );
}

function PairCodeHint({ pair }: { pair: PairCode | null }): JSX.Element | null {
  if (!pair) return null;
  return <p className="small">Go to <b>{pair.page}</b> and enter <b className="accent">{pair.user}</b> …</p>;
}

export function SettingsAppearanceSection({
  open, onToggle, activeTheme, save, homeRows, moveHomeRow, toggleHomeRow, resetHomeRows,
  navTabs, startTab, moveNavTab, toggleNavTab, setStartTab, resetNavTabs
}: {
  open: boolean;
  onToggle: () => void;
  activeTheme: ThemeState;
  save: (patch: Record<string, unknown>) => Promise<void>;
  homeRows: HomeRowConfig[];
  moveHomeRow: (idx: number, delta: -1 | 1) => void;
  toggleHomeRow: (id: string) => void;
  resetHomeRows: () => void;
  navTabs: NavTabConfig[];
  startTab: string;
  moveNavTab: (idx: number, delta: -1 | 1) => void;
  toggleNavTab: (id: string) => void;
  setStartTab: (id: string) => void;
  resetNavTabs: () => void;
}): JSX.Element {
  return (
    <SettingsRow
      icon={<IconPalette />}
      label="Appearance & Theme"
      desc="Themes, accent colors, card density & performance motion"
      value={`${THEMES.find((x) => x.id === activeTheme.theme)?.name ?? 'Midnight'} · ${ACCENTS.find((x) => x.id === activeTheme.accent)?.name ?? 'Rose'}`}
      open={open}
      onToggle={onToggle}
    >
      <div className="muted small" style={{ marginBottom: 8 }}>Theme preset</div>
      <div className="theme-grid">
        {THEMES.map((preset) => (
          <button
            key={preset.id}
            type="button"
            data-nav
            data-theme-pick={preset.id}
            className={`theme-swatch ${activeTheme.theme === preset.id ? 'on' : ''}`}
            onClick={() => { applyThemeState({ theme: preset.id }); void save({ theme: preset.id }); }}
          >
            <span className="theme-preview" style={{ background: preset.bg }}>
              <i style={{ background: preset.rail }} />
              <b style={{ background: preset.surface }} />
            </span>
            <span className="theme-swatch-name">{preset.name}</span>
            <span className="theme-swatch-desc">{preset.desc}</span>
          </button>
        ))}
      </div>
      <div className="muted small" style={{ margin: '14px 0 8px' }}>Accent color</div>
      <div className="accent-row">
        {ACCENTS.map((ac) => (
          <button
            key={ac.id}
            type="button"
            data-nav
            data-accent-pick={ac.id}
            className={`accent-dot ${activeTheme.accent === ac.id ? 'on' : ''}`}
            style={{ background: ac.hex }}
            title={ac.name}
            aria-label={ac.name}
            onClick={() => { applyThemeState({ accent: ac.id }); void save({ accent: ac.id }); }}
          >
            {activeTheme.accent === ac.id && <IconCheck size={16} />}
          </button>
        ))}
      </div>
      <ChipBar
        label="Poster card density"
        style={{ marginTop: 14 }}
        items={[['comfortable', 'Comfortable'], ['compact', 'Compact']] as const}
        active={activeTheme.density}
        onSelect={(id) => { applyThemeState({ density: id }); void save({ uiDensity: id }); }}
      />
      <ToggleRow
        checked={activeTheme.reducedMotion}
        onChange={(rm) => { applyThemeState({ reducedMotion: rm }); void save({ reducedMotion: rm }); }}
        label="Reduce animations & blur (faster on low-power TVs)"
      />

      <div id="home-row-customizer" style={{ marginTop: 18 }}>
        <div className="row-head" style={{ marginBottom: 8 }}>
          <div>
            <h2 className="small" style={{ margin: 0 }}>Home Screen Row Order</h2>
            <p className="muted small" style={{ margin: '2px 0 0' }}>
              Reorder or hide rows on Home. Changes apply immediately and sync to your server.
            </p>
          </div>
          <button type="button" data-nav className="chipbtn" onClick={resetHomeRows}>
            Reset to Default
          </button>
        </div>
        {homeRows.map((row, idx) => (
          <div key={row.id} className={`home-row-item ${row.enabled ? '' : 'is-hidden'}`}>
            <span className="home-row-item-label">
              <span className="muted small" style={{ marginRight: 8 }}>{idx + 1}.</span>
              {row.label}
            </span>
            <div className="home-row-item-actions">
              <button
                type="button"
                data-nav
                className="chipbtn"
                disabled={idx === 0}
                title={`Move ${row.label} up`}
                aria-label={`Move ${row.label} up`}
                onClick={() => moveHomeRow(idx, -1)}
              >
                ↑
              </button>
              <button
                type="button"
                data-nav
                className="chipbtn"
                disabled={idx === homeRows.length - 1}
                title={`Move ${row.label} down`}
                aria-label={`Move ${row.label} down`}
                onClick={() => moveHomeRow(idx, 1)}
              >
                ↓
              </button>
              <button
                type="button"
                data-nav
                className={`chipbtn ${row.enabled ? 'on' : ''}`}
                aria-pressed={row.enabled}
                onClick={() => toggleHomeRow(row.id)}
              >
                {row.enabled ? 'Visible' : 'Hidden'}
              </button>
            </div>
          </div>
        ))}
      </div>

      <div id="nav-tab-customizer" style={{ marginTop: 18 }}>
        <div className="row-head" style={{ marginBottom: 8 }}>
          <div>
            <h2 className="small" style={{ margin: 0 }}>Menu Tabs &amp; Start Tab</h2>
            <p className="muted small" style={{ margin: '2px 0 0' }}>
              Reorder or hide sidebar tabs and pick which tab opens at launch and on Back.
            </p>
          </div>
          <button type="button" data-nav className="chipbtn" onClick={resetNavTabs}>
            Reset Tabs
          </button>
        </div>
        <div className="chip-row" style={{ marginBottom: 10, flexWrap: 'wrap' }}>
          <span className="muted small" style={{ alignSelf: 'center', marginRight: 6 }}>Start tab:</span>
          {navTabs.filter((x) => x.enabled).map((tab) => (
            <button
              key={tab.id}
              type="button"
              data-nav
              className={`chipbtn ${startTab === tab.hash ? 'on' : ''}`}
              onClick={() => setStartTab(tab.hash)}
            >
              {tab.label}
            </button>
          ))}
        </div>
        {navTabs.map((tab, idx) => (
          <div key={tab.id} className={`home-row-item ${tab.enabled ? '' : 'is-hidden'}`}>
            <span className="home-row-item-label">
              <span className="muted small" style={{ marginRight: 8 }}>{idx + 1}.</span>
              {tab.label}
            </span>
            <div className="home-row-item-actions">
              <button
                type="button"
                data-nav
                className="chipbtn"
                disabled={idx === 0}
                title={`Move ${tab.label} up`}
                aria-label={`Move ${tab.label} up`}
                onClick={() => moveNavTab(idx, -1)}
              >
                ↑
              </button>
              <button
                type="button"
                data-nav
                className="chipbtn"
                disabled={idx === navTabs.length - 1}
                title={`Move ${tab.label} down`}
                aria-label={`Move ${tab.label} down`}
                onClick={() => moveNavTab(idx, 1)}
              >
                ↓
              </button>
              <button
                type="button"
                data-nav
                className={`chipbtn ${tab.enabled ? 'on' : ''}`}
                aria-pressed={tab.enabled}
                onClick={() => toggleNavTab(tab.id)}
              >
                {tab.enabled ? 'Visible' : 'Hidden'}
              </button>
            </div>
          </div>
        ))}
      </div>
    </SettingsRow>
  );
}

export function SettingsConnectionSection({
  open, onToggle, settings, v, setV, b, save, busy, setBusy, aliveRef, load, health, reloadTick
}: {
  open: boolean;
  onToggle: () => void;
  settings: Record<string, unknown>;
  v: (k: string) => string;
  setV: (k: string, val: string) => void;
  b: (k: string) => boolean;
  save: (patch: Record<string, unknown>) => Promise<void>;
  busy: string;
  setBusy: (k: string) => void;
  aliveRef: { current: boolean };
  load: () => void;
  health: HealthInfo | null;
  reloadTick: number;
}): JSX.Element {
  const [warpLog, setWarpLog] = useState('');
  const [editRoutes, setEditRoutes] = useState(false);
  const routes = settings.warpRoutes as AppSettings['warpRoutes'];
  const region = String(settings.warpRegion ?? 'auto');
  const routeNames = { europe: 'Europe', americas: 'Americas', asia: 'Asia' };
  const [drafts, setDrafts] = useState<AppSettings['warpRoutes']>({});
  useEffect(() => setDrafts({}), [routes]);
  const [connTest, setConnTest] = useState<{ ok: boolean; text: string } | null>(null);
  const [recentServers, setRecentServers] = useState<string[]>(getRecentServers);
  const [lanServers, setLanServers] = useState<DiscoveredServer[]>([]);
  const [lanScanned, setLanScanned] = useState(false);
  const [lanScanning, setLanScanning] = useState(false);
  const [tvPair, setTvPair] = useState<(PairStartResult & { targetUrl: string }) | null>(null);
  const [syncStatus, setSyncStatus] = useState<{ ok: boolean; text: string } | null>(null);
  const [tvOverscan, setTvOverscanState] = useState<boolean>(getTvOverscan);
  const [lanProxyOn, setLanProxyOn] = useState<boolean>(() => Boolean(nativeAndroidBridge()?.isLanProxyEnabled?.()));
  const serverInputRef = useRef<HTMLInputElement | null>(null);
  const pairPollRef = useRef<number>(0);

  const clearPairPoll = (): void => {
    if (pairPollRef.current) {
      window.clearInterval(pairPollRef.current);
      pairPollRef.current = 0;
    }
  };

  useEffect(() => {
    setRecentServers(getRecentServers());
  }, [reloadTick]);

  useEffect(() => () => clearPairPoll(), []);

  const scanWifiServers = async (): Promise<void> => {
    setLanScanning(true);
    try {
      const found = await discoverLanServers();
      if (!aliveRef.current) return;
      setLanServers(found);
      setLanScanned(true);
      toast(found.length ? `Found ${found.length} easyPLAY server${found.length === 1 ? '' : 's'} on Wi-Fi` : 'No easyPLAY servers found on Wi-Fi', found.length ? 'ok' : 'info');
    } catch (err) {
      if (aliveRef.current) toast((err as Error).message || 'Wi-Fi discovery failed', 'error');
    } finally {
      if (aliveRef.current) setLanScanning(false);
    }
  };

  const runTestServer = (url: string): void => {
    setBusy('connTest');
    void testServerConnection(url)
      .then((h) => {
        if (aliveRef.current) {
          setConnTest({ ok: true, text: `Connected · ${h.app} v${h.version}${h.siteEngine === false ? ' (no browser engine)' : ' · Site Engine ready'}` });
        }
      })
      .catch((err) => { if (aliveRef.current) setConnTest({ ok: false, text: (err as Error).message || 'Could not reach server' }); })
      .finally(() => { if (aliveRef.current) setBusy(''); });
  };

  const connectToServerUrl = (url: string, pin?: string): void => {
    const raw = url.trim();
    if (!raw) { toast('Enter a server URL first (e.g. http://192.168.1.10:8085)', 'error'); return; }
    const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) || (/^[a-z][a-z0-9+.-]*:/i.test(raw) && !/^[^/:]+:\d+(\/|$)/.test(raw));
    if (hasScheme && !/^https?:\/\//i.test(raw)) { toast('Server URL must start with http:// or https://', 'error'); return; }
    const normalized = /^https?:\/\//i.test(raw) ? raw : `http://${raw}`;
    try {
      const parsed = new URL(normalized);
      if (!/^https?:$/i.test(parsed.protocol) || !parsed.hostname) throw new Error('invalid');
    } catch {
      toast('Enter a valid http:// or https:// server URL', 'error');
      return;
    }
    setServerBase(normalized);
    if (pin !== undefined) setStoredPin(pin);
    setRecentServers(getRecentServers());
    toast(tt('Server saved - reloading…'), 'ok');
    window.setTimeout(() => window.location.reload(), 450);
  };

  const cancelTvPair = (): void => { clearPairPoll(); setTvPair(null); };

  const startTvPair = async (rawTarget?: string): Promise<void> => {
    const target = (rawTarget || v('server') || serverBase()).trim();
    if (!target) { toast('Discover or enter a server URL first to start Quick-Pair', 'info'); return; }
    cancelTvPair();
    setBusy('tvPair');
    try {
      const started = await api.pairStart(target, { deviceName: clientIdentity().name, platform: getPlatformInfo().id });
      if (!aliveRef.current) return;
      setTvPair({ ...started, targetUrl: target });
      toast(`Pair code ${started.code} ready — confirm on your phone or PC`, 'info');
      let inFlight = false;
      pairPollRef.current = window.setInterval(() => {
        if (!aliveRef.current) { clearPairPoll(); return; }
        if (started.expiresAt && Date.now() >= started.expiresAt) { cancelTvPair(); toast('Pairing code expired — start a new one', 'info'); return; }
        if (inFlight) return;
        inFlight = true;
        void api.pairStatus(target, started.code)
          .then((st) => {
            if (!aliveRef.current) return;
            if (st.status === 'paired') { cancelTvPair(); toast('TV paired — connecting…', 'ok'); connectToServerUrl(st.serverUrl || target, st.pin); }
            else if (st.status === 'expired') { cancelTvPair(); toast('Pairing code expired — start a new one', 'info'); }
          })
          .catch(() => undefined)
          .finally(() => { inFlight = false; });
      }, 2500);
    } catch (err) {
      if (aliveRef.current) toast((err as Error).message || 'Could not start Quick-Pair', 'error');
    } finally {
      if (aliveRef.current) setBusy('');
    }
  };

  const syncCrossDeviceNow = async (): Promise<void> => {
    const connectedBase = isStandaloneMode() ? v('server').trim() : '';
    if (isStandaloneMode() && !connectedBase) {
      const msg = 'Connect to (or enter) an easyPLAY host server first to sync across devices.';
      setSyncStatus({ ok: false, text: msg });
      toast(msg, 'info');
      return;
    }
    setBusy('syncNow');
    setSyncStatus(null);
    try {
      const res = await api.syncMerge(readLocalSyncSnapshot(), connectedBase || undefined);
      applyLocalSyncSnapshot(res.snapshot);
      const m = res.merged;
      const total = (m?.resume ?? 0) + (m?.favorites ?? 0) + (m?.myList ?? 0) + (m?.playlists ?? 0) + (m?.sites ?? 0);
      const summary = total > 0
        ? `Synced · merged ${m.resume} resume, ${m.favorites} favorites, ${m.myList} My list, ${m.playlists} playlists, ${m.sites} sites`
        : 'Synced · already up to date with server';
      if (aliveRef.current) setSyncStatus({ ok: true, text: summary });
      toast(summary, 'ok');
      load();
    } catch (err) {
      const msg = (err as Error).message || 'Cross-device sync failed';
      if (aliveRef.current) setSyncStatus({ ok: false, text: msg });
      toast(msg, 'error');
    } finally {
      if (aliveRef.current) setBusy('');
    }
  };

  return (
    <SettingsRow icon={<IconShield />} label={t('settings.connection')} desc={t('desc.connection')} value={settings.proxyUrl ? 'set' : ''} open={open} onToggle={onToggle}>
      <InputRow value={v('proxy')} onChange={(val) => setV('proxy', val)} placeholder="http://proxy:8080 or socks5://user:pass@host:port" onSave={() => void save({ proxyUrl: v('proxy').trim() })} />
      <ToggleRow
        checked={b('warpCli')}
        onChange={(on) => {
          void save({ warpCli: on });
          if (on && isStandaloneMode()) {
            toast('WARP requires a connected Desktop or PC host server — pair one below', 'info');
          }
        }}
        label="Use local Cloudflare WARP proxy when running"
      />
      <ToggleRow checked={b('adblock')} onChange={(on) => void save({ adblock: on })} label="Ad blocking (HaGeZi list, ~144k domains, weekly refresh)" />
      <InputRow
        value={v('warpDns')}
        onChange={(val) => setV('warpDns', val)}
        placeholder={tt('WARP DNS, e.g. 87.101.204.72 (empty = automatic)')}
        onSave={() => void save({ warpDns: v('warpDns').trim() || undefined })}
        extra={<button data-nav onClick={() => void api.warpLog().then((r) => setWarpLog(r.log || 'WARP has not run yet — its log appears here after a start.')).catch((err) => setWarpLog((err as Error).message))}>WARP log</button>}
      />
      <p className="muted small">WARP looks up Cloudflare through this DNS first. If WARP says it cannot connect, put your provider&apos;s DNS here (the router&apos;s status page has it).</p>
      <ActionRow label="Server route" wrap>
        <select data-nav="native" aria-label="Server route" disabled={isStandaloneMode()} value={region}
          onChange={(e) => void save({ warpRegion: e.target.value })}>
          <option value="auto">WARP default</option>
          {WARP_REGIONS.map((key) => (
            <option key={key} value={key} disabled={!routes?.[key]}>
              {routeNames[key]}{!routes?.[key] && ' (not configured)'}
            </option>
          ))}
        </select>
        <button data-nav disabled={isStandaloneMode()} aria-expanded={editRoutes} onClick={() => setEditRoutes(!editRoutes)}>
          {editRoutes ? 'Hide proxies' : 'Configure proxies'}
        </button>
      </ActionRow>
      <p className="muted small">
        {isStandaloneMode() && 'Connect to a host server to use routes. '}
        WARP uses automatic Cloudflare anycast when running. Regions use your own HTTP(S) or SOCKS5 proxy instead of WARP
        and the general proxy above. Location is not verified. There is no automatic fallback.
      </p>
      {editRoutes && <>
        {WARP_REGIONS.map((key) => (
          <ActionRow key={key} label={routeNames[key]} wrap>
            <input data-nav="native" aria-label={`${routeNames[key]} proxy URL`} autoComplete="off"
              placeholder="Proxy URL" value={drafts?.[key] ?? routes?.[key] ?? ''}
              onChange={(e) => setDrafts({ ...drafts, [key]: e.target.value })} />
          </ActionRow>
        ))}
        <ActionRow wrap>
          <button data-nav disabled={!Object.keys(drafts ?? {}).length} onClick={() => void save({ warpRoutes: drafts })}>Save proxies</button>
          <span className="muted small">Switch routes before clearing the selected proxy.</span>
        </ActionRow>
      </>}
      {warpLog && <pre className="logbox">{warpLog}</pre>}

      <div className="muted small" style={{ marginBottom: 8 }}>
        Client: <b>{getPlatformInfo().label}</b> · Mode: <b>{isStandaloneMode() ? 'Built-in Standalone' : 'Host Server'}</b>
        {health && <> · Engine: <b>{health.siteEngine === false ? 'HTTP/Limited' : 'Ready'}</b></>}
      </div>
      <ActionRow>
        <button data-nav className="primary" disabled={lanScanning} onClick={() => void scanWifiServers()}>
          {lanScanning ? 'Scanning Wi-Fi…' : 'Find servers on Wi-Fi'}
        </button>
        <button data-nav disabled={busy === 'tvPair' || !(v('server').trim() || serverBase())} onClick={() => void startTvPair()}>
          {busy === 'tvPair' ? 'Starting pair…' : 'Quick-Pair TV code'}
        </button>
        <button data-nav disabled={busy === 'syncNow'} onClick={() => void syncCrossDeviceNow()}>
          {busy === 'syncNow' ? 'Syncing…' : 'Cross-Device Sync Now'}
        </button>
      </ActionRow>
      {lanScanned && !lanServers.length && (
        <div className="muted small" style={{ marginBottom: 8 }}>No easyPLAY servers found on Wi-Fi — start easyPLAY on your PC or pick a LAN preset below.</div>
      )}
      {lanServers.length > 0 && (
        <div className="lan-discover-list">
          {lanServers.map((srv) => (
            <div key={srv.url} className="lan-server-card">
              <div className="lan-server-meta">
                <div className="card-title">
                  {srv.name}
                  <span className="lan-server-badges">
                    {srv.version && <span className="lan-badge">v{srv.version}</span>}
                    {srv.platform && <span className="lan-badge">{srv.platform}</span>}
                    {srv.pinRequired && <span className="lan-badge warn">PIN</span>}
                    <span className="lan-badge">{srv.source === 'native' ? 'NSD' : srv.source === 'mdns' ? 'mDNS' : srv.source === 'recent' ? 'Recent' : 'LAN'}</span>
                  </span>
                </div>
                <code className="muted small">{srv.url}</code>
              </div>
              <div className="lan-server-actions">
                <button data-nav className="primary" onClick={() => connectToServerUrl(srv.url)}>Connect</button>
                <button data-nav disabled={busy === 'tvPair'} onClick={() => void startTvPair(srv.url)}>Pair</button>
              </div>
            </div>
          ))}
        </div>
      )}
      {tvPair && (
        <div className="qr-card tv-pair-box">
          {tvPair.qrSvg && <img className="qr-box" src={`data:image/svg+xml;utf8,${encodeURIComponent(tvPair.qrSvg)}`} width={136} height={136} alt="TV quick-pair QR" />}
          <div className="grow">
            <div className="card-title">TV Quick-Pair</div>
            <div className="tv-pair-code">{tvPair.code}</div>
            <p className="muted small" style={{ margin: '4px 0 8px' }}>
              Scan the QR code or open <code>{tvPair.pairUrl}</code> on your phone/PC to approve this device.
            </p>
            <button data-nav onClick={cancelTvPair}>Cancel pairing</button>
          </div>
        </div>
      )}
      {syncStatus && <div className={syncStatus.ok ? 'sync-status-note ok small' : 'error-text small'}>{syncStatus.text}</div>}

      <InputRow
        inputRef={serverInputRef}
        value={v('server')}
        onChange={(val) => { setV('server', val); if (connTest) setConnTest(null); }}
        placeholder={isPackagedClient() ? 'Optional host server: http://192.168.x.x:8085' : 'http://192.168.x.x:8085'}
        onSave={() => runTestServer(v('server'))}
        saveLabel={busy === 'connTest' ? 'Testing…' : 'Test'}
        disabled={busy === 'connTest'}
        extra={
          <>
            <button data-nav className="primary" onClick={() => connectToServerUrl(v('server'))}>Connect</button>
            {isPackagedClient() && !isStandaloneMode() && (
              <button data-nav onClick={() => { setServerBase(''); setV('server', ''); toast(tt('Switched to built-in standalone mode'), 'ok'); window.setTimeout(() => window.location.reload(), 400); }}>
                Use built-in standalone mode
              </button>
            )}
            {health?.hasApk && (
              <a className="chipbtn apk-link" data-nav href="./EasyPlay.apk" download="EasyPlay.apk">
                <IconDownload size={16} /><span>Download Android / TV APK</span>
              </a>
            )}
          </>
        }
      />
      <ActionRow label="Quick LAN presets:" wrap style={{ marginTop: 6 }}>
        {LAN_PRESETS.map((prefix) => (
          <button key={prefix} data-nav className="chipbtn" onClick={() => {
            setV('server', `http://${prefix}`);
            setConnTest(null);
            window.setTimeout(() => {
              const el = serverInputRef.current;
              if (el) { el.focus(); try { el.setSelectionRange(el.value.length, el.value.length); } catch { /* ignore */ } }
            }, 0);
          }}>{prefix}</button>
        ))}
      </ActionRow>
      <ToggleRow
        style={{ marginTop: 10 }}
        checked={tvOverscan}
        onChange={(on) => { setTvOverscanState(on); setTvOverscan(on); toast(on ? 'TV Overscan Safe Margin (5%) enabled' : 'TV Overscan Safe Margin disabled', 'ok'); }}
        label="TV Overscan Safe Margin (5%) — keep menus and HUD inside older TV edges"
      />
      {recentServers.length > 0 && (
        <ActionRow label="Recent:" wrap style={{ marginTop: 6 }}>
          {recentServers.map((srv) => (
            <button key={srv} data-nav className={v('server').replace(/\/+$/, '') === srv ? 'chipbtn on' : 'chipbtn'} onClick={() => { setV('server', srv); runTestServer(srv); }}>
              {srv.replace(/^https?:\/\//i, '')}
            </button>
          ))}
        </ActionRow>
      )}
      {connTest && <div className={connTest.ok ? 'muted small' : 'error-text small'} style={connTest.ok ? { color: 'var(--ok)', marginTop: 4 } : undefined}>{connTest.text}</div>}

      {(() => {
        const pinState = resolveConnectionPinState(v('pin'), settings.accessPin, getStoredPin());
        return (
          <SecretRow
            value={pinState.inputValue}
            onChange={(val) => setV('pin', val)}
            placeholder={pinState.placeholder}
            onSave={() => {
              const clean = v('pin').trim();
              if (clean === MASKED_PIN) return;
              setStoredPin(clean);
              void save({ accessPin: clean });
            }}
            saveLabel={pinState.inputValue.trim() ? 'Save PIN' : (pinState.masked ? 'Keep PIN' : 'Disable PIN')}
            extra={pinState.masked ? (
              <button
                data-nav
                type="button"
                onClick={() => {
                  setV('pin', '');
                  setStoredPin('');
                  void save({ accessPin: '' });
                }}
              >
                Disable PIN
              </button>
            ) : undefined}
          />
        );
      })()}

      {(() => {
        const hasServerPort = Boolean(health && health.port > 0);
        const android = nativeAndroidBridge();
        const deviceAddon = android?.getStremioAddonUrl?.() ?? '';
        const lanAddon = android?.getStremioLanUrl?.() ?? '';
        const hasLanProxyToggle = Boolean(android && typeof android.setLanProxyEnabled === 'function');
        if (!hasServerPort && !deviceAddon) return null;

        const ip = hasServerPort
          ? (health!.ips.filter((i) => !i.startsWith('169.'))[0] ?? health!.ips[0] ?? '127.0.0.1')
          : '';
        const cleanPin = resolveConnectionPinState(v('pin'), settings.accessPin, getStoredPin()).qrPin;
        const pairUrl = hasServerPort ? `http://${ip}:${health!.port}${cleanPin ? `/?pin=${encodeURIComponent(cleanPin)}` : ''}` : '';
        const stremioBase = hasServerPort ? `http://${ip}:${health!.port}` : '';
        let cfgToken = '';
        if (hasServerPort && cleanPin) {
          try { cfgToken = btoa(unescape(encodeURIComponent(JSON.stringify({ pin: cleanPin })))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, ''); } catch { /* ignore */ }
        }
        const manifestUrl = hasServerPort
          ? (cfgToken ? `${stremioBase}/stremio/${cfgToken}/manifest.json` : `${stremioBase}/stremio/manifest.json`)
          : '';
        const primaryStremioUrl = manifestUrl || (lanProxyOn && lanAddon ? lanAddon : deviceAddon);
        return (
          <>
            {hasServerPort && (
              <div className="qr-card">
                <img className="qr-box" src={`data:image/svg+xml;utf8,${encodeURIComponent(qrSvg(pairUrl, 152))}`} width={152} height={152} alt="Pair QR code" />
                <div className="grow">
                  <div className="card-title">Pair a TV or phone</div>
                  <p className="muted small" style={{ margin: '4px 0 8px' }}>
                    Scan with your phone camera (or open on another TV/browser) to launch easyPLAY connected to this server. Localhost is always exempt from the PIN.
                  </p>
                  <code>{pairUrl}</code>
                </div>
              </div>
            )}
            <div className="qr-card" style={{ marginTop: 12 }}>
              <div className="grow">
                <div className="card-title">Use easyPLAY inside Stremio &amp; Nuvio</div>
                <p className="muted small" style={{ margin: '4px 0 8px' }}>
                  {hasServerPort
                    ? 'Install this easyPLAY server as a Stremio or Nuvio stream addon so every scraped site plays directly in Stremio and Nuvio with full browser extraction & proxy support.'
                    : 'Install this on-device easyPLAY Stremio / Nuvio stream addon — runs right on this Android device with zero PC server required.'}
                </p>
                {deviceAddon && (
                  <>
                    <p className="muted small" style={{ margin: '8px 0 4px' }}><b>This device</b> (Android / Fire TV): the addon runs here — no PC needed.</p>
                    <code style={{ display: 'block', marginBottom: 8 }}>{deviceAddon}</code>
                    {hasLanProxyToggle && (
                      <ToggleRow
                        checked={lanProxyOn}
                        onChange={(on) => {
                          android?.setLanProxyEnabled?.(on);
                          const actual = typeof android?.isLanProxyEnabled === 'function' ? Boolean(android.isLanProxyEnabled()) : on;
                          setLanProxyOn(actual);
                          toast(actual ? 'On-device LAN proxy enabled (reachable on Wi-Fi)' : 'On-device LAN proxy disabled (localhost only)', 'ok');
                        }}
                        label="Share on-device Stremio & media proxy over local Wi-Fi (LAN)"
                      />
                    )}
                    {lanAddon && lanAddon !== deviceAddon && (
                      <>
                        <p className="muted small" style={{ margin: '4px 0 4px' }}><b>For a Smart TV on the same Wi-Fi</b> (Samsung / LG running Nuvio or Stremio) — paste this into that TV:</p>
                        <code style={{ display: 'block', marginBottom: 8 }}>{lanAddon}</code>
                      </>
                    )}
                  </>
                )}
                {manifestUrl && <code style={{ display: 'block', marginBottom: 8 }}>{manifestUrl}</code>}
                <ActionRow>
                  {primaryStremioUrl && (
                    <>
                      <a className="btn primary" data-nav href={`https://web.stremio.com/#/addons?addon=${encodeURIComponent(primaryStremioUrl)}`} target="_blank" rel="noreferrer">Add to Stremio Web</a>
                      <a className="btn" data-nav href={primaryStremioUrl.replace(/^https?:\/\//i, 'stremio://')}>Open in Stremio App</a>
                    </>
                  )}
                  {hasServerPort && (
                    <a className="btn" data-nav href={`${stremioBase}/stremio/configure`} target="_blank" rel="noreferrer">Configure Addon</a>
                  )}
                  {manifestUrl && (
                    <button data-nav onClick={() => void copyText(manifestUrl).then(() => toast('Copied Stremio / Nuvio addon URL', 'ok'))}>Copy Addon URL</button>
                  )}
                  {deviceAddon && <button data-nav onClick={() => void copyText(deviceAddon).then(() => toast("Copied this device's addon URL", 'ok'))}>Copy Device Addon URL</button>}
                  {lanAddon && lanAddon !== deviceAddon && <button data-nav onClick={() => void copyText(lanAddon).then(() => toast('Copied TV addon URL (same Wi-Fi)', 'ok'))}>Copy TV Addon URL</button>}
                </ActionRow>
              </div>
            </div>
          </>
        );
      })()}
    </SettingsRow>
  );
}

export function SettingsPlayerSection({
  open, onToggle, settings, v, setV, b, save, aliveRef, reloadTick,
  subStyle, updateSubStyle, streamAddons, addonProbes, probeStreamAddonHealth, moveStreamAddon
}: {
  open: boolean;
  onToggle: () => void;
  settings: Record<string, unknown>;
  v: (k: string) => string;
  setV: (k: string, val: string) => void;
  b: (k: string) => boolean;
  save: (patch: Record<string, unknown>) => Promise<void>;
  aliveRef: { current: boolean };
  reloadTick: number;
  subStyle: SubStyle;
  updateSubStyle: (patch: Partial<SubStyle> | null) => void;
  streamAddons: string[];
  addonProbes: Record<string, AddonProbeState>;
  probeStreamAddonHealth: (url: string) => Promise<void>;
  moveStreamAddon: (idx: number, delta: -1 | 1) => void;
}): JSX.Element {
  const [raceStats, setRaceStats] = useState<Record<string, HostTelemetry>>({});
  const [streamAddonBusy, setStreamAddonBusy] = useState(false);
  const [catAddonBusy, setCatAddonBusy] = useState(false);
  const lowMemTv = useMemo(() => isLowMemoryTv(), []);
  const [dspCfg, setDspCfg] = useState<AudioDspConfig>(() => loadAudioDsp());
  const [videoCfg, setVideoCfg] = useState<VideoEnhanceConfig>(() => loadVideoEnhance(lowMemTv));
  const [defZoom, setDefZoom] = useState<string>(() => lsGet('easyplay.zoom') || 'fit');
  const [defSpeed, setDefSpeed] = useState<number>(() => Number(lsGet('easyplay.speed')) || 1);
  const [frameRateMatch, setFrameRateMatch] = useState<boolean>(() => lsGet('easyplay.frameRateMatch') === '1');
  const [showCustomEq, setShowCustomEq] = useState<boolean>(() => loadAudioDsp().eqPreset === 'custom');
  const [showFinePic, setShowFinePic] = useState<boolean>(() => loadVideoEnhance(lowMemTv).preset === 'custom');
  const [barPins, setBarPins] = useState<PlayerBarControlId[]>(() =>
    settings.playerBarPins !== undefined ? normalizePlayerBarPins(settings.playerBarPins) : loadPlayerBarPins()
  );

  useEffect(() => {
    if (settings.playerBarPins !== undefined) {
      const norm = normalizePlayerBarPins(settings.playerBarPins);
      setBarPins(norm);
      lsSet(PLAYER_BAR_PINS_KEY, JSON.stringify(norm));
    }
  }, [settings.playerBarPins]);

  useEffect(() => {
    const onBarPins = (ev: Event): void => {
      const next = (ev as CustomEvent<unknown>).detail;
      if (Array.isArray(next)) setBarPins(normalizePlayerBarPins(next));
    };
    window.addEventListener('easyplay:barpins', onBarPins);
    return () => window.removeEventListener('easyplay:barpins', onBarPins);
  }, []);

  const updateBarPins = (next: PlayerBarControlId[]): void => {
    const saved = savePlayerBarPinsLocal(next);
    setBarPins(saved);
    void save({ playerBarPins: saved });
  };
  const visibleBarPins = useMemo(() => getVisiblePlayerBarPins(barPins, { isTvClassic: TV_CLASSIC }), [barPins]);
  const unpinnedBarControls = useMemo(
    () => getAvailablePlayerBarControls(TV_CLASSIC).filter((c) => !isPlayerBarPinned(visibleBarPins, c.id)),
    [visibleBarPins]
  );

  const patchDsp = (patch: Partial<AudioDspConfig>, serverPatch?: Record<string, unknown>): void => {
    setDspCfg((cur) => {
      const next = { ...cur, ...patch };
      saveAudioDsp(next);
      return next;
    });
    if (serverPatch) void save(serverPatch);
  };

  const patchVideo = (patch: Partial<VideoEnhanceConfig>, serverPatch?: Record<string, unknown>): void => {
    setVideoCfg((cur) => {
      const next = { ...cur, ...patch };
      if (lowMemTv) { next.sharpen = 0; next.ambientGlow = false; }
      saveVideoEnhance(next);
      return next;
    });
    if (serverPatch) void save(serverPatch);
  };

  const curEqGains = effectiveEqGains(dspCfg);

  useEffect(() => {
    if (!lsGet('easyplay.audioDsp.v3')) {
      const defBoost = Number(settings.defaultVolumeBoost ?? 100);
      const defDlg = Boolean(settings.defaultDialogBoost);
      const defNight = Boolean(settings.defaultNightMode);
      const defMono = Boolean(settings.defaultMonoAudio);
      const defEq = typeof settings.defaultEqPreset === 'string' && EQ_PRESET_LABELS.some(([id]) => id === settings.defaultEqPreset)
        ? (settings.defaultEqPreset as EqPresetId)
        : undefined;
      if ((isFinite(defBoost) && defBoost > 100) || defDlg || defNight || defMono || (defEq && defEq !== 'flat')) {
        setDspCfg((cur) => {
          const nextEq = defEq ?? cur.eqPreset;
          const nextGains = nextEq !== 'custom' && nextEq !== cur.eqPreset
            ? ([...(EQ_PRESET_GAINS[nextEq] ?? EQ_PRESET_GAINS.flat)] as EqGains5)
            : cur.eqGains;
          return {
            ...cur,
            boost: isFinite(defBoost) && defBoost > 100 ? Math.max(100, Math.min(400, Math.round(defBoost))) : cur.boost,
            dialogueBoost: defDlg || cur.dialogueBoost,
            nightMode: defNight || cur.nightMode,
            mono: defMono || cur.mono,
            eqPreset: nextEq,
            eqGains: nextGains
          };
        });
      }
    }
    if (!lsGet('easyplay.videoEngine.v3') && typeof settings.defaultVideoPreset === 'string' && settings.defaultVideoPreset in VIDEO_PRESETS) {
      const pId = settings.defaultVideoPreset as Exclude<VideoPresetId, 'custom'>;
      if (pId !== 'off') {
        const vals = VIDEO_PRESETS[pId];
        setVideoCfg((cur) => ({ ...cur, preset: pId, ...vals, sharpen: lowMemTv ? 0 : vals.sharpen }));
      }
    }
  }, [settings, lowMemTv]);

  useEffect(() => {
    void api.site.raceStats().then((st) => { if (aliveRef.current) setRaceStats(st); }).catch(() => undefined);
  }, [aliveRef, reloadTick]);

  const catalogAddons = Array.isArray(settings.catalogAddons) ? (settings.catalogAddons as Array<{ url: string; name: string; enabled: boolean }>) : [];
  const subtitleAddons = useMemo(() => {
    const raw = [
      typeof settings.subtitleAddon === 'string' ? settings.subtitleAddon : '',
      ...(Array.isArray(settings.subtitleAddons) ? (settings.subtitleAddons as string[]) : [])
    ].map((x) => x.trim()).filter(Boolean);
    return [...new Set(raw)];
  }, [settings.subtitleAddon, settings.subtitleAddons]);

  const autoPlayProfile = useMemo<AutoPlayProfile>(() => {
    const raw = settings.autoPlayProfile && typeof settings.autoPlayProfile === 'object'
      ? (settings.autoPlayProfile as AutoPlayProfile)
      : {};
    return { ...defaultAutoPlayProfile(), ...raw };
  }, [settings.autoPlayProfile]);

  const saveAutoPlayProfile = (patch: Partial<AutoPlayProfile>): void => {
    void save({ autoPlayProfile: { ...autoPlayProfile, ...patch } });
  };

  const raceSummary = useMemo(() => {
    const entries = Object.entries(raceStats);
    if (!entries.length) return null;
    const now = Date.now();
    const fastest = entries
      .filter(([, s]) => s.wins > 0)
      .sort((a, b2) => (b2[1].avgHeight - a[1].avgHeight) || ((a[1].avgMs || 99999) - (b2[1].avgMs || 99999)))[0];
    const cooling = entries.filter(([, s]) => s.cooldownUntil > now || s.challengedUntil > now).length;
    return { count: entries.length, fastest, cooling };
  }, [raceStats]);

  const playerSummary = [
    dspCfg.boost > 100 ? `${dspCfg.boost}%` : '',
    videoCfg.preset !== 'off' ? videoCfg.preset : '',
    dspCfg.dialogueBoost ? 'Dialog' : '',
    dspCfg.nightMode ? 'Night' : '',
    dspCfg.eqPreset !== 'flat' ? dspCfg.eqPreset : ''
  ].filter(Boolean).slice(0, 2).join(' · ') || 'Picture & Sound';

  return (
    <SettingsRow icon={<IconPlay />} label={t('settings.player')} desc={t('desc.player')} value={playerSummary} open={open} onToggle={onToggle}>
      <ToggleRow
        checked={settings.smartAutoPlay !== false}
        onChange={(on) => void save({ smartAutoPlay: on })}
        label="Smart Auto-Best Source (v2) — race sites in parallel & play fastest highest quality (remembers working source)"
      />
      {raceSummary && (
        <ActionRow style={{ marginTop: 4 }}>
          <span className="muted small">
            {raceSummary.count} host{raceSummary.count === 1 ? '' : 's'} tracked
            {raceSummary.fastest ? ` · fastest: ${raceSummary.fastest[0]} (${raceSummary.fastest[1].avgHeight >= 2160 ? '4K' : raceSummary.fastest[1].avgHeight ? `${raceSummary.fastest[1].avgHeight}p` : 'HD'}, ${raceSummary.fastest[1].avgMs}ms, ${raceSummary.fastest[1].wins} win${raceSummary.fastest[1].wins === 1 ? '' : 's'})` : ''}
            {raceSummary.cooling > 0 ? ` · ${raceSummary.cooling} cooling down` : ''}
          </span>
          <button data-nav onClick={() => void api.site.resetRaceStats().then(() => { setRaceStats({}); toast('Host racing stats cleared', 'ok'); }).catch((err) => toast((err as Error).message, 'error'))}>
            Reset host stats
          </button>
        </ActionRow>
      )}
      <ChipBar
        label="Highest quality Auto may pick"
        items={QUALITY_CHIPS}
        active={Number(settings.maxQuality ?? 0)}
        onSelect={(val) => { lsSet('easyplay.maxQuality', String(val)); void save({ maxQuality: val }); }}
      />

      <h2 className="small" style={{ marginTop: 14 }}>Smart Auto-Play Profile</h2>
      <p className="muted small" style={{ marginTop: 2 }}>
        Controls deterministic stream ranking in Auto-Play and the Stream Picker (&ldquo;Best&rdquo; sort).
      </p>
      <ChipBar
        label="Profile max resolution"
        wrap
        items={PROFILE_RES_CHIPS}
        active={(autoPlayProfile.maxResolution ?? 2160) as 2160 | 1080 | 720 | 480}
        onSelect={(val) => saveAutoPlayProfile({ maxResolution: val })}
      />
      <ToggleRow
        checked={Boolean(autoPlayProfile.avoidDolbyVision)}
        onChange={(on) => saveAutoPlayProfile({ avoidDolbyVision: on })}
        label="Avoid Dolby Vision / HDR10 Fallback (recommended for Samsung & non-DV TVs)"
      />
      <ToggleRow
        checked={autoPlayProfile.preferHdr !== false}
        onChange={(on) => saveAutoPlayProfile({ preferHdr: on })}
        label="Prefer HDR / HDR10+ streams when available"
      />
      <ToggleRow
        checked={autoPlayProfile.preferCached !== false && autoPlayProfile.preferDebrid !== false}
        onChange={(on) => saveAutoPlayProfile({ preferCached: on, preferDebrid: on })}
        label="Prefer Cached Debrid streams (instant 0-buffer playback)"
      />
      <ChipBar
        label="Max file size cap"
        wrap
        items={PROFILE_SIZE_CHIPS}
        active={Number(autoPlayProfile.maxSizeGb ?? 0)}
        onSelect={(val) => saveAutoPlayProfile({ maxSizeGb: val })}
      />
      <SelectRow
        label="Profile preferred audio"
        ariaLabel="Smart Auto-Play preferred audio language"
        value={String(autoPlayProfile.preferredAudio ?? '')}
        onChange={(val) => saveAutoPlayProfile({ preferredAudio: val })}
        options={AUDIO_LANG_OPTS}
      />

      <ToggleRow checked={b('introAutoskip')} onChange={(on) => void save({ introAutoskip: on })} label="Auto-skip intros & recaps (TheIntroDB / AniSkip, per-series markers)" />
      <ToggleRow
        checked={settings.autoplayNextEpisode !== false}
        onChange={(on) => void save({ autoplayNextEpisode: on })}
        label="Autoplay the next episode when an episode ends (countdown with Play now / Not now)"
      />
      <SelectRow
        label="Audio language"
        ariaLabel="Preferred audio language"
        value={String(settings.audioLanguage ?? '')}
        onChange={(val) => { lsSet('easyplay.audioLang', val || null); void save({ audioLanguage: val || undefined }); }}
        options={AUDIO_LANG_OPTS}
      />

      <h2 className="small" style={{ marginTop: 14 }}>Audio &amp; Volume Booster (All Platforms)</h2>
      <ChipBar
        label={`Default volume boost (${dspCfg.boost > 100 ? formatBoostLabel(dspCfg.boost) : 'Off'})`}
        wrap
        items={BOOST_CHIPS}
        active={dspCfg.boost}
        onSelect={(nextBoost) => {
          const leg = lsJson<Record<string, unknown> | null>('easyplay.enhance', null);
          if (leg) lsSetJson('easyplay.enhance', { ...leg, boost: nextBoost });
          patchDsp({ boost: nextBoost }, { defaultVolumeBoost: nextBoost });
        }}
      />
      <div className="set-range-row" style={{ marginBottom: 8 }}>
        <div className="p-range-head">
          <span>Fine volume boost (with soft-clip limiter)</span>
          <button type="button" className="p-range-val" data-nav onClick={() => patchDsp({ boost: 100 }, { defaultVolumeBoost: 100 })}>
            {formatBoostLabel(dspCfg.boost)}
          </button>
        </div>
        <input data-nav="native" type="range" min={100} max={400} step={10} value={dspCfg.boost} onChange={(e) => patchDsp({ boost: Number(e.target.value) }, { defaultVolumeBoost: Number(e.target.value) })} />
      </div>
      <ToggleRow
        checked={dspCfg.dialogueBoost || b('defaultDialogBoost')}
        onChange={(on) => patchDsp({ dialogueBoost: on }, { defaultDialogBoost: on })}
        label="Dialog boost on by default (voice EQ clarity lift)"
      />
      <ToggleRow
        checked={dspCfg.nightMode || b('defaultNightMode')}
        onChange={(on) => patchDsp({ nightMode: on }, { defaultNightMode: on })}
        label="Night mode compressor by default (tame explosions, lift whispers)"
      />
      <ToggleRow
        checked={dspCfg.mono || b('defaultMonoAudio')}
        onChange={(on) => patchDsp({ mono: on }, { defaultMonoAudio: on })}
        label="Mono audio downmix by default (downmix stereo/surround to single channel)"
      />
      <ChipBar
        label="Default 5-Band Cinema EQ"
        wrap
        items={EQ_PRESET_LABELS}
        active={dspCfg.eqPreset}
        onSelect={(preset) => {
          const nextGains = preset === 'custom'
            ? curEqGains
            : ([...(EQ_PRESET_GAINS[preset] ?? EQ_PRESET_GAINS.flat)] as EqGains5);
          if (preset === 'custom') setShowCustomEq(true);
          patchDsp({ eqPreset: preset as EqPresetId, eqGains: nextGains }, { defaultEqPreset: preset });
        }}
      />
      <ActionRow>
        <button data-nav className="chipbtn" onClick={() => setShowCustomEq((o) => !o)}>
          {showCustomEq ? 'Hide 5-Band EQ sliders' : 'Customize 5-Band EQ…'}
        </button>
        <span className="muted small">Audio sync delay: {dspCfg.delayMs >= 0 ? '+' : ''}{(dspCfg.delayMs / 1000).toFixed(2)}s</span>
        <button data-nav className="chipbtn" onClick={() => patchDsp({ delayMs: Math.max(-5000, dspCfg.delayMs - 50) })}>−50ms</button>
        <button data-nav className="chipbtn" onClick={() => patchDsp({ delayMs: 0 })}>0s</button>
        <button data-nav className="chipbtn" onClick={() => patchDsp({ delayMs: Math.min(5000, dspCfg.delayMs + 50) })}>+50ms</button>
      </ActionRow>
      {showCustomEq && (
        <div className="set-range-grid">
          {EQ_BAND_LABELS.map((lbl, idx) => (
            <div key={lbl} className="set-range-row">
              <div className="p-range-head">
                <span>{lbl}</span>
                <button type="button" className="p-range-val" data-nav onClick={() => {
                  const next = [...curEqGains] as EqGains5; next[idx] = 0;
                  patchDsp({ eqPreset: 'custom', eqGains: next }, { defaultEqPreset: 'custom' });
                }}>{curEqGains[idx] > 0 ? `+${curEqGains[idx].toFixed(1)}` : curEqGains[idx].toFixed(1)} dB</button>
              </div>
              <input data-nav="native" type="range" min={-12} max={12} step={0.5} value={curEqGains[idx]} onChange={(e) => {
                const next = [...curEqGains] as EqGains5; next[idx] = Number(e.target.value);
                patchDsp({ eqPreset: 'custom', eqGains: next }, { defaultEqPreset: 'custom' });
              }} />
            </div>
          ))}
        </div>
      )}

      <h2 className="small" style={{ marginTop: 14 }}>Picture &amp; Video Engine (All Platforms)</h2>
      <ChipBar
        label="Default picture preset"
        wrap
        items={VIDEO_PRESET_LABELS}
        active={videoCfg.preset}
        onSelect={(preset) => {
          if (preset === 'custom') { setShowFinePic(true); patchVideo({ preset: 'custom' }); return; }
          const vals = VIDEO_PRESETS[preset];
          patchVideo({ preset, ...vals, sharpen: lowMemTv ? 0 : vals.sharpen }, { defaultVideoPreset: preset });
        }}
      />
      <ActionRow>
        <button data-nav className="chipbtn" onClick={() => setShowFinePic((o) => !o)}>
          {showFinePic ? 'Hide picture sliders' : 'Fine-tune Brightness, Contrast & Picture…'}
        </button>
        <button data-nav className="chipbtn" onClick={() => {
          lsSet('easyplay.zoom', 'fit'); setDefZoom('fit');
          lsSet('easyplay.speed', '1'); setDefSpeed(1);
          patchDsp({ ...AUDIO_DSP_DEFAULTS, eqGains: [0, 0, 0, 0, 0] }, {
            defaultVolumeBoost: 100, defaultDialogBoost: false, defaultNightMode: false, defaultMonoAudio: false, defaultEqPreset: 'flat'
          });
          patchVideo({ ...VIDEO_DEFAULTS }, { defaultVideoPreset: 'off' });
          toast('Picture & Sound reset to defaults', 'ok');
        }}>Reset Picture &amp; Sound</button>
      </ActionRow>
      {showFinePic && (
        <>
          <div className="set-range-grid">
            {PICTURE_SLIDERS.map((sl) => {
              if (sl.nonTvOnly && lowMemTv) return null;
              const val = Number(videoCfg[sl.key] ?? sl.def);
              return (
                <div key={sl.key} className="set-range-row">
                  <div className="p-range-head">
                    <span>{sl.label}</span>
                    <button type="button" className="p-range-val" data-nav onClick={() => patchVideo({ preset: 'custom', [sl.key]: sl.def })}>
                      {sl.key === 'warmth' && val > 0 ? `+${val}` : val}{sl.unit}
                    </button>
                  </div>
                  <input data-nav="native" type="range" min={sl.min} max={sl.max} step={sl.step} value={val} onChange={(e) => patchVideo({ preset: 'custom', [sl.key]: Number(e.target.value) })} />
                </div>
              );
            })}
          </div>
          {!lowMemTv && (
            <ToggleRow checked={videoCfg.ambientGlow} onChange={(on) => patchVideo({ ambientGlow: on })} label="Ambient cinema glow (soft backlight around video)" />
          )}
          {!lowMemTv && videoCfg.ambientGlow && (
            <div className="p-range-row">
              <div className="p-range-head">
                <span>Light timing</span>
                <button type="button" className="p-range-val" data-nav onClick={() => patchVideo({ lightShift: 0 })}>
                  {formatLightShift(videoCfg.lightShift)}
                </button>
              </div>
              <div className="p-range-ctrl">
                <button type="button" className="p-range-step" data-nav aria-label="Hold the light back" onClick={() => patchVideo({ lightShift: normalizeLightShift(videoCfg.lightShift - LIGHT_SHIFT_STEP) })}>−</button>
                <input data-nav="native" type="range" min={LIGHT_SHIFT_MIN} max={LIGHT_SHIFT_MAX} step={LIGHT_SHIFT_STEP} value={normalizeLightShift(videoCfg.lightShift)} onChange={(e) => patchVideo({ lightShift: normalizeLightShift(e.target.value) })} />
                <button type="button" className="p-range-step" data-nav aria-label="Push the light forward" onClick={() => patchVideo({ lightShift: normalizeLightShift(videoCfg.lightShift + LIGHT_SHIFT_STEP) })}>+</button>
              </div>
              <p className="muted small">{LIGHT_SHIFT_HELP}</p>
            </div>
          )}
        </>
      )}
      <ChipBar label="Default aspect ratio / zoom" wrap items={ZOOM_CHIPS} active={defZoom} onSelect={(z) => { setDefZoom(z); lsSet('easyplay.zoom', z); }} />
      <ChipBar label="Default playback speed" wrap items={SPEED_CHIPS} active={defSpeed} onSelect={(sp) => { setDefSpeed(sp); lsSet('easyplay.speed', String(sp)); }} />
      {!TV_CLASSIC && (
        <ToggleRow checked={frameRateMatch} onChange={(on) => { setFrameRateMatch(on); lsSet('easyplay.frameRateMatch', on ? '1' : '0'); }} label="Match display frame rate (23.976fps seamless output on Android TV / Fire TV)" />
      )}
      <ToggleRow
        checked={settings.swipeControls !== false}
        onChange={(on) => { lsSet('easyplay.swipeControls', on ? '1' : '0'); void save({ swipeControls: on }); }}
        label="Swipe controls for volume & brightness (left: brightness, right: volume & boost)"
      />
      <ToggleRow
        checked={settings.autoPip !== false}
        onChange={(on) => { lsSet('easyplay.autoPip', on ? '1' : '0'); void save({ autoPip: on }); }}
        label="Picture-in-Picture automatically when leaving the app (on by default)"
      />

      <div id="player-bar-customizer" style={{ marginTop: 16, marginBottom: 14 }}>
        <div className="row-head" style={{ marginBottom: 6 }}>
          <div>
            <h2 className="small" style={{ margin: 0 }}>Player Bar Controls</h2>
            <p className="muted small" style={{ margin: '2px 0 0' }}>
              Pin controls to the bottom player bar, move them left or right, or reset to defaults. Settings (⚙) stays anchored last.
            </p>
          </div>
          <button
            type="button"
            data-nav
            className="chipbtn"
            onClick={() => { updateBarPins(resetPlayerBarPins()); toast('Player bar controls reset to defaults', 'ok'); }}
          >
            Reset to Defaults
          </button>
        </div>
        <div className="player-bar-preview" aria-label="Player bar preview">
          {visibleBarPins.length === 0 && <span className="player-bar-preview-empty">No controls pinned</span>}
          {visibleBarPins.map((id) => (
            <span key={id} className="player-bar-preview-chip">{getPlayerBarControlMeta(id).shortLabel}</span>
          ))}
          <span className="player-bar-preview-chip is-settings">⚙ Settings</span>
        </div>
        {visibleBarPins.map((id, idx) => {
          const meta = getPlayerBarControlMeta(id);
          return (
            <div key={id} className="home-row-item">
              <span className="home-row-item-label">
                <span className="muted small" style={{ marginRight: 8 }}>{idx + 1}.</span>
                {meta.label}
                <span className="muted small" style={{ marginLeft: 8, fontWeight: 400 }}>{meta.desc}</span>
              </span>
              <div className="home-row-item-actions">
                <button
                  type="button"
                  data-nav
                  className="chipbtn"
                  disabled={idx === 0}
                  title={`Move ${meta.shortLabel} left`}
                  aria-label={`Move ${meta.shortLabel} left`}
                  onClick={() => updateBarPins(reorderPlayerBarPin(barPins, id, -1))}
                >
                  ←
                </button>
                <button
                  type="button"
                  data-nav
                  className="chipbtn"
                  disabled={idx === visibleBarPins.length - 1}
                  title={`Move ${meta.shortLabel} right`}
                  aria-label={`Move ${meta.shortLabel} right`}
                  onClick={() => updateBarPins(reorderPlayerBarPin(barPins, id, 1))}
                >
                  →
                </button>
                <button
                  type="button"
                  data-nav
                  className="chipbtn on"
                  aria-pressed={true}
                  onClick={() => updateBarPins(togglePlayerBarPin(barPins, id))}
                >
                  Pinned
                </button>
              </div>
            </div>
          );
        })}
        {unpinnedBarControls.map((meta) => (
          <div key={meta.id} className="home-row-item is-hidden">
            <span className="home-row-item-label">
              {meta.label}
              <span className="muted small" style={{ marginLeft: 8, fontWeight: 400 }}>{meta.desc}</span>
            </span>
            <div className="home-row-item-actions">
              <button
                type="button"
                data-nav
                className="chipbtn"
                aria-pressed={false}
                onClick={() => updateBarPins(togglePlayerBarPin(barPins, meta.id))}
              >
                + Pin
              </button>
            </div>
          </div>
        ))}
      </div>

      <h2 className="small">Subtitle look</h2>
      <div className="sub-preview">
        <span style={{ fontSize: subStyle.size, color: subStyle.color, background: `rgba(0,0,0,${subStyle.background / 100})` }}>
          Subtitles show here
        </span>
      </div>
      <ActionRow wrap>
        <span className="muted small">Size {subStyle.size}px</span>
        <button data-nav className="chipbtn" onClick={() => updateSubStyle({ size: Math.max(14, subStyle.size - 2) })}>−</button>
        <button data-nav className="chipbtn" onClick={() => updateSubStyle({ size: Math.min(48, subStyle.size + 2) })}>+</button>
        <span className="muted small">Position {subStyle.pos}px</span>
        <button data-nav className="chipbtn" onClick={() => updateSubStyle({ pos: Math.max(16, subStyle.pos - 8) })}>−</button>
        <button data-nav className="chipbtn" onClick={() => updateSubStyle({ pos: Math.min(220, subStyle.pos + 8) })}>+</button>
        <span className="muted small">Background {subStyle.background}%</span>
        <button data-nav className="chipbtn" onClick={() => updateSubStyle({ background: Math.max(0, subStyle.background - 10) })}>−</button>
        <button data-nav className="chipbtn" onClick={() => updateSubStyle({ background: Math.min(100, subStyle.background + 10) })}>+</button>
      </ActionRow>
      <ActionRow label="Colour" wrap>
        {SUB_COLOR_CHOICES.map(([hex, label]) => (
          <button key={hex} data-nav className={subStyle.color === hex ? 'chipbtn on' : 'chipbtn'} onClick={() => updateSubStyle({ color: hex })}>
            <span
              aria-hidden="true"
              style={{
                display: 'inline-block',
                width: 12,
                height: 12,
                borderRadius: '50%',
                background: hex,
                border: '1px solid var(--border-strong)',
                flexShrink: 0
              }}
            />
            <span>{label}</span>
          </button>
        ))}
        <button data-nav className="chipbtn" onClick={() => updateSubStyle(null)}>Reset</button>
      </ActionRow>

      <SelectRow
        label="Auto subtitles"
        ariaLabel="Auto subtitles"
        value={String(settings.autoSubsLang ?? (settings.autoSubs ? (String(settings.preferredLanguage ?? '').split(',')[0].trim() || 'en') : ''))}
        onChange={(val) => void save({ autoSubs: Boolean(val), autoSubsLang: val, ...(val ? { preferredLanguage: val } : {}) })}
        options={SUB_LANG_OPTS}
      />
      {([
        ['os', 'opensubtitlesKey', 'OpenSubtitles API key (free at opensubtitles.com)'],
        ['subdl', 'subdlKey', 'SubDL API key (free at subdl.com → Account → API)'],
        ['subsource', 'subsourceKey', 'Subsource API key (free at subsource.net → Account → API)']
      ] as const).map(([key, settingKey, ph]) => (
        <InputRow key={key} value={v(key)} onChange={(val) => setV(key, val)} placeholder={tt(ph)} onSave={() => void save({ [settingKey]: v(key) || undefined })} />
      ))}
      <p className="muted small">TheSubtitleDB is searched by IMDb id without a key. Each key adds its site: OpenSubtitles, SubDL and Subsource are searched together; .zip and .ass files are unpacked and converted on the server.</p>
      <InputRow
        value={v('subAddon')}
        onChange={(val) => setV('subAddon', val)}
        placeholder={tt('Add Stremio subtitle addon (manifest.json or stremio://)')}
        saveLabel="Add sub addon"
        onSave={() => {
          const raw = v('subAddon').trim().replace(/^(?:stremio|nuvio):\/\//i, 'https://');
          if (!raw) return;
          if (subtitleAddons.includes(raw)) { toast('Subtitle addon already added', 'info'); return; }
          const next = [...subtitleAddons, raw].slice(0, 8);
          void save({ subtitleAddons: next, subtitleAddon: next[0] || undefined });
          setV('subAddon', '');
        }}
      />
      {subtitleAddons.length > 0 && (
        <div className="addon-list" style={{ marginBottom: 8 }}>
          {subtitleAddons.map((u) => (
            <div key={u} className="addon-row">
              <span className="grow small">{redactAddonUrl(u)}</span>
              <button data-nav className="chipbtn" onClick={() => {
                const next = subtitleAddons.filter((x) => x !== u);
                void save({ subtitleAddons: next, subtitleAddon: next[0] || undefined });
              }}>✕</button>
            </div>
          ))}
        </div>
      )}
      <p className="muted small">All configured Stremio subtitle addons (up to 8) are searched in parallel by IMDb id.</p>
      <InputRow
        value={v('streamAddon')}
        onChange={(val) => setV('streamAddon', val)}
        placeholder={tt('Stream addon (Stremio manifest.json — Tier-0 instant links)')}
        disabled={streamAddonBusy || !v('streamAddon').trim()}
        saveLabel={streamAddonBusy ? 'Checking…' : 'Add addon'}
        onSave={() => void (async () => {
          const raw = v('streamAddon').trim();
          if (!raw) return;
          setStreamAddonBusy(true);
          try {
            const res = await api.streamAddons.probe(raw);
            if (!res.ok || !res.root) { toast(res.error || 'Could not reach stream addon', 'error'); return; }
            if (streamAddons.includes(res.root)) { toast('That stream addon is already added', 'info'); return; }
            await save({ streamAddons: [...streamAddons, res.root] });
            setV('streamAddon', '');
            toast(`Added ${res.name || 'stream addon'}`, 'ok');
          } catch (err) {
            toast((err as Error).message, 'error');
          } finally {
            if (aliveRef.current) setStreamAddonBusy(false);
          }
        })()}
      />
      <StreamAddonPriorityList
        streamAddons={streamAddons}
        addonProbes={addonProbes}
        probeStreamAddonHealth={probeStreamAddonHealth}
        moveStreamAddon={moveStreamAddon}
        onRemove={(u) => void save({ streamAddons: streamAddons.filter((x) => x !== u) })}
      />
      <p className="muted small">Stremio stream addons are queried at t = 0ms before scraping sites — direct HTTP/HLS/MP4 streams start in ~200ms with zero browser launch. Use ↑ / ↓ to control priority.</p>
      <InputRow
        value={v('catAddon')}
        onChange={(val) => setV('catAddon', val)}
        placeholder={tt('Stremio Catalog addon (manifest.json — adds custom rows on Home)')}
        disabled={catAddonBusy || !v('catAddon').trim()}
        saveLabel={catAddonBusy ? 'Probing…' : 'Add catalog'}
        onSave={() => void (async () => {
          const raw = v('catAddon').trim();
          if (!raw) return;
          setCatAddonBusy(true);
          try {
            const res = await api.addons.probeCatalog(raw);
            if (!res.ok || !res.root) { toast(res.error || 'Could not reach catalog addon', 'error'); return; }
            if (catalogAddons.some((a) => a.url === res.root)) { toast('That catalog addon is already added', 'info'); return; }
            await save({ catalogAddons: [...catalogAddons, { url: res.root, name: res.name || 'Catalog Addon', enabled: true }] });
            setV('catAddon', '');
            toast(`Added ${res.name || 'catalog addon'} (${res.catalogs?.length ?? 0} home rows)`, 'ok');
          } catch (err) {
            toast((err as Error).message, 'error');
          } finally {
            if (aliveRef.current) setCatAddonBusy(false);
          }
        })()}
      />
      {catalogAddons.length > 0 && (
        <div className="addon-list" style={{ marginBottom: 8 }}>
          {catalogAddons.map((a) => (
            <div key={a.url} className="addon-row">
              <span className="grow small"><b>{a.name}</b> <span className="muted">({a.url.replace(/^https?:\/\//i, '').replace(/\/.*$/, '')})</span></span>
              <button
                data-nav
                className={`chipbtn ${a.enabled ? 'on' : ''}`}
                onClick={() => void save({ catalogAddons: catalogAddons.map((x) => (x.url === a.url ? { ...x, enabled: !x.enabled } : x)) })}
              >
                {a.enabled ? 'Enabled' : 'Paused'}
              </button>
              <button
                data-nav
                className="chipbtn"
                title={`Remove ${a.name}`}
                onClick={() => void save({ catalogAddons: catalogAddons.filter((x) => x.url !== a.url) })}
              >
                ✕
              </button>
            </div>
          ))}
        </div>
      )}
      <InputRow value={v('omdb')} onChange={(val) => setV('omdb', val)} placeholder={tt('OMDb API key (free at omdbapi.com) — Rotten Tomatoes and Metascore')} onSave={() => void save({ omdbKey: v('omdb').trim() || undefined })} />
      <p className="muted small">With an OMDb key a title page also shows the Rotten Tomatoes score and the Metascore, and fills the age rating in when the catalog has none.</p>
      <InputRow value={v('lang')} onChange={(val) => setV('lang', val)} placeholder={tt('Preferred subtitle language(s), e.g. en,es')} onSave={() => void save({ preferredLanguage: v('lang') || undefined })} />
    </SettingsRow>
  );
}

export function SettingsTrackingSection({
  open, onToggle, settings, v, setV, save, busy, setBusy, aliveRef, load, reloadTick
}: {
  open: boolean;
  onToggle: () => void;
  settings: Record<string, unknown>;
  v: (k: string) => string;
  setV: (k: string, val: string) => void;
  save: (patch: Record<string, unknown>) => Promise<void>;
  busy: string;
  setBusy: (k: string) => void;
  aliveRef: { current: boolean };
  load: () => void;
  reloadTick: number;
}): JSX.Element {
  const [traktStatus, setTraktStatus] = useState<TrackingStatus | null>(null);
  const [pairings, setPairings] = useState<Record<'trakt' | 'pp' | 'simkl', PairCode | null>>({ trakt: null, pp: null, simkl: null });
  const [trackingSyncMsg, setTrackingSyncMsg] = useState('');
  const [mdbListsAvail, setMdbListsAvail] = useState<Array<{ id: string; name: string; items?: number }>>([]);
  const pollsRef = useRef<Record<string, number>>({});

  const clearPoll = (k: string): void => {
    if (pollsRef.current[k]) {
      window.clearInterval(pollsRef.current[k]);
      pollsRef.current[k] = 0;
    }
  };

  useEffect(() => {
    void api.tracking.status().then((st) => { if (aliveRef.current) setTraktStatus(st); }).catch(() => undefined);
  }, [aliveRef, reloadTick]);

  useEffect(() => () => {
    for (const k of Object.keys(pollsRef.current)) clearPoll(k);
  }, []);

  const startTrackingPair = async (
    key: 'trakt' | 'pp' | 'simkl',
    name: string,
    startFn: () => Promise<PairCode>,
    pollFn: () => Promise<{ result: string }>,
    intervalMs: number,
    okMsg: string
  ): Promise<void> => {
    clearPoll(key);
    try {
      const code = await startFn();
      if (!aliveRef.current) return;
      setPairings((p) => ({ ...p, [key]: code }));
      toast(`Go to ${code.page} and enter ${code.user}`, 'info');
      pollsRef.current[key] = window.setInterval(async () => {
        if (!aliveRef.current) { clearPoll(key); return; }
        try {
          const r = await pollFn();
          if (!aliveRef.current) return;
          if (r.result === 'ok') {
            clearPoll(key);
            setPairings((p) => ({ ...p, [key]: null }));
            const nextStatus = await api.tracking.status();
            if (aliveRef.current) setTraktStatus(nextStatus);
            toast(tt(okMsg), 'ok');
          } else if (r.result === 'expired' || r.result === 'error' || r.result === 'nokey') {
            clearPoll(key);
            setPairings((p) => ({ ...p, [key]: null }));
            toast(`${name} pairing ${r.result}`, 'error');
          }
        } catch {
          clearPoll(key);
        }
      }, intervalMs);
    } catch (err) {
      if (aliveRef.current) toast((err as Error).message, 'error');
    }
  };

  const connectSimkl = async (): Promise<void> => {
    if (!traktStatus?.simkl?.hasKey) {
      try {
        const st = await api.tracking.simklKey(v('simklId').trim());
        if (!aliveRef.current) return;
        setTraktStatus((cur) => (cur ? { ...cur, simkl: st } : cur));
        if (!v('simklId').trim()) { toast(tt('Paste your Simkl client id first (simkl.com/settings/developer)'), 'error'); return; }
      } catch (err) {
        if (aliveRef.current) toast((err as Error).message, 'error');
        return;
      }
    }
    await startTrackingPair('simkl', 'Simkl', api.tracking.simklStart, api.tracking.simklPoll, 5000, 'Simkl connected — a watch past 80 % is marked there');
  };

  const disconnectTracker = (fn: () => Promise<unknown>, patch: Partial<TrackingStatus>, label: string): void => {
    void fn()
      .then(() => { setTraktStatus((cur) => (cur ? { ...cur, ...patch } : cur)); toast(tt(`${label} disconnected`), 'info'); })
      .catch((err) => toast((err as Error).message, 'error'));
  };

  const pinnedMdbLists = Array.isArray(settings.mdblistLists) ? (settings.mdblistLists as Array<{ id: string; name: string }>) : [];
  const trackedLabels = traktStatus
    ? [traktStatus.trakt && 'Trakt', traktStatus.anilist && 'AniList', traktStatus.mal && 'MAL', traktStatus.punchplay && 'PunchPlay', traktStatus.simkl?.connected && 'Simkl'].filter(Boolean).join(', ')
    : '';

  return (
    <SettingsRow icon={<IconTrophy />} label={t('settings.tracking')} desc="Bidirectional Trakt & Simkl sync, MDBList ratings & lists, AniList, MAL" value={trackedLabels || (v('mdblistKey') ? 'MDBList' : '')} open={open} onToggle={onToggle}>
      <ActionRow wrap>
        <button
          data-nav
          className="primary"
          disabled={busy === 'trackSync'}
          onClick={() => void (async () => {
            setBusy('trackSync');
            setTrackingSyncMsg('');
            try {
              const res = await api.tracking.sync();
              if (!aliveRef.current) return;
              if (res.providers.length) {
                const msg = `Synced ${res.providers.join(' + ')}: +${res.importedWatched} watched · +${res.importedWatchlist} watchlist`;
                setTrackingSyncMsg(msg);
                toast(msg, 'ok');
              } else if (res.errors.length) {
                setTrackingSyncMsg(res.errors.join('; '));
                toast(res.errors[0], 'error');
              } else {
                setTrackingSyncMsg('Connect Trakt or Simkl below first to pull watched history & watchlist.');
                toast('Connect Trakt or Simkl first', 'info');
              }
            } catch (err) {
              if (aliveRef.current) toast((err as Error).message, 'error');
            } finally {
              if (aliveRef.current) setBusy('');
            }
          })()}
        >
          {busy === 'trackSync' ? 'Syncing…' : '↻ Sync Now (Trakt & Simkl)'}
        </button>
        <button data-nav onClick={() => navigate('/calendar')}>📅 Episode Calendar</button>
      </ActionRow>
      {trackingSyncMsg && <p className="small" style={{ marginTop: 4 }}>{trackingSyncMsg}</p>}
      <p className="muted small">Create a free app at trakt.tv/oauth/applications and paste its client id + secret. AniList: copy the token from anilist.co settings → API → Client (implicit grant). MAL: token from your own registered app.</p>
      <ActionRow>
        <input data-nav="native" placeholder={tt('Trakt client id')} value={v('traktId')} onChange={(e) => setV('traktId', e.target.value)} />
        <input data-nav="native" type="password" placeholder={tt('Trakt client secret')} value={v('traktSecret')} onChange={(e) => setV('traktSecret', e.target.value)} />
        {traktStatus?.trakt ? (
          <button data-nav onClick={() => disconnectTracker(api.tracking.traktDisconnect, { trakt: false }, 'Trakt')}>Disconnect</button>
        ) : (
          <button data-nav disabled={Boolean(pairings.trakt)} onClick={() => void startTrackingPair('trakt', 'Trakt', () => api.tracking.traktStart(v('traktId').trim(), v('traktSecret').trim()), api.tracking.traktPoll, 6000, 'Trakt connected — what you watch is scrobbled (80 % = watched)')}>
            {pairings.trakt ? 'Pairing…' : 'Connect'}
          </button>
        )}
      </ActionRow>
      <PairCodeHint pair={pairings.trakt} />

      <InputRow
        value={v('anilistId')}
        onChange={(val) => setV('anilistId', val)}
        placeholder={tt('AniList client id (anilist.co → Settings → Developer)')}
        saveLabel="Connect AniList"
        onSave={() => {
          const id = v('anilistId').trim();
          if (!id) { toast(tt('Paste your AniList app client id first'), 'error'); return; }
          void save({ anilistClientId: id }).then(() => {
            openSafeExternalUrl(`https://anilist.co/api/v2/oauth/authorize?client_id=${encodeURIComponent(id)}&response_type=token`);
            const base = serverBase();
            toast(
              base
                ? `Authorise it, and register ${base}/auth/anilist as the redirect URI in your AniList app`
                : 'Authorise it and paste the returned AniList access token below',
              'info'
            );
          });
        }}
        extra={traktStatus?.anilist && <button data-nav onClick={() => disconnectTracker(api.tracking.anilistDisconnect, { anilist: false }, 'AniList')}>Disconnect AniList</button>}
      />
      <InputRow
        value={v('malId')}
        onChange={(val) => setV('malId', val)}
        placeholder={tt('MyAnimeList client id (myanimelist.net/apiconfig)')}
        saveLabel="Connect MAL"
        onSave={() => {
          const id = v('malId').trim();
          if (!id) { toast(tt('Paste your MAL app client id first'), 'error'); return; }
          const base = serverBase();
          if (isStandaloneMode() || !base) {
            toast(tt('MAL OAuth redirect requires a connected easyPLAY host server — or paste your MAL access token below'), 'info');
            return;
          }
          void save({ malClientId: id }).then(() => {
            openSafeExternalUrl(`${base}/auth/mal`);
            toast(tt('Authorise it, then close that tab — the token comes back by itself'), 'info');
          });
        }}
        extra={traktStatus?.mal && <button data-nav onClick={() => disconnectTracker(api.tracking.malDisconnect, { mal: false }, 'MAL')}>Disconnect MAL</button>}
      />
      <ActionRow>
        <input data-nav="native" placeholder={tt('AniList access token (or use Connect above)')} value={v('aniToken')} onChange={(e) => setV('aniToken', e.target.value)} />
        <button data-nav onClick={() => {
          const tok = v('aniToken').trim();
          if (!tok) { toast(tt('Paste an AniList access token first'), 'error'); return; }
          void api.tracking.anilistToken(tok).then(() => { setV('aniToken', ''); load(); toast(tt('AniList saved'), 'ok'); }).catch((err) => toast((err as Error).message, 'error'));
        }}>{t('common.save')}</button>
        <input data-nav="native" placeholder={tt('MyAnimeList access token (or use Connect above)')} value={v('malToken')} onChange={(e) => setV('malToken', e.target.value)} />
        <button data-nav onClick={() => {
          const tok = v('malToken').trim();
          if (!tok) { toast(tt('Paste a MyAnimeList access token first'), 'error'); return; }
          void api.tracking.malToken(tok).then(() => { setV('malToken', ''); load(); toast(tt('MAL saved'), 'ok'); }).catch((err) => toast((err as Error).message, 'error'));
        }}>{t('common.save')}</button>
      </ActionRow>

      <h2 className="small">PunchPlay</h2>
      <p className="muted small">Connects with a code at punchplay.tv/link — no keys needed. Sends start/pause/stop; 80 % watched.</p>
      <ActionRow>
        {traktStatus?.punchplay && !pairings.pp ? (
          <button data-nav onClick={() => disconnectTracker(api.tracking.punchplayDisconnect, { punchplay: false }, 'PunchPlay')}>Disconnect</button>
        ) : (
          <button data-nav disabled={Boolean(pairings.pp)} onClick={() => void startTrackingPair('pp', 'PunchPlay', api.tracking.punchplayStart, api.tracking.punchplayPoll, 6000, 'PunchPlay connected — playback events sync automatically')}>
            {pairings.pp ? 'Pairing…' : 'Connect PunchPlay'}
          </button>
        )}
      </ActionRow>
      <PairCodeHint pair={pairings.pp} />

      <h2 className="small">Simkl</h2>
      <p className="muted small">Simkl needs an app of your own: make one at <b>simkl.com/settings/developer</b> and paste its client id below. Then Connect gives a code for simkl.com/pin. A watch past 80 % is marked there.</p>
      <ActionRow>
        <input
          data-nav="native"
          placeholder={tt('Simkl client id')}
          value={v('simklId')}
          onChange={(e) => setV('simklId', e.target.value)}
          onBlur={() => { if (v('simklId').trim()) void api.tracking.simklKey(v('simklId').trim()).then((st) => setTraktStatus((cur) => (cur ? { ...cur, simkl: st } : cur))).catch(() => undefined); }}
        />
        {traktStatus?.simkl?.connected ? (
          <button data-nav onClick={() => void api.tracking.simklDisconnect().then((st) => { if (aliveRef.current && st) setTraktStatus((cur) => (cur ? { ...cur, simkl: st } : cur)); toast(tt('Simkl disconnected'), 'info'); }).catch(() => undefined)}>
            Disconnect
          </button>
        ) : (
          <button data-nav disabled={Boolean(pairings.simkl)} onClick={() => void connectSimkl()}>
            {pairings.simkl ? 'Pairing…' : 'Connect Simkl'}
          </button>
        )}
      </ActionRow>
      <PairCodeHint pair={pairings.simkl} />

      <h2 className="small">MDBList (Multi-Source Ratings &amp; Custom Lists)</h2>
      <p className="muted small">Paste your free API key from <b>mdblist.com/preferences</b> to display IMDb, Rotten Tomatoes, Popcornmeter, Metacritic, Trakt, Letterboxd, and MAL ratings on every title page, and pin custom MDBList lists onto Home.</p>
      <InputRow
        value={v('mdblistKey')}
        onChange={(val) => setV('mdblistKey', val)}
        placeholder={tt('MDBList API key')}
        onSave={() => void save({ mdblistKey: v('mdblistKey').trim() || undefined })}
        extra={
          <button
            data-nav
            disabled={busy === 'mdbLists' || !v('mdblistKey').trim()}
            onClick={() => void (async () => {
              setBusy('mdbLists');
              try {
                await save({ mdblistKey: v('mdblistKey').trim() });
                const lists = await api.mdblist.lists();
                if (aliveRef.current) {
                  setMdbListsAvail(lists);
                  toast(lists.length ? `Loaded ${lists.length} MDBList lists` : 'No custom lists found on this MDBList account', lists.length ? 'ok' : 'info');
                }
              } catch (err) {
                if (aliveRef.current) toast((err as Error).message, 'error');
              } finally {
                if (aliveRef.current) setBusy('');
              }
            })()}
          >
            {busy === 'mdbLists' ? 'Loading…' : 'Load my lists'}
          </button>
        }
      />
      {mdbListsAvail.length > 0 && (
        <ActionRow wrap>
          {mdbListsAvail.map((l) => {
            const pinned = pinnedMdbLists.some((p) => p.id === l.id);
            return (
              <button
                key={l.id}
                data-nav
                className={`chipbtn ${pinned ? 'on' : ''}`}
                onClick={() => {
                  const next = pinned ? pinnedMdbLists.filter((p) => p.id !== l.id) : [...pinnedMdbLists, { id: l.id, name: l.name }];
                  void save({ mdblistLists: next });
                }}
              >
                {pinned ? '✓ ' : '+ '}{l.name}{l.items ? ` (${l.items})` : ''}
              </button>
            );
          })}
        </ActionRow>
      )}
      {pinnedMdbLists.length > 0 && (
        <p className="muted small">Pinned on Home: {pinnedMdbLists.map((l) => l.name).join(', ')}</p>
      )}
      <p className="muted small">AniList and MyAnimeList use a token from your own app registration; paste it above. Trakt and Simkl pair with a device code and support bidirectional Sync Now.</p>
    </SettingsRow>
  );
}

export function SettingsAboutUpdatesSection({
  open, setOpen, tgl, busy, setBusy, aliveRef, load, health, reloadTick
}: {
  open: string;
  setOpen: (k: string) => void;
  tgl: (k: string) => string;
  busy: string;
  setBusy: (k: string) => void;
  aliveRef: { current: boolean };
  load: () => void;
  health: HealthInfo | null;
  reloadTick: number;
}): JSX.Element {
  const storeUpdate = useStoreSelector(ui, (s) => s.updateNotice);
  const [update, setUpdate] = useState<UpdateCheckResult | null>(() => storeUpdate);
  const [pwaInstallable, setPwaInstallable] = useState<boolean>(canInstallPwa);

  useEffect(() => onPwaInstallChange(setPwaInstallable), []);

  useEffect(() => {
    if (!storeUpdate) return;
    setUpdate((prev) => mergeUpdateNotices(prev, storeUpdate, APP_VERSION) ?? storeUpdate);
  }, [storeUpdate]);

  useEffect(() => {
    void api.update.check()
      .then((u) => {
        const prev = ui.get().updateNotice;
        const merged = mergeUpdateNotices(prev, u, APP_VERSION) ?? normalizeUpdateNotice(u, APP_VERSION) ?? u;
        if (merged.available || merged.downloaded) ui.set({ updateNotice: merged });
        else if (prev && !prev.downloaded) ui.set({ updateNotice: null });
        if (aliveRef.current) setUpdate(merged);
      })
      .catch(() => undefined);
  }, [aliveRef, reloadTick]);

  /** Android shells own the real updater; poll its status until the check settles. */
  const checkUpdates = async (): Promise<void> => {
    if (!TV_CLASSIC) {
      const nat = nativeAndroidBridge();
      if (nat?.checkForUpdate && nat?.getUpdateStatus) {
        nat.checkForUpdate();
        for (let i = 0; i < 20; i++) {
          await new Promise((r) => window.setTimeout(r, 750));
          if (!aliveRef.current) return;
          try {
            const st = JSON.parse(nat.getUpdateStatus()) as {
              current?: string; latest?: string; available?: boolean; error?: string;
              releaseUrl?: string; checking?: boolean; downloaded?: boolean; downloadedVersion?: string;
              downloadPercent?: number;
            };
            const rawNotice: Partial<UpdateCheckResult> = {
              current: st.current ?? '',
              latest: st.latest || undefined,
              available: Boolean(st.available || st.downloaded),
              url: st.releaseUrl,
              error: st.error || undefined,
              downloaded: Boolean(st.downloaded),
              downloadedVersion: st.downloadedVersion,
              ...(typeof st.downloadPercent === 'number' ? { downloadPercent: st.downloadPercent } : {})
            };
            const prev = ui.get().updateNotice;
            const norm = mergeUpdateNotices(prev, rawNotice, APP_VERSION) ?? normalizeUpdateNotice(rawNotice, APP_VERSION);
            if (norm) {
              setUpdate(norm);
              if (norm.available || norm.downloaded) {
                clearDismissedUpdate();
                ui.set({ updateNotice: norm });
              } else if (!st.checking) {
                ui.set({ updateNotice: null });
              }
            }
            if (!st.checking) return;
          } catch { return; }
        }
        return;
      }
    }
    const u = await api.update.check(true);
    const prev = ui.get().updateNotice;
    const merged = mergeUpdateNotices(prev, u, APP_VERSION) ?? normalizeUpdateNotice(u, APP_VERSION) ?? u;
    if (merged.available || merged.downloaded) {
      clearDismissedUpdate();
      ui.set({ updateNotice: merged });
      if (aliveRef.current) setUpdate(merged);
    } else {
      ui.set({ updateNotice: null });
      if (aliveRef.current) setUpdate(merged);
    }
  };

  const updatePct = typeof update?.downloadPercent === 'number' && update.downloadPercent > 0 && update.downloadPercent < 100
    ? update.downloadPercent
    : null;

  return (
    <>
      <SettingsRow
        icon={<IconRefresh />}
        label={t('settings.updates')}
        desc={t('desc.updates')}
        value={update
          ? (update.downloaded
            ? `${update.latest ?? update.downloadedVersion ?? update.current} ready`
            : updatePct !== null
              ? `Downloading ${updatePct}%`
              : (update.available ? `${update.latest} available` : `v${update.current}`))
          : 'checking…'}
        open={open === 'updates'}
        onToggle={() => setOpen(tgl('updates'))}
      >
        <p className="muted small">
          {update?.error
            ? update.error
            : update?.downloaded
              ? `easyPLAY ${update.latest ?? update.downloadedVersion ?? ''} is downloaded and ready to install.`
              : updatePct !== null
                ? `Downloading easyPLAY ${update?.latest ?? ''} (${updatePct}%)…`
                : update?.available
                  ? `easyPLAY ${update.latest} is available (this build is ${update.current}).`
                  : `easyPLAY ${update?.current ?? ''} is the latest.`}
        </p>
        <ActionRow>
          <button data-nav disabled={busy === 'update'} onClick={() => {
            setBusy('update');
            void checkUpdates().catch((err) => toast((err as Error).message, 'error'))
              .finally(() => { if (aliveRef.current) setBusy(''); });
          }}>
            {busy === 'update' ? 'Checking…' : 'Check for updates'}
          </button>
          {!TV_CLASSIC && nativeAndroidBridge()?.installUpdate && update?.available && (
            <button data-nav className="primary" disabled={busy === 'installing'} onClick={() => {
              setBusy('installing');
              const ok = nativeAndroidBridge()?.installUpdate?.() ?? false;
              if (!ok) toast('No downloaded update yet — run Check for updates first', 'error');
              setBusy('');
            }}>
              Install update
            </button>
          )}
          {isDesktop() && desktopBridge()?.updateInstall && (
            <button data-nav className="primary" disabled={!update?.available || busy === 'installing'} onClick={() => {
              const bridge = desktopBridge();
              if (!bridge) return;
              setBusy('installing');
              void bridge.updateInstall()
                .then((r) => toast(r.ok ? tt('Downloading the update — easyPLAY restarts when it is ready') : (r.reason ?? 'Could not install the update'), r.ok ? 'ok' : 'error'))
                .catch((err) => toast((err as Error).message, 'error')).finally(() => { if (aliveRef.current) setBusy(''); });
            }}>
              {busy === 'installing'
                ? 'Downloading…'
                : update?.downloaded
                  ? 'Restart & install'
                  : updatePct !== null
                    ? `Downloading ${updatePct}%`
                    : 'Download & install'}
            </button>
          )}
          {pwaInstallable && !isDesktop() && (
            <button data-nav className="primary" onClick={() => void promptInstallPwa().then((ok) => { if (ok) toast('easyPLAY installed!', 'ok'); })}>
              Install easyPLAY app
            </button>
          )}
          {update?.url && <button data-nav onClick={() => { if (!openSafeExternalUrl(update.url)) toast('Invalid release URL', 'error'); }}>Open the release page</button>}
        </ActionRow>
        <p className="muted small">The installed desktop app updates itself from GitHub releases; a browser or TV client only links to the release.</p>
      </SettingsRow>

      {!IS_BYO_SOURCES && (
        <SettingsRow icon={<IconGlobe />} label="Sites" desc="Add a site, or pull the latest list from your indexes" open={open === 'sites'} onToggle={() => setOpen(tgl('sites'))}>
          <ActionRow>
            <button data-nav onClick={() => navigate('/sites')}>Add or manage sites</button>
            <button data-nav onClick={() => void api.sources.import('shared').then((r) => toast(`${r.imported} sources updated`, 'ok')).catch((err) => toast((err as Error).message, 'error'))}>
              Refresh sources
            </button>
            <button data-nav onClick={() => void api.typedSources.importIndex().then((r) => { toast(`${r.imported} sources added from the index`, 'ok'); load(); }).catch((err) => toast((err as Error).message, 'error'))}>
              Import the index
            </button>
          </ActionRow>
          <p className="muted small">The list is downloaded from your indexes every 12 hours; this pulls it now.</p>
        </SettingsRow>
      )}

      <SettingsRow icon={<IconGlobe />} label={t('settings.about')} desc={`${isStandaloneMode() ? 'Standalone' : `Server ${serverBase()}`} · v${health?.version ?? ''}`} open={open === 'about'} onToggle={() => setOpen(tgl('about'))}>
        <p className="muted small" style={{ marginTop: 0 }}>
          {IS_BYO_SOURCES
            ? 'easyPLAY — your own streams, playlists, and addons on every screen. Free, no ads, no account. MIT licensed. Ships with no content and no sources: you bring both.'
            : t('about.body')}
        </p>
        <ActionRow>
          <button data-nav className="chipbtn" onClick={() => { if (!openSafeExternalUrl('https://buymeacoffee.com/mjyoke1111')) toast('Invalid link', 'error'); }}>
            ☕ Buy Me a Coffee
          </button>
        </ActionRow>
      </SettingsRow>
    </>
  );
}
