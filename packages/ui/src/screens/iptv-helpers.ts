export type Kind = 'm3u' | 'xtream' | 'stalker' | 'stream';
export type ViewMode = 'channels' | 'countries' | 'epg' | 'multiview';
export type CheckState = { running: boolean; tested: number; total: number; offline: number };
export type MenuOpt = { label: string; danger?: boolean; onSelect: () => void };

export const DISMISSED_KEY = 'easyplay.iptvDismissed';
export const EMPTY_FORM = { name: '', kind: 'm3u' as Kind, url: '', username: '', password: '', mac: '', epgUrl: '' };
export const VIRT_ROW_H = 66;
export const VIRT_OVERSCAN = 6;

export interface CountryCardItem {
  code: string;
  name: string;
  flag: string;
  count: number;
}

const FALLBACK_COUNTRY_NAMES: Record<string, string> = {
  US: 'United States', IN: 'India', RU: 'Russia', DE: 'Germany', IT: 'Italy',
  BR: 'Brazil', SE: 'Sweden', ES: 'Spain', DO: 'Dominican Republic', RO: 'Romania',
  FR: 'France', CL: 'Chile', NL: 'Netherlands', PE: 'Peru', PL: 'Poland',
  TR: 'Türkiye', GB: 'United Kingdom', CA: 'Canada', AU: 'Australia', MX: 'Mexico',
  JP: 'Japan', KR: 'South Korea', BD: 'Bangladesh', PK: 'Pakistan', ID: 'Indonesia',
  PH: 'Philippines', PT: 'Portugal', GR: 'Greece', UA: 'Ukraine', AR: 'Argentina',
  CO: 'Colombia', CN: 'China', TW: 'Taiwan', HK: 'Hong Kong', SA: 'Saudi Arabia',
  AE: 'United Arab Emirates', EG: 'Egypt', ZA: 'South Africa', NG: 'Nigeria',
  VN: 'Vietnam', TH: 'Thailand', MY: 'Malaysia', BE: 'Belgium', CH: 'Switzerland',
  AT: 'Austria', NO: 'Norway', DK: 'Denmark', FI: 'Finland', IE: 'Ireland',
  NZ: 'New Zealand', CZ: 'Czechia', HU: 'Hungary', IL: 'Israel'
};

/** ISO-3166 alpha-2 -> flag emoji (regional indicators). */
export function countryFlag(code: string): string {
  const cc = (code || '').trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(cc)) return '🌐';
  const cc2 = cc === 'UK' ? 'GB' : cc;
  return String.fromCodePoint(0x1f1e6 + cc2.charCodeAt(0) - 65, 0x1f1e6 + cc2.charCodeAt(1) - 65);
}

let regionNames: { of: (c: string) => string | undefined } | null | undefined;
/** ISO-3166 alpha-2 -> localized country name (with Chrome 53 fallback table). */
export function countryName(code: string): string {
  const cc = (code || '').trim().toUpperCase();
  if (!cc) return '';
  if (cc === 'INT') return 'International';
  const cc2 = cc === 'UK' ? 'GB' : cc;
  if (regionNames === undefined) {
    try {
      const DN = (Intl as unknown as { DisplayNames?: new (l: string[], o: { type: string }) => { of: (c: string) => string | undefined } }).DisplayNames;
      regionNames = DN ? new DN([typeof navigator !== 'undefined' ? navigator.language : 'en', 'en'], { type: 'region' }) : null;
    } catch { regionNames = null; }
  }
  try {
    const resolved = regionNames && regionNames.of(cc2);
    if (resolved && resolved.toUpperCase() !== cc2) return resolved;
  } catch { /* fall through to static map */ }
  return Object.prototype.hasOwnProperty.call(FALLBACK_COUNTRY_NAMES, cc2) ? FALLBACK_COUNTRY_NAMES[cc2] : cc;
}

/** Build country cards sorted descending by channel count, tie-broken alphabetically. */
export function buildCountryCards(
  countries: string[],
  countryCounts: Record<string, number>,
  query: string
): CountryCardItem[] {
  const countKeys = Object.keys(countryCounts);
  const hasCounts = countKeys.length > 0;
  const rawCodes = hasCounts ? countKeys : countries;
  const seen = new Set<string>();
  const q = (query || '').trim().toLowerCase();
  const out: CountryCardItem[] = [];
  for (let i = 0; i < rawCodes.length; i++) {
    const code = (rawCodes[i] || '').trim().toUpperCase();
    if (!code || seen.has(code)) continue;
    seen.add(code);
    const count = Object.prototype.hasOwnProperty.call(countryCounts, rawCodes[i])
      ? countryCounts[rawCodes[i]]
      : (Object.prototype.hasOwnProperty.call(countryCounts, code) ? countryCounts[code] : 0);
    if (hasCounts && count <= 0) continue;
    const name = countryName(code);
    if (q && name.toLowerCase().indexOf(q) < 0 && code.toLowerCase() !== q) continue;
    out.push({ code, name, flag: countryFlag(code), count });
  }
  out.sort((a, b) => (b.count !== a.count ? b.count - a.count : a.name.localeCompare(b.name)));
  return out;
}

/** Format "Category · Country" subtitle for channel and Continue Watching cards. */
export function formatChannelSubtitle(group?: string, country?: string, fallback = 'Live TV'): string {
  const cleanGroup = (group || '').split(';')[0].trim();
  const rawCc = (country || '').split(';')[0].trim().toUpperCase();
  const cName = rawCc ? countryName(rawCc) : '';
  if (cleanGroup && cName && cleanGroup.toLowerCase() !== cName.toLowerCase()) {
    return `${cleanGroup} · ${cName}`;
  }
  return cleanGroup || cName || fallback;
}

/** 1–2 character uppercase monogram for channels without logos. */
export function channelMonogram(name: string): string {
  const cleaned = (name || '').replace(/[^a-zA-Z0-9\s]+/g, ' ').trim();
  if (!cleaned) return 'TV';
  const words = cleaned.split(/\s+/);
  if (words.length >= 2) return (words[0].charAt(0) + words[1].charAt(0)).toUpperCase();
  return words[0].slice(0, 2).toUpperCase();
}

export function fmtShortTime(ms: number): string {
  try {
    return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}
