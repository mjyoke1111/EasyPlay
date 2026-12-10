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
type ViewMode = 'channels' | 'countries' | 'epg' | 'multiview';
type CheckState = { running: boolean; tested: number; total: number; offline: number };
type MenuOpt = { label: string; danger?: boolean; onSelect: () => void };

const DISMISSED_KEY = 'easyplay.iptvDismissed';
const EMPTY_FORM = { name: '', kind: 'm3u' as Kind, url: '', username: '', password: '', mac: '', epgUrl: '' };
const VIRT_ROW_H = 66;
const VIRT_OVERSCAN = 6;
const EPG_HOURS = 24;
const EPG_PX_PER_HOUR = 180;

/** ISO-3166 alpha-2 → flag emoji (regional indicators). */
export function countryFlag(code: string): string {
  const cc = (code || '').trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(cc)) return '🌐';
  const cc2 = cc === 'UK' ? 'GB' : cc;
  return String.fromCodePoint(0x1f1e6 + cc2.charCodeAt(0) - 65, 0x1f1e6 + cc2.charCodeAt(1) - 65);
}
let regionNames: { of: (c: string) => string | undefined } | null | undefined;
/** ISO-3166 alpha-2 → localized country name (falls back to the code). */
export function countryName(code: string): string {
  const cc = (code || '').trim().toUpperCase();
  if (cc === 'INT') return 'International';
  if (regionNames === undefined) {
    try {
      const DN = (Intl as unknown as { DisplayNames?: new (l: string[], o: { type: string }) => { of: (c: string) => string | undefined } }).DisplayNames;
      regionNames = DN ? new DN([typeof navigator !== 'undefined' ? navigator.language : 'en', 'en'], { type: 'region' }) : null;
    } catch { regionNames = null; }
  }
  try { return (regionNames && regionNames.of(cc === 'UK' ? 'GB' : cc)) || cc; } catch { return cc; }
}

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
          {logo && <img src={logo} alt="" loading="lazy" decoding="async" onError={(e) => (e.currentTarget.style.display = 'none')} />}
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

/** Memoized single virtualized channel row for 60fps scrolling on 50k+ channels. */
const VirtualChannelRow = memo(function VirtualChannelRow({
  channel,
  index,
  onPlay,
  onStar
}: {
  channel: IptvChannel;
  index: number;
  onPlay: (ch: IptvChannel) => void;
  onStar: (ch: IptvChannel) => void;
}): JSX.Element {
  return (
    <div className="iptv-virt-row" style={{ height: VIRT_ROW_H }}>
      <button type="button" data-nav className="iptv-virt-main" onClick={() => onPlay(channel)}>
        <span className="iptv-virt-num">{index + 1}</span>
        {channel.logo ? (
          <img className="iptv-virt-logo" src={channel.logo} alt="" loading="lazy" decoding="async" onError={(e) => { e.currentTarget.style.display = 'none'; }} />
        ) : (
          <span className="iptv-virt-logo-ph">📺</span>
        )}
        <span className="iptv-virt-meta">
          <span className="card-title">{channel.name}</span>
          <span className="muted small">{[channel.group, channel.language].filter(Boolean).join(' · ') || 'Live TV'}</span>
        </span>
      </button>
      <button type="button" data-nav className="iptv-virt-star" title="Add to favorites" onClick={() => onStar(channel)}>
        ★
      </button>
    </div>
  );
});

/** Windowed virtualized channel list: renders only ~25 visible DOM rows at 60fps even for 50,000+ channels. */
const VirtualChannelList = memo(function VirtualChannelList({
  channels,
  resetKey,
  onPlay,
  onStar
}: {
  channels: IptvChannel[];
  resetKey: string;
  onPlay: (ch: IptvChannel) => void;
  onStar: (ch: IptvChannel) => void;
}): JSX.Element {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const rafRef = useRef(0);
  const [scrollRow, setScrollRow] = useState(0);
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

  useEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
    setScrollRow(0);
  }, [resetKey]);

  useEffect(() => {
    return () => {
      if (rafRef.current) window.cancelAnimationFrame(rafRef.current);
    };
  }, []);

  const handleScroll = useCallback((): void => {
    if (rafRef.current) return;
    rafRef.current = window.requestAnimationFrame(() => {
      rafRef.current = 0;
      const el = scrollRef.current;
      if (!el) return;
      const nextRow = Math.max(0, Math.floor(el.scrollTop / VIRT_ROW_H));
      setScrollRow((prev) => (prev === nextRow ? prev : nextRow));
    });
  }, []);

  const totalH = channels.length * VIRT_ROW_H;
  const startIdx = Math.max(0, scrollRow - VIRT_OVERSCAN);
  const visibleRows = Math.ceil(viewportH / VIRT_ROW_H) + VIRT_OVERSCAN * 2;
  const endIdx = Math.min(channels.length, startIdx + visibleRows);
  const slice = useMemo(() => channels.slice(startIdx, endIdx), [channels, startIdx, endIdx]);

  return (
    <div
      ref={scrollRef}
      className="iptv-virt-wrap"
      onScroll={handleScroll}
    >
      <div className="iptv-virt-spacer" style={{ height: totalH }}>
        <div className="iptv-virt-window" style={{ transform: `translateY(${startIdx * VIRT_ROW_H}px)` }}>
          {slice.map((c, offset) => (
            <VirtualChannelRow
              key={c.id}
              channel={c}
              index={startIdx + offset}
              onPlay={onPlay}
              onStar={onStar}
            />
          ))}
        </div>
      </div>
    </div>
  );
});

interface ParsedEpgSlot {
  key: string;
  title: string;
  desc?: string;
  origStart: number;
  origStop: number;
  left: number;
  width: number;
}

/** 24-Hour Horizontal EPG Timeline Grid + Full EPG Programme Search. */
const EpgGuideView = memo(function EpgGuideView({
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
  const nowBtnRef = useRef<HTMLButtonElement | null>(null);
  const prevPageBtnRef = useRef<HTMLButtonElement | null>(null);
  const nextPageBtnRef = useRef<HTMLButtonElement | null>(null);
  const gridReqIdRef = useRef(0);
  const searchReqIdRef = useRef(0);
  const mountedRef = useRef(true);
  const didAutoJumpRef = useRef('');

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const pageSize = 40;
  const totalPages = Math.max(1, Math.ceil(channels.length / pageSize));
  const safePage = Math.min(page, totalPages - 1);

  useEffect(() => {
    setPage(0);
    setGrid({});
    setSearchResults(null);
    searchReqIdRef.current += 1;
    setSearching(false);
  }, [playlistId]);

  useEffect(() => {
    if (page >= totalPages) setPage(Math.max(0, totalPages - 1));
  }, [page, totalPages]);

  const pageChannels = useMemo(
    () => channels.slice(safePage * pageSize, (safePage + 1) * pageSize),
    [channels, safePage]
  );
  const pageChannelKey = useMemo(
    () => pageChannels.map((c) => c.epgId || c.id).join(','),
    [pageChannels]
  );
  const channelsByEpg = useMemo(() => {
    const map = new Map<string, IptvChannel>();
    for (let i = 0; i < channels.length; i++) {
      const c = channels[i];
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
    if (!playlistId || !pageChannelKey) {
      gridReqIdRef.current += 1;
      setGrid({});
      setLoading(false);
      return;
    }
    const reqId = ++gridReqIdRef.current;
    setLoading(true);
    const chIds = pageChannelKey.split(',');
    void api.iptv
      .epgGrid(playlistId, { start: windowStart, end: windowEnd, channels: chIds, limit: pageSize })
      .then((res) => {
        if (!mountedRef.current || reqId !== gridReqIdRef.current) return;
        setGrid(res.grid || {});
      })
      .catch((err) => {
        if (!mountedRef.current || reqId !== gridReqIdRef.current) return;
        toast((err as Error).message || 'Could not load EPG guide', 'error');
      })
      .finally(() => {
        if (mountedRef.current && reqId === gridReqIdRef.current) setLoading(false);
      });
  }, [playlistId, pageChannelKey, windowStart, windowEnd]);

  const jumpToNow = useCallback((): void => {
    const el = timelineScrollRef.current;
    if (!el) return;
    const offsetPx = ((Date.now() - windowStart) / 3600_000) * EPG_PX_PER_HOUR - 120;
    el.scrollLeft = Math.max(0, offsetPx);
  }, [windowStart]);

  useEffect(() => {
    const key = `${playlistId}:${windowStart}`;
    if (didAutoJumpRef.current !== key) {
      didAutoJumpRef.current = key;
      jumpToNow();
    }
  }, [playlistId, windowStart, jumpToNow]);

  const runEpgSearch = useCallback(async (rawQ?: string): Promise<void> => {
    const q = (rawQ !== undefined ? rawQ : epgQuery).trim();
    if (!q) {
      searchReqIdRef.current += 1;
      setSearchResults(null);
      setSearching(false);
      return;
    }
    const reqId = ++searchReqIdRef.current;
    setSearching(true);
    try {
      const res = await api.iptv.epgSearch(playlistId, q, 60);
      if (!mountedRef.current || reqId !== searchReqIdRef.current) return;
      setSearchResults(res || []);
    } catch (err) {
      if (!mountedRef.current || reqId !== searchReqIdRef.current) return;
      toast((err as Error).message || 'EPG search failed', 'error');
    } finally {
      if (mountedRef.current && reqId === searchReqIdRef.current) setSearching(false);
    }
  }, [epgQuery, playlistId]);

  // Debounced EPG search (150ms) when user types >= 2 chars
  useEffect(() => {
    const q = epgQuery.trim();
    if (!q) {
      searchReqIdRef.current += 1;
      setSearchResults(null);
      setSearching(false);
      return;
    }
    if (q.length < 2) return;
    const tmr = window.setTimeout(() => { void runEpgSearch(q); }, 150);
    return () => window.clearTimeout(tmr);
  }, [epgQuery, runEpgSearch]);

  const hours = useMemo(() => {
    const arr: number[] = [];
    for (let i = 0; i < EPG_HOURS; i++) arr.push(windowStart + i * 3600_000);
    return arr;
  }, [windowStart]);

  // Pre-parse & memoize visible EPG slots per channel so 30s nowMs ticks stay 60fps
  const parsedSlotsByChannel = useMemo(() => {
    const out = new Map<string, ParsedEpgSlot[]>();
    for (let i = 0; i < pageChannels.length; i++) {
      const ch = pageChannels[i];
      const progs = grid[ch.id] || (ch.epgId ? grid[ch.epgId] : undefined) || [];
      const slots: ParsedEpgSlot[] = [];
      for (let j = 0; j < progs.length; j++) {
        const p = progs[j];
        const origStart = Date.parse(p.start);
        const origStop = Date.parse(p.stop);
        const st = Math.max(windowStart, origStart);
        const sp = Math.min(windowEnd, origStop);
        if (!isFinite(st) || !isFinite(sp) || sp <= st) continue;
        const left = ((st - windowStart) / 3600_000) * EPG_PX_PER_HOUR;
        const width = Math.max(44, ((sp - st) / 3600_000) * EPG_PX_PER_HOUR - 3);
        slots.push({ key: `${p.start}-${j}`, title: p.title, desc: p.desc, origStart, origStop, left, width });
      }
      out.set(ch.id, slots);
    }
    return out;
  }, [pageChannels, grid, windowStart, windowEnd]);

  const changePage = useCallback((delta: -1 | 1): void => {
    const next = Math.max(0, Math.min(totalPages - 1, safePage + delta));
    setPage(next);
    // Keep TV D-pad focus alive if the clicked pager button becomes disabled at page boundary
    window.setTimeout(() => {
      if (next === 0 && delta < 0) (nextPageBtnRef.current || nowBtnRef.current)?.focus();
      else if (next >= totalPages - 1 && delta > 0) (prevPageBtnRef.current || nowBtnRef.current)?.focus();
    }, 0);
  }, [safePage, totalPages]);

  const nowLeftPx = ((nowMs - windowStart) / 3600_000) * EPG_PX_PER_HOUR;

  return (
    <div className="epg-wrap">
      <div className="toolbar wrap" style={{ marginBottom: 10 }}>
        <input
          data-nav="native"
          placeholder="Search all programmes in EPG guide…"
          value={epgQuery}
          onChange={(e) => setEpgQuery(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') { e.stopPropagation(); void runEpgSearch(epgQuery); } }}
          style={{ flex: 1, minWidth: 220 }}
        />
        <button type="button" data-nav className="primary" disabled={searching} onClick={() => void runEpgSearch(epgQuery)}>
          {searching ? 'Searching…' : 'Search EPG'}
        </button>
        {searchResults && (
          <button type="button" data-nav onClick={() => { setEpgQuery(''); setSearchResults(null); }}>Clear</button>
        )}
        <button ref={nowBtnRef} type="button" data-nav onClick={jumpToNow}>● Now</button>
        <button type="button" data-nav onClick={() => setWindowStart((s) => s - 6 * 3600_000)}>−6h</button>
        <button type="button" data-nav onClick={() => setWindowStart((s) => s + 6 * 3600_000)}>+6h</button>
        {totalPages > 1 && (
          <>
            <button ref={prevPageBtnRef} type="button" data-nav disabled={safePage <= 0} onClick={() => changePage(-1)}>◀</button>
            <span className="muted small">Page {safePage + 1}/{totalPages}</span>
            <button ref={nextPageBtnRef} type="button" data-nav disabled={safePage + 1 >= totalPages} onClick={() => changePage(1)}>▶</button>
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
              const slots = parsedSlotsByChannel.get(ch.id) || [];
              return (
                <div key={ch.id} className="epg-ch-row">
                  <button type="button" data-nav className="epg-ch-col epg-ch-cell" onClick={() => onPlay(ch)} title={`Watch ${ch.name}`}>
                    {ch.logo ? (
                      <img src={ch.logo} alt="" loading="lazy" decoding="async" onError={(e) => { e.currentTarget.style.display = 'none'; }} />
                    ) : (
                      <span className="epg-ch-ph">📺</span>
                    )}
                    <span className="epg-ch-name">{ch.name}</span>
                  </button>
                  <div className="epg-slots-track" style={{ width: totalWidth }}>
                    {slots.length > 0 ? slots.map((p) => {
                      const isLive = p.origStart <= nowMs && p.origStop > nowMs;
                      const pct = isLive && p.origStop > p.origStart
                        ? Math.max(2, Math.min(100, ((nowMs - p.origStart) / (p.origStop - p.origStart)) * 100))
                        : 0;
                      return (
                        <button
                          key={p.key}
                          type="button"
                          data-nav
                          className={`epg-prog ${isLive ? 'is-live' : ''}`}
                          style={{ left: p.left, width: p.width }}
                          title={`${p.title} (${fmtShortTime(p.origStart)}–${fmtShortTime(p.origStop)})${p.desc ? `\n${p.desc}` : ''}`}
                          onClick={() => onPlay(ch)}
                        >
                          <span className="epg-prog-title">{p.title}</span>
                          <span className="epg-prog-time">{fmtShortTime(p.origStart)}</span>
                          {isLive && <span className="epg-prog-bar"><i style={{ width: `${pct}%` }} /></span>}
                        </button>
                      );
                    }) : (!loading ? (
                      <button
                        type="button"
                        data-nav
                        className="epg-prog epg-prog-empty"
                        style={{
                          left: Math.max(0, Math.floor(nowLeftPx / EPG_PX_PER_HOUR) * EPG_PX_PER_HOUR),
                          width: Math.min(totalWidth, EPG_PX_PER_HOUR * 2)
                        }}
                        onClick={() => onPlay(ch)}
                      >
                        <span className="epg-prog-title">{ch.group || 'Live Broadcast'}</span>
                        <span className="epg-prog-time">Click to watch</span>
                      </button>
                    ) : null)}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
});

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
  const [countries, setCountries] = useState<string[]>([]);
  const [country, setCountry] = useState('');
  const [countryQuery, setCountryQuery] = useState('');
  const [group, setGroup] = useState('');
  const [language, setLanguage] = useState('');
  const [hidden, setHidden] = useState(0);
  const [workingCount, setWorkingCount] = useState(0);
  const [filterShow, setFilterShow] = useState<'' | 'working' | 'offline'>('');
  const [check, setCheck] = useState<CheckState>({ running: false, tested: 0, total: 0, offline: 0 });
  const [query, setQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState(EMPTY_FORM);
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  const mountedRef = useRef(true);
  const channelsReqIdRef = useRef(0);
  const channelsTabRef = useRef<HTMLButtonElement | null>(null);
  const epgTabRef = useRef<HTMLButtonElement | null>(null);
  const multiviewTabRef = useRef<HTMLButtonElement | null>(null);
  const countriesTabRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  // Debounce channel search input by 150ms for 60fps typing on 50k+ channel lists
  useEffect(() => {
    const tmr = window.setTimeout(() => setDebouncedQuery(query), 150);
    return () => window.clearTimeout(tmr);
  }, [query]);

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
      setLanguages([]);
      setCountries([]);
      setWorkingCount(0);
      return;
    }
    void api.iptv
      .channels(playlistId, { group: ov.group ?? group, language: ov.language ?? language, country: ov.country ?? country, q: ov.q ?? debouncedQuery, show: ov.show ?? filterShow })
      .then((r) => {
        if (!mountedRef.current || reqId !== channelsReqIdRef.current) return;
        setChannels(r.channels);
        setGroups(r.groups);
        setLanguages(r.languages);
        setCountries(r.countries ?? []);
        setHidden(r.hidden);
        setWorkingCount(r.workingCount ?? 0);
        setCheck(r.check);
      })
      .catch((err) => {
        if (mountedRef.current && reqId === channelsReqIdRef.current) toast((err as Error).message, 'error');
      });
  }, [group, language, country, debouncedQuery, filterShow]);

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

  const countryCards = useMemo(() => {
    const q = countryQuery.trim().toLowerCase();
    return countries
      .map((code) => ({ code, name: countryName(code), flag: countryFlag(code) }))
      .filter((c) => !q || c.name.toLowerCase().indexOf(q) >= 0 || c.code.toLowerCase() === q)
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [countries, countryQuery]);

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

  // Memoize filtered channel list so VirtualChannelList & EpgGuideView keep stable arrays
  const displayedChannels = useMemo(() => {
    const q = debouncedQuery.trim().toLowerCase();
    if (!q) return channels;
    return channels.filter((c) => (
      c.name.toLowerCase().indexOf(q) >= 0 ||
      (c.group || '').toLowerCase().indexOf(q) >= 0 ||
      (c.language || '').toLowerCase().indexOf(q) >= 0
    ));
  }, [channels, debouncedQuery]);

  const channelsById = useMemo(() => new Map(channels.map((c) => [c.id, c])), [channels]);
  const channelsByUrl = useMemo(() => new Map(channels.map((c) => [c.url, c])), [channels]);
  const playlistsRef = useRef(playlists);
  playlistsRef.current = playlists;
  const displayedChannelsRef = useRef(displayedChannels);
  displayedChannelsRef.current = displayedChannels;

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
    const parts = [playlist?.name ?? 'Channels', country ? countryName(country) : '', group, language].filter(Boolean);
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

  const play = useCallback(async (ch: IptvChannel): Promise<void> => {
    const list = displayedChannelsRef.current;
    const pl = playlistsRef.current.find((p) => p.id === ch.playlistId);
    try {
      let url = ch.url;
      if (pl?.kind === 'stalker') url = (await api.iptv.stalkerLink(ch.playlistId, ch.id)).url;
      openPlayer(channelToPlayerReq(ch, { url, list, maxList: 200 }));
      // Pre-warm adjacent channels into proxy manifest cache for instant zapping
      const idx = list.findIndex((c) => c.id === ch.id);
      if (idx >= 0 && list.length > 1) {
        const neighbors = [list[idx + 1], list[idx - 1], list[idx + 2]]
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
    setViewMode(next);
    window.setTimeout(() => {
      const target = next === 'channels' ? channelsTabRef.current : next === 'countries' ? countriesTabRef.current : next === 'epg' ? epgTabRef.current : multiviewTabRef.current;
      if (target && (!document.activeElement || document.activeElement === document.body)) {
        try { target.focus(); } catch { /* ignore */ }
      }
    }, 0);
  }, []);

  const onTabListKeyDown = useCallback((e: React.KeyboardEvent): void => {
    const order: ViewMode[] = ['channels', 'countries', 'epg', 'multiview'];
    const refs = [channelsTabRef, countriesTabRef, epgTabRef, multiviewTabRef];
    const cur = order.indexOf(viewMode);
    if (e.key === 'ArrowRight' && cur >= 0 && cur < order.length - 1) {
      e.preventDefault();
      e.stopPropagation();
      const nextMode = order[cur + 1];
      switchViewMode(nextMode);
      refs[cur + 1].current?.focus();
    } else if (e.key === 'ArrowLeft' && cur > 0) {
      e.preventDefault();
      e.stopPropagation();
      const prevMode = order[cur - 1];
      switchViewMode(prevMode);
      refs[cur - 1].current?.focus();
    }
  }, [viewMode, switchViewMode]);

  const setField = <K extends keyof typeof EMPTY_FORM>(k: K, v: (typeof EMPTY_FORM)[K]): void =>
    setForm((cur) => ({ ...cur, [k]: v }));

  const useVirtualized = compactList || displayedChannels.length > 120;
  const virtResetKey = `${selected ?? ''}|${country}|${group}|${language}|${filterShow}|${debouncedQuery}`;

  return (
    <div className="screen">
      <div className="row-head">
        <div>
          <h1 style={{ margin: 0 }}>Live TV / IPTV</h1>
          <p className="muted" style={{ margin: '4px 0 0' }}>{t('iptv.intro')}</p>
        </div>
        <div className="iptv-mode-tabs" role="tablist" aria-label="IPTV View" onKeyDown={onTabListKeyDown}>
          <button ref={channelsTabRef} type="button" data-nav role="tab" aria-selected={viewMode === 'channels'} className={`chipbtn ${viewMode === 'channels' ? 'on' : ''}`} onClick={() => switchViewMode('channels')}>
            📺 Channels
          </button>
          <button ref={countriesTabRef} type="button" data-nav role="tab" aria-selected={viewMode === 'countries'} className={`chipbtn ${viewMode === 'countries' ? 'on' : ''}`} onClick={() => switchViewMode('countries')}>
            🌍 Countries
          </button>
          <button ref={epgTabRef} type="button" data-nav role="tab" aria-selected={viewMode === 'epg'} className={`chipbtn ${viewMode === 'epg' ? 'on' : ''}`} onClick={() => switchViewMode('epg')}>
            🗓 EPG Guide
          </button>
          <button ref={multiviewTabRef} type="button" data-nav role="tab" aria-selected={viewMode === 'multiview'} className={`chipbtn ${viewMode === 'multiview' ? 'on' : ''}`} onClick={() => switchViewMode('multiview')}>
            ⊞ Multi-View
          </button>
        </div>
      </div>

      {viewMode === 'multiview' ? (
        <Suspense fallback={<div className="muted small" style={{ padding: 20 }}>Loading Multi-View Split Screen…</div>}>
          <MultiView channels={displayedChannels} embedded />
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
                  : 'No playlists yet — add easyPLAY sources or one below.'}
                onActivated={reloadPlaylists}
              />
            )}
          </div>

          {!selected && viewMode === 'epg' && (
            <div className="empty-state">
              <p>Select a playlist above or add one below to browse the 24-hour EPG Timeline Grid.</p>
              <button type="button" data-nav className="chipbtn" onClick={() => switchViewMode('channels')}>
                Back to Channels
              </button>
            </div>
          )}

          {selected && viewMode === 'countries' && (
            <div className="iptv-countries">
              <div className="toolbar wrap">
                <input
                  data-nav="native"
                  placeholder="Search countries…"
                  value={countryQuery}
                  onChange={(e) => setCountryQuery(e.target.value)}
                  style={{ flex: 1, minWidth: 200 }}
                />
                <span className="muted small">{countryCards.length} countries</span>
              </div>
              {!countries.length && (
                <div className="muted small" style={{ padding: '10px 0' }}>
                  This playlist has no country tags. Try the “Free TV channels” playlist (iptv-org) for every country.
                </div>
              )}
              <div className="country-grid">
                <button
                  type="button"
                  data-nav
                  className={`country-card ${country === '' ? 'on' : ''}`}
                  onClick={() => { setCountry(''); switchViewMode('channels'); }}
                >
                  <span className="country-flag" aria-hidden="true">🌐</span>
                  <span className="country-name">All countries</span>
                </button>
                {countryCards.map((c) => (
                  <button
                    key={c.code}
                    type="button"
                    data-nav
                    className={`country-card ${country === c.code ? 'on' : ''}`}
                    onClick={() => { setCountry(c.code); setGroup(''); switchViewMode('channels'); }}
                  >
                    <span className="country-flag" aria-hidden="true">{c.flag}</span>
                    <span className="country-name">{c.name}</span>
                  </button>
                ))}
              </div>
            </div>
          )}

          {selected && viewMode === 'channels' && countries.length > 0 && (
            <div className="chip-row iptv-country-row">
              <span className="chip-label">Country</span>
              <button type="button" data-nav className={`chipbtn ${country === '' ? 'on' : ''}`} onClick={() => setCountry('')}>🌐 All</button>
              {country && (
                <button type="button" data-nav className="chipbtn on" onClick={() => switchViewMode('countries')}>{countryFlag(country)} {countryName(country)}</button>
              )}
              <button type="button" data-nav className="chipbtn" onClick={() => switchViewMode('countries')}>🌍 Browse {countries.length} countries…</button>
            </div>
          )}

          {selected && viewMode !== 'countries' && (
            <div className="iptv-browser">
              <div className="iptv-groups">
                <button type="button" data-nav className={group === '' ? 'on' : ''} onClick={() => setGroup('')}>All categories</button>
                {groups.map((g) => <button key={g} type="button" data-nav className={group === g ? 'on' : ''} onClick={() => setGroup(g)}>{g}</button>)}
              </div>
              {languages.length > 0 && (
                <div className="iptv-groups iptv-langs">
                  <button type="button" data-nav className={language === '' ? 'on' : ''} onClick={() => setLanguage('')}>All languages</button>
                  {languages.map((l) => <button key={l} type="button" data-nav className={language === l ? 'on' : ''} onClick={() => setLanguage(l)}>{l}</button>)}
                </div>
              )}
              <div className="iptv-channels">
                {viewMode === 'epg' ? (
                  <EpgGuideView playlistId={selected} channels={displayedChannels} onPlay={playSync} />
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
                        onKeyDown={(e) => { if (e.key === 'Enter') { e.stopPropagation(); setDebouncedQuery(query); loadChannels(selected, { q: query }); } }}
                      />
                      {query && (
                        <button type="button" data-nav title="Clear search" onClick={() => { setQuery(''); setDebouncedQuery(''); }}>✕</button>
                      )}
                      <button type="button" data-nav onClick={() => { setDebouncedQuery(query); loadChannels(selected, { q: query }); }}>{t('common.search')}</button>
                      <button type="button" data-nav onClick={() => void pinCurrent()}>📌 Pin this list</button>
                      <button
                        type="button"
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
                        <button type="button" data-nav className={filterShow === 'working' ? 'primary' : ''} onClick={() => setFilterShow((c) => (c === 'working' ? '' : 'working'))}>
                          ✓ Working · {workingCount}
                        </button>
                      )}
                      {hidden > 0 && (
                        <button type="button" data-nav className={filterShow === 'offline' ? 'primary' : ''} onClick={() => setFilterShow((c) => (c === 'offline' ? '' : 'offline'))}>
                          {hidden} offline{filterShow === 'offline' ? ' · showing' : ''}
                        </button>
                      )}
                      {displayedChannels.length <= 120 && displayedChannels.length > 0 && (
                        <button type="button" data-nav className={`chipbtn ${compactList ? 'on' : ''}`} onClick={() => setCompactList((v) => !v)}>
                          {compactList ? '⊞ Grid' : '☰ List'}
                        </button>
                      )}
                      <span className="muted small">
                        {displayedChannels.length.toLocaleString()} shown{useVirtualized ? ' · virtualized' : ''}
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
                            <button type="button" data-nav onClick={() => void restore(c.id)}>Bring back</button>
                          </div>
                        ))}
                        {offlineChannels.length > 0 && (
                          <button type="button" data-nav className="primary" onClick={() => void restore()}>Restore all {offlineChannels.length}</button>
                        )}
                        {!offlineChannels.length && <div className="muted small">Nothing is hidden for this playlist.</div>}
                      </div>
                    )}

                    {useVirtualized ? (
                      <VirtualChannelList channels={displayedChannels} resetKey={virtResetKey} onPlay={playSync} onStar={starChannel} />
                    ) : (
                      <div className="grid tight">
                        {displayedChannels.map((c) => (
                          <IptvCard
                            key={c.id}
                            variant="channel"
                            title={c.name}
                            sub={[c.group, c.language].filter(Boolean).join(' · ')}
                            logo={c.logo}
                            onClick={() => playSync(c)}
                            menuItems={[
                              { label: 'Play this channel', onSelect: () => playSync(c) },
                              { label: 'Add to favorites', onSelect: () => starChannel(c) }
                            ]}
                          />
                        ))}
                      </div>
                    )}
                    {!displayedChannels.length && (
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
