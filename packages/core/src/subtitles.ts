import { convertSubtitleTextToVtt } from './parsers';

export interface VttCue {
  start: number;
  end: number;
  text: string;
}

export interface SubtitleItem {
  id: string;
  provider: 'opensubtitles' | 'subdl' | 'subsource' | 'subtitledb' | 'stremio' | 'wyzie';
  lang: string;
  label: string;
  url?: string;
  fileId?: string;
  release?: string;
  hearingImpaired?: boolean;
  aiTranslated?: boolean;
  fps?: number;
  downloads?: number;
  rating?: number;
  season?: number;
  episode?: number;
}

export interface SubtitleSearchOptions {
  imdbId?: string;
  tmdbId?: string | number;
  type?: 'movie' | 'series';
  season?: number;
  episode?: number;
  absoluteEpisode?: number;
  query?: string;
  languages?: string[];
}

export interface SubtitleConvertHooks {
  srtToVtt?: (s: string) => string;
  assToVtt?: (s: string) => string;
}

const HTTP_URL_RE = /^https?:\/\//i;
const SUB_URL_EXT_RE = /\.(?:vtt|srt|ass|ssa|sub|ttml|dfxp)(?:$|[?#&])/i;
const STORYBOARD_SUB_RE = /(?:^|[/._-])(?:storyboard|sprite|sprites|thumb|thumbs|thumbnail|thumbnails|trickplay|bif|preview|previews|seek|vtt-thumb|tiles)(?:$|[/_.-])/i;
const ALLOWED_VTT_TAG_RE = /^<\/?(?:b|i|u|ruby|rt|c(?:\.[a-z0-9_-]+)*|v(?:\s+[^>]*)?|lang\s+[^>]*)>$/i;
const ANY_TAG_RE = /<[^>]+>/g;
const SRT_TIME_RE = /^(\d{1,2}):(\d{2}):(\d{2})[,.:](\d{1,3})\s*-->\s*(\d{1,2}):(\d{2}):(\d{2})[,.:](\d{1,3})(.*)$/;
const VTT_TIME_RE = /^((?:\d{1,2}:)?\d{2}:\d{2}[.,]\d{1,3})\s*-->\s*((?:\d{1,2}:)?\d{2}:\d{2}[.,]\d{1,3})/;
const ASS_VEC_RE = /\\p[1-9]/i;
const ASS_TAG_RE = /\{[^}]*\}/g;
const MICRODVD_LINE_RE = /^\{(\d+)\}\{(\d+)\}(.+)$/;
const SUBVIEWER_TIME_RE = /^(\d{2}):(\d{2}):(\d{2})\.(\d{2}),(\d{2}):(\d{2}):(\d{2})\.(\d{2})$/;
const TTML_P_RE = /<p\b([^>]*)>([\s\S]*?)<\/p>/gi;
const TTML_BEGIN_RE = /\bbegin\s*=\s*"([^"]+)"/i;
const TTML_END_RE = /\bend\s*=\s*"([^"]+)"/i;
const TTML_DUR_RE = /\bdur\s*=\s*"([^"]+)"/i;
const CRLF_RE = /\r\n?/g;
const FLEX_UNIT_RE = /^(\d+(?:\.\d+)?)(ms|s|m|h)$/i;
const FLEX_TIME_RE = /^(?:(\d{1,2}):)?(\d{2}):(\d{2})(?:[.,:](\d{1,3}))?$/;
const ASS_TAG_ANY_RE = /\{[^}]*\}/;
const SRT_INDEX_LINE_RE = /^\d+\s*$/gm;
const VTT_HEAD_TIMING_RE = /^\d{2}:\d{2}:\d{2}\.\d{3}\s*-->/;
const NOTE_BLOCK_RE = /^(?:NOTE|STYLE|REGION)(?:\s|$)/;

function normalizeNewlines(s: string): string {
  return s.indexOf('\r') === -1 ? s : s.replace(CRLF_RE, '\n');
}

// ISO 639-2T / 639-2B bibliographic + aliases -> canonical ISO 639-1 (preserving pt-br, zh-tw, zh-cn)
const LANG_TO_CANON: Record<string, string> = {
  en: 'en', eng: 'en', english: 'en',
  es: 'es', spa: 'es', spanish: 'es', espanol: 'es', castellano: 'es',
  fr: 'fr', fra: 'fr', fre: 'fr', french: 'fr', francais: 'fr',
  de: 'de', deu: 'de', ger: 'de', german: 'de', deutsch: 'de',
  it: 'it', ita: 'it', italian: 'it', italiano: 'it',
  pt: 'pt', por: 'pt', portuguese: 'pt', portugues: 'pt',
  pb: 'pt-br', pob: 'pt-br', 'pt-br': 'pt-br', 'pt_br': 'pt-br', brazilian: 'pt-br',
  ru: 'ru', rus: 'ru', russian: 'ru',
  ar: 'ar', ara: 'ar', arabic: 'ar',
  zh: 'zh', zho: 'zh', chi: 'zh', chinese: 'zh', mandarin: 'zh',
  'zh-cn': 'zh-cn', 'zh_cn': 'zh-cn', zhs: 'zh-cn', chs: 'zh-cn', sc: 'zh-cn', simplified: 'zh-cn',
  'zh-tw': 'zh-tw', 'zh_tw': 'zh-tw', zht: 'zh-tw', cht: 'zh-tw', tc: 'zh-tw', traditional: 'zh-tw',
  ja: 'ja', jpn: 'ja', japanese: 'ja',
  ko: 'ko', kor: 'ko', korean: 'ko',
  hi: 'hi', hin: 'hi', hindi: 'hi',
  tr: 'tr', tur: 'tr', turkish: 'tr',
  nl: 'nl', nld: 'nl', dut: 'nl', dutch: 'nl',
  pl: 'pl', pol: 'pl', polish: 'pl',
  sv: 'sv', swe: 'sv', swedish: 'sv',
  da: 'da', dan: 'da', danish: 'da',
  no: 'no', nor: 'no', nob: 'no', nno: 'no', norwegian: 'no',
  fi: 'fi', fin: 'fi', finnish: 'fi',
  cs: 'cs', ces: 'cs', cze: 'cs', czech: 'cs',
  sk: 'sk', slk: 'sk', slo: 'sk', slovak: 'sk',
  hu: 'hu', hun: 'hu', hungarian: 'hu',
  ro: 'ro', ron: 'ro', rum: 'ro', romanian: 'ro',
  bg: 'bg', bul: 'bg', bulgarian: 'bg',
  el: 'el', ell: 'el', gre: 'el', greek: 'el',
  he: 'he', heb: 'he', hebrew: 'he', iw: 'he',
  fa: 'fa', fas: 'fa', per: 'fa', persian: 'fa', farsi: 'fa',
  uk: 'uk', ukr: 'uk', ukrainian: 'uk',
  hr: 'hr', hrv: 'hr', croatian: 'hr',
  sr: 'sr', srp: 'sr', serbian: 'sr',
  sl: 'sl', slv: 'sl', slovenian: 'sl',
  id: 'id', ind: 'id', indonesian: 'id',
  ms: 'ms', msa: 'ms', may: 'ms', malay: 'ms',
  vi: 'vi', vie: 'vi', vietnamese: 'vi',
  th: 'th', tha: 'th', thai: 'th',
  bn: 'bn', ben: 'bn', bengali: 'bn',
  ur: 'ur', urd: 'ur', urdu: 'ur',
  ta: 'ta', tam: 'ta', tamil: 'ta',
  te: 'te', tel: 'te', telugu: 'te',
  ml: 'ml', mal: 'ml', malayalam: 'ml',
  tl: 'tl', tgl: 'tl', fil: 'tl', tagalog: 'tl', filipino: 'tl',
  ca: 'ca', cat: 'ca', catalan: 'ca',
  et: 'et', est: 'et', estonian: 'et',
  lv: 'lv', lav: 'lv', latvian: 'lv',
  lt: 'lt', lit: 'lt', lithuanian: 'lt',
  is: 'is', isl: 'is', ice: 'is', icelandic: 'is',
  mk: 'mk', mkd: 'mk', mac: 'mk', macedonian: 'mk',
  sq: 'sq', sqi: 'sq', alb: 'sq', albanian: 'sq',
  hy: 'hy', hye: 'hy', arm: 'hy', armenian: 'hy',
  ka: 'ka', kat: 'ka', geo: 'ka', georgian: 'ka',
  eu: 'eu', eus: 'eu', baq: 'eu', basque: 'eu',
  my: 'my', mya: 'my', bur: 'my', burmese: 'my',
  cy: 'cy', cym: 'cy', wel: 'cy', welsh: 'cy',
  bs: 'bs', bos: 'bs', bosnian: 'bs',
  gl: 'gl', glg: 'gl', galician: 'gl',
  af: 'af', afr: 'af', afrikaans: 'af',
  sw: 'sw', swa: 'sw', swahili: 'sw'
};

const CANON_TO_SUBDL: Record<string, string> = {
  'pt-br': 'BR_PT', 'zh-cn': 'ZH', 'zh-tw': 'ZH_BG'
};

const CANON_TO_SUBSOURCE: Record<string, string> = {
  en: 'english', es: 'spanish', fr: 'french', de: 'german', it: 'italian',
  pt: 'portuguese', 'pt-br': 'brazillian-portuguese', ru: 'russian', ar: 'arabic',
  zh: 'chinese', 'zh-cn': 'chinese-bg-code', 'zh-tw': 'chinese-bg-code',
  ja: 'japanese', ko: 'korean', hi: 'hindi', tr: 'turkish', nl: 'dutch',
  pl: 'polish', sv: 'swedish', da: 'danish', no: 'norwegian', fi: 'finnish',
  cs: 'czech', sk: 'slovak', hu: 'hungarian', ro: 'romanian', bg: 'bulgarian',
  el: 'greek', he: 'hebrew', fa: 'farsi-persian', uk: 'ukrainian',
  hr: 'croatian', sr: 'serbian', sl: 'slovenian', id: 'indonesian',
  ms: 'malay', vi: 'vietnamese', th: 'thai', bn: 'bengali', ur: 'urdu',
  ta: 'tamil', te: 'telugu', ml: 'malayalam', tl: 'tagalog', ca: 'catalan',
  et: 'estonian', lv: 'latvian', lt: 'lithuanian', is: 'icelandic',
  mk: 'macedonian', sq: 'albanian', hy: 'armenian', ka: 'georgian', bs: 'bosnian'
};

const CANON_TO_LABEL: Record<string, string> = {
  en: 'English', es: 'Spanish', fr: 'French', de: 'German', it: 'Italian',
  pt: 'Portuguese', 'pt-br': 'Portuguese (BR)', ru: 'Russian', ar: 'Arabic',
  zh: 'Chinese', 'zh-cn': 'Chinese (S)', 'zh-tw': 'Chinese (T)',
  ja: 'Japanese', ko: 'Korean', hi: 'Hindi', tr: 'Turkish', nl: 'Dutch',
  pl: 'Polish', sv: 'Swedish', da: 'Danish', no: 'Norwegian', fi: 'Finnish',
  cs: 'Czech', sk: 'Slovak', hu: 'Hungarian', ro: 'Romanian', bg: 'Bulgarian',
  el: 'Greek', he: 'Hebrew', fa: 'Persian', uk: 'Ukrainian', hr: 'Croatian',
  sr: 'Serbian', sl: 'Slovenian', id: 'Indonesian', ms: 'Malay', vi: 'Vietnamese',
  th: 'Thai', bn: 'Bengali', ur: 'Urdu', ta: 'Tamil', te: 'Telugu',
  ml: 'Malayalam', tl: 'Filipino', ca: 'Catalan', et: 'Estonian', lv: 'Latvian',
  lt: 'Lithuanian', is: 'Icelandic', mk: 'Macedonian', sq: 'Albanian',
  hy: 'Armenian', ka: 'Georgian', bs: 'Bosnian'
};

const CANON_CHARSET: Record<string, string> = {
  ar: 'windows-1256', fa: 'windows-1256', ur: 'windows-1256',
  ru: 'windows-1251', uk: 'windows-1251', bg: 'windows-1251', sr: 'windows-1251', mk: 'windows-1251',
  he: 'windows-1255',
  el: 'windows-1253',
  tr: 'windows-1254',
  pl: 'windows-1250', cs: 'windows-1250', sk: 'windows-1250', hu: 'windows-1250', ro: 'windows-1250', hr: 'windows-1250', sl: 'windows-1250', bs: 'windows-1250',
  zh: 'gb18030', 'zh-cn': 'gb18030', 'zh-tw': 'big5',
  ja: 'shift_jis',
  ko: 'euc-kr'
};

const SUB_NAME_TOKENS: Array<[RegExp, string]> = [
  [/\b(?:brazilian|pt[._-]?br|pob)\b/i, 'pt-br'],
  [/\b(?:simplified|zh[._-]?cn|chs|zhs)\b/i, 'zh-cn'],
  [/\b(?:traditional|zh[._-]?tw|cht|zht)\b/i, 'zh-tw'],
  [/\b(?:english|eng)\b/i, 'en'],
  [/\b(?:spanish|espanol|castellano|spa)\b/i, 'es'],
  [/\b(?:french|francais|fra|fre)\b/i, 'fr'],
  [/\b(?:german|deutsch|deu|ger)\b/i, 'de'],
  [/\b(?:italian|italiano|ita)\b/i, 'it'],
  [/\b(?:portuguese|portugues|por)\b/i, 'pt'],
  [/\b(?:russian|rus)\b/i, 'ru'],
  [/\b(?:arabic|ara)\b/i, 'ar'],
  [/\b(?:chinese|mandarin|zho|chi)\b/i, 'zh'],
  [/\b(?:japanese|jpn)\b/i, 'ja'],
  [/\b(?:korean|kor)\b/i, 'ko'],
  [/\b(?:hindi|hin)\b/i, 'hi'],
  [/\b(?:turkish|tur)\b/i, 'tr'],
  [/\b(?:dutch|nld|dut)\b/i, 'nl'],
  [/\b(?:polish|pol)\b/i, 'pl'],
  [/\b(?:swedish|swe)\b/i, 'sv'],
  [/\b(?:danish|dan)\b/i, 'da'],
  [/\b(?:norwegian|nob|nno|nor)\b/i, 'no'],
  [/\b(?:finnish|fin)\b/i, 'fi'],
  [/\b(?:czech|ces|cze)\b/i, 'cs'],
  [/\b(?:slovak|slk|slo)\b/i, 'sk'],
  [/\b(?:hungarian|hun)\b/i, 'hu'],
  [/\b(?:romanian|ron|rum)\b/i, 'ro'],
  [/\b(?:bulgarian|bul)\b/i, 'bg'],
  [/\b(?:greek|ell|gre)\b/i, 'el'],
  [/\b(?:hebrew|heb)\b/i, 'he'],
  [/\b(?:persian|farsi|fas|per)\b/i, 'fa'],
  [/\b(?:ukrainian|ukr)\b/i, 'uk'],
  [/\b(?:croatian|hrv)\b/i, 'hr'],
  [/\b(?:serbian|srp)\b/i, 'sr'],
  [/\b(?:slovenian|slv)\b/i, 'sl'],
  [/\b(?:indonesian|ind)\b/i, 'id'],
  [/\b(?:malay|msa|may)\b/i, 'ms'],
  [/\b(?:vietnamese|vie)\b/i, 'vi'],
  [/\b(?:thai|tha)\b/i, 'th'],
  [/\b(?:bengali|ben)\b/i, 'bn'],
  [/\b(?:filipino|tagalog|tgl|fil)\b/i, 'tl']
];

const AUDIO_BADGE_MAP: Record<string, string> = {
  en: 'EN', es: 'ES', fr: 'FR', de: 'DE', it: 'IT', pt: 'PT', 'pt-br': 'PT-BR',
  ru: 'RU', ar: 'AR', zh: 'ZH', 'zh-cn': 'ZH', 'zh-tw': 'ZH', ja: 'JA', ko: 'KO',
  hi: 'HI', tr: 'TR', nl: 'NL', pl: 'PL', sv: 'SV', da: 'DA', no: 'NO', fi: 'FI',
  cs: 'CS', sk: 'SK', hu: 'HU', ro: 'RO', bg: 'BG', el: 'EL', he: 'HE', fa: 'FA',
  uk: 'UK', hr: 'HR', sr: 'SR', sl: 'SL', id: 'ID', ms: 'MS', vi: 'VI', th: 'TH',
  bn: 'BN', ur: 'UR', ta: 'TA', te: 'TE', ml: 'ML', tl: 'TL', ca: 'CA'
};

function stripLeadingBom(s: string): string {
  let i = 0;
  while (i < s.length && s.charCodeAt(i) === 0xfeff) i++;
  return i > 0 ? s.slice(i) : s;
}

function buildQuery(params: Array<[string, string]>): string {
  const parts: string[] = [];
  for (let i = 0; i < params.length; i++) {
    const k = params[i][0];
    const v = params[i][1];
    if (v) parts.push(`${encodeURIComponent(k)}=${encodeURIComponent(v)}`);
  }
  return parts.join('&');
}

function normalizeImdb(raw?: string): string {
  const s = String(raw || '').trim();
  const m = /(tt\d{5,10})/i.exec(s);
  return m ? m[1].toLowerCase() : '';
}

function normalizeLangList(list?: string[], map?: (s: string) => string): string[] {
  const out: string[] = [];
  if (!list) return out;
  for (let i = 0; i < list.length; i++) {
    const v = map ? map(list[i]) : normalizeSubLang(list[i]);
    if (v && out.indexOf(v) === -1) out.push(v);
  }
  return out;
}

function imdbDigits(raw?: string): string {
  const tt = normalizeImdb(raw);
  return tt ? tt.slice(2).replace(/^0+/, '') || '0' : '';
}

/** Normalize BCP-47, ISO 639-1/2T/2B bibliographic, or full language name to canonical code. */
export function normalizeSubLang(input?: string): string {
  let raw = String(input || '').trim().toLowerCase();
  if (raw.indexOf('_') !== -1) raw = raw.replace(/_/g, '-');
  if (!raw) return '';
  if (LANG_TO_CANON[raw]) return LANG_TO_CANON[raw];
  const base = raw.split('-')[0];
  if (base && LANG_TO_CANON[base]) return LANG_TO_CANON[base];
  for (let i = 0; i < SUB_NAME_TOKENS.length; i++) {
    if (SUB_NAME_TOKENS[i][0].test(raw)) return SUB_NAME_TOKENS[i][1];
  }
  return /^[a-z]{2,3}$/.test(base) ? base : '';
}

export function formatSubLangLabel(code?: string): string {
  const canon = normalizeSubLang(code);
  return (canon && CANON_TO_LABEL[canon]) || String(code || '').trim().toUpperCase() || 'SUB';
}

export function formatAudioLangBadge(code?: string, label?: string): string {
  const canon = normalizeSubLang(code) || normalizeSubLang(label);
  if (canon && AUDIO_BADGE_MAP[canon]) return AUDIO_BADGE_MAP[canon];
  const raw = String(code || label || '').trim();
  if (!raw) return 'AUD';
  return raw.slice(0, 3).toUpperCase();
}

function langMatchesCanon(w: string, c: string, labelCanon?: string): boolean {
  if (!w) return true;
  if (c) {
    if (c === w) return true;
    if (w === 'pt' && c === 'pt-br') return true;
    if (w === 'pt-br' && c === 'pt') return true;
    if (w === 'zh' && (c === 'zh-cn' || c === 'zh-tw')) return true;
    if ((w === 'zh-cn' || w === 'zh-tw') && c === 'zh') return true;
    return false;
  }
  if (labelCanon) {
    const lc = labelCanon;
    if (lc) return lc === w || (w === 'pt' && lc === 'pt-br') || (w === 'zh' && (lc === 'zh-cn' || lc === 'zh-tw'));
  }
  return false;
}

function findLangIndex(wants: string[], lang: string, labelCanon?: string): number {
  for (let i = 0; i < wants.length; i++) {
    if (langMatchesCanon(wants[i], lang, labelCanon)) return i;
  }
  return -1;
}

function acceptsLang(wants: string[], lang: string, labelCanon?: string): boolean {
  return wants.length === 0 || !lang || findLangIndex(wants, lang, labelCanon) >= 0;
}

/** Canonical language match without `startsWith` false positives (`es` never matches `est`). */
export function subLangMatches(want: string, candLang?: string, candLabel?: string): boolean {
  return langMatchesCanon(normalizeSubLang(want), normalizeSubLang(candLang), normalizeSubLang(candLabel));
}

export function toSubdlLang(code?: string): string {
  const canon = normalizeSubLang(code);
  if (!canon) return '';
  if (CANON_TO_SUBDL[canon]) return CANON_TO_SUBDL[canon];
  return canon.length === 2 ? canon.toUpperCase() : '';
}

export function toSubsourceLang(code?: string): string {
  const canon = normalizeSubLang(code);
  return (canon && CANON_TO_SUBSOURCE[canon]) || '';
}

export function legacyCharsetForLang(code?: string): string {
  const canon = normalizeSubLang(code);
  return (canon && CANON_CHARSET[canon]) || 'windows-1252';
}

export function inferSubtitleLang(url?: string, label?: string): string {
  const byLabel = normalizeSubLang(label);
  if (byLabel && byLabel !== 'sub') return byLabel;
  const u = String(url || '');
  const m = /[/_.-](pt[._-]?br|zh[._-]?(?:cn|tw)|eng|spa|fra|fre|deu|ger|ita|por|rus|ara|zho|chi|jpn|kor|hin|tur|nld|dut|pol|swe|dan|nor|fin|ces|cze|slk|slo|hun|ron|rum|bul|ell|gre|heb|fas|per|ukr|hrv|srp|slv|ind|msa|may|vie|tha|ben|en|es|fr|de|it|pt|ru|ar|zh|ja|ko|hi|tr|nl|pl|sv|da|no|fi|cs|sk|hu|ro|bg|el|he|fa|uk|hr|sr|sl|id|ms|vi|th|bn)(?:[/_.-]|$|\?)/i.exec(u);
  return m ? normalizeSubLang(m[1]) : '';
}

export function isSubtitleUrl(url: string): boolean {
  const u = String(url || '').trim();
  return HTTP_URL_RE.test(u) && SUB_URL_EXT_RE.test(u);
}

export function isStoryboardSubtitleUrl(url: string, label?: string): boolean {
  const u = String(url || '').toLowerCase();
  const l = String(label || '').toLowerCase();
  if (STORYBOARD_SUB_RE.test(u)) return true;
  if (/\b(?:storyboard|sprite|thumb|thumbnail|trickplay|preview|tile)\b/.test(l)) return true;
  return false;
}

/** Decode raw subtitle bytes with BOM detection, strict UTF-8, and language-aware legacy fallback. */
export function decodeSubtitleBytes(bytes: Uint8Array, langHint?: string): string {
  if (!bytes || bytes.length === 0) return '';
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    try { return new TextDecoder('utf-16le').decode(bytes); } catch { /* fallback */ }
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    try { return new TextDecoder('utf-16be').decode(bytes); } catch { /* fallback */ }
  }
  if (typeof TextDecoder === 'function') {
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch { /* fall through to legacy charset */ }
    const candidates = [legacyCharsetForLang(langHint), 'windows-1252'];
    for (let i = 0; i < candidates.length; i++) {
      if (i === 1 && candidates[1] === candidates[0]) continue;
      try { return new TextDecoder(candidates[i]).decode(bytes); } catch { /* next */ }
    }
  }
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += String.fromCharCode(bytes[i]);
  return out;
}

function pad2(n: number): string { return n < 10 ? `0${n}` : `${n}`; }
function pad3(n: number): string { return n < 10 ? `00${n}` : n < 100 ? `0${n}` : `${n}`; }

function fmtVttTime(sec: number): string {
  const safe = Math.max(0, Number.isFinite(sec) ? sec : 0);
  const totalMs = Math.round(safe * 1000);
  const ms = totalMs % 1000;
  const s = Math.floor(totalMs / 1000) % 60;
  const m = Math.floor(totalMs / 60000) % 60;
  const h = Math.floor(totalMs / 3600000);
  return `${pad2(h)}:${pad2(m)}:${pad2(s)}.${pad3(ms)}`;
}

function parseFlexTime(raw: string): number {
  const s = String(raw || '').trim();
  if (!s) return NaN;
  const last = s.charCodeAt(s.length - 1);
  if ((last >= 65 && last <= 90) || (last >= 97 && last <= 122)) {
    const unit = FLEX_UNIT_RE.exec(s);
    if (!unit) return NaN;
    const v = parseFloat(unit[1]);
    const u = unit[2].toLowerCase();
    return u === 'ms' ? v / 1000 : u === 'm' ? v * 60 : u === 'h' ? v * 3600 : v;
  }
  const m = FLEX_TIME_RE.exec(s);
  if (!m) return NaN;
  const h = m[1] ? parseInt(m[1], 10) : 0;
  const min = parseInt(m[2], 10);
  const sec = parseInt(m[3], 10);
  const msRaw = m[4] || '0';
  const ms = parseInt(msRaw.length === 1 ? `${msRaw}00` : msRaw.length === 2 ? `${msRaw}0` : msRaw, 10);
  return h * 3600 + min * 60 + sec + ms / 1000;
}

function sanitizeVttCueText(raw: string): string {
  const normalized = raw.trim();
  if (!normalized || normalized.indexOf('<') === -1) return normalized;
  return normalized.replace(ANY_TAG_RE, (tag) => {
    if (ALLOWED_VTT_TAG_RE.test(tag)) return tag;
    // Preserve emoticons / stage directions like "<3", "<sighs>", "<laughs>"
    if (/^<3\b/.test(tag)) return tag;
    if (/^<[a-z]+(?:\s+[a-z]+){0,3}>$/i.test(tag) && !/^<(?:font|br|span|div|p|img|script|style|a)\b/i.test(tag)) return tag;
    return '';
  }).trim();
}

/** Parse WebVTT cues robustly: strips BOM, handles `\r`, skips NOTE/STYLE/REGION, sorts cues, preserves `<3`. */
export function parseSubtitleCues(vtt: string): VttCue[] {
  const body = normalizeNewlines(stripLeadingBom(String(vtt || '')));
  if (!body.trim()) return [];
  const lines = body.split('\n');
  const cues: VttCue[] = [];
  let i = 0;
  while (i < lines.length) {
    const raw = lines[i].trim();
    if (!raw || raw.startsWith('WEBVTT')) { i++; continue; }
    if (NOTE_BLOCK_RE.test(raw)) {
      i++;
      while (i < lines.length && lines[i].trim() !== '') i++;
      continue;
    }
    let timing = raw;
    if (timing.indexOf('-->') === -1 && i + 1 < lines.length && lines[i + 1].indexOf('-->') !== -1) {
      i++;
      timing = lines[i].trim();
    }
    const m = VTT_TIME_RE.exec(timing);
    if (!m) { i++; continue; }
    const start = parseFlexTime(m[1]);
    const end = parseFlexTime(m[2]);
    i++;
    const textLines: string[] = [];
    while (i < lines.length && lines[i].trim() !== '') {
      textLines.push(lines[i]);
      i++;
    }
    if (Number.isFinite(start) && Number.isFinite(end) && end > start) {
      const text = sanitizeVttCueText(textLines.join('\n'));
      if (text) cues.push({ start, end, text });
    }
  }
  if (cues.length > 1) {
    let sorted = true;
    for (let k = 1; k < cues.length; k++) {
      if (cues[k].start < cues[k - 1].start) { sorted = false; break; }
    }
    if (!sorted) cues.sort((a, b) => a.start - b.start || a.end - b.end);
  }
  return cues;
}

/** Find all active cues at `timeSec`, handling arbitrarily long overlapping cues cleanly. */
export function findActiveSubtitleCue(cues: VttCue[], timeSec: number): string {
  const n = cues.length;
  if (n === 0 || !Number.isFinite(timeSec)) return '';
  // Binary search rightmost cue with start <= timeSec
  let lo = 0;
  let hi = n - 1;
  let idx = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (cues[mid].start <= timeSec) { idx = mid; lo = mid + 1; }
    else hi = mid - 1;
  }
  if (idx < 0) return '';
  let out = '';
  for (let i = idx; i >= 0; i--) {
    const c = cues[i];
    if (c.end >= timeSec) {
      if (c.text) out = out ? `${c.text}\n${out}` : c.text;
    } else if (idx - i > 64 && timeSec - c.end > 120) {
      break;
    }
  }
  return out;
}

function sortAndEmitVtt(cues: VttCue[]): string {
  if (!cues.length) return 'WEBVTT\n\n';
  let sorted = true;
  for (let i = 1; i < cues.length; i++) {
    const a = cues[i - 1], b = cues[i];
    if (b.start < a.start || (b.start === a.start && b.end < a.end)) { sorted = false; break; }
  }
  if (!sorted) cues.sort((a, b) => a.start - b.start || a.end - b.end);
  const out: string[] = ['WEBVTT', ''];
  for (let i = 0; i < cues.length; i++) {
    out.push(`${fmtVttTime(cues[i].start)} --> ${fmtVttTime(cues[i].end)}`);
    out.push(cues[i].text);
    out.push('');
  }
  return out.join('\n');
}

function convertMicroDvdToVtt(body: string, fps = 23.976): string {
  const lines = body.split('\n');
  const cues: VttCue[] = [];
  let effFps = fps;
  for (let i = 0; i < lines.length; i++) {
    const m = MICRODVD_LINE_RE.exec(lines[i].trim());
    if (!m) continue;
    const f1 = parseInt(m[1], 10);
    const f2 = parseInt(m[2], 10);
    const txt = m[3].trim();
    if (f1 <= 1 && f2 <= 1 && /^\d+(?:\.\d+)?$/.test(txt)) {
      const parsed = parseFloat(txt);
      if (parsed > 10 && parsed < 120) effFps = parsed;
      continue;
    }
    const start = f1 / effFps;
    const end = f2 / effFps;
    if (end > start) {
      cues.push({ start, end, text: txt.replace(/\|/g, '\n').replace(ASS_TAG_RE, '').trim() });
    }
  }
  return sortAndEmitVtt(cues);
}

function convertSubViewerToVtt(body: string): string {
  const lines = body.split('\n');
  const cues: VttCue[] = [];
  for (let i = 0; i < lines.length; i++) {
    const m = SUBVIEWER_TIME_RE.exec(lines[i].trim());
    if (!m) continue;
    const start = parseInt(m[1], 10) * 3600 + parseInt(m[2], 10) * 60 + parseInt(m[3], 10) + parseInt(m[4], 10) / 100;
    const end = parseInt(m[5], 10) * 3600 + parseInt(m[6], 10) * 60 + parseInt(m[7], 10) + parseInt(m[8], 10) / 100;
    const text = (lines[i + 1] || '').replace(/\[br\]/gi, '\n').trim();
    if (end > start && text) cues.push({ start, end, text });
    i++;
  }
  return sortAndEmitVtt(cues);
}

function convertTtmlToVtt(body: string): string {
  const cues: VttCue[] = [];
  TTML_P_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = TTML_P_RE.exec(body)) !== null) {
    const attrs = m[1];
    const beginM = TTML_BEGIN_RE.exec(attrs);
    if (!beginM) continue;
    const start = parseFlexTime(beginM[1]);
    const endM = TTML_END_RE.exec(attrs);
    const durM = TTML_DUR_RE.exec(attrs);
    const end = endM ? parseFlexTime(endM[1]) : durM ? start + parseFlexTime(durM[1]) : NaN;
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;
    const text = m[2]
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(ANY_TAG_RE, '')
      .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
      .trim();
    if (text) cues.push({ start, end, text });
  }
  return sortAndEmitVtt(cues);
}

function stripAssVectorLines(body: string): string {
  const lines = body.split('\n');
  const kept: string[] = [];
  let textCol = -1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const low = line.toLowerCase();
    if (low.startsWith('format:') && low.indexOf('text') !== -1) {
      const cols = line.slice(7).split(',');
      for (let c = 0; c < cols.length; c++) {
        if (cols[c].trim().toLowerCase() === 'text') { textCol = c; break; }
      }
      kept.push(line);
      continue;
    }
    if (low.startsWith('dialogue:')) {
      const commaIdx = textCol > 0 ? nthComma(line, textCol) : nthComma(line, 9);
      const payload = commaIdx >= 0 ? line.slice(commaIdx + 1) : '';
      if (ASS_VEC_RE.test(payload)) continue;
    }
    kept.push(line);
  }
  return kept.join('\n');
}

function nthComma(s: string, n: number): number {
  let count = 0;
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) === 44) {
      count++;
      if (count === n) return i;
    }
  }
  return -1;
}

function normalizeSrtTimingLines(body: string): string {
  const lines = body.split('\n');
  let changed = false;
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    const c0 = t.charCodeAt(0);
    const m = c0 >= 48 && c0 <= 57 ? SRT_TIME_RE.exec(t) : null;
    if (m) {
      const sMs = m[4].length === 1 ? `${m[4]}00` : m[4].length === 2 ? `${m[4]}0` : m[4];
      const eMs = m[8].length === 1 ? `${m[8]}00` : m[8].length === 2 ? `${m[8]}0` : m[8];
      lines[i] = `${pad2(parseInt(m[1], 10))}:${m[2]}:${m[3]}.${sMs} --> ${pad2(parseInt(m[5], 10))}:${m[6]}:${m[7]}.${eMs}${m[9] || ''}`;
      changed = true;
    } else if (changed && lines[i].indexOf('{') !== -1 && ASS_TAG_ANY_RE.test(lines[i])) {
      lines[i] = lines[i].replace(ASS_TAG_RE, '');
    }
  }
  return changed ? lines.join('\n') : body;
}

/** Robust universal subtitle normalizer/converter (WebVTT, relaxed SRT, ASS/SSA sans `\p1`, MicroDVD, SubViewer, TTML). */
export function normalizeAndConvertSubtitleToVtt(raw: string, hooks?: SubtitleConvertHooks): string {
  const body = normalizeNewlines(stripLeadingBom(String(raw || '')));
  const trimmed = body.trim();
  if (!trimmed) return 'WEBVTT\n\n';
  if (/^WEBVTT(?:\s|$)/i.test(trimmed)) {
    const cues = parseSubtitleCues(body);
    return cues.length ? sortAndEmitVtt(cues) : body;
  }
  if (/^<\?xml|^<tt\b/i.test(trimmed) || (/<p\b[^>]*begin=/i.test(trimmed) && /<\/p>/i.test(trimmed))) {
    return convertTtmlToVtt(body);
  }
  const head = trimmed.slice(0, 4096);
  if (/^\s*(?:\[Script Info\]|\[Events\]|Dialogue\s*:)/im.test(head)) {
    const cleaned = stripAssVectorLines(body);
    const converted = hooks?.assToVtt ? hooks.assToVtt(cleaned) : convertSubtitleTextToVtt(cleaned);
    const cues = parseSubtitleCues(converted);
    return cues.length ? sortAndEmitVtt(cues) : converted;
  }
  const firstNl = trimmed.indexOf('\n');
  const firstLine = firstNl >= 0 ? trimmed.slice(0, firstNl) : trimmed;
  if (MICRODVD_LINE_RE.test(firstLine.trim())) {
    return convertMicroDvdToVtt(body);
  }
  if (/^\[INFORMATION\]/i.test(head) || hasSubViewerTimingInHead(trimmed)) {
    return convertSubViewerToVtt(body);
  }
  const repaired = normalizeSrtTimingLines(body);
  const arrow = repaired.indexOf('-->');
  let arrowLine = '';
  if (arrow !== -1) {
    const lineStart = repaired.lastIndexOf('\n', arrow) + 1;
    let lineEnd = repaired.indexOf('\n', arrow);
    if (lineEnd === -1) lineEnd = repaired.length;
    arrowLine = repaired.slice(lineStart, lineEnd);
  }
  const converted = arrow !== -1 && VTT_HEAD_TIMING_RE.test(arrowLine)
    ? `WEBVTT\n\n${repaired.replace(SRT_INDEX_LINE_RE, '').trim()}\n`
    : (hooks?.srtToVtt ? hooks.srtToVtt(repaired) : convertSubtitleTextToVtt(repaired));
  const cues = parseSubtitleCues(converted);
  return cues.length ? sortAndEmitVtt(cues) : converted;
}

function hasSubViewerTimingInHead(s: string): boolean {
  let pos = 0;
  for (let n = 0; n < 20 && pos <= s.length; n++) {
    const nl = s.indexOf('\n', pos);
    const end = nl === -1 ? s.length : nl;
    if (SUBVIEWER_TIME_RE.test(s.slice(pos, end).trim())) return true;
    if (nl === -1) break;
    pos = nl + 1;
  }
  return false;
}

function matchSeasonEpisodeTokens(low: string, season: number, episode: number): boolean {
  const s = season;
  const e = episode;
  // Standard S01E02, S1.E2, S01.Ep02, S01_E02, S01-E02, 1x02, multi-ep S01E01-03 / S01E01E02
  SEASON_EPISODE_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = SEASON_EPISODE_RE.exec(low)) !== null) {
    const ms = parseInt(m[1], 10);
    const me1 = parseInt(m[2], 10);
    const me2 = m[3] ? parseInt(m[3], 10) : me1;
    if (ms === s && e >= Math.min(me1, me2) && e <= Math.max(me1, me2) && Math.abs(me2 - me1) <= 12) return true;
  }
  SEASON_X_EPISODE_RE.lastIndex = 0;
  while ((m = SEASON_X_EPISODE_RE.exec(low)) !== null) {
    const ms = parseInt(m[1], 10);
    const me1 = parseInt(m[2], 10);
    const me2 = m[3] ? parseInt(m[3], 10) : me1;
    if (ms === s && e >= Math.min(me1, me2) && e <= Math.max(me1, me2) && Math.abs(me2 - me1) <= 12) return true;
  }
  SEASON_WORD_EPISODE_RE.lastIndex = 0;
  while ((m = SEASON_WORD_EPISODE_RE.exec(low)) !== null) {
    if (parseInt(m[1], 10) === s && parseInt(m[2], 10) === e) return true;
  }
  // Folder season + bare episode number in filename (e.g. "Show.S02/03 - Title.mkv" or "Show.S02/Episode 03.mkv")
  const seasonOnly = seasonTokenRe(s);
  if (seasonOnly.test(low)) {
    BARE_EPISODE_RE.lastIndex = 0;
    const slash = Math.max(low.lastIndexOf('/'), low.lastIndexOf('\\'));
    const base = slash >= 0 ? low.slice(slash + 1) : low;
    while ((m = BARE_EPISODE_RE.exec(base)) !== null) {
      const val = parseInt(m[1], 10);
      if (val === e) {
        const before = m.index > 0 ? base[m.index - 1] : '';
        if (before !== 'x' || m[0].indexOf('ep') !== -1) {
          // Reject resolutions / years / codecs
          if (val === 2160 || val === 1080 || val === 720 || val === 480 || val === 264 || val === 265) continue;
          if (/^0*\d{1,3}$/.test(m[1])) return true;
        }
      }
    }
  }
  return false;
}

const SEASON_EPISODE_RE = /(?:^|[^a-z0-9])s(\d{1,2})[._\-\s]*e(?:p(?:isode)?)?[._\-\s]*(\d{1,3})(?:[._\-\s]*(?:-|to|e(?:p)?)?[._\-\s]*(\d{1,3}))?(?:$|[^a-z0-9])/gi;
const SEASON_X_EPISODE_RE = /(?:^|[^a-z0-9])(\d{1,2})x(\d{1,3})(?:(?:-|x)(\d{1,3}))?(?:$|[^a-z0-9])/gi;
const SEASON_WORD_EPISODE_RE = /season[._\-\s]*(\d{1,2})[._\-\s/]+(?:ep(?:isode)?)[._\-\s]*(\d{1,3})(?:$|[^a-z0-9])/gi;
const BARE_EPISODE_RE = /(?:^|[^a-z0-9])(?:ep(?:isode)?[._\-\s]*)?(\d{1,3})(?:$|[^a-z0-9])/gi;
let seasonCacheKey = -1;
let seasonCacheRe: RegExp = /$^/;
function seasonTokenRe(s: number): RegExp {
  if (seasonCacheKey !== s) {
    seasonCacheKey = s;
    seasonCacheRe = new RegExp(`(?:^|[^a-z0-9])(?:s0*${s}|season[._\\-\\s]*0*${s})(?:$|[^a-z0-9])`, 'i');
  }
  return seasonCacheRe;
}

/** ES2017-safe TV & anime episode matcher (no regex lookbehind). */
export function matchesEpisodeName(
  filename: string,
  season?: number,
  episode?: number,
  opts?: { absoluteEpisode?: number }
): boolean {
  const low = String(filename || '').toLowerCase();
  if (!low) return false;
  const hasS = typeof season === 'number' && Number.isFinite(season) && season >= 0;
  const hasE = typeof episode === 'number' && Number.isFinite(episode) && episode >= 0;
  if (hasS && hasE && matchSeasonEpisodeTokens(low, season!, episode!)) return true;
  const abs = opts?.absoluteEpisode;
  const wantsEp = typeof abs === 'number' && abs > 0 ? [abs, ...(hasE ? [episode!] : [])] : (hasE ? [episode!] : []);
  if (wantsEp.length > 0 && (!hasS || (typeof abs === 'number' && abs > 0) || !/(?:^|[^a-z0-9])s\d{1,2}[._\-\s]*e\d{1,3}/i.test(low))) {
    const slash = Math.max(low.lastIndexOf('/'), low.lastIndexOf('\\'));
    const base = slash >= 0 ? low.slice(slash + 1) : low;
    const animeRe = /(?:-\s*|\bep(?:isode)?[._\-\s]*|\be|\[\s*)(\d{1,4})(?:\s*\]|v\d|[^0-9]|$)/gi;
    let m: RegExpExecArray | null;
    while ((m = animeRe.exec(base)) !== null) {
      const n = parseInt(m[1], 10);
      if (wantsEp.indexOf(n) !== -1 && n !== 264 && n !== 265 && n !== 480 && n !== 720 && n !== 1080 && n !== 2160) {
        return true;
      }
    }
  }
  return false;
}

const SUB_ENTRY_EXT_SCORE: Record<string, number> = {
  vtt: 5, srt: 4, ass: 3, ssa: 3, sub: 2, ttml: 2, dfxp: 2
};

/** Select the best subtitle file inside a multi-file ZIP/season pack. */
export function pickBestSubtitleEntry(
  entries: string[],
  season?: number,
  episode?: number,
  absEp?: number
): string | null {
  let best: string | null = null;
  let bestScore = -1;
  const wantEp = typeof episode === 'number' && episode >= 0;
  for (let i = 0; i < entries.length; i++) {
    const raw = entries[i];
    if (!raw || raw.endsWith('/')) continue;
    const low = raw.toLowerCase();
    if (/(?:^|[/\\])__macosx(?:[/\\]|$)/i.test(low) || /\bsample\b/i.test(low)) continue;
    const dot = low.lastIndexOf('.');
    const ext = dot >= 0 ? low.slice(dot + 1) : '';
    const extPts = SUB_ENTRY_EXT_SCORE[ext] || 0;
    if (!extPts) continue;
    let score = extPts;
    if (wantEp) {
      if (matchesEpisodeName(raw, season, episode, { absoluteEpisode: absEp })) score += 1000;
      else if (entries.length > 1) score -= 50;
    }
    if (score > bestScore) {
      bestScore = score;
      best = raw;
    }
  }
  return best;
}

/** Strip player host suffixes, episode tags, and noise from title strings before subtitle lookup. */
export function cleanSubtitleQuery(title?: string): string {
  let s = String(title || '').trim();
  if (!s) return '';
  s = s.split(' · ')[0].trim();
  s = s.replace(/\s+S\d{1,2}[:.]?E\d{1,3}(?:[-–]E?\d{1,3})?\b.*$/i, '').trim();
  s = s.replace(/\s+\b(?:2160p|1080p|720p|480p|4k|uhd|hdr|web-?dl|bluray|remux)\b.*$/i, '').trim();
  return s;
}

/** OpenSubtitles REST API v1 search URL (`parent_imdb_id` / `season_number` / `episode_number`, omits dirty `query` when ID set). */
export function buildOpenSubtitlesSearchUrl(opts: SubtitleSearchOptions, apiBase = 'https://api.opensubtitles.com/api/v1'): string {
  const params: Array<[string, string]> = [];
  const imdb = imdbDigits(opts.imdbId);
  const tmdb = opts.tmdbId != null ? String(opts.tmdbId).trim().replace(/\D/g, '') : '';
  const isSeries = opts.type === 'series' || (typeof opts.season === 'number' && opts.season >= 0 && typeof opts.episode === 'number' && opts.episode >= 0);
  if (imdb) {
    params.push([isSeries ? 'parent_imdb_id' : 'imdb_id', imdb]);
  } else if (tmdb) {
    params.push([isSeries ? 'parent_tmdb_id' : 'tmdb_id', tmdb]);
  }
  if (isSeries) {
    if (typeof opts.season === 'number' && opts.season >= 0) params.push(['season_number', String(opts.season)]);
    if (typeof opts.episode === 'number' && opts.episode >= 0) params.push(['episode_number', String(opts.episode)]);
  }
  if (!imdb && !tmdb) {
    const q = cleanSubtitleQuery(opts.query);
    if (q) params.push(['query', q]);
  }
  const langs = normalizeLangList(opts.languages);
  if (langs.length > 0) params.push(['languages', langs.join(',')]);
  params.push(['order_by', 'download_count']);
  params.push(['order_direction', 'desc']);
  return `${apiBase.replace(/\/+$/, '')}/subtitles?${buildQuery(params)}`;
}

export function buildOpenSubtitlesDownloadPayload(fileId: string | number): string {
  return JSON.stringify({ file_id: Number(String(fileId || '').trim()) });
}

export function parseOpenSubtitlesResponse(raw: unknown): SubtitleItem[] {
  const data = (raw as { data?: unknown })?.data;
  if (!Array.isArray(data)) return [];
  const out: SubtitleItem[] = [];
  for (let i = 0; i < data.length; i++) {
    const row = data[i] as { attributes?: Record<string, unknown> } | null;
    const attrs = row?.attributes;
    if (!attrs || typeof attrs !== 'object') continue;
    const files = Array.isArray(attrs.files) ? (attrs.files as Array<Record<string, unknown>>) : [];
    const fileId = files[0]?.file_id != null ? String(files[0].file_id) : '';
    if (!fileId) continue;
    const lang = normalizeSubLang(String(attrs.language || '')) || String(attrs.language || '');
    const release = String(attrs.release || files[0]?.file_name || '').trim();
    const label = release || `${formatSubLangLabel(lang)} · OS`;
    out.push({
      id: `os:${fileId}`,
      provider: 'opensubtitles',
      lang,
      label: label.slice(0, 120),
      fileId,
      release,
      hearingImpaired: Boolean(attrs.hearing_impaired),
      aiTranslated: Boolean(attrs.ai_translated),
      downloads: Number(attrs.download_count || 0) || 0,
      rating: Number(attrs.ratings || 0) || 0
    });
  }
  return out;
}

export function buildSubdlSearchUrl(opts: SubtitleSearchOptions, apiKey: string, apiBase = 'https://api.subdl.com/api/v1'): string {
  const params: Array<[string, string]> = [['api_key', apiKey], ['subs_per_page', '30']];
  const tt = normalizeImdb(opts.imdbId);
  const tmdb = opts.tmdbId != null ? String(opts.tmdbId).trim().replace(/\D/g, '') : '';
  const isSeries = opts.type === 'series' || (typeof opts.season === 'number' && opts.season >= 0 && typeof opts.episode === 'number' && opts.episode >= 0);
  params.push(['type', isSeries ? 'tv' : 'movie']);
  if (tt) params.push(['imdb_id', tt]);
  else if (tmdb) params.push(['tmdb_id', tmdb]);
  else {
    const q = cleanSubtitleQuery(opts.query);
    if (q) params.push(['film_name', q]);
  }
  if (isSeries) {
    if (typeof opts.season === 'number' && opts.season >= 0) params.push(['season_number', String(opts.season)]);
    if (typeof opts.episode === 'number' && opts.episode >= 0) params.push(['episode_number', String(opts.episode)]);
  }
  const sdLangs = normalizeLangList(opts.languages, toSubdlLang);
  if (sdLangs.length > 0) params.push(['languages', sdLangs.join(',')]);
  return `${apiBase.replace(/\/+$/, '')}/subtitles?${buildQuery(params)}`;
}

export function parseSubdlResponse(raw: unknown, wantLangs?: string[], dlBase = 'https://dl.subdl.com'): SubtitleItem[] {
  const subs = (raw as { subtitles?: unknown })?.subtitles;
  if (!Array.isArray(subs)) return [];
  const wants = normalizeLangList(wantLangs);
  const out: SubtitleItem[] = [];
  for (let i = 0; i < subs.length; i++) {
    const it = subs[i] as Record<string, unknown> | null;
    if (!it) continue;
    const rawUrl = String(it.url || '').trim();
    if (!rawUrl) continue;
    const fullUrl = HTTP_URL_RE.test(rawUrl) ? rawUrl : `${dlBase.replace(/\/+$/, '')}${rawUrl.startsWith('/') ? '' : '/'}${rawUrl}`;
    const rawLang = String(it.language || it.lang || '');
    const lang = normalizeSubLang(rawLang) || inferSubtitleLang(fullUrl, String(it.release_name || ''));
    if (!acceptsLang(wants, lang)) continue;
    const release = String(it.release_name || it.name || '').trim();
    out.push({
      id: `subdl:${fullUrl}`,
      provider: 'subdl',
      lang: lang || 'und',
      label: (release || `${formatSubLangLabel(lang)} · SubDL`).slice(0, 120),
      url: fullUrl,
      release,
      hearingImpaired: Boolean(it.hi),
      season: typeof it.season === 'number' ? it.season : undefined,
      episode: typeof it.episode === 'number' ? it.episode : undefined
    });
  }
  return out;
}

export function buildSubsourceSearchRequest(
  opts: SubtitleSearchOptions,
  apiKey: string,
  apiBase = 'https://api.subsource.net/api/v1'
): { url: string; headers: Record<string, string> } {
  const params: Array<[string, string]> = [];
  const tt = normalizeImdb(opts.imdbId);
  const isSeries = opts.type === 'series' || (typeof opts.season === 'number' && opts.season >= 0 && typeof opts.episode === 'number' && opts.episode >= 0);
  if (tt) params.push(['imdb', tt]);
  if (isSeries && typeof opts.season === 'number' && opts.season >= 0) params.push(['season', String(opts.season)]);
  const ssLang = normalizeLangList(opts.languages, toSubsourceLang)[0];
  if (ssLang) params.push(['language', ssLang]);
  if (!tt) {
    const q = cleanSubtitleQuery(opts.query);
    if (q) params.push(['q', q]);
  }
  return {
    url: `${apiBase.replace(/\/+$/, '')}/subtitles?${buildQuery(params)}`,
    headers: { 'X-API-Key': apiKey, Accept: 'application/json' }
  };
}

export function parseSubsourceResponse(raw: unknown, opts?: SubtitleSearchOptions, apiBase = 'https://api.subsource.net/api/v1'): SubtitleItem[] {
  const list = Array.isArray(raw) ? raw : Array.isArray((raw as { data?: unknown })?.data) ? ((raw as { data: unknown[] }).data) : [];
  const wants = normalizeLangList(opts?.languages);
  const out: SubtitleItem[] = [];
  for (let i = 0; i < list.length; i++) {
    const it = list[i] as Record<string, unknown> | null;
    if (!it) continue;
    const subId = it.subtitleId != null ? String(it.subtitleId) : it.id != null ? String(it.id) : '';
    if (!subId) continue;
    const lang = normalizeSubLang(String(it.language || ''));
    if (!acceptsLang(wants, lang)) continue;
    const release = String(it.releaseInfo || it.release_name || it.title || '').trim();
    if (opts?.season != null && opts?.episode != null && typeof it.files === 'number' && it.files < 2 && release) {
      if (!matchesEpisodeName(release, opts.season, opts.episode, { absoluteEpisode: opts.absoluteEpisode })) continue;
    }
    const url = `${apiBase.replace(/\/+$/, '')}/subtitles/${encodeURIComponent(subId)}/download`;
    out.push({
      id: `ss:${subId}`,
      provider: 'subsource',
      lang: lang || 'und',
      label: (release || `${formatSubLangLabel(lang)} · Subsource`).slice(0, 120),
      url,
      fileId: subId,
      release,
      hearingImpaired: Boolean(it.hearingImpaired || it.hi),
      downloads: Number(it.downloads || 0) || 0
    });
  }
  return out;
}

/** Query-preserving Stremio subtitle addon URL builder (safe for addons with `?config=...`). */
export function buildStremioSubUrl(addonBase: string, type: 'movie' | 'series', id: string): string {
  const raw = String(addonBase || '').trim();
  const qIdx = raw.indexOf('?');
  const basePath = (qIdx >= 0 ? raw.slice(0, qIdx) : raw).replace(/\/manifest\.json$/i, '').replace(/\/+$/, '');
  const query = qIdx >= 0 ? raw.slice(qIdx) : '';
  return `${basePath}/subtitles/${type}/${encodeURIComponent(id)}.json${query}`;
}

/** Filter and score ALL returned Stremio addon subtitles BEFORE slicing; preserve unique labels for dedupe. */
export function parseStremioSubResponse(
  raw: unknown,
  addonHost: string,
  wantLangs?: string[],
  limit = 40
): SubtitleItem[] {
  const list = Array.isArray((raw as { subtitles?: unknown })?.subtitles) ? ((raw as { subtitles: unknown[] }).subtitles) : [];
  const wants = normalizeLangList(wantLangs);
  const scored: Array<{ item: SubtitleItem; score: number }> = [];
  for (let i = 0; i < list.length; i++) {
    const it = list[i] as Record<string, unknown> | null;
    if (!it) continue;
    const url = String(it.url || '').trim();
    if (!HTTP_URL_RE.test(url)) continue;
    const rawLang = String(it.lang || it.language || '');
    const rawLangNorm = normalizeSubLang(rawLang);
    const lang = rawLangNorm || inferSubtitleLang(url);
    const idTag = String(it.id || `${i + 1}`).slice(0, 24);
    const release = String(it.title || it.release || '').trim();
    let langRank = 0;
    if (wants.length > 0) {
      const idx = findLangIndex(wants, lang, rawLangNorm);
      if (idx === -1) continue;
      langRank = (wants.length - idx) * 100;
    }
    const label = release
      ? `${formatSubLangLabel(lang)} · ${release} · ${addonHost}`
      : `${formatSubLangLabel(lang)} · #${idTag} · ${addonHost}`;
    scored.push({
      score: langRank + (/\bvtt\b/i.test(url) ? 10 : 0),
      item: {
        id: `addon:${addonHost}:${idTag}:${i}`,
        provider: 'stremio',
        lang: lang || 'und',
        label: label.slice(0, 120),
        url,
        release: release || idTag
      }
    });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, Math.max(1, limit)).map((x) => x.item);
}

export function buildSubtitleDbSearchUrl(opts: SubtitleSearchOptions, apiBase = 'https://thesubtitledb.org/api/v1'): string {
  const tt = normalizeImdb(opts.imdbId);
  if (!tt) return '';
  const params: Array<[string, string]> = [['imdb_id', tt]];
  if (typeof opts.season === 'number' && opts.season >= 0) params.push(['season', String(opts.season)]);
  if (typeof opts.episode === 'number' && opts.episode >= 0) params.push(['episode', String(opts.episode)]);
  const langs = normalizeLangList(opts.languages);
  if (langs.length === 1) params.push(['language', langs[0]]);
  return `${apiBase.replace(/\/+$/, '')}/subtitles?${buildQuery(params)}`;
}

export function parseSubtitleDbResponse(raw: unknown, wantLangs?: string[]): SubtitleItem[] {
  const list = Array.isArray(raw) ? raw : Array.isArray((raw as { subtitles?: unknown })?.subtitles) ? ((raw as { subtitles: unknown[] }).subtitles) : [];
  const wants = normalizeLangList(wantLangs);
  const out: SubtitleItem[] = [];
  for (let i = 0; i < list.length; i++) {
    const it = list[i] as Record<string, unknown> | null;
    if (!it) continue;
    const url = String(it.url || it.download_url || '').trim();
    if (!HTTP_URL_RE.test(url)) continue;
    const lang = normalizeSubLang(String(it.language || it.lang || ''));
    if (!acceptsLang(wants, lang)) continue;
    const release = String(it.release || it.title || it.name || '').trim();
    out.push({
      id: `sdb:${url}`,
      provider: 'subtitledb',
      lang: lang || 'und',
      label: (release || `${formatSubLangLabel(lang)} · SubtitleDB`).slice(0, 120),
      url,
      release
    });
  }
  return out;
}

/** Keyless Wyzie multi-source subtitle search supporting BOTH IMDb (`tt...`) and TMDB IDs. */
export function buildWyzieSearchUrl(opts: SubtitleSearchOptions, apiBase = 'https://sub.wyzie.io'): string {
  const id = normalizeImdb(opts.imdbId) || (opts.tmdbId != null ? String(opts.tmdbId).trim().replace(/\D/g, '') : '');
  if (!id) return '';
  const params: Array<[string, string]> = [['id', id], ['format', 'srt']];
  if (typeof opts.season === 'number' && opts.season >= 0) params.push(['season', String(opts.season)]);
  if (typeof opts.episode === 'number' && opts.episode >= 0) params.push(['episode', String(opts.episode)]);
  const langs = normalizeLangList(opts.languages);
  if (langs.length > 0) params.push(['language', langs.join(',')]);
  return `${apiBase.replace(/\/+$/, '')}/search?${buildQuery(params)}`;
}

export function parseWyzieResponse(raw: unknown, wantLangs?: string[]): SubtitleItem[] {
  const list = Array.isArray(raw) ? raw : [];
  const wants = normalizeLangList(wantLangs);
  const out: SubtitleItem[] = [];
  for (let i = 0; i < list.length; i++) {
    const it = list[i] as Record<string, unknown> | null;
    if (!it) continue;
    const url = String(it.url || '').trim();
    if (!HTTP_URL_RE.test(url)) continue;
    const lang = normalizeSubLang(String(it.language || it.display || ''));
    if (!acceptsLang(wants, lang, normalizeSubLang(String(it.display || '')))) continue;
    const release = String(it.fileName || it.display || '').trim();
    out.push({
      id: `wyzie:${String(it.id || url)}`,
      provider: 'wyzie',
      lang: lang || 'und',
      label: (release || `${formatSubLangLabel(lang)} · Wyzie`).slice(0, 120),
      url,
      release,
      hearingImpaired: Boolean(it.isHearingImpaired)
    });
  }
  return out;
}

/** Deduplicate by provider ID/URL or `(release + lang)` — never collapsing generic addon labels — and rank cleanly. */
export function rankAndDedupeSubtitles(
  lists: SubtitleItem[][],
  opts?: { languages?: string[]; season?: number; episode?: number; absoluteEpisode?: number; preferNonHi?: boolean; limit?: number }
): SubtitleItem[] {
  const wants = normalizeLangList(opts?.languages);
  const seenKey = new Set<string>();
  const flat: Array<{ item: SubtitleItem; score: number }> = [];
  for (let li = 0; li < lists.length; li++) {
    const list = lists[li];
    if (!Array.isArray(list)) continue;
    for (let i = 0; i < list.length; i++) {
      const it = list[i];
      if (!it || !it.id) continue;
      const canon = normalizeSubLang(it.lang);
      const idKey = it.url ? `u:${it.url}` : `i:${it.id}`;
      const relNorm = String(it.release || '').toLowerCase().replace(/[^a-z0-9]/g, '');
      const relKey = relNorm.length >= 10 && it.provider !== 'stremio' ? `r:${canon}:${relNorm}` : '';
      if (seenKey.has(idKey) || (relKey && seenKey.has(relKey))) continue;
      seenKey.add(idKey);
      if (relKey) seenKey.add(relKey);
      let score = 0;
      if (wants.length > 0) {
        const idx = findLangIndex(wants, canon, canon ? '' : normalizeSubLang(it.label));
        if (idx >= 0) score += (wants.length - idx) * 1000;
      }
      if (opts?.season != null && opts?.episode != null && it.release) {
        if (matchesEpisodeName(it.release, opts.season, opts.episode, { absoluteEpisode: opts.absoluteEpisode })) score += 300;
      }
      if (it.aiTranslated) score -= 250;
      if (opts?.preferNonHi !== false && it.hearingImpaired) score -= 60;
      if (it.downloads && it.downloads > 0) score += Math.min(120, Math.round(Math.log(it.downloads + 1) * 12));
      if (it.url && /\.vtt(?:$|[?#])/i.test(it.url)) score += 15;
      // Preserve slight provider order diversity
      score += Math.max(0, 20 - li * 3);
      flat.push({ item: it, score });
    }
  }
  flat.sort((a, b) => b.score - a.score);
  return flat.slice(0, Math.max(1, opts?.limit ?? 60)).map((x) => x.item);
}
