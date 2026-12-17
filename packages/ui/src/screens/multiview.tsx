/**
 * Multi-View Split Screen: watch 2 or 4 live IPTV / Sports streams simultaneously
 * with 1-click Audio Focus toggle, per-slot channel picker, reload, and fullscreen expand.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type HlsType from 'hls.js';
import { api, playUrl } from '../api';
import { openPlayer, toast } from '../store';
import { isLowMemoryTv } from '../nav';
import { loadHls, loadMpegts } from '../tv-vendor';
import { channelToPlayerReq, useBackClose } from './shared';
import { detectStreamType, isImageStreamUrl, type IptvChannel, type IptvPlaylist } from '@easyplay/core';

export interface MultiViewSlot {
  id: string;
  title: string;
  url: string;
  group?: string;
  logo?: string;
  headers?: Record<string, string>;
  channel?: IptvChannel;
}

const MV_STORAGE_KEY = 'easyplay.multiview.v3';

function loadSavedSlots(): Array<MultiViewSlot | null> {
  try {
    const raw = window.localStorage.getItem(MV_STORAGE_KEY);
    if (!raw) return [null, null, null, null];
    const arr = JSON.parse(raw) as Array<MultiViewSlot | null>;
    if (!Array.isArray(arr)) return [null, null, null, null];
    return [arr[0] ?? null, arr[1] ?? null, arr[2] ?? null, arr[3] ?? null];
  } catch {
    return [null, null, null, null];
  }
}

function saveSlots(slots: Array<MultiViewSlot | null>): void {
  try {
    window.localStorage.setItem(MV_STORAGE_KEY, JSON.stringify(slots));
  } catch {
    /* ignore */
  }
}

async function resolveStalkerChannelUrl(ch: IptvChannel, playlists: IptvPlaylist[]): Promise<string> {
  const pl = playlists.find((p) => p.id === ch.playlistId);
  if (pl?.kind === 'stalker' || ch.url.startsWith('ffmpeg ')) {
    const res = await api.iptv.stalkerLink(ch.playlistId, ch.id);
    return res.url;
  }
  return ch.url;
}

function pickHlsLevelForCap(levels: Array<{ height?: number; bitrate?: number }>, maxHeight: number): number {
  let best = -1;
  let bestH = -1;
  let bestBw = -1;
  let lowest = -1;
  let lowestH = Infinity;
  for (let i = 0; i < levels.length; i++) {
    const h = levels[i].height || 0;
    const bw = levels[i].bitrate || 0;
    if (h > 0 && h < lowestH) {
      lowest = i;
      lowestH = h;
    }
    if (h <= maxHeight && (h > bestH || (h === bestH && bw > bestBw))) {
      best = i;
      bestH = h;
      bestBw = bw;
    }
  }
  return best >= 0 ? best : lowest;
}

function MultiViewTile({
  index,
  slot,
  focused,
  expanded,
  lowMemTv,
  onFocusAudio,
  onPick,
  onClear,
  onToggleExpand,
  onOpenFullPlayer
}: {
  index: number;
  slot: MultiViewSlot | null;
  focused: boolean;
  expanded: boolean;
  lowMemTv: boolean;
  onFocusAudio: () => void;
  onPick: () => void;
  onClear: () => void;
  onToggleExpand: () => void;
  onOpenFullPlayer: () => void;
}): JSX.Element {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const hlsRef = useRef<HlsType | null>(null);
  const expandedRef = useRef(expanded);
  expandedRef.current = expanded;
  const focusedRef = useRef(focused);
  focusedRef.current = focused;
  const [status, setStatus] = useState<'idle' | 'loading' | 'live' | 'error'>('idle');
  const [autoplayMuted, setAutoplayMuted] = useState(false);
  const [reloadTick, setReloadTick] = useState(0);
  const headersRef = useRef(slot?.headers);
  headersRef.current = slot?.headers;
  const headersKey = useMemo(() => (slot?.headers ? JSON.stringify(slot.headers) : ''), [slot?.headers]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video || !slot?.url) {
      setStatus('idle');
      setAutoplayMuted(false);
      return;
    }
    let cancelled = false;
    let hls: HlsType | null = null;
    let tsPlayer: { pause?(): void; unload?(): void; detachMediaElement?(): void; destroy(): void } | null = null;
    setStatus('loading');
    setAutoplayMuted(false);

    const imgStream = isImageStreamUrl(slot.url);
    const streamType = imgStream ? 'ts' : detectStreamType(slot.url);
    const resolved = playUrl({
      url: slot.url,
      title: slot.title,
      type: streamType,
      headers: headersRef.current,
      live: true,
      forceProxy: imgStream || undefined
    }).url;

    const tryPlayMedia = (playFn: () => unknown): void => {
      const wantSound = focusedRef.current;
      video.muted = !wantSound;
      try {
        void Promise.resolve(playFn()).catch(() => {
          if (cancelled || !wantSound) return;
          video.muted = true;
          setAutoplayMuted(true);
          try {
            void Promise.resolve(playFn()).catch(() => undefined);
          } catch { /* ignore */ }
        });
      } catch {
        if (!cancelled && wantSound) {
          video.muted = true;
          setAutoplayMuted(true);
          try {
            void Promise.resolve(playFn()).catch(() => undefined);
          } catch { /* ignore */ }
        }
      }
    };

    const onPlaying = (): void => { if (!cancelled) setStatus('live'); };
    const onError = (): void => { if (!cancelled) setStatus('error'); };
    video.addEventListener('playing', onPlaying);
    video.addEventListener('error', onError);

    const start = async (): Promise<void> => {
      const isFile = typeof location !== 'undefined' && location.protocol === 'file:';
      if (streamType === 'ts') {
        try {
          const mpegts = await loadMpegts();
          if (cancelled) return;
          if (mpegts.isSupported()) {
            const p = mpegts.createPlayer(
              { type: 'mpegts', isLive: true, url: resolved },
              { enableWorker: !isFile, enableStashBuffer: true, stashInitialSize: lowMemTv ? 64 : 128 }
            );
            if (cancelled) {
              try { p.destroy(); } catch { /* ignore */ }
              return;
            }
            tsPlayer = p;
            p.attachMediaElement(video);
            p.load();
            tryPlayMedia(() => p.play());
            return;
          }
        } catch {
          if (!cancelled) setStatus('error');
          return;
        }
      }
      if (streamType === 'hls' || !streamType || streamType === 'unknown') {
        try {
          const Hls = await loadHls();
          if (cancelled) return;
          if (Hls.isSupported()) {
            const instance = new Hls({
              autoStartLoad: false,
              enableWorker: !isFile,
              lowLatencyMode: false,
              maxBufferLength: lowMemTv ? 8 : 14,
              maxMaxBufferLength: lowMemTv ? 14 : 24,
              backBufferLength: lowMemTv ? 4 : 15,
              startFragPrefetch: true,
              testBandwidth: false,
              abrEwmaDefaultEstimate: 25_000_000,
              capLevelToPlayerSize: !expandedRef.current,
              startLevel: -1
            });
            if (cancelled) {
              try { instance.destroy(); } catch { /* ignore */ }
              return;
            }
            hls = instance;
            hlsRef.current = instance;
            instance.loadSource(resolved);
            instance.attachMedia(video);
            instance.on(Hls.Events.MANIFEST_PARSED, (_e, data) => {
              if (cancelled) return;
              const lvls = data?.levels ?? [];
              const capH = expandedRef.current ? (lowMemTv ? 1080 : 9999) : 720;
              const best = pickHlsLevelForCap(lvls, capH);
              if (best >= 0) {
                instance.autoLevelCapping = expandedRef.current ? -1 : best;
                instance.startLevel = best;
                instance.nextLoadLevel = best;
              }
              instance.startLoad(-1);
              tryPlayMedia(() => video.play());
            });
            instance.on(Hls.Events.ERROR, (_ev, data) => {
              if (data.fatal && !cancelled) setStatus('error');
            });
            return;
          }
        } catch {
          /* fall through to native */
        }
      }
      if (cancelled) return;
      video.src = resolved;
      tryPlayMedia(() => video.play());
    };

    void start();

    return () => {
      cancelled = true;
      hlsRef.current = null;
      video.removeEventListener('playing', onPlaying);
      video.removeEventListener('error', onError);
      if (hls) {
        const h = hls;
        hls = null;
        try { h.stopLoad(); } catch { /* ignore */ }
        try { h.detachMedia(); } catch { /* ignore */ }
        try { h.destroy(); } catch { /* ignore */ }
      }
      if (tsPlayer) {
        const tp = tsPlayer;
        tsPlayer = null;
        try { tp.pause?.(); } catch { /* ignore */ }
        try { tp.unload?.(); } catch { /* ignore */ }
        try { tp.detachMediaElement?.(); } catch { /* ignore */ }
        try { tp.destroy(); } catch { /* ignore */ }
      }
      try { video.pause(); } catch { /* ignore */ }
      try { video.removeAttribute('src'); } catch { /* ignore */ }
      try { video.load(); } catch { /* ignore */ }
    };
  }, [slot?.url, slot?.title, headersKey, lowMemTv, reloadTick]);

  useEffect(() => {
    const h = hlsRef.current;
    if (!h || !h.levels?.length) return;
    const capH = expanded ? (lowMemTv ? 1080 : 9999) : 720;
    const best = pickHlsLevelForCap(h.levels, capH);
    if (best >= 0) {
      h.autoLevelCapping = expanded ? -1 : best;
      h.nextLevel = best;
    }
  }, [expanded, lowMemTv]);

  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    v.muted = !focused;
    if (!focused) {
      setAutoplayMuted(false);
    } else if (v.paused && slot?.url) {
      void v.play().catch(() => {
        v.muted = true;
        setAutoplayMuted(true);
        void v.play().catch(() => undefined);
      });
    }
  }, [focused, slot?.url]);

  if (!slot) {
    return (
      <div className="mv-tile mv-tile-empty">
        <button type="button" data-nav className="mv-add-btn" onClick={onPick}>
          <span className="mv-add-plus">+</span>
          <span>Add Stream #{index + 1}</span>
        </button>
      </div>
    );
  }

  const handleTileTap = (): void => {
    onFocusAudio();
    const v = videoRef.current;
    if (v && autoplayMuted) {
      v.muted = false;
      setAutoplayMuted(false);
      if (v.paused) void v.play().catch(() => undefined);
    }
  };

  return (
    <div className={`mv-tile ${focused ? 'is-audio' : ''} ${expanded ? 'is-expanded' : ''}`} onClick={handleTileTap}>
      <video ref={videoRef} playsInline autoPlay muted={!focused || autoplayMuted} />
      <div className="mv-hud-top">
        <span className="mv-slot-num" title={`Press ${index + 1} to focus audio`}>#{index + 1}</span>
        <span className="mv-badge-live">
          {status === 'live' ? '● LIVE' : status === 'error' ? '⚠ ERROR' : '…'}
        </span>
        <span className="mv-title">{slot.title}</span>
        <span className="mv-audio-tag">
          {autoplayMuted ? 'Tap to unmute' : focused ? '🔊 Audio' : '🔇 Muted'}
        </span>
      </div>
      <div className="mv-hud-actions" onClick={(e) => e.stopPropagation()}>
        <button type="button" data-nav className={focused ? 'primary' : ''} onClick={handleTileTap} title={`Focus audio (Key ${index + 1})`}>
          {autoplayMuted ? '🔈 Tap to unmute' : focused ? '🔊 Focused' : '🔈 Focus Audio'}
        </button>
        <button type="button" data-nav onClick={onPick} title="Switch channel">Swap</button>
        <button type="button" data-nav onClick={() => setReloadTick((n) => n + 1)} title="Reload stream">↻</button>
        <button type="button" data-nav onClick={onToggleExpand} title={expanded ? 'Restore grid' : 'Expand slot'}>
          {expanded ? '⤢ Grid' : '⛶ Expand'}
        </button>
        <button type="button" data-nav onClick={onOpenFullPlayer} title="Open in Cinema Player">▶ Player</button>
        <button type="button" data-nav onClick={onClear} title="Remove stream">✕</button>
      </div>
    </div>
  );
}

export function MultiView({
  channels: propChannels,
  embedded = false
}: {
  channels?: IptvChannel[];
  embedded?: boolean;
}): JSX.Element {
  const lowMemTv = useMemo(() => isLowMemoryTv(), []);
  const [layout, setLayout] = useState<'2up' | '2x2'>(() => (isLowMemoryTv() ? '2up' : '2x2'));
  const [slots, setSlots] = useState<Array<MultiViewSlot | null>>(loadSavedSlots);
  const [audioIdx, setAudioIdx] = useState(0);
  const [expandedIdx, setExpandedIdx] = useState<number | null>(null);
  const [pickingSlot, setPickingSlot] = useState<number | null>(null);
  const [pickQuery, setPickQuery] = useState('');
  const [customUrl, setCustomUrl] = useState('');
  const [customName, setCustomName] = useState('');
  const [availChannels, setAvailChannels] = useState<IptvChannel[]>(propChannels ?? []);
  const [playlists, setPlaylists] = useState<IptvPlaylist[]>([]);
  const [pickPlaylistId, setPickPlaylistId] = useState('');
  const lastAudioIdxRef = useRef(0);
  const prevFocusRef = useRef<HTMLElement | null>(null);
  const pickerSearchRef = useRef<HTMLInputElement | null>(null);
  const pickerListRef = useRef<HTMLDivElement | null>(null);
  const pickerCloseRef = useRef<HTMLButtonElement | null>(null);
  const pickerReqIdRef = useRef(0);

  useEffect(() => {
    if (audioIdx >= 0) lastAudioIdxRef.current = audioIdx;
  }, [audioIdx]);

  useEffect(() => {
    if (propChannels && propChannels.length > 0) {
      setAvailChannels(propChannels);
    }
  }, [propChannels]);

  useEffect(() => {
    let alive = true;
    const hasProps = Boolean(propChannels && propChannels.length > 0);
    void Promise.all([
      api.iptv.playlists().catch(() => [] as IptvPlaylist[]),
      hasProps ? Promise.resolve({ channels: [] as IptvChannel[] }) : api.sports.channels().catch(() => ({ channels: [] as IptvChannel[] }))
    ]).then(async ([pls, sportRes]) => {
      if (!alive) return;
      setPlaylists(pls);
      if (pls.length > 0) setPickPlaylistId((cur) => cur || pls[0].id);
      if (hasProps) return;
      if (pls.length > 0) {
        const chRes = await api.iptv.channels(pls[0].id).catch(() => ({ channels: [] as IptvChannel[] }));
        if (alive) setAvailChannels([...chRes.channels, ...(sportRes.channels || [])]);
      } else if (sportRes.channels?.length) {
        setAvailChannels(sportRes.channels);
      }
    });
    return () => { alive = false; };
  }, [propChannels]);

  const openPicker = useCallback((idx: number): void => {
    prevFocusRef.current = document.activeElement as HTMLElement | null;
    setPickingSlot(idx);
  }, []);

  const closePicker = useCallback((): void => {
    setPickingSlot(null);
    const prev = prevFocusRef.current;
    window.setTimeout(() => {
      if (prev && prev.isConnected) {
        try { prev.focus(); } catch { /* ignore */ }
      }
    }, 0);
  }, []);

  useBackClose(pickingSlot !== null, closePicker);

  // Move focus cleanly into channel picker modal (D-pad friendly on TV, search input on desktop)
  useEffect(() => {
    if (pickingSlot === null) return;
    const tmr = window.setTimeout(() => {
      if (lowMemTv) {
        const firstBtn = pickerListRef.current?.querySelector<HTMLButtonElement>('button[data-nav]');
        if (firstBtn) { firstBtn.focus(); return; }
        if (pickerCloseRef.current) { pickerCloseRef.current.focus(); return; }
      }
      pickerSearchRef.current?.focus();
    }, 20);
    return () => window.clearTimeout(tmr);
  }, [pickingSlot, lowMemTv]);

  const loadPlaylistForPicker = (plId: string): void => {
    setPickPlaylistId(plId);
    if (!plId) return;
    const reqId = ++pickerReqIdRef.current;
    void api.iptv.channels(plId)
      .then((r) => { if (reqId === pickerReqIdRef.current) setAvailChannels(r.channels); })
      .catch(() => undefined);
  };

  const setSlot = (idx: number, next: MultiViewSlot | null): void => {
    setSlots((prev) => {
      const copy = prev.slice();
      copy[idx] = next;
      saveSlots(copy);
      return copy;
    });
  };

  const assignChannel = async (idx: number, ch: IptvChannel): Promise<void> => {
    try {
      const resolvedUrl = await resolveStalkerChannelUrl(ch, playlists);
      const req = channelToPlayerReq(ch, { url: resolvedUrl });
      setSlot(idx, {
        id: ch.id,
        title: ch.name,
        url: req.url,
        group: ch.group,
        logo: ch.logo,
        headers: req.headers,
        channel: { ...ch, url: resolvedUrl }
      });
      setAudioIdx(idx);
      setPickQuery('');
      closePicker();
    } catch (err) {
      toast((err as Error).message || 'Could not resolve channel stream', 'error');
    }
  };

  const assignCustom = (): void => {
    if (pickingSlot === null) return;
    const url = customUrl.trim();
    if (!/^https?:\/\//i.test(url)) {
      toast('Enter a valid http:// or https:// stream URL', 'error');
      return;
    }
    setSlot(pickingSlot, {
      id: `custom-${Date.now()}`,
      title: customName.trim() || 'Custom Stream',
      url
    });
    setAudioIdx(pickingSlot);
    setCustomUrl('');
    setCustomName('');
    closePicker();
  };

  const slotCount = layout === '2up' ? 2 : 4;
  const allMuted = audioIdx < 0;

  const toggleMuteAll = useCallback((): void => {
    setAudioIdx((cur) => {
      if (cur >= 0) {
        lastAudioIdxRef.current = cur;
        toast('🔇 All streams muted', 'info');
        return -1;
      }
      const restore = lastAudioIdxRef.current < slotCount ? lastAudioIdxRef.current : 0;
      toast(`🔊 Audio restored to Slot #${restore + 1}`, 'info');
      return restore;
    });
  }, [slotCount]);

  // Keyboard & TV remote hotkeys: 1-4 switch audio focus, M mutes/unmutes all
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      if (pickingSlot !== null) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (document.querySelector('.player, .cmd-palette, .stream-picker, .profile-modal')) return;
      const tag = (document.activeElement?.tagName ?? '').toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select' || (document.activeElement as HTMLElement | null)?.isContentEditable) return;

      const key = e.key;
      const code = e.keyCode;
      if (key === 'm' || key === 'M' || key === 'AudioVolumeMute' || code === 449) {
        e.preventDefault();
        toggleMuteAll();
        return;
      }
      let digit = -1;
      if (key === '1' || code === 49) digit = 0;
      else if (key === '2' || code === 50) digit = 1;
      else if (key === '3' || code === 51) digit = 2;
      else if (key === '4' || code === 52) digit = 3;
      if (digit < 0) return;
      if (digit >= slotCount) {
        toast(`Slot #${digit + 1} requires 2×2 Quad mode`, 'info');
        return;
      }
      e.preventDefault();
      setAudioIdx(digit);
      const target = slots[digit];
      toast(target ? `🔊 Audio: #${digit + 1} ${target.title}` : `🔊 Audio focused on Slot #${digit + 1}`, 'info');
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [pickingSlot, slotCount, slots, toggleMuteAll]);

  const filteredPicker = useMemo(() => {
    const q = pickQuery.trim().toLowerCase();
    const list = q
      ? availChannels.filter((c) => c.name.toLowerCase().indexOf(q) >= 0 || (c.group || '').toLowerCase().indexOf(q) >= 0)
      : availChannels;
    return list.slice(0, 80);
  }, [availChannels, pickQuery]);

  const activeIndices = expandedIdx !== null ? [expandedIdx] : Array.from({ length: slotCount }, (_, i) => i);

  return (
    <div className={embedded ? 'mv-wrap' : 'screen mv-wrap'}>
      <div className="mv-toolbar">
        <div>
          {!embedded && <h1 style={{ margin: 0 }}>Multi-View Split Screen</h1>}
          <span className="muted small">Click a tile or press 1–{slotCount} for audio focus · M to mute all.</span>
        </div>
        <div className="toolbar" style={{ margin: 0 }}>
          <button
            type="button"
            data-nav
            className={`chipbtn ${layout === '2up' ? 'on' : ''}`}
            onClick={() => {
              setLayout('2up');
              setExpandedIdx(null);
              if (audioIdx >= 2) setAudioIdx(0);
            }}
          >
            2-Up
          </button>
          <button type="button" data-nav className={`chipbtn ${layout === '2x2' ? 'on' : ''}`} onClick={() => { setLayout('2x2'); setExpandedIdx(null); }}>
            2×2 Quad
          </button>
          <button type="button" data-nav className={`chipbtn ${allMuted ? 'on' : ''}`} onClick={toggleMuteAll} title="Mute or restore all slots (Key M)">
            {allMuted ? '🔇 Muted All' : '🔇 Mute All'}
          </button>
          {expandedIdx !== null && (
            <button type="button" data-nav className="chipbtn on" onClick={() => setExpandedIdx(null)}>Exit Expand</button>
          )}
          <button
            type="button"
            data-nav
            className="chipbtn"
            onClick={() => {
              const empty = [null, null, null, null];
              setSlots(empty);
              saveSlots(empty);
              setExpandedIdx(null);
            }}
          >
            Clear All
          </button>
        </div>
      </div>

      {lowMemTv && (
        <div className="mv-warn muted small">
          <span className="mv-tv-badge">{layout === '2up' ? 'TV 2-Up Memory Mode' : 'TV Quad Override'}</span>
          <span>
            {layout === '2up'
              ? 'Defaulted to 2-Up to protect Smart TV hardware video decoders. You can switch to 2×2 Quad above if your TV supports 4 streams.'
              : 'Running 4 streams on a Smart TV / low-memory device may exceed hardware decoder memory — switch back to 2-Up if playback stutters.'}
          </span>
          <span className="mv-hotkey-hint">Keys 1–{slotCount}: Audio · M: Mute</span>
        </div>
      )}

      <div className={`mv-grid ${expandedIdx !== null ? 'mv-grid-single' : layout === '2up' ? 'mv-grid-2up' : 'mv-grid-quad'}`}>
        {activeIndices.map((idx) => {
          const slot = slots[idx] ?? null;
          return (
            <MultiViewTile
              key={idx}
              index={idx}
              slot={slot}
              focused={audioIdx === idx}
              expanded={expandedIdx === idx}
              lowMemTv={lowMemTv}
              onFocusAudio={() => setAudioIdx(idx)}
              onPick={() => openPicker(idx)}
              onClear={() => {
                setSlot(idx, null);
                if (expandedIdx === idx) setExpandedIdx(null);
              }}
              onToggleExpand={() => setExpandedIdx((cur) => (cur === idx ? null : idx))}
              onOpenFullPlayer={() => {
                if (!slot) return;
                if (slot.channel) {
                  void resolveStalkerChannelUrl(slot.channel, playlists)
                    .then((url) => openPlayer(channelToPlayerReq(slot.channel!, { url, list: availChannels, maxList: 200 })))
                    .catch((err) => toast((err as Error).message || 'Could not resolve channel stream', 'error'));
                } else {
                  openPlayer({ url: slot.url, title: slot.title, live: true, headers: slot.headers, type: detectStreamType(slot.url) });
                }
              }}
            />
          );
        })}
      </div>

      {pickingSlot !== null && (
        <div className="menu-scrim" onClick={closePicker}>
          <div
            className="cast-ask mv-picker"
            role="dialog"
            aria-modal="true"
            aria-label={`Pick Stream for Slot #${pickingSlot + 1}`}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="row-head" style={{ marginBottom: 10 }}>
              <h2 style={{ margin: 0 }}>Pick Stream for Slot #{pickingSlot + 1}</h2>
              <button ref={pickerCloseRef} type="button" data-nav className="chipbtn" onClick={closePicker}>Close</button>
            </div>
            {playlists.length > 1 && (
              <div className="toolbar" style={{ flexWrap: 'wrap', marginBottom: 8 }}>
                {playlists.map((pl) => (
                  <button
                    key={pl.id}
                    type="button"
                    data-nav
                    className={`chipbtn ${pickPlaylistId === pl.id ? 'on' : ''}`}
                    onClick={() => loadPlaylistForPicker(pl.id)}
                  >
                    {pl.name}
                  </button>
                ))}
              </div>
            )}
            <div className="toolbar" style={{ marginBottom: 10 }}>
              <input
                ref={pickerSearchRef}
                data-nav="native"
                placeholder="Search channels…"
                value={pickQuery}
                onChange={(e) => setPickQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closePicker(); return; }
                  if (e.key === 'ArrowDown') {
                    const first = pickerListRef.current?.querySelector<HTMLButtonElement>('button[data-nav]');
                    if (first) { e.preventDefault(); first.focus(); }
                  }
                }}
                style={{ flex: 1 }}
              />
            </div>
            <div ref={pickerListRef} className="mv-picker-list">
              {filteredPicker.map((ch) => (
                <button
                  key={ch.id}
                  type="button"
                  data-nav
                  className="mv-picker-item"
                  onClick={() => void assignChannel(pickingSlot, ch)}
                >
                  {ch.logo ? <img src={ch.logo} alt="" loading="lazy" onError={(e) => { e.currentTarget.style.display = 'none'; }} /> : <span>📺</span>}
                  <div className="mv-picker-meta">
                    <div className="card-title">{ch.name}</div>
                    <div className="muted small">{ch.group || 'Live TV'}</div>
                  </div>
                </button>
              ))}
              {!filteredPicker.length && <div className="muted small" style={{ padding: 12 }}>No channels matched. Paste a direct HLS/stream link below.</div>}
            </div>
            <div className="toolbar" style={{ marginTop: 12, flexWrap: 'wrap' }}>
              <input data-nav="native" placeholder="Label (optional)" value={customName} onChange={(e) => setCustomName(e.target.value)} style={{ width: 150 }} />
              <input
                data-nav="native"
                placeholder="Direct stream URL (.m3u8 / .mp4)"
                value={customUrl}
                onChange={(e) => setCustomUrl(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') { e.stopPropagation(); assignCustom(); } }}
                style={{ flex: 1 }}
              />
              <button type="button" data-nav className="primary" onClick={assignCustom}>Load URL</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export function MultiViewScreen(): JSX.Element {
  return <MultiView />;
}
