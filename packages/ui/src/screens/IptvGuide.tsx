import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { EpgProgram, IptvChannel } from '@easyplay/core';
import { api } from '../api';
import { useLongPress } from '../menu';
import { openMenu, toast } from '../store';
import { channelMonogram, fmtShortTime, VIRT_OVERSCAN, VIRT_ROW_H, type MenuOpt } from './iptv-helpers';

const EPG_HOURS = 24;
const EPG_PX_PER_HOUR = 180;

interface ParsedEpgSlot {
  key: string;
  title: string;
  desc?: string;
  origStart: number;
  origStop: number;
  left: number;
  width: number;
}

/** Unified card for channels, recent history items, and favorite channels. */
export const IptvCard = memo(function IptvCard({
  variant,
  title,
  sub,
  logo,
  avatar,
  onClick,
  menuItems
}: {
  variant: 'continue' | 'channel' | 'tile';
  title: string;
  sub: string;
  logo?: string;
  avatar?: string;
  onClick: () => void;
  menuItems: MenuOpt[];
}): JSX.Element {
  const long = useLongPress((at) => openMenu(menuItems, at));
  const [imgErr, setImgErr] = useState(false);
  useEffect(() => { setImgErr(false); }, [logo]);

  if (variant === 'continue' || variant === 'channel') {
    return (
      <button
        type="button"
        className={variant === 'channel' ? 'iptv-cw-card iptv-grid-card' : 'iptv-cw-card'}
        data-nav
        {...long}
        onClick={() => { if (!long.wasLong()) onClick(); }}
      >
        <span className="iptv-cw-art">
          {logo && !imgErr ? (
            <img src={logo} alt="" loading="lazy" decoding="async" onError={() => setImgErr(true)} />
          ) : (
            <span className="iptv-cw-ph" aria-hidden="true">{avatar || channelMonogram(title)}</span>
          )}
        </span>
        <span className="iptv-cw-title">{title}</span>
        <span className="iptv-cw-sub">{sub}</span>
      </button>
    );
  }

  return (
    <button
      type="button"
      className="site-card"
      data-nav
      {...long}
      onClick={() => { if (!long.wasLong()) onClick(); }}
    >
      <span className="site-avatar">{avatar}</span>
      <span>
        <span className="sn">{title}</span>
        <span className="st">{sub}</span>
      </span>
    </button>
  );
});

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
export const VirtualChannelList = memo(function VirtualChannelList({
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

  useEffect(() => () => { if (rafRef.current) window.cancelAnimationFrame(rafRef.current); }, []);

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
  const slice = useMemo(() => channels.slice(startIdx, Math.min(channels.length, startIdx + visibleRows)), [channels, startIdx, visibleRows]);

  return (
    <div ref={scrollRef} className="iptv-virt-wrap" onScroll={handleScroll}>
      <div className="iptv-virt-spacer" style={{ height: totalH }}>
        <div className="iptv-virt-window" style={{ transform: `translateY(${startIdx * VIRT_ROW_H}px)` }}>
          {slice.map((c, offset) => (
            <VirtualChannelRow key={c.id} channel={c} index={startIdx + offset} onPlay={onPlay} onStar={onStar} />
          ))}
        </div>
      </div>
    </div>
  );
});

/** 24-Hour Horizontal EPG Timeline Grid + Full EPG Programme Search. */
export const EpgGuideView = memo(function EpgGuideView({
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
    return d.getTime() - 3600_000;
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
  const pageChannelIds = useMemo(() => pageChannels.map((c) => c.epgId || c.id), [pageChannels]);
  const pageChannelKey = useMemo(() => pageChannelIds.join('\0'), [pageChannelIds]);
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
    void api.iptv
      .epgGrid(playlistId, { start: windowStart, end: windowEnd, channels: pageChannelIds, limit: pageSize })
      .then((res) => { if (mountedRef.current && reqId === gridReqIdRef.current) setGrid(res.grid || {}); })
      .catch((err) => { if (mountedRef.current && reqId === gridReqIdRef.current) toast((err as Error).message || 'Could not load EPG guide', 'error'); })
      .finally(() => { if (mountedRef.current && reqId === gridReqIdRef.current) setLoading(false); });
  }, [playlistId, pageChannelKey, pageChannelIds, windowStart, windowEnd]);

  const jumpToNow = useCallback((): void => {
    const el = timelineScrollRef.current;
    if (!el) return;
    const target = Math.max(0, ((Date.now() - windowStart) / 3600_000) * EPG_PX_PER_HOUR - 120);
    const isRtl = typeof document !== 'undefined' && document.documentElement?.dir === 'rtl';
    el.scrollLeft = isRtl ? -target : target;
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
      if (mountedRef.current && reqId === searchReqIdRef.current) setSearchResults(res || []);
    } catch (err) {
      if (mountedRef.current && reqId === searchReqIdRef.current) toast((err as Error).message || 'EPG search failed', 'error');
    } finally {
      if (mountedRef.current && reqId === searchReqIdRef.current) setSearching(false);
    }
  }, [epgQuery, playlistId]);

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
        <div className="epg-timeline-inner" style={{ width: `calc(${totalWidth}px + var(--epg-ch-w, 200px))` }}>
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
              <div className="epg-now-line" style={{ left: `calc(var(--epg-ch-w, 200px) + ${nowLeftPx}px)` }} aria-hidden="true" />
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
                    }) : (!loading ? (() => {
                      const rawLeft = Math.floor(Math.max(0, nowLeftPx) / EPG_PX_PER_HOUR) * EPG_PX_PER_HOUR;
                      const slotLeft = Math.max(0, Math.min(Math.max(0, totalWidth - EPG_PX_PER_HOUR), rawLeft));
                      const slotWidth = Math.max(0, Math.min(totalWidth - slotLeft, EPG_PX_PER_HOUR * 2));
                      return (
                        <button
                          type="button"
                          data-nav
                          className="epg-prog epg-prog-empty"
                          style={{ left: slotLeft, width: slotWidth }}
                          onClick={() => onPlay(ch)}
                        >
                          <span className="epg-prog-title">{ch.group || 'Live Broadcast'}</span>
                          <span className="epg-prog-time">Click to watch</span>
                        </button>
                      );
                    })() : null)}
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
