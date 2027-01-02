import { Suspense, lazy, useEffect, useMemo, useRef, useState } from 'react';
import { api, serverBase, type HealthInfo, type ProfilesState } from '../api';
import { toast, navigate } from '../store';
import { WarpSection } from './warp-section';
import { loadSubStyle, type SubStyle } from '../theme';
import {
  defaultHomeRows, defaultNavTabs, normalizeHomeRows, normalizeNavTabs, normalizeStartTab,
  type HomeRowConfig, type NavTabConfig, type NuvioPluginConfig, type SourceIndex
} from '@easyplay/core';
import { LANGS, setLang as setUiLang, t, useLang, tt } from '../i18n';
import { useTheme } from '../theme';
import {
  IconFolder, IconHouseUser, IconIptv, IconGlobe, IconSparkles, IconTrash, IconDownload
} from '../icons';
import {
  ActionRow, ChipBar, IS_BYO_SOURCES, InputRow, ToggleRow, lsGet, lsSet, lsSetJson
} from './shared';
import { SUB_STYLE_KEY, SUB_STYLE_DEFAULT } from '../theme';
import {
  type AddonProbeState, COUNTRIES, CURSOR_LOOK_CHIPS, CURSOR_SIZE_CHIPS, SETTINGS_SECTIONS,
  SettingsAboutUpdatesSection, SettingsAppearanceSection, SettingsConnectionSection,
  SettingsPlayerSection, SettingsRow, SettingsTrackingSection, StreamAddonPriorityList,
  initialSettingsSection
} from './settings-sections';
import { redactAddonUrl } from '../ux-helpers';

const PerfPanel = lazy(() => import('./perf').then((m) => ({ default: m.PerfPanel })));

export function Settings(): JSX.Element {
  const langUi = useLang();
  const activeTheme = useTheme();
  const [health, setHealth] = useState<HealthInfo | null>(null);
  const [settings, setSettings] = useState<Record<string, unknown>>({});
  const [sources, setSources] = useState<Array<{ id: string; name: string; url: string; type?: string }>>([]);
  const [indexes, setIndexes] = useState<SourceIndex[]>([]);
  const [vals, setVals] = useState<Record<string, string>>(() => ({ server: serverBase() }));
  const [open, setOpen] = useState<string>(initialSettingsSection);
  const [country, setCountryState] = useState(() => lsGet('easyplay.country'));
  const [indexError, setIndexError] = useState('');
  const [aioError, setAioError] = useState('');
  const [busy, setBusy] = useState('');
  const [addonProbes, setAddonProbes] = useState<Record<string, AddonProbeState>>({});
  const [profilesState, setProfilesState] = useState<ProfilesState | null>(null);
  const [subStyle, setSubStyle] = useState<SubStyle>(loadSubStyle);
  const [reloadTick, setReloadTick] = useState(0);

  const aliveRef = useRef(true);

  const v = (k: string): string => vals[k] ?? '';
  const setV = (k: string, val: string): void => setVals((c) => ({ ...c, [k]: val }));
  const b = (key: string): boolean => Boolean(settings[key]);
  const tgl = (k: string): string => (open === k ? '' : k);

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
    void api.profiles.list().then((p) => { if (aliveRef.current) setProfilesState(p); }).catch(() => undefined);
    setReloadTick((n) => n + 1);
  };

  useEffect(() => {
    aliveRef.current = true;
    load();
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
      window.removeEventListener('hashchange', onHash);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const save = async (patch: Record<string, unknown>): Promise<void> => {
    try {
      const res = await api.saveSettings(patch);
      if (!aliveRef.current) return;
      // Never broadcast raw proxy credentials; the server returns the full masked route map.
      if (patch.warpRoutes !== undefined) patch = { ...patch, warpRoutes: res.warpRoutes };
      if (patch.proxyUrl !== undefined) {
        patch = { ...patch, proxyUrl: res.proxyUrl };
        setV('proxy', String(res.proxyUrl ?? ''));
      }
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
      if (index.kind === 'playlist') {
        toast(index.alreadyAdded ? 'IPTV playlist already added' : 'Added IPTV playlist', 'ok');
      } else {
        toast(index.enabledCount ? `${index.name}: ${index.enabledCount} default sources activated` : `${index.name}: ${index.sources.length} sources offered`, 'ok');
      }
      load();
    } catch (err) {
      const msg = (err as Error).message || 'Could not add index';
      setIndexError(msg);
      toast(msg, 'error');
    } finally {
      if (aliveRef.current) setBusy('');
    }
  };

  const addedUrls = useMemo(() => new Set(sources.map((s) => s.url)), [sources]);
  const siteRulesObj = (settings.siteRules as Record<string, { adblock?: boolean; nativePlayer?: boolean; warp?: boolean }>) ?? {};
  const streamAddons = Array.isArray(settings.streamAddons) ? (settings.streamAddons as string[]) : [];
  const nuvioPlugins = Array.isArray(settings.nuvioPlugins) ? (settings.nuvioPlugins as NuvioPluginConfig[]) : [];
  const homeRows = useMemo(
    () => normalizeHomeRows(Array.isArray(settings.homeRows) ? (settings.homeRows as HomeRowConfig[]) : undefined),
    [settings.homeRows]
  );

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
  const navTabs = useMemo(
    () => normalizeNavTabs(Array.isArray(settings.navTabs) ? (settings.navTabs as NavTabConfig[]) : undefined),
    [settings.navTabs]
  );
  const startTab = useMemo(
    () => normalizeStartTab(typeof settings.startTab === 'string' ? settings.startTab : undefined, navTabs),
    [settings.startTab, navTabs]
  );
  const moveNavTab = (idx: number, delta: -1 | 1): void => {
    const target = idx + delta;
    if (target < 0 || target >= navTabs.length) return;
    const next = navTabs.slice();
    const tmp = next[idx];
    next[idx] = next[target];
    next[target] = tmp;
    void save({ navTabs: next });
  };
  const toggleNavTab = (id: string): void => {
    const enabledCount = navTabs.filter((x) => x.enabled).length;
    const cur = navTabs.find((x) => x.id === id);
    if (cur?.enabled && enabledCount <= 1) {
      toast('Keep at least one tab visible', 'info');
      return;
    }
    const next = navTabs.map((x) => (x.id === id ? { ...x, enabled: !x.enabled } : x));
    const nextStart = normalizeStartTab(startTab, next);
    void save({ navTabs: next, startTab: nextStart });
  };
  const setStartTabPref = (id: string): void => {
    void save({ startTab: normalizeStartTab(id, navTabs) });
  };
  const resetNavTabs = (): void => {
    void save({ navTabs: defaultNavTabs(), startTab: '/home' });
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

  return (
    <div className="screen">
      <h1>Settings</h1>
      <div className="set-rows">
        <SettingsRow icon={<IconFolder />} label={t('settings.sources')} desc={IS_BYO_SOURCES ? 'Stremio addons, Debrid providers, and IPTV playlists' : t('desc.sources')} value={`${sources.length} added`} open={open === 'sources'} onToggle={() => setOpen(tgl('sources'))}>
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
          <StreamAddonPriorityList
            streamAddons={streamAddons}
            addonProbes={addonProbes}
            probeStreamAddonHealth={probeStreamAddonHealth}
            moveStreamAddon={moveStreamAddon}
            onRemove={(u) => void save({ streamAddons: streamAddons.filter((x) => x !== u) })}
            heading={`Active Stremio / Nuvio stream addons (${streamAddons.length}) — top has highest priority`}
            marginBottom={10}
          />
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
            placeholder={tt('Add an index or M3U playlist by link (index.json / .m3u)')}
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
        </SettingsRow>

        <SettingsAppearanceSection
          open={open === 'appearance'}
          onToggle={() => setOpen(tgl('appearance'))}
          activeTheme={activeTheme}
          save={save}
          homeRows={homeRows}
          moveHomeRow={moveHomeRow}
          toggleHomeRow={toggleHomeRow}
          resetHomeRows={resetHomeRows}
          navTabs={navTabs}
          startTab={startTab}
          moveNavTab={moveNavTab}
          toggleNavTab={toggleNavTab}
          setStartTab={setStartTabPref}
          resetNavTabs={resetNavTabs}
        />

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

        <SettingsRow icon={<IconHouseUser />} label={t('settings.country')} desc={t('desc.country')} value={country || '-'} open={open === 'country'} onToggle={() => setOpen(tgl('country'))}>
          <ChipBar items={COUNTRIES.map((c) => [c, c] as const)} active={country} onSelect={setCountry} />
        </SettingsRow>

        <SettingsRow icon={<IconGlobe />} label={t('settings.language')} desc={t('desc.lang')} value={LANGS.find((l) => l.id === langUi)?.label ?? 'English'} open={open === 'lang'} onToggle={() => setOpen(tgl('lang'))}>
          <ChipBar
            items={LANGS.map((l) => [l.id, l.label] as const)}
            active={langUi}
            onSelect={(id) => { setUiLang(id); toast(LANGS.find((l) => l.id === id)?.label ?? id, 'ok'); }}
          />
        </SettingsRow>

        {!IS_BYO_SOURCES && (
        <SettingsRow icon={<IconGlobe />} label="Site browser" desc={t('desc.browser')} value={`${Object.keys(siteRulesObj).length} exceptions`} open={open === 'browser'} onToggle={() => setOpen(tgl('browser'))}>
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
          <ChipBar
            label="Site player"
            items={[['auto', 'Auto'], ['manual', 'Manual'], ['off', 'Off']] as const}
            active={(settings.sitePlayerMode as 'auto' | 'manual' | 'off' | undefined) ?? 'auto'}
            onSelect={(val) => void save({ sitePlayerMode: val })}
          />
          <p className="muted small">Auto opens easyPLAY when a stream is found. Manual keeps the site browser active and lets you open easyPLAY yourself. Off keeps playback in the site browser.</p>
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
        </SettingsRow>
        )}

        {!IS_BYO_SOURCES && <WarpSection />}

        <SettingsConnectionSection
          open={open === 'connection'}
          onToggle={() => setOpen(tgl('connection'))}
          settings={settings}
          v={v}
          setV={setV}
          b={b}
          save={save}
          busy={busy}
          setBusy={setBusy}
          aliveRef={aliveRef}
          load={load}
          health={health}
          reloadTick={reloadTick}
        />

        <SettingsRow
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
            onSave={() => void (async () => {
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
            })()}
            saveLabel={busy === 'aio' ? 'Checking…' : t('common.save')}
            disabled={busy === 'aio'}
            primary
            extra={<button data-nav disabled={busy === 'aio'} onClick={() => { setV('aio', ''); setAioError(''); void save({ aioUrl: undefined }); }}>{IS_BYO_SOURCES ? 'Clear' : 'Use built-in'}</button>}
          />
          {aioError && <div className="error-text small">{aioError}</div>}
        </SettingsRow>

        <SettingsRow icon={<IconTrash />} label={t('settings.data')} desc={t('desc.data')} value={`${sources.length} sources`} open={open === 'data'} onToggle={() => setOpen(tgl('data'))}>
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
        </SettingsRow>

        <SettingsRow icon={<IconIptv />} label={t('settings.iptv')} desc={t('desc.iptv')} value={settings.hideOffline === false ? 'shows all' : 'hides offline'} open={open === 'iptv'} onToggle={() => setOpen(tgl('iptv'))}>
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
        </SettingsRow>

        <SettingsPlayerSection
          open={open === 'player'}
          onToggle={() => setOpen(tgl('player'))}
          settings={settings}
          v={v}
          setV={setV}
          b={b}
          save={save}
          aliveRef={aliveRef}
          reloadTick={reloadTick}
          subStyle={subStyle}
          updateSubStyle={updateSubStyle}
          streamAddons={streamAddons}
          addonProbes={addonProbes}
          probeStreamAddonHealth={probeStreamAddonHealth}
          moveStreamAddon={moveStreamAddon}
        />

        <SettingsTrackingSection
          open={open === 'tracking'}
          onToggle={() => setOpen(tgl('tracking'))}
          settings={settings}
          v={v}
          setV={setV}
          save={save}
          busy={busy}
          setBusy={setBusy}
          aliveRef={aliveRef}
          load={load}
          reloadTick={reloadTick}
        />

        <SettingsRow icon={<IconDownload />} label={t('settings.downloads')} desc={t('desc.downloads')} value={settings.downloadsFolder ? `downloads/${settings.downloadsFolder}` : 'downloads/'} open={open === 'downloads'} onToggle={() => setOpen(tgl('downloads'))}>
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
        </SettingsRow>

        <SettingsRow icon={<IconSparkles />} label="Performance Diagnostics" desc="Rust N-API accelerator, proxy hit rate, ring cache, EPG index, heap & device capabilities" open={open === 'diagnostics'} onToggle={() => setOpen(tgl('diagnostics'))}>
          {open === 'diagnostics' && (
            <Suspense fallback={<div className="muted small">Loading diagnostics…</div>}>
              <PerfPanel compact />
            </Suspense>
          )}
        </SettingsRow>

        <SettingsAboutUpdatesSection
          open={open}
          setOpen={setOpen}
          tgl={tgl}
          busy={busy}
          setBusy={setBusy}
          aliveRef={aliveRef}
          load={load}
          health={health}
          reloadTick={reloadTick}
        />
      </div>
    </div>
  );
}
