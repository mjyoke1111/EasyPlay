import { Component, Suspense, lazy, useEffect, useLayoutEffect, useRef, useState, type ComponentType, type ErrorInfo, type ReactNode } from 'react';
import * as ReactHostNs from 'react';
import * as ReactJsxHostNs from 'react/jsx-runtime';
import {
  APP_VERSION,
  cleanHost,
  cleanSubtitleQuery,
  continueTitle,
  convertSubtitleTextToVtt,
  decodeSubtitleBytes,
  DEFAULT_PLAYER_BAR_PINS,
  detectStreamType,
  findActiveSubtitleCue,
  inferHeightFromBandwidth,
  isAudioLabel,
  localMediaStreamType,
  normalizeAndConvertSubtitleToVtt,
  normalizeNavTabs,
  normalizePlayerBarPins,
  normalizeStartTab,
  parseStreamMetaTags,
  parseSubtitleCues,
  PLAYER_BAR_CONTROL_IDS,
  qrSvg,
  subLangMatches,
  type NavTabConfig,
  type SiteSubtitle
} from '@easyplay/core';
import * as ApiHostNs from './api';
import * as ThemeHostNs from './theme';
import * as StoreHostNs from './store';
import * as UxHelpersHostNs from './ux-helpers';
import * as NavHostNs from './nav';
import * as TvNativeHostNs from './tv-native';
import * as TvVendorHostNs from './tv-vendor';
import * as I18nHostNs from './i18n';
import * as IconsHostNs from './icons';
import * as StorageHostNs from './storage';
import * as PlayerDspHostNs from './player-dsp';
import * as PlayerHelpersHostNs from './player/helpers';
import * as PlayerPillsHostNs from './components/PlayerPills';
import {
  api, isDesktop, desktopBridge, getPlatformInfo, isStandaloneMode, nativeAndroidBridge, serverBase, clientIdentity, clearApiCache,
  setStoredPin, type CastStream, type PlayerRequest, type ProfilesState, type UpdateCheckResult
} from './api';
import { normalizePartyCode } from './player/party-utils';
import { initThemeFromStorage, applyThemeState, hasLocalThemeOverrides } from './theme';
import { useStoreSelector, ui, useRoute, navigate, closePlayer, openPlayer, closeMenu, toast } from './store';
import { clearDismissedUpdate, mergeUpdateNotices, UPDATE_RELEASE_URL } from './update-notice';
import { mapCastStreamToPlayerRequest, parseIncomingDeepLinkRoute, parseTitleRoute } from './ux-helpers';
import { initSpatialNav, exitTvAppIfSupported } from './nav';
import { initTvNative, iosNativeBridge } from './tv-native';
import { loadHls, loadTvPlayer } from './tv-vendor';
import { Home } from './screens/home';
import { MenuHost } from './menu';
import {
  AppNavChrome, AppOverlayModals, IS_BYO_SOURCES, MobileHeaderBar,
  OfflineBanner, ProfilePickerModal, ToastHost
} from './components/AppChrome';

const TV_CLASSIC_BOOT = typeof __TV_CLASSIC__ !== 'undefined' && __TV_CLASSIC__;

function ensureTvPlayerHost(): void {
  if (!TV_CLASSIC_BOOT || typeof window === 'undefined') return;
  const w = window as unknown as { __EP_TV_HOST?: Record<string, unknown> };
  if (w.__EP_TV_HOST) return;
  w.__EP_TV_HOST = {
    react: { ...ReactHostNs, default: (ReactHostNs as { default?: unknown }).default ?? ReactHostNs },
    'react/jsx-runtime': ReactJsxHostNs,
    '@easyplay/core': {
      cleanHost,
      cleanSubtitleQuery,
      continueTitle,
      convertSubtitleTextToVtt,
      decodeSubtitleBytes,
      DEFAULT_PLAYER_BAR_PINS,
      detectStreamType,
      findActiveSubtitleCue,
      inferHeightFromBandwidth,
      isAudioLabel,
      normalizeAndConvertSubtitleToVtt,
      normalizePlayerBarPins,
      parseStreamMetaTags,
      parseSubtitleCues,
      PLAYER_BAR_CONTROL_IDS,
      qrSvg,
      subLangMatches
    },
    api: ApiHostNs,
    store: StoreHostNs,
    theme: ThemeHostNs,
    i18n: I18nHostNs,
    icons: IconsHostNs,
    nav: NavHostNs,
    storage: StorageHostNs,
    'tv-native': TvNativeHostNs,
    'tv-vendor': TvVendorHostNs,
    'ux-helpers': UxHelpersHostNs,
    'player-dsp': PlayerDspHostNs,
    'player/helpers': PlayerHelpersHostNs,
    'components/PlayerPills': PlayerPillsHostNs
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function lazyRetry<T extends ComponentType<any>>(fn: () => Promise<{ default: T }>) {
  return lazy(() => fn().catch(async () => { await new Promise<void>((r) => setTimeout(r, 400)); return fn(); }));
}

const Player = lazyRetry(() =>
  (TV_CLASSIC_BOOT ? (ensureTvPlayerHost(), loadTvPlayer()) : import('./player')).then((m) => ({ default: m.Player }))
);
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
const Kids = lazyRetry(() => import('./screens/kids').then((m) => ({ default: m.Kids })));
const Sports = lazyRetry(() => import('./screens/catalog').then((m) => ({ default: m.Sports })));
const Platform = lazyRetry(() => import('./screens/catalog').then((m) => ({ default: m.Platform })));
const CalendarScreen = lazyRetry(() => import('./screens/calendar').then((m) => ({ default: m.CalendarScreen })));
const LocalMedia = lazyRetry(() => import('./screens/local').then((m) => ({ default: m.LocalMedia })));
const DebridScreen = lazyRetry(() => import('./screens/debrid').then((m) => ({ default: m.DebridScreen })));
const MultiViewScreen = lazyRetry(() => import('./screens/multiview').then((m) => ({ default: m.MultiViewScreen })));
const PerfScreen = lazyRetry(() => import('./screens/perf').then((m) => ({ default: m.PerfScreen })));
const ContinueScreen = lazyRetry(() => import('./screens/continue').then((m) => ({ default: m.ContinueScreen })));
// Ctrl/Cmd+K palette is keyboard-only; TV remotes can't open it, so classic TV bundles omit it (cold-boot budget)
const CommandPalette = typeof __TV_CLASSIC__ !== 'undefined' && __TV_CLASSIC__
  ? lazyRetry(() => Promise.resolve({ default: (() => null) as unknown as typeof import('./components/CommandPalette').CommandPalette }))
  : lazyRetry(() => import('./components/CommandPalette').then((m) => ({ default: m.CommandPalette })));

const WS_FORWARD: Record<string, string> = {
  site: 'easyplay:site',
  'site:ready': 'easyplay:site',
  'race:progress': 'easyplay:race',
  'person:enriched': 'easyplay:person-enriched',
  'meta:enriched': 'easyplay:meta-enriched',
  continue: 'easyplay:continue',
  mylist: 'easyplay:mylist',
  watched: 'easyplay:watched',
  profiles: 'easyplay:profiles',
  iptv: 'easyplay:iptv',
  'iptv:check': 'easyplay:iptv-check',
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
  'party:kicked': 'easyplay:party-kicked',
  'party:queue': 'easyplay:party-queue',
  'party:media-change': 'easyplay:party-media-change',
  'party:poll': 'easyplay:party-poll',
  'party:typing': 'easyplay:party-typing',
  'party:activity': 'easyplay:party-activity',
  'party:ended': 'easyplay:party-ended'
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
  const params = new URLSearchParams(route.split('?')[1] ?? '');
  const url = (params.get('u') ?? '').trim();
  const valid = Boolean(url && /^https?:\/\//i.test(url));
  const rawType = params.get('type') ?? undefined;
  const streamType = (['hls', 'dash', 'ts', 'mp4', 'webm'].includes(rawType ?? '') ? rawType : undefined) as PlayerRequest['type'];
  const title = (params.get('t') ?? 'easyPLAY').trim() || 'easyPLAY';
  return (
    <div className="screen" style={{ maxWidth: 640, margin: '40px auto' }}>
      <h2>Open External Stream</h2>
      {valid ? (
        <>
          <p className="muted">Confirm you want to play this external stream link in easyPLAY:</p>
          <p style={{ wordBreak: 'break-all', padding: '10px 14px', background: 'var(--bg2)', borderRadius: 10 }}>
            <strong>{title}</strong>
            <br />
            <code>{url}</code>
          </p>
          <div className="toolbar">
            <button
              className="primary"
              data-nav
              onClick={() => {
                openPlayer({ url, title, type: streamType });
                navigate('/home');
              }}
            >
              Confirm &amp; Play
            </button>
            <button data-nav onClick={() => navigate('/home')}>Cancel</button>
          </div>
        </>
      ) : (
        <>
          <p className="muted">{url ? 'Only http:// and https:// stream links are supported.' : 'This play link has no stream URL in it.'}</p>
          <button data-nav onClick={() => navigate('/home')}>Back to Home</button>
        </>
      )}
    </div>
  );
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

function PartyJoinScreen(): JSX.Element {
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const join = async (): Promise<void> => {
    const clean = normalizePartyCode(code);
    if (clean.length < 4) { toast('Enter a valid room code', 'error'); return; }
    setBusy(true);
    try {
      const room = await api.party.get(clean);
      openPlayer({
        url: room.url,
        title: room.title || `Watch Party ${room.code}`,
        type: room.type,
        headers: room.headers,
        ...(room.media ? room.media : {}),
        partyCode: room.code,
        startSec: room.state?.time || 0
      });
      toast(`Joined Watch Party ${room.code}`, 'ok');
      navigate('/home');
    } catch (err) {
      toast((err as Error).message || `Watch Party ${clean} not found`, 'error');
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="screen">
      <div className="card" style={{ maxWidth: 460, margin: '40px auto', padding: 22 }}>
        <h1 style={{ marginTop: 0, fontSize: '1.35rem' }}>Join a Watch Party</h1>
        <p className="muted" style={{ marginTop: 4, lineHeight: 1.45 }}>
          Enter a 6-character Watch Party code from a friend on any device — phone, PC, web, or Smart TV.
        </p>
        <div className="p-party-join" style={{ marginTop: 14, display: 'flex', gap: 8 }}>
          <input
            data-nav="native"
            placeholder="Enter 6-char code"
            maxLength={12}
            value={code}
            onChange={(e) => setCode(e.target.value.toUpperCase())}
            onKeyDown={(e) => { if (e.key === 'Enter') { e.stopPropagation(); void join(); } }}
            style={{ flex: 1, minWidth: 0 }}
          />
          <button type="button" data-nav className="primary" disabled={busy || !code.trim()} onClick={() => void join()}>
            {busy ? 'Joining…' : 'Join'}
          </button>
        </div>
        <div className="toolbar" style={{ marginTop: 14 }}>
          <button type="button" data-nav onClick={() => navigate('/home')}>Back to Home</button>
        </div>
      </div>
    </div>
  );
}

function PartyLink({ code }: { code: string }): JSX.Element {
  useEffect(() => {
    const clean = normalizePartyCode(code);
    if (!clean) { navigate('/party'); return; }
    void api.party.get(clean)
      .then((room) => {
        openPlayer({
          url: room.url,
          title: room.title || `Watch Party ${room.code}`,
          type: room.type,
          headers: room.headers,
          ...(room.media ? room.media : {}),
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
  if (route === '/party' || route.startsWith('/party?')) return <PartyJoinScreen />;
  if (route.startsWith('/party/')) {
    const code = route.slice('/party/'.length).split('?')[0] ?? '';
    return code ? <PartyLink code={code} /> : <PartyJoinScreen />;
  }
  if (route.startsWith('/import')) return <ImportLink route={route} />;
  if (route.startsWith('/list')) return <ListGrid />;
  if (route.startsWith('/continue')) return <ContinueScreen />;
  if (route.startsWith('/sites')) return <Sites />;
  if (route.startsWith('/iptv')) return <Iptv />;
  if (route.startsWith('/multiview')) return <MultiViewScreen />;
  if (route.startsWith('/local')) return <LocalMedia />;
  if (route.startsWith('/debrid')) return <DebridScreen />;
  if (route.startsWith('/perf')) return <PerfScreen />;
  if (route.startsWith('/calendar')) return <CalendarScreen />;
  if (route.startsWith('/downloads')) return <Downloads />;
  if (route.startsWith('/settings')) return <Settings />;
  if (route.startsWith('/movies')) return <Catalog key="movies" type="movie" />;
  if (route.startsWith('/tvshows')) return <Catalog key="tvshows" type="series" />;
  if (route.startsWith('/anime')) return <Catalog key="anime" type="anime" />;
  if (route.startsWith('/kids')) return <Kids key="kids" />;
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

export function App(): JSX.Element {
  const player = useStoreSelector(ui, (s) => s.player);
  const connected = useStoreSelector(ui, (s) => s.connected);
  const chain = useStoreSelector(ui, (s) => s.chain);
  const remote = useStoreSelector(ui, (s) => s.remote);
  const route = useRoute();
  const baseRoute = route.split('?')[0];
  const routeRef = useRef(route);
  routeRef.current = route;
  const startRouteRef = useRef('/home');
  const mainRef = useRef<HTMLElement | null>(null);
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
  const playerPartyJoinedRef = useRef(false);
  const playerUrlRef = useRef('');
  const playerKeyRef = useRef('');
  if (!player) {
    playerPartyJoinedRef.current = false;
    playerUrlRef.current = '';
    playerKeyRef.current = '';
  } else {
    const nextPartyKey = player.partyCode
      ? `party:${player.partyCode}|${player.imdb ?? ''}|${player.season ?? 0}|${player.episode ?? 0}`
      : `${player.url}|${player.imdb ?? ''}|${player.season ?? 0}|${player.episode ?? 0}|${player.channelId ?? ''}`;
    if (!playerKeyRef.current) {
      playerKeyRef.current = nextPartyKey;
    } else if (playerUrlRef.current === player.url) {
      if (player.partyCode && !playerKeyRef.current.startsWith(`party:${player.partyCode}|`)) {
        playerKeyRef.current = nextPartyKey;
      }
    } else if (!player.partyCode && !playerPartyJoinedRef.current) {
      playerKeyRef.current = nextPartyKey;
    } else if (player.partyCode && !playerKeyRef.current.startsWith(`party:${player.partyCode}|`)) {
      playerKeyRef.current = nextPartyKey;
    }
    playerUrlRef.current = player.url;
  }

  useEffect(() => {
    const onWelcome = (): void => {
      if (ui.get().player) playerPartyJoinedRef.current = true;
    };
    window.addEventListener('easyplay:party-welcome', onWelcome);
    return () => window.removeEventListener('easyplay:party-welcome', onWelcome);
  }, []);

  useLayoutEffect(() => {
    try { window.scrollTo(0, 0); } catch { /* ignore */ }
    if (document.documentElement) document.documentElement.scrollTop = 0;
    if (document.body) document.body.scrollTop = 0;
    if (mainRef.current) mainRef.current.scrollTop = 0;
  }, [baseRoute]);

  useEffect(() => {
    if (!castOffer) return;
    if (TV_CLASSIC_BOOT) { ensureTvPlayerHost(); void loadTvPlayer().catch(() => undefined); }
    else void import('./player').catch(() => undefined);
  }, [castOffer]);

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
        if (type === 'party:welcome' && ui.get().player) {
          playerPartyJoinedRef.current = true;
        }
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
          if (TV_CLASSIC_BOOT) { ensureTvPlayerHost(); void loadTvPlayer().catch(() => undefined); }
          else void import('./player').catch(() => undefined);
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
        window.dispatchEvent(new CustomEvent('easyplay:ws-reconnected'));
      }
    );
  }, []);

  useEffect(() => {
    initThemeFromStorage();
    initTvNative();
    void api.settings.get().then((s) => {
      if (Array.isArray(s.navTabs) || typeof s.startTab === 'string') {
        const tabs = normalizeNavTabs(Array.isArray(s.navTabs) ? (s.navTabs as NavTabConfig[]) : undefined);
        const target = normalizeStartTab(typeof s.startTab === 'string' ? s.startTab : undefined, tabs);
        startRouteRef.current = target;
        const h = window.location.hash;
        if ((!h || h === '#' || h === '#/') && target !== '/home') navigate(target);
      }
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
        if (!nativeAndroidBridge()?.exoLoad && !iosNativeBridge()?.avPlay) {
          void loadHls().catch(() => undefined);
        }
      }
    };
    const saveData = typeof navigator !== 'undefined' && Boolean((navigator as { connection?: { saveData?: boolean } }).connection?.saveData);
    const ric = (window as unknown as { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number; cancelIdleCallback?: (id: number) => void });
    let idleTimer = 0;
    let idleCbId = 0;
    if (!saveData) {
      if (typeof ric.requestIdleCallback === 'function') {
        idleCbId = ric.requestIdleCallback(prefetchChunks, { timeout: 800 });
      } else {
        idleTimer = window.setTimeout(prefetchChunks, 600);
      }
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
    const onSettingsEv = (ev: Event): void => {
      const detail = (ev as CustomEvent<{ navTabs?: NavTabConfig[]; startTab?: string }> | null)?.detail;
      if (detail && (Array.isArray(detail.navTabs) || typeof detail.startTab === 'string')) {
        const tabs = normalizeNavTabs(Array.isArray(detail.navTabs) ? detail.navTabs : undefined);
        startRouteRef.current = normalizeStartTab(typeof detail.startTab === 'string' ? detail.startTab : undefined, tabs);
      }
    };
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
      const startTarget = startRouteRef.current || '/home';
      if (routeRef.current !== startTarget) { navigate(startTarget); ev.preventDefault(); return; }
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
    window.addEventListener('easyplay:settings', onSettingsEv);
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

    const TV_CLASSIC = typeof __TV_CLASSIC__ !== 'undefined' && __TV_CLASSIC__;
    const UPDATE_RECHECK_MS = 5 * 60_000;
    let updateAlive = true;
    let lastUpdateCheckAt = 0;
    let lastUpdateCheckOk = false;
    let toastedDownloadedVer = '';
    const applyIncomingUpdate = (raw: Partial<UpdateCheckResult> | null | undefined, showReadyToast = false): void => {
      if (!updateAlive || !raw) return;
      const prev = ui.get().updateNotice;
      const next = mergeUpdateNotices(prev, raw, APP_VERSION);
      if (!next || (!next.available && !next.downloaded)) return;
      if (next.downloaded && !(prev?.downloaded && prev.latest === next.latest)) {
        clearDismissedUpdate();
      }
      ui.set({ updateNotice: next });
      if (showReadyToast && next.downloaded && next.latest && toastedDownloadedVer !== next.latest) {
        toastedDownloadedVer = next.latest;
        toast(`easyPLAY v${next.latest} is ready — restart to update`, 'ok');
      }
    };

    const desktop = isDesktop() ? desktopBridge() : null;
    let unDrop: (() => void) | undefined;
    let unUpdAvail: (() => void) | undefined;
    let unUpdProg: (() => void) | undefined;
    let unUpdDown: (() => void) | undefined;
    if (desktop) {
      unUpdAvail = desktop.onUpdateAvailable?.((info) => {
        const cur = ui.get().updateNotice;
        const ver = String(info?.version || cur?.latest || '').trim();
        if (!ver && !info?.downloaded) return;
        applyIncomingUpdate({
          ...(cur ?? {}),
          current: APP_VERSION,
          latest: ver || cur?.latest,
          available: info?.available !== false || Boolean(info?.downloaded),
          downloaded: Boolean(info?.downloaded),
          downloadedVersion: info?.downloadedVersion || (info?.downloaded ? ver : undefined),
          ...(typeof info?.downloadPercent === 'number' ? { downloadPercent: info.downloadPercent } : {}),
          url: info?.url || cur?.url || UPDATE_RELEASE_URL
        }, Boolean(info?.downloaded));
      }) || undefined;
      unUpdProg = desktop.onUpdateProgress?.((p) => {
        const cur = ui.get().updateNotice;
        const ver = String(p?.version || cur?.latest || '').trim();
        if (!cur && !ver) return;
        const pct = Math.max(0, Math.min(100, Math.round(Number(p?.percent) || 0)));
        applyIncomingUpdate({
          ...(cur ?? {}),
          current: APP_VERSION,
          latest: ver || cur?.latest,
          available: true,
          downloadPercent: pct,
          url: cur?.url || UPDATE_RELEASE_URL
        });
      }) || undefined;
      unUpdDown = desktop.onUpdateDownloaded?.((info) => {
        const cur = ui.get().updateNotice;
        const ver = String(info?.version || info?.downloadedVersion || cur?.latest || '').trim();
        applyIncomingUpdate({
          ...(cur ?? {}),
          current: APP_VERSION,
          latest: ver || cur?.latest,
          available: true,
          downloaded: true,
          downloadedVersion: info?.downloadedVersion || ver || cur?.latest,
          downloadPercent: 100,
          url: info?.url || cur?.url || UPDATE_RELEASE_URL
        }, true);
      }) || undefined;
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

    const focusTimer = getPlatformInfo().isTv
      ? window.setTimeout(() => document.querySelector<HTMLElement>('[data-nav]')?.focus(), 50)
      : 0;

    const applyNativeUpdatePayload = (st: Record<string, unknown> | null | undefined): void => {
      if (!st || typeof st !== 'object') return;
      const available = Boolean(st.available);
      const downloaded = Boolean(st.downloaded);
      const hasLatest = typeof st.latest === 'string' && Boolean(st.latest.trim());
      if (!available && !downloaded && !hasLatest) return;
      applyIncomingUpdate({
        current: typeof st.current === 'string' ? st.current : undefined,
        latest: typeof st.latest === 'string' ? st.latest : undefined,
        available: available || downloaded,
        url: typeof st.releaseUrl === 'string' ? st.releaseUrl : (typeof st.url === 'string' ? st.url : undefined),
        error: typeof st.error === 'string' && st.error ? st.error : undefined,
        downloaded,
        downloadedVersion: typeof st.downloadedVersion === 'string' ? st.downloadedVersion : undefined,
        ...(typeof st.downloadPercent === 'number' ? { downloadPercent: st.downloadPercent } : {})
      }, downloaded);
    };
    const syncNativeUpdateStatus = (): void => {
      if (TV_CLASSIC) return;
      const raw = nativeAndroidBridge()?.getUpdateStatus?.();
      if (!raw) return;
      try {
        applyNativeUpdatePayload(JSON.parse(raw) as Record<string, unknown>);
      } catch { /* ignore */ }
    };
    const onNativeUpdateEvent = (ev: Event): void => {
      if (TV_CLASSIC) return;
      const detail = (ev as CustomEvent<unknown>).detail;
      if (typeof detail === 'string') {
        try { applyNativeUpdatePayload(JSON.parse(detail) as Record<string, unknown>); } catch { /* ignore */ }
      } else if (detail && typeof detail === 'object') {
        applyNativeUpdatePayload(detail as Record<string, unknown>);
      } else {
        syncNativeUpdateStatus();
      }
    };
    if (!TV_CLASSIC) window.addEventListener('easyplay:update', onNativeUpdateEvent);

    const runUpdateCheck = (): void => {
      lastUpdateCheckAt = Date.now();
      syncNativeUpdateStatus();
      void api.update.check(false).then((res) => {
        if (!updateAlive) return;
        lastUpdateCheckOk = !res?.error;
        if (res && (res.available || res.latest)) applyIncomingUpdate(res);
      }).catch(() => {
        lastUpdateCheckOk = false;
      });
    };
    const onVisUpdate = (): void => {
      if (document.visibilityState !== 'visible') return;
      syncNativeUpdateStatus();
      if (!lastUpdateCheckOk || Date.now() - lastUpdateCheckAt >= UPDATE_RECHECK_MS) runUpdateCheck();
    };
    const onFocusUpdate = (): void => {
      syncNativeUpdateStatus();
      if (lastUpdateCheckAt > 0 && (!lastUpdateCheckOk || Date.now() - lastUpdateCheckAt >= UPDATE_RECHECK_MS)) {
        runUpdateCheck();
      }
    };
    const updateTimer = window.setTimeout(runUpdateCheck, TV_CLASSIC ? 5000 : 350);
    const updateInterval = window.setInterval(runUpdateCheck, UPDATE_RECHECK_MS);
    window.addEventListener('online', runUpdateCheck);
    window.addEventListener('focus', onFocusUpdate);
    document.addEventListener('visibilitychange', onVisUpdate);
    const hasNativeUpdater = !TV_CLASSIC && Boolean(nativeAndroidBridge()?.getUpdateStatus);
    const androidUpdateTimer1 = hasNativeUpdater ? window.setTimeout(syncNativeUpdateStatus, 400) : 0;
    const androidUpdateTimer2 = hasNativeUpdater ? window.setTimeout(syncNativeUpdateStatus, 5000) : 0;

    return () => {
      updateAlive = false;
      window.clearTimeout(updateTimer);
      window.clearInterval(updateInterval);
      if (androidUpdateTimer1) window.clearTimeout(androidUpdateTimer1);
      if (androidUpdateTimer2) window.clearTimeout(androidUpdateTimer2);
      window.removeEventListener('online', runUpdateCheck);
      window.removeEventListener('focus', onFocusUpdate);
      document.removeEventListener('visibilitychange', onVisUpdate);
      if (!TV_CLASSIC) window.removeEventListener('easyplay:update', onNativeUpdateEvent);
      if (idleTimer) window.clearTimeout(idleTimer);
      if (idleCbId) ric.cancelIdleCallback?.(idleCbId);
      if (metaFallbackTimer) window.clearTimeout(metaFallbackTimer);
      if (focusTimer) window.clearTimeout(focusTimer);
      unUpdAvail?.();
      unUpdProg?.();
      unUpdDown?.();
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
      window.removeEventListener('easyplay:settings', onSettingsEv);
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
  const openProfilesModal = (): void => {
    void api.profiles.list().then(setProfilesState).catch(() => undefined);
    setProfileOpen(true);
  };
  const turnOffWarp = (): void => {
    setWarpOffAsk(false);
    void api.warp.stop()
      .then(async () => { await api.settings.save({ warpCli: false }).catch(() => undefined); setWarp({ running: false, connecting: false }); toast('WARP turned off', 'info'); })
      .catch((err) => toast((err as Error).message, 'error'));
  };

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
      <AppNavChrome
        route={route}
        activeProfile={activeProfile}
        profileOpen={profileOpen}
        themeOpen={themeOpen}
        warp={warp}
        onOpenProfiles={openProfilesModal}
        onToggleTheme={() => setThemeOpen((o) => !o)}
        onToggleWarp={() => void toggleWarp()}
      />

      <main ref={mainRef}>
        <MobileHeaderBar
          route={route}
          activeProfile={activeProfile}
          themeOpen={themeOpen}
          warp={warp}
          onOpenProfiles={openProfilesModal}
          onToggleTheme={() => setThemeOpen((o) => !o)}
          onToggleWarp={() => void toggleWarp()}
        />
        <ErrorBoundary resetKey={route}>
          <Suspense fallback={<RouteSkeleton />}><Route /></Suspense>
        </ErrorBoundary>
      </main>

      {player && (
        <ErrorBoundary onReset={closePlayer}>
          <Suspense fallback={<div className="player"><div className="p-curtain"><div className="curtain-rings"><span className="ring-a" /><span className="ring-b" /></div></div></div>}>
            <Player
              key={playerKeyRef.current}
              req={player}
              onClose={closePlayer}
            />
          </Suspense>
        </ErrorBoundary>
      )}

      <MenuHost />

      <AppOverlayModals
        chain={chain}
        playerOpen={Boolean(player)}
        remote={remote}
        castOffer={castOffer}
        answerCast={answerCast}
        warpOffAsk={warpOffAsk}
        setWarpOffAsk={setWarpOffAsk}
        onTurnOffWarp={turnOffWarp}
        pinPrompt={pinPrompt}
        pinInput={pinInput}
        setPinInput={setPinInput}
        pinErr={pinErr}
        setPinErr={setPinErr}
        verifyPin={verifyPin}
        themeOpen={themeOpen}
        setThemeOpen={setThemeOpen}
      />

      <ProfilePickerModal
        open={profileOpen}
        profilesState={profilesState}
        profBusy={profBusy}
        newProfName={newProfName}
        setNewProfName={setNewProfName}
        newProfAvatar={newProfAvatar}
        setNewProfAvatar={setNewProfAvatar}
        newProfColor={newProfColor}
        setNewProfColor={setNewProfColor}
        newProfKids={newProfKids}
        setNewProfKids={setNewProfKids}
        onClose={() => setProfileOpen(false)}
        onSwitch={switchProfile}
        onCreate={createProfile}
        onRemove={removeProfile}
      />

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
