import type { SubtitleCandidate } from '@easyplay/core';
import { hostOf, normalizeSubLang, subLangMatches } from '@easyplay/core';
import { buildStreamAddonUrl, normalizeStreamAddonUrl } from './streamaddon';
import { fetchBuffer, type Dispatcher } from './util';
import { subtitleBufferToVttAsync } from './subtitles';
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
  opts: { imdb?: string; type?: 'movie' | 'series'; season?: number; episode?: number; languages?: string; allowLoopback?: boolean; dispatcher?: Dispatcher; signal?: AbortSignal }
): Promise<SubtitleCandidate[]> {
  const root = normalizeAddon(base);
  if (!root || !opts.imdb?.startsWith('tt')) return [];
  const allowLoopback = Boolean(opts.allowLoopback);
  assertSafeUrl(root, { allowLoopback });
  const type = opts.type === 'series' ? 'series' : 'movie';
  const hasS = typeof opts.season === 'number' && Number.isFinite(opts.season) && opts.season >= 0;
  const hasE = typeof opts.episode === 'number' && Number.isFinite(opts.episode) && opts.episode >= 0;
  const id = type === 'series' && hasS && hasE ? `${opts.imdb}:${opts.season}:${opts.episode}` : opts.imdb;
  const res = await fetchBuffer(buildStreamAddonUrl(root, `/subtitles/${type}/${encodeURIComponent(id)}.json`), {
    headers: { accept: 'application/json', 'user-agent': 'EasyPlay/1.0.0' },
    dispatcher: opts.dispatcher,
    signal: opts.signal,
    timeoutMs: 4500,
    allowLoopback
  });
  if (res.status >= 400) return [];
  let subtitles: Array<{ id?: string; url?: string; lang?: string; title?: string; release?: string }>;
  try {
    subtitles = (JSON.parse(res.body.toString('utf8')) as { subtitles?: Array<{ id?: string; url?: string; lang?: string; title?: string; release?: string }> }).subtitles ?? [];
  } catch {
    return [];
  }
  const host = hostOf(root, 'addon');
  const wants = (opts.languages ?? '').split(',').map((l) => normalizeSubLang(l)).filter(Boolean);
  const scored: Array<{ cand: SubtitleCandidate; score: number }> = [];
  for (let i = 0; i < subtitles.length; i++) {
    const item = subtitles[i];
    if (!item?.url || !/^https?:\/\//i.test(item.url)) continue;
    const rawLang = item.lang ?? 'en';
    const lang = normalizeSubLang(rawLang) || rawLang.toLowerCase();
    let score = 0;
    if (wants.length > 0) {
      const idx = wants.findIndex((w) => subLangMatches(w, lang, rawLang));
      if (idx === -1) continue;
      score = (wants.length - idx) * 100;
    }
    const idTag = String(item.id || `#${i + 1}`).slice(0, 24);
    const release = String(item.title || item.release || '').trim();
    const title = release ? `${lang.toUpperCase()} · ${release} · ${host}` : `${lang.toUpperCase()} · ${idTag} · ${host}`;
    scored.push({
      score: score + (/\.vtt(?:$|[?#])/i.test(item.url) ? 10 : 0),
      cand: {
        id: `sa:${Buffer.from(item.url, 'utf8').toString('base64url')}`,
        title: title.slice(0, 120),
        language: lang,
        format: /\.vtt(?:$|[?#])/i.test(item.url) ? 'vtt' : 'srt',
        provider: 'addon'
      }
    });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, 40).map((x) => x.cand);
}

export async function downloadAddonVtt(id: string, opts?: { allowLoopback?: boolean }): Promise<string> {
  const url = decodeAddonId(id);
  if (!url) throw new Error('bad addon subtitle id');
  const allowLoopback = Boolean(opts?.allowLoopback);
  assertSafeUrl(url, { allowLoopback });
  const res = await fetchBuffer(url, { headers: { 'user-agent': 'EasyPlay/1.0.0' }, allowLoopback }, 16 * 1024 * 1024);
  if (res.status >= 400) throw new Error(`subtitle addon answered HTTP ${res.status}`);
  return subtitleBufferToVttAsync(res.body);
}
