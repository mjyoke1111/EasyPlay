/**
 * Performance Diagnostics Panel & /perf screen:
 * Displays live /api/perf server metrics (all 34 FastAnything Rust N-API ops including Search Corpus Arena & Debrid Batch Match,
 * Proxy Hit Rate, 0-RTT Prewarm Hits, Ring/Range Caches, Range Coalescing, XMLTV EPG & IPTV Channels,
 * Watch Party Rooms, Local Media Library, Blocklist, Uptime & RSS/Heap MB) + IndexedDB client cache + Device Hardware Caps.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, desktopBridge, getPlatformInfo, isStandaloneMode, type DesktopHardwareCaps, type PerfDiagnostics } from '../api';
import { idbStats } from '../idb-cache';
import { getAndroidDisplayCaps, getAndroidExoCacheStats, tvNativeBridge, type TvDisplayCaps } from '../tv-native';
import { navigate } from '../store';

const FAST_ANYTHING_OP_COUNT = 34;
const SEARCH_CORPUS_OPS = new Set([
  'loadSearchCorpusNative',
  'querySearchCorpusNative',
  'clearSearchCorpusNative'
]);
const DEBRID_MATCH_OP = 'matchDebridCloudBatchNative';

type PerfDiagnosticsV32 = PerfDiagnostics & {
  uptimeSec?: number;
  watchPartyRooms?: number;
  watchPartyMembers?: number;
  localMediaItems?: number;
  iptvChannels?: number;
  rangeCoalesced?: number;
  prewarmHits?: number;
  standalone?: boolean;
  proxy?: PerfDiagnostics['proxy'] & {
    rangeCoalesced?: number;
    prewarmHits?: number;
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
  const [perf, setPerf] = useState<PerfDiagnosticsV32 | null>(null);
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
        setPerf(d as PerfDiagnosticsV32);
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
  let searchCorpusOpCount = 0;
  for (let i = 0; i < nativeOps.length; i++) {
    if (SEARCH_CORPUS_OPS.has(nativeOps[i])) searchCorpusOpCount += 1;
  }
  const hasSearchCorpusArena = searchCorpusOpCount === SEARCH_CORPUS_OPS.size;
  const rangeCoalesced = typeof perf?.proxy?.rangeCoalesced === 'number'
    ? perf.proxy.rangeCoalesced
    : typeof perf?.rangeCoalesced === 'number'
      ? perf.rangeCoalesced
      : undefined;
  const prewarmHits = typeof perf?.proxy?.prewarmHits === 'number'
    ? perf.proxy.prewarmHits
    : typeof perf?.prewarmHits === 'number'
      ? perf.prewarmHits
      : 0;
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
          <div className="perf-kicker">FastAnything Rust N-API Engine</div>
          <div className="perf-val">
            <span className={`dot ${perf?.nativeLoaded ? 'ok' : ''}`} style={{ marginRight: 8 }} />
            {perf
              ? (perf.nativeLoaded ? `Native Active (${nativeOps.length}/${FAST_ANYTHING_OP_COUNT})` : standalone ? 'Standalone JS Engine' : 'Pure-JS Fallback')
              : '…'}
          </div>
          <div className="perf-sub">
            {nativeOps.length
              ? `${nativeOps.length}/${FAST_ANYTHING_OP_COUNT} FastAnything ops active${hasSearchCorpusArena ? ' · Search Corpus Arena ready' : ''}`
              : 'Zero-dependency JS engine'}
          </div>
          {nativeOps.length > 0 && (
            <div className="perf-pills">
              {nativeOps.map((op) => {
                const isCorpus = SEARCH_CORPUS_OPS.has(op);
                const isDebridMatch = op === DEBRID_MATCH_OP;
                return (
                  <span
                    key={op}
                    className="perf-pill"
                    title={isCorpus ? 'Search Corpus Arena (FastAnything)' : isDebridMatch ? 'Debrid Cloud Batch Match (FastAnything)' : undefined}
                    style={isCorpus || isDebridMatch ? { borderColor: 'var(--accent)', color: 'var(--fg)' } : undefined}
                  >
                    {op}
                  </span>
                );
              })}
            </div>
          )}
        </div>

        <div className="perf-card">
          <div className="perf-kicker">Stream Proxy &amp; 0-RTT Prewarm</div>
          <div className="perf-val">
            {perf ? `${Math.round((perf.proxy?.hitRate ?? 0) * 100)}% Hit Rate` : '…'}
          </div>
          <div className="perf-sub">
            {perf
              ? `${perf.proxy?.hits ?? 0} hits / ${perf.proxy?.misses ?? 0} misses · 0-RTT Prewarm: ${prewarmHits} hit${prewarmHits === 1 ? '' : 's'} · Seg ${fmtMB(perf.proxy?.segCacheBytes ?? 0)} · Range ${fmtMB(perf.proxy?.rangeCacheBytes ?? 0)} (${perf.proxy?.rangeHits ?? 0} hits${rangeCoalesced !== undefined ? ` · ${rangeCoalesced} coalesced` : ''})`
              : 'Loading…'}
          </div>
          {perf && (
            <div className="perf-pills">
              <span className="perf-pill" style={prewarmHits > 0 ? { borderColor: 'var(--accent)', color: 'var(--fg)' } : undefined}>
                0-RTT Prewarm: {prewarmHits}
              </span>
              <span className="perf-pill">Range Hits: {perf.proxy?.rangeHits ?? 0}</span>
              {rangeCoalesced !== undefined && <span className="perf-pill">Coalesced: {rangeCoalesced}</span>}
            </div>
          )}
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
      <p className="muted">Live {FAST_ANYTHING_OP_COUNT}-op FastAnything Rust N-API accelerator (including Search Corpus Arena &amp; Debrid Cloud Batch Match), 0-RTT pre-warmed stream proxy &amp; range coalescing, EPG &amp; IPTV index, Watch Party rooms, local media, memory footprint, and client hardware capabilities.</p>
      <PerfPanel />
    </div>
  );
}
