/**
 * Performance Diagnostics Panel & /perf screen:
 * Displays live /api/perf server metrics (Rust N-API ops, Proxy Hit Rate, Ring/Range Caches,
 * XMLTV EPG count, Blocklist size, RSS/Heap MB) + IndexedDB client cache + Device Hardware Caps.
 */
import { useCallback, useEffect, useState } from 'react';
import { api, desktopBridge, getPlatformInfo, type DesktopHardwareCaps, type PerfDiagnostics } from '../api';
import { idbStats } from '../idb-cache';
import { getAndroidDisplayCaps, getAndroidExoCacheStats, tvNativeBridge, type TvDisplayCaps } from '../tv-native';
import { navigate } from '../store';

function fmtMB(bytes: number): string {
  if (!bytes || !isFinite(bytes)) return '0 MB';
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function PerfPanel({ compact = false }: { compact?: boolean }): JSX.Element {
  const [perf, setPerf] = useState<PerfDiagnostics | null>(null);
  const [err, setErr] = useState('');
  const [autoRefresh, setAutoRefresh] = useState(!compact);
  const [deskCaps, setDeskCaps] = useState<DesktopHardwareCaps | null>(null);
  const [tvCaps, setTvCaps] = useState<TvDisplayCaps | null>(null);

  const load = useCallback((): void => {
    void api.perf()
      .then((d) => { setPerf(d); setErr(''); })
      .catch((e) => setErr((e as Error).message || 'Diagnostics unavailable'));
  }, []);

  useEffect(() => {
    load();
    void desktopBridge()?.getHardwareCaps?.().then(setDeskCaps).catch(() => undefined);
    void tvNativeBridge().getDisplayCaps().then(setTvCaps).catch(() => undefined);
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
        <span className="muted small">Platform: {platform.label}</span>
      </div>

      {err && <div className="muted small" style={{ color: 'var(--warn)', marginBottom: 10 }}>{err}</div>}

      <div className="perf-grid">
        <div className="perf-card">
          <div className="perf-kicker">Rust N-API Engine</div>
          <div className="perf-val">
            <span className={`dot ${perf?.nativeLoaded ? 'ok' : ''}`} style={{ marginRight: 8 }} />
            {perf ? (perf.nativeLoaded ? 'Native Active' : 'Pure-JS Fallback') : '…'}
          </div>
          <div className="perf-sub">
            {perf?.nativeOps?.length ? `${perf.nativeOps.length} accelerated ops` : 'Zero-dependency JS engine'}
          </div>
          {perf?.nativeOps && perf.nativeOps.length > 0 && (
            <div className="perf-pills">
              {perf.nativeOps.slice(0, 12).map((op) => <span key={op} className="perf-pill">{op}</span>)}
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
              ? `${perf.proxy.hits} hits / ${perf.proxy.misses} misses · Seg ${fmtMB(perf.proxy.segCacheBytes)} · Range ${fmtMB(perf.proxy.rangeCacheBytes)} (${perf.proxy.rangeHits} hits)`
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
              ? `Home cache: ${perf.homeCache.cachedKeys} keys (${fmtMB(perf.homeCache.compressedBytes)}) · Adblock: ${(perf.blocklistSize || 0).toLocaleString()} hosts`
              : 'Loading…'}
          </div>
        </div>

        <div className="perf-card">
          <div className="perf-kicker">Server Memory</div>
          <div className="perf-val">
            {perf ? `${perf.memoryMB.heapUsed} MB Heap` : '…'}
          </div>
          <div className="perf-sub">
            {perf ? `RSS ${perf.memoryMB.rss} MB` : 'Loading…'}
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
      <p className="muted">Live Rust N-API accelerator, proxy cache efficiency, EPG index size, memory footprint, and client hardware capabilities.</p>
      <PerfPanel />
    </div>
  );
}
