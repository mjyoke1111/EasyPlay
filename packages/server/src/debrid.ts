import {
  APP_VERSION,
  localMediaStreamType,
  matchDebridCloudTitle,
  parseStreamMetaTags,
  sanitizeDebridSettings,
  type AppSettings,
  type DebridCloudItem,
  type DebridProvider,
  type SanitizedDebridAccount,
  type StreamMetaTags,
  type StreamType
} from '@easyplay/core';
import { getNativeAddon } from './native';
import { fetchBuffer, type Dispatcher } from './util';
import { isBlockedUrlTarget } from './ssrf';

export const DEBRID_API_BASES: Readonly<Record<DebridProvider, string>> = Object.freeze({
  realdebrid: 'https://api.real-debrid.com/rest/1.0',
  torbox: 'https://api.torbox.app/v1/api',
  alldebrid: 'https://api.alldebrid.com/v4',
  premiumize: 'https://www.premiumize.me/api'
});

const PROVIDERS: readonly DebridProvider[] = ['realdebrid', 'torbox', 'alldebrid', 'premiumize'];
const PROVIDER_SET = new Set<string>(PROVIDERS);
const CLOUD_CACHE_TTL_MS = 60_000;
const DEFAULT_TIMEOUT_MS = 12_000;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const USER_AGENT = `EasyPlay/${APP_VERSION}`;

const VIDEO_EXT_RE = /\.(?:mkv|mp4|m4v|webm|ts|m2ts|avi|mov|wmv|flv|mpg|mpeg|m3u8|mpd)$/i;
const NON_VIDEO_EXT_RE = /\.(?:srt|vtt|ass|ssa|sub|idx|nfo|txt|md|jpg|jpeg|png|gif|webp|bmp|svg|pdf|zip|rar|7z|tar|gz|sfv|exe|dll|url|html|htm|xml|json|log|cue|flac|mp3|wav|aac|ogg)$/i;
const SAMPLE_RE = /(?:^|[\s._/-])sample(?:[\s._/-]|$)/i;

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

export interface DebridServiceOptions {
  baseUrls?: Partial<Record<DebridProvider, string>>;
  timeoutMs?: number;
  dispatcher?: Dispatcher;
  allowLoopback?: boolean;
}

export interface DebridLogger {
  info: Function;
  warn: Function;
  error: Function;
}

interface CloudCacheEntry {
  items: DebridCloudItem[];
  at: number;
  key: string;
}

function isProvider(value: unknown): value is DebridProvider {
  return typeof value === 'string' && PROVIDER_SET.has(value);
}

function redactSecret(text: string, secret?: string): string {
  if (!text) return '';
  let out = text;
  if (secret && secret.length > 0) {
    out = out.split(secret).join('[redacted]');
    const encoded = encodeURIComponent(secret);
    if (encoded !== secret) out = out.split(encoded).join('[redacted]');
  }
  return out;
}

function parseHttpUrl(raw: unknown): string | undefined {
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

function assertHttpUrl(raw: unknown, provider: DebridProvider, allowLoopback = false): string {
  const valid = parseHttpUrl(raw);
  if (!valid) {
    throw new Error(`Debrid provider ${provider} returned an invalid non-HTTP stream URL`);
  }
  const blocked = isBlockedUrlTarget(valid, { allowLoopback });
  if (blocked) {
    throw new Error(`Debrid provider ${provider} returned a blocked stream URL (${blocked})`);
  }
  return valid;
}

function toPositiveNumber(value: unknown): number | undefined {
  const n = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  return Number.isFinite(n) && n > 0 ? Math.round(n) : undefined;
}

function toIsoDate(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : trimmed;
  }
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    const ms = value < 1e12 ? value * 1000 : value;
    return new Date(ms).toISOString();
  }
  return undefined;
}

function formatSizeLabel(bytes: number): string {
  const gb = bytes / (1024 * 1024 * 1024);
  if (gb >= 1) return `${gb % 1 === 0 ? gb.toFixed(0) : gb.toFixed(1)} GB`;
  const mb = bytes / (1024 * 1024);
  return `${mb % 1 === 0 ? mb.toFixed(0) : mb.toFixed(1)} MB`;
}

function basenameOf(raw: string): string {
  const cleaned = raw.replace(/\\/g, '/').replace(/\/+$/, '');
  const idx = cleaned.lastIndexOf('/');
  return idx >= 0 ? cleaned.slice(idx + 1) : cleaned;
}

function filenameFromUrl(url: string): string | undefined {
  try {
    const base = basenameOf(new URL(url).pathname);
    if (!base) return undefined;
    try {
      return decodeURIComponent(base);
    } catch {
      return base;
    }
  } catch {
    return undefined;
  }
}

function isVideoFile(name: string, mimeType?: string): boolean {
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
  const nativeFn = getNativeAddon()?.parseStreamMetaNative;
  if (nativeFn) {
    try {
      const nm = nativeFn(name, '', streamUrl);
      const tags: StreamMetaTags = {};
      if (nm.hdr === 'DV' || nm.hdr === 'HDR10+' || nm.hdr === 'HDR') tags.hdr = nm.hdr;
      if (nm.codec === 'HEVC' || nm.codec === 'AV1' || nm.codec === 'AVC') tags.codec = nm.codec;
      if (
        nm.audio === 'Atmos' || nm.audio === 'TrueHD' || nm.audio === 'DTS-HD' ||
        nm.audio === 'DTS' || nm.audio === 'EAC3' || nm.audio === 'AC3' || nm.audio === 'AAC'
      ) {
        tags.audio = nm.audio;
      }
      if (
        nm.source === 'REMUX' || nm.source === 'BluRay' || nm.source === 'WEB-DL' ||
        nm.source === 'WEBRip' || nm.source === 'HDTV'
      ) {
        tags.source = nm.source;
      }
      if (nm.sizeBytes && nm.sizeBytes > 0) {
        tags.sizeBytes = nm.sizeBytes;
        tags.sizeLabel = formatSizeLabel(nm.sizeBytes);
      }
      if (nm.cached) tags.cached = true;
      if (Array.isArray(nm.languages) && nm.languages.length) tags.languages = nm.languages.slice(0, 4);
      return tags;
    } catch { /* fall back to JS */ }
  }
  return parseStreamMetaTags(name);
}

function enrichCloudItem(base: Omit<DebridCloudItem, 'streamType' | 'meta'>): DebridCloudItem {
  const targetForType = base.name || (base.streamUrl ? filenameFromUrl(base.streamUrl) ?? '' : '');
  const streamType = localMediaStreamType(targetForType);
  const meta: StreamMetaTags = { ...parseCloudMeta(base.name, base.streamUrl) };
  if (base.sizeBytes && base.sizeBytes > 0) {
    if (!meta.sizeBytes) meta.sizeBytes = base.sizeBytes;
    if (!meta.sizeLabel) meta.sizeLabel = formatSizeLabel(base.sizeBytes);
  }
  if (base.status === 'ready') {
    meta.cached = true;
  }
  return {
    ...base,
    streamType,
    meta
  };
}

function statusRank(status: DebridCloudItem['status']): number {
  if (status === 'ready') return 0;
  if (status === 'downloading') return 1;
  return 2;
}

function addedAtMs(addedAt?: string): number {
  if (!addedAt) return 0;
  const ms = Date.parse(addedAt);
  return Number.isFinite(ms) ? ms : 0;
}

function sortCloudItems(items: DebridCloudItem[]): DebridCloudItem[] {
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

function cloneCloudItems(items: DebridCloudItem[]): DebridCloudItem[] {
  return items.map((item) => ({
    ...item,
    ...(item.meta ? { meta: { ...item.meta, ...(item.meta.languages ? { languages: [...item.meta.languages] } : {}) } } : {})
  }));
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function safeJsonParse(buf: Buffer): unknown {
  if (!buf.length) return null;
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch {
    return null;
  }
}

function parseTorBoxLink(link: string): { torrentId?: string; fileId?: string; rawUrl?: string } {
  const trimmed = link.trim();
  const prefixed = /^torbox:([^:\s]+)(?::([^:\s]+))?$/i.exec(trimmed);
  if (prefixed) {
    return { torrentId: prefixed[1], ...(prefixed[2] ? { fileId: prefixed[2] } : {}) };
  }
  const colonPair = /^(\d+)(?::(\d+))?$/.exec(trimmed);
  if (colonPair) {
    return { torrentId: colonPair[1], ...(colonPair[2] ? { fileId: colonPair[2] } : {}) };
  }
  if (trimmed.includes('torrent_id=')) {
    try {
      const qs = trimmed.includes('?') ? trimmed.slice(trimmed.indexOf('?') + 1) : trimmed;
      const params = new URLSearchParams(qs);
      const torrentId = params.get('torrent_id')?.trim() || undefined;
      const fileId = params.get('file_id')?.trim() || undefined;
      if (torrentId) return { torrentId, ...(fileId ? { fileId } : {}) };
    } catch {
      /* fall through */
    }
  }
  return { rawUrl: trimmed };
}

const INFOHASH_VALID_RE = /^(?:[a-f0-9]{40}|[a-z2-7]{32})$/i;

function buildMagnetUri(infoHash: string, sources?: string[]): string {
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

interface TorrentFileCandidate {
  idx: number;
  id: string;
  name: string;
  size: number;
  link?: string;
}

function pickTorrentFile(
  files: TorrentFileCandidate[],
  opts?: DebridInfoHashResolveOptions
): TorrentFileCandidate | undefined {
  if (!files.length) return undefined;
  // 1. Exact Stremio 0-based fileIdx when pointing to a video file
  if (typeof opts?.fileIdx === 'number' && Number.isInteger(opts.fileIdx) && opts.fileIdx >= 0) {
    const byIdx = files[opts.fileIdx];
    if (byIdx && isVideoFile(byIdx.name) && !SAMPLE_RE.test(byIdx.name)) return byIdx;
  }
  const videos = files.filter((f) => isVideoFile(f.name) && !SAMPLE_RE.test(f.name));
  const pool = videos.length ? videos : files;
  // 2. Exact basename filename match
  if (opts?.filename) {
    const targetBase = basenameOf(opts.filename).toLowerCase();
    const hit = pool.find((f) => basenameOf(f.name).toLowerCase() === targetBase);
    if (hit) return hit;
  }
  // 3. Season / Episode match for multi-episode season packs
  if (opts?.season && opts?.episode) {
    const s = String(opts.season).padStart(2, '0');
    const e = String(opts.episode).padStart(2, '0');
    const epRe = new RegExp(`(?:s0?${opts.season}[._\\s-]*e0?${opts.episode}|\\b${opts.season}x0?${opts.episode}|s${s}e${e})(?!\\d)`, 'i');
    const hit = pool.find((f) => epRe.test(f.name));
    if (hit) return hit;
  }
  // 4. Largest video file
  return [...pool].sort((a, b) => b.size - a.size)[0];
}

export class DebridService {
  private cloudCache = new Map<DebridProvider, CloudCacheEntry>();
  private cloudInflight = new Map<string, Promise<DebridCloudItem[]>>();
  private unrestrictCache = new Map<string, { at: number; result: DebridUnrestrictResult }>();
  private unrestrictInflight = new Map<string, Promise<DebridUnrestrictResult>>();
  private infoHashCache = new Map<string, { at: number; result: DebridInfoHashResolveResult | null }>();
  private infoHashInflight = new Map<string, Promise<DebridInfoHashResolveResult | null>>();
  private static readonly UNRESTRICT_CACHE_TTL_MS = 10 * 60_000;
  private static readonly UNRESTRICT_CACHE_MAX = 256;
  private static readonly INFOHASH_MISS_TTL_MS = 2 * 60_000;

  constructor(
    private getSettings: () => AppSettings,
    private log: DebridLogger,
    private opts?: DebridServiceOptions
  ) {}

  /** Fast O(1) check whether at least one Debrid provider is enabled with an API key. */
  hasEnabledProvider(): boolean {
    const providers: DebridProvider[] = ['realdebrid', 'torbox', 'alldebrid', 'premiumize'];
    return providers.some((p) => Boolean(this.getEnabledKey(p)));
  }

  /** Return sanitized per-provider Debrid status with masked keys; never leaks raw secrets. */
  status(): Record<DebridProvider, SanitizedDebridAccount> {
    return sanitizeDebridSettings(this.getSettings().debrid);
  }

  /** Clear the in-memory cloud, unrestrict, and infoHash caches (all providers or a specific provider). */
  invalidateCache(provider?: DebridProvider): void {
    if (provider && isProvider(provider)) {
      this.cloudCache.delete(provider);
      const prefix = `${provider}\0`;
      for (const k of this.unrestrictCache.keys()) {
        if (k.startsWith(prefix)) this.unrestrictCache.delete(k);
      }
      this.infoHashCache.clear();
      return;
    }
    this.cloudCache.clear();
    this.unrestrictCache.clear();
    this.infoHashCache.clear();
  }

  private baseUrlFor(provider: DebridProvider): string {
    if (!isProvider(provider)) {
      throw new Error(`Unsupported Debrid provider: ${String(provider)}`);
    }
    const override = this.opts?.baseUrls?.[provider];
    if (typeof override === 'string' && override.trim()) {
      const valid = parseHttpUrl(override);
      if (!valid) throw new Error(`Invalid base URL configured for ${provider}`);
      return valid.replace(/\/+$/, '');
    }
    return DEBRID_API_BASES[provider];
  }

  private timeoutMs(): number {
    const t = this.opts?.timeoutMs;
    return typeof t === 'number' && Number.isFinite(t) && t > 0 ? t : DEFAULT_TIMEOUT_MS;
  }

  private getEnabledKey(provider: DebridProvider): string | null {
    const cfg = this.getSettings().debrid?.[provider];
    if (!cfg || !cfg.enabled || typeof cfg.apiKey !== 'string') return null;
    const key = cfg.apiKey.trim();
    return key || null;
  }

  private async requestJson(
    url: string,
    opts: { method?: 'GET' | 'POST' | 'DELETE'; headers?: Record<string, string>; body?: string; allowLoopback?: boolean; signal?: AbortSignal; timeoutMs?: number } = {}
  ): Promise<{ status: number; data: unknown }> {
    const allowLoopback = Boolean(opts.allowLoopback ?? this.opts?.allowLoopback ?? (this.opts?.baseUrls && Object.keys(this.opts.baseUrls).length > 0));
    const res = await fetchBuffer(
      url,
      {
        method: opts.method ?? 'GET',
        headers: {
          accept: 'application/json',
          'user-agent': USER_AGENT,
          ...(opts.headers ?? {})
        },
        body: opts.body,
        timeoutMs: opts.timeoutMs ?? this.timeoutMs(),
        signal: opts.signal,
        dispatcher: this.opts?.dispatcher,
        allowLoopback
      },
      MAX_RESPONSE_BYTES
    );
    return { status: res.status, data: safeJsonParse(res.body) };
  }

  /** Verify Debrid credentials against the provider's lightweight user/account endpoint. */
  async testAccount(provider: DebridProvider, apiKey: string): Promise<DebridAccountTestResult> {
    if (!isProvider(provider)) {
      return { ok: false, provider, error: 'Unsupported Debrid provider' };
    }
    const key = typeof apiKey === 'string' ? apiKey.trim() : '';
    if (!key) {
      return { ok: false, provider, error: 'API key is required' };
    }

    try {
      const base = this.baseUrlFor(provider);

      if (provider === 'realdebrid') {
        const { status, data } = await this.requestJson(`${base}/user`, {
          headers: { authorization: `Bearer ${key}` }
        });
        const rec = asRecord(data);
        if (status >= 400 || !rec) {
          const msg = typeof rec?.error === 'string' ? rec.error : `Real-Debrid returned HTTP ${status}`;
          return { ok: false, provider, error: redactSecret(msg, key) };
        }
        const username = typeof rec.username === 'string' && rec.username.trim() ? rec.username.trim() : undefined;
        const premium =
          rec.type === 'premium' ||
          rec.premium === true ||
          (typeof rec.premium === 'number' && rec.premium > 0);
        const expiresAt = toIsoDate(rec.expiration);
        return {
          ok: true,
          provider,
          ...(username ? { username } : {}),
          premium,
          ...(expiresAt ? { expiresAt } : {})
        };
      }

      if (provider === 'torbox') {
        const { status, data } = await this.requestJson(`${base}/user/me`, {
          headers: { authorization: `Bearer ${key}` }
        });
        const rec = asRecord(data);
        if (status >= 400 || !rec || rec.success === false) {
          const msg =
            (typeof rec?.detail === 'string' && rec.detail) ||
            (typeof rec?.error === 'string' && rec.error) ||
            `TorBox returned HTTP ${status}`;
          return { ok: false, provider, error: redactSecret(msg, key) };
        }
        const user = asRecord(rec.data) ?? rec;
        const username =
          (typeof user.email === 'string' && user.email.trim()) ||
          (typeof user.username === 'string' && user.username.trim()) ||
          undefined;
        const premium = Boolean(
          user.is_subscribed ||
          user.premium ||
          (typeof user.plan === 'number' && user.plan > 0)
        );
        const expiresAt = toIsoDate(user.premium_expires_at ?? user.expiration);
        return {
          ok: true,
          provider,
          ...(username ? { username } : {}),
          premium,
          ...(expiresAt ? { expiresAt } : {})
        };
      }

      if (provider === 'alldebrid') {
        const { status, data } = await this.requestJson(`${base}/user?agent=EasyPlay`, {
          headers: { authorization: `Bearer ${key}` }
        });
        const rec = asRecord(data);
        const errObj = asRecord(rec?.error);
        if (status >= 400 || !rec || rec.status === 'error' || (rec.status !== undefined && rec.status !== 'success')) {
          const msg =
            (typeof errObj?.message === 'string' && errObj.message) ||
            (typeof errObj?.code === 'string' && errObj.code) ||
            `AllDebrid returned HTTP ${status}`;
          return { ok: false, provider, error: redactSecret(msg, key) };
        }
        const payload = asRecord(rec.data);
        const user = asRecord(payload?.user) ?? payload ?? rec;
        const username =
          (typeof user.username === 'string' && user.username.trim()) ||
          (typeof user.email === 'string' && user.email.trim()) ||
          undefined;
        const premium = Boolean(user.isPremium ?? user.premium);
        const expiresAt = toIsoDate(user.premiumUntil ?? user.expiration);
        return {
          ok: true,
          provider,
          ...(username ? { username } : {}),
          premium,
          ...(expiresAt ? { expiresAt } : {})
        };
      }

      // premiumize
      const { status, data } = await this.requestJson(`${base}/account/info?apikey=${encodeURIComponent(key)}`);
      const rec = asRecord(data);
      if (status >= 400 || !rec || rec.status === 'error' || (rec.status !== undefined && rec.status !== 'success')) {
        const msg =
          (typeof rec?.message === 'string' && rec.message) ||
          `Premiumize returned HTTP ${status}`;
        return { ok: false, provider, error: redactSecret(msg, key) };
      }
      const customerId = rec.customer_id !== undefined && rec.customer_id !== null ? String(rec.customer_id).trim() : '';
      const username = customerId || (typeof rec.username === 'string' && rec.username.trim()) || undefined;
      const expiresAt = toIsoDate(rec.premium_until ?? rec.expiration);
      const premUntilMs = expiresAt ? Date.parse(expiresAt) : NaN;
      const premium = Number.isFinite(premUntilMs) ? premUntilMs > Date.now() : Boolean(rec.premium);
      return {
        ok: true,
        provider,
        ...(username ? { username } : {}),
        premium,
        ...(expiresAt ? { expiresAt } : {})
      };
    } catch (err) {
      const msg = redactSecret((err as Error)?.message || 'Connection failed', key);
      this.log.warn({ provider, err: msg }, 'debrid account test failed');
      return { ok: false, provider, error: msg };
    }
  }

  /** Fetch user cloud items in parallel across enabled providers (60s in-memory cache per provider). */
  async listCloud(provider?: DebridProvider, forceRefresh = false): Promise<DebridCloudItem[]> {
    const targets: DebridProvider[] = provider
      ? (isProvider(provider) ? [provider] : [])
      : [...PROVIDERS];

    const configured: Array<{ provider: DebridProvider; key: string }> = [];
    for (const p of targets) {
      const key = this.getEnabledKey(p);
      if (key) configured.push({ provider: p, key });
    }
    if (configured.length === 0) return [];

    const now = Date.now();
    const lists = await Promise.all(
      configured.map(async ({ provider: p, key }) => {
        const cached = this.cloudCache.get(p);
        if (!forceRefresh && cached && cached.key === key && now - cached.at < CLOUD_CACHE_TTL_MS) {
          return cloneCloudItems(cached.items);
        }
        const inflightKey = `${p}:${key}`;
        let job = !forceRefresh ? this.cloudInflight.get(inflightKey) : undefined;
        if (!job) {
          job = this.fetchProviderCloud(p, key)
            .then((items) => {
              this.cloudCache.set(p, { items, at: Date.now(), key });
              return items;
            })
            .finally(() => {
              if (this.cloudInflight.get(inflightKey) === job) this.cloudInflight.delete(inflightKey);
            });
          this.cloudInflight.set(inflightKey, job);
        }
        try {
          const items = await job;
          return cloneCloudItems(items);
        } catch (err) {
          const msg = redactSecret((err as Error)?.message || 'Cloud fetch failed', key);
          this.log.warn({ provider: p, err: msg }, 'debrid cloud list failed');
          return [];
        }
      })
    );

    const combined: DebridCloudItem[] = [];
    for (const list of lists) {
      for (const item of list) combined.push(item);
    }
    return sortCloudItems(combined);
  }

  private async fetchProviderCloud(provider: DebridProvider, key: string): Promise<DebridCloudItem[]> {
    const base = this.baseUrlFor(provider);

    if (provider === 'realdebrid') {
      return this.fetchRealDebridCloud(base, key);
    }
    if (provider === 'torbox') {
      return this.fetchTorBoxCloud(base, key);
    }
    if (provider === 'alldebrid') {
      return this.fetchAllDebridCloud(base, key);
    }
    return this.fetchPremiumizeCloud(base, key);
  }

  private async fetchRealDebridCloud(base: string, key: string): Promise<DebridCloudItem[]> {
    const headers = { authorization: `Bearer ${key}` };
    const [dlRes, torRes] = await Promise.allSettled([
      this.requestJson(`${base}/downloads`, { headers }),
      this.requestJson(`${base}/torrents`, { headers })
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
        const id = `rd:dl:${String(rec.id ?? items.length)}`;
        items.push(
          enrichCloudItem({
            id,
            provider: 'realdebrid',
            name,
            sizeBytes: toPositiveNumber(rec.filesize ?? rec.bytes ?? rec.size),
            status: 'ready',
            ...(streamUrl ? { streamUrl } : {}),
            ...(link ? { link } : {}),
            addedAt: toIsoDate(rec.generated ?? rec.added)
          })
        );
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
          rawStatus === 'downloaded'
            ? 'ready'
            : rawStatus === 'magnet_error' || rawStatus === 'error' || rawStatus === 'virus' || rawStatus === 'dead'
              ? 'error'
              : 'downloading';
        const links = Array.isArray(rec.links)
          ? rec.links.filter((l): l is string => typeof l === 'string' && Boolean(parseHttpUrl(l)))
          : [];
        const primaryLink = links[0];
        if (primaryLink && seenLinks.has(primaryLink)) continue;
        const id = `rd:tor:${String(rec.id ?? items.length)}`;
        items.push(
          enrichCloudItem({
            id,
            provider: 'realdebrid',
            name,
            sizeBytes: toPositiveNumber(rec.bytes ?? rec.filesize ?? rec.size),
            status,
            ...(primaryLink ? { link: primaryLink } : {}),
            addedAt: toIsoDate(rec.ended ?? rec.added)
          })
        );
      }
    }

    if (!anySuccess) {
      throw new Error('Real-Debrid cloud endpoints failed');
    }
    return items;
  }

  private async fetchTorBoxCloud(base: string, key: string): Promise<DebridCloudItem[]> {
    const { status, data } = await this.requestJson(`${base}/torrents/mylist`, {
      headers: { authorization: `Bearer ${key}` }
    });
    const rec = asRecord(data);
    if (status >= 400 || !rec || rec.success === false) {
      throw new Error(`TorBox mylist failed (HTTP ${status})`);
    }
    const list = Array.isArray(rec.data) ? rec.data : [];
    const items: DebridCloudItem[] = [];

    for (const raw of list) {
      const tor = asRecord(raw);
      if (!tor) continue;
      const torId = tor.id !== undefined && tor.id !== null ? String(tor.id) : '';
      const torName = String(tor.name ?? '').trim();
      if (!torId && !torName) continue;
      const rawState = String(tor.download_state ?? tor.state ?? '').toLowerCase();
      const isReady =
        tor.download_finished === true ||
        tor.download_present === true ||
        tor.cached === true ||
        rawState === 'cached' ||
        rawState === 'completed' ||
        rawState === 'seeding' ||
        rawState === 'uploading' ||
        rawState === 'ready' ||
        rawState === 'downloaded';
      const isError = rawState.includes('error') || rawState.includes('fail') || rawState === 'dead';
      const itemStatus: DebridCloudItem['status'] = isReady ? 'ready' : isError ? 'error' : 'downloading';
      const addedAt = toIsoDate(tor.updated_at ?? tor.created_at);

      const rawFiles = Array.isArray(tor.files) ? tor.files : [];
      const videoFiles = rawFiles
        .map((f) => asRecord(f))
        .filter((f): f is Record<string, unknown> => {
          if (!f) return false;
          const fname = String(f.short_name ?? f.name ?? '').trim();
          return Boolean(fname) && isVideoFile(fname, typeof f.mimetype === 'string' ? f.mimetype : undefined) && !SAMPLE_RE.test(fname);
        });

      if (videoFiles.length > 0) {
        for (const f of videoFiles) {
          const fname = basenameOf(String(f.short_name ?? f.name ?? torName).trim()) || torName;
          const fid = f.id !== undefined && f.id !== null ? String(f.id) : '0';
          const streamUrl = parseHttpUrl(f.download_url ?? f.url);
          items.push(
            enrichCloudItem({
              id: `tb:${torId}:${fid}`,
              provider: 'torbox',
              name: fname,
              sizeBytes: toPositiveNumber(f.size ?? tor.size),
              status: itemStatus,
              ...(streamUrl ? { streamUrl } : {}),
              link: `torbox:${torId}:${fid}`,
              addedAt
            })
          );
        }
      } else if (torName) {
        const streamUrl = parseHttpUrl(tor.download_url ?? tor.url);
        items.push(
          enrichCloudItem({
            id: `tb:${torId || items.length}`,
            provider: 'torbox',
            name: torName,
            sizeBytes: toPositiveNumber(tor.size),
            status: itemStatus,
            ...(streamUrl ? { streamUrl } : {}),
            ...(torId ? { link: `torbox:${torId}` } : {}),
            addedAt
          })
        );
      }
    }

    return items;
  }

  private async fetchAllDebridCloud(base: string, key: string): Promise<DebridCloudItem[]> {
    const { status, data } = await this.requestJson(`${base}/magnet/status?agent=EasyPlay`, {
      headers: { authorization: `Bearer ${key}` }
    });
    const rec = asRecord(data);
    if (status >= 400 || !rec || rec.status === 'error') {
      throw new Error(`AllDebrid magnet/status failed (HTTP ${status})`);
    }
    const payload = asRecord(rec.data);
    const rawMagnets = payload?.magnets;
    let magnets: unknown[] = [];
    if (Array.isArray(rawMagnets)) {
      magnets = rawMagnets;
    } else if (asRecord(rawMagnets)) {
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
        statusCode === 4 || statusStr === 'ready'
          ? 'ready'
          : statusCode >= 5 || /error|expired|failed|deleted/.test(statusStr)
            ? 'error'
            : 'downloading';
      const addedAt = toIsoDate(mag.completionDate ?? mag.uploadDate);
      const rawLinks = Array.isArray(mag.links) ? mag.links : [];

      const linkEntries: Array<{ link: string; name: string; sizeBytes?: number }> = [];
      for (const l of rawLinks) {
        if (typeof l === 'string') {
          const valid = parseHttpUrl(l);
          if (valid && magName) linkEntries.push({ link: valid, name: magName, sizeBytes: toPositiveNumber(mag.size) });
        } else {
          const lr = asRecord(l);
          if (!lr) continue;
          const valid = parseHttpUrl(lr.link ?? lr.url);
          const fname = basenameOf(String(lr.filename ?? lr.name ?? magName).trim()) || magName;
          if (!valid || !fname) continue;
          if (!isVideoFile(fname) || SAMPLE_RE.test(fname)) continue;
          linkEntries.push({ link: valid, name: fname, sizeBytes: toPositiveNumber(lr.size ?? mag.size) });
        }
      }

      if (linkEntries.length > 0) {
        for (let idx = 0; idx < linkEntries.length; idx++) {
          const entry = linkEntries[idx];
          items.push(
            enrichCloudItem({
              id: `ad:${magId}:${idx}`,
              provider: 'alldebrid',
              name: entry.name,
              sizeBytes: entry.sizeBytes,
              status: itemStatus,
              link: entry.link,
              addedAt
            })
          );
        }
      } else if (magName) {
        items.push(
          enrichCloudItem({
            id: `ad:${magId}`,
            provider: 'alldebrid',
            name: magName,
            sizeBytes: toPositiveNumber(mag.size),
            status: itemStatus,
            addedAt
          })
        );
      }
    }

    return items;
  }

  private async fetchPremiumizeCloud(base: string, key: string): Promise<DebridCloudItem[]> {
    const { status, data } = await this.requestJson(`${base}/item/listall?apikey=${encodeURIComponent(key)}`);
    const rec = asRecord(data);
    if (status >= 400 || !rec || rec.status === 'error') {
      throw new Error(`Premiumize item/listall failed (HTTP ${status})`);
    }
    const rawFiles = Array.isArray(rec.files) ? rec.files : Array.isArray(rec.content) ? rec.content : [];
    const items: DebridCloudItem[] = [];

    for (const raw of rawFiles) {
      const f = asRecord(raw);
      if (!f) continue;
      const name = basenameOf(String(f.name ?? f.path ?? '').trim());
      const mimeType = typeof f.mime_type === 'string' ? f.mime_type : undefined;
      if (!name || !isVideoFile(name, mimeType) || SAMPLE_RE.test(name)) continue;
      const directUrl = parseHttpUrl(f.link) ?? parseHttpUrl(f.stream_link);
      const link = directUrl ?? (typeof f.id === 'string' ? f.id : undefined);
      items.push(
        enrichCloudItem({
          id: `pm:${String(f.id ?? items.length)}`,
          provider: 'premiumize',
          name,
          sizeBytes: toPositiveNumber(f.size),
          status: 'ready',
          ...(directUrl ? { streamUrl: directUrl } : {}),
          ...(link ? { link } : {}),
          addedAt: toIsoDate(f.created_at)
        })
      );
    }

    return items;
  }

  /** Resolve a Debrid link into a direct playable HTTP/HTTPS stream URL (SSRF-validated). */
  async unrestrictUrl(
    provider: DebridProvider,
    link: string,
    opts?: { allowLoopback?: boolean }
  ): Promise<DebridUnrestrictResult> {
    if (!isProvider(provider)) {
      throw new Error(`Unsupported Debrid provider: ${String(provider)}`);
    }
    const key = this.getEnabledKey(provider);
    if (!key) {
      throw new Error(`Debrid provider ${provider} is not configured or enabled`);
    }
    const trimmedLink = typeof link === 'string' ? link.trim() : '';
    if (!trimmedLink) {
      throw new Error('Link is required to unrestrict');
    }

    const base = this.baseUrlFor(provider);
    const allowLoopback = Boolean(opts?.allowLoopback ?? this.opts?.allowLoopback);
    const cacheKey = `${provider}\0${key.slice(-8)}\0${allowLoopback ? '1' : '0'}\0${trimmedLink}`;
    const cached = this.unrestrictCache.get(cacheKey);
    if (cached && Date.now() - cached.at < DebridService.UNRESTRICT_CACHE_TTL_MS) {
      return cached.result;
    }
    if (cached) this.unrestrictCache.delete(cacheKey);
    const inflight = this.unrestrictInflight.get(cacheKey);
    if (inflight) return inflight;

    const work = this.unrestrictUrlUncached(provider, key, base, trimmedLink, allowLoopback)
      .then((res) => {
        if (this.unrestrictCache.size >= DebridService.UNRESTRICT_CACHE_MAX) {
          const oldest = this.unrestrictCache.keys().next().value;
          if (oldest) this.unrestrictCache.delete(oldest);
        }
        this.unrestrictCache.set(cacheKey, { at: Date.now(), result: res });
        return res;
      })
      .finally(() => {
        if (this.unrestrictInflight.get(cacheKey) === work) this.unrestrictInflight.delete(cacheKey);
      });
    this.unrestrictInflight.set(cacheKey, work);
    return work;
  }

  private async unrestrictUrlUncached(
    provider: DebridProvider,
    key: string,
    base: string,
    trimmedLink: string,
    allowLoopback: boolean
  ): Promise<DebridUnrestrictResult> {

    if (provider === 'realdebrid') {
      const body = new URLSearchParams({ link: trimmedLink }).toString();
      const { status, data } = await this.requestJson(`${base}/unrestrict/link`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${key}`,
          'content-type': 'application/x-www-form-urlencoded'
        },
        body
      });
      const rec = asRecord(data);
      if (status >= 400 || !rec) {
        const msg = typeof rec?.error === 'string' ? rec.error : `Real-Debrid unrestrict failed (HTTP ${status})`;
        throw new Error(redactSecret(msg, key));
      }
      const url = assertHttpUrl(rec.download ?? rec.url, provider, allowLoopback);
      const filename = (typeof rec.filename === 'string' && rec.filename.trim()) || filenameFromUrl(url);
      const sizeBytes = toPositiveNumber(rec.filesize ?? rec.size);
      const streamType = localMediaStreamType(filename || filenameFromUrl(url) || '');
      return {
        url,
        ...(filename ? { filename } : {}),
        ...(sizeBytes ? { sizeBytes } : {}),
        streamType
      };
    }

    if (provider === 'torbox') {
      const parsed = parseTorBoxLink(trimmedLink);
      const params = new URLSearchParams({ token: key });
      if (parsed.torrentId) {
        params.set('torrent_id', parsed.torrentId);
        if (parsed.fileId) params.set('file_id', parsed.fileId);
      } else if (parsed.rawUrl) {
        params.set('link', parsed.rawUrl);
      }
      const { status, data } = await this.requestJson(`${base}/torrents/requestdl?${params.toString()}`, {
        headers: { authorization: `Bearer ${key}` }
      });
      const rec = asRecord(data);
      if (status >= 400 || !rec || rec.success === false) {
        const msg =
          (typeof rec?.detail === 'string' && rec.detail) ||
          (typeof rec?.error === 'string' && rec.error) ||
          `TorBox requestdl failed (HTTP ${status})`;
        throw new Error(redactSecret(msg, key));
      }
      const rawData = rec.data;
      const dataObj = asRecord(rawData);
      const rawUrl = typeof rawData === 'string' ? rawData : (dataObj?.url ?? dataObj?.link ?? dataObj?.download);
      const url = assertHttpUrl(rawUrl, provider, allowLoopback);
      const filename =
        (typeof dataObj?.filename === 'string' && dataObj.filename.trim()) ||
        (typeof dataObj?.name === 'string' && dataObj.name.trim()) ||
        filenameFromUrl(url);
      const sizeBytes = toPositiveNumber(dataObj?.size ?? dataObj?.filesize);
      const streamType = localMediaStreamType(filename || filenameFromUrl(url) || '');
      return {
        url,
        ...(filename ? { filename } : {}),
        ...(sizeBytes ? { sizeBytes } : {}),
        streamType
      };
    }

    if (provider === 'alldebrid') {
      const qs = new URLSearchParams({ agent: 'EasyPlay', link: trimmedLink }).toString();
      const { status, data } = await this.requestJson(`${base}/link/unlock?${qs}`, {
        headers: { authorization: `Bearer ${key}` }
      });
      const rec = asRecord(data);
      const errObj = asRecord(rec?.error);
      if (status >= 400 || !rec || rec.status === 'error') {
        const msg =
          (typeof errObj?.message === 'string' && errObj.message) ||
          (typeof errObj?.code === 'string' && errObj.code) ||
          `AllDebrid link unlock failed (HTTP ${status})`;
        throw new Error(redactSecret(msg, key));
      }
      const payload = asRecord(rec.data) ?? rec;
      const url = assertHttpUrl(payload.link ?? payload.url ?? payload.download, provider, allowLoopback);
      const filename = (typeof payload.filename === 'string' && payload.filename.trim()) || filenameFromUrl(url);
      const sizeBytes = toPositiveNumber(payload.filesize ?? payload.size);
      const streamType = localMediaStreamType(filename || filenameFromUrl(url) || '');
      return {
        url,
        ...(filename ? { filename } : {}),
        ...(sizeBytes ? { sizeBytes } : {}),
        streamType
      };
    }

    // premiumize
    const body = new URLSearchParams({ apikey: key, src: trimmedLink }).toString();
    const { status, data } = await this.requestJson(`${base}/transfer/directdl`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${key}`,
        'content-type': 'application/x-www-form-urlencoded'
      },
      body
    });
    const rec = asRecord(data);
    if (status >= 400 || !rec || rec.status === 'error') {
      const msg =
        (typeof rec?.message === 'string' && rec.message) ||
        `Premiumize directdl failed (HTTP ${status})`;
      throw new Error(redactSecret(msg, key));
    }

    let rawUrl: unknown = rec.location;
    let filename = typeof rec.filename === 'string' && rec.filename.trim() ? rec.filename.trim() : undefined;
    let sizeBytes = toPositiveNumber(rec.filesize ?? rec.size);

    if (!rawUrl && Array.isArray(rec.content) && rec.content.length > 0) {
      const entries = rec.content
        .map((c) => asRecord(c))
        .filter((c): c is Record<string, unknown> => Boolean(c && (c.link || c.stream_link)));
      const videoEntries = entries.filter((c) => {
        const p = String(c.path ?? c.name ?? '');
        return isVideoFile(p) && !SAMPLE_RE.test(p);
      });
      const pool = videoEntries.length > 0 ? videoEntries : entries;
      pool.sort((a, b) => (toPositiveNumber(b.size) ?? 0) - (toPositiveNumber(a.size) ?? 0));
      const best = pool[0];
      if (best) {
        rawUrl = best.link ?? best.stream_link;
        if (!filename && typeof best.path === 'string' && best.path.trim()) filename = basenameOf(best.path.trim());
        if (!sizeBytes) sizeBytes = toPositiveNumber(best.size);
      }
    }

    const url = assertHttpUrl(rawUrl, provider, allowLoopback);
    const finalName = filename || filenameFromUrl(url);
    const streamType = localMediaStreamType(finalName || filenameFromUrl(url) || '');
    return {
      url,
      ...(finalName ? { filename: finalName } : {}),
      ...(sizeBytes ? { sizeBytes } : {}),
      streamType
    };
  }

  /** Match personal Debrid cloud items against a movie/series title and optional season/episode. */
  async resolveForTitle(title: string, season?: number, episode?: number): Promise<DebridCloudItem[]> {
    const cleaned = typeof title === 'string' ? title.trim() : '';
    if (!cleaned) return [];
    const items = await this.listCloud();
    return matchDebridCloudTitle(items, cleaned, season, episode);
  }

  /**
   * Resolve a raw Stremio P2P `infoHash` into an instant cached direct HTTPS stream URL
   * using any enabled Debrid account (Real-Debrid, TorBox, AllDebrid, Premiumize).
   * Cleans up uncached temp transfers automatically so user cloud queues stay clean.
   */
  async resolveInfoHash(
    rawHash: string,
    opts?: DebridInfoHashResolveOptions
  ): Promise<DebridInfoHashResolveResult | null> {
    const hash = typeof rawHash === 'string' ? rawHash.trim().toLowerCase() : '';
    if (!INFOHASH_VALID_RE.test(hash)) return null;

    const providers: DebridProvider[] = ['realdebrid', 'torbox', 'alldebrid', 'premiumize'];
    const enabled = providers.filter((p) => Boolean(this.getEnabledKey(p)));
    if (!enabled.length) return null;

    const allowLoopback = Boolean(opts?.allowLoopback ?? this.opts?.allowLoopback);
    const cacheKey = `${enabled.join(',')}\0${hash}\0${opts?.fileIdx ?? ''}\0${opts?.season ?? ''}x${opts?.episode ?? ''}\0${allowLoopback ? '1' : '0'}`;
    const cached = this.infoHashCache.get(cacheKey);
    if (cached) {
      const ttl = cached.result ? DebridService.UNRESTRICT_CACHE_TTL_MS : DebridService.INFOHASH_MISS_TTL_MS;
      if (Date.now() - cached.at < ttl) return cached.result;
      this.infoHashCache.delete(cacheKey);
    }
    const inflight = this.infoHashInflight.get(cacheKey);
    if (inflight) return inflight;

    const work = (async (): Promise<DebridInfoHashResolveResult | null> => {
      const magnet = buildMagnetUri(hash, opts?.sources);
      if (opts?.signal?.aborted) return null;
      if (enabled.length === 1) {
        const provider = enabled[0];
        const key = this.getEnabledKey(provider);
        if (!key) return null;
        try {
          return await this.resolveInfoHashOnProvider(provider, key, hash, magnet, opts, allowLoopback);
        } catch (err) {
          this.log.warn({ provider, hash: hash.slice(0, 8), err: redactSecret((err as Error).message, key) }, 'debrid infoHash resolve skipped');
          return null;
        }
      }
      // Race all enabled Debrid providers concurrently and abort losing providers as soon as one hits.
      const raceAc = new AbortController();
      const onOuterAbort = (): void => raceAc.abort();
      opts?.signal?.addEventListener('abort', onOuterAbort, { once: true });
      const raceOpts: DebridInfoHashResolveOptions = { ...(opts ?? {}), signal: raceAc.signal };
      try {
        return await Promise.any(
          enabled.map(async (provider) => {
            const key = this.getEnabledKey(provider);
            if (!key) throw new Error('missing key');
            try {
              const hit = await this.resolveInfoHashOnProvider(provider, key, hash, magnet, raceOpts, allowLoopback);
              if (hit) {
                raceAc.abort();
                return hit;
              }
              throw new Error('miss');
            } catch (err) {
              if (!raceAc.signal.aborted) {
                this.log.warn({ provider, hash: hash.slice(0, 8), err: redactSecret((err as Error).message, key) }, 'debrid infoHash resolve skipped');
              }
              throw err;
            }
          })
        );
      } catch {
        return null;
      } finally {
        opts?.signal?.removeEventListener('abort', onOuterAbort);
      }
    })()
      .then((res) => {
        if (this.infoHashCache.size >= DebridService.UNRESTRICT_CACHE_MAX) {
          const oldest = this.infoHashCache.keys().next().value;
          if (oldest) this.infoHashCache.delete(oldest);
        }
        this.infoHashCache.set(cacheKey, { at: Date.now(), result: res });
        return res;
      })
      .finally(() => {
        if (this.infoHashInflight.get(cacheKey) === work) this.infoHashInflight.delete(cacheKey);
      });

    this.infoHashInflight.set(cacheKey, work);
    return work;
  }

  private async resolveInfoHashOnProvider(
    provider: DebridProvider,
    key: string,
    hash: string,
    magnet: string,
    opts: DebridInfoHashResolveOptions | undefined,
    allowLoopback: boolean
  ): Promise<DebridInfoHashResolveResult | null> {
    const base = this.baseUrlFor(provider);
    const reqOpts = { signal: opts?.signal, timeoutMs: opts?.timeoutMs };

    if (provider === 'realdebrid') {
      const headers = { authorization: `Bearer ${key}` };
      const addRes = await this.requestJson(`${base}/torrents/addMagnet`, {
        ...reqOpts,
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ magnet }).toString()
      });
      const addRec = asRecord(addRes.data);
      const tid = addRes.status < 400 && addRec?.id != null ? String(addRec.id) : '';
      if (!tid) return null;

      const cleanupRd = async (): Promise<void> => {
        try {
          await this.requestJson(`${base}/torrents/delete/${encodeURIComponent(tid)}`, {
            method: 'DELETE',
            headers,
            timeoutMs: 4000
          });
        } catch { /* ignore cleanup failures */ }
      };

      const fetchInfo = async (): Promise<Record<string, unknown> | null> => {
        const r = await this.requestJson(`${base}/torrents/info/${encodeURIComponent(tid)}`, { ...reqOpts, headers });
        return r.status < 400 ? asRecord(r.data) : null;
      };

      let info = await fetchInfo();
      if (!info) { await cleanupRd(); return null; }

      const rawFiles = Array.isArray(info.files) ? info.files : [];
      const candidates: TorrentFileCandidate[] = [];
      rawFiles.forEach((rf, idx) => {
        const rec = asRecord(rf);
        if (!rec || rec.id == null) return;
        candidates.push({
          idx,
          id: String(rec.id),
          name: String(rec.path ?? rec.name ?? ''),
          size: toPositiveNumber(rec.bytes ?? rec.size) ?? 0
        });
      });
      const chosen = pickTorrentFile(candidates, opts);
      const statusStr = String(info.status ?? '').toLowerCase();
      if (statusStr === 'waiting_files_selection' || (!Array.isArray(info.links) || !info.links.length)) {
        const fileSel = chosen ? chosen.id : 'all';
        await this.requestJson(`${base}/torrents/selectFiles/${encodeURIComponent(tid)}`, {
          ...reqOpts,
          method: 'POST',
          headers: { ...headers, 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ files: fileSel }).toString()
        });
        info = await fetchInfo();
      }
      const links = Array.isArray(info?.links) ? info!.links.filter((l): l is string => typeof l === 'string' && l.length > 0) : [];
      const ready = String(info?.status ?? '').toLowerCase() === 'downloaded' && links.length > 0;
      if (!ready) {
        await cleanupRd();
        return null;
      }
      const direct = await this.unrestrictUrl('realdebrid', links[0], { allowLoopback });
      return { ...direct, provider: 'realdebrid', cached: true };
    }

    if (provider === 'torbox') {
      const headers = { authorization: `Bearer ${key}` };
      const chk = await this.requestJson(
        `${base}/torrents/checkcached?hash=${encodeURIComponent(hash)}&format=object`,
        { ...reqOpts, headers }
      );
      const chkRec = asRecord(chk.data);
      const chkData = chkRec?.data;
      const isCached =
        chk.status < 400 &&
        chkRec?.success !== false &&
        Boolean(
          (Array.isArray(chkData) && chkData.length > 0) ||
          (chkData && typeof chkData === 'object' && Object.keys(chkData as Record<string, unknown>).length > 0)
        );
      if (!isCached) return null;

      const createRes = await this.requestJson(`${base}/torrents/createtorrent`, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ magnet, allow_zip: 'false' }).toString()
      });
      const createRec = asRecord(createRes.data);
      const createData = asRecord(createRec?.data);
      const tid = createData?.torrent_id != null ? String(createData.torrent_id) : '';
      if (createRes.status >= 400 || createRec?.success === false || !tid) return null;

      let rawFiles = Array.isArray(createData?.files) ? createData!.files : [];
      if (!rawFiles.length) {
        const listRes = await this.requestJson(`${base}/torrents/mylist?id=${encodeURIComponent(tid)}&bypass_cache=true`, { headers });
        const listRec = asRecord(listRes.data);
        const listData = listRec?.data;
        const entry = Array.isArray(listData)
          ? asRecord(listData.find((x) => String(asRecord(x)?.id ?? '') === tid) ?? listData[0])
          : asRecord(listData);
        if (entry && Array.isArray(entry.files)) rawFiles = entry.files;
      }
      const candidates: TorrentFileCandidate[] = [];
      rawFiles.forEach((rf, idx) => {
        const rec = asRecord(rf);
        if (!rec || rec.id == null) return;
        candidates.push({
          idx,
          id: String(rec.id),
          name: String(rec.short_name ?? rec.name ?? ''),
          size: toPositiveNumber(rec.size) ?? 0
        });
      });
      const chosen = pickTorrentFile(candidates, opts);
      const linkToken = chosen ? `torbox:${tid}:${chosen.id}` : `torbox:${tid}`;
      const direct = await this.unrestrictUrl('torbox', linkToken, { allowLoopback });
      return { ...direct, provider: 'torbox', cached: true };
    }

    if (provider === 'alldebrid') {
      const headers = { authorization: `Bearer ${key}` };
      const upQs = new URLSearchParams({ agent: 'EasyPlay', 'magnets[]': magnet }).toString();
      const upRes = await this.requestJson(`${base}/magnet/upload?${upQs}`, { headers });
      const upRec = asRecord(upRes.data);
      const upData = asRecord(upRec?.data);
      const magnets = Array.isArray(upData?.magnets) ? upData!.magnets : [];
      const first = asRecord(magnets[0]);
      const mid = first?.id != null ? String(first.id) : '';
      if (!mid) return null;
      if (first?.ready !== true) {
        void this.requestJson(
          `${base}/magnet/delete?${new URLSearchParams({ agent: 'EasyPlay', id: mid }).toString()}`,
          { headers, timeoutMs: 4000 }
        ).catch(() => undefined);
        return null;
      }
      const stRes = await this.requestJson(
        `${base}/magnet/status?${new URLSearchParams({ agent: 'EasyPlay', id: mid }).toString()}`,
        { headers }
      );
      const stRec = asRecord(stRes.data);
      const stData = asRecord(stRec?.data);
      const mRec = Array.isArray(stData?.magnets) ? asRecord(stData!.magnets[0]) : asRecord(stData?.magnets);
      const rawLinks = Array.isArray(mRec?.links) ? mRec!.links : [];
      const candidates: TorrentFileCandidate[] = [];
      rawLinks.forEach((rl, idx) => {
        const rec = asRecord(rl);
        if (!rec || typeof rec.link !== 'string' || !rec.link) return;
        candidates.push({
          idx,
          id: String(idx),
          name: String(rec.filename ?? rec.name ?? ''),
          size: toPositiveNumber(rec.size) ?? 0,
          link: rec.link
        });
      });
      const chosen = pickTorrentFile(candidates, opts);
      if (!chosen?.link) return null;
      const direct = await this.unrestrictUrl('alldebrid', chosen.link, { allowLoopback });
      return { ...direct, provider: 'alldebrid', cached: true };
    }

    // premiumize: /transfer/directdl accepts magnets directly and returns instant content[] if cached
    const body = new URLSearchParams({ apikey: key, src: magnet }).toString();
    const pmRes = await this.requestJson(`${base}/transfer/directdl`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${key}`,
        'content-type': 'application/x-www-form-urlencoded'
      },
      body
    });
    const rec = asRecord(pmRes.data);
    if (pmRes.status >= 400 || !rec || rec.status === 'error') return null;

    let rawUrl: unknown = rec.location;
    let filename = typeof rec.filename === 'string' && rec.filename.trim() ? rec.filename.trim() : undefined;
    let sizeBytes = toPositiveNumber(rec.filesize ?? rec.size);
    if (!rawUrl && Array.isArray(rec.content) && rec.content.length > 0) {
      const candidates: TorrentFileCandidate[] = [];
      rec.content.forEach((c, idx) => {
        const cr = asRecord(c);
        const lnk = cr && (typeof cr.link === 'string' ? cr.link : typeof cr.stream_link === 'string' ? cr.stream_link : '');
        if (!cr || !lnk) return;
        candidates.push({
          idx,
          id: String(idx),
          name: String(cr.path ?? cr.name ?? ''),
          size: toPositiveNumber(cr.size) ?? 0,
          link: lnk
        });
      });
      const chosen = pickTorrentFile(candidates, opts);
      if (chosen?.link) {
        rawUrl = chosen.link;
        if (!filename && chosen.name) filename = basenameOf(chosen.name);
        if (!sizeBytes && chosen.size) sizeBytes = chosen.size;
      }
    }
    if (!rawUrl) return null;
    const url = assertHttpUrl(rawUrl, 'premiumize', allowLoopback);
    const finalName = filename || filenameFromUrl(url);
    return {
      url,
      ...(finalName ? { filename: finalName } : {}),
      ...(sizeBytes ? { sizeBytes } : {}),
      streamType: localMediaStreamType(finalName || filenameFromUrl(url) || ''),
      provider: 'premiumize',
      cached: true
    };
  }
}
