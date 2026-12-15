import type { SubtitleCandidate } from '@easyplay/core';
import { hostOf, srtToVtt } from '@easyplay/core';
import { normalizeStreamAddonUrl } from './streamaddon';
import { fetchBuffer, type Dispatcher } from './util';
import { firstSubtitleEntryAsync } from './zip';
import { assertSafeUrl } from './ssrf';

/** Stremio subtitle addon client (keyless, stateless `sa:` IDs). */
export const normalizeAddon = normalizeStreamAddonUrl;

export function decodeAddonId(id: string): string | null {
  if (!id.startsWith('sa:')) return null;
  try {
    const url = Buffer.from(id.slice(3), 'base64url').toString('utf8');
    return /^https?:\/\//i.test(url) ? url : null;
  } catch {
    return null;
  }
}

export async function searchAddon(
  base: string,
  opts: { imdb?: string; type?: 'movie' | 'series'; season?: number; episode?: number; allowLoopback?: boolean; dispatcher?: Dispatcher }
): Promise<SubtitleCandidate[]> {
  const root = normalizeAddon(base);
  if (!root || !opts.imdb?.startsWith('tt')) return [];
  const allowLoopback = Boolean(opts.allowLoopback);
  assertSafeUrl(root, { allowLoopback });
  const type = opts.type === 'series' ? 'series' : 'movie';
  const id = type === 'series' && opts.season && opts.episode ? `${opts.imdb}:${opts.season}:${opts.episode}` : opts.imdb;
  const res = await fetchBuffer(`${root}/subtitles/${type}/${encodeURIComponent(id)}.json`, {
    headers: { accept: 'application/json', 'user-agent': 'EasyPlay/1.0.0' },
    dispatcher: opts.dispatcher,
    timeoutMs: 4500,
    allowLoopback
  });
  if (res.status >= 400) return [];
  let subtitles: Array<{ id?: string; url?: string; lang?: string }>;
  try {
    subtitles = (JSON.parse(res.body.toString('utf8')) as { subtitles?: Array<{ id?: string; url?: string; lang?: string }> }).subtitles ?? [];
  } catch {
    return [];
  }
  const host = hostOf(root, 'addon');
  const out: SubtitleCandidate[] = [];
  for (const item of subtitles) {
    if (!item.url || !/^https?:\/\//i.test(item.url)) continue;
    out.push({
      id: `sa:${Buffer.from(item.url, 'utf8').toString('base64url')}`,
      title: `${item.lang ?? 'sub'} · ${host}`,
      language: item.lang ?? 'en',
      format: 'srt',
      provider: 'addon'
    });
    if (out.length >= 30) break;
  }
  return out;
}

export async function downloadAddonVtt(id: string, opts?: { allowLoopback?: boolean }): Promise<string> {
  const url = decodeAddonId(id);
  if (!url) throw new Error('bad addon subtitle id');
  const allowLoopback = Boolean(opts?.allowLoopback);
  assertSafeUrl(url, { allowLoopback });
  const res = await fetchBuffer(url, { headers: { 'user-agent': 'EasyPlay/1.0.0' }, allowLoopback }, 16 * 1024 * 1024);
  if (res.status >= 400) throw new Error(`subtitle addon answered HTTP ${res.status}`);
  const buf = res.body;
  const isZip = buf.length > 4 && buf[0] === 0x50 && buf[1] === 0x4b;
  const text = isZip ? ((await firstSubtitleEntryAsync(buf))?.data.toString('utf8') ?? '') : buf.toString('utf8');
  if (!text.trim()) throw new Error('the addon sent no subtitle file');
  return /^WEBVTT/.test(text) ? text : srtToVtt(text);
}
