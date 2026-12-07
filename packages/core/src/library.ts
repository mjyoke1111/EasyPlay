/** Continue-watching title normalization, audio-label matching, and episode helpers (ES2017/Chrome 63 safe). */

const EP_TEXT = /\b(?:S(\d{1,2})\s*[:.x-]?\s*E(\d{1,4})|Season\s*(\d{1,3})\W*Episode\s*(\d{1,5})|(?:Episode|Ep\.?)\s*(\d{1,5}))\b/i;
const EP_TEXT_G = /\b(?:S\d{1,2}\s*[:.x-]?\s*E\d{1,4}|Season\s*\d{1,3}\W*Episode\s*\d{1,5}|(?:Episode|Ep\.?)\s*\d{1,5})\b/gi;
const GENERIC = /^(watch|free|online|hd|movies?|films?|tv|shows?|series|anime|dramas?|cartoons?|stream(ing)?|and|for|in|[,&|·:\s-])+$/i;
const JUNK_TAIL = /\s+(online|free|hd|streaming|full movie|for free|eng(lish)? sub(bed)?|subbed|dubbed)\b.*$/i;
const YEAR = /\s*[([]\d{4}[)\]]$/;
const YEAR_ALL = /[([]\d{4}[)\]]/g;
const SPLIT_SEP = /\s+[|–—•·-]\s+/;
const LEADING_WATCH = /^(?:watch|stream)\s+/i;
const TRAILING_SEP = /[\s:,|–-]+$/;
const LATIN_MARKS = /[\u0300-\u036f]/g;
const NON_ASCII = /[^\x00-\x7f]/;
const NON_TITLE_WORD = /[\s\u0021-\u002f\u003a-\u0040\u005b-\u0060\u007b-\u007e\u00a0-\u00bf\u2000-\u206f\u3000-\u303f\uff00-\uff0f\uff1a-\uff20\uff3b-\uff40\uff5b-\uff65]+/g;
const NON_AUDIO_LETTER = /[\s0-9\u0021-\u002f\u003a-\u0040\u005b-\u0060\u007b-\u007e\u00a0-\u00bf\u2000-\u206f\u3000-\u303f\uff00-\uff0f\uff1a-\uff20\uff3b-\uff40\uff5b-\uff65]+/;

const BASE_AUDIO_WORDS =
  'sub subs subbed dub dubs dubbed raw original multi dual softsub hardsub english spanish espanol español latino latin castilian castellano french français francais german deutsch italian italiano portuguese português portugues brazilian russian русский arabic العربية hindi हिन्दी japanese 日本語 korean 한국어 chinese 中文 mandarin cantonese turkish türkçe turkce polish polski dutch nederlands flemish swedish svenska danish dansk norwegian norsk finnish suomi thai ไทย vietnamese tiếng indonesian bahasa malay melayu bengali bangla বাংলা tamil தமிழ் telugu తెలుగు malayalam മലയാളം marathi मराठी gujarati ગુજરાતી punjabi ਪੰਜਾਬੀ urdu اردو persian farsi فارسی hebrew עברית greek ελληνικά czech čeština hungarian magyar romanian română ukrainian українська bulgarian български croatian hrvatski serbian српски slovak slovenian sinhala සිංහල filipino tagalog catalan american british mexican indian european';
const ISO2_LANGS = 'ar bg bn ca cs da de el en es et fa fi fil fr gu he hi hr hu id it ja kn ko lt lv ml mr ms nl no pa pl pt ro ru si sk sl sq sr sv ta te th tl tr uk ur vi zh'.split(' ');

export function episodeInTitle(title: string): string {
  const m = EP_TEXT.exec(title ?? '');
  if (!m) return '';
  if (m[1] != null) return `S${Number(m[1])} E${Number(m[2])}`;
  return m[3] != null ? `S${Number(m[3])} E${Number(m[4])}` : `E${Number(m[5])}`;
}

export function stripEpisode(title: string): string {
  return (title ?? '').replace(EP_TEXT_G, '').replace(TRAILING_SEP, '').trim();
}

export function cleanSiteTitle(rawTitle: string, site?: string): string {
  const raw = (rawTitle ?? '').trim();
  if (!raw) return '';
  const lowSite = site ? site.toLowerCase() : '';
  let best = '';
  for (const part of raw.split(SPLIT_SEP)) {
    const p = part.trim();
    if (p && (!lowSite || !p.toLowerCase().includes(lowSite))) { best = p; break; }
  }
  return (best || raw).replace(LEADING_WATCH, '').replace(JUNK_TAIL, '').trim();
}

export function continueTitle(rawTitle: string, site?: string): string {
  const title = stripEpisode(cleanSiteTitle(rawTitle, site)).replace(YEAR, '').trim();
  if (title.length < 2 || (site && title.toLowerCase() === site.toLowerCase())) return '';
  return GENERIC.test(title) ? '' : title;
}

const ASCII_NON_TITLE_WORD = /[^a-z0-9]+/g;
const PROTO_RE = /^https?:\/\//i;

export function titleKey(title: string): string {
  let s = title ?? '';
  if (!s) return '';
  const nonAscii = NON_ASCII.test(s);
  if (nonAscii) s = s.normalize('NFD').replace(LATIN_MARKS, '');
  s = s.toLowerCase();
  if (s.indexOf('(') !== -1 || s.indexOf('[') !== -1) s = s.replace(YEAR_ALL, ' ');
  return s.replace(nonAscii ? NON_TITLE_WORD : ASCII_NON_TITLE_WORD, ' ').trim();
}

export function sameTitle(a: string, b: string): boolean {
  const ka = titleKey(a);
  return ka.length > 0 && ka === titleKey(b);
}

export function episodeLabel(season?: number, episode?: number): string {
  if (episode == null) return 'Movie';
  return season != null && season > 0 ? `S${season}E${episode}` : `E${episode}`;
}

export function siteStem(hostOrUrl: string): string {
  let s = (hostOrUrl ?? '').trim().toLowerCase();
  if (!s) return '';
  if (s.startsWith('http://') || s.startsWith('https://')) {
    try { s = new URL(s).hostname.toLowerCase(); } catch { s = s.replace(PROTO_RE, '').split('/')[0]; }
  }
  if (s.startsWith('www.')) s = s.slice(4);
  const colon = s.indexOf(':');
  if (colon !== -1) s = s.slice(0, colon);
  const dot = s.lastIndexOf('.');
  return dot > 0 ? s.slice(0, dot) : s;
}

let audioWordsCache: Set<string> | null = null;
function buildAudioWords(): Set<string> {
  if (audioWordsCache) return audioWordsCache;
  const words = new Set<string>(BASE_AUDIO_WORDS.split(' '));
  try {
    const DN = (Intl as unknown as { DisplayNames?: new (locales: string[], opts: { type: 'language' }) => { of(code: string): string | undefined } }).DisplayNames;
    if (DN) {
      const en = new DN(['en'], { type: 'language' });
      for (const code of ISO2_LANGS) {
        const nameEn = en.of(code);
        if (nameEn) for (const part of nameEn.toLowerCase().split(NON_AUDIO_LETTER)) if (part.length > 3) words.add(part);
        try {
          const nat = new DN([code], { type: 'language' }).of(code);
          if (nat) for (const part of nat.toLowerCase().split(NON_AUDIO_LETTER)) if (part.length > 2) words.add(part);
        } catch {}
      }
    }
  } catch {}
  return (audioWordsCache = words);
}

export function isAudioLabel(label: string): boolean {
  if (!label) return false;
  const words = buildAudioWords();
  const low = label.toLowerCase();
  if (words.has(low)) return true;
  let start = -1;
  for (let i = 0; i <= low.length; i++) {
    const c = i < low.length ? low.charCodeAt(i) : 32;
    const isSep = c < 128
      ? (c < 97 || c > 122)
      : (c <= 191 ||
        (c >= 0x2000 && c <= 0x206f) || (c >= 0x3000 && c <= 0x303f) ||
        (c >= 0xff00 && c <= 0xff0f) || (c >= 0xff1a && c <= 0xff20) ||
        (c >= 0xff3b && c <= 0xff40) || (c >= 0xff5b && c <= 0xff65));
    if (isSep) {
      if (start >= 0) { if (words.has(low.slice(start, i))) return true; start = -1; }
    } else if (start < 0) start = i;
  }
  return false;
}

export function nextEpisodeAfter(
  episodes: Array<{ season: number; number: number }>,
  season?: number,
  episode?: number
): { season: number; number: number } | null {
  if (!episodes.length || season == null || episode == null) return null;
  let bestS = Infinity, bestE = Infinity;
  for (let i = 0; i < episodes.length; i++) {
    const e = episodes[i];
    if (e.season > season || (e.season === season && e.number > episode)) {
      if (e.season < bestS || (e.season === bestS && e.number < bestE)) {
        bestS = e.season;
        bestE = e.number;
      }
    }
  }
  return bestS !== Infinity ? { season: bestS, number: bestE } : null;
}
