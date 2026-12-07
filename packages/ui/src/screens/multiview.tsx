/**
 * Multi-View Split Screen: watch 2 or 4 live IPTV / Sports streams simultaneously
 * with 1-click Audio Focus toggle, per-slot channel picker, reload, and fullscreen expand.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import type HlsType from 'hls.js';
import { api, playUrl } from '../api';
import { openPlayer, toast } from '../store';
import { isLowMemoryTv } from '../nav';
import { loadHls, loadMpegts } from '../tv-vendor';
import { channelToPlayerReq } from './shared';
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

function MultiViewTile({
  index,
  slot,
  focused,
  expanded,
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
  onFocusAudio: () => void;
  onPick: () => void;
  onClear: () => void;
  onToggleExpand: () => void;
  onOpenFullPlayer: () => void;
}): JSX.Element {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [status, setStatus] = useState<'idle' | 'loading' | 'live' | 'error'>('idle');
  const [reloadTick, setReloadTick] = useState(0);

  useEffect(() => {
    const video = videoRef.current;
    if (!video || !slot?.url) {
      setStatus('idle');
      return;
    }
    let cancelled = false;
    let hls: HlsType | null = null;
    let tsPlayer: { pause?(): void; unload?(): void; detachMediaElement?(): void; destroy(): void } | null = null;
    setStatus('loading');

    const imgStream = isImageStreamUrl(slot.url);
    const streamType = imgStream ? 'ts' : detectStreamType(slot.url);
    const resolved = playUrl({
      url: slot.url,
      title: slot.title,
      type: streamType,
      headers: slot.headers,
      live: true,
      forceProxy: imgStream || undefined
    }).url;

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
              { enableWorker: !isFile, enableStashBuffer: true, stashInitialSize: 128 }
            );
            tsPlayer = p;
            p.attachMediaElement(video);
            p.load();
            void Promise.resolve(p.play()).catch(() => undefined);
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
            hls = new Hls({
              enableWorker: !isFile,
              lowLatencyMode: false,
              maxBufferLength: 14,
              maxMaxBufferLength: 24,
              startLevel: -1
            });
            hls.loadSource(resolved);
            hls.attachMedia(video);
            hls.on(Hls.Events.MANIFEST_PARSED, () => {
              if (!cancelled) void video.play().catch(() => undefined);
            });
            hls.on(Hls.Events.ERROR, (_ev, data) => {
              if (data.fatal && !cancelled) setStatus('error');
            });
            return;
          }
        } catch {
          /* fall through to native */
        }
      }
      video.src = resolved;
      void video.play().catch(() => undefined);
    };

    void start();

    return () => {
      cancelled = true;
      video.removeEventListener('playing', onPlaying);
      video.removeEventListener('error', onError);
      if (hls) { try { hls.destroy(); } catch { /* ignore */ } }
      if (tsPlayer) {
        try { tsPlayer.pause?.(); tsPlayer.unload?.(); tsPlayer.detachMediaElement?.(); tsPlayer.destroy(); } catch { /* ignore */ }
      }
      video.removeAttribute('src');
      video.load();
    };
  }, [slot?.url, slot?.title, slot?.headers, reloadTick]);

  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    v.muted = !focused;
    if (focused && v.paused && slot?.url) {
      void v.play().catch(() => undefined);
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

  return (
    <div className={`mv-tile ${focused ? 'is-audio' : ''} ${expanded ? 'is-expanded' : ''}`} onClick={onFocusAudio}>
      <video ref={videoRef} playsInline autoPlay muted={!focused} />
      <div className="mv-hud-top">
        <span className="mv-badge-live">
          {status === 'live' ? '● LIVE' : status === 'error' ? '⚠ ERROR' : '…'}
        </span>
        <span className="mv-title">{slot.title}</span>
        <span className="mv-audio-tag">{focused ? '🔊 Audio' : '🔇 Muted'}</span>
      </div>
      <div className="mv-hud-actions" onClick={(e) => e.stopPropagation()}>
        <button type="button" data-nav className={focused ? 'primary' : ''} onClick={onFocusAudio} title="Focus audio on this stream">
          {focused ? '🔊 Focused' : '🔈 Focus Audio'}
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
  const [layout, setLayout] = useState<'2up' | '2x2'>('2x2');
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
  const lowMemTv = isLowMemoryTv();

  useEffect(() => {
    if (propChannels && propChannels.length > 0) {
      setAvailChannels(propChannels);
    }
  }, [propChannels]);

  useEffect(() => {
    if (propChannels && propChannels.length > 0) return;
    let alive = true;
    void Promise.all([
      api.iptv.playlists().catch(() => [] as IptvPlaylist[]),
      api.sports.channels().catch(() => ({ channels: [] as IptvChannel[] }))
    ]).then(async ([pls, sportRes]) => {
      if (!alive) return;
      setPlaylists(pls);
      if (pls.length > 0) {
        setPickPlaylistId(pls[0].id);
        const chRes = await api.iptv.channels(pls[0].id).catch(() => ({ channels: [] as IptvChannel[] }));
        if (alive) setAvailChannels([...chRes.channels, ...(sportRes.channels || [])]);
      } else if (sportRes.channels?.length) {
        setAvailChannels(sportRes.channels);
      }
    });
    return () => { alive = false; };
  }, [propChannels]);

  const loadPlaylistForPicker = (plId: string): void => {
    setPickPlaylistId(plId);
    if (!plId) return;
    void api.iptv.channels(plId).then((r) => setAvailChannels(r.channels)).catch(() => undefined);
  };

  const setSlot = (idx: number, next: MultiViewSlot | null): void => {
    setSlots((prev) => {
      const copy = prev.slice();
      copy[idx] = next;
      saveSlots(copy);
      return copy;
    });
  };

  const assignChannel = (idx: number, ch: IptvChannel): void => {
    const req = channelToPlayerReq(ch);
    setSlot(idx, {
      id: ch.id,
      title: ch.name,
      url: req.url,
      group: ch.group,
      logo: ch.logo,
      headers: req.headers,
      channel: ch
    });
    setAudioIdx(idx);
    setPickingSlot(null);
    setPickQuery('');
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
    setPickingSlot(null);
  };

  const slotCount = layout === '2up' ? 2 : 4;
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
          <span className="muted small">Click any stream to focus audio. Watch up to 4 live channels side-by-side.</span>
        </div>
        <div className="toolbar" style={{ margin: 0 }}>
          <button type="button" data-nav className={`chipbtn ${layout === '2up' ? 'on' : ''}`} onClick={() => { setLayout('2up'); setExpandedIdx(null); }}>
            2-Up
          </button>
          <button type="button" data-nav className={`chipbtn ${layout === '2x2' ? 'on' : ''}`} onClick={() => { setLayout('2x2'); setExpandedIdx(null); }}>
            2×2 Quad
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
          Smart TV / low-memory device detected — 2-Up mode is recommended for smoother hardware decoding.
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
              onFocusAudio={() => setAudioIdx(idx)}
              onPick={() => setPickingSlot(idx)}
              onClear={() => {
                setSlot(idx, null);
                if (expandedIdx === idx) setExpandedIdx(null);
              }}
              onToggleExpand={() => setExpandedIdx((cur) => (cur === idx ? null : idx))}
              onOpenFullPlayer={() => {
                if (!slot) return;
                if (slot.channel) {
                  openPlayer(channelToPlayerReq(slot.channel, { list: availChannels, maxList: 200 }));
                } else {
                  openPlayer({ url: slot.url, title: slot.title, live: true, headers: slot.headers, type: detectStreamType(slot.url) });
                }
              }}
            />
          );
        })}
      </div>

      {pickingSlot !== null && (
        <div className="menu-scrim" onClick={() => setPickingSlot(null)}>
          <div className="cast-ask mv-picker" onClick={(e) => e.stopPropagation()}>
            <div className="row-head" style={{ marginBottom: 10 }}>
              <h2 style={{ margin: 0 }}>Pick Stream for Slot #{pickingSlot + 1}</h2>
              <button type="button" data-nav className="chipbtn" onClick={() => setPickingSlot(null)}>Close</button>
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
                data-nav="native"
                autoFocus
                placeholder="Search channels…"
                value={pickQuery}
                onChange={(e) => setPickQuery(e.target.value)}
                style={{ flex: 1 }}
              />
            </div>
            <div className="mv-picker-list">
              {filteredPicker.map((ch) => (
                <button
                  key={ch.id}
                  type="button"
                  data-nav
                  className="mv-picker-item"
                  onClick={() => assignChannel(pickingSlot, ch)}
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
