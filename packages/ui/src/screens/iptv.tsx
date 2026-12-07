import { Suspense, lazy, memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api';
import { openPlayer, toast, openMenu } from '../store';
import { t, tt } from '../i18n';
import { useLongPress } from '../menu';
import { AddIndexCard, channelHeaders, channelToPlayerReq, lsJson, lsSetJson } from './shared';
import { detectStreamType } from '@easyplay/core';
import type { EpgProgram, IptvPlaylist, IptvChannel, IptvPin, IptvHistoryEntry, FavoriteEntry } from '@easyplay/core';

const MultiView = lazy(() => import('./multiview').then((m) => ({ default: m.MultiView })));

type Kind = 'm3u' | 'xtream' | 'stalker' | 'stream';
type ViewMode = 'channels' | 'epg' | 'multiview';
type CheckState = { running: boolean; tested: number; total: number; offline: number };
type MenuOpt = { label: string; danger?: boolean; onSelect: () => void };

const DISMISSED_KEY = 'easyplay.iptvDismissed';
const EMPTY_FORM = { name: '', kind: 'm3u' as Kind, url: '', username: '', password: '', mac: '', epgUrl: '' };
const VIRT_ROW_H = 66;
const VIRT_OVERSCAN = 6;
const EPG_HOURS = 24;
const EPG_PX_PER_HOUR = 180;

function fmtShortTime(ms: number): string {
  try {
    return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

/** Unified card for channels, recent history items, and favorite channels. */
const IptvCard = memo(function IptvCard({
  variant,
  title,
  sub,
  logo,
  avatar,
  onClick,
  menuItems
}: {
  variant: 'channel' | 'tile';
  title: string;
  sub: string;
  logo?: string;
  avatar?: string;
  onClick: () => void;
  menuItems: MenuOpt[];
}): JSX.Element {
  const long = useLongPress((at) => openMenu(menuItems, at));
  return (
    <button
      className={variant === 'channel' ? 'card channel' : 'site-card'}
      data-nav
      {...long}
      onClick={() => { if (!long.wasLong()) onClick(); }}
    >
      {variant === 'channel' ? (
        <>
          {logo && <img src={logo} alt="" loading="lazy" onError={(e) => (e.currentTarget.style.display = 'none')} />}
          <div className="card-title">{title}</div>
          <div className="muted small">{sub}</div>
        </>
      ) : (
        <>
          <span className="site-avatar">{avatar}</span>
          <span>
            <span className="sn">{title}</span>
            <span className="st">{sub}</span>
          </span>
        </>
      )}
    </button>
  );
});

/** Windowed virtualized channel list: renders only ~25 visible DOM rows at 60fps even for 50,000+ channels. */
function VirtualChannelList({
  channels,
  onPlay,
  onStar
}: {
  channels: IptvChannel[];
  onPlay: (ch: IptvChannel) => void;
  onStar: (ch: IptvChannel) => void;
}): JSX.Element {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportH, setViewportH] = useState(560);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const measure = (): void => { setViewportH(el.clientHeight || 560); };
    measure();
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(measure);
      ro.observe(el);
      return () => ro.disconnect();
    }
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, []);

  const totalH = channels.length * VIRT_ROW_H;
  const startIdx = Math.max(0, Math.floor(scrollTop / VIRT_ROW_H) - VIRT_OVERSCAN);
  const visibleRows = Math.ceil(viewportH / VIRT_ROW_H) + VIRT_OVERSCAN * 2;
  const endIdx = Math.min(channels.length, startIdx + visibleRows);
  const slice = channels.slice(startIdx, endIdx);

  return (
    <div
      ref={scrollRef}
      className="iptv-virt-wrap"
      onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
    >
      <div className="iptv-virt-spacer" style={{ height: totalH }}>
        <div className="iptv-virt-window" style={{ transform: `translateY(${startIdx * VIRT_ROW_H}px)` }}>
          {slice.map((c, offset) => {
            const idx = startIdx + offset;
            return (
              <div key={c.id} className="iptv-virt-row" style={{ height: VIRT_ROW_H }}>
                <button type="button" data-nav className="iptv-virt-main" onClick={() => onPlay(c)}>
                  <span className="iptv-virt-num">{idx + 1}</span>
                  {c.logo ? (
                    <img className="iptv-virt-logo" src={c.logo} alt="" loading="lazy" onError={(e) => { e.currentTarget.style.display = 'none'; }} />
                  ) : (
                    <span className="iptv-virt-logo-ph">📺</span>
                  )}
                  <span className="iptv-virt-meta">
                    <span className="card-title">{c.name}</span>
                    <span className="muted small">{[c.group, c.language].filter(Boolean).join(' · ') || 'Live TV'}</span>
                  </span>
                </button>
                <button type="button" data-nav className="iptv-virt-star" title="Add to favorites" onClick={() => onStar(c)}>
                  ★
                </button>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

/** 24-Hour Horizontal EPG Timeline Grid + Full EPG Programme Search. */
function EpgGuideView({
  playlistId,
  channels,
  onPlay
}: {
  playlistId: string;
  channels: IptvChannel[];
  onPlay: (ch: IptvChannel) => void;
}): JSX.Element {
  const [windowStart, setWindowStart] = useState<number>(() => {
    const d = new Date();
    d.setMinutes(0, 0, 0);
    return d.getTime() - 3600_000; // start 1 hour before current hour
  });
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [grid, setGrid] = useState<Record<string, EpgProgram[]>>({});
  const [loading, setLoading] = useState(false);
  const [page, setPage] = useState(0);
  const [epgQuery, setEpgQuery] = useState('');
  const [searchResults, setSearchResults] = useState<EpgProgram[] | null>(null);
  const [searching, setSearching] = useState(false);
  const timelineScrollRef = useRef<HTMLDivElement | null>(null);

  const pageSize = 40;
  const pageChannels = useMemo(() => channels.slice(page * pageSize, (page + 1) * pageSize), [channels, page]);
  const channelsByEpg = useMemo(() => {
    const map = new Map<string, IptvChannel>();
    for (const c of channels) {
      map.set(c.id, c);
      if (c.epgId) map.set(c.epgId, c);
      if (c.epgName) map.set(c.epgName.toLowerCase(), c);
      map.set(c.name.toLowerCase(), c);
    }
    return map;
  }, [channels]);

  const windowEnd = windowStart + EPG_HOURS * 3600_000;
  const totalWidth = EPG_HOURS * EPG_PX_PER_HOUR;

  useEffect(() => {
    const tmr = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(tmr);
  }, []);

  useEffect(() => {
    if (!playlistId || !pageChannels.length) return;
    let alive = true;
    setLoading(true);
    const chIds = pageChannels.map((c) => c.epgId || c.id);
    void api.iptv
      .epgGrid(playlistId, { start: windowStart, end: windowEnd, channels: chIds, limit: pageSize })
      .then((res) => { if (alive) setGrid(res.grid || {}); })
      .catch((err) => { if (alive) toast((err as Error).message || 'Could not load EPG guide', 'error'); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [playlistId, pageChannels, windowStart, windowEnd]);

  const jumpToNow = useCallback((): void => {
    const el = timelineScrollRef.current;
    if (!el) return;
    const offsetPx = ((Date.now() - windowStart) / 3600_000) * EPG_PX_PER_HOUR - 120;
    el.scrollLeft = Math.max(0, offsetPx);
  }, [windowStart]);

  useEffect(() => {
    jumpToNow();
  }, [jumpToNow, loading]);

  const runEpgSearch = async (): Promise<void> => {
    const q = epgQuery.trim();
    if (!q) { setSearchResults(null); return; }
    setSearching(true);
    try {
      const res = await api.iptv.epgSearch(playlistId, q, 60);
      setSearchResults(res || []);
    } catch (err) {
      toast((err as Error).message || 'EPG search failed', 'error');
    } finally {
      setSearching(false);
    }
  };

  const hours = useMemo(() => {
    const arr: number[] = [];
    for (let i = 0; i < EPG_HOURS; i++) arr.push(windowStart + i * 3600_000);
    return arr;
  }, [windowStart]);

  const nowLeftPx = ((nowMs - windowStart) / 3600_000) * EPG_PX_PER_HOUR;
  const totalPages = Math.max(1, Math.ceil(channels.length / pageSize));

  return (
    <div className="epg-wrap">
      <div className="toolbar wrap" style={{ marginBottom: 10 }}>
        <input
          data-nav="native"
          placeholder="Search all programmes in EPG guide…"
          value={epgQuery}
          onChange={(e) => {
            setEpgQuery(e.target.value);
            if (!e.target.value.trim()) setSearchResults(null);
          }}
          onKeyDown={(e) => { if (e.key === 'Enter') { e.stopPropagation(); void runEpgSearch(); } }}
          style={{ flex: 1, minWidth: 220 }}
        />
        <button type="button" data-nav className="primary" disabled={searching} onClick={() => void runEpgSearch()}>
          {searching ? 'Searching…' : 'Search EPG'}
        </button>
        {searchResults && (
          <button type="button" data-nav onClick={() => { setEpgQuery(''); setSearchResults(null); }}>Clear</button>
        )}
        <button type="button" data-nav onClick={jumpToNow}>● Now</button>
        <button type="button" data-nav onClick={() => setWindowStart((s) => s - 6 * 3600_000)}>−6h</button>
        <button type="button" data-nav onClick={() => setWindowStart((s) => s + 6 * 3600_000)}>+6h</button>
        {totalPages > 1 && (
          <>
            <button type="button" data-nav disabled={page <= 0} onClick={() => setPage((p) => Math.max(0, p - 1))}>◀</button>
            <span className="muted small">Page {page + 1}/{totalPages}</span>
            <button type="button" data-nav disabled={page + 1 >= totalPages} onClick={() => setPage((p) => Math.min(totalPages - 1, p + 1))}>▶</button>
          </>
        )}
      </div>

      {searchResults !== null && (
        <div className="epg-search-results">
          <div className="muted small" style={{ marginBottom: 6 }}>
            EPG Search Results ({searchResults.length})
          </div>
          {!searchResults.length && <div className="muted small">No matching programmes found.</div>}
          {searchResults.map((prog, idx) => {
            const st = Date.parse(prog.start);
            const sp = Date.parse(prog.stop);
            const isNow = st <= nowMs && sp > nowMs;
            const ch = channelsByEpg.get(prog.channelId) || channelsByEpg.get(prog.channelId.toLowerCase());
            return (
              <button
                key={`${prog.channelId}-${prog.start}-${idx}`}
                type="button"
                data-nav
                className={`epg-search-row ${isNow ? 'is-now' : ''}`}
                onClick={() => {
                  if (ch) onPlay(ch);
                  else toast(`Channel ${prog.channelId} not in current filter`, 'info');
                }}
              >
                <div className="epg-search-time">
                  {isNow && <span className="epg-now-dot">LIVE</span>}
                  <span>{fmtShortTime(st)} – {fmtShortTime(sp)}</span>
                </div>
                <div className="epg-search-body">
                  <div className="card-title">{prog.title}</div>
                  <div className="muted small">{ch ? ch.name : prog.channelId}{prog.desc ? ` · ${prog.desc.slice(0, 90)}` : ''}</div>
                </div>
              </button>
            );
          })}
        </div>
      )}

      {loading && <div className="muted small" style={{ padding: '6px 0' }}>Loading 24-hour EPG timeline…</div>}

      <div ref={timelineScrollRef} className="epg-timeline-scroll">
        <div className="epg-timeline-inner" style={{ width: totalWidth + 200 }}>
          <div className="epg-ruler-row">
            <div className="epg-ch-col epg-ch-head">Channel</div>
            <div className="epg-slots-track" style={{ width: totalWidth }}>
              {hours.map((hMs, idx) => (
                <div key={hMs} className="epg-hour-mark" style={{ left: idx * EPG_PX_PER_HOUR, width: EPG_PX_PER_HOUR }}>
                  <span>{fmtShortTime(hMs)}</span>
                </div>
              ))}
            </div>
          </div>

          <div className="epg-rows-body">
            {nowLeftPx >= 0 && nowLeftPx <= totalWidth && (
              <div className="epg-now-line" style={{ left: 200 + nowLeftPx }} aria-hidden="true" />
            )}
            {pageChannels.map((ch) => {
              const progs = grid[ch.id] || (ch.epgId ? grid[ch.epgId] : undefined) || [];
              return (
                <div key={ch.id} className="epg-ch-row">
                  <button type="button" data-nav className="epg-ch-col epg-ch-cell" onClick={() => onPlay(ch)} title={`Watch ${ch.name}`}>
                    {ch.logo ? (
                      <img src={ch.logo} alt="" loading="lazy" onError={(e) => { e.currentTarget.style.display = 'none'; }} />
                    ) : (
                      <span className="epg-ch-ph">📺</span>
                    )}
                    <span className="epg-ch-name">{ch.name}</span>
                  </button>
                  <div className="epg-slots-track" style={{ width: totalWidth }}>
                    {progs.length > 0 ? progs.map((p, idx) => {
                      const st = Math.max(windowStart, Date.parse(p.start));
                      const sp = Math.min(windowEnd, Date.parse(p.stop));
                      if (!isFinite(st) || !isFinite(sp) || sp <= st) return null;
                      const left = ((st - windowStart) / 3600_000) * EPG_PX_PER_HOUR;
                      const width = Math.max(44, ((sp - st) / 3600_000) * EPG_PX_PER_HOUR - 3);
                      const origStart = Date.parse(p.start);
                      const origStop = Date.parse(p.stop);
                      const isLive = origStart <= nowMs && origStop > nowMs;
                      const pct = isLive && origStop > origStart
                        ? Math.max(2, Math.min(100, ((nowMs - origStart) / (origStop - origStart)) * 100))
                        : 0;
                      return (
                        <button
                          key={`${p.start}-${idx}`}
                          type="button"
                          data-nav
                          className={`epg-prog ${isLive ? 'is-live' : ''}`}
                          style={{ left, width }}
                          title={`${p.title} (${fmtShortTime(origStart)}–${fmtShortTime(origStop)})${p.desc ? `\n${p.desc}` : ''}`}
                          onClick={() => onPlay(ch)}
                        >
                          <span className="epg-prog-title">{p.title}</span>
                          <span className="epg-prog-time">{fmtShortTime(origStart)}</span>
                          {isLive && <span className="epg-prog-bar"><i style={{ width: `${pct}%` }} /></span>}
                        </button>
                      );
                    }) : (
                      <button type="button" data-nav className="epg-prog epg-prog-empty" style={{ left: 0, width: 320 }} onClick={() => onPlay(ch)}>
                        <span className="epg-prog-title">{ch.group || 'Live Broadcast'}</span>
                        <span className="epg-prog-time">Click to watch</span>
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}

export function Iptv(): JSX.Element {
  const [playlists, setPlaylists] = useState<IptvPlaylist[]>([]);
  const [pins, setPins] = useState<IptvPin[]>([]);
  const [recent, setRecent] = useState<IptvHistoryEntry[]>([]);
  const [favChannels, setFavChannels] = useState<FavoriteEntry[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<ViewMode>('channels');
  const [compactList, setCompactList] = useState(false);
  const [channels, setChannels] = useState<IptvChannel[]>([]);
  const [offlineChannels, setOfflineChannels] = useState<Array<IptvChannel & { playlistName: string }>>([]);
  const [groups, setGroups] = useState<string[]>([]);
  const [languages, setLanguages] = useState<string[]>([]);
  const [group, setGroup] = useState('');
  const [language, setLanguage] = useState('');
  const [hidden, setHidden] = useState(0);
  const [workingCount, setWorkingCount] = useState(0);
  const [filterShow, setFilterShow] = useState<'' | 'working' | 'offline'>('');
  const [check, setCheck] = useState<CheckState>({ running: false, tested: 0, total: 0, offline: 0 });
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState(EMPTY_FORM);
  const selectedRef = useRef(selected);
  selectedRef.current = selected;

  const reloadFavorites = (): void => {
    void api.favorites.list().then((all) => setFavChannels(all.filter((f) => f.kind === 'channel'))).catch(() => undefined);
  };

  const reloadPlaylists = (): void => {
    void api.iptv.playlists().then(setPlaylists).catch((err) => toast((err as Error).message, 'error'));
    void api.iptv.pins().then(setPins).catch(() => undefined);
    void api.iptv.history().then(setRecent).catch(() => undefined);
    reloadFavorites();
  };

  const loadChannels = (
    playlistId: string | null,
    ov: { group?: string; language?: string; q?: string; show?: '' | 'working' | 'offline' } = {}
  ): void => {
    if (!playlistId) {
      setChannels([]);
      setGroups([]);
      setLanguages([]);
      setWorkingCount(0);
      return;
    }
    void api.iptv
      .channels(playlistId, { group: ov.group ?? group, language: ov.language ?? language, q: ov.q ?? query, show: ov.show ?? filterShow })
      .then((r) => {
        setChannels(r.channels);
        setGroups(r.groups);
        setLanguages(r.languages);
        setHidden(r.hidden);
        setWorkingCount(r.workingCount ?? 0);
        setCheck(r.check);
      })
      .catch((err) => toast((err as Error).message, 'error'));
  };

  useEffect(() => {
    reloadPlaylists();
    void api.iptv.checkStatus().then(setCheck).catch(() => undefined);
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
        if (toAdd.length || emptyPls.length) reloadPlaylists();
      } catch { /* server offline */ }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    loadChannels(selected);
    if (filterShow === 'offline') void api.iptv.offline().then((r) => setOfflineChannels(r.channels)).catch(() => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected, group, language, filterShow]);

  useEffect(() => {
    if (!check.running) return;
    const timer = window.setInterval(() => {
      void api.iptv.checkStatus().then((c) => {
        setCheck(c);
        if (!c.running) loadChannels(selectedRef.current);
      }).catch(() => undefined);
    }, 1500);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [check.running]);

  const channelsById = useMemo(() => new Map(channels.map((c) => [c.id, c])), [channels]);
  const channelsByUrl = useMemo(() => new Map(channels.map((c) => [c.url, c])), [channels]);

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

  const pinCurrent = async (): Promise<void> => {
    if (!selected) return;
    const playlist = playlists.find((p) => p.id === selected);
    const parts = [playlist?.name ?? 'Channels', group, language].filter(Boolean);
    try {
      const r = await api.iptv.pin({ name: parts.join(' · '), playlistId: selected, group: group || undefined, language: language || undefined });
      setPins((list) => [...list, r.pin]);
      toast(`Pinned: ${r.pin.name}`, 'ok');
    } catch (err) {
      toast((err as Error).message, 'error');
    }
  };

  const addPlaylist = async (): Promise<void> => {
    if (!form.name || (form.kind !== 'stalker' && !form.url)) {
      toast(tt('Name and URL are required'), 'error');
      return;
    }
    setBusy(true);
    try {
      const pl = await api.iptv.add({
        name: form.name,
        kind: form.kind,
        url: form.url || undefined,
        username: form.username || undefined,
        password: form.password || undefined,
        mac: form.mac || undefined,
        epgUrl: form.epgUrl || undefined
      });
      reloadPlaylists();
      setSelected(pl.id);
      if (pl.channelCount) toast(`${pl.channelCount} channels loaded`, 'ok');
      else if ('error' in pl && pl.error) toast(`Saved, but refresh failed: ${(pl as { error?: string }).error}`, 'info');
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
      reloadPlaylists();
      if (selected === id) loadChannels(id);
    } catch (err) {
      toast((err as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };

  const play = async (ch: IptvChannel): Promise<void> => {
    const pl = playlists.find((p) => p.id === ch.playlistId);
    try {
      let url = ch.url;
      if (pl?.kind === 'stalker') url = (await api.iptv.stalkerLink(ch.playlistId, ch.id)).url;
      openPlayer(channelToPlayerReq(ch, { url, list: channels, maxList: 200 }));
      // Pre-warm adjacent channels into proxy manifest cache for instant zapping
      const idx = channels.findIndex((c) => c.id === ch.id);
      if (idx >= 0 && channels.length > 1) {
        const neighbors = [channels[idx + 1], channels[idx - 1], channels[idx + 2]]
          .filter((n): n is IptvChannel => Boolean(n && n.url && n.id !== ch.id))
          .map((n) => ({ url: n.url, headers: channelHeaders(n) }));
        if (neighbors.length) void api.iptv.prewarm(neighbors).catch(() => undefined);
      }
      void api.iptv.epg(ch.playlistId, ch.id)
        .then((epg) => {
          if (epg?.now) toast(`Now: ${epg.now.title}${epg.next ? ` · Next: ${epg.next.title}` : ''}`, 'info');
        })
        .catch(() => undefined);
      void api.iptv
        .recordHistory({ channelId: ch.id, playlistId: ch.playlistId, name: ch.name, logo: ch.logo, group: ch.group })
        .then((entry) => setRecent((list) => [entry, ...list.filter((r) => r.channelId !== entry.channelId)].slice(0, 24)))
        .catch(() => undefined);
    } catch (err) {
      toast((err as Error).message, 'error');
    }
  };

  const starChannel = (c: IptvChannel): void => {
    void api.favorites
      .add({ url: c.url, title: c.name, kind: 'channel', site: c.group })
      .then(() => { toast(`Starred ${c.name}`, 'ok'); reloadFavorites(); })
      .catch((err) => toast((err as Error).message, 'error'));
  };

  const setField = <K extends keyof typeof EMPTY_FORM>(k: K, v: (typeof EMPTY_FORM)[K]): void =>
    setForm((cur) => ({ ...cur, [k]: v }));

  const useVirtualized = compactList || channels.length > 120;

  return (
    <div className="screen">
      <div className="row-head">
        <div>
          <h1 style={{ margin: 0 }}>Live TV / IPTV</h1>
          <p className="muted" style={{ margin: '4px 0 0' }}>{t('iptv.intro')}</p>
        </div>
        <div className="iptv-mode-tabs" role="tablist" aria-label="IPTV View">
          <button type="button" data-nav role="tab" aria-selected={viewMode === 'channels'} className={`chipbtn ${viewMode === 'channels' ? 'on' : ''}`} onClick={() => setViewMode('channels')}>
            📺 Channels
          </button>
          <button type="button" data-nav role="tab" aria-selected={viewMode === 'epg'} className={`chipbtn ${viewMode === 'epg' ? 'on' : ''}`} onClick={() => {
            if (!selected && playlists[0]) setSelected(playlists[0].id);
            setViewMode('epg');
          }}>
            🗓 EPG Guide
          </button>
          <button type="button" data-nav role="tab" aria-selected={viewMode === 'multiview'} className={`chipbtn ${viewMode === 'multiview' ? 'on' : ''}`} onClick={() => setViewMode('multiview')}>
            ⊞ Multi-View
          </button>
        </div>
      </div>

      {viewMode === 'multiview' ? (
        <Suspense fallback={<div className="muted small" style={{ padding: 20 }}>Loading Multi-View Split Screen…</div>}>
          <MultiView channels={channels} embedded />
        </Suspense>
      ) : (
        <>
          {recent.length > 0 && (
            <>
              <div className="row-title"><h2>Continue watching</h2><span className="muted">{recent.length}</span></div>
              <div className="row">
                {recent.slice(0, 12).map((h) => {
                  const ch = channelsById.get(h.channelId);
                  const openPl = (): void => { setSelected(h.playlistId); setQuery(h.name); };
                  const playDirect = ch ? () => void play(ch) : undefined;
                  return (
                    <IptvCard
                      key={h.channelId}
                      variant="tile"
                      title={h.name}
                      sub={h.group ?? 'channel'}
                      avatar={(h.name || '?').slice(0, 1).toUpperCase()}
                      onClick={playDirect ?? openPl}
                      menuItems={[
                        { label: playDirect ? 'Play this channel' : 'Find in playlist', onSelect: playDirect ?? openPl },
                        { label: 'Open playlist', onSelect: openPl }
                      ]}
                    />
                  );
                })}
              </div>
            </>
          )}

          {favChannels.length > 0 && (
            <>
              <div className="row-title"><h2>Favorites</h2><span className="muted">{favChannels.length}</span></div>
              <div className="row">
                {favChannels.map((f) => {
                  const hit = channelsByUrl.get(f.url);
                  const onPlay = (): void => {
                    if (hit) void play(hit);
                    else openPlayer({ url: f.url, title: f.title, site: f.site, live: true, type: detectStreamType(f.url) });
                  };
                  return (
                    <IptvCard
                      key={f.key}
                      variant="tile"
                      title={f.title}
                      sub={f.site ?? 'Favorite channel'}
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
            </>
          )}

          {pins.length > 0 && (
            <div className="toolbar">
              <span className="muted small">Pinned</span>
              {pins.map((pin) => (
                <span key={pin.id} className="chip">
                  <button data-nav onClick={() => { if (pin.playlistId) setSelected(pin.playlistId); setGroup(pin.group ?? ''); setLanguage(pin.language ?? ''); }}>
                    📌 {pin.name}
                  </button>
                  <button data-nav title="Unpin" onClick={() => void api.iptv.unpin(pin.id).then(() => setPins((l) => l.filter((p) => p.id !== pin.id))).catch(() => undefined)}>
                    ✕
                  </button>
                </span>
              ))}
            </div>
          )}

          <div className="chip-row">
            <span className="chip-label">Playlists</span>
            {playlists.map((p) => (
              <span key={p.id} className={`chip ${selected === p.id ? 'on' : ''}`}>
                <button data-nav onClick={() => setSelected(p.id)}>
                  {p.name} <span className="muted small">({p.channelCount ?? '…'})</span>
                </button>
                <button data-nav title="Refresh" onClick={() => void refresh(p.id)}>↻</button>
                <button
                  data-nav
                  title="Remove"
                  onClick={() => {
                    const dismissed = new Set<string>(lsJson<string[]>(DISMISSED_KEY, []));
                    void api.sources.list().then((typed) => {
                      typed.filter((s) => s.url === p.url).forEach((s) => dismissed.add(s.id));
                      lsSetJson(DISMISSED_KEY, [...dismissed]);
                    }).catch(() => undefined);
                    void api.iptv.remove(p.id).then(() => { reloadPlaylists(); if (selected === p.id) setSelected(null); });
                  }}
                >
                  ✕
                </button>
              </span>
            ))}
            {!playlists.length && (
              <AddIndexCard
                variant="iptv"
                text={import.meta.env.VITE_BYO_SOURCES === '1'
                  ? 'No playlists yet — add your M3U, Xtream Codes, or Stalker playlist below.'
                  : 'No playlists yet — add Easy Play sources or one below.'}
                onActivated={reloadPlaylists}
              />
            )}
          </div>

          {selected && (
            <div className="iptv-browser">
              <div className="iptv-groups">
                <button data-nav className={group === '' ? 'on' : ''} onClick={() => setGroup('')}>All categories</button>
                {groups.map((g) => <button key={g} data-nav className={group === g ? 'on' : ''} onClick={() => setGroup(g)}>{g}</button>)}
              </div>
              {languages.length > 0 && (
                <div className="iptv-groups iptv-langs">
                  <button data-nav className={language === '' ? 'on' : ''} onClick={() => setLanguage('')}>All languages</button>
                  {languages.map((l) => <button key={l} data-nav className={language === l ? 'on' : ''} onClick={() => setLanguage(l)}>{l}</button>)}
                </div>
              )}
              <div className="iptv-channels">
                {viewMode === 'epg' ? (
                  <EpgGuideView playlistId={selected} channels={channels} onPlay={(c) => void play(c)} />
                ) : (
                  <>
                    <div className="chip-row">
                      <span className="chip-label">Channels</span>
                      <span className="muted small">category and language filters are above; search narrows the list</span>
                    </div>
                    <div className="toolbar wrap">
                      <input
                        data-nav="native"
                        placeholder={tt('Search channels…')}
                        value={query}
                        onChange={(e) => setQuery(e.target.value)}
                        onKeyDown={(e) => { if (e.key === 'Enter') { e.stopPropagation(); loadChannels(selected); } }}
                      />
                      <button data-nav onClick={() => loadChannels(selected)}>{t('common.search')}</button>
                      <button data-nav onClick={() => void pinCurrent()}>📌 Pin this list</button>
                      <button
                        data-nav
                        disabled={check.running}
                        onClick={() =>
                          void api.iptv.check(selected ?? undefined)
                            .then((r) => { setCheck(r); if (r.running) toast(`Checking ${r.total} channels in the background…`, 'info'); })
                            .catch((err) => toast((err as Error).message, 'error'))
                        }
                      >
                        {check.running ? `Checking ${check.tested}/${check.total}…` : 'Check channels'}
                      </button>
                      {(workingCount > 0 || filterShow === 'working') && (
                        <button data-nav className={filterShow === 'working' ? 'primary' : ''} onClick={() => setFilterShow((c) => (c === 'working' ? '' : 'working'))}>
                          ✓ Working · {workingCount}
                        </button>
                      )}
                      {hidden > 0 && (
                        <button data-nav className={filterShow === 'offline' ? 'primary' : ''} onClick={() => setFilterShow((c) => (c === 'offline' ? '' : 'offline'))}>
                          {hidden} offline{filterShow === 'offline' ? ' · showing' : ''}
                        </button>
                      )}
                      {channels.length <= 120 && channels.length > 0 && (
                        <button type="button" data-nav className={`chipbtn ${compactList ? 'on' : ''}`} onClick={() => setCompactList((v) => !v)}>
                          {compactList ? '⊞ Grid' : '☰ List'}
                        </button>
                      )}
                      <span className="muted small">
                        {channels.length.toLocaleString()} shown{useVirtualized ? ' · virtualized' : ''}
                      </span>
                    </div>

                    {filterShow === 'offline' && (
                      <div className="list">
                        {offlineChannels.map((c) => (
                          <div key={c.id} className="list-item row-item">
                            <div className="grow">
                              <div className="card-title">{c.name}</div>
                              <div className="muted small">{c.group} · {c.playlistName}</div>
                            </div>
                            <button data-nav onClick={() => void restore(c.id)}>Bring back</button>
                          </div>
                        ))}
                        {offlineChannels.length > 0 && (
                          <button data-nav className="primary" onClick={() => void restore()}>Restore all {offlineChannels.length}</button>
                        )}
                        {!offlineChannels.length && <div className="muted small">Nothing is hidden for this playlist.</div>}
                      </div>
                    )}

                    {useVirtualized ? (
                      <VirtualChannelList channels={channels} onPlay={(c) => void play(c)} onStar={starChannel} />
                    ) : (
                      <div className="grid tight">
                        {channels.map((c) => (
                          <IptvCard
                            key={c.id}
                            variant="channel"
                            title={c.name}
                            sub={[c.group, c.language].filter(Boolean).join(' · ')}
                            logo={c.logo}
                            onClick={() => void play(c)}
                            menuItems={[
                              { label: 'Play this channel', onSelect: () => void play(c) },
                              { label: 'Add to favorites', onSelect: () => starChannel(c) }
                            ]}
                          />
                        ))}
                      </div>
                    )}
                    {!channels.length && (
                      <div className="muted small">
                        Nothing here{filterShow === 'offline' ? ' in the offline list' : filterShow === 'working' ? ' in the working list' : ''}. {hidden > 0 ? `${hidden} channels are hidden.` : ''}
                      </div>
                    )}
                  </>
                )}
              </div>
            </div>
          )}
        </>
      )}

      <section className="add-source">
        <h2>Add playlist</h2>
        <div className="toolbar wrap">
          <input data-nav="native" placeholder={tt('Name')} value={form.name} onChange={(e) => setField('name', e.target.value)} />
          <select data-nav="native" value={form.kind} onChange={(e) => setField('kind', e.target.value as Kind)}>
            <option value="m3u">M3U playlist</option>
            <option value="xtream">Xtream Codes</option>
            <option value="stalker">Stalker portal</option>
            <option value="stream">Single stream link</option>
          </select>
          <input
            data-nav="native"
            placeholder={form.kind === 'stalker' ? 'Portal URL (http://portal/c/)' : form.kind === 'stream' ? 'Stream link (.m3u8), e.g. a camera or one channel' : 'Playlist / portal URL'}
            value={form.url}
            onChange={(e) => setField('url', e.target.value)}
          />
          {form.kind === 'xtream' && (
            <>
              <input data-nav="native" placeholder={tt('Username')} value={form.username} onChange={(e) => setField('username', e.target.value)} />
              <input data-nav="native" type="password" placeholder={tt('Password')} value={form.password} onChange={(e) => setField('password', e.target.value)} />
            </>
          )}
          {form.kind === 'stalker' && (
            <input data-nav="native" placeholder="MAC (00:1A:79:…)" value={form.mac} onChange={(e) => setField('mac', e.target.value)} />
          )}
          {(form.kind === 'm3u' || form.kind === 'xtream') && (
            <input data-nav="native" placeholder={tt('EPG XMLTV URL (optional)')} value={form.epgUrl} onChange={(e) => setField('epgUrl', e.target.value)} />
          )}
          <button className="primary" data-nav onClick={() => void addPlaylist()} disabled={busy}>
            {busy ? 'Loading…' : 'Add & load'}
          </button>
        </div>
      </section>
    </div>
  );
}
