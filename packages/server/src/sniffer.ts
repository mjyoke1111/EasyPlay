import { isStoryboardSubtitleUrl, isTrailerOrPromoUrl, type SiteSubtitle } from '@easyplay/core';
import { streamRequest, type Logger } from './util';
import { isBlockedUrlTarget } from './ssrf';

export interface SniffHit {
  url: string;
  dash: boolean;
  master: boolean;
  headers: Record<string, string>;
  subtitle?: boolean;
}

const PROMO = /(?:^|[/._-])(promo|promos|preroll|pre-roll|bumper|bumpers|trailer|trailers|teaser|teasers|preview|previews|sample|samples|featurette|clip)(?:[/._-]|$)/i;
const CARRIED = /[?&][^=&]+=(https?(?::|%3A)[^&]+)/i;
const MEDIA = /\.(m3u8|mpd|flv|vtt|srt|ass|ssa)$/i;
const PROG_VIDEO_EXT = /\.(mp4|mkv|webm|mov|avi|m4v)$/;
const NON_VIDEO_EXT = /\.(vtt|srt|ass|ssa|png|jpe?g|webp|gif|svg|css|js)$/i;
const SUB_TWO_RE = /(?:^|[._/(-])([a-z]{2})(?:[._)-]|$)/i;
const MASTER_HINT_RE = /(?:^|[^a-z0-9])(master|playlist|index)(?:[^a-z0-9]|$)/i;
const STALE_MS = 90_000;

export const MIN_MOVIE_BYTES = Number(process.env.EASYPLAY_MP4_MIN_BYTES ?? 15_000_000);

function plain(url: string): string {
  const q = url.indexOf('?');
  const h = url.indexOf('#');
  const end = q >= 0 && h >= 0 ? Math.min(q, h) : q >= 0 ? q : h >= 0 ? h : url.length;
  return url.slice(0, end);
}

export function sniffPath(url: string): string {
  let u = url;
  if (!MEDIA.test(plain(url))) {
    const m = CARRIED.exec(url);
    if (m) {
      try {
        const inner = decodeURIComponent(m[1]);
        if (inner.startsWith('http')) u = inner;
      } catch { /* keep outer */ }
    }
  }
  return plain(u).toLowerCase();
}

const folder = (url: string): string => { const p = sniffPath(url); return p.slice(0, p.lastIndexOf('/') + 1); };
const related = (a: string, b: string): boolean => a.startsWith(b) || b.startsWith(a);

/** Probe a plain MP4/video URL via Range: bytes=0-0 (SSRF-guarded); true when total size >= MIN_MOVIE_BYTES. */
export async function wholeMovie(
  url: string,
  headers: Record<string, string> = {},
  timeoutMs = 8000,
  opts?: { allowLoopback?: boolean }
): Promise<boolean> {
  if (isBlockedUrlTarget(url, { allowLoopback: opts?.allowLoopback })) return false;
  try {
    const res = await streamRequest(url, {
      method: 'GET',
      headers: { ...headers, range: 'bytes=0-0' },
      timeoutMs,
      allowLoopback: opts?.allowLoopback
    });
    const range = res.headers.get('content-range');
    const size = range?.includes('/')
      ? Number(range.slice(range.lastIndexOf('/') + 1).trim()) || 0
      : Number(res.headers.get('content-length') ?? 0) || 0;
    try { await res.body?.cancel(); } catch { /* ignore */ }
    return size >= MIN_MOVIE_BYTES;
  } catch {
    return false;
  }
}

const SUB_LANG_NAMES: Array<[RegExp, string]> = [
  [/\benglish\b|\beng\b/i, 'en'], [/\bspanish\b|\bespa[nñ]ol\b|\bspa\b/i, 'es'],
  [/\barabic\b|\bara\b/i, 'ar'], [/\bhindi\b|\bhin\b/i, 'hi'],
  [/\bfrench\b|\bfran[cç]ais\b|\bfre\b|\bfra\b/i, 'fr'], [/\bgerman\b|\bdeutsch\b|\bger\b|\bdeu\b/i, 'de'],
  [/\bportuguese\b|\bportugu[eê]s\b|\bpor\b|\bpob\b/i, 'pt'], [/\bindonesian\b|\bbahasa indonesia\b|\bind\b/i, 'id'],
  [/\bjapanese\b|\bjpn\b/i, 'ja'], [/\bkorean\b|\bkor\b/i, 'ko'],
  [/\bchinese\b|\bmandarin\b|\bcantonese\b|\bchi\b|\bzho\b/i, 'zh'], [/\brussian\b|\brus\b/i, 'ru'],
  [/\bturkish\b|\bt[uü]rk[cç]e\b|\btur\b/i, 'tr'], [/\bitalian\b|\bitaliano\b|\bita\b/i, 'it'],
  [/\bdutch\b|\bnederlands\b|\bdut\b|\bnld\b/i, 'nl'], [/\bpolish\b|\bpolski\b|\bpol\b/i, 'pl'],
  [/\bvietnamese\b|\bvie\b/i, 'vi'], [/\bthai\b|\btha\b/i, 'th'],
  [/\bsinhal(?:a|ese)\b|\bsin\b/i, 'si'], [/\btamil\b|\btam\b/i, 'ta'],
  [/\btelugu\b|\btel\b/i, 'te'], [/\bbengali\b|\bbangla\b|\bben\b/i, 'bn'],
  [/\burdu\b|\burd\b/i, 'ur'], [/\bmalay\b|\bmay\b|\bmsa\b/i, 'ms'],
  [/\bswedish\b|\bsve\b|\bswe\b/i, 'sv'], [/\bgreek\b|\bell\b|\bgre\b/i, 'el'],
  [/\bhebrew\b|\bheb\b/i, 'he'], [/\bpersian\b|\bfarsi\b|\bper\b|\bfas\b/i, 'fa'],
  [/\bukrainian\b|\bukr\b/i, 'uk'], [/\bromanian\b|\brum\b|\bron\b/i, 'ro'],
  [/\bczech\b|\bcze\b|\bces\b/i, 'cs'], [/\bhungarian\b|\bhun\b/i, 'hu'],
  [/\bdanish\b|\bdan\b/i, 'da'], [/\bfinnish\b|\bfin\b/i, 'fi'], [/\bnorwegian\b|\bnor\b/i, 'no']
];
const SUB_TWO_LETTER = new Set(SUB_LANG_NAMES.map(([, c]) => c));

export function inferSubtitleLang(label: string, url: string): string {
  const sample = `${label} ${sniffPath(url).split('/').pop() ?? ''}`;
  for (const [re, code] of SUB_LANG_NAMES) if (re.test(sample)) return code;
  const m = SUB_TWO_RE.exec(sample);
  return m && SUB_TWO_LETTER.has(m[1].toLowerCase()) ? m[1].toLowerCase() : '';
}

/** Captures HLS/DASH/plain-movie video streams and site subtitles observed during browsing. */
export class Sniffer {
  private manifests: SniffHit[] = [];
  private siteSubs: SiteSubtitle[] = [];
  private stale: string[] = [];
  private staleAt = 0;
  private armed = true;
  private handed = '';
  private key = '';
  private probed = new Set<string>();

  constructor(_log?: Logger) {}

  page(url: string): void {
    const k = sniffPath(url);
    if (k === this.key) return;
    this.key = k;
    if (!this.handed) this.fresh();
    else this.switching();
  }

  fresh(): void {
    this.manifests = [];
    this.siteSubs = [];
    this.probed.clear();
    this.armed = true;
    this.handed = '';
  }

  switching(): void {
    this.stale = this.manifests.map((h) => sniffPath(h.url));
    if (this.handed) this.stale.push(this.handed);
    this.staleAt = Date.now();
    this.fresh();
  }

  rearm(): void {
    this.armed = true;
    this.handed = '';
  }

  private isStale(url: string): boolean {
    if (!this.stale.length) return false;
    if (Date.now() - this.staleAt > STALE_MS) { this.stale = []; return false; }
    const p = sniffPath(url);
    for (const s of this.stale) {
      if (!s.endsWith('/')) { if (s === p) return true; }
      else if (p.startsWith(s) && s.indexOf('/', s.indexOf('//') + 2) < s.length - 1) return true;
    }
    return false;
  }

  handedOff(h: SniffHit): void {
    this.stale = [];
    this.armed = false;
    this.handed = folder(h.url);
  }

  request(
    url: string,
    headers: Record<string, string> = {},
    onPlainMovie?: (hit: SniffHit) => void,
    opts?: { allowLoopback?: boolean }
  ): void {
    const p = sniffPath(url);
    if (p.endsWith('.m3u8') || p.endsWith('.mpd') || p.endsWith('.flv')) {
      this.manifest(url, p.endsWith('.mpd'), headers);
    } else if ((p.endsWith('.mp4') || p.endsWith('.mkv') || p.endsWith('.webm')) && onPlainMovie && !this.probed.has(url)) {
      this.probed.add(url);
      if (PROMO.test(p) || isTrailerOrPromoUrl(url)) return;
      void wholeMovie(url, headers, 8000, opts).then((isMovie) => {
        if (!isMovie) return;
        this.manifest(url, false, headers);
        const best = this.best();
        if (best) onPlainMovie(best);
      });
    } else if (p.endsWith('.vtt') || p.endsWith('.srt') || p.endsWith('.ass') || p.endsWith('.ssa')) {
      this.subtitle(url);
    }
  }

  subtitle(url: string, label = ''): void {
    if (!/^https?:\/\//i.test(url) || isStoryboardSubtitleUrl(url, label)) return;
    const cleanLabel = label.trim();
    const fallback = decodeURIComponent(sniffPath(url).split('/').pop() || 'Subtitle');
    const lang = inferSubtitleLang(cleanLabel, url) || undefined;
    const existing = this.siteSubs.find((s) => s.url === url);
    if (existing) {
      if (cleanLabel && (!existing.label || existing.label === fallback)) existing.label = cleanLabel;
      if (lang && !existing.lang) existing.lang = lang;
      return;
    }
    if (this.siteSubs.length >= 16) return;
    this.siteSubs.push({ url, label: cleanLabel || fallback, ...(lang ? { lang } : {}) });
  }

  noteMovieSize(url: string, sizeBytes: number, headers: Record<string, string> = {}): boolean {
    if (sizeBytes < MIN_MOVIE_BYTES || PROMO.test(sniffPath(url)) || isTrailerOrPromoUrl(url)) return false;
    this.probed.add(url);
    this.manifest(url, false, headers);
    return true;
  }

  confirmedVideo(
    url: string,
    headers: Record<string, string> = {},
    opts?: { sizeBytes?: number; durationSec?: number }
  ): boolean {
    if (!/^https?:\/\//i.test(url)) return false;
    const p = sniffPath(url);
    if (PROMO.test(p) || NON_VIDEO_EXT.test(p) || isTrailerOrPromoUrl(url)) return false;
    const dur = opts?.durationSec;
    if (typeof dur === 'number' && Number.isFinite(dur) && dur > 0 && dur < 300) return false;
    if (PROG_VIDEO_EXT.test(p)) {
      const sz = opts?.sizeBytes ?? 0;
      if (!(sz >= MIN_MOVIE_BYTES) && !this.probed.has(url)) return false;
    }
    this.probed.add(url);
    this.manifest(url, p.endsWith('.mpd'), headers);
    return true;
  }

  manifest(url: string, dash: boolean, headers: Record<string, string> = {}, isMaster?: boolean): void {
    const p = sniffPath(url);
    if (PROMO.test(p) || isTrailerOrPromoUrl(url) || this.manifests.length >= 20) return;
    try { if (!new URL(url).hostname) return; } catch { return; }
    if (this.isStale(url) || this.manifests.some((h) => h.url === url)) return;
    if (!this.armed && this.handed && !related(this.handed, folder(url))) this.fresh();
    const fname = p.split('/').pop() ?? '';
    const master = !dash && (Boolean(isMaster) || MASTER_HINT_RE.test(fname));
    this.manifests.push({ url, dash, master, headers: { ...headers } });
  }

  allManifests(): SniffHit[] {
    return this.manifests.map((h) => ({ ...h, headers: { ...h.headers } }));
  }

  subtitles(): SiteSubtitle[] {
    return this.siteSubs.map((s) => ({ ...s }));
  }

  /** HLS before DASH; among HLS the newest master playlist, else the first asked for. */
  best(): SniffHit | null {
    let first: SniffHit | null = null;
    let master: SniffHit | null = null;
    let dash: SniffHit | null = null;
    for (const h of this.manifests) {
      if (h.dash) { dash ??= h; continue; }
      first ??= h;
      if (h.master) master = h;
    }
    return master ?? first ?? dash;
  }
}
