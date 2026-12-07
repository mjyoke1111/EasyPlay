import {
  detectStreamType,
  hostOf,
  parseStremioStreamList,
  type SiteSubtitle,
  type StreamMetaTags,
  type StremioStreamItem
} from '@easyplay/core';
import { getNativeAddon, type NativeStreamMeta } from './native';
import { fetchBuffer, type Dispatcher } from './util';

const HEADER_KEY_RE = /^[a-z0-9-]+$/i;
const HEADER_BAD_VAL_RE = /[\r\n]/;
const FORBIDDEN_ADDON_HEADERS = new Set(['host', 'connection', 'content-length', 'transfer-encoding', 'upgrade']);

function formatSizeLabel(bytes?: number): string | undefined {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return undefined;
  const gb = bytes / (1024 * 1024 * 1024);
  if (gb >= 1) return `${gb % 1 === 0 ? gb.toFixed(0) : gb.toFixed(1)} GB`;
  const mb = bytes / (1024 * 1024);
  return `${mb % 1 === 0 ? mb.toFixed(0) : mb.toFixed(1)} MB`;
}

function nativeMetaToTags(n: NativeStreamMeta): StreamMetaTags {
  const tags: StreamMetaTags = {};
  if (n.hdr === 'DV' || n.hdr === 'HDR10+' || n.hdr === 'HDR') tags.hdr = n.hdr;
  if (n.codec === 'HEVC' || n.codec === 'AV1' || n.codec === 'AVC') tags.codec = n.codec;
  if (
    n.audio === 'Atmos' || n.audio === 'TrueHD' || n.audio === 'DTS-HD' ||
    n.audio === 'DTS' || n.audio === 'EAC3' || n.audio === 'AC3' || n.audio === 'AAC'
  ) {
    tags.audio = n.audio;
  }
  if (
    n.source === 'REMUX' || n.source === 'BluRay' || n.source === 'WEB-DL' ||
    n.source === 'WEBRip' || n.source === 'HDTV'
  ) {
    tags.source = n.source;
  }
  if (n.sizeBytes && n.sizeBytes > 0) {
    tags.sizeBytes = n.sizeBytes;
    tags.sizeLabel = formatSizeLabel(n.sizeBytes);
  }
  if (n.cached) tags.cached = true;
  if (Array.isArray(n.languages) && n.languages.length) tags.languages = n.languages.slice(0, 4);
  return tags;
}

/** Parse Stremio stream list using native Rust metadata parser when loaded, falling back to @easyplay/core JS. */
export function parseStremioStreamListFast(raw: unknown, addonHost: string): StremioStreamItem[] {
  const nativeMeta = getNativeAddon()?.parseStreamMetaNative;
  if (!nativeMeta) return parseStremioStreamList(raw, addonHost);
  if (!raw || typeof raw !== 'object') return [];
  const streams = (raw as { streams?: unknown }).streams;
  if (!Array.isArray(streams)) return [];
  const out: Array<StremioStreamItem & { _score: number }> = [];
  const seen = new Set<string>();
  for (const entry of streams) {
    if (!entry || typeof entry !== 'object') continue;
    const item = entry as Record<string, unknown>;
    const url = typeof item.url === 'string' ? item.url.trim() : '';
    if (!/^https?:\/\//i.test(url) || seen.has(url)) continue;
    seen.add(url);
    const name = typeof item.name === 'string' ? item.name.trim() : '';
    const desc = typeof item.title === 'string' ? item.title.trim() : typeof item.description === 'string' ? item.description.trim() : '';
    const label = [name, desc.split('\n')[0]].filter(Boolean).join(' · ').slice(0, 96) || addonHost;

    let nm: NativeStreamMeta | null = null;
    try { nm = nativeMeta(name, desc, url); } catch { /* fall back */ }
    if (!nm) return parseStremioStreamList(raw, addonHost);

    const qualityHeight = nm.height || 0;
    const qualityLabel = qualityHeight >= 2160 ? '4K' : qualityHeight > 0 ? `${qualityHeight}p` : 'Auto';

    const reqHdrs = (item.behaviorHints as { proxyHeaders?: { request?: unknown } } | undefined)?.proxyHeaders?.request;
    let headers: Record<string, string> | undefined;
    if (reqHdrs && typeof reqHdrs === 'object' && !Array.isArray(reqHdrs)) {
      const cleanHdrs: Record<string, string> = {};
      for (const [k, v] of Object.entries(reqHdrs as Record<string, unknown>)) {
        const key = k.trim().toLowerCase();
        if (!key || !HEADER_KEY_RE.test(key) || FORBIDDEN_ADDON_HEADERS.has(key) || typeof v !== 'string') continue;
        const val = v.trim();
        if (val && !HEADER_BAD_VAL_RE.test(val)) cleanHdrs[key] = val;
      }
      if (Object.keys(cleanHdrs).length) headers = cleanHdrs;
    }

    let subtitles: SiteSubtitle[] | undefined;
    if (Array.isArray(item.subtitles)) {
      const subs: SiteSubtitle[] = [];
      for (const s of item.subtitles) {
        if (!s || typeof s !== 'object') continue;
        const sr = s as { url?: unknown; lang?: unknown };
        const subUrl = typeof sr.url === 'string' ? sr.url.trim() : '';
        if (!/^https?:\/\//i.test(subUrl)) continue;
        const subLang = typeof sr.lang === 'string' && sr.lang.trim() ? sr.lang.trim() : undefined;
        subs.push({ url: subUrl, label: subLang ?? 'Sub', ...(subLang ? { lang: subLang } : {}) });
      }
      if (subs.length) subtitles = subs.slice(0, 20);
    }

    const detected = detectStreamType(url);
    out.push({
      url,
      type: detected === 'unknown' ? 'hls' : detected,
      label,
      addonHost,
      qualityHeight,
      qualityLabel,
      headers,
      subtitles,
      meta: nativeMetaToTags(nm),
      _score: nm.score || 0
    });
  }
  return out
    .sort((a, b) => (b.qualityHeight !== a.qualityHeight ? b.qualityHeight - a.qualityHeight : b._score - a._score))
    .slice(0, 24)
    .map(({ _score: _s, ...rest }) => rest);
}

export function normalizeStreamAddonUrl(url: string): string {
  return url.trim().replace(/^stremio:\/\//i, 'https://').replace(/\/+$/, '').replace(/\/manifest\.json$/i, '');
}

export interface StreamAddonQuery {
  imdb?: string;
  tmdb?: string;
  type: 'movie' | 'series';
  season?: number;
  episode?: number;
  dispatcher?: Dispatcher;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export async function queryStreamAddon(baseUrl: string, opts: StreamAddonQuery): Promise<StremioStreamItem[]> {
  const root = normalizeStreamAddonUrl(baseUrl);
  const baseId = opts.imdb?.startsWith('tt') ? opts.imdb : opts.tmdb ? `tmdb:${opts.tmdb}` : '';
  if (!/^https?:\/\//i.test(root) || !baseId) return [];
  const type = opts.type === 'series' ? 'series' : 'movie';
  const id = type === 'series' && opts.season && opts.episode ? `${baseId}:${opts.season}:${opts.episode}` : baseId;
  try {
    const res = await fetchBuffer(`${root}/stream/${type}/${encodeURIComponent(id)}.json`, {
      headers: { accept: 'application/json', 'user-agent': 'EasyPlay/3.0.0' },
      dispatcher: opts.dispatcher,
      signal: opts.signal,
      timeoutMs: opts.timeoutMs ?? 3500
    });
    if (res.status >= 400 || !res.body.length) return [];
    return parseStremioStreamListFast(JSON.parse(res.body.toString('utf8')), hostOf(root, 'addon'));
  } catch {
    return [];
  }
}

export async function queryStreamAddons(addonUrls: string[], opts: StreamAddonQuery): Promise<StremioStreamItem[]> {
  const unique = [...new Set(addonUrls.map(normalizeStreamAddonUrl).filter((u) => /^https?:\/\//i.test(u)))].slice(0, 6);
  if (!unique.length) return [];
  const lists = await Promise.all(unique.map((u) => queryStreamAddon(u, opts)));
  const out: StremioStreamItem[] = [];
  const seen = new Set<string>();
  for (const list of lists) {
    for (const item of list) {
      if (seen.has(item.url)) continue;
      seen.add(item.url);
      out.push(item);
    }
  }
  return out.sort((a, b) => b.qualityHeight - a.qualityHeight).slice(0, 24);
}

export async function probeStreamAddonManifest(
  url: string,
  dispatcher?: Dispatcher
): Promise<{ ok: boolean; name?: string; root?: string; hasStream?: boolean; error?: string }> {
  const root = normalizeStreamAddonUrl(url);
  if (!/^https?:\/\//i.test(root)) return { ok: false, error: 'Addon URL must start with http:// or https://' };
  try {
    const res = await fetchBuffer(`${root}/manifest.json`, {
      headers: { accept: 'application/json', 'user-agent': 'EasyPlay/3.0.0' },
      dispatcher,
      timeoutMs: 8000
    });
    if (res.status >= 400) return { ok: false, error: `Addon answered HTTP ${res.status}` };
    const manifest = JSON.parse(res.body.toString('utf8')) as { name?: unknown; resources?: unknown };
    const resources = Array.isArray(manifest.resources) ? manifest.resources : [];
    const hasStream = resources.some(
      (r) => r === 'stream' || Boolean(r && typeof r === 'object' && (r as { name?: unknown }).name === 'stream')
    );
    return {
      ok: true,
      name: typeof manifest.name === 'string' && manifest.name.trim() ? manifest.name.trim() : hostOf(root, 'addon'),
      root,
      hasStream
    };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}
