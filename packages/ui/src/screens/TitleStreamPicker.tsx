import type { Dispatch, SetStateAction } from 'react';
import type { CatalogTitle, RaceStreamCandidate } from '@easyplay/core';
import { prewarmStreamUrl } from '../api';
import { IconPlay } from '../icons';
import { toast } from '../store';
import {
  formatEmptyStreamFilterMessage, parseStreamSourceExtras, streamHdrTag,
  type PickerQualityFilter, type PickerSortMode, type StreamProviderOption
} from '../ux-helpers';
import { openSafeExternalUrl } from './shared';
import {
  streamQualityClass, streamQualityText, streamTypeLabel, streamViaLabel,
  type RaceState, type StreamPickerState
} from './title-helpers';

export function RaceCurtainOverlay({
  racing,
  backdrop,
  poster,
  onCancel
}: {
  racing: RaceState | null;
  backdrop: string;
  poster: string;
  onCancel: () => void;
}): JSX.Element | null {
  if (!racing?.active) return null;
  return (
    <div className="p-curtain race-curtain" style={{ pointerEvents: 'auto' }} role="dialog" aria-modal="true" aria-label="Finding best stream">
      {backdrop && <div className="curtain-bg" style={{ backgroundImage: `url(${backdrop})` }} />}
      <div className="curtain-vignette" />
      <div className="curtain-card">
        {poster ? <img className="curtain-poster" src={poster} alt="" /> : <div className="curtain-emblem"><IconPlay size={30} /></div>}
        <div className="curtain-info">
          <h2>{racing.title}</h2>
          <div className="curtain-ep">{racing.subtitle}</div>
          <div className="curtain-status-row">
            <div className="curtain-rings"><span className="ring-a" /><span className="ring-b" /></div>
            <span>
              {racing.stickyHost && (!racing.progress || racing.progress.tried === 0)
                ? `Checking remembered source (${racing.stickyHost})…`
                : racing.progress?.bestHost
                  ? `Comparing ${racing.progress.activeHosts.slice(0, 3).join(', ') || 'sites'}…`
                  : 'Finding best quality stream (4K first)…'}
            </span>
          </div>
          {racing.progress && (
            <div className="race-meta-row">
              {racing.progress.bestQuality && <span className="race-badge">{racing.progress.bestQuality} · {racing.progress.bestHost}</span>}
              <span className="muted small">{racing.progress.tried}/{racing.progress.total} checked · {(racing.progress.elapsedMs / 1000).toFixed(1)}s</span>
            </div>
          )}
          <div className="curtain-bar">
            <div className="curtain-bar-fill" style={{ width: `${racing.progress?.total ? Math.max(18, Math.min(95, Math.round((racing.progress.tried / racing.progress.total) * 100))) : 35}%` }} />
          </div>
          <div className="race-actions-row">
            <button type="button" data-nav className="t-listbtn" onClick={onCancel}>Cancel</button>
          </div>
        </div>
      </div>
    </div>
  );
}

export function TitleStreamPicker({
  t,
  picker,
  setPicker,
  dvFallbackActive,
  sizeCapGb,
  filterCounts,
  providerOptions,
  filteredPickerStreams,
  closeStreamPicker,
  stopStreamScan,
  openStreamPickerFor,
  playPickedStream
}: {
  t: CatalogTitle;
  picker: StreamPickerState;
  setPicker: Dispatch<SetStateAction<StreamPickerState>>;
  dvFallbackActive: boolean;
  sizeCapGb: number;
  filterCounts: { all: number; '4k': number; '1080': number; '720': number; hdr: number; cached: number };
  providerOptions: StreamProviderOption[];
  filteredPickerStreams: RaceStreamCandidate[];
  closeStreamPicker: () => void;
  stopStreamScan: () => void;
  openStreamPickerFor: (seasonOverride?: number, epOverride?: number) => void;
  playPickedStream: (chosen: RaceStreamCandidate) => void;
}): JSX.Element | null {
  if (!picker.open) return null;
  const hasHdrStreams = filterCounts.hdr > 0;
  const hasCachedStreams = filterCounts.cached > 0;

  return (
    <div
      className="stream-picker-overlay"
      onClick={closeStreamPicker}
      role="dialog"
      aria-modal="true"
      aria-label="Choose stream source"
    >
      <div className="stream-picker" onClick={(e) => e.stopPropagation()}>
        <div className="stream-picker-head">
          <div className="stream-picker-title">
            <h2>Choose Source</h2>
            <span className="muted small">
              {t.name}{t.type === 'series' ? ` · S${picker.useSeason}E${picker.useEp}` : ''}
              {picker.streams.length > 0 ? ` · ${picker.streams.length} live stream${picker.streams.length === 1 ? '' : 's'}${picker.loading ? ' · scanning more…' : ''}` : ''}
            </span>
            {(dvFallbackActive || sizeCapGb > 0) && (
              <span className="stream-tags" style={{ marginTop: 4 }}>
                {dvFallbackActive && <span className="stag stag-hdr" title="Avoid Dolby Vision / HDR10 Fallback active">HDR10 Fallback (No DV)</span>}
                {sizeCapGb > 0 && <span className="stag stag-size" title={`Max file size cap (${sizeCapGb} GB) active`}>≤ {sizeCapGb} GB cap</span>}
              </span>
            )}
          </div>
          <button type="button" className="p-menu-icon" data-nav onClick={closeStreamPicker} title="Close" aria-label="Close">✕</button>
        </div>

        {picker.loading && picker.streams.length === 0 ? (
          <div className="stream-picker-loading">
            <div className="curtain-rings"><span className="ring-a" /><span className="ring-b" /></div>
            <div className="stream-picker-status">
              <strong>Scanning sources &amp; addons…</strong>
              {picker.progress && picker.progress.total > 0 && (
                <span className="muted small">
                  {picker.progress.tried}/{picker.progress.total} checked · {(picker.progress.elapsedMs / 1000).toFixed(1)}s
                </span>
              )}
            </div>
            <button type="button" className="t-listbtn" data-nav onClick={closeStreamPicker}>Cancel</button>
          </div>
        ) : (
          <>
            <div className="stream-picker-filters">
              {([
                ['all', `All (${filterCounts.all})`],
                ...(filterCounts['4k'] > 0 ? [['4k', `4K (${filterCounts['4k']})`] as [PickerQualityFilter, string]] : []),
                ...(filterCounts['1080'] > 0 ? [['1080', `1080p (${filterCounts['1080']})`] as [PickerQualityFilter, string]] : []),
                ...(filterCounts['720'] > 0 ? [['720', `720p (${filterCounts['720']})`] as [PickerQualityFilter, string]] : []),
                ...(hasHdrStreams ? [['hdr', `HDR / DV (${filterCounts.hdr})`] as [PickerQualityFilter, string]] : []),
                ...(hasCachedStreams ? [['cached', `⚡ Cached (${filterCounts.cached})`] as [PickerQualityFilter, string]] : [])
              ] as Array<[PickerQualityFilter, string]>).map(([k, lbl]) => (
                <button
                  key={k}
                  type="button"
                  data-nav
                  className={picker.filter === k ? 'on' : undefined}
                  onClick={() => setPicker((prev) => ({ ...prev, filter: k }))}
                >
                  {lbl}
                </button>
              ))}
              <button
                type="button"
                data-nav
                onClick={() => {
                  const order: PickerSortMode[] = ['best', 'fast', 'sizeDesc', 'sizeAsc'];
                  const next = order[(order.indexOf(picker.sort) + 1) % order.length];
                  setPicker((prev) => ({ ...prev, sort: next }));
                }}
                title="Cycle stream sort order"
              >
                Sort: {picker.sort === 'best' ? 'Best' : picker.sort === 'fast' ? 'Fastest' : picker.sort === 'sizeDesc' ? 'Size ↓' : 'Size ↑'}
              </button>
              <div className="row-spacer" />
              {picker.loading
                ? <button type="button" data-nav onClick={stopStreamScan}>Stop scan</button>
                : <button type="button" data-nav onClick={() => openStreamPickerFor(picker.useSeason, picker.useEp)}>↻ Rescan</button>}
            </div>

            {providerOptions.length > 1 && (
              <div className="stream-picker-providers">
                <button
                  type="button"
                  data-nav
                  className={picker.provider === 'all' ? 'on' : undefined}
                  onClick={() => setPicker((prev) => ({ ...prev, provider: 'all' }))}
                >
                  All providers ({picker.streams.length})
                </button>
                {providerOptions.map((prov) => (
                  <button
                    key={prov.key}
                    type="button"
                    data-nav
                    className={picker.provider === prov.key ? 'on' : undefined}
                    onClick={() => setPicker((prev) => ({ ...prev, provider: prov.key }))}
                  >
                    {prov.label} ({prov.count})
                  </button>
                ))}
              </div>
            )}

            {filteredPickerStreams.length > 0 ? (
              <div className="stream-list">
                {filteredPickerStreams.map((s) => {
                  const ttfbClass = s.ttfbMs >= 3000 ? 'stream-ttfb bad' : s.ttfbMs >= 1500 ? 'stream-ttfb slow' : 'stream-ttfb';
                  const m = s.meta;
                  const extras = parseStreamSourceExtras(s);
                  const hdrTag = streamHdrTag(s);
                  return (
                    <button
                      key={s.url}
                      type="button"
                      data-nav
                      className="stream-row"
                      onMouseEnter={() => prewarmStreamUrl(s.url, s.headers)}
                      onFocus={() => prewarmStreamUrl(s.url, s.headers)}
                      onTouchStart={() => prewarmStreamUrl(s.url, s.headers)}
                      onClick={() => playPickedStream(s)}
                    >
                      <span className={`stream-qual-badge ${streamQualityClass(s)}`}>{streamQualityText(s)}</span>
                      <span className="stream-info">
                        <span className="stream-host">{s.label || s.host}</span>
                        <span className="stream-meta">
                          {streamViaLabel(s.via)} · {streamTypeLabel(s.type)}{s.label && s.label !== s.host && s.host && !/^(127\.0\.0\.1|localhost|::1|\[::1\])$/i.test(s.host) ? ` · ${s.host}` : ''}
                        </span>
                        {(extras.debridBadge || extras.seeders > 0 || hdrTag || (m && (m.cached || m.codec || m.audio || m.source || m.sizeLabel || (m.languages && m.languages.length > 0)))) && (
                          <span className="stream-tags">
                            {extras.debridBadge && <span className="stag stag-debrid">{extras.debridBadge}</span>}
                            {m?.cached && !extras.debridBadge.endsWith('+') && <span className="stag stag-cached">⚡ Cached</span>}
                            {hdrTag && <span className="stag stag-hdr">{hdrTag}</span>}
                            {m?.source && <span className="stag">{m.source}</span>}
                            {m?.codec && <span className="stag">{m.codec}</span>}
                            {(m?.audio || m?.channels) && <span className="stag stag-audio">{[m.audio, m.channels].filter(Boolean).join(' ')}</span>}
                            {m?.sizeLabel && <span className="stag stag-size">{m.sizeLabel}</span>}
                            {extras.seeders > 0 && <span className="stag">👤 {extras.seeders}</span>}
                            {m?.languages?.slice(0, 3).map((lg) => <span key={lg} className="stag">{lg}</span>)}
                          </span>
                        )}
                      </span>
                      <span className={ttfbClass}>{s.ttfbMs > 0 ? `${(s.ttfbMs / 1000).toFixed(2)}s` : '—'}</span>
                    </button>
                  );
                })}
              </div>
            ) : (
              <div style={{ padding: '28px 20px', textAlign: 'center' }}>
                <p className="muted">
                  {picker.streams.length > 0
                    ? formatEmptyStreamFilterMessage(picker.filter, picker.provider)
                    : (picker.error || 'No playable streams found right now.')}
                </p>
                <div className="toolbar" style={{ justifyContent: 'center' }}>
                  {picker.streams.length > 0 && (
                    <button type="button" data-nav className="chipbtn on" onClick={() => setPicker((prev) => ({ ...prev, filter: 'all', provider: 'all' }))}>Show all ({picker.streams.length})</button>
                  )}
                  <button type="button" data-nav className="chipbtn" onClick={() => openStreamPickerFor(picker.useSeason, picker.useEp)}>↻ Rescan</button>
                  <button type="button" data-nav className="chipbtn" onClick={closeStreamPicker}>Close</button>
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}

export function TrailerModalOverlay({
  titleName,
  trailerModal,
  onClose
}: {
  titleName: string;
  trailerModal: { embedUrl: string; watchUrl: string } | null;
  onClose: () => void;
}): JSX.Element | null {
  if (!trailerModal) return null;
  return (
    <div className="trailer-overlay" role="dialog" aria-modal="true" aria-label={`${titleName} trailer`} onClick={onClose}>
      <div className="trailer-modal" onClick={(e) => e.stopPropagation()}>
        <div className="trailer-head">
          <h2>{titleName} · Trailer</h2>
          <div className="trailer-head-actions">
            <button
              type="button"
              data-nav
              className="chipbtn"
              onClick={() => { if (!openSafeExternalUrl(trailerModal.watchUrl)) toast('Invalid trailer link', 'error'); }}
            >
              Open on YouTube ↗
            </button>
            <button type="button" data-nav className="p-menu-icon" onClick={onClose} title="Close trailer" aria-label="Close trailer">✕</button>
          </div>
        </div>
        <div className="trailer-frame-wrap">
          <iframe
            src={trailerModal.embedUrl}
            title={`${titleName} trailer`}
            allow="autoplay; encrypted-media; picture-in-picture; fullscreen"
            allowFullScreen
            referrerPolicy="strict-origin-when-cross-origin"
          />
        </div>
      </div>
    </div>
  );
}
