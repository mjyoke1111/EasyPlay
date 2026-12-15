import { Component, Suspense, lazy, memo, useEffect, useLayoutEffect, useRef, useState, type ComponentType, type ErrorInfo, type ReactNode } from 'react';
import {
  api, isDesktop, desktopBridge, isStandaloneMode, serverBase, clientIdentity, sendToServer, clearApiCache,
  getStoredPin, setStoredPin, type CastStream, type PlayerRequest, type ProfilesState
} from './api';
import { THEMES, ACCENTS, initThemeFromStorage, applyThemeState, hasLocalThemeOverrides, useTheme } from './theme';
import { localMediaStreamType, type SiteSubtitle } from '@easyplay/core';
import { useStoreSelector, ui, useRoute, navigate, closePlayer, openPlayer, closeMenu, toast } from './store';
import { mapCastStreamToPlayerRequest, parseIncomingDeepLinkRoute } from './ux-helpers';
import { parseTitleRoute } from './ux-helpers';
import { initSpatialNav, exitTvAppIfSupported } from './nav';
import { initTvNative } from './tv-native';
import { loadHls } from './tv-vendor';
import { Home } from './screens/home';
import { MenuHost } from './menu';
import { t, useLang } from './i18n';
import {
  Logo, IconHome, IconMovies, IconTV, IconTrophy, IconSparkles, IconIptv,
  IconShield, IconShieldCheck, IconGear, IconSearch, IconPalette, IconCheck
} from './icons';

const IS_BYO_SOURCES = import.meta.env.VITE_BYO_SOURCES === '1';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function lazyRetry<T extends ComponentType<any>>(fn: () => Promise<{ default: T }>) {
  return lazy(() => fn().catch(async () => { await new Promise<void>((r) => setTimeout(r, 400)); return fn(); }));
}

const Player = lazyRetry(() => import('./player').then((m) => ({ default: m.Player })));
const Browse = lazyRetry(() => import('./screens/browse').then((m) => ({ default: m.Browse })));
const Settings = lazyRetry(() => import('./screens/settings').then((m) => ({ default: m.Settings })));
const Iptv = lazyRetry(() => import('./screens/iptv').then((m) => ({ default: m.Iptv })));
const Downloads = lazyRetry(() => import('./screens/downloads').then((m) => ({ default: m.Downloads })));
const Sites = lazyRetry(() => import('./screens/sites').then((m) => ({ default: m.Sites })));
const Title = lazyRetry(() => import('./screens/title').then((m) => ({ default: m.Title })));
const ListGrid = lazyRetry(() => import('./screens/list').then((m) => ({ default: m.ListGrid })));
const Brand = lazyRetry(() => import('./screens/brand').then((m) => ({ default: m.Brand })));
const SearchScreen = lazyRetry(() => import('./screens/search').then((m) => ({ default: m.SearchScreen })));
const Catalog = lazyRetry(() => import('./screens/catalog').then((m) => ({ default: m.Catalog })));
const Sports = lazyRetry(() => import('./screens/catalog').then((m) => ({ default: m.Sports })));
const Platform = lazyRetry(() => import('./screens/catalog').then((m) => ({ default: m.Platform })));
const CalendarScreen = lazyRetry(() => import('./screens/calendar').then((m) => ({ default: m.CalendarScreen })));
const LocalMedia = lazyRetry(() => import('./screens/local').then((m) => ({ default: m.LocalMedia })));
const DebridScreen = lazyRetry(() => import('./screens/debrid').then((m) => ({ default: m.DebridScreen })));
const MultiViewScreen = lazyRetry(() => import('./screens/multiview').then((m) => ({ default: m.MultiViewScreen })));
const PerfScreen = lazyRetry(() => import('./screens/perf').then((m) => ({ default: m.PerfScreen })));
// Ctrl/Cmd+K palette is keyboard-only; TV remotes can't open it, so classic TV bundles omit it (cold-boot budget)
const CommandPalette = typeof __TV_CLASSIC__ !== 'undefined' && __TV_CLASSIC__
  ? lazyRetry(() => Promise.resolve({ default: (() => null) as unknown as typeof import('./components/CommandPalette').CommandPalette }))
  : lazyRetry(() => import('./components/CommandPalette').then((m) => ({ default: m.CommandPalette })));

const NAV = [
  { hash: '/home', key: 'nav.home', icon: IconHome },
  { hash: '/movies', key: 'nav.movies', icon: IconMovies },
  { hash: '/tvshows', key: 'nav.tv', icon: IconTV },
  { hash: '/sports', key: 'nav.sports', icon: IconTrophy },
  { hash: '/anime', key: 'nav.anime', icon: IconSparkles },
  { hash: '/iptv', key: 'nav.iptv', icon: IconIptv }
] as const;

const WS_FORWARD: Record<string, string> = {
  site: 'easyplay:site',
  'site:ready': 'easyplay:site',
  'race:progress': 'easyplay:race',
  continue: 'easyplay:continue',
  mylist: 'easyplay:mylist',
  watched: 'easyplay:watched',
  profiles: 'easyplay:profiles',
  'remote:cmd': 'easyplay:remote',
  'party:sync': 'easyplay:party-sync',
  'party:chat': 'easyplay:party-chat',
  'party:members': 'easyplay:party-members',
  'party:error': 'easyplay:party-error',
  'party:welcome': 'easyplay:party-welcome',
  'party:peer-join': 'easyplay:party-peer-join',
  'party:peer-leave': 'easyplay:party-peer-leave',
  'party:peer-media': 'easyplay:party-peer-media',
  'party:signal': 'easyplay:party-signal',
  'party:reaction': 'easyplay:party-reaction',
  'party:history': 'easyplay:party-history',
  'party:settings': 'easyplay:party-settings',
  'party:kicked': 'easyplay:party-kicked'
};

function resolveLocalUrl(u: string): string {
  if (/^https?:\/\//i.test(u) || u.startsWith('blob:')) return u;
  const base = serverBase();
  return base ? `${base}${u.startsWith('/') ? '' : '/'}${u}` : u;
}

function parentDirOf(filePath: string): string {
  const stripped = filePath.replace(/[\\/][^\\/]+$/, '');
  if (!stripped && filePath.startsWith('/')) return '/';
  if (/^[a-zA-Z]:$/.test(stripped)) return `${stripped}\\`;
  return stripped;
}

const prefetchedRoutes = new Set<string>();
function prefetchRoute(hash: string): void {
  if (prefetchedRoutes.has(hash)) return;
  prefetchedRoutes.add(hash);
  if (hash === '/movies' || hash === '/tvshows' || hash === '/anime' || hash === '/sports') void import('./screens/catalog').catch(() => undefined);
  else if (hash === '/iptv') void import('./screens/iptv').catch(() => undefined);
  else if (hash === '/settings') void import('./screens/settings').catch(() => undefined);
  else if (hash === '/search') void import('./screens/search').catch(() => undefined);
  else if (hash === '/calendar') void import('./screens/calendar').catch(() => undefined);
  else if (hash === '/debrid') void import('./screens/debrid').catch(() => undefined);
}

class ErrorBoundary extends Component<{ children: ReactNode; onReset?: () => void; resetKey?: string }, { error: Error | null }> {
  state: { error: Error | null } = { error: null };
  static getDerivedStateFromError(error: Error): { error: Error } { return { error }; }
  componentDidUpdate(prevProps: { resetKey?: string }): void {
    if (this.state.error && prevProps.resetKey !== this.props.resetKey) this.setState({ error: null });
  }
  componentDidCatch(err: Error, info: ErrorInfo): void { console.error('UI ErrorBoundary:', err, info); }
  render(): ReactNode {
    if (!this.state.error) return this.props.children;
    return (
      <div className="screen" style={{ maxWidth: 640, margin: '48px auto' }}>
        <h2>Something went wrong</h2>
        <p className="muted">{this.state.error.message || 'An unexpected rendering error occurred.'}</p>
        <div className="toolbar">
          <button className="primary" data-nav onClick={() => { this.setState({ error: null }); this.props.onReset?.(); navigate('/home'); }}>Back to Home</button>
          <button data-nav onClick={() => window.location.reload()}>Reload</button>
        </div>
      </div>
    );
  }
}

function RouteSkeleton(): JSX.Element {
  return (
    <div className="screen">
      <div className="skel skel-hero" />
      <div className="skel-row">{Array.from({ length: 6 }, (_, i) => <div key={i} className="skel skel-poster" />)}</div>
    </div>
  );
}

function PlayLink({ route }: { route: string }): JSX.Element {
  useEffect(() => {
    const params = new URLSearchParams(route.split('?')[1] ?? '');
    const url = (params.get('u') ?? '').trim();
    if (!url || !/^https?:\/\//i.test(url)) {
      toast(url ? 'Only http:// and https:// stream links are supported' : 'That link has no stream in it', 'error');
      navigate('/home');
      return;
    }
    const type = params.get('type') ?? undefined;
    openPlayer({
      url,
      title: params.get('t') ?? 'easyPLAY',
      type: (['hls', 'dash', 'ts', 'mp4', 'webm'].includes(type ?? '') ? type : undefined) as PlayerRequest['type']
    });
    navigate('/home');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [route]);
  return <div className="screen" />;
}

function ImportLink({ route }: { route: string }): JSX.Element {
  const params = new URLSearchParams(route.split('?')[1] ?? '');
  const raw = (params.get('url') ?? params.get('u') ?? '').trim();
  const valid = /^(?:https?|stremio|nuvio):\/\//i.test(raw);
  const [busy, setBusy] = useState(false);
  return (
    <div className="screen" style={{ maxWidth: 640, margin: '40px auto' }}>
      <h2>Import Addon or Configuration</h2>
      {valid ? (
        <>
          <p className="muted">Confirm you want to inspect and import this link into easyPLAY (Stremio addon, Nuvio plugin repo/JS scraper, AIOMetadata, IPTV playlist, or JSON bundle):</p>
          <p style={{ wordBreak: 'break-all', padding: '10px 14px', background: 'var(--bg2)', borderRadius: 10 }}><code>{raw}</code></p>
          <div className="toolbar">
            <button
              className="primary"
              data-nav
              disabled={busy}
              onClick={() => {
                setBusy(true);
                void api.sources.importBundle(raw)
                  .then((r) => { toast(r.summary || 'Imported', 'ok'); navigate('/home'); })
                  .catch((err) => { toast((err as Error).message || 'Import failed', 'error'); setBusy(false); });
              }}
            >
              {busy ? 'Importing…' : 'Confirm & Import'}
            </button>
            <button data-nav disabled={busy} onClick={() => navigate('/home')}>Cancel</button>
          </div>
        </>
      ) : (
        <>
          <p className="muted">This import link does not contain a valid <code>http://</code>, <code>https://</code>, <code>stremio://</code>, or <code>nuvio://</code> URL.</p>
          <button data-nav onClick={() => navigate('/home')}>Back to Home</button>
        </>
      )}
    </div>
  );
}

function PartyLink({ code }: { code: string }): JSX.Element {
  useEffect(() => {
    const clean = code.trim().toUpperCase();
    if (!clean) { navigate('/home'); return; }
    void api.party.get(clean)
      .then((room) => {
        openPlayer({
          url: room.url,
          title: room.title || `Watch Party ${room.code}`,
          type: room.type,
          headers: room.headers,
          partyCode: room.code,
          startSec: room.state?.time || 0
        });
        toast(`Joined Watch Party ${room.code}`, 'ok');
        navigate('/home');
      })
      .catch((err) => {
        toast((err as Error).message || `Watch Party ${clean} not found`, 'error');
        navigate('/home');
      });
  }, [code]);
  return <div className="screen" />;
}

function Route(): JSX.Element {
  const route = useRoute();
  if (route.startsWith('/browse')) return <Browse />;
  if (route.startsWith('/play')) return <PlayLink route={route} />;
  if (route.startsWith('/party/')) {
    const code = route.slice('/party/'.length).split('?')[0] ?? '';
    return <PartyLink code={code} />;
  }
  if (route.startsWith('/import')) return <ImportLink route={route} />;
  if (route.startsWith('/list')) return <ListGrid />;
  if (route.startsWith('/sites')) return <Sites />;
  if (route.startsWith('/iptv')) return <Iptv />;
  if (route.startsWith('/multiview')) return <MultiViewScreen />;
  if (route.startsWith('/local')) return <LocalMedia />;
  if (route.startsWith('/debrid')) return <DebridScreen />;
  if (route.startsWith('/perf')) return <PerfScreen />;
  if (route.startsWith('/calendar')) return <CalendarScreen />;
  if (route.startsWith('/downloads')) return <Downloads />;
  if (route.startsWith('/settings')) return <Settings />;
  if (route.startsWith('/movies')) return <Catalog type="movie" />;
  if (route.startsWith('/tvshows')) return <Catalog type="series" />;
  if (route.startsWith('/anime')) return <Catalog type="anime" />;
  if (route.startsWith('/sports')) return <Sports />;
  if (route.startsWith('/brand/')) {
    const [, , platform, id] = route.split('/');
    if (platform && id) return <Brand platform={platform} id={id} />;
  }
  if (route.startsWith('/platform/')) {
    const id = route.split('/platform/')[1]?.split('/')[0];
    if (id) return <Platform id={id} />;
  }
  if (route.startsWith('/search')) {
    const rawQ = route.slice('/search'.length).replace(/^\/+/, '').split('?')[0] ?? '';
    let q = rawQ;
    try { q = decodeURIComponent(rawQ); } catch { /* malformed percent-encoding */ }
    return <SearchScreen q={q} />;
  }
  if (route.startsWith('/title/')) {
    const parsed = parseTitleRoute(route);
    if (parsed) return <Title type={parsed.type} id={parsed.id} autoplay={parsed.autoplay} resume={parsed.resume} />;
  }
  return <Home />;
}

function OfflineBanner({ showSettingsBtn }: { showSettingsBtn?: boolean }): JSX.Element | null {
  const [show, setShow] = useState(false);
  useEffect(() => {
    let alive = true;
    const probe = (): void => {
      void api.health()
        .then((h) => { if (!alive) return; if (h?.ok) { ui.set({ connected: true }); setShow(false); } else setShow(true); })
        .catch(() => { if (alive) setShow(true); });
    };
    const timer = window.setTimeout(probe, 2500);
    const poll = window.setInterval(probe, 10_000);
    return () => { alive = false; window.clearTimeout(timer); window.clearInterval(poll); };
  }, []);
  if (!show) return null;
  return (
    <div className="offline-banner" role="status">
      <strong>{t('net.offlineTitle')}</strong>
      <span>{t('net.offlineBody')}</span>
      {showSettingsBtn && <button data-nav onClick={() => navigate('/settings?open=connection')}>Connection settings</button>}
      <button data-nav onClick={() => window.location.reload()}>{t('net.offlineRetry')}</button>
    </div>
  );
}

const ToastHost = memo(function ToastHost(): JSX.Element {
  const toasts = useStoreSelector(ui, (s) => s.toasts);
  return (
    <div className="toasts">
      {toasts.map((item) => <div key={item.id} className={`toast ${item.kind ?? 'info'}`}>{item.text}</div>)}
    </div>
  );
});

function QuickThemePopover({ onClose }: { onClose: () => void }): JSX.Element {
  const th = useTheme();
  const persist = (patch: Record<string, unknown>): void => {
    applyThemeState(patch as Parameters<typeof applyThemeState>[0]);
    void api.settings.save(patch).catch(() => undefined);
  };
  useEffect(() => {
    const onKey = (ev: KeyboardEvent): void => { if (ev.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <div className="quick-theme-pop" role="dialog" aria-label="Theme switcher" onClick={(e) => e.stopPropagation()}>
      <div className="quick-theme-head">
        <span>Theme &amp; Accent</span>
        <button type="button" data-nav onClick={onClose}>✕</button>
      </div>
      <div className="theme-grid compact">
        {THEMES.map((preset) => (
          <button key={preset.id} type="button" data-nav className={`theme-swatch ${th.theme === preset.id ? 'on' : ''}`} onClick={() => persist({ theme: preset.id })}>
            <span className="theme-preview" style={{ background: preset.bg }}>
              <i style={{ background: preset.rail }} /><b style={{ background: preset.surface }} />
            </span>
            <span className="theme-swatch-name">{preset.name}</span>
          </button>
        ))}
      </div>
      <div className="accent-row">
        {ACCENTS.map((ac) => (
          <button key={ac.id} type="button" data-nav className={`accent-dot ${th.accent === ac.id ? 'on' : ''}`} style={{ background: ac.hex }} title={ac.name} aria-label={ac.name} onClick={() => persist({ accent: ac.id })}>
            {th.accent === ac.id && <IconCheck size={16} />}
          </button>
        ))}
      </div>
      <button type="button" data-nav className="chipbtn" onClick={() => { onClose(); navigate('/settings?open=appearance'); }}>
        Appearance settings →
      </button>
    </div>
  );
}

const PROFILE_AVATARS = ['🎬', '🍿', '🧸', '🦊', '🚀', '🎮', '👑', '🌟'] as const;
const PROFILE_COLORS = ['#FF2E5B', '#8B5CF6', '#38BDF8', '#10B981', '#F59E0B', '#EC4899'] as const;

export function App(): JSX.Element {
  const player = useStoreSelector(ui, (s) => s.player);
  const connected = useStoreSelector(ui, (s) => s.connected);
  const chain = useStoreSelector(ui, (s) => s.chain);
  const remote = useStoreSelector(ui, (s) => s.remote);
  useLang();
  const route = useRoute();
  const routeRef = useRef(route);
  routeRef.current = route;
  const [themeOpen, setThemeOpen] = useState(false);
  const [profileOpen, setProfileOpen] = useState(false);
  const [cmdOpen, setCmdOpen] = useState(false);
  const [profilesState, setProfilesState] = useState<ProfilesState | null>(null);
  const [newProfName, setNewProfName] = useState('');
  const [newProfAvatar, setNewProfAvatar] = useState('🍿');
  const [newProfColor, setNewProfColor] = useState('#8B5CF6');
  const [newProfKids, setNewProfKids] = useState(false);
  const [profBusy, setProfBusy] = useState(false);
  const [castOffer, setCastOffer] = useState<{ from: { id: string; name: string }; stream: CastStream } | null>(null);
  const [pinPrompt, setPinPrompt] = useState(false);
  const [pinInput, setPinInput] = useState('');
  const [pinErr, setPinErr] = useState('');
  const [warp, setWarp] = useState({ running: false, connecting: false });
  const [warpOffAsk, setWarpOffAsk] = useState(false);

  const modalRefs = useRef({ themeOpen, profileOpen, cmdOpen, castOffer, warpOffAsk });
  modalRefs.current = { themeOpen, profileOpen, cmdOpen, castOffer, warpOffAsk };
  const wsSend = useRef<((msg: unknown) => void) | null>(null);

  useEffect(() => { if (castOffer) void import('./player').catch(() => undefined); }, [castOffer]);

  const toggleWarp = async (): Promise<void> => {
    if (warp.connecting) { toast('WARP is connecting…', 'info'); return; }
    if (warp.running) { setWarpOffAsk(true); return; }
    setWarp({ running: false, connecting: true });
    try {
      const s = await api.warp.start();
      await api.settings.save({ warpCli: true }).catch(() => undefined);
      setWarp({ running: Boolean(s.running), connecting: false });
      toast('WARP connected', 'ok');
    } catch (err) {
      setWarp({ running: false, connecting: false });
      toast((err as Error).message || 'WARP could not connect', 'error');
    }
  };

  useLayoutEffect(() => {
    return api.ws(
      (type, data) => {
        const fwd = WS_FORWARD[type];
        if (fwd) { window.dispatchEvent(new CustomEvent(fwd, { detail: data })); return; }
        if (type === 'warp:failed') {
          setWarp({ running: false, connecting: false });
          toast(String((data as { message?: string })?.message ?? 'WARP tunnel stopped'), 'error');
          return;
        }
        if (type === 'warp:status') {
          const ws = data as { running?: boolean; connecting?: boolean };
          setWarp({ running: Boolean(ws?.running), connecting: Boolean(ws?.connecting) });
          window.dispatchEvent(new CustomEvent('easyplay:warp', { detail: data }));
          return;
        }
        if (type === 'cast:offer') {
          const offer = data as { from?: { id?: string; name?: string }; stream?: CastStream; trusted?: boolean };
          if (!offer.stream) return;
          void import('./player').catch(() => undefined);
          const from = { id: String(offer.from?.id ?? ''), name: String(offer.from?.name ?? 'another screen') };
          if (offer.trusted) {
            openPlayer(mapCastStreamToPlayerRequest(offer.stream));
          } else {
            setCastOffer({ from, stream: offer.stream });
          }
        }
      },
      (status) => {
        if (status) { ui.set({ connected: true }); return; }
        void api.health().then((h) => ui.set({ connected: Boolean(h?.ok) })).catch(() => ui.set({ connected: false }));
      },
      (send) => {
        wsSend.current = send;
        const me = clientIdentity();
        send({ op: 'register', data: { id: me.id, name: me.name, kind: me.kind } });
      }
    );
  }, []);

  useEffect(() => {
    initThemeFromStorage();
    initTvNative();
    void api.settings.get().then((s) => {
      if (!hasLocalThemeOverrides()) {
        applyThemeState({
          theme: typeof s.theme === 'string' ? s.theme : undefined,
          accent: typeof s.accent === 'string' ? s.accent : undefined,
          uiDensity: typeof s.uiDensity === 'string' ? s.uiDensity : undefined,
          reducedMotion: typeof s.reducedMotion === 'boolean' ? s.reducedMotion : undefined
        }, { persist: false });
      }
    }).catch(() => undefined);

    const prefetchChunks = (): void => {
      void import('./screens/catalog').catch(() => undefined);
      void import('./screens/title').catch(() => undefined);
      void import('./screens/search').catch(() => undefined);
      void import('./screens/settings').catch(() => undefined);
      if (!(typeof __TV_CLASSIC__ !== 'undefined' && __TV_CLASSIC__)) {
        void import('./player').catch(() => undefined);
        void loadHls().catch(() => undefined);
      }
    };
    const ric = (window as unknown as { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number; cancelIdleCallback?: (id: number) => void });
    let idleTimer = 0;
    let idleCbId = 0;
    if (typeof ric.requestIdleCallback === 'function') {
      idleCbId = ric.requestIdleCallback(prefetchChunks, { timeout: 800 });
    } else {
      idleTimer = window.setTimeout(prefetchChunks, 600);
    }

    let healthHydrated = false;
    let warpHydrated = false;
    let profilesHydrated = false;
    const onHealthEv = (ev: Event): void => {
      const h = (ev as CustomEvent<{ ok?: boolean; pinRequired?: boolean; authenticated?: boolean }>).detail;
      if (!h) return;
      healthHydrated = true;
      if (h.ok) ui.set({ connected: true });
      if (h.pinRequired && h.authenticated === false) setPinPrompt(true);
    };
    const fetchBootMeta = (): void => {
      if (!healthHydrated) {
        void api.health().then((h) => {
          healthHydrated = true;
          if (h?.ok) ui.set({ connected: true });
          if (h.pinRequired && h.authenticated === false) setPinPrompt(true);
        }).catch(() => undefined);
      }
      if (!IS_BYO_SOURCES && !warpHydrated) {
        void api.warp.status().then((s) => { warpHydrated = true; setWarp({ running: Boolean(s.running), connecting: false }); }).catch(() => undefined);
      }
      if (!profilesHydrated) {
        void api.profiles.list().then((p) => { profilesHydrated = true; setProfilesState(p); }).catch(() => undefined);
      }
    };
    let metaFallbackTimer = 0;
    if (routeRef.current !== '/home') {
      fetchBootMeta();
    } else {
      metaFallbackTimer = window.setTimeout(fetchBootMeta, 4000);
    }

    const onWarpEvent = (ev: Event): void => {
      const ws = (ev as CustomEvent<{ running?: boolean; connecting?: boolean }>).detail;
      if (ws && typeof ws.running === 'boolean') { warpHydrated = true; setWarp({ running: ws.running, connecting: Boolean(ws.connecting) }); }
    };
    const onProfilesEv = (ev: Event): void => {
      const detail = (ev as CustomEvent<ProfilesState>).detail;
      if (detail?.profiles) { profilesHydrated = true; setProfilesState(detail); }
      else void api.profiles.list().then(setProfilesState).catch(() => undefined);
    };
    const onOpenProfiles = (): void => {
      void api.profiles.list().then(setProfilesState).catch(() => undefined);
      setProfileOpen(true);
    };
    const onPinReq = (): void => setPinPrompt(true);
    const onBack = (ev: Event): void => {
      if (ev.defaultPrevented) return;
      const m = modalRefs.current;
      if (m.cmdOpen) { setCmdOpen(false); ev.preventDefault(); return; }
      if (m.profileOpen) { setProfileOpen(false); ev.preventDefault(); return; }
      if (m.themeOpen) { setThemeOpen(false); ev.preventDefault(); return; }
      if (m.castOffer) { setCastOffer(null); ev.preventDefault(); return; }
      if (m.warpOffAsk) { setWarpOffAsk(false); ev.preventDefault(); return; }
      if (ui.get().menu) { closeMenu(); ev.preventDefault(); return; }
      if (ui.get().player) { closePlayer(); ev.preventDefault(); return; }
      if (routeRef.current !== '/home') { navigate('/home'); ev.preventDefault(); return; }
      if (exitTvAppIfSupported()) ev.preventDefault();
    };
    const onKeySearch = (ev: KeyboardEvent): void => {
      if (ui.get().player) return;
      if (ev.key === 'Escape') {
        const m = modalRefs.current;
        if (m.cmdOpen) { setCmdOpen(false); ev.preventDefault(); return; }
        if (m.profileOpen) { setProfileOpen(false); ev.preventDefault(); return; }
        if (m.themeOpen) { setThemeOpen(false); ev.preventDefault(); return; }
        if (m.warpOffAsk) { setWarpOffAsk(false); ev.preventDefault(); return; }
        if (m.castOffer) { setCastOffer(null); ev.preventDefault(); return; }
      }
      const k = ev.key.toLowerCase();
      if (k === 'k' && (ev.ctrlKey || ev.metaKey)) { ev.preventDefault(); setCmdOpen((o) => !o); return; }
      if (ev.key !== '/' || ev.ctrlKey || ev.metaKey || ev.altKey) return;
      const tag = (ev.target as HTMLElement | null)?.tagName?.toLowerCase() ?? '';
      if (tag !== 'input' && tag !== 'textarea' && tag !== 'select') { ev.preventDefault(); navigate('/search'); }
    };
    const onNext = (ev: Event): void => {
      const detail = (ev as CustomEvent<PlayerRequest>).detail;
      if (detail) openPlayer(detail);
    };

    const onWebOSRelaunch = (ev: Event): void => {
      const detail = (ev as CustomEvent<{ route?: string; url?: string }>).detail;
      if (detail?.route && detail.route.startsWith('/')) navigate(detail.route);
      else if (detail?.url && /^https?:\/\//i.test(detail.url)) navigate(`/play?u=${encodeURIComponent(detail.url)}`);
    };

    window.addEventListener('easyplay:health', onHealthEv);
    window.addEventListener('easyplay:warp', onWarpEvent);
    window.addEventListener('easyplay:profiles', onProfilesEv);
    window.addEventListener('easyplay:open-profiles', onOpenProfiles);
    window.addEventListener('easyplay:pin-required', onPinReq);
    window.addEventListener('easyplay:back', onBack);
    window.addEventListener('keydown', onKeySearch);
    window.addEventListener('easyplay:playnext', onNext);
    document.addEventListener('webOSRelaunch', onWebOSRelaunch);
    const unNav = initSpatialNav();

    const handleDeepLink = (raw: string): void => {
      const target = parseIncomingDeepLinkRoute(raw);
      if (target) navigate(target);
    };
    const onDeepLinkEv = (ev: Event): void => {
      const detail = (ev as CustomEvent<string | { url?: string }>).detail;
      const raw = typeof detail === 'string' ? detail : (detail && typeof detail.url === 'string' ? detail.url : '');
      if (raw) {
        const pw = window as unknown as { __easyplayPendingDeepLink?: string };
        if (pw.__easyplayPendingDeepLink === raw) delete pw.__easyplayPendingDeepLink;
        handleDeepLink(raw);
      }
    };
    window.addEventListener('easyplay:deeplink', onDeepLinkEv);
    const pendingWin = window as unknown as { __easyplayPendingDeepLink?: string };
    if (typeof pendingWin.__easyplayPendingDeepLink === 'string' && pendingWin.__easyplayPendingDeepLink.trim()) {
      const pendingRaw = pendingWin.__easyplayPendingDeepLink.trim();
      delete pendingWin.__easyplayPendingDeepLink;
      handleDeepLink(pendingRaw);
    }

    const desktop = isDesktop() ? desktopBridge() : null;
    let unDrop: (() => void) | undefined;
    if (desktop) {
      unDrop = desktop.onLocalDrop?.((files) => {
        if (!files || !files.length) return;
        const first = files.find((f) => !/\.(srt|vtt|ass|ssa)$/i.test(f.name)) || files[0];
        const dir = parentDirOf(first.path);
        if (!dir) { navigate('/local'); return; }
        void api.local
          .addFolder(dir, first.path)
          .then(async (addRes) => {
            if (addRes.matchedItem) return addRes.matchedItem;
            const res = await api.local.items(true);
            const list = res.items || [];
            const wantLower = first.name.toLowerCase();
            return (
              list.find((it) => it.name === first.name) ||
              list.find((it) => it.name.toLowerCase() === wantLower)
            );
          })
          .then((match) => {
            if (match) {
              const subtitles: SiteSubtitle[] = (match.subtitles || []).map((s) => ({
                label: s.label,
                url: resolveLocalUrl(s.url)
              }));
              openPlayer({
                url: resolveLocalUrl(match.streamUrl),
                title: match.title || match.name,
                name: match.title || match.name,
                site: 'Local Media',
                type: localMediaStreamType(match.ext || match.name),
                season: match.season,
                episode: match.episode,
                subtitles: subtitles.length ? subtitles : undefined
              });
              toast(`Playing ${match.title || match.name}`, 'ok');
            } else {
              toast(`Added folder; open "${first.name}" from Local Media`, 'info');
              navigate('/local');
            }
          })
          .catch(() => navigate('/local'));
      });
      desktop.onSiteStream((stream) => {
        const curChain = ui.get().chain;
        if (curChain.active) ui.set({ chain: { ...curChain, active: false } });
        openPlayer({ ...stream, type: stream.type as PlayerRequest['type'], site: stream.site || 'site-browser' });
        toast(`Playing from ${stream.title.split('·').pop()?.trim() ?? 'site'}`, 'ok');
      });
      desktop.onChainProgress((p) => ui.set({ chain: { active: true, idx: p.idx, total: p.total, host: p.host } }));
      desktop.onChainDone((d) => {
        const curChain = ui.get().chain;
        if (curChain.active) ui.set({ chain: { ...curChain, active: false } });
        if (!d.ok && !d.canceled) toast('No site in the chain had a working stream — try another title later', 'error');
      });
      desktop.onRaceProgress?.((p) => window.dispatchEvent(new CustomEvent('easyplay:race', { detail: p })));
      desktop.onDeepLink?.(handleDeepLink);
    }

    const w = window as unknown as { __epNativeSiteStream?: (s: Record<string, unknown>) => void };
    w.__epNativeSiteStream = (s) => {
      const str = (k: string): string | undefined => (s[k] ? String(s[k]) : undefined);
      openPlayer({
        url: String(s.url ?? ''), title: String(s.title ?? 'easyPLAY'), type: s.type as PlayerRequest['type'],
        headers: s.headers as Record<string, string> | undefined, subtitles: s.subtitles as SiteSubtitle[] | undefined,
        site: str('site') ?? 'site-browser', siteUrl: str('siteUrl'), pageUrl: str('pageUrl'),
        imdb: str('imdb'), tmdb: str('tmdb'), name: str('name'), poster: str('poster'), backdrop: str('backdrop'),
        season: typeof s.season === 'number' ? s.season : undefined,
        episode: typeof s.episode === 'number' ? s.episode : undefined,
        anime: Boolean(s.anime), qualityHint: str('qualityHint'),
        ttfbMs: typeof s.ttfbMs === 'number' ? s.ttfbMs : undefined
      });
      if (routeRef.current.startsWith('/browse')) {
        if (window.history.length > 1) window.history.back(); else navigate('/home');
      }
    };

    const onWinDragOver = (ev: DragEvent): void => {
      if (ev.dataTransfer?.types && Array.from(ev.dataTransfer.types).indexOf('Files') >= 0) ev.preventDefault();
    };
    const onWinDrop = (ev: DragEvent): void => {
      if (routeRef.current.startsWith('/local')) return;
      const files = ev.dataTransfer?.files;
      if (!files || !files.length) return;
      ev.preventDefault();
      void import('./screens/local').then((m) => m.playDroppedBrowserFiles(files)).catch(() => undefined);
    };
    window.addEventListener('dragover', onWinDragOver);
    window.addEventListener('drop', onWinDrop);

    const focusTimer = window.setTimeout(() => document.querySelector<HTMLElement>('[data-nav]')?.focus(), 50);
    return () => {
      if (idleTimer) window.clearTimeout(idleTimer);
      if (idleCbId) ric.cancelIdleCallback?.(idleCbId);
      if (metaFallbackTimer) window.clearTimeout(metaFallbackTimer);
      window.clearTimeout(focusTimer);
      unDrop?.();
      window.removeEventListener('dragover', onWinDragOver);
      window.removeEventListener('drop', onWinDrop);
      delete w.__epNativeSiteStream;
      unNav();
      window.removeEventListener('easyplay:health', onHealthEv);
      window.removeEventListener('easyplay:warp', onWarpEvent);
      window.removeEventListener('easyplay:profiles', onProfilesEv);
      window.removeEventListener('easyplay:open-profiles', onOpenProfiles);
      window.removeEventListener('easyplay:pin-required', onPinReq);
      window.removeEventListener('easyplay:back', onBack);
      window.removeEventListener('keydown', onKeySearch);
      window.removeEventListener('easyplay:playnext', onNext);
      window.removeEventListener('easyplay:deeplink', onDeepLinkEv);
      document.removeEventListener('webOSRelaunch', onWebOSRelaunch);
    };
  }, []);

  const verifyPin = (): void => {
    void api.auth.verify(pinInput)
      .then((r) => {
        if (r.ok) { setStoredPin(pinInput); setPinPrompt(false); window.location.reload(); }
        else setPinErr('Incorrect PIN');
      })
      .catch((err) => setPinErr((err as Error).message));
  };

  const answerCast = (accept: boolean, always = false): void => {
    if (!castOffer) return;
    const offer = castOffer;
    setCastOffer(null);
    wsSend.current?.({ op: 'cast:answer', data: { to: offer.from.id, accept, ...(always ? { always: true } : {}) } });
    if (accept) {
      openPlayer(mapCastStreamToPlayerRequest(offer.stream));
    }
  };

  const switchProfile = async (id: string): Promise<void> => {
    setProfBusy(true);
    try {
      const next = await api.profiles.activate(id);
      setProfilesState(next);
      clearApiCache();
      window.dispatchEvent(new CustomEvent('easyplay:profiles', { detail: next }));
      window.dispatchEvent(new CustomEvent('easyplay:continue'));
      window.dispatchEvent(new CustomEvent('easyplay:mylist'));
      window.dispatchEvent(new CustomEvent('easyplay:watched'));
      setProfileOpen(false);
      toast(`Switched to ${next.active.name}${next.active.kids ? ' (Kids Mode)' : ''}`, 'ok');
    } catch (err) {
      toast((err as Error).message || 'Could not switch profile', 'error');
    } finally {
      setProfBusy(false);
    }
  };

  const createProfile = async (): Promise<void> => {
    const name = newProfName.trim();
    if (!name) { toast('Enter a profile name', 'error'); return; }
    setProfBusy(true);
    try {
      const res = await api.profiles.create({ name, avatar: newProfAvatar, color: newProfColor, kids: newProfKids });
      setProfilesState({ activeId: res.activeId, active: res.active, profiles: res.profiles });
      setNewProfName('');
      setNewProfKids(false);
      toast(`Created profile "${res.created.name}"`, 'ok');
    } catch (err) {
      toast((err as Error).message || 'Could not create profile', 'error');
    } finally {
      setProfBusy(false);
    }
  };

  const removeProfile = async (id: string): Promise<void> => {
    setProfBusy(true);
    try {
      const next = await api.profiles.remove(id);
      setProfilesState(next);
      window.dispatchEvent(new CustomEvent('easyplay:profiles', { detail: next }));
      toast('Profile deleted', 'info');
    } catch (err) {
      toast((err as Error).message || 'Could not delete profile', 'error');
    } finally {
      setProfBusy(false);
    }
  };

  const activeProfile = profilesState?.active ?? null;
  const warpClass = warp.connecting ? 'connecting' : warp.running ? 'on' : '';
  const warpTitle = warp.connecting ? 'WARP connecting…' : warp.running ? 'WARP is on' : 'Turn WARP on';

  useEffect(() => {
    const root = document.documentElement;
    if (player) {
      root.classList.add('player-open');
    } else {
      root.classList.remove('player-open');
      root.classList.remove('native-video-active');
    }
    return () => {
      root.classList.remove('player-open');
    };
  }, [Boolean(player)]);

  return (
    <div className="app">
      {!connected && !isStandaloneMode() && !route.startsWith('/browse') && (
        <OfflineBanner showSettingsBtn={!isDesktop() && !route.startsWith('/settings')} />
      )}
      <aside className="rail">
        <button className="brand" data-nav onClick={() => navigate('/home')} title="easyPLAY"><Logo /></button>
        <button className="rail-search" data-nav title={t('nav.search')} aria-label={t('nav.search')} onClick={() => navigate('/search')}>
          <IconSearch size={20} />
        </button>
        {NAV.map((n) => (
          <button
            key={n.hash}
            className={`rail-item ${route.startsWith(n.hash) ? 'on' : ''}`}
            data-nav
            onMouseEnter={() => prefetchRoute(n.hash)}
            onFocus={() => prefetchRoute(n.hash)}
            onClick={() => navigate(n.hash)}
          >
            <n.icon size={22} /><span>{t(n.key)}</span>
          </button>
        ))}
        <div className="rail-spacer" />
        <button
          className={`rail-util rail-theme ${route.startsWith('/debrid') ? 'on' : ''}`}
          data-nav
          title="Debrid Cloud Manager"
          aria-label="Debrid Cloud Manager"
          onMouseEnter={() => prefetchRoute('/debrid')}
          onFocus={() => prefetchRoute('/debrid')}
          onClick={() => navigate('/debrid')}
        >
          <svg width={19} height={19} viewBox="0 0 24 24" fill="currentColor" aria-hidden>
            <path d="M19.35,10.04C18.67,6.59 15.64,4 12,4 9.11,4 6.6,5.64 5.35,8.04 2.34,8.36 0,10.91 0,14c0,3.31 2.69,6 6,6h13c2.76,0 5,-2.24 5,-5 0,-2.64 -2.05,-4.78 -4.65,-4.96z" />
          </svg>
        </button>
        <button
          className={`rail-util rail-profile ${profileOpen ? 'on' : ''} ${activeProfile?.kids ? 'is-kids' : ''}`}
          style={activeProfile?.color ? { borderColor: activeProfile.color } : undefined}
          data-nav
          title={activeProfile ? `Profile: ${activeProfile.name}${activeProfile.kids ? ' (Kids)' : ''}` : 'Switch Profile'}
          aria-label="Switch Profile"
          onClick={() => { void api.profiles.list().then(setProfilesState).catch(() => undefined); setProfileOpen(true); }}
        >
          <span>{activeProfile?.avatar || '🎬'}</span>
        </button>
        <button className={`rail-util rail-theme ${themeOpen ? 'on' : ''}`} data-nav title="Theme & Accent" aria-label="Theme & Accent" onClick={() => setThemeOpen((o) => !o)}>
          <IconPalette size={19} />
        </button>
        {!IS_BYO_SOURCES && (
          <button className={`rail-util rail-warp ${warpClass}`} data-nav title={warpTitle} aria-label="WARP" onClick={() => void toggleWarp()}>
            {warp.running ? <IconShieldCheck size={20} /> : <IconShield size={20} />}
          </button>
        )}
        <button className={`rail-item rail-util rail-gear ${route.startsWith('/settings') ? 'on' : ''}`} data-nav onClick={() => navigate('/settings')} title={t('nav.settings')} aria-label={t('nav.settings')}>
          <IconGear size={21} /><span className="sr-only">{t('nav.settings')}</span>
        </button>
      </aside>

      <main>
        <header className="mobile-top">
          <button className="brand-inline" data-nav onClick={() => navigate('/home')} title="easyPLAY" aria-label="easyPLAY"><Logo /></button>
          <button className="mobile-search-pill" data-nav title={t('nav.search')} aria-label={t('nav.search')} onClick={() => navigate('/search')}>
            <IconSearch size={18} /><span>{t('nav.search')}</span>
          </button>
          <button
            className={`mobile-icon-btn ${route.startsWith('/debrid') ? 'on' : ''}`}
            data-nav
            title="Debrid Cloud Manager"
            aria-label="Debrid Cloud Manager"
            onClick={() => navigate('/debrid')}
          >
            <svg width={18} height={18} viewBox="0 0 24 24" fill="currentColor" aria-hidden>
              <path d="M19.35,10.04C18.67,6.59 15.64,4 12,4 9.11,4 6.6,5.64 5.35,8.04 2.34,8.36 0,10.91 0,14c0,3.31 2.69,6 6,6h13c2.76,0 5,-2.24 5,-5 0,-2.64 -2.05,-4.78 -4.65,-4.96z" />
            </svg>
          </button>
          <button
            className={`mobile-icon-btn mobile-profile-btn ${activeProfile?.kids ? 'is-kids' : ''}`}
            style={activeProfile?.color ? { borderColor: activeProfile.color } : undefined}
            data-nav
            title={activeProfile ? `Profile: ${activeProfile.name}` : 'Switch Profile'}
            aria-label="Switch Profile"
            onClick={() => { void api.profiles.list().then(setProfilesState).catch(() => undefined); setProfileOpen(true); }}
          >
            <span>{activeProfile?.avatar || '🎬'}</span>
          </button>
          <button className={`mobile-icon-btn ${themeOpen ? 'on' : ''}`} data-nav title="Theme & Accent" aria-label="Theme & Accent" onClick={() => setThemeOpen((o) => !o)}>
            <IconPalette size={18} />
          </button>
          {!IS_BYO_SOURCES && (
            <button className={`mobile-icon-btn rail-warp ${warpClass}`} data-nav title={warpTitle} aria-label="WARP" onClick={() => void toggleWarp()}>
              {warp.running ? <IconShieldCheck size={18} /> : <IconShield size={18} />}
            </button>
          )}
          <button className={`mobile-settings-btn ${route.startsWith('/settings') ? 'on' : ''}`} data-nav onClick={() => navigate('/settings')} title={t('nav.settings')} aria-label={t('nav.settings')}>
            <IconGear size={18} />
          </button>
        </header>
        <ErrorBoundary resetKey={route}>
          <Suspense fallback={<RouteSkeleton />}><Route /></Suspense>
        </ErrorBoundary>
      </main>

      {player && (
        <ErrorBoundary onReset={closePlayer}>
          <Suspense fallback={<div className="player"><div className="p-curtain"><div className="curtain-rings"><span className="ring-a" /><span className="ring-b" /></div></div></div>}>
            <Player
              key={`${player.url}|${player.imdb ?? ''}|${player.season ?? 0}|${player.episode ?? 0}|${player.channelId ?? ''}|${player.partyCode ?? ''}`}
              req={player}
              onClose={closePlayer}
            />
          </Suspense>
        </ErrorBoundary>
      )}

      <MenuHost />

      {chain.active && !player && (
        <div className="chain-hud">
          <span className="chain-dot" />
          <span><b>Auto-play</b> — trying <b>{chain.host}</b> ({chain.idx + 1}/{chain.total})</span>
          <button data-nav onClick={() => desktopBridge()?.cancelChain()}>Cancel</button>
        </div>
      )}

      {remote && (
        <div className="remote-bar">
          <span className="muted small">∞ {remote.name}</span>
          {([['play', '▶'], ['pause', '⏸'], ['seek', '−10s', -10], ['seek', '+10s', 10]] as const).map(([action, lbl, value]) => (
            <button key={lbl} data-nav onClick={() => sendToServer({ op: 'remote', data: { to: remote.id, action, ...(value !== undefined ? { value } : {}) } })}>
              {lbl}
            </button>
          ))}
          <div className="row-spacer" />
          <button data-nav onClick={() => { sendToServer({ op: 'remote', data: { to: remote.id, action: 'stop' } }); ui.set({ remote: null }); toast('Stopped casting', 'info'); }}>
            Stop
          </button>
        </div>
      )}

      {castOffer && (
        <div className="menu-scrim">
          <div className="cast-ask">
            <h2>Cast from {castOffer.from.name}?</h2>
            <p className="muted">{castOffer.stream.title}</p>
            <div className="toolbar">
              <button className="primary" data-nav onClick={() => answerCast(true)}>Play</button>
              <button data-nav onClick={() => answerCast(true, true)}>Always allow</button>
              <button data-nav onClick={() => answerCast(false)}>Decline</button>
            </div>
          </div>
        </div>
      )}

      {warpOffAsk && (
        <div className="menu-scrim" onClick={() => setWarpOffAsk(false)}>
          <div className="cast-ask" onClick={(e) => e.stopPropagation()}>
            <h2>Turn WARP off?</h2>
            <p className="muted">Web pages and streams will use your real connection.</p>
            <div className="toolbar">
              <button data-nav onClick={() => setWarpOffAsk(false)}>Cancel</button>
              <button className="primary" data-nav onClick={() => {
                setWarpOffAsk(false);
                void api.warp.stop()
                  .then(async () => { await api.settings.save({ warpCli: false }).catch(() => undefined); setWarp({ running: false, connecting: false }); toast('WARP turned off', 'info'); })
                  .catch((err) => toast((err as Error).message, 'error'));
              }}>Turn off</button>
            </div>
          </div>
        </div>
      )}

      {pinPrompt && (
        <div className="menu-scrim">
          <div className="cast-ask pin-modal">
            <h2>Server PIN required</h2>
            <p className="muted">Enter the LAN Access PIN shown in Settings → Connection on the host PC.</p>
            <div className="toolbar" style={{ justifyContent: 'center' }}>
              <input
                data-nav="native"
                type="password"
                autoFocus
                placeholder="Access PIN"
                value={pinInput}
                onChange={(e) => { setPinInput(e.target.value); if (pinErr) setPinErr(''); }}
                onKeyDown={(e) => { if (e.key === 'Enter') { e.stopPropagation(); verifyPin(); } }}
              />
              <button className="primary" data-nav onClick={verifyPin}>Unlock</button>
            </div>
            {pinErr && <p className="muted small" style={{ color: 'var(--accent2)' }}>{pinErr}</p>}
            {getStoredPin() && <button data-nav onClick={() => { setStoredPin(''); setPinInput(''); }}>Clear saved PIN</button>}
          </div>
        </div>
      )}

      {themeOpen && (
        <div className="menu-scrim" style={{ background: 'transparent', backdropFilter: 'none' }} onClick={() => setThemeOpen(false)}>
          <QuickThemePopover onClose={() => setThemeOpen(false)} />
        </div>
      )}

      {profileOpen && (
        <div className="menu-scrim" onClick={() => setProfileOpen(false)}>
          <div className="cast-ask profile-modal" onClick={(e) => e.stopPropagation()}>
            <div className="row-head" style={{ marginBottom: 12 }}>
              <h2 style={{ margin: 0 }}>Who&apos;s Watching?</h2>
              <button data-nav className="chipbtn" onClick={() => setProfileOpen(false)}>Close</button>
            </div>
            <p className="muted small" style={{ marginTop: 0 }}>
              Each profile keeps its own My List, Continue Watching, Watched checkmarks, and Favorites. Kids Mode hides adult sources.
            </p>
            <div className="profile-grid">
              {(profilesState?.profiles ?? []).map((p) => {
                const isActive = p.id === profilesState?.activeId;
                return (
                  <div key={p.id} className={`profile-card ${isActive ? 'on' : ''}`}>
                    <button
                      data-nav
                      className="profile-pick"
                      disabled={profBusy}
                      onClick={() => void switchProfile(p.id)}
                    >
                      <span className="profile-avatar" style={{ borderColor: p.color }}>{p.avatar}</span>
                      <span className="profile-name">{p.name}</span>
                      {p.kids && <span className="profile-kids-tag">KIDS</span>}
                      {isActive && <span className="profile-active-tag"><IconCheck size={13} /> Active</span>}
                    </button>
                    {p.id !== 'default' && (
                      <button
                        data-nav
                        className="profile-del"
                        title={`Delete ${p.name}`}
                        disabled={profBusy}
                        onClick={() => void removeProfile(p.id)}
                      >
                        ✕
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
            <div className="profile-create">
              <div className="muted small" style={{ marginBottom: 6 }}>Add household profile</div>
              <div className="toolbar" style={{ flexWrap: 'wrap', marginBottom: 8 }}>
                <input
                  data-nav="native"
                  placeholder="Profile name (e.g. Kids, Guest)"
                  value={newProfName}
                  onChange={(e) => setNewProfName(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter') { e.stopPropagation(); void createProfile(); } }}
                />
                <button
                  data-nav
                  className={`chipbtn ${newProfKids ? 'on' : ''}`}
                  onClick={() => {
                    const next = !newProfKids;
                    setNewProfKids(next);
                    if (next) { setNewProfAvatar('🧸'); setNewProfColor('#38BDF8'); }
                  }}
                >
                  {newProfKids ? '🧸 Kids Mode: ON' : 'Kids Mode: OFF'}
                </button>
                <button data-nav className="primary" disabled={profBusy || !newProfName.trim()} onClick={() => void createProfile()}>
                  Create
                </button>
              </div>
              <div className="toolbar" style={{ flexWrap: 'wrap' }}>
                {PROFILE_AVATARS.map((av) => (
                  <button key={av} data-nav className={`chipbtn ${newProfAvatar === av ? 'on' : ''}`} onClick={() => setNewProfAvatar(av)}>{av}</button>
                ))}
                {PROFILE_COLORS.map((col) => (
                  <button
                    key={col}
                    data-nav
                    className={`profile-swatch ${newProfColor === col ? 'on' : ''}`}
                    style={{ background: col }}
                    aria-label={col}
                    onClick={() => setNewProfColor(col)}
                  />
                ))}
              </div>
            </div>
          </div>
        </div>
      )}

      {cmdOpen && (
        <Suspense fallback={null}>
          <CommandPalette
            open={cmdOpen}
            onClose={() => setCmdOpen(false)}
            profilesState={profilesState}
            onSwitchProfile={(id) => void switchProfile(id)}
            onToggleWarp={() => void toggleWarp()}
          />
        </Suspense>
      )}

      <ToastHost />
    </div>
  );
}
