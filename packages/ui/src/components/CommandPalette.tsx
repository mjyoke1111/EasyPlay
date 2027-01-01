/**
 * Global Command Palette (Ctrl+K / Cmd+K):
 * Instant jump to any screen, fuzzy action runner (themes, profiles, Watch Party, WARP, diagnostics),
 * and debounced live search across Catalog titles + IPTV channels.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { api, serverBase, type LocalMediaItem, type ProfilesState } from '../api';
import { navigate, openPlayer, toast } from '../store';
import { THEMES, applyThemeState, useTheme } from '../theme';
import { channelToPlayerReq, useBackClose } from '../screens/shared';
import {
  DEBRID_PROVIDERS, detectStreamType, localMediaStreamType,
  type CatalogTitle, type DebridCloudItem, type IptvChannel
} from '@easyplay/core';
import { matchLibraryQuery } from '../ux-helpers';

interface PaletteItem {
  id: string;
  section: string;
  label: string;
  sub?: string;
  badge?: string;
  icon: string;
  keywords?: string;
  run: () => void;
}

const POOL_TTL_MS = 60_000;
let cachedCloudPool: { at: number; items: DebridCloudItem[] } | null = null;
let cachedLocalPool: { at: number; items: LocalMediaItem[] } | null = null;

if (typeof window !== 'undefined') {
  window.addEventListener('easyplay:profiles', () => {
    cachedCloudPool = null;
    cachedLocalPool = null;
  });
}

export function CommandPalette({
  open,
  onClose,
  profilesState,
  onSwitchProfile,
  onToggleWarp
}: {
  open: boolean;
  onClose: () => void;
  profilesState: ProfilesState | null;
  onSwitchProfile: (id: string) => void;
  onToggleWarp: () => void;
}): JSX.Element | null {
  const activeTheme = useTheme();
  const [query, setQuery] = useState('');
  const [activeIdx, setActiveIdx] = useState(0);
  const [titles, setTitles] = useState<CatalogTitle[]>([]);
  const [channels, setChannels] = useState<IptvChannel[]>([]);
  const [cloudPool, setCloudPool] = useState<DebridCloudItem[]>(() =>
    cachedCloudPool && Date.now() - cachedCloudPool.at < POOL_TTL_MS ? cachedCloudPool.items : []
  );
  const [localPool, setLocalPool] = useState<LocalMediaItem[]>(() =>
    cachedLocalPool && Date.now() - cachedLocalPool.at < POOL_TTL_MS ? cachedLocalPool.items : []
  );
  const [searching, setSearching] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const prevFocusRef = useRef<HTMLElement | null>(null);
  const wasOpenRef = useRef(false);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);

  useBackClose(open, onClose);

  const restorePrevFocus = (): void => {
    const prev = prevFocusRef.current;
    prevFocusRef.current = null;
    if (!prev || !prev.isConnected) return;
    window.setTimeout(() => {
      const cur = document.activeElement as HTMLElement | null;
      const inPalette = Boolean(cur && cur.closest?.('.cmd-palette'));
      if (prev.isConnected && (!cur || cur === document.body || cur === document.documentElement || inPalette)) {
        try { prev.focus(); } catch { /* ignore */ }
      }
    }, 0);
  };

  useEffect(() => () => {
    wasOpenRef.current = false;
    restorePrevFocus();
  }, []);

  // Capture triggering element on open and restore focus cleanly on close
  useEffect(() => {
    if (open && !wasOpenRef.current) {
      prevFocusRef.current = document.activeElement as HTMLElement | null;
      wasOpenRef.current = true;
      setQuery('');
      setActiveIdx(0);
      setTitles([]);
      setChannels([]);
      const now = Date.now();
      if (cachedCloudPool && now - cachedCloudPool.at < POOL_TTL_MS) {
        setCloudPool(cachedCloudPool.items);
      } else {
        void api.debridCloud().then((list) => {
          cachedCloudPool = { at: Date.now(), items: list };
          setCloudPool(list);
        }).catch(() => undefined);
      }
      if (cachedLocalPool && now - cachedLocalPool.at < POOL_TTL_MS) {
        setLocalPool(cachedLocalPool.items);
      } else {
        void api.local.items().then((r) => {
          const itemsList = r.items ?? [];
          cachedLocalPool = { at: Date.now(), items: itemsList };
          setLocalPool(itemsList);
        }).catch(() => undefined);
      }
      const t = window.setTimeout(() => {
        try { inputRef.current?.focus(); } catch { /* ignore */ }
      }, 20);
      return () => window.clearTimeout(t);
    }
    if (!open && wasOpenRef.current) {
      wasOpenRef.current = false;
      restorePrevFocus();
    }
  }, [open]);

  // Debounced live catalog + IPTV channel search
  useEffect(() => {
    if (!open) return;
    const q = query.trim();
    if (q.length < 2) {
      setTitles([]);
      setChannels([]);
      setSearching(false);
      return;
    }
    let alive = true;
    setSearching(true);
    const tmr = window.setTimeout(() => {
      void Promise.all([
        api.catalog.search(q).catch(() => [] as CatalogTitle[]),
        api.iptv.channels('all', { q }).then((r) => r.channels || []).catch(() => [] as IptvChannel[])
      ]).then(([foundTitles, foundChs]) => {
        if (!alive) return;
        setTitles(foundTitles.slice(0, 6));
        setChannels(foundChs.slice(0, 5));
        setSearching(false);
      });
    }, 220);
    return () => { alive = false; window.clearTimeout(tmr); };
  }, [open, query]);

  const staticItems = useMemo<PaletteItem[]>(() => {
    const go = (hash: string): void => { onClose(); navigate(hash); };
    const navs: PaletteItem[] = [
      { id: 'nav-home', section: 'Navigate', label: 'Home', sub: 'Discover, Continue Watching & Hero', icon: '🏠', keywords: 'start dashboard', run: () => go('/home') },
      { id: 'nav-movies', section: 'Navigate', label: 'Movies', sub: 'Browse movies catalog', icon: '🎬', keywords: 'film cinema', run: () => go('/movies') },
      { id: 'nav-tv', section: 'Navigate', label: 'TV Shows', sub: 'Browse series catalog', icon: '📺', keywords: 'series episodes', run: () => go('/tvshows') },
      { id: 'nav-sports', section: 'Navigate', label: 'Live Sports', sub: 'Live events & sports channels', icon: '🏆', keywords: 'football cricket f1 nba', run: () => go('/sports') },
      { id: 'nav-anime', section: 'Navigate', label: 'Anime', sub: 'Popular & airing anime', icon: '✨', keywords: 'kitsu sub dub', run: () => go('/anime') },
      { id: 'nav-kids', section: 'Navigate', label: 'Kids & Family', sub: 'All-ages movies, shows, studios & kids channels', icon: '🧸', keywords: 'kids family children safe', run: () => go('/kids') },
      { id: 'nav-iptv', section: 'Navigate', label: 'Live TV / IPTV & EPG Guide', sub: 'Channels, 24h EPG Timeline & Multi-View', icon: '📡', keywords: 'epg guide channels tv', run: () => go('/iptv') },
      { id: 'nav-multiview', section: 'Navigate', label: 'Multi-View Split Screen', sub: 'Watch 2 or 4 live streams at once', icon: '⊞', keywords: 'quad split pip sports', run: () => go('/multiview') },
      { id: 'nav-debrid', section: 'Navigate', label: 'Debrid Cloud Manager', sub: 'Real-Debrid, TorBox, AllDebrid & Premiumize personal cloud', icon: '☁', keywords: 'debrid realdebrid torbox alldebrid premiumize cloud rd tb ad pm', run: () => go('/debrid') },
      { id: 'nav-local', section: 'Navigate', label: 'Local Media Library', sub: 'Play local files, folders & drag-and-drop', icon: '📁', keywords: 'mkv mp4 files folder disk', run: () => go('/local') },
      { id: 'nav-calendar', section: 'Navigate', label: 'Episode Calendar', sub: 'Upcoming & recent episodes', icon: '📅', keywords: 'schedule air dates', run: () => go('/calendar') },
      { id: 'nav-downloads', section: 'Navigate', label: 'Downloads', sub: 'Offline media & queue', icon: '⬇', keywords: 'offline saved', run: () => go('/downloads') },
      { id: 'nav-perf', section: 'Navigate', label: 'Performance Diagnostics', sub: 'Rust N-API, Proxy Hit Rate, Ring Cache & Hardware', icon: '⚡', keywords: 'stats metrics benchmark cache memory rust', run: () => go('/perf') },
      { id: 'nav-settings', section: 'Navigate', label: 'Settings', sub: 'Sources, Player, Connection & Appearance', icon: '⚙', keywords: 'preferences config', run: () => go('/settings') }
    ];

    const currentThemeObj = THEMES.find((t) => t.id === activeTheme.theme) ?? THEMES[0];
    const currentThemeIdx = THEMES.findIndex((t) => t.id === currentThemeObj.id);
    const nextThemeObj = THEMES[(currentThemeIdx + 1) % THEMES.length];

    const actions: PaletteItem[] = [
      {
        id: 'act-theme-cycle',
        section: 'Actions',
        label: `Switch Theme → ${nextThemeObj.name}`,
        sub: `Current theme: ${currentThemeObj.name} · Cycle to next preset`,
        badge: currentThemeObj.name,
        icon: '🎨',
        keywords: 'theme dark light color switch cycle appearance',
        run: () => {
          applyThemeState({ theme: nextThemeObj.id });
          void api.settings.save({ theme: nextThemeObj.id }).catch(() => undefined);
          toast(`Theme: ${nextThemeObj.name}`, 'ok');
          onClose();
        }
      },
      {
        id: 'act-warp',
        section: 'Actions',
        label: 'Toggle Cloudflare WARP',
        sub: 'Switch encrypted DNS/tunnel on or off',
        icon: '🛡',
        keywords: 'vpn proxy privacy',
        run: () => { onClose(); onToggleWarp(); }
      },
      {
        id: 'act-addons',
        section: 'Actions',
        label: 'Stremio / Nuvio Addons & Sources',
        sub: 'Add, prioritize, or test stream & catalog addons',
        icon: '🧩',
        keywords: 'stremio nuvio torrentio comet addon manifest sources',
        run: () => go('/settings?open=sources')
      },
      {
        id: 'act-home-rows',
        section: 'Actions',
        label: 'Home Row Customizer',
        sub: 'Reorder or hide Home screen rails (Continue, My List, Debrid, Hubs…)',
        icon: '↕',
        keywords: 'home rows order layout customize reorder rails appearance',
        run: () => go('/settings?open=homerows')
      },
      {
        id: 'act-profiles',
        section: 'Actions',
        label: 'Manage Household Profiles',
        sub: 'Switch profile or enable Kids Mode',
        icon: '👥',
        keywords: 'kids family account',
        run: () => { onClose(); window.dispatchEvent(new CustomEvent('easyplay:open-profiles')); }
      }
    ];

    for (const p of profilesState?.profiles ?? []) {
      const isCurrentProf = profilesState?.activeId === p.id;
      actions.push({
        id: `prof-${p.id}`,
        section: 'Profiles',
        label: `Switch to ${p.name}`,
        sub: p.kids ? 'Kids Mode profile' : 'Household profile',
        badge: isCurrentProf ? 'Active' : undefined,
        icon: p.avatar || '🎬',
        keywords: `profile ${p.kids ? 'kids' : ''}`,
        run: () => { onClose(); onSwitchProfile(p.id); }
      });
    }

    for (const th of THEMES) {
      const isCurrentTheme = activeTheme.theme === th.id;
      actions.push({
        id: `theme-${th.id}`,
        section: 'Themes',
        label: `Theme: ${th.name}`,
        sub: th.desc,
        badge: isCurrentTheme ? 'Active' : undefined,
        icon: '🎨',
        keywords: `color dark light theme appearance ${th.id}`,
        run: () => {
          applyThemeState({ theme: th.id });
          void api.settings.save({ theme: th.id }).catch(() => undefined);
          toast(`Theme: ${th.name}`, 'ok');
          onClose();
        }
      });
    }

    return [...navs, ...actions];
  }, [onClose, profilesState, onSwitchProfile, onToggleWarp, activeTheme.theme]);

  const cloudMetaPool = useMemo(() => cloudPool.map((item) => {
    const provName = DEBRID_PROVIDERS.find((p) => p.id === item.provider)?.name ?? item.provider;
    const cleanTitle = item.name.replace(/\.(?:mkv|mp4|m4v|webm|ts|m2ts|avi|mov|m3u8|mpd)$/i, '').replace(/[._]+/g, ' ').trim() || item.name;
    return { item, provName, cleanTitle, hay: `${item.name} ${provName} ${cleanTitle}` };
  }), [cloudPool]);

  const localMetaPool = useMemo(() => {
    const base = serverBase();
    return localPool.map((it) => {
      const streamUrl = /^https?:\/\//i.test(it.streamUrl) || it.streamUrl.startsWith('blob:')
        ? it.streamUrl
        : (base ? `${base}${it.streamUrl.startsWith('/') ? '' : '/'}${it.streamUrl}` : it.streamUrl);
      const extLabel = (it.ext || '').replace(/^\./, '').toUpperCase() || 'Local';
      return { it, streamUrl, extLabel, hay: `${it.title || ''} ${it.name}` };
    });
  }, [localPool]);

  const items = useMemo<PaletteItem[]>(() => {
    const q = query.trim().toLowerCase();
    const out: PaletteItem[] = [];

    const tokens = q ? q.split(/\s+/).filter(Boolean) : [];
    const matched = tokens.length
      ? staticItems.filter((it) => {
          const hay = `${it.label} ${it.sub || ''} ${it.keywords || ''} ${it.section}`.toLowerCase();
          for (let i = 0; i < tokens.length; i++) {
            if (hay.indexOf(tokens[i]) < 0) return false;
          }
          return true;
        })
      : staticItems;

    // Direct 6-char Watch Party join suggestion — prioritize ahead of nav ONLY when no screen/action matches
    // (so 6-letter screen words like "debrid", "movies", "search", "themes" still navigate first!)
    const cleanCode = query.trim().toUpperCase();
    const partyItem: PaletteItem | null = /^[A-Z0-9]{6}$/.test(cleanCode)
      ? {
          id: `party-${cleanCode}`,
          section: 'Watch Party',
          label: `Join Watch Party ${cleanCode}`,
          sub: 'Open and sync playback with room host',
          icon: '🍿',
          run: () => {
            onClose();
            navigate(`/party/${cleanCode}`);
          }
        }
      : null;

    if (partyItem && matched.length === 0) out.push(partyItem);

    if (q.length >= 2) {
      const matchedCloud = matchLibraryQuery(cloudMetaPool, q, (entry) => entry.hay, 4);
      for (const { item, provName, cleanTitle } of matchedCloud) {
        out.push({
          id: `cloud-${item.id}`,
          section: 'Debrid Cloud',
          label: cleanTitle,
          sub: `${provName} · Instant play`,
          badge: '⚡ Cloud',
          icon: '☁',
          run: () => {
            onClose();
            void (async () => {
              try {
                let url = typeof item.streamUrl === 'string' ? item.streamUrl.trim() : '';
                let streamType = item.streamType || localMediaStreamType(item.name || '');
                if (!url || !/^https?:\/\//i.test(url)) {
                  const link = typeof item.link === 'string' ? item.link.trim() : '';
                  if (!link) { toast('No stream link available', 'error'); return; }
                  const unlocked = await api.debridUnrestrict(item.provider, link);
                  url = unlocked.url;
                  streamType = unlocked.streamType || localMediaStreamType(unlocked.filename || cleanTitle) || detectStreamType(url);
                } else if (streamType === 'unknown') {
                  streamType = detectStreamType(url);
                }
                openPlayer({ url, title: cleanTitle, name: cleanTitle, site: provName, type: streamType });
              } catch (err) {
                toast((err as Error).message || 'Could not start Debrid stream', 'error');
              }
            })();
          }
        });
      }

      const matchedLocal = matchLibraryQuery(localMetaPool, q, (entry) => entry.hay, 4);
      for (const { it, streamUrl, extLabel } of matchedLocal) {
        out.push({
          id: `local-${it.id}`,
          section: 'Local Media',
          label: it.title || it.name,
          sub: `${extLabel} · Direct play`,
          icon: '📁',
          run: () => {
            onClose();
            openPlayer({
              url: streamUrl, title: it.title || it.name, name: it.title || it.name,
              site: 'Local Media', type: localMediaStreamType(it.ext || it.name),
              season: it.season, episode: it.episode
            });
          }
        });
      }
    }

    for (const item of titles) {
      out.push({
        id: `title-${item.type}-${item.id}`,
        section: 'Titles',
        label: item.name,
        sub: [item.type === 'series' ? 'TV Series' : 'Movie', (item.year || '').split('–')[0], item.rating ? `★ ${item.rating}` : ''].filter(Boolean).join(' · '),
        icon: item.type === 'series' ? '📺' : '🎬',
        run: () => { onClose(); navigate(`/title/${item.type}/${item.id}`); }
      });
    }

    for (const ch of channels) {
      out.push({
        id: `ch-${ch.id}`,
        section: 'Live TV Channels',
        label: ch.name,
        sub: ch.group || 'IPTV Channel',
        icon: '📡',
        run: () => { onClose(); openPlayer(channelToPlayerReq(ch, { list: channels })); }
      });
    }

    out.push(...matched);
    if (partyItem && matched.length > 0) out.push(partyItem);

    if (q.length >= 2) {
      out.push({
        id: 'full-search',
        section: 'Search',
        label: `Full search for "${query.trim()}"`,
        sub: 'Open Search screen with all catalogs & sources',
        icon: '🔍',
        run: () => { onClose(); navigate(`/search/${encodeURIComponent(query.trim())}`); }
      });
    }

    return out;
  }, [query, titles, channels, cloudMetaPool, localMetaPool, staticItems, onClose]);

  useEffect(() => {
    setActiveIdx((cur) => {
      if (!items.length) return 0;
      return cur >= items.length ? 0 : cur;
    });
  }, [items.length]);

  useEffect(() => {
    setActiveIdx(0);
  }, [query]);

  // Keep active command row scrolled into view on arrow / D-pad navigation
  useEffect(() => {
    if (!open) return;
    const btn = itemRefs.current[activeIdx];
    if (!btn) return;
    try { btn.scrollIntoView({ block: 'nearest' }); } catch { try { btn.scrollIntoView(false); } catch { /* ignore */ } }
  }, [open, activeIdx]);

  if (!open) return null;

  const onKeyDown = (e: React.KeyboardEvent): void => {
    const k = e.key;
    const code = e.keyCode;
    if (k === 'Escape' || code === 27 || code === 10009 || code === 461 || code === 462) {
      e.preventDefault();
      e.stopPropagation();
      e.nativeEvent.stopImmediatePropagation?.();
      onClose();
      return;
    }
    if (k === 'ArrowDown' || k === 'Down' || code === 40) {
      e.preventDefault();
      e.stopPropagation();
      e.nativeEvent.stopImmediatePropagation?.();
      setActiveIdx((i) => (items.length ? (i + 1) % items.length : 0));
      return;
    }
    if (k === 'ArrowUp' || k === 'Up' || code === 38) {
      e.preventDefault();
      e.stopPropagation();
      e.nativeEvent.stopImmediatePropagation?.();
      setActiveIdx((i) => (items.length ? (i - 1 + items.length) % items.length : 0));
      return;
    }
    if (k === 'Home') {
      e.preventDefault();
      e.stopPropagation();
      setActiveIdx(0);
      return;
    }
    if (k === 'End' && items.length) {
      e.preventDefault();
      e.stopPropagation();
      setActiveIdx(items.length - 1);
      return;
    }
    if (k === 'Enter' || code === 13) {
      if (document.activeElement === closeBtnRef.current) {
        e.preventDefault();
        e.stopPropagation();
        onClose();
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      const picked = items[activeIdx];
      if (picked) picked.run();
    }
  };

  return (
    <div className="menu-scrim cmd-scrim" onClick={onClose}>
      <div className="cmd-palette" role="dialog" aria-modal="true" aria-label="Command Palette" onClick={(e) => e.stopPropagation()} onKeyDown={onKeyDown}>
        <div className="cmd-head">
          <span className="cmd-search-ic">⌘</span>
          <input
            ref={inputRef}
            data-nav="native"
            className="cmd-input"
            placeholder="Search movies, IPTV, screens, themes, or Party code…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          {searching && <span className="muted small">Searching…</span>}
          <button ref={closeBtnRef} type="button" data-nav className="chipbtn" onClick={onClose}>Esc</button>
        </div>
        <div className="cmd-list" role="listbox" aria-label="Commands">
          {items.map((it, idx) => {
            const showSec = idx === 0 || items[idx - 1].section !== it.section;
            return (
              <div key={it.id}>
                {showSec && <div className="cmd-sec">{it.section}</div>}
                <button
                  ref={(el) => { itemRefs.current[idx] = el; }}
                  type="button"
                  data-nav
                  role="option"
                  aria-selected={idx === activeIdx}
                  className={`cmd-item ${idx === activeIdx ? 'on' : ''}`}
                  onMouseEnter={() => setActiveIdx(idx)}
                  onFocus={() => setActiveIdx(idx)}
                  onClick={it.run}
                >
                  <span className="cmd-ic">{it.icon}</span>
                  <span className="cmd-meta">
                    <span className="cmd-lbl">{it.label}</span>
                    {it.sub && <span className="cmd-sub">{it.sub}</span>}
                  </span>
                  {it.badge && <span className="cmd-badge">{it.badge}</span>}
                </button>
              </div>
            );
          })}
          {!items.length && <div className="muted small" style={{ padding: 18, textAlign: 'center' }}>No commands or titles found.</div>}
        </div>
        <div className="cmd-foot muted small">
          <span>↑↓ Navigate</span>
          <span>↵ Select</span>
          <span>Esc Close</span>
          <span>Tip: Paste a 6-char Watch Party code to join instantly</span>
        </div>
      </div>
    </div>
  );
}
