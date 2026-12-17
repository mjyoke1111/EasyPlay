/**
 * Multi-Debrid Cloud Manager (#/debrid):
 * Manage BYO API keys for Real-Debrid, TorBox, AllDebrid, and Premiumize,
 * inspect & filter personal cloud libraries with StreamMetaTags badges, and
 * 1-click stream directly in easyPLAY's Cinema Player with zero transcoding.
 * (ES2017 / Chrome 63 Smart TV safe.)
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  api, isStandaloneMode,
  type DebridStatusMap, type DebridTestResult
} from '../api';
import { navigate, openPlayer, toast } from '../store';
import { IconPlay, IconRefresh, IconServers } from '../icons';
import { formatBytes } from './shared';
import {
  DEBRID_PROVIDERS, detectStreamType, localMediaStreamType, parseStreamMetaTags, sanitizeDebridSettings,
  type DebridAccountConfig, type DebridCloudItem, type DebridProvider, type DebridSettings,
  type SanitizedDebridAccount, type StreamMetaTags, type StreamType
} from '@easyplay/core';

const MASK_PREFIX = '\u2022\u2022\u2022\u2022';

const RES_2160_RE = /\b(?:2160p|4k|uhd|3840x2160)\b/i;
const RES_1440_RE = /\b(?:1440p|2k|qhd|2560x1440)\b/i;
const RES_1080_RE = /\b(?:1080p|fhd|full\s*hd|1920x1080)\b/i;
const RES_720_RE = /\b(?:720p|1280x720)\b/i;
const RES_480_RE = /\b(?:480p|sd)\b/i;

export function debridProviderName(id: DebridProvider): string {
  for (let i = 0; i < DEBRID_PROVIDERS.length; i++) {
    if (DEBRID_PROVIDERS[i].id === id) return DEBRID_PROVIDERS[i].name;
  }
  return id;
}

export function inferDebridResolution(name: string): string {
  const clean = name.indexOf('_') !== -1 ? name.replace(/_/g, ' ') : name;
  if (RES_2160_RE.test(clean)) return '4K';
  if (RES_1440_RE.test(clean)) return '1440p';
  if (RES_1080_RE.test(clean)) return '1080p';
  if (RES_720_RE.test(clean)) return '720p';
  if (RES_480_RE.test(clean)) return '480p';
  return '';
}

export function formatDebridSize(bytes?: number): string {
  return formatBytes(bytes);
}

export function resolveDebridMeta(item: DebridCloudItem): StreamMetaTags {
  const parsed = item.name ? parseStreamMetaTags(item.name) : {};
  const explicit = item.meta || {};
  const sizeBytes = explicit.sizeBytes !== undefined ? explicit.sizeBytes : (item.sizeBytes || parsed.sizeBytes);
  const sizeLabel = explicit.sizeLabel || parsed.sizeLabel || formatDebridSize(sizeBytes);
  return {
    hdr: explicit.hdr !== undefined ? explicit.hdr : parsed.hdr,
    codec: explicit.codec !== undefined ? explicit.codec : parsed.codec,
    audio: explicit.audio !== undefined ? explicit.audio : parsed.audio,
    channels: explicit.channels !== undefined ? explicit.channels : parsed.channels,
    source: explicit.source !== undefined ? explicit.source : parsed.source,
    cached: explicit.cached !== undefined ? explicit.cached : (item.status === 'ready' ? true : parsed.cached),
    sizeBytes,
    sizeLabel,
    languages: explicit.languages && explicit.languages.length ? explicit.languages : parsed.languages
  };
}

function cleanDisplayTitle(rawName: string): string {
  return rawName.replace(/\.(?:mkv|mp4|m4v|webm|ts|m2ts|avi|mov|m3u8|mpd)$/i, '').replace(/[._]+/g, ' ').trim() || rawName;
}

function formatDateShort(iso?: string): string {
  if (!iso) return '';
  const ms = Date.parse(iso);
  if (!isFinite(ms)) return '';
  try {
    return new Date(ms).toLocaleDateString();
  } catch (_err) {
    return iso.slice(0, 10);
  }
}

function streamFormatBadge(item: DebridCloudItem): string {
  const extMatch = /\.([a-z0-9]{2,5})$/i.exec(item.name || '');
  if (extMatch) return extMatch[1].toUpperCase();
  const tp = item.streamType;
  if (tp === 'hls') return 'HLS';
  if (tp === 'dash') return 'DASH';
  if (tp === 'mp4') return 'MP4';
  if (tp === 'webm') return 'WEBM';
  if (tp === 'ts') return 'TS';
  return 'DIRECT';
}

export function mergeDebridSettings(
  currentRaw: DebridSettings | undefined,
  provider: DebridProvider,
  patch: Partial<DebridAccountConfig> & { clearKey?: boolean }
): DebridSettings {
  const next: DebridSettings = {};
  const src = currentRaw && typeof currentRaw === 'object' ? currentRaw : {};
  for (let i = 0; i < DEBRID_PROVIDERS.length; i++) {
    const pid = DEBRID_PROVIDERS[i].id;
    const prev = src[pid];
    if (prev && typeof prev === 'object') {
      const copy: DebridAccountConfig = { enabled: Boolean(prev.enabled) };
      if (typeof prev.apiKey === 'string' && prev.apiKey.trim() && prev.apiKey.indexOf(MASK_PREFIX) !== 0) {
        copy.apiKey = prev.apiKey.trim();
      }
      if (typeof prev.label === 'string' && prev.label.trim()) {
        copy.label = prev.label.trim();
      }
      next[pid] = copy;
    }
  }
  const prevTarget = next[provider] || { enabled: false };
  const updated: DebridAccountConfig = {
    enabled: patch.enabled !== undefined ? patch.enabled : prevTarget.enabled
  };
  if (patch.clearKey) {
    updated.apiKey = '';
    updated.enabled = false;
  } else if (typeof patch.apiKey === 'string') {
    updated.apiKey = patch.apiKey.trim();
  } else if (prevTarget.apiKey) {
    updated.apiKey = prevTarget.apiKey;
  }
  if (typeof patch.label === 'string' && patch.label.trim()) {
    updated.label = patch.label.trim();
  } else if (!patch.clearKey && prevTarget.label) {
    updated.label = prevTarget.label;
  }
  next[provider] = updated;
  return next;
}

/**
 * Resolve (unrestrict if needed) and launch a DebridCloudItem in easyPLAY's Cinema Player
 * with direct HTTP/HTTPS streaming and zero transcoding.
 */
export async function playDebridCloudItem(item: DebridCloudItem): Promise<void> {
  if (item.status !== 'ready') {
    toast('This cloud item is not ready to stream yet', 'info');
    return;
  }
  let targetUrl = typeof item.streamUrl === 'string' ? item.streamUrl.trim() : '';
  let streamType: StreamType = item.streamType || localMediaStreamType(item.name || '');
  let finalName = item.name;

  if (!targetUrl || !/^https?:\/\//i.test(targetUrl)) {
    const linkToUnlock = typeof item.link === 'string' ? item.link.trim() : '';
    if (!linkToUnlock) {
      toast('No stream link available for this cloud item', 'error');
      return;
    }
    const unlocked = await api.debridUnrestrict(item.provider, linkToUnlock);
    if (!unlocked || !unlocked.url || !/^https?:\/\//i.test(unlocked.url)) {
      throw new Error('Provider did not return a playable HTTP stream URL');
    }
    targetUrl = unlocked.url;
    if (unlocked.filename) finalName = unlocked.filename;
    streamType = unlocked.streamType || localMediaStreamType(finalName) || detectStreamType(targetUrl);
  } else if (streamType === 'unknown') {
    streamType = detectStreamType(targetUrl);
  }

  const provName = debridProviderName(item.provider);
  const title = cleanDisplayTitle(finalName);
  const resHint = inferDebridResolution(finalName);

  openPlayer({
    url: targetUrl,
    title,
    name: title,
    site: provName,
    type: streamType,
    qualityHint: resHint || undefined
  });
  toast(`Streaming from ${provName}${resHint ? ` · ${resHint}` : ''}`, 'ok');
}

export function DebridMetaBadges({ item, meta }: { item: DebridCloudItem; meta?: StreamMetaTags }): JSX.Element | null {
  const m = useMemo(() => meta ?? resolveDebridMeta(item), [meta, item]);
  const res = inferDebridResolution(item.name);
  const hasAny = Boolean(
    res || m.cached || m.hdr || m.source || m.codec || m.audio || m.channels || m.sizeLabel || (m.languages && m.languages.length > 0)
  );
  if (!hasAny) return null;
  return (
    <span className="stream-tags" style={{ marginTop: 8 }}>
      {res && <span className="stag">{res}</span>}
      {m.cached && <span className="stag stag-cached">⚡ Cached</span>}
      {m.hdr && <span className="stag stag-hdr">{m.hdr}</span>}
      {m.source && <span className="stag">{m.source}</span>}
      {m.codec && <span className="stag">{m.codec}</span>}
      {(m.audio || m.channels) && (
        <span className="stag stag-audio">{[m.audio, m.channels].filter(Boolean).join(' ')}</span>
      )}
      {m.sizeLabel && <span className="stag stag-size">{m.sizeLabel}</span>}
      {m.languages && m.languages.slice(0, 3).map((lg) => (
        <span key={lg} className="stag">{lg}</span>
      ))}
    </span>
  );
}

export function DebridScreen(): JSX.Element {
  const standalone = isStandaloneMode();
  const [statusMap, setStatusMap] = useState<DebridStatusMap>(() => sanitizeDebridSettings(undefined));
  const [rawDebrid, setRawDebrid] = useState<DebridSettings>({});
  const [keyInputs, setKeyInputs] = useState<Record<string, string>>({});
  const [testNotes, setTestNotes] = useState<Record<string, { ok: boolean; text: string }>>({});
  const [busyProvider, setBusyProvider] = useState<string>('');
  const [cloudItems, setCloudItems] = useState<DebridCloudItem[]>([]);
  const [cloudLoading, setCloudLoading] = useState<boolean>(false);
  const [cloudError, setCloudError] = useState<string>('');
  const [providerFilter, setProviderFilter] = useState<'all' | DebridProvider>('all');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [playingId, setPlayingId] = useState<string>('');
  const aliveRef = useRef(true);

  useEffect(() => {
    aliveRef.current = true;
    return () => { aliveRef.current = false; };
  }, []);

  const loadCloud = useCallback(async (forceRefresh = false): Promise<void> => {
    if (standalone) {
      setCloudItems([]);
      setCloudLoading(false);
      return;
    }
    setCloudLoading(true);
    setCloudError('');
    try {
      const items = await api.debridCloud(undefined, forceRefresh);
      if (!aliveRef.current) return;
      setCloudItems(Array.isArray(items) ? items : []);
    } catch (err) {
      if (!aliveRef.current) return;
      setCloudError((err as Error).message || 'Could not fetch Debrid cloud library');
    } finally {
      if (aliveRef.current) setCloudLoading(false);
    }
  }, [standalone]);

  const loadAll = useCallback(async (refreshCloud = false): Promise<void> => {
    let settingsDebrid: DebridSettings = {};
    try {
      const s = await api.settings.get();
      if (s && s.debrid && typeof s.debrid === 'object') {
        settingsDebrid = s.debrid as DebridSettings;
      }
      if (aliveRef.current) setRawDebrid(settingsDebrid);
    } catch (_err) {
      /* ignore */
    }

    let nextStatus = sanitizeDebridSettings(settingsDebrid);
    try {
      const srvStatus = await api.debridStatus();
      if (srvStatus && typeof srvStatus === 'object' && srvStatus.realdebrid) {
        nextStatus = srvStatus;
      }
    } catch (_err) {
      /* fallback to sanitized local settings */
    }
    if (!aliveRef.current) return;
    setStatusMap(nextStatus);

    let anyEnabled = false;
    for (let i = 0; i < DEBRID_PROVIDERS.length; i++) {
      const acct = nextStatus[DEBRID_PROVIDERS[i].id];
      if (acct && acct.configured && acct.enabled) {
        anyEnabled = true;
        break;
      }
    }
    if (anyEnabled && !standalone) {
      await loadCloud(refreshCloud);
    } else if (aliveRef.current) {
      setCloudItems([]);
      setCloudError('');
    }
  }, [loadCloud, standalone]);

  useEffect(() => {
    void loadAll(false);
  }, [loadAll]);

  const testAndSave = async (provider: DebridProvider): Promise<void> => {
    const rawKey = (keyInputs[provider] || '').trim();
    if (!rawKey) {
      toast(`Paste your ${debridProviderName(provider)} API key first`, 'error');
      return;
    }
    setBusyProvider(provider);
    setTestNotes((prev) => {
      const next = { ...prev };
      delete next[provider];
      return next;
    });

    try {
      const res: DebridTestResult = await api.debridTest(provider, rawKey);
      if (!aliveRef.current) return;
      if (!res || !res.ok) {
        const errMsg = (res && res.error) || `Could not verify ${debridProviderName(provider)} API key`;
        setTestNotes((prev) => ({ ...prev, [provider]: { ok: false, text: errMsg } }));
        toast(errMsg, 'error');
        return;
      }
      const nextDebrid = mergeDebridSettings(rawDebrid, provider, {
        enabled: true,
        apiKey: rawKey,
        label: res.username
      });
      await api.saveSettings({ debrid: nextDebrid });
      if (!aliveRef.current) return;
      setRawDebrid(nextDebrid);
      setKeyInputs((prev) => ({ ...prev, [provider]: '' }));
      const detailParts: string[] = ['Connected'];
      if (res.username) detailParts.push(res.username);
      if (res.premium) detailParts.push('Premium');
      if (res.expiresAt) {
        const exp = formatDateShort(res.expiresAt);
        if (exp) detailParts.push(`exp ${exp}`);
      }
      const okMsg = detailParts.join(' · ');
      setTestNotes((prev) => ({ ...prev, [provider]: { ok: true, text: okMsg } }));
      toast(`${debridProviderName(provider)}: ${okMsg}`, 'ok');
      window.dispatchEvent(new CustomEvent('easyplay:settings', { detail: { debrid: nextDebrid } }));
      await loadAll(true);
    } catch (err) {
      if (!aliveRef.current) return;
      const msg = (err as Error).message || 'Verification failed';
      setTestNotes((prev) => ({ ...prev, [provider]: { ok: false, text: msg } }));
      toast(msg, 'error');
    } finally {
      if (aliveRef.current) setBusyProvider('');
    }
  };

  const toggleProviderEnabled = async (provider: DebridProvider, acct: SanitizedDebridAccount): Promise<void> => {
    if (!acct.configured) return;
    setBusyProvider(provider);
    try {
      const nextEnabled = !acct.enabled;
      const nextDebrid = mergeDebridSettings(rawDebrid, provider, { enabled: nextEnabled });
      await api.saveSettings({ debrid: nextDebrid });
      if (!aliveRef.current) return;
      setRawDebrid(nextDebrid);
      toast(`${debridProviderName(provider)} ${nextEnabled ? 'enabled' : 'disabled'}`, 'ok');
      window.dispatchEvent(new CustomEvent('easyplay:settings', { detail: { debrid: nextDebrid } }));
      await loadAll(true);
    } catch (err) {
      if (aliveRef.current) toast((err as Error).message || 'Could not update provider', 'error');
    } finally {
      if (aliveRef.current) setBusyProvider('');
    }
  };

  const removeProviderKey = async (provider: DebridProvider): Promise<void> => {
    setBusyProvider(provider);
    try {
      const nextDebrid = mergeDebridSettings(rawDebrid, provider, { clearKey: true });
      await api.saveSettings({ debrid: nextDebrid });
      if (!aliveRef.current) return;
      setRawDebrid(nextDebrid);
      setKeyInputs((prev) => ({ ...prev, [provider]: '' }));
      setTestNotes((prev) => {
        const next = { ...prev };
        delete next[provider];
        return next;
      });
      toast(`${debridProviderName(provider)} key removed`, 'info');
      window.dispatchEvent(new CustomEvent('easyplay:settings', { detail: { debrid: nextDebrid } }));
      await loadAll(true);
    } catch (err) {
      if (aliveRef.current) toast((err as Error).message || 'Could not remove key', 'error');
    } finally {
      if (aliveRef.current) setBusyProvider('');
    }
  };

  const handlePlayItem = async (item: DebridCloudItem): Promise<void> => {
    if (playingId) return;
    setPlayingId(item.id);
    try {
      await playDebridCloudItem(item);
    } catch (err) {
      if (aliveRef.current) toast((err as Error).message || 'Could not start Debrid playback', 'error');
    } finally {
      if (aliveRef.current) setPlayingId('');
    }
  };

  const configuredCount = useMemo(() => {
    let n = 0;
    for (let i = 0; i < DEBRID_PROVIDERS.length; i++) {
      const a = statusMap[DEBRID_PROVIDERS[i].id];
      if (a && a.configured) n += 1;
    }
    return n;
  }, [statusMap]);

  const enabledCount = useMemo(() => {
    let n = 0;
    for (let i = 0; i < DEBRID_PROVIDERS.length; i++) {
      const a = statusMap[DEBRID_PROVIDERS[i].id];
      if (a && a.configured && a.enabled) n += 1;
    }
    return n;
  }, [statusMap]);

  const countsByProvider = useMemo(() => {
    const map: Record<string, number> = { all: cloudItems.length };
    for (let i = 0; i < DEBRID_PROVIDERS.length; i++) {
      map[DEBRID_PROVIDERS[i].id] = 0;
    }
    for (let i = 0; i < cloudItems.length; i++) {
      const p = cloudItems[i].provider;
      map[p] = (map[p] || 0) + 1;
    }
    return map;
  }, [cloudItems]);

  const itemMetaMap = useMemo(() => {
    const map = new Map<string, { meta: StreamMetaTags; res: string; hay: string }>();
    for (let i = 0; i < cloudItems.length; i++) {
      const item = cloudItems[i];
      const meta = resolveDebridMeta(item);
      const res = inferDebridResolution(item.name);
      const hay = [
        item.name,
        debridProviderName(item.provider),
        res,
        meta.hdr || '',
        meta.codec || '',
        meta.audio || '',
        meta.source || '',
        meta.sizeLabel || '',
        (meta.languages || []).join(' ')
      ].join(' ').toLowerCase();
      map.set(item.id, { meta, res, hay });
    }
    return map;
  }, [cloudItems]);

  const filteredItems = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const tokens = q ? q.split(/\s+/).filter(Boolean) : [];
    const out: DebridCloudItem[] = [];
    for (let i = 0; i < cloudItems.length; i++) {
      const item = cloudItems[i];
      if (providerFilter !== 'all' && item.provider !== providerFilter) continue;
      if (tokens.length > 0) {
        const hay = itemMetaMap.get(item.id)?.hay ?? item.name.toLowerCase();
        let ok = true;
        for (let j = 0; j < tokens.length; j++) {
          if (hay.indexOf(tokens[j]) < 0) {
            ok = false;
            break;
          }
        }
        if (!ok) continue;
      }
      out.push(item);
    }
    return out;
  }, [cloudItems, providerFilter, searchQuery, itemMetaMap]);

  return (
    <div className="screen">
      <div className="row-head" style={{ flexWrap: 'wrap', gap: 10 }}>
        <div>
          <h1 style={{ margin: 0, display: 'flex', alignItems: 'center', gap: 10 }}>
            <IconServers size={24} />
            <span>Debrid Cloud Manager</span>
          </h1>
          <p className="muted small" style={{ margin: '4px 0 0' }}>
            Connect your own Real-Debrid, TorBox, AllDebrid, or Premiumize API keys for instant zero-transcode playback. easyPLAY ships with zero bundled content.
          </p>
        </div>
        <div className="toolbar" style={{ margin: 0 }}>
          <span className="pill">{enabledCount} / {DEBRID_PROVIDERS.length} active</span>
          <button
            type="button"
            data-nav
            className="chipbtn"
            disabled={cloudLoading || standalone}
            onClick={() => void loadAll(true)}
          >
            <IconRefresh size={15} />
            <span>{cloudLoading ? 'Refreshing…' : 'Refresh Cloud'}</span>
          </button>
        </div>
      </div>

      {standalone && (
        <div className="empty-state" style={{ marginTop: 14, textAlign: 'left', padding: '16px 18px' }}>
          <div className="card-title" style={{ marginBottom: 4 }}>Standalone Mode Detected</div>
          <p className="muted small" style={{ margin: '0 0 10px' }}>
            Debrid credential verification, cloud library sync, and link unrestriction run securely on your easyPLAY host server so API keys never leak across third-party proxies. Connect a host server to stream your Debrid cloud.
          </p>
          <button type="button" data-nav className="primary" onClick={() => navigate('/settings?open=connection')}>
            Open Connection Settings
          </button>
        </div>
      )}

      <div className="row-title" style={{ marginTop: 20 }}>
        <h2>Debrid Providers</h2>
        <span className="muted small">{configuredCount} configured · BYO API keys</span>
      </div>

      <div className="debrid-grid">
        {DEBRID_PROVIDERS.map((prov) => {
          const acct: SanitizedDebridAccount = statusMap[prov.id] || {
            configured: false,
            enabled: false,
            maskedKey: ''
          };
          const isBusy = busyProvider === prov.id;
          const note = testNotes[prov.id];
          const statusLabel = acct.configured
            ? (acct.enabled ? 'Connected' : 'Paused')
            : 'Not Configured';

          return (
            <div key={prov.id} className="debrid-card">
              <div>
                <div className="debrid-card-head">
                  <span className="debrid-card-title" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <span
                      className={`dot ${acct.configured && acct.enabled ? 'ok' : ''}`}
                      style={acct.configured && !acct.enabled ? { background: 'var(--warn)' } : undefined}
                    />
                    <span>{prov.name}</span>
                  </span>
                  <span
                    className="debrid-badge"
                    style={
                      acct.configured && acct.enabled
                        ? { background: 'rgba(110, 231, 160, 0.16)', color: 'var(--ok)' }
                        : acct.configured
                          ? { background: 'rgba(255, 200, 87, 0.16)', color: 'var(--warn)' }
                          : { background: 'var(--bg3)', color: 'var(--muted)' }
                    }
                  >
                    {statusLabel}
                  </span>
                </div>

                <p className="muted small" style={{ margin: '4px 0 10px', lineHeight: 1.4 }}>
                  {prov.summary}
                </p>

                {acct.configured && (
                  <div className="debrid-card-meta" style={{ marginBottom: 10 }}>
                    <span>Key: <code>{acct.maskedKey || MASK_PREFIX}</code></span>
                    {acct.label && <span>· {acct.label}</span>}
                  </div>
                )}

                <div className="toolbar" style={{ margin: '0 0 8px', flexWrap: 'wrap' }}>
                  <input
                    type="password"
                    data-nav="native"
                    autoComplete="off"
                    placeholder={acct.configured ? `Replace ${prov.name} API key…` : `Paste ${prov.name} API key…`}
                    value={keyInputs[prov.id] || ''}
                    onChange={(e) => setKeyInputs((prev) => ({ ...prev, [prov.id]: e.target.value }))}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        void testAndSave(prov.id);
                      }
                    }}
                    style={{ flex: '1 1 160px', minWidth: 0 }}
                  />
                </div>

                {note && (
                  <div
                    className="small"
                    style={{
                      marginBottom: 8,
                      color: note.ok ? 'var(--ok)' : 'var(--accent2)',
                      wordBreak: 'break-word'
                    }}
                  >
                    {note.text}
                  </div>
                )}
              </div>

              <div className="debrid-card-actions">
                <button
                  type="button"
                  data-nav
                  className="primary"
                  disabled={isBusy || !(keyInputs[prov.id] || '').trim()}
                  onClick={() => void testAndSave(prov.id)}
                >
                  {isBusy ? 'Testing…' : 'Test & Save'}
                </button>
                {acct.configured && (
                  <button
                    type="button"
                    data-nav
                    className={acct.enabled ? 'chipbtn on' : 'chipbtn'}
                    disabled={isBusy}
                    aria-pressed={acct.enabled}
                    onClick={() => void toggleProviderEnabled(prov.id, acct)}
                  >
                    {acct.enabled ? 'Enabled' : 'Disabled'}
                  </button>
                )}
                {acct.configured && (
                  <button
                    type="button"
                    data-nav
                    className="chipbtn"
                    disabled={isBusy}
                    onClick={() => void removeProviderKey(prov.id)}
                  >
                    Remove
                  </button>
                )}
                <a
                  className="chipbtn"
                  data-nav
                  href={prov.keyUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  style={{ textDecoration: 'none', display: 'inline-flex', alignItems: 'center' }}
                >
                  API Key ↗
                </a>
              </div>
            </div>
          );
        })}
      </div>

      <div className="row-title" style={{ marginTop: 26 }}>
        <h2>Cloud Library</h2>
        <span className="muted small">
          {filteredItems.length} {filteredItems.length === 1 ? 'item' : 'items'}
          {cloudItems.length !== filteredItems.length ? ` of ${cloudItems.length}` : ''}
        </span>
      </div>

      <div className="debrid-provider-bar">
        <button
          type="button"
          data-nav
          className={providerFilter === 'all' ? 'on' : undefined}
          onClick={() => setProviderFilter('all')}
        >
          All{countsByProvider.all > 0 ? ` (${countsByProvider.all})` : ''}
        </button>
        {DEBRID_PROVIDERS.map((prov) => (
          <button
            key={prov.id}
            type="button"
            data-nav
            className={providerFilter === prov.id ? 'on' : undefined}
            onClick={() => setProviderFilter(prov.id)}
          >
            {prov.name}{countsByProvider[prov.id] > 0 ? ` (${countsByProvider[prov.id]})` : ''}
          </button>
        ))}
        <div className="row-spacer" />
        <input
          type="text"
          data-nav="native"
          placeholder="Search cloud (title, 4K, DV, Atmos…)"
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          style={{ flex: '1 1 260px', minWidth: 240, maxWidth: 400 }}
        />
        <button
          type="button"
          data-nav
          disabled={cloudLoading || standalone}
          onClick={() => void loadCloud(true)}
        >
          {cloudLoading ? 'Loading…' : '↻ Refresh'}
        </button>
      </div>

      {cloudError && (
        <div className="empty-state" style={{ marginTop: 10 }}>
          <p className="muted">{cloudError}</p>
          <button type="button" data-nav className="chipbtn" onClick={() => void loadCloud(true)}>Retry</button>
        </div>
      )}

      {!cloudError && cloudLoading && cloudItems.length === 0 && (
        <div className="empty-state" style={{ marginTop: 10 }}>
          <p className="muted">Fetching your Debrid cloud library…</p>
        </div>
      )}

      {!cloudError && !cloudLoading && enabledCount === 0 && (
        <div className="empty-state" style={{ marginTop: 10 }}>
          <p className="muted">
            No Debrid provider enabled yet. Paste your own API key for Real-Debrid, TorBox, AllDebrid, or Premiumize above and click <b>Test &amp; Save</b> to browse and play your personal cloud files.
          </p>
        </div>
      )}

      {!cloudError && !cloudLoading && enabledCount > 0 && filteredItems.length === 0 && (
        <div className="empty-state" style={{ marginTop: 10 }}>
          <p className="muted">
            {cloudItems.length > 0
              ? 'No cloud files match the current search or provider filter.'
              : 'Your connected Debrid cloud has no ready video files right now.'}
          </p>
          <div className="toolbar" style={{ justifyContent: 'center' }}>
            {(providerFilter !== 'all' || searchQuery.trim()) && (
              <button
                type="button"
                data-nav
                className="chipbtn on"
                onClick={() => { setProviderFilter('all'); setSearchQuery(''); }}
              >
                Clear filters
              </button>
            )}
            <button type="button" data-nav className="chipbtn" onClick={() => void loadCloud(true)}>
              ↻ Refresh Cloud
            </button>
          </div>
        </div>
      )}

      {filteredItems.length > 0 && (
        <div className="debrid-grid">
          {filteredItems.map((item) => {
            const isPlaying = playingId === item.id;
            const ready = item.status === 'ready';
            const provName = debridProviderName(item.provider);
            const dateStr = formatDateShort(item.addedAt);
            const fmtBadge = streamFormatBadge(item);
            return (
              <div key={item.id} className="debrid-card">
                <div>
                  <div className="debrid-card-head">
                    <span className="debrid-badge">{provName}</span>
                    <span
                      className="stag"
                      style={
                        ready
                          ? { color: 'var(--ok)', borderColor: 'rgba(110, 231, 160, 0.35)' }
                          : item.status === 'downloading'
                            ? { color: 'var(--warn)', borderColor: 'rgba(255, 200, 87, 0.35)' }
                            : { color: 'var(--accent2)' }
                      }
                    >
                      {ready ? 'Ready' : item.status === 'downloading' ? 'Downloading' : 'Error'}
                    </span>
                  </div>
                  <div className="debrid-card-title" title={item.name}>{cleanDisplayTitle(item.name)}</div>
                  <DebridMetaBadges item={item} meta={itemMetaMap.get(item.id)?.meta} />
                  <div className="debrid-card-meta">
                    <span>{fmtBadge}</span>
                    {dateStr && <span>· {dateStr}</span>}
                    {item.streamUrl && <span>· Direct</span>}
                  </div>
                </div>
                <div className="debrid-card-actions">
                  <button
                    type="button"
                    data-nav
                    className="primary"
                    disabled={!ready || Boolean(playingId)}
                    onClick={() => void handlePlayItem(item)}
                    style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}
                  >
                    <IconPlay size={14} />
                    <span>{isPlaying ? 'Starting…' : ready ? 'Play' : 'Unavailable'}</span>
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
