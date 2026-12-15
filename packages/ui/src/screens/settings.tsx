import { Suspense, lazy, useEffect, useMemo, useRef, useState } from 'react';
import {
  api, nativeAndroidBridge, serverBase, setServerBase, isStandaloneMode, isPackagedClient, type NativeAndroidBridge,
  getRecentServers, canInstallPwa, onPwaInstallChange, promptInstallPwa, isDesktop, desktopBridge,
  setStoredPin, testServerConnection, getPlatformInfo, copyText, clientIdentity, discoverLanServers,
  readLocalSyncSnapshot, applyLocalSyncSnapshot,
  type HealthInfo, type HostTelemetry, type DiscoveredServer, type PairStartResult, type ProfilesState
} from '../api';
import { getTvOverscan, setTvOverscan } from '../nav';
import { toast, navigate } from '../store';
import { WarpSection } from './warp-section';
/** Classic Smart TV bundles (`file://`) have no native updater: keep it out of their bundle. */
const TV_CLASSIC = typeof __TV_CLASSIC__ !== 'undefined' && __TV_CLASSIC__;

const PerfPanel = lazy(() => import('./perf').then((m) => ({ default: m.PerfPanel })));
import { THEMES, ACCENTS, applyThemeState, useTheme, SUB_STYLE_KEY, SUB_STYLE_DEFAULT, SUB_COLOR_CHOICES, loadSubStyle, type SubStyle } from '../theme';
import {
  defaultAutoPlayProfile, defaultHomeRows, normalizeHomeRows, qrSvg,
  type AutoPlayProfile, type HomeRowConfig, type NuvioPluginConfig, type SourceIndex
} from '@easyplay/core';
import { LANGS, setLang as setUiLang, t, useLang, tt } from '../i18n';
import {
  IconFolder, IconHouseUser, IconShield, IconIptv, IconPlay, IconDownload, IconGlobe,
  IconHeart, IconTrash, IconTrophy, IconRefresh, IconSparkles, IconPalette, IconCheck
} from '../icons';
import {
  ActionRow, ChipBar, IS_BYO_SOURCES, InputRow, SecretRow, SelectRow, ToggleRow, lsGet, lsJson, lsSet, lsSetJson, openSafeExternalUrl
} from './shared';
import { redactAddonUrl } from '../ux-helpers';

const COUNTRIES = ['IN', 'US', 'GB', 'CA', 'AU', 'DE', 'FR', 'ES', 'IT', 'BR', 'MX', 'JP', 'KR', 'RU', 'TR', 'AE', 'SA', 'NL', 'PL', 'SE', 'PK', 'BD', 'PH', 'ID', 'TH', 'VN'];
const LAN_PRESETS = ['192.168.1.', '192.168.0.', '10.0.0.'];
const SETTINGS_SECTIONS = new Set([
  'sources', 'appearance', 'country', 'lang', 'browser', 'siteRules', 'warp',
  'connection', 'aio', 'data', 'iptv', 'player', 'tracking', 'downloads', 'diagnostics', 'updates', 'sites', 'about'
]);
const CURSOR_LOOK_CHIPS: ReadonlyArray<readonly [number, string]> = [[0, 'Dot'], [1, 'Ring'], [2, 'Crosshair'], [3, 'Arrow'], [4, 'Finger'], [5, 'Cat'], [6, 'Rocket'], [11, 'Star']];
const CURSOR_SIZE_CHIPS: ReadonlyArray<readonly [number, string]> = [[26, '26px'], [34, '34px'], [42, '42px'], [50, '50px']];
const QUALITY_CHIPS: ReadonlyArray<readonly [number, string]> = [[0, 'Auto'], [720, '720p'], [1080, '1080p'], [1440, '1440p'], [2160, '4K']];
const PROFILE_RES_CHIPS: ReadonlyArray<readonly [2160 | 1080 | 720 | 480, string]> = [[2160, '4K'], [1080, '1080p'], [720, '720p'], [480, '480p']];
const PROFILE_SIZE_CHIPS: ReadonlyArray<readonly [number, string]> = [[0, 'No limit'], [5, '5 GB'], [15, '15 GB'], [30, '30 GB'], [60, '60 GB']];
const BOOST_CHIPS: ReadonlyArray<readonly [number, string]> = [[100, '100%'], [150, '150%'], [200, '200%'], [250, '250%'], [300, '300%']];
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

type TrackingStatus = { trakt: boolean; anilist: boolean; mal: boolean; punchplay?: boolean; simkl?: { connected: boolean; hasKey: boolean } };
type PairCode = { user: string; page: string };

function initialSettingsSection(): string {
  try {
    const q = new URLSearchParams(window.location.hash.split('?')[1] ?? '').get('open') ?? '';
    if (q === 'homerows' || q === 'home') return 'appearance';
    if (q && SETTINGS_SECTIONS.has(q)) return q;
  } catch (_err) { /* ignore */ }
  return 'sources';
}

function Row({ icon, label, desc, value, open, onToggle, children }: {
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

export function Settings(): JSX.Element {
  const langUi = useLang();
  const activeTheme = useTheme();
  const [health, setHealth] = useState<HealthInfo | null>(null);
  const [settings, setSettings] = useState<Record<string, unknown>>({});
  const [sources, setSources] = useState<Array<{ id: string; name: string; url: string; type?: string }>>([]);
  const [indexes, setIndexes] = useState<SourceIndex[]>([]);
  const [traktStatus, setTraktStatus] = useState<TrackingStatus | null>(null);
  const [vals, setVals] = useState<Record<string, string>>(() => ({ server: serverBase() }));
  const [open, setOpen] = useState<string>(initialSettingsSection);
  const [country, setCountryState] = useState(() => lsGet('easyplay.country'));
  const [pairings, setPairings] = useState<Record<'trakt' | 'pp' | 'simkl', PairCode | null>>({ trakt: null, pp: null, simkl: null });
  const [indexError, setIndexError] = useState('');
  const [aioError, setAioError] = useState('');
  const [busy, setBusy] = useState('');
  const [streamAddonBusy, setStreamAddonBusy] = useState(false);
  const [addonProbes, setAddonProbes] = useState<Record<string, { ok?: boolean; name?: string; ms?: number; err?: string; busy?: boolean }>>({});
  const [catAddonBusy, setCatAddonBusy] = useState(false);
  const [trackingSyncMsg, setTrackingSyncMsg] = useState('');
  const [mdbListsAvail, setMdbListsAvail] = useState<Array<{ id: string; name: string; items?: number }>>([]);
  const [profilesState, setProfilesState] = useState<ProfilesState | null>(null);
  const [warpLog, setWarpLog] = useState('');
  const [subStyle, setSubStyle] = useState<SubStyle>(loadSubStyle);
  const [update, setUpdate] = useState<{ current: string; latest?: string; url?: string; available: boolean; error?: string } | null>(null);
  const [raceStats, setRaceStats] = useState<Record<string, HostTelemetry>>({});
  const [connTest, setConnTest] = useState<{ ok: boolean; text: string } | null>(null);
  const [recentServers, setRecentServers] = useState<string[]>(getRecentServers);
  const [pwaInstallable, setPwaInstallable] = useState<boolean>(canInstallPwa);
  const [lanServers, setLanServers] = useState<DiscoveredServer[]>([]);
  const [lanScanned, setLanScanned] = useState(false);
  const [lanScanning, setLanScanning] = useState(false);
  const [tvPair, setTvPair] = useState<(PairStartResult & { targetUrl: string }) | null>(null);
  const [syncStatus, setSyncStatus] = useState<{ ok: boolean; text: string } | null>(null);
  const [tvOverscan, setTvOverscanState] = useState<boolean>(getTvOverscan);
  const [lanProxyOn, setLanProxyOn] = useState<boolean>(() => Boolean(nativeAndroidBridge()?.isLanProxyEnabled?.()));

  const serverInputRef = useRef<HTMLInputElement | null>(null);
  const aliveRef = useRef(true);
  const pollsRef = useRef<Record<string, number>>({});

  const v = (k: string): string => vals[k] ?? '';
  const setV = (k: string, val: string): void => setVals((c) => ({ ...c, [k]: val }));
  const b = (key: string): boolean => Boolean(settings[key]);
  const tgl = (k: string): string => (open === k ? '' : k);

  const clearPoll = (k: string): void => {
    if (pollsRef.current[k]) {
      window.clearInterval(pollsRef.current[k]);
      pollsRef.current[k] = 0;
    }
  };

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
            const st = JSON.parse(nat.getUpdateStatus()) as { current?: string; latest?: string; available?: boolean; error?: string; releaseUrl?: string; checking?: boolean };
            setUpdate({ current: st.current ?? '', latest: st.latest || undefined, available: Boolean(st.available), url: st.releaseUrl, error: st.error || undefined });
            if (!st.checking) return;
          } catch { return; }
        }
        return;
      }
    }
    const u = await api.update.check(true);
    if (aliveRef.current) setUpdate(u);
  };

  const updateSubStyle = (patch: Partial<SubStyle> | null): void => {
    setSubStyle((prev) => {
      const next = patch === null ? SUB_STYLE_DEFAULT : { ...prev, ...patch };
      lsSetJson(SUB_STYLE_KEY, next);
      return next;
    });
  };

  const load = (): void => {
    void api.health().then((h) => { if (aliveRef.current) setHealth(h); }).catch(() => undefined);
    void api.sources.list().then((s) => { if (aliveRef.current) setSources(s); }).catch(() => undefined);
    void api.indexes.list().then((idx) => { if (aliveRef.current) setIndexes(idx); }).catch(() => undefined);
    void api.tracking.status().then((st) => { if (aliveRef.current) setTraktStatus(st); }).catch(() => undefined);
    void api.settings.get().then((s) => {
      if (!aliveRef.current) return;
      setSettings(s);
      setVals((c) => ({
        ...c,
        proxy: (s.proxyUrl as string) ?? '', os: (s.opensubtitlesKey as string) ?? '',
        subdl: (s.subdlKey as string) ?? '', subsource: (s.subsourceKey as string) ?? '',
        subAddon: (s.subtitleAddon as string) ?? '', anilistId: (s.anilistClientId as string) ?? '',
        malId: (s.malClientId as string) ?? '', omdb: (s.omdbKey as string) ?? '',
        mdblistKey: (s.mdblistKey as string) ?? '',
        dlFolder: (s.downloadsFolder as string) ?? '', lang: (s.preferredLanguage as string) ?? '',
        warpDns: (s.warpDns as string) ?? '', pin: (s.accessPin as string) ?? '', aio: (s.aioUrl as string) ?? ''
      }));
      setAioError('');
      lsSet('easyplay.maxQuality', String(Number(s.maxQuality ?? 0) || 0));
    }).catch(() => undefined);
    void api.update.check().then((u) => { if (aliveRef.current) setUpdate(u); }).catch(() => undefined);
    void api.site.raceStats().then((st) => { if (aliveRef.current) setRaceStats(st); }).catch(() => undefined);
    void api.profiles.list().then((p) => { if (aliveRef.current) setProfilesState(p); }).catch(() => undefined);
    setRecentServers(getRecentServers());
  };

  useEffect(() => {
    aliveRef.current = true;
    load();
    const unInstall = onPwaInstallChange(setPwaInstallable);
    const scrollHomeRowsIfRequested = (): void => {
      try {
        const q = new URLSearchParams(window.location.hash.split('?')[1] ?? '').get('open') ?? '';
        if (q === 'homerows' || q === 'home') {
          setOpen('appearance');
          window.setTimeout(() => {
            const el = document.getElementById('home-row-customizer');
            if (el) {
              try { el.scrollIntoView({ behavior: 'smooth', block: 'start' }); } catch (_e) { el.scrollIntoView(true); }
            }
          }, 80);
        }
      } catch (_err) { /* ignore */ }
    };
    scrollHomeRowsIfRequested();
    const onHash = (): void => {
      const q = new URLSearchParams(window.location.hash.split('?')[1] ?? '').get('open') ?? '';
      if (q === 'homerows' || q === 'home') {
        scrollHomeRowsIfRequested();
        return;
      }
      if (q && SETTINGS_SECTIONS.has(q)) setOpen(q);
    };
    window.addEventListener('hashchange', onHash);
    return () => {
      aliveRef.current = false;
      unInstall();
      window.removeEventListener('hashchange', onHash);
      for (const k of Object.keys(pollsRef.current)) clearPoll(k);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const save = async (patch: Record<string, unknown>): Promise<void> => {
    try {
      const res = (await api.saveSettings(patch)) as { restartRequired?: boolean };
      if (!aliveRef.current) return;
      setSettings((prev) => ({ ...prev, ...patch }));
      window.dispatchEvent(new CustomEvent('easyplay:settings', { detail: patch }));
      toast(tt('Saved'), 'ok');
      if (res.restartRequired) toast(tt('Proxy change takes effect after restarting the app'), 'info');
    } catch (err) {
      if (aliveRef.current) toast((err as Error).message, 'error');
    }
  };

  const setCountry = (c: string): void => {
    lsSet('easyplay.country', c);
    setCountryState(c);
    toast(c ? `Region: ${c} - movies and series from your country come first on Home` : 'Region cleared', 'ok');
  };

  const importCatalog = async (): Promise<void> => {
    const target = v('indexUrl').trim();
    if (IS_BYO_SOURCES && !target) {
      const msg = 'Enter a valid http(s) index link';
      setIndexError(msg);
      toast(msg, 'error');
      return;
    }
    setBusy('index');
    setIndexError('');
    try {
      const index = await api.indexes.add(target || undefined, !target);
      setV('indexUrl', '');
      setIndexError('');
      toast(index.enabledCount ? `${index.name}: ${index.enabledCount} default sources activated` : `${index.name}: ${index.sources.length} sources offered`, 'ok');
      load();
    } catch (err) {
      const msg = (err as Error).message || 'Could not add index';
      setIndexError(msg);
      toast(msg, 'error');
    } finally {
      if (aliveRef.current) setBusy('');
    }
  };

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

  const cancelTvPair = (): void => { clearPoll('pair'); setTvPair(null); };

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
      pollsRef.current.pair = window.setInterval(() => {
        if (!aliveRef.current) { clearPoll('pair'); return; }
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

  const saveAioUrl = async (): Promise<void> => {
    const typed = v('aio').trim();
    if (!typed) { setAioError(''); await save({ aioUrl: undefined }); return; }
    setBusy('aio');
    setAioError('');
    try {
      const check = await api.catalog.aioValidate(typed);
      if (!check.ok) { setAioError(check.error ?? 'Invalid AIOMetadata manifest'); return; }
      setV('aio', check.cleanUrl);
      await save({ aioUrl: check.cleanUrl });
      toast(`AIOMetadata: ${check.host} (${check.homeCount} home rows)`, 'ok');
    } catch (err) {
      setAioError((err as Error).message);
    } finally {
      if (aliveRef.current) setBusy('');
    }
  };

  const addedUrls = useMemo(() => new Set(sources.map((s) => s.url)), [sources]);
  const siteRulesObj = (settings.siteRules as Record<string, { adblock?: boolean; nativePlayer?: boolean; warp?: boolean }>) ?? {};
  const streamAddons = Array.isArray(settings.streamAddons) ? (settings.streamAddons as string[]) : [];
  const catalogAddons = Array.isArray(settings.catalogAddons) ? (settings.catalogAddons as Array<{ url: string; name: string; enabled: boolean }>) : [];
  const subtitleAddons = useMemo(() => {
    const raw = [
      typeof settings.subtitleAddon === 'string' ? settings.subtitleAddon : '',
      ...(Array.isArray(settings.subtitleAddons) ? (settings.subtitleAddons as string[]) : [])
    ].map((x) => x.trim()).filter(Boolean);
    return [...new Set(raw)];
  }, [settings.subtitleAddon, settings.subtitleAddons]);
  const nuvioPlugins = Array.isArray(settings.nuvioPlugins) ? (settings.nuvioPlugins as NuvioPluginConfig[]) : [];
  const pinnedMdbLists = Array.isArray(settings.mdblistLists) ? (settings.mdblistLists as Array<{ id: string; name: string }>) : [];
  const homeRows = useMemo(
    () => normalizeHomeRows(Array.isArray(settings.homeRows) ? (settings.homeRows as HomeRowConfig[]) : undefined),
    [settings.homeRows]
  );
  const autoPlayProfile = useMemo<AutoPlayProfile>(() => {
    const raw = settings.autoPlayProfile && typeof settings.autoPlayProfile === 'object'
      ? (settings.autoPlayProfile as AutoPlayProfile)
      : {};
    return { ...defaultAutoPlayProfile(), ...raw };
  }, [settings.autoPlayProfile]);

  const saveAutoPlayProfile = (patch: Partial<AutoPlayProfile>): void => {
    const next: AutoPlayProfile = { ...autoPlayProfile, ...patch };
    void save({ autoPlayProfile: next });
  };

  const moveHomeRow = (idx: number, delta: -1 | 1): void => {
    const target = idx + delta;
    if (target < 0 || target >= homeRows.length) return;
    const next = homeRows.slice();
    const tmp = next[idx];
    next[idx] = next[target];
    next[target] = tmp;
    void save({ homeRows: next });
  };

  const toggleHomeRow = (id: string): void => {
    const next = homeRows.map((row) => (row.id === id ? { ...row, enabled: !row.enabled } : row));
    void save({ homeRows: next });
  };

  const resetHomeRows = (): void => {
    void save({ homeRows: defaultHomeRows() });
  };
  const moveStreamAddon = (idx: number, delta: -1 | 1): void => {
    const target = idx + delta;
    if (target < 0 || target >= streamAddons.length) return;
    const next = [...streamAddons];
    const tmp = next[idx];
    next[idx] = next[target];
    next[target] = tmp;
    void save({ streamAddons: next });
  };
  const probeStreamAddonHealth = async (url: string): Promise<void> => {
    setAddonProbes((prev) => ({ ...prev, [url]: { ...prev[url], busy: true } }));
    const t0 = Date.now();
    try {
      const res = await api.streamAddons.probe(url);
      const ms = Math.max(1, Date.now() - t0);
      if (!aliveRef.current) return;
      if (res.ok) {
        setAddonProbes((prev) => ({ ...prev, [url]: { ok: true, name: res.name || undefined, ms, busy: false } }));
        toast(`${res.name || redactAddonUrl(url)} · OK (${ms}ms)`, 'ok');
      } else {
        setAddonProbes((prev) => ({ ...prev, [url]: { ok: false, err: res.error || 'Offline', ms, busy: false } }));
        toast(`${redactAddonUrl(url)}: ${res.error || 'Unreachable'}`, 'error');
      }
    } catch (err) {
      if (!aliveRef.current) return;
      const msg = (err as Error).message || 'Unreachable';
      setAddonProbes((prev) => ({ ...prev, [url]: { ok: false, err: msg, busy: false } }));
      toast(`${redactAddonUrl(url)}: ${msg}`, 'error');
    }
  };
  const typeLabel = (k: string): string => (k === 'playlist' ? 'Channels' : k === 'deeplinks' ? 'Title links' : k === 'events' ? 'Sports events' : 'Sites');

  const clearData = async (what: 'all' | 'favorites' | 'history' | 'continue' | 'mylist' | 'iptv-history' | 'web'): Promise<void> => {
    try {
      const r = await api.data.clear(what);
      toast(`${r.cleared.join(', ')} cleared`, 'ok');
      load();
    } catch (err) {
      toast((err as Error).message, 'error');
    }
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

  const trackedLabels = traktStatus
    ? [traktStatus.trakt && 'Trakt', traktStatus.anilist && 'AniList', traktStatus.mal && 'MAL', traktStatus.punchplay && 'PunchPlay', traktStatus.simkl?.connected && 'Simkl'].filter(Boolean).join(', ')
    : '';

  return (
    <div className="screen">
      <h1>Settings</h1>
      <div className="set-rows">
        <Row icon={<IconFolder />} label={t('settings.sources')} desc={IS_BYO_SOURCES ? 'Stremio addons, Debrid providers, and IPTV playlists' : t('desc.sources')} value={`${sources.length} added`} open={open === 'sources'} onToggle={() => setOpen(tgl('sources'))}>
          {!IS_BYO_SOURCES && !indexes.length && (
            <div className="list-item row-item">
              <div className="grow">
                <div className="card-title">easyPLAY index</div>
                <div className="muted small">Community streaming sites, channel playlists, sports events, and title links from EasyPlay-Feeds</div>
              </div>
              <button className="primary" data-nav disabled={busy === 'index'} onClick={() => void importCatalog()}>
                {busy === 'index' ? 'Adding…' : 'Add this index'}
              </button>
            </div>
          )}
          {IS_BYO_SOURCES && !indexes.length && !sources.length && !streamAddons.length && (
            <div className="list-item row-item">
              <div className="grow">
                <div className="card-title">Bring your own sources</div>
                <div className="muted small">Paste any Stremio / Nuvio HTTP addon, AIOMetadata link, M3U IPTV playlist, or JSON bundle below — or pair with your easyPLAY server in Connection.</div>
              </div>
              <button className="primary" data-nav onClick={() => setOpen('connection')}>Connect server</button>
            </div>
          )}
          <InputRow
            value={v('bundleUrl')}
            onChange={(val) => setV('bundleUrl', val)}
            placeholder="One-click import: Stremio (stremio://, manifest.json), Nuvio (nuvio://, GitHub repo, .js), AIOMetadata, M3U, or bundle"
            saveLabel={busy === 'bundle' ? 'Importing…' : 'Import'}
            disabled={busy === 'bundle' || !v('bundleUrl').trim()}
            primary
            onSave={() => void (async () => {
              const target = v('bundleUrl').trim();
              if (!target) return;
              setBusy('bundle');
              try {
                const res = await api.sources.importBundle(target);
                setV('bundleUrl', '');
                toast(res.summary || 'Imported', 'ok');
                load();
              } catch (err) {
                toast((err as Error).message || 'Could not import URL', 'error');
              } finally {
                if (aliveRef.current) setBusy('');
              }
            })()}
          />
          {streamAddons.length > 0 && (
            <div style={{ marginBottom: 10 }}>
              <div className="muted small" style={{ marginBottom: 6 }}>Active Stremio / Nuvio stream addons ({streamAddons.length}) — top has highest priority</div>
              <div className="addon-list">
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
                      <button data-nav className="chipbtn" title={`Remove ${safeName}`} onClick={() => void save({ streamAddons: streamAddons.filter((x) => x !== u) })}>✕</button>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
          {nuvioPlugins.length > 0 && (
            <div style={{ marginBottom: 10 }}>
              <div className="muted small" style={{ marginBottom: 6 }}>Nuvio JS plugins ({nuvioPlugins.length}) — sandboxed scrapers</div>
              <div className="addon-list">
                {nuvioPlugins.map((p) => (
                  <div key={p.id} style={{ marginBottom: 6 }}>
                    <div className="addon-row">
                      <span className="grow small"><b>{p.name}</b> <span className="muted">({p.scrapers.filter((s) => s.enabled).length}/{p.scrapers.length} scrapers)</span></span>
                      <button data-nav className={`chipbtn ${p.enabled ? 'on' : ''}`} onClick={() => void save({ nuvioPlugins: nuvioPlugins.map((x) => (x.id === p.id ? { ...x, enabled: !x.enabled } : x)) })}>{p.enabled ? 'On' : 'Off'}</button>
                      <button data-nav className="chipbtn" disabled={busy === p.id} title="Refresh repo" onClick={() => void (async () => {
                        setBusy(p.id);
                        try { await api.addons.refreshNuvio(p.id); toast(`Refreshed ${p.name}`, 'ok'); load(); }
                        catch (err) { toast((err as Error).message, 'error'); }
                        finally { if (aliveRef.current) setBusy(''); }
                      })()}>↻</button>
                      <button data-nav className="chipbtn" title={`Remove ${p.name}`} onClick={() => void save({ nuvioPlugins: nuvioPlugins.filter((x) => x.id !== p.id) })}>✕</button>
                    </div>
                    {p.enabled && p.scrapers.length > 1 && (
                      <div className="row wrap" style={{ gap: 6, marginTop: 4, paddingLeft: 8 }}>
                        {p.scrapers.map((sc) => (
                          <button
                            key={sc.url}
                            data-nav
                            className={`chipbtn ${sc.enabled ? 'on' : ''}`}
                            onClick={() => void save({
                              nuvioPlugins: nuvioPlugins.map((x) => (x.id === p.id
                                ? { ...x, scrapers: x.scrapers.map((s) => (s.url === sc.url ? { ...s, enabled: !s.enabled } : s)) }
                                : x))
                            })}
                          >{sc.name}</button>
                        ))}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}
          {indexes.map((index) => (
            <div key={index.id} className="index-card">
              <div className="list-item row-item">
                <div className="grow">
                  <div className="card-title">{index.name}</div>
                  <div className="muted small">
                    {index.sources.length} sources
                    {index.fetchedAt ? ` · refreshed ${new Date(index.fetchedAt).toLocaleString()}` : ''}
                    {index.error ? ` · ${index.error}` : ''}
                  </div>
                </div>
                <button data-nav disabled={busy === index.id} onClick={() => {
                  setBusy(index.id);
                  void api.indexes.refresh(index.id).then((r) => { toast(`${r.name}: ${r.sources.length} sources`, 'ok'); load(); })
                    .catch((err) => toast((err as Error).message, 'error')).finally(() => { if (aliveRef.current) setBusy(''); });
                }}>↻</button>
                <button data-nav title="Remove this index" onClick={() => void api.indexes.remove(index.id).then(load).catch((err) => toast((err as Error).message, 'error'))}>
                  Remove
                </button>
              </div>
              <div className="list">
                {index.sources.map((s) => {
                  const added = addedUrls.has(s.url);
                  return (
                    <div key={s.id} className="list-item row-item">
                      <div className="grow">
                        <div className="card-title">{s.name} <span className="muted small">· {typeLabel(s.type)}</span></div>
                        <div className="muted small">{s.description ?? s.url}</div>
                      </div>
                      <button data-nav className={added ? '' : 'primary'} onClick={() =>
                        void (added ? api.indexes.removeSource(index.id, s.id) : api.indexes.addSource(index.id, s.id))
                          .then(load).catch((err) => toast((err as Error).message, 'error'))
                      }>
                        {added ? 'Remove' : 'Add'}
                      </button>
                    </div>
                  );
                })}
                {!index.sources.length && <div className="muted small">Nothing listed yet — press ↻ to fetch it again.</div>}
              </div>
            </div>
          ))}
          <InputRow
            value={v('indexUrl')}
            onChange={(val) => { setV('indexUrl', val); if (indexError) setIndexError(''); }}
            placeholder={tt('Add an index by link (index.json)')}
            onSave={() => void importCatalog()}
            saveLabel="Add index"
            disabled={busy === 'index'}
          />
          {indexError && <div className="muted small index-error" style={{ color: 'var(--accent2)', marginBottom: 10 }}>{indexError}</div>}
          <h2 className="small">Added sources ({sources.length})</h2>
          <div className="list">
            {sources.map((s) => (
              <div key={s.id} className="list-item row-item">
                <div className="grow">
                  <div className="card-title">{s.name}</div>
                  <div className="muted small">{s.type ?? 'site'} · {s.url}</div>
                </div>
                <button data-nav onClick={() => void api.sources.remove(s.id).then(load).catch((err) => toast((err as Error).message, 'error'))}>
                  <IconTrash size={16} />
                </button>
              </div>
            ))}
            {!sources.length && <div className="muted">None yet - easyPLAY ships with no sources, you bring them.</div>}
          </div>
          <ToggleRow checked={b('showAdult')} onChange={(on) => void save({ showAdult: on })} label="18+ sources and channels (off by default)" />
          <ActionRow>
            <button data-nav onClick={() => navigate('/debrid')}>Debrid Cloud Manager</button>
            {!IS_BYO_SOURCES && <button data-nav onClick={() => navigate('/sites')}>Open all sites</button>}
            <button data-nav onClick={() => navigate('/downloads')}>{t('set.openDownloads')}</button>
            {health && <span className="muted small">Server LAN IPs: {health.ips.filter((i) => !i.startsWith('169.')).join(', ')}</span>}
          </ActionRow>
        </Row>

        <Row
          icon={<IconPalette />}
          label="Appearance & Theme"
          desc="Themes, accent colors, card density & performance motion"
          value={`${THEMES.find((x) => x.id === activeTheme.theme)?.name ?? 'Midnight'} · ${ACCENTS.find((x) => x.id === activeTheme.accent)?.name ?? 'Rose'}`}
          open={open === 'appearance'}
          onToggle={() => setOpen(tgl('appearance'))}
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
        </Row>

        <button type="button" className="set-row" data-nav onClick={() => window.dispatchEvent(new CustomEvent('easyplay:open-profiles'))}>
          <span className="set-ic"><IconHouseUser /></span>
          <span className="st">
            <span className="sl">{tt('Household Profiles & Kids Mode')}</span>
            <span className="sd">{tt('Switch, add, or manage isolated profiles (My List, Continue Watching, Watched)')}</span>
          </span>
          <span className="sv">
            {profilesState ? `${profilesState.active.avatar} ${profilesState.active.name} (${profilesState.profiles.length})` : tt('Manage')}
          </span>
          <span className="sx">›</span>
        </button>

        <Row icon={<IconHouseUser />} label={t('settings.country')} desc={t('desc.country')} value={country || '-'} open={open === 'country'} onToggle={() => setOpen(tgl('country'))}>
          <ChipBar items={COUNTRIES.map((c) => [c, c] as const)} active={country} onSelect={setCountry} />
        </Row>

        <Row icon={<IconGlobe />} label={t('settings.language')} desc={t('desc.lang')} value={LANGS.find((l) => l.id === langUi)?.label ?? 'English'} open={open === 'lang'} onToggle={() => setOpen(tgl('lang'))}>
          <ChipBar
            items={LANGS.map((l) => [l.id, l.label] as const)}
            active={langUi}
            onSelect={(id) => { setUiLang(id); toast(LANGS.find((l) => l.id === id)?.label ?? id, 'ok'); }}
          />
        </Row>

        {!IS_BYO_SOURCES && (
        <Row icon={<IconGlobe />} label="Site browser" desc={t('desc.browser')} value={`${Object.keys(siteRulesObj).length} exceptions`} open={open === 'browser'} onToggle={() => setOpen(tgl('browser'))}>
          <ChipBar
            label="Loading screen"
            items={[['spinner', 'Spinner'], ['cats', 'Cats']] as const}
            active={settings.loadingStyle === 'cats' ? 'cats' : 'spinner'}
            onSelect={(val) => void save({ loadingStyle: val })}
          />
          <ToggleRow checked={settings.showAddressBar !== false} onChange={(on) => void save({ showAddressBar: on })} label="Show address bar in site browser" />
          <ToggleRow
            checked={settings.cursorMode !== 'focus'}
            onChange={(on) => { lsSet('easyplay.cursor', on ? '1' : '0'); void save({ cursorMode: on ? 'pointer' : 'focus' }); }}
            label="Start in cursor mode (arrows move pointer, OK taps)"
          />
          <ChipBar
            label="Cursor look"
            items={CURSOR_LOOK_CHIPS}
            active={Number(settings.cursorLook ?? 0)}
            onSelect={(idx) => { lsSet('easyplay.cursorLook', String(idx)); void save({ cursorLook: idx }); }}
          />
          <ChipBar
            label="Cursor size"
            items={CURSOR_SIZE_CHIPS}
            active={Number(settings.cursorSize ?? 26)}
            onSelect={(sz) => { lsSet('easyplay.cursorSize', String(sz)); void save({ cursorSize: sz }); }}
          />
          <ToggleRow checked={settings.smoothVideo !== false} onChange={(on) => void save({ smoothVideo: on })} label="Smooth video: hide the site's layers over a playing video" />
          <ToggleRow
            checked={settings.warpBrowser === true}
            onChange={(on) => void save({ warpBrowser: on }).then(() =>
              void api.site.reset()
                .then(() => toast(on ? 'The site browser now goes through WARP' : 'The site browser goes direct again', 'ok'))
                .catch(() => toast(tt('Saved — restart easyPLAY to apply it'), 'info'))
            )}
            label="Send the site browser through WARP (needs WARP running on the server)"
          />
          <p className="muted small">
            A TV takes its efficient video path only when nothing is painted over the picture. With this on, the site&apos;s
            controls and overlays are hidden a few seconds into playback and come back the moment you press a key.
          </p>
          <h2 className="small">Sites with exceptions</h2>
          <div className="list">
            {Object.entries(siteRulesObj).map(([host, rule]) => (
              <div key={host} className="list-item row-item">
                <div className="grow">
                  <div className="card-title">{host}</div>
                  <div className="muted small">
                    {[rule.adblock === false && 'ad block off', rule.nativePlayer === false && 'player off', rule.warp === false && 'WARP off'].filter(Boolean).join(' · ') || 'exception'}
                  </div>
                </div>
                <button data-nav onClick={() => void api.siteRules.set(host).then(load).catch((err) => toast((err as Error).message, 'error'))}>
                  {t('common.clear')}
                </button>
              </div>
            ))}
            {!Object.keys(siteRulesObj).length && <div className="muted small">None. The shield and ▶ buttons in the site browser add them.</div>}
          </div>
        </Row>
        )}

        {!IS_BYO_SOURCES && <WarpSection />}

        <Row icon={<IconShield />} label={t('settings.connection')} desc={t('desc.connection')} value={settings.proxyUrl ? 'set' : ''} open={open === 'connection'} onToggle={() => setOpen(tgl('connection'))}>
          <InputRow value={v('proxy')} onChange={(val) => setV('proxy', val)} placeholder="http://proxy:8080 or socks5://user:pass@host:port" onSave={() => void save({ proxyUrl: v('proxy') || undefined })} />
          <ToggleRow checked={b('warpCli')} onChange={(on) => void save({ warpCli: on })} label="Use local Cloudflare WARP proxy when running" />
          <ToggleRow checked={b('adblock')} onChange={(on) => void save({ adblock: on })} label="Ad blocking (HaGeZi list, ~144k domains, weekly refresh)" />
          <InputRow
            value={v('warpDns')}
            onChange={(val) => setV('warpDns', val)}
            placeholder={tt('WARP DNS, e.g. 87.101.204.72 (empty = automatic)')}
            onSave={() => void save({ warpDns: v('warpDns').trim() || undefined })}
            extra={<button data-nav onClick={() => void api.warpLog().then((r) => setWarpLog(r.log || 'WARP has not run yet — its log appears here after a start.')).catch((err) => setWarpLog((err as Error).message))}>WARP log</button>}
          />
          <p className="muted small">WARP looks up Cloudflare through this DNS first. If WARP says it cannot connect, put your provider&apos;s DNS here (the router&apos;s status page has it).</p>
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

          <SecretRow
            value={v('pin')}
            onChange={(val) => setV('pin', val)}
            placeholder="LAN Access PIN (optional — empty = open LAN)"
            onSave={() => { const clean = v('pin').trim(); setStoredPin(clean); void save({ accessPin: clean }); }}
            saveLabel={v('pin').trim() ? 'Save PIN' : 'Disable PIN'}
          />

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
            const cleanPin = (settings.accessPin as string | undefined)?.trim();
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
        </Row>

        <Row
          icon={<IconSparkles />}
          label="AIOMetadata"
          desc={IS_BYO_SOURCES ? 'Custom Stremio catalogs, streaming platform pages, age ratings, title logos & cast photos' : 'Catalog metadata, age ratings, title logos and cast photos (built-in public setup or your own)'}
          value={settings.aioUrl ? String(settings.aioUrl).replace(/^https?:\/\//i, '').replace(/\/.*$/, '') : (IS_BYO_SOURCES ? 'Not configured' : 'Built-in')}
          open={open === 'aio'}
          onToggle={() => setOpen(tgl('aio'))}
        >
          <p className="muted small">
            {IS_BYO_SOURCES
              ? <>Paste your AIOMetadata setup link (<code>https://…/manifest.json</code> or <code>stremio://…</code>) to unlock custom Home rows, streaming platform catalogs, title logos, and age ratings directly on this TV.</>
              : <>Leave empty to use the built-in public setup, or paste your own AIOMetadata setup link (<code>https://…/manifest.json</code> or <code>stremio://…</code>).</>}
          </p>
          <InputRow
            value={v('aio')}
            onChange={(val) => { setV('aio', val); if (aioError) setAioError(''); }}
            placeholder={IS_BYO_SOURCES ? 'https://…/manifest.json or stremio://…' : 'https://…/manifest.json (empty = built-in)'}
            onSave={() => void saveAioUrl()}
            saveLabel={busy === 'aio' ? 'Checking…' : t('common.save')}
            disabled={busy === 'aio'}
            primary
            extra={<button data-nav disabled={busy === 'aio'} onClick={() => { setV('aio', ''); setAioError(''); void save({ aioUrl: undefined }); }}>{IS_BYO_SOURCES ? 'Clear' : 'Use built-in'}</button>}
          />
          {aioError && <div className="error-text small">{aioError}</div>}
        </Row>

        <Row icon={<IconTrash />} label={t('settings.data')} desc={t('desc.data')} value={`${sources.length} sources`} open={open === 'data'} onToggle={() => setOpen(tgl('data'))}>
          <p className="muted small">Favorites, Continue watching, My list and the IPTV history live on the server, so a TV and a phone share them. Clearing is immediate.</p>
          <ActionRow>
            {([
              ['favorites', 'Clear favorites'],
              ['continue', 'Clear Continue watching'],
              ['mylist', 'Clear My list'],
              ['iptv-history', 'Clear IPTV history']
            ] as const).map(([k, lbl]) => <button key={k} data-nav onClick={() => void clearData(k)}>{lbl}</button>)}
            <button data-nav onClick={() => { lsSet('easyplay.recentSearches', null); toast(tt('Search history cleared'), 'ok'); }}>Clear search history</button>
            <button data-nav onClick={() => void clearData('web')}>Clear website data</button>
            <button data-nav className="primary" onClick={() => void clearData('all')}>Clear all</button>
          </ActionRow>
        </Row>

        <Row icon={<IconIptv />} label={t('settings.iptv')} desc={t('desc.iptv')} value={settings.hideOffline === false ? 'shows all' : 'hides offline'} open={open === 'iptv'} onToggle={() => setOpen(tgl('iptv'))}>
          <ToggleRow checked={settings.hideOffline !== false} onChange={(on) => void save({ hideOffline: on })} label="Hide channels that failed the check" />
          <p className="muted small">A working channel is trusted for a week, a failing one is hidden for two days. Bring them back from the IPTV tab (Show offline), or test everything again here.</p>
          <ActionRow>
            <button data-nav onClick={() => void api.iptv.check().then((r) => toast(r.running ? `Checking ${r.total} channels…` : 'Nothing to check', 'info')).catch((err) => toast((err as Error).message, 'error'))}>
              {t('set.checkChannels')}
            </button>
            <button data-nav disabled={busy === 'iptv'} onClick={() => {
              setBusy('iptv');
              void api.iptv.refreshAll().then((r) => { toast(`${r.refreshed} playlists refreshed · ${r.channels} channels`, 'ok'); load(); })
                .catch((err) => toast((err as Error).message, 'error')).finally(() => { if (aliveRef.current) setBusy(''); });
            }}>
              {busy === 'iptv' ? '…' : t('set.refreshIptv')}
            </button>
            <button data-nav onClick={() => navigate('/iptv')}>{t('set.openIptv')}</button>
          </ActionRow>
        </Row>

        <Row icon={<IconPlay />} label={t('settings.player')} desc={t('desc.player')} open={open === 'player'} onToggle={() => setOpen(tgl('player'))}>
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
          <SelectRow
            label="Audio language"
            ariaLabel="Preferred audio language"
            value={String(settings.audioLanguage ?? '')}
            onChange={(val) => { lsSet('easyplay.audioLang', val || null); void save({ audioLanguage: val || undefined }); }}
            options={AUDIO_LANG_OPTS}
          />
          <ChipBar
            label="Default volume boost"
            items={BOOST_CHIPS}
            active={Number(settings.defaultVolumeBoost ?? 100)}
            onSelect={(nextBoost) => {
              const cur = lsJson<Record<string, unknown> | null>('easyplay.enhance', null);
              if (cur) lsSetJson('easyplay.enhance', { ...cur, boost: nextBoost });
              void save({ defaultVolumeBoost: nextBoost });
            }}
          />
          <ToggleRow checked={b('defaultDialogBoost')} onChange={(on) => void save({ defaultDialogBoost: on })} label="Dialog boost on by default (voice EQ lift)" />
          <ToggleRow
            checked={settings.swipeControls !== false}
            onChange={(on) => { lsSet('easyplay.swipeControls', on ? '1' : '0'); void save({ swipeControls: on }); }}
            label="Swipe controls for volume & brightness (left: brightness, right: volume)"
          />
          <ToggleRow
            checked={settings.autoPip !== false}
            onChange={(on) => { lsSet('easyplay.autoPip', on ? '1' : '0'); void save({ autoPip: on }); }}
            label="Picture-in-Picture automatically when leaving the app (on by default)"
          />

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
              <button key={hex} data-nav className={subStyle.color === hex ? 'chipbtn on' : 'chipbtn'} style={{ color: hex }} onClick={() => updateSubStyle({ color: hex })}>
                {label}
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
          {streamAddons.length > 0 && (
            <div className="addon-list" style={{ marginBottom: 8 }}>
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
                    <button data-nav className="chipbtn" title={`Remove ${safeName}`} onClick={() => void save({ streamAddons: streamAddons.filter((x) => x !== u) })}>✕</button>
                  </div>
                );
              })}
            </div>
          )}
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
        </Row>

        <Row icon={<IconTrophy />} label={t('settings.tracking')} desc="Bidirectional Trakt & Simkl sync, MDBList ratings & lists, AniList, MAL" value={trackedLabels || (v('mdblistKey') ? 'MDBList' : '')} open={open === 'tracking'} onToggle={() => setOpen(tgl('tracking'))}>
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
          {pairings.trakt && <p className="small">Go to <b>{pairings.trakt.page}</b> and enter <b className="accent">{pairings.trakt.user}</b> …</p>}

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
          {pairings.pp && <p className="small">Go to <b>{pairings.pp.page}</b> and enter <b className="accent">{pairings.pp.user}</b> …</p>}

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
          {pairings.simkl && <p className="small">Go to <b>{pairings.simkl.page}</b> and enter <b className="accent">{pairings.simkl.user}</b> …</p>}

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
        </Row>

        <Row icon={<IconDownload />} label={t('settings.downloads')} desc={t('desc.downloads')} value={settings.downloadsFolder ? `downloads/${settings.downloadsFolder}` : 'downloads/'} open={open === 'downloads'} onToggle={() => setOpen(tgl('downloads'))}>
          <InputRow
            value={v('dlFolder')}
            onChange={(val) => setV('dlFolder', val)}
            placeholder={tt('Subfolder inside downloads/, e.g. Movies (empty = the root)')}
            onSave={() => void save({ downloadsFolder: v('dlFolder').trim() || undefined })}
            extra={
              <>
                <button data-nav onClick={() => navigate('/downloads')}>{t('set.openDownloads')}</button>
                <button data-nav onClick={() => navigate('/local')}>Local Media</button>
              </>
            }
          />
          <p className="muted small">New downloads land in <code>downloads/{v('dlFolder').trim() || ''}</code> on the server; files already downloaded stay where they are.</p>
        </Row>

        <Row icon={<IconSparkles />} label="Performance Diagnostics" desc="Rust N-API accelerator, proxy hit rate, ring cache, EPG index, heap & device capabilities" open={open === 'diagnostics'} onToggle={() => setOpen(tgl('diagnostics'))}>
          {open === 'diagnostics' && (
            <Suspense fallback={<div className="muted small">Loading diagnostics…</div>}>
              <PerfPanel compact />
            </Suspense>
          )}
        </Row>

        <Row icon={<IconRefresh />} label={t('settings.updates')} desc={t('desc.updates')} value={update ? (update.available ? `${update.latest} available` : `v${update.current}`) : 'checking…'} open={open === 'updates'} onToggle={() => setOpen(tgl('updates'))}>
          <p className="muted small">
            {update?.error ? update.error : update?.available ? `easyPLAY ${update.latest} is available (this build is ${update.current}).` : `easyPLAY ${update?.current ?? ''} is the latest.`}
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
                {busy === 'installing' ? 'Downloading…' : 'Download & install'}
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
        </Row>

        {!IS_BYO_SOURCES && (
          <Row icon={<IconGlobe />} label="Sites" desc="Add a site, or pull the latest list from your indexes" open={open === 'sites'} onToggle={() => setOpen(tgl('sites'))}>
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
          </Row>
        )}

        <Row icon={<IconGlobe />} label={t('settings.about')} desc={`${isStandaloneMode() ? 'Standalone' : `Server ${serverBase()}`} · v${health?.version ?? ''}`} open={open === 'about'} onToggle={() => setOpen(tgl('about'))}>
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
        </Row>
      </div>
    </div>
  );
}
