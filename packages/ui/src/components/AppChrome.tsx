import { memo, useEffect, useMemo, useState, type CSSProperties } from 'react';
import { api, desktopBridge, getStoredPin, sendToServer, setStoredPin, type CastStream, type NavTabConfig, type ProfilesState } from '../api';
import { normalizeNavTabs, type UserProfile } from '@easyplay/core';
import { ACCENTS, THEMES, applyThemeState, useTheme } from '../theme';
import { t, useLang } from '../i18n';
import { IconCheck, IconDownload, IconGear, IconHome, IconIptv, IconKids, IconMovies, IconPalette, IconSearch, IconShield, IconShieldCheck, IconSliders, IconSparkles, IconTrophy, IconTV, Logo } from '../icons';
import { navigate, toast, ui, useStoreSelector } from '../store';
import { readDismissedUpdateVersion, shouldShowHomeUpdateBanner, subscribeDismissedUpdate } from '../update-notice';

export const IS_BYO_SOURCES = import.meta.env.VITE_BYO_SOURCES === '1';

export const NAV = [
  { hash: '/home', key: 'nav.home', icon: IconHome },
  { hash: '/movies', key: 'nav.movies', icon: IconMovies },
  { hash: '/tvshows', key: 'nav.tv', icon: IconTV },
  { hash: '/sports', key: 'nav.sports', icon: IconTrophy },
  { hash: '/anime', key: 'nav.anime', icon: IconSparkles },
  { hash: '/kids', key: 'nav.kids', icon: IconKids },
  { hash: '/iptv', key: 'nav.iptv', icon: IconIptv }
] as const;

export const PROFILE_AVATARS = ['🎬', '🍿', '🧸', '🦊', '🚀', '🎮', '👑', '🌟'] as const;
export const PROFILE_COLORS = ['#FF2E5B', '#8B5CF6', '#38BDF8', '#10B981', '#F59E0B', '#EC4899'] as const;

const prefetchedRoutes = new Set<string>();
function prefetchRoute(hash: string): void {
  if (prefetchedRoutes.has(hash)) return;
  prefetchedRoutes.add(hash);
  if (hash === '/movies' || hash === '/tvshows' || hash === '/anime' || hash === '/sports') void import('../screens/catalog').catch(() => undefined);
  else if (hash === '/kids') void import('../screens/kids').catch(() => undefined);
  else if (hash === '/iptv') void import('../screens/iptv').catch(() => undefined);
  else if (hash === '/settings') void import('../screens/settings').catch(() => undefined);
  else if (hash === '/search') void import('../screens/search').catch(() => undefined);
  else if (hash === '/calendar') void import('../screens/calendar').catch(() => undefined);
  else if (hash === '/debrid') void import('../screens/debrid').catch(() => undefined);
}

function DebridCloudIcon({ size }: { size: number }): JSX.Element {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden>
      <path d="M19.35,10.04C18.67,6.59 15.64,4 12,4 9.11,4 6.6,5.64 5.35,8.04 2.34,8.36 0,10.91 0,14c0,3.31 2.69,6 6,6h13c2.76,0 5,-2.24 5,-5 0,-2.64 -2.05,-4.78 -4.65,-4.96z" />
    </svg>
  );
}

export function OfflineBanner({ showSettingsBtn }: { showSettingsBtn?: boolean }): JSX.Element | null {
  useLang();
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

export const ToastHost = memo(function ToastHost(): JSX.Element {
  const toasts = useStoreSelector(ui, (s) => s.toasts);
  return (
    <div className="toasts">
      {toasts.map((item) => <div key={item.id} className={`toast ${item.kind ?? 'info'}`}>{item.text}</div>)}
    </div>
  );
});

export function QuickThemePopover({ onClose }: { onClose: () => void }): JSX.Element {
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

function MobileToolsPopover({
  route,
  warp,
  hasUpdate,
  updateVersion,
  onClose,
  onToggleTheme,
  onToggleWarp
}: {
  route: string;
  warp: { running: boolean; connecting: boolean };
  hasUpdate: boolean;
  updateVersion: string;
  onClose: () => void;
  onToggleTheme: () => void;
  onToggleWarp: () => void;
}): JSX.Element {
  useEffect(() => {
    const onKey = (ev: KeyboardEvent): void => {
      if (ev.key === 'Escape') onClose();
    };
    const onBack = (ev: Event): void => {
      ev.preventDefault();
      onClose();
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('easyplay:back', onBack);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('easyplay:back', onBack);
    };
  }, [onClose]);

  const cleanVer = updateVersion.replace(/^v/i, '');
  const warpClass = warp.connecting ? 'connecting' : warp.running ? 'on' : '';

  return (
    <div className="menu-scrim mobile-tools-scrim" onClick={onClose}>
      <div className="mobile-tools-pop" role="dialog" aria-label="Quick tools" onClick={(e) => e.stopPropagation()}>
        <div className="mobile-tools-head">
          <span>Quick Tools</span>
          <button type="button" data-nav aria-label="Close" onClick={onClose}>✕</button>
        </div>
        <div className="mobile-tools-grid">
          <button
            type="button"
            className={`mobile-tools-row ${route.startsWith('/debrid') ? 'on' : ''}`}
            data-nav
            onClick={() => { onClose(); navigate('/debrid'); }}
          >
            <DebridCloudIcon size={18} />
            <span className="mobile-tools-row-label">Debrid Cloud</span>
            <span className="mobile-tools-badge">Open</span>
          </button>
          {!IS_BYO_SOURCES && (
            <button
              type="button"
              className={`mobile-tools-row ${warpClass}`}
              data-nav
              onClick={() => { onClose(); onToggleWarp(); }}
            >
              {warp.running ? <IconShieldCheck size={18} /> : <IconShield size={18} />}
              <span className="mobile-tools-row-label">WARP</span>
              <span className="mobile-tools-badge">
                <i className="mobile-tools-dot" aria-hidden="true" />
                {warp.connecting ? 'Connecting…' : warp.running ? 'On' : 'Off'}
              </span>
            </button>
          )}
          <button
            type="button"
            className="mobile-tools-row"
            data-nav
            onClick={() => { onClose(); onToggleTheme(); }}
          >
            <IconPalette size={18} />
            <span className="mobile-tools-row-label">Theme &amp; Accent</span>
            <span className="mobile-tools-badge">Customize</span>
          </button>
          {hasUpdate && (
            <button
              type="button"
              className="mobile-tools-row is-update"
              data-nav
              onClick={() => { onClose(); navigate('/settings?open=updates'); }}
            >
              <IconDownload size={18} />
              <span className="mobile-tools-row-label">Update available</span>
              <span className="mobile-tools-badge">{cleanVer ? `v${cleanVer}` : 'New'}</span>
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

export function AppNavChrome({
  route,
  activeProfile,
  profileOpen,
  themeOpen,
  warp,
  onOpenProfiles,
  onToggleTheme,
  onToggleWarp
}: {
  route: string;
  activeProfile: UserProfile | null;
  profileOpen: boolean;
  themeOpen: boolean;
  warp: { running: boolean; connecting: boolean };
  onOpenProfiles: () => void;
  onToggleTheme: () => void;
  onToggleWarp: () => void;
}): JSX.Element {
  useLang();
  const [navTabs, setNavTabs] = useState<NavTabConfig[]>(() => normalizeNavTabs(undefined));
  useEffect(() => {
    let alive = true;
    void api.settings.get().then((s) => {
      if (alive && Array.isArray(s.navTabs)) setNavTabs(normalizeNavTabs(s.navTabs as NavTabConfig[]));
    }).catch(() => undefined);
    const onSettings = (ev: Event): void => {
      const detail = (ev as CustomEvent<{ navTabs?: NavTabConfig[] }> | null)?.detail;
      if (detail && Array.isArray(detail.navTabs)) setNavTabs(normalizeNavTabs(detail.navTabs));
    };
    window.addEventListener('easyplay:settings', onSettings);
    return () => { alive = false; window.removeEventListener('easyplay:settings', onSettings); };
  }, []);
  const visibleNav = useMemo(() => {
    const out: Array<typeof NAV[number]> = [];
    for (let i = 0; i < navTabs.length; i++) {
      const tab = navTabs[i];
      if (!tab.enabled) continue;
      const meta = NAV.find((n) => n.hash === tab.hash);
      if (meta) out.push(meta);
    }
    return out.length ? out : NAV.slice();
  }, [navTabs]);
  const updateNotice = useStoreSelector(ui, (s) => s.updateNotice);
  const hasUpdate = Boolean(updateNotice?.available);
  const updateVer = updateNotice?.latest ? `v${updateNotice.latest.replace(/^v/i, '')}` : '';
  const warpClass = warp.connecting ? 'connecting' : warp.running ? 'on' : '';
  const warpTitle = warp.connecting ? 'WARP connecting…' : warp.running ? 'WARP is on' : 'Turn WARP on';
  const profileTitle = activeProfile ? `Profile: ${activeProfile.name}${activeProfile.kids ? ' (Kids)' : ''}` : 'Switch Profile';
  const profileStyle = activeProfile?.color ? ({ '--ep-profile-color': activeProfile.color } as CSSProperties) : undefined;
  const settingsTitle = hasUpdate ? `${t('nav.settings')} · ${t('update.now')}${updateVer ? ` (${updateVer})` : ''}` : t('nav.settings');

  return (
    <aside className="rail">
      <button className="brand" data-nav onClick={() => navigate('/home')} title="easyPLAY"><Logo /></button>
      <button className="rail-search" data-nav title={t('nav.search')} aria-label={t('nav.search')} onClick={() => navigate('/search')}>
        <IconSearch size={20} />
      </button>
      {visibleNav.map((n) => (
        <button
          key={n.hash}
          className={`rail-item ${route.startsWith(n.hash) ? 'on' : ''}`}
          data-nav
          title={t(n.key)}
          aria-label={t(n.key)}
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
        data-nav title="Debrid Cloud Manager" aria-label="Debrid Cloud Manager"
        onMouseEnter={() => prefetchRoute('/debrid')} onFocus={() => prefetchRoute('/debrid')} onClick={() => navigate('/debrid')}
      >
        <DebridCloudIcon size={19} />
      </button>
      <button
        className={`rail-util rail-profile ${profileOpen ? 'on' : ''} ${activeProfile?.kids ? 'is-kids' : ''} ${activeProfile?.color ? 'has-color' : ''}`}
        style={profileStyle}
        data-nav title={profileTitle} aria-label="Switch Profile" onClick={onOpenProfiles}
      >
        <span>{activeProfile?.avatar || '🎬'}</span>
      </button>
      <button className={`rail-util rail-theme ${themeOpen ? 'on' : ''}`} data-nav title="Theme & Accent" aria-label="Theme & Accent" onClick={onToggleTheme}>
        <IconPalette size={19} />
      </button>
      {!IS_BYO_SOURCES && (
        <button className={`rail-util rail-warp ${warpClass}`} data-nav title={warpTitle} aria-label="WARP" onClick={onToggleWarp}>
          {warp.running ? <IconShieldCheck size={20} /> : <IconShield size={20} />}
        </button>
      )}
      <button className={`rail-item rail-util rail-gear ${route.startsWith('/settings') ? 'on' : ''}`} data-nav onClick={() => navigate('/settings')} title={settingsTitle} aria-label={t('nav.settings')}>
        <IconGear size={21} />{hasUpdate && <span className="update-dot" aria-hidden="true" />}<span className="sr-only">{t('nav.settings')}</span>
      </button>
    </aside>
  );
}

export function MobileHeaderBar({
  route,
  activeProfile,
  themeOpen,
  warp,
  onOpenProfiles,
  onToggleTheme,
  onToggleWarp
}: {
  route: string;
  activeProfile: UserProfile | null;
  themeOpen: boolean;
  warp: { running: boolean; connecting: boolean };
  onOpenProfiles: () => void;
  onToggleTheme: () => void;
  onToggleWarp: () => void;
}): JSX.Element {
  useLang();
  const updateNotice = useStoreSelector(ui, (s) => s.updateNotice);
  const hasUpdate = Boolean(updateNotice?.available);
  const updateVer = updateNotice?.latest ? `v${updateNotice.latest.replace(/^v/i, '')}` : '';
  const [scrolled, setScrolled] = useState(false);
  const [toolsOpen, setToolsOpen] = useState(false);
  const [dismissedUpdate, setDismissedUpdate] = useState<string>(readDismissedUpdateVersion);
  const [homeTopBanner, setHomeTopBanner] = useState(false);

  useEffect(() => {
    const onScroll = (): void => setScrolled(window.scrollY > 20);
    onScroll();
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, []);

  useEffect(() => {
    const unsubDismiss = subscribeDismissedUpdate(setDismissedUpdate);
    const onHomeBanner = (ev: Event): void => {
      setHomeTopBanner(Boolean((ev as CustomEvent<boolean> | null)?.detail));
    };
    window.addEventListener('easyplay:home-banner', onHomeBanner);
    return () => {
      unsubDismiss();
      window.removeEventListener('easyplay:home-banner', onHomeBanner);
    };
  }, []);

  useEffect(() => {
    setToolsOpen(false);
    setScrolled(window.scrollY > 20);
    if (route !== '/home') setHomeTopBanner(false);
  }, [route]);

  const showHomeUpdateBanner = route === '/home' && shouldShowHomeUpdateBanner(updateNotice, dismissedUpdate);
  const hasHomeTopBanner = route === '/home' && (homeTopBanner || showHomeUpdateBanner);
  const isHeroOverlay = (route === '/home' && !hasHomeTopBanner) || route.startsWith('/title/');
  const toolsOn = toolsOpen || themeOpen || route.startsWith('/debrid') || (!IS_BYO_SOURCES && warp.running);
  const profileStyle = activeProfile?.color ? ({ '--ep-profile-color': activeProfile.color } as CSSProperties) : undefined;
  const settingsTitle = hasUpdate ? `${t('nav.settings')} · ${t('update.now')}${updateVer ? ` (${updateVer})` : ''}` : t('nav.settings');

  return (
    <>
      <header className={`mobile-top${isHeroOverlay ? ' is-hero-overlay' : ''}${scrolled ? ' is-scrolled' : ''}${hasHomeTopBanner ? ' has-top-banner' : ''}`}>
        <button type="button" className="brand-inline" data-nav onClick={() => navigate('/home')} title="easyPLAY" aria-label="easyPLAY"><Logo /></button>
        <button type="button" className="mobile-search-pill" data-nav title={t('nav.search')} aria-label={t('nav.search')} onClick={() => navigate('/search')}>
          <IconSearch size={18} /><span>{t('nav.search')}</span>
        </button>
        <button
          type="button"
          className={`mobile-icon-btn mobile-tools-btn ${toolsOn ? 'on' : ''}`}
          data-nav
          title="Quick tools"
          aria-label="Quick tools"
          aria-expanded={toolsOpen}
          onClick={() => setToolsOpen((o) => !o)}
        >
          <IconSliders size={18} />
          {!IS_BYO_SOURCES && warp.running && <span className="tools-active-dot" aria-hidden="true" />}
        </button>
        <button
          type="button"
          className={`mobile-icon-btn mobile-profile-btn ${activeProfile?.kids ? 'is-kids' : ''} ${activeProfile?.color ? 'has-color' : ''}`}
          style={profileStyle}
          data-nav title={activeProfile ? `Profile: ${activeProfile.name}` : 'Switch Profile'} aria-label="Switch Profile" onClick={onOpenProfiles}
        >
          <span>{activeProfile?.avatar || '🎬'}</span>
        </button>
        <button type="button" className={`mobile-settings-btn ${route.startsWith('/settings') ? 'on' : ''}`} data-nav onClick={() => navigate('/settings')} title={settingsTitle} aria-label={t('nav.settings')}>
          <IconGear size={18} />{hasUpdate && <span className="update-dot" aria-hidden="true" />}
        </button>
      </header>
      {toolsOpen && (
        <MobileToolsPopover
          route={route}
          warp={warp}
          hasUpdate={hasUpdate}
          updateVersion={updateNotice?.latest ?? ''}
          onClose={() => setToolsOpen(false)}
          onToggleTheme={onToggleTheme}
          onToggleWarp={onToggleWarp}
        />
      )}
    </>
  );
}

export function ProfilePickerModal({
  open,
  profilesState,
  profBusy,
  newProfName,
  setNewProfName,
  newProfAvatar,
  setNewProfAvatar,
  newProfColor,
  setNewProfColor,
  newProfKids,
  setNewProfKids,
  onClose,
  onSwitch,
  onCreate,
  onRemove
}: {
  open: boolean;
  profilesState: ProfilesState | null;
  profBusy: boolean;
  newProfName: string;
  setNewProfName: (v: string) => void;
  newProfAvatar: string;
  setNewProfAvatar: (v: string) => void;
  newProfColor: string;
  setNewProfColor: (v: string) => void;
  newProfKids: boolean;
  setNewProfKids: (v: boolean) => void;
  onClose: () => void;
  onSwitch: (id: string) => Promise<void>;
  onCreate: () => Promise<void>;
  onRemove: (id: string) => Promise<void>;
}): JSX.Element | null {
  if (!open) return null;
  return (
    <div className="menu-scrim" onClick={onClose}>
      <div className="cast-ask profile-modal" onClick={(e) => e.stopPropagation()}>
        <div className="row-head" style={{ marginBottom: 12 }}>
          <h2 style={{ margin: 0 }}>Who&apos;s Watching?</h2>
          <button data-nav className="chipbtn" onClick={onClose}>Close</button>
        </div>
        <p className="muted small" style={{ marginTop: 0 }}>
          Each profile keeps its own My List, Continue Watching, Watched checkmarks, and Favorites. Kids Mode hides adult sources.
        </p>
        <div className="profile-grid">
          {(profilesState?.profiles ?? []).map((p) => {
            const isActive = p.id === profilesState?.activeId;
            return (
              <div key={p.id} className={`profile-card ${isActive ? 'on' : ''}`}>
                <button data-nav className="profile-pick" disabled={profBusy} onClick={() => void onSwitch(p.id)}>
                  <span className="profile-avatar" style={{ borderColor: p.color }}>{p.avatar}</span>
                  <span className="profile-name">{p.name}</span>
                  {p.kids && <span className="profile-kids-tag">KIDS</span>}
                  {isActive && <span className="profile-active-tag"><IconCheck size={13} /> Active</span>}
                </button>
                {p.id !== 'default' && (
                  <button data-nav className="profile-del" title={`Delete ${p.name}`} disabled={profBusy} onClick={() => void onRemove(p.id)}>✕</button>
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
              onKeyDown={(e) => { if (e.key === 'Enter') { e.stopPropagation(); void onCreate(); } }}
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
            <button data-nav className="primary" disabled={profBusy || !newProfName.trim()} onClick={() => void onCreate()}>Create</button>
          </div>
          <div className="toolbar" style={{ flexWrap: 'wrap' }}>
            {PROFILE_AVATARS.map((av) => (
              <button key={av} data-nav className={`chipbtn ${newProfAvatar === av ? 'on' : ''}`} onClick={() => setNewProfAvatar(av)}>{av}</button>
            ))}
            {PROFILE_COLORS.map((col) => (
              <button key={col} data-nav className={`profile-swatch ${newProfColor === col ? 'on' : ''}`} style={{ background: col }} aria-label={col} onClick={() => setNewProfColor(col)} />
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

export function AppOverlayModals({
  chain,
  playerOpen,
  remote,
  castOffer,
  answerCast,
  warpOffAsk,
  setWarpOffAsk,
  onTurnOffWarp,
  pinPrompt,
  pinInput,
  setPinInput,
  pinErr,
  setPinErr,
  verifyPin,
  themeOpen,
  setThemeOpen
}: {
  chain: { active: boolean; idx: number; total: number; host: string };
  playerOpen: boolean;
  remote: { id: string; name: string } | null;
  castOffer: { from: { id: string; name: string }; stream: CastStream } | null;
  answerCast: (accept: boolean, always?: boolean) => void;
  warpOffAsk: boolean;
  setWarpOffAsk: (v: boolean) => void;
  onTurnOffWarp: () => void;
  pinPrompt: boolean;
  pinInput: string;
  setPinInput: (v: string) => void;
  pinErr: string;
  setPinErr: (v: string) => void;
  verifyPin: () => void;
  themeOpen: boolean;
  setThemeOpen: (v: boolean) => void;
}): JSX.Element {
  return (
    <>
      {chain.active && !playerOpen && (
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
              <button className="primary" data-nav onClick={onTurnOffWarp}>Turn off</button>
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
                data-nav="native" type="password" autoFocus placeholder="Access PIN" value={pinInput}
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
    </>
  );
}
