import { hostOf, parseStremioStreamList, type StremioStreamItem } from '@easyplay/core';
import { fetchBuffer, type Dispatcher } from './util';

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
      headers: { accept: 'application/json', 'user-agent': 'EasyPlay/2.6.1' },
      dispatcher: opts.dispatcher,
      signal: opts.signal,
      timeoutMs: opts.timeoutMs ?? 3500
    });
    if (res.status >= 400 || !res.body.length) return [];
    return parseStremioStreamList(JSON.parse(res.body.toString('utf8')), hostOf(root, 'addon'));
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
  return out.sort((a, b) => b.qualityHeight - a.qualityHeight).slice(0, 16);
}

export async function probeStreamAddonManifest(
  url: string,
  dispatcher?: Dispatcher
): Promise<{ ok: boolean; name?: string; root?: string; hasStream?: boolean; error?: string }> {
  const root = normalizeStreamAddonUrl(url);
  if (!/^https?:\/\//i.test(root)) return { ok: false, error: 'Addon URL must start with http:// or https://' };
  try {
    const res = await fetchBuffer(`${root}/manifest.json`, {
      headers: { accept: 'application/json', 'user-agent': 'EasyPlay/2.6.1' },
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
