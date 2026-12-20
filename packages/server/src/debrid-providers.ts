import {
  coerceNativeStreamMeta,
  DEBRID_PROVIDERS,
  formatSizeLabel,
  localMediaStreamType,
  matchesEpisodeName,
  parseStreamMetaTags,
  type DebridCloudItem,
  type DebridProvider,
  type StreamMetaTags,
  type StreamType
} from '@easyplay/core';
import { parseStreamMetaNative } from './native';
import { isBlockedUrlTarget } from './ssrf';

export const DEBRID_API_BASES: Readonly<Record<DebridProvider, string>> = Object.freeze({
  realdebrid: 'https://api.real-debrid.com/rest/1.0',
  torbox: 'https://api.torbox.app/v1/api',
  alldebrid: 'https://api.alldebrid.com/v4',
  premiumize: 'https://www.premiumize.me/api'
});

export const PROVIDERS: readonly DebridProvider[] = DEBRID_PROVIDERS.map((p) => p.id);
const PROVIDER_SET = new Set<string>(PROVIDERS);

const VIDEO_EXT_RE = /\.(?:mkv|mp4|m4v|webm|ts|m2ts|avi|mov|wmv|flv|mpg|mpeg|m3u8|mpd)$/i;
const NON_VIDEO_EXT_RE =
  /\.(?:srt|vtt|ass|ssa|sub|idx|nfo|txt|md|jpg|jpeg|png|gif|webp|bmp|svg|pdf|zip|rar|7z|tar|gz|sfv|exe|dll|url|html|htm|xml|json|log|cue|flac|mp3|wav|aac|ogg)$/i;
export const SAMPLE_RE = /(?:^|[\s._/-])sample(?:[\s._/-]|$)/i;

export interface DebridAccountTestResult {
  ok: boolean;
  provider: DebridProvider;
  username?: string;
  premium?: boolean;
  expiresAt?: string;
  error?: string;
}

export interface DebridUnrestrictResult {
  url: string;
  filename?: string;
  sizeBytes?: number;
  streamType: StreamType;
}

export interface DebridInfoHashResolveOptions {
  fileIdx?: number;
  filename?: string;
  season?: number;
  episode?: number;
  sources?: string[];
  allowLoopback?: boolean;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface DebridInfoHashResolveResult extends DebridUnrestrictResult {
  provider: DebridProvider;
  cached: true;
}

export interface DebridDriverCtx {
  requestJson: (
    url: string,
    opts?: {
      method?: 'GET' | 'POST' | 'DELETE';
      headers?: Record<string, string>;
      body?: string;
      allowLoopback?: boolean;
      signal?: AbortSignal;
      timeoutMs?: number;
    }
  ) => Promise<{ status: number; data: unknown }>;
  unrestrictUrl: (
    provider: DebridProvider,
    link: string,
    opts?: { allowLoopback?: boolean; signal?: AbortSignal; timeoutMs?: number }
  ) => Promise<DebridUnrestrictResult>;
}

export interface TorrentFileCandidate {
  idx: number;
  id: string;
  name: string;
  size: number;
  link?: string;
}

export function isProvider(value: unknown): value is DebridProvider {
  return typeof value === 'string' && PROVIDER_SET.has(value);
}

export function redactSecret(text: string, secret?: string): string {
  if (!text) return '';
  let out = text;
  if (secret && secret.length > 0) {
    out = out.split(secret).join('[redacted]');
    const encoded = encodeURIComponent(secret);
    if (encoded !== secret) out = out.split(encoded).join('[redacted]');
  }
  return out;
}

export function parseHttpUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.hostname) {
      return parsed.toString();
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export function assertHttpUrl(raw: unknown, provider: DebridProvider, allowLoopback = false): string {
  const valid = parseHttpUrl(raw);
  if (!valid) throw new Error(`Debrid provider ${provider} returned an invalid non-HTTP stream URL`);
  const blocked = isBlockedUrlTarget(valid, { allowLoopback });
  if (blocked) throw new Error(`Debrid provider ${provider} returned a blocked stream URL (${blocked})`);
  return valid;
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

export function safeJsonParse(buf: Buffer): unknown {
  if (!buf.length) return null;
  try { return JSON.parse(buf.toString('utf8')); } catch { return null; }
}

export function toPositiveNumber(value: unknown): number | undefined {
  const n = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  return Number.isFinite(n) && n > 0 ? Math.round(n) : undefined;
}

export function toIsoDate(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : trimmed;
  }
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return new Date(value < 1e12 ? value * 1000 : value).toISOString();
  }
  return undefined;
}

export function basenameOf(raw: string): string {
  const cleaned = raw.replace(/\\/g, '/').replace(/\/+$/, '');
  const idx = cleaned.lastIndexOf('/');
  return idx >= 0 ? cleaned.slice(idx + 1) : cleaned;
}

export function filenameFromUrl(url: string): string | undefined {
  try {
    const base = basenameOf(new URL(url).pathname);
    if (!base) return undefined;
    try { return decodeURIComponent(base); } catch { return base; }
  } catch {
    return undefined;
  }
}

export function isVideoFile(name: string, mimeType?: string): boolean {
  const trimmed = name.trim();
  if (!trimmed) return false;
  if (typeof mimeType === 'string' && mimeType.toLowerCase().startsWith('video/')) return true;
  if (VIDEO_EXT_RE.test(trimmed)) return true;
  if (NON_VIDEO_EXT_RE.test(trimmed)) return false;
  if (typeof mimeType === 'string' && mimeType.trim()) {
    const low = mimeType.toLowerCase();
    if (low.startsWith('text/') || low.startsWith('image/') || low.startsWith('audio/')) return false;
  }
  return true;
}

function parseCloudMeta(name: string, streamUrl?: string): StreamMetaTags {
  const nm = parseStreamMetaNative(name, '', streamUrl);
  return nm ? coerceNativeStreamMeta(nm) : parseStreamMetaTags(name);
}

function enrichCloudItem(base: Omit<DebridCloudItem, 'streamType' | 'meta'>): DebridCloudItem {
  const targetForType = base.name || (base.streamUrl ? filenameFromUrl(base.streamUrl) ?? '' : '');
  const streamType = localMediaStreamType(targetForType);
  const meta: StreamMetaTags = { ...parseCloudMeta(base.name, base.streamUrl) };
  if (base.sizeBytes && base.sizeBytes > 0) {
    if (!meta.sizeBytes) meta.sizeBytes = base.sizeBytes;
    if (!meta.sizeLabel) meta.sizeLabel = formatSizeLabel(base.sizeBytes);
  }
  if (base.status === 'ready') meta.cached = true;
  return { ...base, streamType, meta };
}

function buildUnrestrictResult(
  provider: DebridProvider,
  rawUrl: unknown,
  filename: string | undefined,
  sizeBytes: number | undefined,
  allowLoopback: boolean
): DebridUnrestrictResult {
  const url = assertHttpUrl(rawUrl, provider, allowLoopback);
  const finalName = filename || filenameFromUrl(url);
  return {
    url,
    ...(finalName ? { filename: finalName } : {}),
    ...(sizeBytes ? { sizeBytes } : {}),
    streamType: localMediaStreamType(finalName || '')
  };
}

function statusRank(status: DebridCloudItem['status']): number {
  return status === 'ready' ? 0 : status === 'downloading' ? 1 : 2;
}

function addedAtMs(addedAt?: string): number {
  if (!addedAt) return 0;
  const ms = Date.parse(addedAt);
  return Number.isFinite(ms) ? ms : 0;
}

export function sortCloudItems(items: DebridCloudItem[]): DebridCloudItem[] {
  return [...items].sort((a, b) => {
    const sr = statusRank(a.status) - statusRank(b.status);
    if (sr !== 0) return sr;
    const tr = addedAtMs(b.addedAt) - addedAtMs(a.addedAt);
    if (tr !== 0) return tr;
    const sz = (b.sizeBytes ?? 0) - (a.sizeBytes ?? 0);
    if (sz !== 0) return sz;
    return a.name.localeCompare(b.name);
  });
}

export function cloneCloudItems(items: DebridCloudItem[]): DebridCloudItem[] {
  return items.map((item) => ({
    ...item,
    ...(item.meta ? { meta: { ...item.meta, ...(item.meta.languages ? { languages: [...item.meta.languages] } : {}) } } : {})
  }));
}

function parseTorBoxLink(link: string): { torrentId?: string; fileId?: string; rawUrl?: string } {
  const trimmed = link.trim();
  const prefixed = /^torbox:([^:\s]+)(?::([^:\s]+))?$/i.exec(trimmed);
  if (prefixed) return { torrentId: prefixed[1], ...(prefixed[2] ? { fileId: prefixed[2] } : {}) };
  const colonPair = /^(\d+)(?::(\d+))?$/.exec(trimmed);
  if (colonPair) return { torrentId: colonPair[1], ...(colonPair[2] ? { fileId: colonPair[2] } : {}) };
  if (trimmed.includes('torrent_id=')) {
    try {
      const qs = trimmed.includes('?') ? trimmed.slice(trimmed.indexOf('?') + 1) : trimmed;
      const params = new URLSearchParams(qs);
      const torrentId = params.get('torrent_id')?.trim() || undefined;
      const fileId = params.get('file_id')?.trim() || undefined;
      if (torrentId) return { torrentId, ...(fileId ? { fileId } : {}) };
    } catch { /* fall through */ }
  }
  return { rawUrl: trimmed };
}

export function buildMagnetUri(infoHash: string, sources?: string[]): string {
  const trackers: string[] = [];
  if (Array.isArray(sources)) {
    for (const s of sources) {
      if (typeof s !== 'string') continue;
      const tr = s.startsWith('tracker:') ? s.slice(8).trim() : /^(?:udp|https?):\/\//i.test(s.trim()) ? s.trim() : '';
      if (tr && tr.length <= 200) trackers.push(`tr=${encodeURIComponent(tr)}`);
      if (trackers.length >= 6) break;
    }
  }
  return `magnet:?xt=urn:btih:${infoHash.toLowerCase()}${trackers.length ? `&${trackers.join('&')}` : ''}`;
}

function pickTorrentFile(files: TorrentFileCandidate[], opts?: DebridInfoHashResolveOptions): TorrentFileCandidate | undefined {
  if (!files.length) return undefined;
  if (typeof opts?.fileIdx === 'number' && Number.isInteger(opts.fileIdx) && opts.fileIdx >= 0) {
    const byIdx = files.find((f) => f.idx === opts.fileIdx) ?? files[opts.fileIdx];
    if (byIdx && isVideoFile(byIdx.name) && !SAMPLE_RE.test(byIdx.name)) return byIdx;
  }
  const videos = files.filter((f) => isVideoFile(f.name) && !SAMPLE_RE.test(f.name));
  const pool = videos.length ? videos : files;
  if (opts?.filename) {
    const targetBase = basenameOf(opts.filename).toLowerCase();
    const hit = pool.find((f) => basenameOf(f.name).toLowerCase() === targetBase);
    if (hit) return hit;
  }
  if (opts?.season != null && opts.season >= 0 && opts?.episode != null && opts.episode >= 0) {
    const epHit = pool.find((f) => matchesEpisodeName(f.name, opts.season, opts.episode));
    if (epHit) return epHit;
    // Never silently return Episode 1 (largest file) when a specific TV episode was requested on a multi-file pack
    if (pool.length > 1) return undefined;
  }
  let best = pool[0];
  for (let i = 1; i < pool.length; i++) {
    if (pool[i].size > best.size) best = pool[i];
  }
  return best;
}

export async function testProviderAccount(
  ctx: DebridDriverCtx,
  provider: DebridProvider,
  base: string,
  key: string
): Promise<DebridAccountTestResult> {
  if (provider === 'realdebrid') {
    const { status, data } = await ctx.requestJson(`${base}/user`, { headers: { authorization: `Bearer ${key}` } });
    const rec = asRecord(data);
    if (status >= 400 || !rec) {
      return { ok: false, provider, error: redactSecret(typeof rec?.error === 'string' ? rec.error : `Real-Debrid returned HTTP ${status}`, key) };
    }
    const username = typeof rec.username === 'string' && rec.username.trim() ? rec.username.trim() : undefined;
    const premium = rec.type === 'premium' || rec.premium === true || (typeof rec.premium === 'number' && rec.premium > 0);
    const expiresAt = toIsoDate(rec.expiration);
    return { ok: true, provider, ...(username ? { username } : {}), premium, ...(expiresAt ? { expiresAt } : {}) };
  }

  if (provider === 'torbox') {
    const { status, data } = await ctx.requestJson(`${base}/user/me`, { headers: { authorization: `Bearer ${key}` } });
    const rec = asRecord(data);
    if (status >= 400 || !rec || rec.success === false) {
      const msg = (typeof rec?.detail === 'string' && rec.detail) || (typeof rec?.error === 'string' && rec.error) || `TorBox returned HTTP ${status}`;
      return { ok: false, provider, error: redactSecret(msg, key) };
    }
    const user = asRecord(rec.data) ?? rec;
    const username = (typeof user.email === 'string' && user.email.trim()) || (typeof user.username === 'string' && user.username.trim()) || undefined;
    const premium = Boolean(user.is_subscribed || user.premium || (typeof user.plan === 'number' && user.plan > 0));
    const expiresAt = toIsoDate(user.premium_expires_at ?? user.expiration);
    return { ok: true, provider, ...(username ? { username } : {}), premium, ...(expiresAt ? { expiresAt } : {}) };
  }

  if (provider === 'alldebrid') {
    const { status, data } = await ctx.requestJson(`${base}/user?agent=EasyPlay`, { headers: { authorization: `Bearer ${key}` } });
    const rec = asRecord(data);
    const errObj = asRecord(rec?.error);
    if (status >= 400 || !rec || rec.status === 'error' || (rec.status !== undefined && rec.status !== 'success')) {
      const msg = (typeof errObj?.message === 'string' && errObj.message) || (typeof errObj?.code === 'string' && errObj.code) || `AllDebrid returned HTTP ${status}`;
      return { ok: false, provider, error: redactSecret(msg, key) };
    }
    const payload = asRecord(rec.data);
    const user = asRecord(payload?.user) ?? payload ?? rec;
    const username = (typeof user.username === 'string' && user.username.trim()) || (typeof user.email === 'string' && user.email.trim()) || undefined;
    const expiresAt = toIsoDate(user.premiumUntil ?? user.expiration);
    return { ok: true, provider, ...(username ? { username } : {}), premium: Boolean(user.isPremium ?? user.premium), ...(expiresAt ? { expiresAt } : {}) };
  }

  const { status, data } = await ctx.requestJson(`${base}/account/info?apikey=${encodeURIComponent(key)}`);
  const rec = asRecord(data);
  if (status >= 400 || !rec || rec.status === 'error' || (rec.status !== undefined && rec.status !== 'success')) {
    return { ok: false, provider, error: redactSecret((typeof rec?.message === 'string' && rec.message) || `Premiumize returned HTTP ${status}`, key) };
  }
  const customerId = rec.customer_id !== undefined && rec.customer_id !== null ? String(rec.customer_id).trim() : '';
  const username = customerId || (typeof rec.username === 'string' && rec.username.trim()) || undefined;
  const expiresAt = toIsoDate(rec.premium_until ?? rec.expiration);
  const premUntilMs = expiresAt ? Date.parse(expiresAt) : NaN;
  const premium = Number.isFinite(premUntilMs) ? premUntilMs > Date.now() : Boolean(rec.premium);
  return { ok: true, provider, ...(username ? { username } : {}), premium, ...(expiresAt ? { expiresAt } : {}) };
}

export async function fetchProviderCloud(
  ctx: DebridDriverCtx,
  provider: DebridProvider,
  base: string,
  key: string
): Promise<DebridCloudItem[]> {
  if (provider === 'realdebrid') {
    const headers = { authorization: `Bearer ${key}` };
    const [dlRes, torRes] = await Promise.allSettled([
      ctx.requestJson(`${base}/downloads?limit=100`, { headers }),
      ctx.requestJson(`${base}/torrents?limit=100`, { headers })
    ]);
    const items: DebridCloudItem[] = [];
    const seenLinks = new Set<string>();
    let anySuccess = false;
    if (dlRes.status === 'fulfilled' && dlRes.value.status < 400 && Array.isArray(dlRes.value.data)) {
      anySuccess = true;
      for (const raw of dlRes.value.data) {
        const rec = asRecord(raw);
        if (!rec) continue;
        const name = String(rec.filename ?? rec.name ?? '').trim();
        if (!name || !isVideoFile(name, typeof rec.mimeType === 'string' ? rec.mimeType : undefined)) continue;
        const streamUrl = parseHttpUrl(rec.download);
        const link = typeof rec.link === 'string' && rec.link.trim() ? rec.link.trim() : streamUrl;
        if (link) seenLinks.add(link);
        items.push(enrichCloudItem({
          id: `rd:dl:${String(rec.id ?? items.length)}`,
          provider: 'realdebrid',
          name,
          sizeBytes: toPositiveNumber(rec.filesize ?? rec.bytes ?? rec.size),
          status: 'ready',
          ...(streamUrl ? { streamUrl } : {}),
          ...(link ? { link } : {}),
          addedAt: toIsoDate(rec.generated ?? rec.added)
        }));
      }
    }
    if (torRes.status === 'fulfilled' && torRes.value.status < 400 && Array.isArray(torRes.value.data)) {
      anySuccess = true;
      for (const raw of torRes.value.data) {
        const rec = asRecord(raw);
        if (!rec) continue;
        const name = String(rec.filename ?? rec.name ?? '').trim();
        if (!name) continue;
        const rawStatus = String(rec.status ?? '').toLowerCase();
        const status: DebridCloudItem['status'] =
          rawStatus === 'downloaded' ? 'ready' : rawStatus === 'magnet_error' || rawStatus === 'error' || rawStatus === 'virus' || rawStatus === 'dead' ? 'error' : 'downloading';
        const links = Array.isArray(rec.links) ? rec.links.filter((l): l is string => typeof l === 'string' && Boolean(parseHttpUrl(l))) : [];
        if (links.length === 0) {
          items.push(enrichCloudItem({
            id: `rd:tor:${String(rec.id ?? items.length)}`,
            provider: 'realdebrid',
            name,
            sizeBytes: toPositiveNumber(rec.bytes ?? rec.filesize ?? rec.size),
            status,
            addedAt: toIsoDate(rec.ended ?? rec.added)
          }));
        } else {
          for (let li = 0; li < links.length; li++) {
            const l = links[li];
            if (seenLinks.has(l)) continue;
            seenLinks.add(l);
            const label = links.length > 1 ? `${name} [part ${li + 1}/${links.length}]` : name;
            items.push(enrichCloudItem({
              id: links.length > 1 ? `rd:tor:${String(rec.id ?? items.length)}:${li}` : `rd:tor:${String(rec.id ?? items.length)}`,
              provider: 'realdebrid',
              name: label,
              sizeBytes: toPositiveNumber(rec.bytes ?? rec.filesize ?? rec.size),
              status,
              link: l,
              addedAt: toIsoDate(rec.ended ?? rec.added)
            }));
          }
        }
      }
    }
    if (!anySuccess) throw new Error('Real-Debrid cloud endpoints failed');
    return items;
  }

  if (provider === 'torbox') {
    const { status, data } = await ctx.requestJson(`${base}/torrents/mylist`, { headers: { authorization: `Bearer ${key}` } });
    const rec = asRecord(data);
    if (status >= 400 || !rec || rec.success === false) throw new Error(`TorBox mylist failed (HTTP ${status})`);
    const items: DebridCloudItem[] = [];
    for (const raw of Array.isArray(rec.data) ? rec.data : []) {
      const tor = asRecord(raw);
      if (!tor) continue;
      const torId = tor.id !== undefined && tor.id !== null ? String(tor.id) : '';
      const torName = String(tor.name ?? '').trim();
      if (!torId && !torName) continue;
      const rawState = String(tor.download_state ?? tor.state ?? '').toLowerCase();
      const isReady =
        tor.download_finished === true || tor.download_present === true || tor.cached === true ||
        /^(?:cached|completed|seeding|uploading|ready|downloaded)$/.test(rawState);
      const isError = rawState.includes('error') || rawState.includes('fail') || rawState === 'dead';
      const itemStatus: DebridCloudItem['status'] = isReady ? 'ready' : isError ? 'error' : 'downloading';
      const addedAt = toIsoDate(tor.updated_at ?? tor.created_at);
      const videoFiles = (Array.isArray(tor.files) ? tor.files : [])
        .map(asRecord)
        .filter((f): f is Record<string, unknown> => {
          if (!f) return false;
          const fname = String(f.short_name ?? f.name ?? '').trim();
          return Boolean(fname) && isVideoFile(fname, typeof f.mimetype === 'string' ? f.mimetype : undefined) && !SAMPLE_RE.test(fname);
        });
      if (videoFiles.length > 0) {
        for (const f of videoFiles) {
          const rawShort = String(f.short_name ?? f.name ?? torName).trim();
          const base = basenameOf(rawShort) || torName;
          // Retain parent season-pack folder tokens (2160p/DV/HDR/S02) when inner filename drops them
          const fname = torName && !base.toLowerCase().includes(torName.toLowerCase().slice(0, 12)) ? `${torName} / ${base}` : base;
          const fid = f.id !== undefined && f.id !== null ? String(f.id) : '0';
          const streamUrl = parseHttpUrl(f.download_url ?? f.url);
          items.push(enrichCloudItem({
            id: `tb:${torId}:${fid}`, provider: 'torbox', name: fname,
            sizeBytes: toPositiveNumber(f.size ?? tor.size), status: itemStatus,
            ...(streamUrl ? { streamUrl } : {}), link: `torbox:${torId}:${fid}`, addedAt
          }));
        }
      } else if (torName) {
        const streamUrl = parseHttpUrl(tor.download_url ?? tor.url);
        items.push(enrichCloudItem({
          id: `tb:${torId || items.length}`, provider: 'torbox', name: torName,
          sizeBytes: toPositiveNumber(tor.size), status: itemStatus,
          ...(streamUrl ? { streamUrl } : {}), ...(torId ? { link: `torbox:${torId}` } : {}), addedAt
        }));
      }
    }
    return items;
  }

  if (provider === 'alldebrid') {
    const { status, data } = await ctx.requestJson(`${base}/magnet/status?agent=EasyPlay`, { headers: { authorization: `Bearer ${key}` } });
    const rec = asRecord(data);
    if (status >= 400 || !rec || rec.status === 'error') throw new Error(`AllDebrid magnet/status failed (HTTP ${status})`);
    const rawMagnets = asRecord(rec.data)?.magnets;
    let magnets: unknown[] = [];
    if (Array.isArray(rawMagnets)) magnets = rawMagnets;
    else if (asRecord(rawMagnets)) {
      const mRec = rawMagnets as Record<string, unknown>;
      magnets = typeof mRec.id !== 'undefined' ? [mRec] : Object.values(mRec);
    }
    const items: DebridCloudItem[] = [];
    for (const raw of magnets) {
      const mag = asRecord(raw);
      if (!mag) continue;
      const magId = String(mag.id ?? items.length);
      const magName = String(mag.filename ?? mag.name ?? '').trim();
      const statusCode = typeof mag.statusCode === 'number' ? mag.statusCode : -1;
      const statusStr = String(mag.status ?? '').toLowerCase();
      const itemStatus: DebridCloudItem['status'] =
        statusCode === 4 || statusStr === 'ready' ? 'ready' : statusCode >= 5 || /error|expired|failed|deleted/.test(statusStr) ? 'error' : 'downloading';
      const addedAt = toIsoDate(mag.completionDate ?? mag.uploadDate);
      const linkEntries: Array<{ link: string; name: string; sizeBytes?: number }> = [];
      for (const l of Array.isArray(mag.links) ? mag.links : []) {
        if (typeof l === 'string') {
          const valid = parseHttpUrl(l);
          if (valid && magName) linkEntries.push({ link: valid, name: magName, sizeBytes: toPositiveNumber(mag.size) });
        } else {
          const lr = asRecord(l);
          if (!lr) continue;
          const valid = parseHttpUrl(lr.link ?? lr.url);
          const base = basenameOf(String(lr.filename ?? lr.name ?? magName).trim()) || magName;
          const fname = magName && !base.toLowerCase().includes(magName.toLowerCase().slice(0, 12)) ? `${magName} / ${base}` : base;
          if (!valid || !fname || !isVideoFile(fname) || SAMPLE_RE.test(fname)) continue;
          linkEntries.push({ link: valid, name: fname, sizeBytes: toPositiveNumber(lr.size ?? mag.size) });
        }
      }
      if (linkEntries.length > 0) {
        linkEntries.forEach((entry, idx) => items.push(enrichCloudItem({
          id: `ad:${magId}:${idx}`, provider: 'alldebrid', name: entry.name, sizeBytes: entry.sizeBytes,
          status: itemStatus, link: entry.link, addedAt
        })));
      } else if (magName) {
        items.push(enrichCloudItem({
          id: `ad:${magId}`, provider: 'alldebrid', name: magName,
          sizeBytes: toPositiveNumber(mag.size), status: itemStatus, addedAt
        }));
      }
    }
    return items;
  }

  const { status, data } = await ctx.requestJson(`${base}/item/listall?apikey=${encodeURIComponent(key)}`);
  const rec = asRecord(data);
  if (status >= 400 || !rec || rec.status === 'error') throw new Error(`Premiumize item/listall failed (HTTP ${status})`);
  const rawFiles = Array.isArray(rec.files) ? rec.files : Array.isArray(rec.content) ? rec.content : [];
  const items: DebridCloudItem[] = [];
  for (const raw of rawFiles) {
    const f = asRecord(raw);
    if (!f) continue;
    const fullPath = String(f.name ?? f.path ?? '').trim();
    const base = basenameOf(fullPath);
    if (!base || !isVideoFile(base, typeof f.mime_type === 'string' ? f.mime_type : undefined) || SAMPLE_RE.test(base)) continue;
    const parent = fullPath.includes('/') ? fullPath.slice(0, fullPath.lastIndexOf('/')).split('/').pop() || '' : '';
    const name = parent && !base.toLowerCase().includes(parent.toLowerCase().slice(0, 10)) ? `${parent} / ${base}` : base;
    const directUrl = parseHttpUrl(f.link) ?? parseHttpUrl(f.stream_link);
    const link = directUrl ?? (typeof f.id === 'string' ? f.id : undefined);
    items.push(enrichCloudItem({
      id: `pm:${String(f.id ?? items.length)}`, provider: 'premiumize', name,
      sizeBytes: toPositiveNumber(f.size), status: 'ready',
      ...(directUrl ? { streamUrl: directUrl } : {}), ...(link ? { link } : {}), addedAt: toIsoDate(f.created_at)
    }));
  }
  return items;
}

async function callPremiumizeDirectDl(
  ctx: DebridDriverCtx,
  base: string,
  key: string,
  src: string,
  pickOpts: DebridInfoHashResolveOptions | undefined,
  allowLoopback: boolean,
  throwOnError: boolean,
  reqOpts?: { signal?: AbortSignal; timeoutMs?: number }
): Promise<DebridUnrestrictResult | null> {
  const { status, data } = await ctx.requestJson(`${base}/transfer/directdl`, {
    ...reqOpts,
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ apikey: key, src }).toString()
  });
  const rec = asRecord(data);
  if (status >= 400 || !rec || rec.status === 'error') {
    if (throwOnError || status === 429 || status >= 500) {
      throw new Error(redactSecret((typeof rec?.message === 'string' && rec.message) || `Premiumize directdl failed (HTTP ${status})`, key));
    }
    return null;
  }
  let rawUrl: unknown = rec.location;
  let filename = typeof rec.filename === 'string' && rec.filename.trim() ? rec.filename.trim() : undefined;
  let sizeBytes = toPositiveNumber(rec.filesize ?? rec.size);
  if (!rawUrl && Array.isArray(rec.content) && rec.content.length > 0) {
    const candidates: TorrentFileCandidate[] = [];
    rec.content.forEach((c, idx) => {
      const cr = asRecord(c);
      const lnk = cr && (typeof cr.link === 'string' ? cr.link : typeof cr.stream_link === 'string' ? cr.stream_link : '');
      if (!cr || !lnk) return;
      candidates.push({ idx, id: String(idx), name: String(cr.path ?? cr.name ?? ''), size: toPositiveNumber(cr.size) ?? 0, link: lnk });
    });
    const chosen = pickTorrentFile(candidates, pickOpts);
    if (chosen?.link) {
      rawUrl = chosen.link;
      if (!filename && chosen.name) filename = basenameOf(chosen.name);
      if (!sizeBytes && chosen.size) sizeBytes = chosen.size;
    }
  }
  if (!rawUrl && !throwOnError) return null;
  return buildUnrestrictResult('premiumize', rawUrl, filename, sizeBytes, allowLoopback);
}

export async function unrestrictProviderUrl(
  ctx: DebridDriverCtx,
  provider: DebridProvider,
  key: string,
  base: string,
  trimmedLink: string,
  allowLoopback: boolean,
  reqOpts?: { signal?: AbortSignal; timeoutMs?: number }
): Promise<DebridUnrestrictResult> {
  if (provider === 'realdebrid') {
    const { status, data } = await ctx.requestJson(`${base}/unrestrict/link`, {
      ...reqOpts,
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ link: trimmedLink }).toString()
    });
    const rec = asRecord(data);
    if (status >= 400 || !rec) {
      throw new Error(redactSecret(typeof rec?.error === 'string' ? rec.error : `Real-Debrid unrestrict failed (HTTP ${status})`, key));
    }
    return buildUnrestrictResult(
      provider,
      rec.download ?? rec.url,
      typeof rec.filename === 'string' && rec.filename.trim() ? rec.filename.trim() : undefined,
      toPositiveNumber(rec.filesize ?? rec.size),
      allowLoopback
    );
  }

  if (provider === 'torbox') {
    const parsed = parseTorBoxLink(trimmedLink);
    const params = new URLSearchParams({ token: key });
    if (parsed.torrentId) {
      params.set('torrent_id', parsed.torrentId);
      if (parsed.fileId) params.set('file_id', parsed.fileId);
    } else if (parsed.rawUrl) params.set('link', parsed.rawUrl);
    const { status, data } = await ctx.requestJson(`${base}/torrents/requestdl?${params.toString()}`, {
      ...reqOpts,
      headers: { authorization: `Bearer ${key}` }
    });
    const rec = asRecord(data);
    if (status >= 400 || !rec || rec.success === false) {
      const msg = (typeof rec?.detail === 'string' && rec.detail) || (typeof rec?.error === 'string' && rec.error) || `TorBox requestdl failed (HTTP ${status})`;
      throw new Error(redactSecret(msg, key));
    }
    const rawData = rec.data;
    const dataObj = asRecord(rawData);
    const rawUrl = typeof rawData === 'string' ? rawData : (dataObj?.url ?? dataObj?.link ?? dataObj?.download);
    const fname = (typeof dataObj?.filename === 'string' && dataObj.filename.trim()) || (typeof dataObj?.name === 'string' && dataObj.name.trim()) || undefined;
    return buildUnrestrictResult(provider, rawUrl, fname, toPositiveNumber(dataObj?.size ?? dataObj?.filesize), allowLoopback);
  }

  if (provider === 'alldebrid') {
    const qs = new URLSearchParams({ agent: 'EasyPlay', link: trimmedLink }).toString();
    const { status, data } = await ctx.requestJson(`${base}/link/unlock?${qs}`, {
      ...reqOpts,
      headers: { authorization: `Bearer ${key}` }
    });
    const rec = asRecord(data);
    const errObj = asRecord(rec?.error);
    if (status >= 400 || !rec || rec.status === 'error') {
      const msg = (typeof errObj?.message === 'string' && errObj.message) || (typeof errObj?.code === 'string' && errObj.code) || `AllDebrid link unlock failed (HTTP ${status})`;
      throw new Error(redactSecret(msg, key));
    }
    const payload = asRecord(rec.data) ?? rec;
    return buildUnrestrictResult(
      provider,
      payload.link ?? payload.url ?? payload.download,
      typeof payload.filename === 'string' && payload.filename.trim() ? payload.filename.trim() : undefined,
      toPositiveNumber(payload.filesize ?? payload.size),
      allowLoopback
    );
  }

  return (await callPremiumizeDirectDl(ctx, base, key, trimmedLink, undefined, allowLoopback, true, reqOpts))!;
}

export async function resolveInfoHashOnProvider(
  ctx: DebridDriverCtx,
  provider: DebridProvider,
  key: string,
  base: string,
  hash: string,
  magnet: string,
  opts: DebridInfoHashResolveOptions | undefined,
  allowLoopback: boolean
): Promise<DebridInfoHashResolveResult | null> {
  const reqOpts = { signal: opts?.signal, timeoutMs: opts?.timeoutMs };

  if (provider === 'realdebrid') {
    const headers = { authorization: `Bearer ${key}` };
    const addRes = await ctx.requestJson(`${base}/torrents/addMagnet`, {
      ...reqOpts,
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ magnet }).toString()
    });
    if (addRes.status === 429 || addRes.status >= 500) {
      throw new Error(`Real-Debrid addMagnet failed (HTTP ${addRes.status})`);
    }
    const addRec = asRecord(addRes.data);
    const tid = addRes.status < 400 && addRec?.id != null ? String(addRec.id) : '';
    if (!tid) return null;

    const cleanupRd = async (): Promise<void> => {
      try {
        await ctx.requestJson(`${base}/torrents/delete/${encodeURIComponent(tid)}`, { method: 'DELETE', headers, timeoutMs: 4000 });
      } catch { /* ignore cleanup failures */ }
    };
    const fetchInfo = async (): Promise<Record<string, unknown> | null> => {
      const r = await ctx.requestJson(`${base}/torrents/info/${encodeURIComponent(tid)}`, { ...reqOpts, headers });
      if (r.status === 429 || r.status >= 500) throw new Error(`Real-Debrid info failed (HTTP ${r.status})`);
      return r.status < 400 ? asRecord(r.data) : null;
    };

    try {
      let info = await fetchInfo();
      if (!info) { void cleanupRd(); return null; }

      const candidates: TorrentFileCandidate[] = [];
      const selectedIds: string[] = [];
      (Array.isArray(info.files) ? info.files : []).forEach((rf, idx) => {
        const rec = asRecord(rf);
        if (rec && rec.id != null) {
          const fid = String(rec.id);
          candidates.push({ idx, id: fid, name: String(rec.path ?? rec.name ?? ''), size: toPositiveNumber(rec.bytes ?? rec.size) ?? 0 });
          if (Number(rec.selected) === 1) selectedIds.push(fid);
        }
      });
      const chosen = pickTorrentFile(candidates, opts);
      if (opts?.season != null && opts?.episode != null && candidates.length > 1 && !chosen) {
        void cleanupRd();
        return null;
      }
      const statusStr = String(info.status ?? '').toLowerCase();
      if (statusStr === 'waiting_files_selection' || !Array.isArray(info.links) || !info.links.length) {
        const selRes = await ctx.requestJson(`${base}/torrents/selectFiles/${encodeURIComponent(tid)}`, {
          ...reqOpts,
          method: 'POST',
          headers: { ...headers, 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ files: chosen ? chosen.id : 'all' }).toString()
        });
        if (selRes.status === 429 || selRes.status >= 500) throw new Error(`Real-Debrid selectFiles failed (HTTP ${selRes.status})`);
        info = await fetchInfo();
      }
      const links = Array.isArray(info?.links) ? info!.links.filter((l): l is string => typeof l === 'string' && l.length > 0) : [];
      const ready = String(info?.status ?? '').toLowerCase() === 'downloaded' && links.length > 0;
      if (!ready) { void cleanupRd(); return null; }
      let pickLink = links[0];
      if (links.length > 1 && chosen) {
        const selIdx = selectedIds.indexOf(chosen.id);
        if (selIdx >= 0 && selIdx < links.length) pickLink = links[selIdx];
      }
      const direct = await ctx.unrestrictUrl('realdebrid', pickLink, { allowLoopback, ...reqOpts });
      return { ...direct, provider: 'realdebrid', cached: true };
    } catch (err) {
      void cleanupRd();
      throw err;
    }
  }

  if (provider === 'torbox') {
    const headers = { authorization: `Bearer ${key}` };
    const chk = await ctx.requestJson(`${base}/torrents/checkcached?hash=${encodeURIComponent(hash)}&format=object`, { ...reqOpts, headers });
    if (chk.status === 429 || chk.status >= 500) throw new Error(`TorBox checkcached failed (HTTP ${chk.status})`);
    const chkRec = asRecord(chk.data);
    const chkData = chkRec?.data;
    const isCached = chk.status < 400 && chkRec?.success !== false && Boolean(
      (Array.isArray(chkData) && chkData.length > 0) ||
      (chkData && typeof chkData === 'object' && Object.values(chkData as Record<string, unknown>).some(Boolean))
    );
    if (!isCached) return null;

    const createRes = await ctx.requestJson(`${base}/torrents/createtorrent`, {
      ...reqOpts,
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ magnet, allow_zip: 'false' }).toString()
    });
    if (createRes.status === 429 || createRes.status >= 500) throw new Error(`TorBox createtorrent failed (HTTP ${createRes.status})`);
    const createRec = asRecord(createRes.data);
    const createData = asRecord(createRec?.data);
    const tid = createData?.torrent_id != null ? String(createData.torrent_id) : '';
    if (createRes.status >= 400 || createRec?.success === false || !tid) return null;

    let rawFiles = Array.isArray(createData?.files) ? createData!.files : [];
    if (!rawFiles.length) {
      const listRes = await ctx.requestJson(`${base}/torrents/mylist?id=${encodeURIComponent(tid)}&bypass_cache=true`, { ...reqOpts, headers });
      if (listRes.status === 429 || listRes.status >= 500) throw new Error(`TorBox mylist failed (HTTP ${listRes.status})`);
      const listData = asRecord(listRes.data)?.data;
      const entry = Array.isArray(listData) ? asRecord(listData.find((x) => String(asRecord(x)?.id ?? '') === tid) ?? listData[0]) : asRecord(listData);
      if (entry && Array.isArray(entry.files)) rawFiles = entry.files;
    }
    const candidates: TorrentFileCandidate[] = [];
    rawFiles.forEach((rf, idx) => {
      const rec = asRecord(rf);
      if (rec && rec.id != null) candidates.push({ idx, id: String(rec.id), name: String(rec.short_name ?? rec.name ?? ''), size: toPositiveNumber(rec.size) ?? 0 });
    });
    const chosen = pickTorrentFile(candidates, opts);
    const direct = await ctx.unrestrictUrl('torbox', chosen ? `torbox:${tid}:${chosen.id}` : `torbox:${tid}`, { allowLoopback, ...reqOpts });
    return { ...direct, provider: 'torbox', cached: true };
  }

  if (provider === 'alldebrid') {
    const headers = { authorization: `Bearer ${key}` };
    const upRes = await ctx.requestJson(`${base}/magnet/upload?${new URLSearchParams({ agent: 'EasyPlay', 'magnets[]': magnet }).toString()}`, { ...reqOpts, headers });
    if (upRes.status === 429 || upRes.status >= 500) throw new Error(`AllDebrid magnet/upload failed (HTTP ${upRes.status})`);
    const first = asRecord((Array.isArray(asRecord(asRecord(upRes.data)?.data)?.magnets) ? asRecord(asRecord(upRes.data)?.data)!.magnets as unknown[] : [])[0]);
    const mid = first?.id != null ? String(first.id) : '';
    if (!mid) return null;
    if (first?.ready !== true) {
      void ctx.requestJson(`${base}/magnet/delete?${new URLSearchParams({ agent: 'EasyPlay', id: mid }).toString()}`, { headers, timeoutMs: 4000 }).catch(() => undefined);
      return null;
    }
    const stRes = await ctx.requestJson(`${base}/magnet/status?${new URLSearchParams({ agent: 'EasyPlay', id: mid }).toString()}`, { ...reqOpts, headers });
    if (stRes.status === 429 || stRes.status >= 500) throw new Error(`AllDebrid magnet/status failed (HTTP ${stRes.status})`);
    const stData = asRecord(asRecord(stRes.data)?.data);
    const mRec = Array.isArray(stData?.magnets) ? asRecord(stData!.magnets[0]) : asRecord(stData?.magnets);
    const candidates: TorrentFileCandidate[] = [];
    (Array.isArray(mRec?.links) ? mRec!.links : []).forEach((rl, idx) => {
      const rec = asRecord(rl);
      if (rec && typeof rec.link === 'string' && rec.link) {
        candidates.push({ idx, id: String(idx), name: String(rec.filename ?? rec.name ?? ''), size: toPositiveNumber(rec.size) ?? 0, link: rec.link });
      }
    });
    const chosen = pickTorrentFile(candidates, opts);
    if (!chosen?.link) return null;
    const direct = await ctx.unrestrictUrl('alldebrid', chosen.link, { allowLoopback, ...reqOpts });
    return { ...direct, provider: 'alldebrid', cached: true };
  }

  const pmOut = await callPremiumizeDirectDl(ctx, base, key, magnet, opts, allowLoopback, false, reqOpts);
  return pmOut ? { ...pmOut, provider: 'premiumize', cached: true } : null;
}
