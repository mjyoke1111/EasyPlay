/**
 * Performance Diagnostics Panel & /perf screen:
 * Displays live /api/perf server metrics (all 24 Rust N-API ops, Proxy Hit Rate, Ring/Range Caches,
 * Range Coalescing, XMLTV EPG & IPTV Channels, Watch Party Rooms, Local Media Library, Blocklist,
 * Uptime & RSS/Heap MB) + IndexedDB client cache + Device Hardware Caps.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, desktopBridge, getPlatformInfo, isStandaloneMode, type DesktopHardwareCaps, type PerfDiagnostics } from '../api';
import { idbStats } from '../idb-cache';
import { getAndroidDisplayCaps, getAndroidExoCacheStats, tvNativeBridge, type TvDisplayCaps } from '../tv-native';
import { navigate } from '../store';

type PerfDiagnosticsV31 = PerfDiagnostics & {
  uptimeSec?: number;
  watchPartyRooms?: number;
  watchPartyMembers?: number;
  localMediaItems?: number;
  iptvChannels?: number;
  rangeCoalesced?: number;
  standalone?: boolean;
  proxy?: PerfDiagnostics['proxy'] & {
    rangeCoalesced?: number;
  };
};

function fmtMB(bytes: number): string {
  if (!bytes || !isFinite(bytes)) return '0 MB';
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function fmtUptime(sec: number): string {
  if (!isFinite(sec) || sec < 0) return '0s';
  const s = Math.floor(sec);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${m % 60}m`;
  const d = Math.floor(h / 24);
  return `${d}d ${h % 24}h`;
}

export function PerfPanel({ compact = false }: { compact?: boolean }): JSX.Element {
  const [perf, setPerf] = useState<PerfDiagnosticsV31 | null>(null);
  const [err, setErr] = useState('');
  const [autoRefresh, setAutoRefresh] = useState(!compact);
  const [deskCaps, setDeskCaps] = useState<DesktopHardwareCaps | null>(null);
  const [tvCaps, setTvCaps] = useState<TvDisplayCaps | null>(null);
  const aliveRef = useRef(true);

  useEffect(() => {
    aliveRef.current = true;
    return () => { aliveRef.current = false; };
  }, []);

  const load = useCallback((): void => {
    void api.perf()
      .then((d) => {
        if (!aliveRef.current) return;
        setPerf(d as PerfDiagnosticsV31);
        setErr('');
      })
      .catch((e) => {
        if (aliveRef.current) setErr((e as Error).message || 'Diagnostics unavailable');
      });
  }, []);

  useEffect(() => {
    load();
    void desktopBridge()?.getHardwareCaps?.().then((c) => { if (aliveRef.current) setDeskCaps(c); }).catch(() => undefined);
    void tvNativeBridge().getDisplayCaps().then((c) => { if (aliveRef.current) setTvCaps(c); }).catch(() => undefined);
  }, [load]);

  useEffect(() => {
    if (!autoRefresh) return;
    const tmr = window.setInterval(load, 4000);
    return () => window.clearInterval(tmr);
  }, [autoRefresh, load]);

  const idb = idbStats();
  const androidCaps = getAndroidDisplayCaps();
  const exoCache = getAndroidExoCacheStats();
  const platform = getPlatformInfo();
  const standalone = isStandaloneMode() || Boolean(perf?.standalone);

  const nativeOps = Array.isArray(perf?.nativeOps) ? perf.nativeOps : [];
  const rangeCoalesced = typeof perf?.proxy?.rangeCoalesced === 'number'
    ? perf.proxy.rangeCoalesced
    : typeof perf?.rangeCoalesced === 'number'
      ? perf.rangeCoalesced
      : undefined;
  const hasLiveMediaStats = perf !== null && (
    typeof perf.watchPartyRooms === 'number' ||
    typeof perf.localMediaItems === 'number' ||
    typeof perf.iptvChannels === 'number'
  );
  const uptimeText = typeof perf?.uptimeSec === 'number' ? fmtUptime(perf.uptimeSec) : '';

  return (
    <div className="perf-panel">
      <div className="toolbar wrap" style={{ marginBottom: 12 }}>
        <button type="button" data-nav className="chipbtn" onClick={load}>↻ Refresh</button>
        <button type="button" data-nav className={`chipbtn ${autoRefresh ? 'on' : ''}`} onClick={() => setAutoRefresh((a) => !a)}>
          {autoRefresh ? '● Live 4s' : 'Auto-refresh: Off'}
        </button>
        {compact && (
          <button type="button" data-nav className="chipbtn" onClick={() => navigate('/perf')}>
            Full Diagnostics →
          </button>
        )}
        <span className="muted small">
          Platform: {platform.label}{standalone ? ' · Standalone (On-Device)' : ''}
          {uptimeText ? ` · Uptime ${uptimeText}` : ''}
        </span>
      </div>

      {err && <div className="muted small" style={{ color: 'var(--warn)', marginBottom: 10 }}>{err}</div>}

      <div className="perf-grid">
        <div className={`perf-card ${!compact && nativeOps.length > 12 ? 'perf-card-wide' : ''}`}>
          <div className="perf-kicker">Rust N-API Engine</div>
          <div className="perf-val">
            <span className={`dot ${perf?.nativeLoaded ? 'ok' : ''}`} style={{ marginRight: 8 }} />
            {perf ? (perf.nativeLoaded ? 'Native Active' : standalone ? 'Standalone JS Engine' : 'Pure-JS Fallback') : '…'}
          </div>
          <div className="perf-sub">
            {nativeOps.length ? `${nativeOps.length} accelerated ops active` : 'Zero-dependency JS engine'}
          </div>
          {nativeOps.length > 0 && (
            <div className="perf-pills">
              {nativeOps.map((op) => <span key={op} className="perf-pill">{op}</span>)}
            </div>
          )}
        </div>

        <div className="perf-card">
          <div className="perf-kicker">Stream Proxy &amp; Ring Cache</div>
          <div className="perf-val">
            {perf ? `${Math.round((perf.proxy?.hitRate ?? 0) * 100)}% Hit Rate` : '…'}
          </div>
          <div className="perf-sub">
            {perf
              ? `${perf.proxy?.hits ?? 0} hits / ${perf.proxy?.misses ?? 0} misses · Seg ${fmtMB(perf.proxy?.segCacheBytes ?? 0)} · Range ${fmtMB(perf.proxy?.rangeCacheBytes ?? 0)} (${perf.proxy?.rangeHits ?? 0} hits${rangeCoalesced !== undefined ? ` · ${rangeCoalesced} coalesced` : ''})`
              : 'Loading…'}
          </div>
        </div>

        <div className="perf-card">
          <div className="perf-kicker">EPG Index &amp; Home Cache</div>
          <div className="perf-val">
            {perf ? `${(perf.epgPrograms || 0).toLocaleString()} EPG` : '…'}
          </div>
          <div className="perf-sub">
            {perf
              ? `Home cache: ${perf.homeCache?.cachedKeys ?? 0} keys (${fmtMB(perf.homeCache?.compressedBytes ?? 0)}) · Adblock: ${(perf.blocklistSize || 0).toLocaleString()} hosts${typeof perf.iptvChannels === 'number' ? ` · ${perf.iptvChannels.toLocaleString()} IPTV ch` : ''}`
              : 'Loading…'}
          </div>
        </div>

        {hasLiveMediaStats && perf && (
          <div className="perf-card">
            <div className="perf-kicker">Live Sessions &amp; Media</div>
            <div className="perf-val">
              {typeof perf.iptvChannels === 'number'
                ? `${perf.iptvChannels.toLocaleString()} IPTV Channels`
                : typeof perf.localMediaItems === 'number'
                  ? `${perf.localMediaItems.toLocaleString()} Local Videos`
                  : `${perf.watchPartyRooms ?? 0} Watch Parties`}
            </div>
            <div className="perf-sub">
              {[
                typeof perf.watchPartyRooms === 'number'
                  ? `Watch Party: ${perf.watchPartyRooms} room${perf.watchPartyRooms === 1 ? '' : 's'}${typeof perf.watchPartyMembers === 'number' && perf.watchPartyMembers > 0 ? ` (${perf.watchPartyMembers} viewer${perf.watchPartyMembers === 1 ? '' : 's'})` : ''}`
                  : '',
                typeof perf.localMediaItems === 'number' ? `Local Media: ${perf.localMediaItems.toLocaleString()} item${perf.localMediaItems === 1 ? '' : 's'}` : '',
                typeof perf.iptvChannels === 'number' ? `IPTV: ${perf.iptvChannels.toLocaleString()} ch` : ''
              ].filter(Boolean).join(' · ')}
            </div>
          </div>
        )}

        <div className="perf-card">
          <div className="perf-kicker">{standalone ? 'Client Memory & Uptime' : 'Server Memory & Uptime'}</div>
          <div className="perf-val">
            {perf ? `${perf.memoryMB?.heapUsed ?? 0} MB Heap` : '…'}
          </div>
          <div className="perf-sub">
            {perf
              ? `RSS ${perf.memoryMB?.rss ?? 0} MB${uptimeText ? ` · Uptime ${uptimeText}` : ''}`
              : 'Loading…'}
          </div>
        </div>

        <div className="perf-card">
          <div className="perf-kicker">Client IndexedDB Cache</div>
          <div className="perf-val">
            {idb.available ? `${idb.memCount} LRU Hot` : 'Memory Only'}
          </div>
          <div className="perf-sub">
            {idb.hits} hits · {idb.misses} misses · {idb.writes} writes
          </div>
        </div>

        <div className="perf-card">
          <div className="perf-kicker">Hardware &amp; Display Caps</div>
          <div className="perf-val">
            {androidCaps
              ? `${androidCaps.hdr ? 'HDR' : 'SDR'} · ${Math.round(androidCaps.maxRefreshRate)}Hz`
              : deskCaps
                ? `${deskCaps.gpuAccel ? 'GPU Accel' : 'Software'} · ${deskCaps.hdr ? 'HDR' : 'SDR'}`
                : tvCaps
                  ? `${tvCaps.uhd ? '4K UHD' : 'HD'} · ${tvCaps.hdr ? 'HDR' : 'SDR'}`
                  : 'Web Engine'}
          </div>
          <div className="perf-sub">
            {androidCaps
              ? `${androidCaps.width}×${androidCaps.height}${androidCaps.hdrTypes.length ? ` · ${androidCaps.hdrTypes.join(', ')}` : ''}${exoCache ? ` · ExoCache ${fmtMB(exoCache.cachedBytes)}` : ''}`
              : deskCaps
                ? `HEVC: ${deskCaps.hevc ? 'Yes' : 'No'} · AV1: ${deskCaps.av1 ? 'Yes' : 'No'} · ${deskCaps.platform}`
                : `TV Bridge: ${tvNativeBridge().platform}${tvNativeBridge().hasAvPlay() ? ' (AVPlay)' : ''}`}
          </div>
        </div>
      </div>
    </div>
  );
}

export function PerfScreen(): JSX.Element {
  return (
    <div className="screen">
      <h1>Performance Diagnostics</h1>
      <p className="muted">Live Rust N-API accelerator, proxy cache &amp; range coalescing, EPG &amp; IPTV index, Watch Party rooms, local media, memory footprint, and client hardware capabilities.</p>
      <PerfPanel />
    </div>
  );
}
