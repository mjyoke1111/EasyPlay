import type { SubtitleCandidate } from '@easyplay/core';
import { assToVtt, srtToVtt, subtitleToVtt } from '@easyplay/core';
import { getNativeAddon } from './native';
import { fetchBuffer, type Dispatcher } from './util';
import * as zlib from 'node:zlib';
import { firstSubtitleEntry, firstSubtitleEntryAsync } from './zip';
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

const UTF8_FATAL_DECODER = new TextDecoder('utf-8', { fatal: true });
const WIN1252_DECODER = new TextDecoder('windows-1252');
const UTF16LE_DECODER = new TextDecoder('utf-16le');
const UTF16BE_DECODER = new TextDecoder('utf-16be');
const DISPLAY_NAMES = (() => {
  try {
    return new Intl.DisplayNames(['en'], { type: 'language' });
  } catch {
    return null;
  }
})();

interface VttCacheEntry {
  vtt: string;
  bytes: number;
  at: number;
}

const vttCache = new Map<string, VttCacheEntry>();
const vttInflight = new Map<string, Promise<string>>();
let vttCacheBytes = 0;
let vttCacheHits = 0;
let vttCacheMisses = 0;

function deleteVttCacheKey(key: string): void {
  const prev = vttCache.get(key);
  if (!prev) return;
  vttCache.delete(key);
  vttCacheBytes = Math.max(0, vttCacheBytes - prev.bytes);
}

function pruneExpiredVttCache(now: number): void {
  for (const [k, entry] of vttCache) {
    if (now - entry.at >= VTT_CACHE_TTL_MS) deleteVttCacheKey(k);
  }
}

function getCachedVtt(key: string): string | null {
  const hit = vttCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at >= VTT_CACHE_TTL_MS) {
    deleteVttCacheKey(key);
    return null;
  }
  vttCache.delete(key);
  vttCache.set(key, hit);
  vttCacheHits += 1;
  return hit.vtt;
}

function putCachedVtt(key: string, vtt: string): void {
  if (!vtt) return;
  const bytes = Buffer.byteLength(vtt, 'utf8');
  if (bytes > VTT_CACHE_MAX_SINGLE) return;
  const now = Date.now();
  deleteVttCacheKey(key);
  if (vttCache.size >= VTT_CACHE_MAX_ENTRIES || vttCacheBytes + bytes > VTT_CACHE_MAX_BYTES) {
    pruneExpiredVttCache(now);
  }
  while (vttCache.size >= VTT_CACHE_MAX_ENTRIES || vttCacheBytes + bytes > VTT_CACHE_MAX_BYTES) {
    const oldest = vttCache.keys().next().value;
    if (oldest === undefined) break;
    deleteVttCacheKey(oldest);
  }
  vttCache.set(key, { vtt, bytes, at: now });
  vttCacheBytes += bytes;
}

async function cachedVttFetch(key: string, loader: () => Promise<string>): Promise<string> {
  const cached = getCachedVtt(key);
  if (cached !== null) return cached;
  const inflight = vttInflight.get(key);
  if (inflight) return inflight;
  vttCacheMisses += 1;
  const job = loader()
    .then((vtt) => {
      putCachedVtt(key, vtt);
      return vtt;
    })
    .finally(() => {
      if (vttInflight.get(key) === job) vttInflight.delete(key);
    });
  vttInflight.set(key, job);
  return job;
}

export function subtitleCacheStats(): { entries: number; bytes: number; hits: number; misses: number } {
  return { entries: vttCache.size, bytes: vttCacheBytes, hits: vttCacheHits, misses: vttCacheMisses };
}

export function clearSubtitleCache(): void {
  vttCache.clear();
  vttCacheBytes = 0;
  vttCacheHits = 0;
  vttCacheMisses = 0;
}

const ISO3_TO_2: Record<string, string> = {
  pob: 'pb', ger: 'de', fre: 'fr', dut: 'nl', chi: 'zh', cze: 'cs', rum: 'ro', per: 'fa',
  slo: 'sk', may: 'ms', scc: 'sr', alb: 'sq', arm: 'hy', baq: 'eu', bur: 'my', geo: 'ka',
  ice: 'is', mac: 'mk', wel: 'cy', gre: 'el', ell: 'el', eng: 'en', spa: 'es', fra: 'fr',
  deu: 'de', ita: 'it', por: 'pt', rus: 'ru', ara: 'ar', hin: 'hi', ind: 'id', jpn: 'ja',
  kor: 'ko', tur: 'tr', pol: 'pl', nld: 'nl', swe: 'sv', dan: 'da', nor: 'no', fin: 'fi',
  tha: 'th', vie: 'vi', ukr: 'uk', heb: 'he', ces: 'cs', hun: 'hu', ron: 'ro', bul: 'bg',
  hrv: 'hr', srp: 'sr', slk: 'sk', slv: 'sl', ben: 'bn', tam: 'ta', tel: 'te', mal: 'ml',
  mar: 'mr', guj: 'gu', pan: 'pa', urd: 'ur', fas: 'fa', msa: 'ms', fil: 'tl', tgl: 'tl'
};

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

/** Subtitle search via OpenSubtitles REST API (requires user API key). */
export async function searchSubtitles(apiKey: string, opts: SubSearchOpts): Promise<SubtitleCandidate[]> {
  const params = new URLSearchParams();
  if (opts.query) params.set('query', opts.query);
  if (opts.imdbId) params.set('imdb_id', opts.imdbId);
  if (opts.season) params.set('season', String(opts.season));
  if (opts.episode) params.set('episode', String(opts.episode));
  if (opts.languages) params.set('languages', opts.languages);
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
  }>(`${API_BASE}/subtitles?${params}`, { 'Api-Key': apiKey, 'User-Agent': 'EasyPlay v1.0.0' });

  const out: SubtitleCandidate[] = [];
  for (const item of body.data ?? []) {
    const a = item.attributes;
    const fileId = a.files?.[0]?.file_id;
    if (!fileId) continue;
    out.push({
      id: String(fileId),
      title: a.release ?? a.feature_details?.title ?? item.id,
      language: a.language ?? 'en',
      format: 'srt',
      provider: 'opensubtitles',
      ...(a.hearing_impaired ? { hearingImpaired: true } : {})
    });
  }
  return out;
}

/** SubDL (subdl.com) search with user API key. */
export async function searchSubdl(apiKey: string, opts: SubSearchOpts): Promise<SubtitleCandidate[]> {
  const imdb = (opts.imdbId ?? '').trim();
  const first = firstLang(opts.languages);
  const code = first === 'pob' ? 'BR_PT' : iso2(first).toUpperCase();
  if (!/^[\w-]{8,100}$/.test(apiKey) || !code) return [];
  const params = new URLSearchParams({ api_key: apiKey, subs_per_page: '30', languages: code });
  if (IMDB_RE.test(imdb)) params.set('imdb_id', imdb);
  else if (opts.query) params.set('film_name', opts.query);
  else return [];
  const season = opts.season && opts.season > 0 ? opts.season : 0;
  const episode = opts.episode ?? 1;
  params.set('type', season ? 'tv' : 'movie');
  if (season) {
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
  }>(`${SUBDL_API}/subtitles?${params}`, JSON_HEADERS);
  if (body.status === false) throw new Error(`SubDL: ${body.error ?? 'no answer'}`);

  const out: SubtitleCandidate[] = [];
  for (const item of body.subtitles ?? []) {
    const link = item.url ?? '';
    if (!link.startsWith('/')) continue;
    if (item.language && item.language.toUpperCase() !== code) continue;
    if (season && item.episode != null && Number(item.episode) !== episode) continue;
    out.push({
      id: remoteId('sd', link),
      title: item.release_name || item.name || 'SubDL subtitle',
      language: first || 'en',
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
  const season = opts.season && opts.season > 0 ? opts.season : 0;
  const url = `${TSDB_API}${imdb}${season ? `/season/${season}/episode/${opts.episode ?? 1}` : ''}?lang=${encodeURIComponent(code)}&limit=50`;
  const body = await fetchJson<{
    subtitles?: {
      items?: Array<{
        download_url?: string; release_name?: string; format?: string;
        hearing_impaired?: boolean; ai_transcribed?: boolean; ai?: unknown;
      }>;
    };
  }>(url, JSON_HEADERS, 'TheSubtitleDB');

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

/** Subsource (subsource.net) search with user API key (opaque numeric ids, never embeds key). */
export async function searchSubsource(apiKey: string, opts: Omit<SubSearchOpts, 'query'>): Promise<SubtitleCandidate[]> {
  const imdb = (opts.imdbId ?? '').trim();
  const lang = firstLang(opts.languages) || 'en';
  const code = iso2(lang);
  if (!IMDB_RE.test(imdb) || !code || !/^[\w-]{8,200}$/.test(apiKey)) return [];
  const name = code === 'pb' ? 'brazilian_portuguese' : languageName(code);
  if (!name) return [];
  const season = opts.season && opts.season > 0 ? opts.season : 0;
  const encKey = encodeURIComponent(apiKey);
  const ssCacheKey = `${imdb}:${season}`;
  const cachedId = subsourceIdCache.get(ssCacheKey);
  let movieId = cachedId && Date.now() - cachedId.at < 3600_000 ? cachedId.movieId : -1;
  if (movieId < 0) {
    const searchUrl = `${SUBSOURCE_API}movies/search?searchType=imdb&imdb=${encodeURIComponent(imdb)}${season ? `&type=series&season=${season}` : '&type=movie'}&api_key=${encKey}`;
    const titles = await fetchJson<{ data?: Array<{ movieId?: number; season?: number | null }> }>(searchUrl, JSON_HEADERS, 'Subsource', opts.dispatcher);
    const match = (titles.data ?? []).find((t) => {
      const ts = Number(t.season ?? 0);
      return (season > 0 ? ts === season : !t.season || ts === 0) && Number.isFinite(Number(t.movieId)) && Number(t.movieId) >= 0;
    });
    if (!match) return [];
    movieId = Number(match.movieId);
    if (subsourceIdCache.size >= 256) {
      const oldest = subsourceIdCache.keys().next().value;
      if (oldest !== undefined) subsourceIdCache.delete(oldest);
    }
    subsourceIdCache.set(ssCacheKey, { at: Date.now(), movieId });
  }

  const listUrl = `${SUBSOURCE_API}subtitles?movieId=${movieId}&language=${encodeURIComponent(name)}&limit=100&sort=popular&api_key=${encKey}`;
  const body = await fetchJson<{
    data?: Array<{ subtitleId?: number; releaseInfo?: string[]; files?: number; hearingImpaired?: boolean }>;
  }>(listUrl, JSON_HEADERS, 'Subsource', opts.dispatcher);

  const mine = season > 0 ? episodeName(season, opts.episode ?? 1) : null;
  const out: SubtitleCandidate[] = [];
  for (const item of body.data ?? []) {
    const subtitleId = Number(item.subtitleId);
    if (!Number.isFinite(subtitleId) || subtitleId < 0) continue;
    const info = item.releaseInfo ?? [];
    let release = info[0] ?? '';
    if (mine) {
      let hit = false;
      let other = false;
      for (const n of info) {
        if (mine.test(n)) { hit = true; release = n; }
        else if (ANY_EP_RE.test(n)) other = true;
      }
      if (!hit && (other || Number(item.files ?? 1) < 2)) continue;
    }
    out.push({
      id: `ss:${subtitleId}`,
      title: release || `Subsource ${subtitleId}`,
      language: lang,
      format: 'zip',
      provider: 'subsource',
      ...(item.hearingImpaired ? { hearingImpaired: true } : {})
    });
  }
  return out;
}

/** Keyless OpenSubtitles fallback via Stremio's public OpenSubtitles v3 addon. */
export async function searchOpenSubtitlesAddon(opts: Omit<SubSearchOpts, 'query'>): Promise<SubtitleCandidate[]> {
  const imdb = (opts.imdbId ?? '').trim();
  if (!IMDB_RE.test(imdb)) return [];
  const type = opts.season && opts.season > 0 ? 'series' : 'movie';
  const list = await searchAddon(OPENSUBS_ADDON, { imdb, type, season: opts.season, episode: opts.episode, dispatcher: opts.dispatcher })
    .catch(() => [] as SubtitleCandidate[]);
  if (!list.length) return [];
  const tagged = list.map((s) => ({ ...s, provider: 'opensubtitles-addon' }));
  const wanted = (opts.languages ?? '').split(',').map((x) => iso2(x)).filter(Boolean);
  if (!wanted.length) return tagged;
  const preferred = tagged.filter((s) => wanted.includes(iso2(s.language)) || wanted.includes(s.language.toLowerCase()));
  return preferred.length ? preferred : tagged;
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
  opts?: { allowLoopback?: boolean }
): Promise<string> {
  assertSafeUrl(url, { allowLoopback: opts?.allowLoopback });
  const res = await fetchBuffer(
    url,
    { headers: { 'User-Agent': 'EasyPlay/1.0.0', accept: '*/*', ...headers }, dispatcher, allowLoopback: opts?.allowLoopback },
    32 * 1024 * 1024
  );
  if (res.status >= 400) throw new Error(`Subtitle download failed: HTTP ${res.status}`);
  return subtitleBufferToVttAsync(res.body);
}

export async function downloadRemoteSubtitleVtt(
  url: string,
  headers: Record<string, string> = {},
  dispatcher?: Dispatcher,
  opts?: { allowLoopback?: boolean }
): Promise<string> {
  assertSafeUrl(url, { allowLoopback: opts?.allowLoopback });
  const ref = headers.referer ?? headers.Referer ?? '';
  const ua = headers['user-agent'] ?? headers['User-Agent'] ?? '';
  const key = `url:${url}\0${ref}\0${ua}`;
  return cachedVttFetch(key, () => fetchRemoteSubtitleVttUncached(url, headers, dispatcher, opts));
}

export async function downloadSubsourceVtt(apiKey: string, subtitleId: string): Promise<string> {
  const cleanId = subtitleId.trim();
  if (!/^\d{1,12}$/.test(cleanId)) throw new Error('invalid Subsource subtitle id');
  return cachedVttFetch(`ss:${cleanId}`, () =>
    fetchRemoteSubtitleVttUncached(`${SUBSOURCE_API}subtitles/${cleanId}/download?api_key=${encodeURIComponent(apiKey)}`)
  );
}

export async function downloadSubdlVtt(apiKey: string, link: string): Promise<string> {
  const trimmed = link.trim();
  if (!trimmed || /^https?:\/\//i.test(trimmed) || trimmed.startsWith('//') || trimmed.includes('\\')) {
    throw new Error('invalid SubDL subtitle path');
  }
  const resolved = new URL(trimmed.startsWith('/') ? trimmed : `/${trimmed}`, SUBDL_DL);
  if (resolved.origin !== SUBDL_DL) throw new Error('invalid SubDL subtitle origin');
  const target = resolved.toString();
  return cachedVttFetch(`sd:${target}`, () => fetchRemoteSubtitleVttUncached(target, { 'api-key': apiKey }));
}

export async function downloadSubtitleVtt(apiKey: string, fileId: string): Promise<string> {
  const cleanId = fileId.trim();
  if (!cleanId) throw new Error('invalid OpenSubtitles file id');
  return cachedVttFetch(`os:${cleanId}`, async () => {
    const body = await fetchJson<{ link?: string }>(
      `${API_BASE}/download?file_id=${encodeURIComponent(cleanId)}`,
      { 'Api-Key': apiKey, 'User-Agent': 'EasyPlay v1.0.0', Accept: '*/*' }
    );
    if (!body.link) throw new Error('no download link from OpenSubtitles');
    assertSafeUrl(body.link, { allowLoopback: false });
    const fileRes = await fetchBuffer(body.link, { allowLoopback: false }, 32 * 1024 * 1024);
    if (fileRes.status >= 400) throw new Error(`Subtitle download failed: HTTP ${fileRes.status}`);
    return subtitleBufferToVttAsync(fileRes.body);
  });
}

export function iso2(os: string): string {
  const c = (os ?? '').trim().toLowerCase();
  if (ISO3_TO_2[c]) return ISO3_TO_2[c];
  return c.length === 2 ? c : '';
}

function languageName(code: string): string {
  try {
    return (DISPLAY_NAMES?.of(code) ?? '').toLowerCase().replace(/\s+/g, '_');
  } catch {
    return '';
  }
}

const remoteId = (prefix: string, url: string): string =>
  `${prefix}:${Buffer.from(url, 'utf8').toString('base64url')}`;

const ASS_DETECT_RE = /\[Script Info\]|^Dialogue:/im;

/** Convert SRT/ASS/SSA/VTT text to WebVTT, using native Rust accelerators when available. */
export function convertSubtitleTextToVtt(text: string): string {
  const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const trimmed = body.replace(/^\s+/, '');
  if (/^WEBVTT\b/.test(trimmed)) return trimmed;
  const native = getNativeAddon();
  if (ASS_DETECT_RE.test(body)) {
    if (native?.assToVttNative) {
      try { return native.assToVttNative(body); } catch { /* fall back to JS */ }
    }
    return assToVtt(body);
  }
  if (native?.srtToVttNative) {
    try { return native.srtToVttNative(body); } catch { /* fall back to JS */ }
  }
  return srtToVtt(body);
}

export function decodeSubtitle(buf: Buffer): string {
  if (buf.length > 1 && buf[0] === 0xff && buf[1] === 0xfe) return UTF16LE_DECODER.decode(buf.subarray(2));
  if (buf.length > 1 && buf[0] === 0xfe && buf[1] === 0xff) return UTF16BE_DECODER.decode(buf.subarray(2));
  try { return UTF8_FATAL_DECODER.decode(buf).replace(/^\uFEFF/, ''); }
  catch { return WIN1252_DECODER.decode(buf); }
}

export function subtitleBufferToVtt(buf: Buffer): string {
  const data = buf.length > 1 && buf[0] === 0x1f && buf[1] === 0x8b
    ? zlib.gunzipSync(buf, { maxOutputLength: GUNZIP_MAX_BYTES })
    : buf;
  const isZip = data.length > 4 && data[0] === 0x50 && data[1] === 0x4b;
  const entry = isZip ? firstSubtitleEntry(data) : null;
  const text = isZip ? (entry ? decodeSubtitle(entry.data) : '') : decodeSubtitle(data);
  if (!text.trim()) throw new Error('the subtitle file is empty');
  return convertSubtitleTextToVtt(text) || subtitleToVtt(text);
}

/** Async non-blocking subtitle buffer decompression/unzip + WebVTT conversion. */
export async function subtitleBufferToVttAsync(buf: Buffer): Promise<string> {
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
  const entry = isZip ? await firstSubtitleEntryAsync(data) : null;
  const text = isZip ? (entry ? decodeSubtitle(entry.data) : '') : decodeSubtitle(data);
  if (!text.trim()) throw new Error('the subtitle file is empty');
  return convertSubtitleTextToVtt(text) || subtitleToVtt(text);
}

function episodeName(season: number, episode: number): RegExp {
  return new RegExp(
    `s0*${season}[ ._-]*e0*${episode}(?!\\d)|(?<!\\d)${season}x0*${episode}(?!\\d)|(?:^|[ ._(\\[-])e(?:p(?:isode)?)?[ ._-]*0*${episode}(?!\\d)|^0*${episode}(?!\\d)[ ._-]`,
    'i'
  );
}
