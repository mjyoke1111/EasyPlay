import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { api, isStandaloneMode } from '../api';
import { navigate, openPlayer, toast } from '../store';
import { tt } from '../i18n';
import { AddIndexCard, channelToPlayerReq, lsJson, lsSetJson } from './shared';
import { detectStreamType, mergeIptvCategories, sortIptvCategories } from '@easyplay/core';
import type { IptvPlaylist, IptvChannel, IptvPin, IptvHistoryEntry, FavoriteEntry } from '@easyplay/core';
import {
  buildCountryCards, countryFlag, countryName, DISMISSED_KEY, EMPTY_FORM, formatChannelSubtitle,
  type CheckState, type Kind, type ViewMode
} from './iptv-helpers';
import { EpgGuideView, IptvCard } from './IptvGuide';

export { countryFlag, countryName } from './iptv-helpers';

const PAGE_STEP = 60;

const PLAYLIST_KINDS: ReadonlyArray<readonly [Kind, string]> = [
  ['m3u', 'M3U playlist'],
  ['xtream', 'Xtream Codes'],
  ['stalker', 'Stalker portal'],
  ['stream', 'Single stream link']
];

const MultiView = lazy(() => import('./multiview').then((m) => ({ default: m.MultiView })));

function AddPlaylistForm({
  form,
  busy,
  onField,
  onSubmit,
  firstInputRef,
  compactHeading
}: {
  form: typeof EMPTY_FORM;
  busy: boolean;
  onField: <K extends keyof typeof EMPTY_FORM>(k: K, v: (typeof EMPTY_FORM)[K]) => void;
  onSubmit: () => void;
  firstInputRef?: RefObject<HTMLInputElement | null>;
  compactHeading?: boolean;
}): JSX.Element {
  return (
    <section className={compactHeading ? 'add-source iptv-modal-form' : 'add-source'}>
      {compactHeading ? <h3 style={{ margin: '0 0 8px' }}>Add playlist</h3> : <h2>Add playlist</h2>}
      <div className="toolbar wrap" role="radiogroup" aria-label="Playlist type">
        {PLAYLIST_KINDS.map(([kindVal, kindLabel]) => (
          <button
            key={kindVal}
            type="button"
            data-nav
            role="radio"
            aria-checked={form.kind === kindVal}
            className={form.kind === kindVal ? 'chipbtn on' : 'chipbtn'}
            onClick={() => onField('kind', kindVal)}
          >
            {kindLabel}
          </button>
        ))}
      </div>
      <div className="toolbar wrap">
        <input
          ref={firstInputRef}
          data-nav="native"
          placeholder={tt('Name')}
          value={form.name}
          onChange={(e) => onField('name', e.target.value)}
        />
        <input
          data-nav="native"
          placeholder={form.kind === 'stalker' ? 'Portal URL (http://portal/c/)' : form.kind === 'stream' ? 'Stream link (.m3u8), e.g. a camera or one channel' : 'Playlist / portal URL'}
          value={form.url}
          onChange={(e) => onField('url', e.target.value)}
        />
        {form.kind === 'xtream' && (
          <>
            <input data-nav="native" placeholder={tt('Username')} value={form.username} onChange={(e) => onField('username', e.target.value)} />
            <input data-nav="native" type="password" placeholder={tt('Password')} value={form.password} onChange={(e) => onField('password', e.target.value)} />
          </>
        )}
        {form.kind === 'stalker' && (
          <input data-nav="native" placeholder="MAC (00:1A:79:…)" value={form.mac} onChange={(e) => onField('mac', e.target.value)} />
        )}
        {(form.kind === 'm3u' || form.kind === 'xtream') && (
          <input data-nav="native" placeholder={tt('EPG XMLTV URL (optional)')} value={form.epgUrl} onChange={(e) => onField('epgUrl', e.target.value)} />
        )}
        <button type="button" className="primary" data-nav onClick={onSubmit} disabled={busy}>
          {busy ? 'Loading…' : 'Add & load'}
        </button>
      </div>
      {form.kind === 'stalker' && isStandaloneMode() && (
        <div className="toolbar wrap">
          <span className="muted small">
            Stalker portals require a connected easyPLAY host server (Settings → Connection).
          </span>
          <button type="button" data-nav className="chipbtn" onClick={() => navigate('/settings?open=connection')}>
            Open Connection Settings
          </button>
        </div>
      )}
    </section>
  );
}

export function Iptv(): JSX.Element {
  const [playlists, setPlaylists] = useState<IptvPlaylist[]>([]);
  const [pins, setPins] = useState<IptvPin[]>([]);
  const [recent, setRecent] = useState<IptvHistoryEntry[]>([]);
  const [favChannels, setFavChannels] = useState<FavoriteEntry[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<ViewMode>('countries');
  const [channels, setChannels] = useState<IptvChannel[]>([]);
  const [offlineChannels, setOfflineChannels] = useState<Array<IptvChannel & { playlistName: string }>>([]);
  const [groups, setGroups] = useState<string[]>([]);
  const [countryGroups, setCountryGroups] = useState<string[]>([]);
  const [languages, setLanguages] = useState<string[]>([]);
  const [countries, setCountries] = useState<string[]>([]);
  const [countryCounts, setCountryCounts] = useState<Record<string, number>>({});
  const [playlistTotal, setPlaylistTotal] = useState(0);
  const [country, setCountry] = useState('');
  const [playlistModalOpen, setPlaylistModalOpen] = useState(false);
  const [group, setGroup] = useState('');
  const [language, setLanguage] = useState('');
  const [hidden, setHidden] = useState(0);
  const [filterShow, setFilterShow] = useState<'' | 'working' | 'offline'>('');
  const [check, setCheck] = useState<CheckState>({ running: false, tested: 0, total: 0, offline: 0 });
  const [query, setQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [visibleCount, setVisibleCount] = useState(PAGE_STEP);
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState(EMPTY_FORM);

  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  const mountedRef = useRef(true);
  const channelsReqIdRef = useRef(0);
  const wasCheckingRef = useRef(false);
  const lastLiveRefreshRef = useRef(0);
  const lastSeenOfflineRef = useRef(0);
  const autoCheckedPlRef = useRef<Set<string>>(new Set());
  const sentinelRef = useRef<HTMLDivElement | null>(null);

  const countriesTabRef = useRef<HTMLButtonElement | null>(null);
  const channelsTabRef = useRef<HTMLButtonElement | null>(null);
  const epgTabRef = useRef<HTMLButtonElement | null>(null);
  const multiviewTabRef = useRef<HTMLButtonElement | null>(null);
  const addPlaylistBtnRef = useRef<HTMLButtonElement | null>(null);
  const backToCountriesRef = useRef<HTMLButtonElement | null>(null);
  const modalFirstFocusRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  // Debounce channel search input by 150ms for smooth typing on large channel lists
  useEffect(() => {
    const tmr = window.setTimeout(() => setDebouncedQuery(query), 150);
    return () => window.clearTimeout(tmr);
  }, [query]);

  // Reset progressive card window whenever scope or filters change
  useEffect(() => {
    setVisibleCount(PAGE_STEP);
  }, [selected, country, group, language, debouncedQuery, filterShow]);

  const reloadFavorites = useCallback((): void => {
    void api.favorites.list()
      .then((all) => { if (mountedRef.current) setFavChannels(all.filter((f) => f.kind === 'channel')); })
      .catch(() => undefined);
  }, []);

  const reloadPlaylists = useCallback((): void => {
    void api.iptv.playlists().then((list) => { if (mountedRef.current) setPlaylists(list); }).catch((err) => toast((err as Error).message, 'error'));
    void api.iptv.pins().then((list) => { if (mountedRef.current) setPins(list); }).catch(() => undefined);
    void api.iptv.history().then((list) => { if (mountedRef.current) setRecent(list); }).catch(() => undefined);
    reloadFavorites();
  }, [reloadFavorites]);

  const loadChannels = useCallback((
    playlistId: string | null,
    ov: { group?: string; language?: string; country?: string; q?: string; show?: '' | 'working' | 'offline' } = {}
  ): void => {
    const reqId = ++channelsReqIdRef.current;
    if (!playlistId) {
      setChannels([]);
      setGroups([]);
      setCountryGroups([]);
      setLanguages([]);
      setCountries([]);
      setCountryCounts({});
      setPlaylistTotal(0);
      setHidden(0);
      return;
    }
    const effGroup = ov.group ?? group;
    const effLang = ov.language ?? language;
    const effCountry = ov.country ?? country;
    const effQ = ov.q ?? debouncedQuery;
    const effShow = ov.show ?? filterShow;
    void api.iptv
      .channels(playlistId, { group: effGroup, language: effLang, country: effCountry, q: effQ, show: effShow })
      .then((r) => {
        if (!mountedRef.current || reqId !== channelsReqIdRef.current) return;
        setChannels(r.channels);
        setGroups(r.groups);
        setLanguages(r.languages);
        setCountries(r.countries ?? []);
        setCountryCounts(r.countryCounts ?? {});
        if (!effCountry && !effGroup && !effLang && !effQ && !effShow) {
          setPlaylistTotal(r.total);
        }
        if (effCountry && !effGroup && !effLang && !effQ && !effShow) {
          const catSet = new Set<string>();
          for (let i = 0; i < r.channels.length; i++) {
            const parts = mergeIptvCategories(r.channels[i].group).split(';');
            for (let j = 0; j < parts.length; j++) {
              const clean = parts[j].trim();
              if (clean) catSet.add(clean);
            }
          }
          setCountryGroups(sortIptvCategories([...catSet]));
        } else if (!effCountry) {
          setCountryGroups([]);
        }
        setHidden(r.hidden);
        setCheck(r.check);
      })
      .catch((err) => {
        if (mountedRef.current && reqId === channelsReqIdRef.current) toast((err as Error).message, 'error');
      });
  }, [group, language, country, debouncedQuery, filterShow]);

  useEffect(() => {
    reloadPlaylists();
    void api.iptv.checkStatus().then((c) => {
      if (mountedRef.current) {
        lastSeenOfflineRef.current = c.offline;
        wasCheckingRef.current = c.running;
        setCheck(c);
      }
    }).catch(() => undefined);
    void (async () => {
      try {
        const [typed, pls] = await Promise.all([api.sources.list(), api.iptv.playlists()]);
        const dismissed = new Set<string>(lsJson<string[]>(DISMISSED_KEY, []));
        const existing = new Set(pls.map((p) => p.url));
        const toAdd = typed.filter((s) => {
          const meta = s as { type?: string; adult?: boolean };
          return meta.type === 'playlist' && !meta.adult && s.enabled !== false && s.url && !existing.has(s.url) && !dismissed.has(s.id);
        });
        for (const s of toAdd) {
          try {
            toast(`Loading ${s.name}…`);
            const pl = await api.iptv.add({ name: s.name, kind: 'm3u', url: s.url });
            if (!pl.channelCount) await api.iptv.refresh(pl.id);
            toast(`${s.name}: ${pl.channelCount ?? 0} channels`, 'ok');
          } catch (err) {
            toast(`${s.name}: ${(err as Error).message}`, 'error');
          }
        }
        if (toAdd.length) reloadPlaylists();
        const pls2 = await api.iptv.playlists();
        const emptyPls = pls2.filter((x) => !x.channelCount);
        for (const p of emptyPls) {
          try {
            toast(`Loading ${p.name}…`);
            await api.iptv.refresh(p.id);
            toast(`${p.name}: channels loaded`, 'ok');
          } catch (err) {
            toast(`${p.name}: ${(err as Error).message}`, 'error');
          }
        }
        if (toAdd.length || emptyPls.length) {
          reloadPlaylists();
          const targetId = selectedRef.current || pls2[0]?.id || null;
          if (targetId) loadChannels(targetId);
        }
      } catch { /* server offline */ }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    loadChannels(selected, { q: debouncedQuery });
    if (filterShow === 'offline') {
      let alive = true;
      void api.iptv.offline().then((r) => { if (alive && mountedRef.current) setOfflineChannels(r.channels); }).catch(() => undefined);
      return () => { alive = false; };
    }
  }, [selected, group, language, country, filterShow, debouncedQuery, loadChannels]);

  // Auto-open the first playlist so the Live TV tab never looks empty
  useEffect(() => {
    if (!selected && playlists.length) setSelected(playlists[0].id);
    else if (selected && playlists.length && !playlists.some((p) => p.id === selected)) setSelected(playlists[0].id);
  }, [playlists, selected]);

  // Auto-trigger background probe once per M3U playlist per session (only unchecked channels)
  const selectedPlaylist = useMemo(() => playlists.find((p) => p.id === selected) ?? null, [playlists, selected]);
  useEffect(() => {
    if (!selected || !selectedPlaylist || selectedPlaylist.kind !== 'm3u') return;
    if (autoCheckedPlRef.current.has(selected) || check.running) return;
    const knownCount = playlistTotal || selectedPlaylist.channelCount || countries.length || groups.length;
    if (!knownCount) return;
    autoCheckedPlRef.current.add(selected);
    void api.iptv.check(selected, { onlyUnchecked: true })
      .then((r) => {
        if (!mountedRef.current) return;
        if (r.running || r.total > 0) {
          wasCheckingRef.current = r.running;
          lastSeenOfflineRef.current = r.offline;
          setCheck({ running: r.running, tested: r.tested, total: r.total, offline: r.offline });
        }
      })
      .catch(() => undefined);
  }, [selected, selectedPlaylist, playlistTotal, countries.length, groups.length, check.running]);

  // Subscribe to live WS / standalone health check and playlist events
  useEffect(() => {
    const onCheckEvent = (e: Event): void => {
      const c = (e as CustomEvent<CheckState>).detail;
      if (!c || typeof c.tested !== 'number' || !mountedRef.current) return;
      setCheck(c);
      if (c.running) {
        wasCheckingRef.current = true;
        const now = Date.now();
        if (c.offline > lastSeenOfflineRef.current && now - lastLiveRefreshRef.current >= 4000) {
          lastSeenOfflineRef.current = c.offline;
          lastLiveRefreshRef.current = now;
          loadChannels(selectedRef.current);
        }
      } else {
        const didFinish = wasCheckingRef.current;
        wasCheckingRef.current = false;
        lastSeenOfflineRef.current = c.offline;
        if (didFinish) loadChannels(selectedRef.current);
      }
    };
    const onPlaylistsEvent = (): void => {
      if (mountedRef.current) reloadPlaylists();
    };
    window.addEventListener('easyplay:iptv-check', onCheckEvent);
    window.addEventListener('easyplay:iptv', onPlaylistsEvent);
    return () => {
      window.removeEventListener('easyplay:iptv-check', onCheckEvent);
      window.removeEventListener('easyplay:iptv', onPlaylistsEvent);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reloadPlaylists]);

  // Fallback poll in case WebSocket is unavailable while probing
  useEffect(() => {
    if (!check.running) return;
    wasCheckingRef.current = true;
    const timer = window.setInterval(() => {
      void api.iptv.checkStatus().then((c) => {
        if (!mountedRef.current) return;
        setCheck(c);
        const now = Date.now();
        if (!c.running) {
          wasCheckingRef.current = false;
          lastSeenOfflineRef.current = c.offline;
          loadChannels(selectedRef.current);
        } else if (c.offline > lastSeenOfflineRef.current && now - lastLiveRefreshRef.current >= 4000) {
          lastSeenOfflineRef.current = c.offline;
          lastLiveRefreshRef.current = now;
          loadChannels(selectedRef.current);
        }
      }).catch(() => undefined);
    }, 2000);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [check.running]);

  const closePlaylistModal = useCallback((): void => {
    setPlaylistModalOpen(false);
    window.setTimeout(() => {
      try { addPlaylistBtnRef.current?.focus(); } catch { /* ignore */ }
    }, 0);
  }, []);

  useEffect(() => {
    if (!playlistModalOpen) return;
    const tmr = window.setTimeout(() => {
      try { modalFirstFocusRef.current?.focus(); } catch { /* ignore */ }
    }, 0);
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closePlaylistModal();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.clearTimeout(tmr);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [playlistModalOpen, closePlaylistModal]);

  const countryCards = useMemo(
    () => buildCountryCards(countries, countryCounts, ''),
    [countries, countryCounts]
  );
  const hasCountries = countries.length > 0 || Object.keys(countryCounts).length > 0;

  const displayedChannels = useMemo(() => {
    const q = debouncedQuery.trim().toLowerCase();
    if (!q) return channels;
    return channels.filter((c) => (
      c.name.toLowerCase().indexOf(q) >= 0 ||
      (c.group || '').toLowerCase().indexOf(q) >= 0 ||
      (c.language || '').toLowerCase().indexOf(q) >= 0
    ));
  }, [channels, debouncedQuery]);

  const shownChannels = useMemo(
    () => displayedChannels.slice(0, visibleCount),
    [displayedChannels, visibleCount]
  );
  const hasMoreChannels = visibleCount < displayedChannels.length;

  // Auto-append next 60 channel cards as the user scrolls near the bottom sentinel
  useEffect(() => {
    if (!hasMoreChannels || typeof IntersectionObserver === 'undefined') return;
    const el = sentinelRef.current;
    if (!el) return;
    const io = new IntersectionObserver(
      (entries) => {
        for (let i = 0; i < entries.length; i++) {
          if (entries[i].isIntersecting) {
            setVisibleCount((n) => Math.min(displayedChannels.length, n + PAGE_STEP));
            break;
          }
        }
      },
      { rootMargin: '300px' }
    );
    io.observe(el);
    return () => io.disconnect();
  }, [hasMoreChannels, displayedChannels.length]);

  const channelsById = useMemo(() => new Map(channels.map((c) => [c.id, c])), [channels]);
  const channelsByUrl = useMemo(() => new Map(channels.map((c) => [c.url, c])), [channels]);
  const playlistsRef = useRef(playlists);
  playlistsRef.current = playlists;
  const displayedChannelsRef = useRef(displayedChannels);
  displayedChannelsRef.current = displayedChannels;

  const selectPlaylist = useCallback((id: string): void => {
    setSelected(id);
    setCountry('');
    setGroup('');
    setCountryGroups([]);
    setLanguage('');
    setQuery('');
    setDebouncedQuery('');
    setFilterShow('');
  }, []);

  const restore = async (id?: string): Promise<void> => {
    await api.iptv.restore(id, !id).catch(() => undefined);
    if (id) {
      setOfflineChannels((list) => list.filter((c) => c.id !== id));
      setHidden((n) => Math.max(0, n - 1));
    } else {
      setOfflineChannels([]);
      setHidden(0);
    }
    setFilterShow('');
    loadChannels(selected, { show: '' });
    toast(tt(id ? 'Channel is back in the lists' : 'Channels are back in the lists'), 'ok');
  };

  const addPlaylist = async (): Promise<void> => {
    const name = form.name.trim();
    const url = form.url.trim();
    const username = form.username.trim();
    const password = form.password.trim();
    const mac = form.mac.trim();
    const epgUrl = form.epgUrl.trim();
    if (!name || !url) {
      toast(tt('Name and URL are required'), 'error');
      return;
    }
    if (form.kind === 'stalker' && !mac) {
      toast(tt('Portal URL and MAC address are required for Stalker'), 'error');
      return;
    }
    if (form.kind === 'xtream' && (!username || !password)) {
      toast(tt('Username and password are required for Xtream Codes'), 'error');
      return;
    }
    setBusy(true);
    try {
      const pl = await api.iptv.add({
        name,
        kind: form.kind,
        url,
        username: username || undefined,
        password: password || undefined,
        mac: mac || undefined,
        epgUrl: epgUrl || undefined
      });
      reloadPlaylists();
      selectPlaylist(pl.id);
      if (pl.channelCount) {
        toast(`${pl.channelCount} channels loaded`, 'ok');
        setForm(EMPTY_FORM);
        if (playlistModalOpen) closePlaylistModal();
      } else if ('error' in pl && pl.error) {
        toast(`Saved, but load failed: ${(pl as { error?: string }).error}`, 'error');
      } else {
        toast('Playlist saved, but 0 channels were loaded — check the URL or press Refresh', 'info');
      }
    } catch (err) {
      toast((err as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };

  const refresh = async (id: string): Promise<void> => {
    setBusy(true);
    try {
      const r = await api.iptv.refresh(id);
      toast(`${r.channelCount} channels refreshed`, 'ok');
      autoCheckedPlRef.current.delete(id);
      reloadPlaylists();
      if (selected === id) loadChannels(id);
    } catch (err) {
      toast((err as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };

  const triggerManualCheck = useCallback((): void => {
    void api.iptv.check(selected ?? undefined)
      .then((r) => {
        wasCheckingRef.current = r.running;
        lastSeenOfflineRef.current = r.offline;
        setCheck({ running: r.running, tested: r.tested, total: r.total, offline: r.offline });
        if (r.running) toast(`Checking ${r.total} channels in the background…`, 'info');
        else if (isStandaloneMode()) toast('Live channel probing is available on Android, iOS, Desktop, or with a connected server.', 'info');
      })
      .catch((err) => toast((err as Error).message, 'error'));
  }, [selected]);

  const play = useCallback(async (ch: IptvChannel): Promise<void> => {
    const list = displayedChannelsRef.current;
    const pl = playlistsRef.current.find((p) => p.id === ch.playlistId);
    try {
      let url = ch.url;
      if (pl?.kind === 'stalker') url = (await api.iptv.stalkerLink(ch.playlistId, ch.id)).url;
      openPlayer(channelToPlayerReq(ch, { url, list, maxList: 200 }));
      void api.iptv.epg(ch.playlistId, ch.id)
        .then((epg) => {
          if (epg?.now) toast(`Now: ${epg.now.title}${epg.next ? ` · Next: ${epg.next.title}` : ''}`, 'info');
        })
        .catch(() => undefined);
      void api.iptv
        .recordHistory({
          channelId: ch.id,
          playlistId: ch.playlistId,
          name: ch.name,
          logo: ch.logo,
          group: ch.group,
          country: ch.country,
          url: pl?.kind === 'stalker' ? undefined : ch.url
        })
        .then((entry) => {
          if (mountedRef.current) setRecent((cur) => [entry, ...cur.filter((r) => r.channelId !== entry.channelId)].slice(0, 24));
        })
        .catch(() => undefined);
    } catch (err) {
      toast((err as Error).message, 'error');
    }
  }, []);

  const playSync = useCallback((c: IptvChannel): void => { void play(c); }, [play]);

  const starChannel = useCallback((c: IptvChannel): void => {
    void api.favorites
      .add({ url: c.url, title: c.name, kind: 'channel', site: c.group })
      .then(() => { toast(`Starred ${c.name}`, 'ok'); reloadFavorites(); })
      .catch((err) => toast((err as Error).message, 'error'));
  }, [reloadFavorites]);

  const switchViewMode = useCallback((next: ViewMode): void => {
    if ((next === 'epg' || next === 'countries') && !selectedRef.current && playlistsRef.current[0]) {
      setSelected(playlistsRef.current[0].id);
    }
    if (next === 'countries') {
      setCountry('');
      setGroup('');
      setLanguage('');
      setFilterShow('');
    }
    setViewMode(next);
    window.setTimeout(() => {
      const target = next === 'countries' ? countriesTabRef.current : next === 'channels' ? channelsTabRef.current : next === 'epg' ? epgTabRef.current : multiviewTabRef.current;
      if (target && (!document.activeElement || document.activeElement === document.body)) {
        try { target.focus(); } catch { /* ignore */ }
      }
    }, 0);
  }, []);

  const onTabListKeyDown = useCallback((e: React.KeyboardEvent): void => {
    const order: ViewMode[] = ['countries', 'channels', 'epg', 'multiview'];
    const refs = [countriesTabRef, channelsTabRef, epgTabRef, multiviewTabRef];
    const cur = order.indexOf(viewMode);
    if (e.key === 'ArrowRight' && cur >= 0 && cur < order.length - 1) {
      e.preventDefault();
      e.stopPropagation();
      switchViewMode(order[cur + 1]);
      refs[cur + 1].current?.focus();
    } else if (e.key === 'ArrowLeft' && cur > 0) {
      e.preventDefault();
      e.stopPropagation();
      switchViewMode(order[cur - 1]);
      refs[cur - 1].current?.focus();
    }
  }, [viewMode, switchViewMode]);

  const setField = <K extends keyof typeof EMPTY_FORM>(k: K, v: (typeof EMPTY_FORM)[K]): void =>
    setForm((cur) => ({ ...cur, [k]: v }));

  const openCountryDrilldown = useCallback((code: string): void => {
    setCountry(code);
    setGroup('');
    setLanguage('');
    setQuery('');
    setDebouncedQuery('');
    setFilterShow('');
    const rootCls = typeof document !== 'undefined' ? document.documentElement?.classList : null;
    if (rootCls && (rootCls.contains('input-kbd') || rootCls.contains('is-tv'))) {
      window.setTimeout(() => {
        try { backToCountriesRef.current?.focus(); } catch { /* ignore */ }
      }, 0);
    }
  }, []);

  const exitToCountries = useCallback((): void => {
    setCountry('');
    setGroup('');
    setCountryGroups([]);
    setLanguage('');
    setQuery('');
    setDebouncedQuery('');
    setFilterShow('');
    setViewMode('countries');
  }, []);

  const visibleTotal = playlistTotal || (selectedPlaylist?.channelCount ?? 0) || displayedChannels.length;
  const showCountriesHub = viewMode === 'countries' && !country && hasCountries && filterShow !== 'offline';
  const showHistoryRows = showCountriesHub;
  const activeGroups = country && countryGroups.length > 0 ? countryGroups : groups;
  const remainingCount = Math.max(0, displayedChannels.length - visibleCount);

  return (
    <div className="screen iptv-screen">
      <h1 className="sr-only">Live TV / IPTV</h1>

      {/* Top status text & + Playlist pill */}
      <div className="iptv-topbar">
        <div className="iptv-status-wrap" aria-live="polite">
          {playlists.length === 0 ? (
            <span className="iptv-status-text">Live TV — add an M3U, Xtream Codes, or Stalker playlist</span>
          ) : check.running ? (
            <span className="iptv-status-text">
              Checking channels… {check.tested.toLocaleString()} of {check.total.toLocaleString()} tested, offline ones are hidden
            </span>
          ) : hidden > 0 ? (
            <span className="iptv-status-text">
              {visibleTotal.toLocaleString()} channels · {hidden.toLocaleString()} offline hidden
            </span>
          ) : check.tested > 0 && check.total > 0 ? (
            <span className="iptv-status-text">
              {check.tested.toLocaleString()} of {check.total.toLocaleString()} tested, offline ones are hidden
            </span>
          ) : (
            <span className="iptv-status-text">
              {visibleTotal.toLocaleString()} channels{countryCards.length > 0 ? ` · ${countryCards.length} countries` : ''}
            </span>
          )}
        </div>
        <button
          ref={addPlaylistBtnRef}
          type="button"
          data-nav
          className="iptv-add-pill"
          onClick={() => setPlaylistModalOpen(true)}
        >
          + Playlist
        </button>
      </div>

      {/* Continue watching */}
      {showHistoryRows && recent.length > 0 && (
        <section aria-label="Continue watching">
          <div className="row-title iptv-row-title">
            <h2>Continue watching</h2>
            <span className="muted iptv-row-count">{recent.length}</span>
          </div>
          <div className="row iptv-cw-row">
            {recent.slice(0, 12).map((h) => {
              const ch = channelsById.get(h.channelId);
              const pl = playlistsRef.current.find((p) => p.id === h.playlistId);
              const openPl = (): void => {
                setSelected(h.playlistId);
                setCountry('');
                setQuery(h.name);
                setViewMode('channels');
              };
              const playDirect = ch
                ? () => void play(ch)
                : (h.url && pl?.kind !== 'stalker')
                  ? () => {
                    openPlayer({ url: h.url!, title: h.name, site: h.group, live: true, type: detectStreamType(h.url!) });
                    void api.iptv.recordHistory({
                      channelId: h.channelId,
                      playlistId: h.playlistId,
                      name: h.name,
                      logo: h.logo,
                      group: h.group,
                      country: h.country,
                      url: h.url
                    }).catch(() => undefined);
                  }
                  : undefined;
              return (
                <IptvCard
                  key={h.channelId}
                  variant="continue"
                  title={h.name}
                  sub={formatChannelSubtitle(h.group || ch?.group, h.country || ch?.country)}
                  logo={h.logo || ch?.logo}
                  onClick={playDirect ?? openPl}
                  menuItems={[
                    { label: playDirect ? 'Play this channel' : 'Find in playlist', onSelect: playDirect ?? openPl },
                    { label: 'Open playlist', onSelect: openPl }
                  ]}
                />
              );
            })}
          </div>
        </section>
      )}

      {/* Favorites */}
      {showHistoryRows && favChannels.length > 0 && (
        <section aria-label="Favorites">
          <div className="row-title iptv-row-title">
            <h2>Favorites</h2>
            <span className="muted iptv-row-count">{favChannels.length}</span>
          </div>
          <div className="row iptv-cw-row">
            {favChannels.map((f) => {
              const hit = channelsByUrl.get(f.url);
              const onPlay = (): void => {
                if (hit) void play(hit);
                else openPlayer({ url: f.url, title: f.title, site: f.site, live: true, type: detectStreamType(f.url) });
              };
              return (
                <IptvCard
                  key={f.key}
                  variant="continue"
                  title={f.title}
                  sub={formatChannelSubtitle(f.site || hit?.group, hit?.country, 'Favorite channel')}
                  logo={hit?.logo}
                  avatar="♥"
                  onClick={onPlay}
                  menuItems={[
                    { label: 'Play this channel', onSelect: onPlay },
                    {
                      label: 'Remove from favorites',
                      danger: true,
                      onSelect: () => void api.favorites.remove(f.key).then(() => setFavChannels((l) => l.filter((x) => x.key !== f.key))).catch(() => undefined)
                    }
                  ]}
                />
              );
            })}
          </div>
        </section>
      )}

      {/* Existing saved pins (only if user already pinned a list) */}
      {showCountriesHub && pins.length > 0 && (
        <div className="toolbar wrap" style={{ margin: '8px 0' }}>
          <span className="muted small">Pinned</span>
          {pins.map((pin) => (
            <span key={pin.id} className="chip">
              <button
                type="button"
                data-nav
                onClick={() => {
                  const p = pin as typeof pin & { country?: string };
                  if (p.playlistId) setSelected(p.playlistId);
                  setGroup(p.group ?? '');
                  setLanguage(p.language ?? '');
                  setCountry(p.country ?? '');
                  setViewMode('channels');
                }}
              >
                {pin.name}
              </button>
              <button
                type="button"
                data-nav
                title="Unpin"
                aria-label={`Unpin ${pin.name}`}
                onClick={() => void api.iptv.unpin(pin.id).then(() => setPins((l) => l.filter((p) => p.id !== pin.id))).catch(() => undefined)}
              >
                ✕
              </button>
            </span>
          ))}
        </div>
      )}

      {/* Main Content */}
      {viewMode === 'multiview' ? (
        <>
          <div className="iptv-section-head">
            <div className="iptv-section-title">
              {hasCountries && (
                <button type="button" data-nav className="back-btn" onClick={exitToCountries}>
                  ← Countries
                </button>
              )}
              <h2 style={{ margin: 0 }}>Multi-View</h2>
            </div>
          </div>
          <Suspense fallback={<div className="muted small" style={{ padding: 20 }}>Loading Multi-View Split Screen…</div>}>
            <MultiView channels={displayedChannels} embedded />
          </Suspense>
        </>
      ) : playlists.length === 0 ? (
        <>
          <div className="empty-state">
            <h2 style={{ margin: '0 0 8px' }}>Live TV</h2>
            <AddIndexCard
              variant="iptv"
              text={import.meta.env.VITE_BYO_SOURCES === '1'
                ? 'No playlists yet — add your M3U, Xtream Codes, or Stalker playlist below.'
                : 'No playlists yet — add easyPLAY sources or one below.'}
              onActivated={reloadPlaylists}
            />
          </div>
          <AddPlaylistForm
            form={form}
            busy={busy}
            onField={setField}
            onSubmit={() => void addPlaylist()}
          />
        </>
      ) : viewMode === 'epg' ? (
        <>
          <div className="iptv-section-head">
            <div className="iptv-section-title">
              {hasCountries && (
                <button type="button" data-nav className="back-btn" onClick={exitToCountries}>
                  ← Countries
                </button>
              )}
              <h2 style={{ margin: 0 }}>EPG Guide</h2>
            </div>
          </div>
          {selected ? (
            <EpgGuideView playlistId={selected} channels={displayedChannels} onPlay={playSync} />
          ) : (
            <div className="empty-state">
              <p>Select a playlist or add one to browse the 24-hour EPG Timeline Grid.</p>
            </div>
          )}
        </>
      ) : showCountriesHub ? (
        <section className="iptv-countries" aria-label="Countries">
          <div className="row-title iptv-row-title">
            <h2>Countries</h2>
          </div>
          <div className="country-grid">
            {countryCards.map((c) => (
              <button
                key={c.code}
                type="button"
                data-nav
                className="country-card"
                onClick={() => openCountryDrilldown(c.code)}
              >
                <span className="country-flag" aria-hidden="true">{c.flag}</span>
                <span className="country-name">{c.name}</span>
                <span className="country-count">{c.count}</span>
              </button>
            ))}
          </div>
        </section>
      ) : selected ? (
        <section className="iptv-channels-pane">
          <div className="iptv-section-head">
            <div className="iptv-section-title">
              {filterShow === 'offline' ? (
                <>
                  <button
                    type="button"
                    data-nav
                    className="back-btn"
                    onClick={() => setFilterShow('')}
                  >
                    ← Back
                  </button>
                  <h2 style={{ margin: 0 }}>Offline channels</h2>
                  <span className="muted iptv-row-count">{offlineChannels.length.toLocaleString()}</span>
                </>
              ) : country ? (
                <>
                  <button
                    ref={backToCountriesRef}
                    type="button"
                    data-nav
                    className="back-btn"
                    onClick={exitToCountries}
                  >
                    ← Countries
                  </button>
                  <h2 className="iptv-drill-title">
                    <span className="country-flag" aria-hidden="true">{countryFlag(country)}</span>
                    <span>{countryName(country)}</span>
                  </h2>
                  <span className="muted iptv-row-count">{displayedChannels.length.toLocaleString()}</span>
                </>
              ) : (
                <>
                  {hasCountries && (
                    <button
                      type="button"
                      data-nav
                      className="back-btn"
                      onClick={exitToCountries}
                    >
                      ← Countries
                    </button>
                  )}
                  <h2 style={{ margin: 0 }}>Channels</h2>
                  <span className="muted iptv-row-count">{displayedChannels.length.toLocaleString()}</span>
                </>
              )}
            </div>
          </div>

          {filterShow === 'offline' ? (
            <div className="list" style={{ marginBottom: 14 }}>
              {offlineChannels.map((c) => (
                <div key={c.id} className="list-item row-item">
                  <div className="grow">
                    <div className="card-title">{c.name}</div>
                    <div className="muted small">{c.group} · {c.playlistName}</div>
                  </div>
                  <button type="button" data-nav onClick={() => void restore(c.id)}>Bring back</button>
                </div>
              ))}
              {offlineChannels.length > 0 && (
                <button type="button" data-nav className="primary" onClick={() => void restore()}>Restore all {offlineChannels.length}</button>
              )}
              {!offlineChannels.length && <div className="muted small">Nothing is hidden for this playlist.</div>}
            </div>
          ) : (
            <>
              {activeGroups.length > 1 && (
                <div className="chip-row cat-pills" aria-label="Categories">
                  <button type="button" data-nav className={`chipbtn ${group === '' ? 'on' : ''}`} onClick={() => setGroup('')}>All</button>
                  {activeGroups.map((g) => (
                    <button key={g} type="button" data-nav className={`chipbtn ${group === g ? 'on' : ''}`} onClick={() => setGroup(g)}>{g}</button>
                  ))}
                </div>
              )}

              <div className="iptv-drill-search">
                <input
                  data-nav="native"
                  placeholder={country ? `Search ${countryName(country)} channels…` : tt('Search channels…')}
                  aria-label="Search channels"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter') { e.stopPropagation(); setDebouncedQuery(query); loadChannels(selected, { q: query }); } }}
                />
                {query && (
                  <button type="button" data-nav title="Clear search" aria-label="Clear search" onClick={() => { setQuery(''); setDebouncedQuery(''); }}>✕</button>
                )}
              </div>

              <div className="iptv-channel-grid">
                {shownChannels.map((c) => (
                  <IptvCard
                    key={c.id}
                    variant="channel"
                    title={c.name}
                    sub={formatChannelSubtitle(c.group, c.country || country, c.language || 'Live TV')}
                    logo={c.logo}
                    onClick={() => playSync(c)}
                    menuItems={[
                      { label: 'Play this channel', onSelect: () => playSync(c) },
                      { label: 'Add to favorites', onSelect: () => starChannel(c) }
                    ]}
                  />
                ))}
              </div>

              {hasMoreChannels && (
                <div className="iptv-load-more">
                  <div ref={sentinelRef} style={{ height: 1, width: '100%' }} aria-hidden="true" />
                  <button
                    type="button"
                    data-nav
                    className="chipbtn"
                    onClick={() => setVisibleCount((n) => Math.min(displayedChannels.length, n + PAGE_STEP))}
                  >
                    Show more channels ({remainingCount.toLocaleString()} left)
                  </button>
                </div>
              )}

              {!displayedChannels.length && (
                <div className="muted small" style={{ padding: '14px 0' }}>
                  Nothing here{filterShow === 'working' ? ' in the working list' : ''}. {hidden > 0 ? `${hidden} channels are hidden.` : ''}
                </div>
              )}
            </>
          )}
        </section>
      ) : null}

      {/* Quiet footer mode switcher (keeps Countries hub pure AnantPlay above the fold) */}
      <div className="iptv-bottom-tabs" role="tablist" aria-label="IPTV View" onKeyDown={onTabListKeyDown}>
        <button ref={countriesTabRef} type="button" data-nav role="tab" aria-selected={viewMode === 'countries'} className={`chipbtn ${viewMode === 'countries' ? 'on' : ''}`} onClick={() => switchViewMode('countries')}>
          Countries
        </button>
        <button ref={channelsTabRef} type="button" data-nav role="tab" aria-selected={viewMode === 'channels'} className={`chipbtn ${viewMode === 'channels' ? 'on' : ''}`} onClick={() => switchViewMode('channels')}>
          Channels
        </button>
        <button ref={epgTabRef} type="button" data-nav role="tab" aria-selected={viewMode === 'epg'} className={`chipbtn ${viewMode === 'epg' ? 'on' : ''}`} onClick={() => switchViewMode('epg')}>
          EPG Guide
        </button>
        <button ref={multiviewTabRef} type="button" data-nav role="tab" aria-selected={viewMode === 'multiview'} className={`chipbtn ${viewMode === 'multiview' ? 'on' : ''}`} onClick={() => switchViewMode('multiview')}>
          Multi-View
        </button>
      </div>

      {/* Playlist Manager & Add Playlist Modal */}
      {playlistModalOpen && (
        <div className="menu-scrim" onClick={closePlaylistModal}>
          <div
            className="cast-ask iptv-playlist-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="iptv-pl-modal-title"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="row-head" style={{ marginBottom: 12 }}>
              <h2 id="iptv-pl-modal-title" style={{ margin: 0 }}>Playlists</h2>
              <button type="button" data-nav className="chipbtn" onClick={closePlaylistModal}>Close</button>
            </div>
            {playlists.length > 0 && (
              <div className="iptv-pl-list">
                {playlists.map((p) => (
                  <div key={p.id} className={`iptv-pl-row ${selected === p.id ? 'on' : ''}`}>
                    <button
                      type="button"
                      data-nav
                      className="iptv-pl-select"
                      onClick={() => { selectPlaylist(p.id); closePlaylistModal(); }}
                    >
                      <span className="iptv-pl-name">{p.name}</span>
                      <span className="muted small">{p.kind.toUpperCase()} · {(p.channelCount ?? 0).toLocaleString()} ch</span>
                    </button>
                    <button
                      type="button"
                      data-nav
                      className="iptv-pl-act"
                      title="Refresh"
                      aria-label={`Refresh ${p.name}`}
                      disabled={busy}
                      onClick={() => void refresh(p.id)}
                    >
                      ↻
                    </button>
                    <button
                      type="button"
                      data-nav
                      className="iptv-pl-act"
                      title="Remove"
                      aria-label={`Remove ${p.name}`}
                      onClick={() => {
                        const dismissed = new Set<string>(lsJson<string[]>(DISMISSED_KEY, []));
                        void api.sources.list().then((typed) => {
                          typed.filter((s) => s.url === p.url).forEach((s) => dismissed.add(s.id));
                          lsSetJson(DISMISSED_KEY, [...dismissed]);
                        }).catch(() => undefined);
                        autoCheckedPlRef.current.delete(p.id);
                        void api.iptv.remove(p.id).then(() => {
                          reloadPlaylists();
                          if (selected === p.id) setSelected(null);
                        });
                      }}
                    >
                      ✕
                    </button>
                  </div>
                ))}
              </div>
            )}
            {selectedPlaylist && (selectedPlaylist.kind === 'm3u' || hidden > 0) && (
              <div className="iptv-modal-tools">
                {selectedPlaylist.kind === 'm3u' && (
                  <button
                    type="button"
                    data-nav
                    className="chipbtn"
                    disabled={check.running}
                    onClick={triggerManualCheck}
                  >
                    {check.running ? `Checking ${check.tested}/${check.total}…` : check.tested > 0 ? 'Recheck channels' : 'Check channels'}
                  </button>
                )}
                {hidden > 0 && (
                  <button
                    type="button"
                    data-nav
                    className={`chipbtn ${filterShow === 'offline' ? 'on' : ''}`}
                    onClick={() => {
                      setFilterShow((c) => (c === 'offline' ? '' : 'offline'));
                      closePlaylistModal();
                    }}
                  >
                    {filterShow === 'offline' ? 'Hide offline' : `View ${hidden.toLocaleString()} offline`}
                  </button>
                )}
              </div>
            )}
            <AddPlaylistForm
              form={form}
              busy={busy}
              onField={setField}
              onSubmit={() => void addPlaylist()}
              firstInputRef={modalFirstFocusRef}
              compactHeading
            />
          </div>
        </div>
      )}
    </div>
  );
}
