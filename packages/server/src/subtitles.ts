import type { SubtitleCandidate } from '@easyplay/core';
import {
  assToVtt,
  buildOpenSubtitlesDownloadPayload,
  buildOpenSubtitlesSearchUrl,
  buildWyzieSearchUrl,
  decodeSubtitleBytes,
  matchesEpisodeName,
  normalizeAndConvertSubtitleToVtt,
  normalizeSubLang,
  parseWyzieResponse,
  srtToVtt,
  subLangMatches,
  subtitleToVtt,
  toSubdlLang,
  toSubsourceLang
} from '@easyplay/core';
import { ByteLruCache } from './cache';
import { assToVttNative, srtToVttNative } from './native';
import { fetchBuffer, type Dispatcher } from './util';
import * as zlib from 'node:zlib';
import { firstSubtitleEntryAsync } from './zip';
import { searchAddon } from './subaddon';
import { assertSafeUrl } from './ssrf';

const API_BASE = 'https://api.opensubtitles.com/api/v1';
const OPENSUBS_ADDON = 'https://opensubtitles-v3.strem.io';
const SUBDL_API = 'https://api.subdl.com/api/v1';
const SUBDL_DL = 'https://dl.subdl.com';
const TSDB_API = 'https://api.thesubtitledb.org/v1/by-imdb/';
const SUBSOURCE_API = 'https://api.subsource.net/api/v1/';

const JSON_HEADERS = { 'User-Agent': 'EasyPlay/1.0.0', accept: 'application/json' };
const IMDB_RE = /^tt\d{1,10}$/;
const ANY_EP_RE = /s\d+[ ._-]*e\d+|\d+x\d+/i;
const SUB_EXT_RE = /\.(srt|ass|ssa|vtt|zip)$/i;
const VALID_FORMATS = new Set(['srt', 'ass', 'ssa', 'vtt']);
const GUNZIP_MAX_BYTES = 8 * 1024 * 1024;
const VTT_CACHE_MAX_ENTRIES = 128;
const VTT_CACHE_MAX_BYTES = 8 * 1024 * 1024;
const VTT_CACHE_MAX_SINGLE = 2 * 1024 * 1024;
const VTT_CACHE_TTL_MS = 15 * 60 * 1000;

export interface SubtitleDownloadHint {
  season?: number;
  episode?: number;
  absEp?: number;
  langHint?: string;
}

const hintCacheSuffix = (hint?: SubtitleDownloadHint): string =>
  hint && (hint.season !== undefined || hint.episode !== undefined || hint.absEp !== undefined || hint.langHint)
    ? `:${hint.season ?? ''}:${hint.episode ?? ''}:${hint.absEp ?? ''}:${hint.langHint ?? ''}`
    : '';

const vttCache = new ByteLruCache<string>({
  maxItems: VTT_CACHE_MAX_ENTRIES,
  maxBytes: VTT_CACHE_MAX_BYTES,
  ttlMs: VTT_CACHE_TTL_MS,
  maxSingleBytes: VTT_CACHE_MAX_SINGLE
});
const vttInflight = new Map<string, Promise<string>>();

async function cachedVttFetch(key: string, loader: () => Promise<string>): Promise<string> {
  const cached = vttCache.get(key);
  if (cached !== undefined) return cached;
  const inflight = vttInflight.get(key);
  if (inflight) return inflight;
  const job = loader()
    .then((vtt) => {
      if (vtt) vttCache.set(key, vtt, Buffer.byteLength(vtt, 'utf8'));
      return vtt;
    })
    .finally(() => {
      if (vttInflight.get(key) === job) vttInflight.delete(key);
    });
  vttInflight.set(key, job);
  return job;
}

interface SubSearchOpts {
  query?: string;
  imdbId?: string;
  season?: number;
  episode?: number;
  languages?: string;
  dispatcher?: Dispatcher;
}

const subsourceIdCache = new Map<string, { at: number; movieId: number }>();

async function fetchJson<T>(url: string, headers: Record<string, string>, errPrefix?: string, dispatcher?: Dispatcher, timeoutMs = 4500): Promise<T> {
  const res = await fetchBuffer(url, { headers, dispatcher, timeoutMs });
  if (errPrefix && res.status >= 400) throw new Error(`${errPrefix}: HTTP ${res.status}`);
  return JSON.parse(res.body.toString('utf8')) as T;
}

const firstLang = (languages?: string): string =>
  ((languages ?? 'en').split(',')[0] ?? '').trim().toLowerCase();

/** Subtitle search via OpenSubtitles REST API v1 (`parent_imdb_id`, `season_number`, `episode_number`, omits dirty `query`). */
export async function searchSubtitles(apiKey: string, opts: SubSearchOpts): Promise<SubtitleCandidate[]> {
  const isSeries = typeof opts.season === 'number' && opts.season >= 0 && typeof opts.episode === 'number' && opts.episode >= 0;
  const searchUrl = buildOpenSubtitlesSearchUrl({
    imdbId: opts.imdbId,
    type: isSeries ? 'series' : 'movie',
    season: opts.season,
    episode: opts.episode,
    query: opts.query,
    languages: (opts.languages ?? '').split(',').map((l) => l.trim()).filter(Boolean)
  }, API_BASE);
  const body = await fetchJson<{
    data?: Array<{
      id: string;
      attributes: {
        release?: string;
        language?: string;
        files?: Array<{ file_id: number }>;
        feature_details?: { title?: string };
        hearing_impaired?: boolean;
      };
    }>;
  }>(searchUrl, { 'Api-Key': apiKey, 'User-Agent': 'EasyPlay v1.0.0' }, undefined, opts.dispatcher);

  const out: SubtitleCandidate[] = [];
  for (const item of body.data ?? []) {
    const a = item.attributes;
    const fileId = a.files?.[0]?.file_id;
    if (!fileId) continue;
    out.push({
      id: String(fileId),
      title: a.release ?? a.feature_details?.title ?? item.id,
      language: normalizeSubLang(a.language) || a.language || 'en',
      format: 'srt',
      provider: 'opensubtitles',
      ...(a.hearing_impaired ? { hearingImpaired: true } : {})
    });
  }
  return out;
}

/** SubDL (subdl.com) search with user API key (supports multi-lang, full language names, and Season 0 specials). */
export async function searchSubdl(apiKey: string, opts: SubSearchOpts): Promise<SubtitleCandidate[]> {
  const imdb = (opts.imdbId ?? '').trim();
  const wants = (opts.languages ?? 'en').split(',').map((l) => normalizeSubLang(l)).filter(Boolean);
  const sdCodes = [...new Set(wants.map((l) => toSubdlLang(l)).filter(Boolean))];
  if (!/^[\w-]{8,100}$/.test(apiKey) || !sdCodes.length) return [];
  const params = new URLSearchParams({ api_key: apiKey, subs_per_page: '30', languages: sdCodes.join(',') });
  if (IMDB_RE.test(imdb)) params.set('imdb_id', imdb);
  else if (opts.query) params.set('film_name', opts.query);
  else return [];
  const isSeries = typeof opts.season === 'number' && opts.season >= 0 && typeof opts.episode === 'number' && opts.episode >= 0;
  const season = isSeries ? opts.season! : 0;
  const episode = isSeries ? opts.episode! : 1;
  params.set('type', isSeries ? 'tv' : 'movie');
  if (isSeries) {
    params.set('season_number', String(season));
    params.set('episode_number', String(episode));
  }
  const body = await fetchJson<{
    status?: boolean;
    error?: string;
    subtitles?: Array<{
      name?: string; release_name?: string; language?: string;
      url?: string; episode?: number | null; hi?: boolean;
    }>;
  }>(`${SUBDL_API}/subtitles?${params}`, JSON_HEADERS, undefined, opts.dispatcher);
  if (body.status === false) throw new Error(`SubDL: ${body.error ?? 'no answer'}`);

  const out: SubtitleCandidate[] = [];
  for (const item of body.subtitles ?? []) {
    const link = item.url ?? '';
    if (!link.startsWith('/')) continue;
    if (item.language && wants.length > 0 && !wants.some((w) => subLangMatches(w, item.language))) continue;
    if (isSeries && item.episode != null && Number(item.episode) !== episode) continue;
    out.push({
      id: remoteId('sd', link),
      title: item.release_name || item.name || 'SubDL subtitle',
      language: normalizeSubLang(item.language) || wants[0] || 'en',
      format: 'zip',
      provider: 'subdl',
      ...(item.hi ? { hearingImpaired: true } : {})
    });
  }
  return out;
}

/** TheSubtitleDB (keyless, by IMDb id); AI-transcribed entries are sorted last. */
export async function searchTheSubtitleDb(opts: Omit<SubSearchOpts, 'query'>): Promise<SubtitleCandidate[]> {
  const imdb = (opts.imdbId ?? '').trim();
  const lang = firstLang(opts.languages) || 'en';
  const code = iso2(lang);
  if (!IMDB_RE.test(imdb) || !code) return [];
  const isSeries = typeof opts.season === 'number' && opts.season >= 0 && typeof opts.episode === 'number' && opts.episode >= 0;
  const season = isSeries ? opts.season! : 0;
  const url = `${TSDB_API}${imdb}${isSeries ? `/season/${season}/episode/${opts.episode ?? 1}` : ''}?lang=${encodeURIComponent(code)}&limit=50`;
  const body = await fetchJson<{
    subtitles?: {
      items?: Array<{
        download_url?: string; release_name?: string; format?: string;
        hearing_impaired?: boolean; ai_transcribed?: boolean; ai?: unknown;
      }>;
    };
  }>(url, JSON_HEADERS, 'TheSubtitleDB', opts.dispatcher);

  const out: SubtitleCandidate[] = [];
  for (const item of body.subtitles?.items ?? []) {
    const download = item.download_url ?? '';
    if (!/^https:\/\//i.test(download)) continue;
    const format = (item.format ?? '').toLowerCase();
    if (format && !VALID_FORMATS.has(format)) continue;
    const ai = Boolean(item.ai_transcribed) || (item.ai != null && String(item.ai) !== '');
    out.push({
      id: remoteId('ts', download),
      title: item.release_name || 'TheSubtitleDB subtitle',
      language: lang,
      format: format || 'srt',
      provider: 'thesubtitledb',
      ...(ai ? { ai: true } : {}),
      ...(item.hearing_impaired ? { hearingImpaired: true } : {})
    });
  }
  out.sort((a, b) => Number(Boolean(a.ai)) - Number(Boolean(b.ai)));
  return out;
}

/** Subsource (subsource.net) search using `X-API-Key` header and static language slugs. */
export async function searchSubsource(apiKey: string, opts: Omit<SubSearchOpts, 'query'>): Promise<SubtitleCandidate[]> {
  const imdb = (opts.imdbId ?? '').trim();
  const lang = firstLang(opts.languages) || 'en';
  const name = toSubsourceLang(lang);
  if (!IMDB_RE.test(imdb) || !name || !/^[\w-]{8,200}$/.test(apiKey)) return [];
  const season = typeof opts.season === 'number' && opts.season >= 0 && typeof opts.episode === 'number' && opts.episode >= 0 ? opts.season : 0;
  const isSeries = typeof opts.season === 'number' && opts.season >= 0 && typeof opts.episode === 'number' && opts.episode >= 0;
  const ssHeaders = { ...JSON_HEADERS, 'X-API-Key': apiKey };
  const ssCacheKey = `${imdb}:${isSeries ? season : 'm'}`;
  const cachedId = subsourceIdCache.get(ssCacheKey);
  let movieId = cachedId && Date.now() - cachedId.at < 3600_000 ? cachedId.movieId : -1;
  if (movieId < 0) {
    const searchUrl = `${SUBSOURCE_API}movies/search?searchType=imdb&imdb=${encodeURIComponent(imdb)}${isSeries ? `&type=series&season=${season}` : '&type=movie'}`;
    const titles = await fetchJson<{ data?: Array<{ movieId?: number; season?: number | null }> }>(searchUrl, ssHeaders, 'Subsource', opts.dispatcher);
    const match = (titles.data ?? []).find((t) => {
      const ts = Number(t.season ?? 0);
      return (isSeries ? (t.season == null || ts === season) : (!t.season || ts === 0)) && Number.isFinite(Number(t.movieId)) && Number(t.movieId) >= 0;
    });
    if (!match) return [];
    movieId = Number(match.movieId);
    if (subsourceIdCache.size >= 256) {
      const oldest = subsourceIdCache.keys().next().value;
      if (oldest !== undefined) subsourceIdCache.delete(oldest);
    }
    subsourceIdCache.set(ssCacheKey, { at: Date.now(), movieId });
  }

  const listUrl = `${SUBSOURCE_API}subtitles?movieId=${movieId}&language=${encodeURIComponent(name)}&limit=100&sort=popular`;
  const body = await fetchJson<{
    data?: Array<{ subtitleId?: number; releaseInfo?: string[]; files?: number; hearingImpaired?: boolean }>;
  }>(listUrl, ssHeaders, 'Subsource', opts.dispatcher);

  const out: SubtitleCandidate[] = [];
  for (const item of body.data ?? []) {
    const subtitleId = Number(item.subtitleId);
    if (!Number.isFinite(subtitleId) || subtitleId < 0) continue;
    const info = item.releaseInfo ?? [];
    let release = info[0] ?? '';
    if (isSeries) {
      let hit = false;
      let other = false;
      for (const n of info) {
        if (matchesEpisodeName(n, season, opts.episode ?? 1)) { hit = true; release = n; }
        else if (ANY_EP_RE.test(n)) other = true;
      }
      if (!hit && (other || Number(item.files ?? 1) < 2)) continue;
    }
    out.push({
      id: `ss:${subtitleId}`,
      title: release || `Subsource ${subtitleId}`,
      language: normalizeSubLang(lang) || lang,
      format: 'zip',
      provider: 'subsource',
      ...(item.hearingImpaired ? { hearingImpaired: true } : {})
    });
  }
  return out;
}

/** Keyless Wyzie multi-source subtitle fallback supporting IMDb and TMDB IDs. */
export async function searchWyzie(opts: SubSearchOpts & { tmdbId?: string | number }): Promise<SubtitleCandidate[]> {
  const url = buildWyzieSearchUrl({
    imdbId: opts.imdbId,
    tmdbId: opts.tmdbId,
    season: opts.season,
    episode: opts.episode,
    languages: (opts.languages ?? '').split(',').map((l) => l.trim()).filter(Boolean)
  });
  if (!url) return [];
  const raw = await fetchJson<unknown>(url, JSON_HEADERS, 'Wyzie', opts.dispatcher);
  return parseWyzieResponse(raw, (opts.languages ?? '').split(',').filter(Boolean))
    .filter((it) => Boolean(it.url))
    .map((it) => ({
      id: remoteId('ts', it.url!),
      title: it.label,
      language: it.lang,
      format: 'srt',
      provider: 'wyzie',
      ...(it.hearingImpaired ? { hearingImpaired: true } : {})
    }));
}

/** Keyless OpenSubtitles fallback via Stremio's public OpenSubtitles v3 addon. */
export async function searchOpenSubtitlesAddon(opts: Omit<SubSearchOpts, 'query'>): Promise<SubtitleCandidate[]> {
  const imdb = (opts.imdbId ?? '').trim();
  if (!IMDB_RE.test(imdb)) return [];
  const type = typeof opts.season === 'number' && opts.season >= 0 && typeof opts.episode === 'number' && opts.episode >= 0 ? 'series' : 'movie';
  const list = await searchAddon(OPENSUBS_ADDON, { imdb, type, season: opts.season, episode: opts.episode, languages: opts.languages, dispatcher: opts.dispatcher })
    .catch(() => [] as SubtitleCandidate[]);
  if (!list.length) return [];
  return list.map((s) => ({ ...s, provider: 'opensubtitles-addon' }));
}

/** Custom addon first, then round-robin providers, AI last, deduplicated by release name. */
export function mixSubtitleResults(
  addonList: SubtitleCandidate[],
  providerLists: SubtitleCandidate[][]
): SubtitleCandidate[] {
  const turns = providerLists.filter((l) => l.length > 0);
  const cursors = new Int32Array(turns.length);
  const mixed: SubtitleCandidate[] = [];
  for (let any = true; any; ) {
    any = false;
    for (let i = 0; i < turns.length; i++) {
      const idx = cursors[i];
      if (idx < turns[i].length) {
        mixed.push(turns[i][idx]);
        cursors[i] = idx + 1;
        any = true;
      }
    }
  }
  mixed.sort((a, b) => Number(Boolean(a.ai)) - Number(Boolean(b.ai)));
  const out: SubtitleCandidate[] = [];
  const seen = new Set<string>();
  const add = (s: SubtitleCandidate, dedupe: boolean): void => {
    const norm = s.title.toLowerCase().replace(SUB_EXT_RE, '').trim();
    if (dedupe && norm && norm !== 'subtitle' && seen.has(norm)) return;
    if (norm && norm !== 'subtitle') seen.add(norm);
    out.push(s);
  };
  for (const s of addonList) add(s, false);
  for (const s of mixed) add(s, true);
  return out;
}

async function fetchRemoteSubtitleVttUncached(
  url: string,
  headers: Record<string, string> = {},
  dispatcher?: Dispatcher,
  opts?: { allowLoopback?: boolean; hint?: SubtitleDownloadHint }
): Promise<string> {
  assertSafeUrl(url, { allowLoopback: opts?.allowLoopback });
  const res = await fetchBuffer(
    url,
    { headers: { 'User-Agent': 'EasyPlay/1.0.0', accept: '*/*', ...headers }, dispatcher, allowLoopback: opts?.allowLoopback },
    32 * 1024 * 1024
  );
  if (res.status >= 400) throw new Error(`Subtitle download failed: HTTP ${res.status}`);
  return subtitleBufferToVttAsync(res.body, opts?.hint);
}

export async function downloadRemoteSubtitleVtt(
  url: string,
  headers: Record<string, string> = {},
  dispatcher?: Dispatcher,
  opts?: { allowLoopback?: boolean; hint?: SubtitleDownloadHint }
): Promise<string> {
  assertSafeUrl(url, { allowLoopback: opts?.allowLoopback });
  const ref = headers.referer ?? headers.Referer ?? '';
  const ua = headers['user-agent'] ?? headers['User-Agent'] ?? '';
  const key = `url:${url}\0${ref}\0${ua}${hintCacheSuffix(opts?.hint)}`;
  return cachedVttFetch(key, () => fetchRemoteSubtitleVttUncached(url, headers, dispatcher, opts));
}

export async function downloadSubsourceVtt(
  apiKey: string,
  subtitleId: string,
  dispatcher?: Dispatcher,
  hint?: SubtitleDownloadHint
): Promise<string> {
  const cleanId = subtitleId.trim();
  if (!/^\d{1,12}$/.test(cleanId)) throw new Error('invalid Subsource subtitle id');
  return cachedVttFetch(`ss:${cleanId}${hintCacheSuffix(hint)}`, () =>
    fetchRemoteSubtitleVttUncached(`${SUBSOURCE_API}subtitles/${cleanId}/download`, { 'X-API-Key': apiKey }, dispatcher, { hint })
  );
}

export async function downloadSubdlVtt(
  apiKey: string,
  link: string,
  dispatcher?: Dispatcher,
  hint?: SubtitleDownloadHint
): Promise<string> {
  const trimmed = link.trim();
  if (!trimmed || /^https?:\/\//i.test(trimmed) || trimmed.startsWith('//') || trimmed.includes('\\')) {
    throw new Error('invalid SubDL subtitle path');
  }
  const resolved = new URL(trimmed.startsWith('/') ? trimmed : `/${trimmed}`, SUBDL_DL);
  if (resolved.origin !== SUBDL_DL) throw new Error('invalid SubDL subtitle origin');
  const target = resolved.toString();
  return cachedVttFetch(`sd:${target}${hintCacheSuffix(hint)}`, () =>
    fetchRemoteSubtitleVttUncached(target, { 'api-key': apiKey }, dispatcher, { hint })
  );
}

export async function downloadSubtitleVtt(
  apiKey: string,
  fileId: string,
  dispatcher?: Dispatcher,
  hint?: SubtitleDownloadHint
): Promise<string> {
  const cleanId = fileId.trim();
  if (!cleanId) throw new Error('invalid OpenSubtitles file id');
  return cachedVttFetch(`os:${cleanId}${hintCacheSuffix(hint)}`, async () => {
    const dlRes = await fetchBuffer(`${API_BASE}/download`, {
      method: 'POST',
      headers: {
        'Api-Key': apiKey,
        'User-Agent': 'EasyPlay v1.0.0',
        Accept: 'application/json',
        'Content-Type': 'application/json'
      },
      body: buildOpenSubtitlesDownloadPayload(cleanId),
      dispatcher
    });
    if (dlRes.status >= 400) throw new Error(`OpenSubtitles download failed: HTTP ${dlRes.status}`);
    const body = JSON.parse(dlRes.body.toString('utf8')) as { link?: string };
    if (!body.link) throw new Error('no download link from OpenSubtitles');
    assertSafeUrl(body.link, { allowLoopback: false });
    const fileRes = await fetchBuffer(body.link, { dispatcher, allowLoopback: false }, 32 * 1024 * 1024);
    if (fileRes.status >= 400) throw new Error(`Subtitle download failed: HTTP ${fileRes.status}`);
    return subtitleBufferToVttAsync(fileRes.body, hint);
  });
}

export function iso2(os: string): string {
  const canon = normalizeSubLang(os);
  if (canon === 'pt-br') return 'pb';
  return canon.length === 2 ? canon : '';
}

const remoteId = (prefix: string, url: string): string =>
  `${prefix}:${Buffer.from(url, 'utf8').toString('base64url')}`;

const ASS_DETECT_RE = /^\s*(?:\[Script Info\]|\[Events\]|Dialogue\s*:)/im;

const isSrtDigit = (c: number): boolean => c >= 48 && c <= 57;

function isBareDigitsRange(s: string, a: number, b: number): boolean {
  let i = a;
  while (i < b && (s.charCodeAt(i) === 32 || s.charCodeAt(i) === 9)) i++;
  const ds = i;
  while (i < b && isSrtDigit(s.charCodeAt(i))) i++;
  if (i === ds) return false;
  while (i < b && (s.charCodeAt(i) === 32 || s.charCodeAt(i) === 9)) i++;
  return i === b;
}

function isSrtTimingRange(s: string, a: number, b: number): boolean {
  let i = a;
  while (i < b && (s.charCodeAt(i) === 32 || s.charCodeAt(i) === 9)) i++;
  if (i + 15 > b) return false;
  const sep = s.charCodeAt(i + 8);
  if (!(
    s.charCodeAt(i + 2) === 58 && s.charCodeAt(i + 5) === 58 && (sep === 44 || sep === 46) &&
    isSrtDigit(s.charCodeAt(i)) && isSrtDigit(s.charCodeAt(i + 1)) &&
    isSrtDigit(s.charCodeAt(i + 3)) && isSrtDigit(s.charCodeAt(i + 4)) &&
    isSrtDigit(s.charCodeAt(i + 6)) && isSrtDigit(s.charCodeAt(i + 7)) &&
    isSrtDigit(s.charCodeAt(i + 9)) && isSrtDigit(s.charCodeAt(i + 10)) && isSrtDigit(s.charCodeAt(i + 11))
  )) return false;
  i += 12;
  while (i < b && (s.charCodeAt(i) === 32 || s.charCodeAt(i) === 9)) i++;
  return i + 3 <= b && s.charCodeAt(i) === 45 && s.charCodeAt(i + 1) === 45 && s.charCodeAt(i + 2) === 62;
}

function isSrtHead(trimmed: string): boolean {
  const len = trimmed.length;
  if (len < 15) return false;
  let e1 = 0;
  while (e1 < len && trimmed.charCodeAt(e1) !== 10 && trimmed.charCodeAt(e1) !== 13) e1++;
  if (isSrtTimingRange(trimmed, 0, e1)) return true;
  if (!isBareDigitsRange(trimmed, 0, e1) || e1 >= len) return false;
  const line2 = trimmed.charCodeAt(e1) === 13 && e1 + 1 < len && trimmed.charCodeAt(e1 + 1) === 10 ? e1 + 2 : e1 + 1;
  let e2 = line2;
  while (e2 < len && trimmed.charCodeAt(e2) !== 10 && trimmed.charCodeAt(e2) !== 13) e2++;
  return isSrtTimingRange(trimmed, line2, e2);
}

const ALT_SUB_FORMAT_RE = /(?:<tt\b|xmlns[^>]*ttml|<p\s+begin\s*=|^\{\d+\}\{\d+\}|^\d{2}:\d{2}:\d{2}[.,]\d{2},\d{2}:\d{2}:\d{2}[.,]\d{2})/im;

/** Convert SRT/ASS/SSA/TTML/MicroDVD/SubViewer/VTT text to WebVTT, using native Rust accelerators when available. */
export function convertSubtitleTextToVtt(text: string): string {
  let start = 0;
  while (start < text.length && text.charCodeAt(start) === 0xfeff) start++;
  const body = start > 0 ? text.slice(start) : text;
  const trimmed = body.replace(/^\s+/, '');
  if (/^WEBVTT\b/.test(trimmed)) {
    return trimmed.indexOf('\r') === -1 ? trimmed : trimmed.replace(/\r\n?/g, '\n');
  }
  const head = body.length > 16384 ? body.slice(0, 16384) : body;
  if (ALT_SUB_FORMAT_RE.test(head)) {
    const normalized = normalizeAndConvertSubtitleToVtt(body);
    if (normalized.includes('-->')) return normalized;
  }
  let out: string;
  if (!isSrtHead(trimmed) && ASS_DETECT_RE.test(head)) {
    out = assToVttNative(body) ?? assToVtt(body);
  } else {
    out = srtToVttNative(body) ?? srtToVtt(body);
  }
  if (!out.includes('-->')) {
    const normalized = normalizeAndConvertSubtitleToVtt(body);
    if (normalized.includes('-->')) return normalized;
  }
  return out;
}

export function decodeSubtitle(buf: Buffer, langHint?: string): string {
  return decodeSubtitleBytes(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength), langHint).replace(/^\uFEFF/, '');
}

/** Async non-blocking subtitle buffer decompression/unzip + WebVTT conversion. */
export async function subtitleBufferToVttAsync(buf: Buffer, hint?: { season?: number; episode?: number; absEp?: number; langHint?: string }): Promise<string> {
  let data: Buffer;
  if (buf.length > 1 && buf[0] === 0x1f && buf[1] === 0x8b) {
    data = buf.length > 64 * 1024
      ? await new Promise<Buffer>((resolve, reject) => {
          zlib.gunzip(buf, { maxOutputLength: GUNZIP_MAX_BYTES }, (err, out) => (err ? reject(err) : resolve(out)));
        })
      : zlib.gunzipSync(buf, { maxOutputLength: GUNZIP_MAX_BYTES });
  } else {
    data = buf;
  }
  const isZip = data.length > 4 && data[0] === 0x50 && data[1] === 0x4b;
  const entry = isZip ? await firstSubtitleEntryAsync(data, hint) : null;
  const text = isZip ? (entry ? decodeSubtitle(entry.data, hint?.langHint) : '') : decodeSubtitle(data, hint?.langHint);
  if (!text.trim()) throw new Error('the subtitle file is empty');
  return convertSubtitleTextToVtt(text) || subtitleToVtt(text);
}
