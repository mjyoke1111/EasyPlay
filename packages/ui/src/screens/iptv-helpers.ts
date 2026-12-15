export type Kind = 'm3u' | 'xtream' | 'stalker' | 'stream';
export type ViewMode = 'channels' | 'countries' | 'epg' | 'multiview';
export type CheckState = { running: boolean; tested: number; total: number; offline: number };
export type MenuOpt = { label: string; danger?: boolean; onSelect: () => void };

export const DISMISSED_KEY = 'easyplay.iptvDismissed';
export const EMPTY_FORM = { name: '', kind: 'm3u' as Kind, url: '', username: '', password: '', mac: '', epgUrl: '' };
export const VIRT_ROW_H = 66;
export const VIRT_OVERSCAN = 6;

/** ISO-3166 alpha-2 -> flag emoji (regional indicators). */
export function countryFlag(code: string): string {
  const cc = (code || '').trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(cc)) return '🌐';
  const cc2 = cc === 'UK' ? 'GB' : cc;
  return String.fromCodePoint(0x1f1e6 + cc2.charCodeAt(0) - 65, 0x1f1e6 + cc2.charCodeAt(1) - 65);
}

let regionNames: { of: (c: string) => string | undefined } | null | undefined;
/** ISO-3166 alpha-2 -> localized country name (falls back to the code). */
export function countryName(code: string): string {
  const cc = (code || '').trim().toUpperCase();
  if (cc === 'INT') return 'International';
  if (regionNames === undefined) {
    try {
      const DN = (Intl as unknown as { DisplayNames?: new (l: string[], o: { type: string }) => { of: (c: string) => string | undefined } }).DisplayNames;
      regionNames = DN ? new DN([typeof navigator !== 'undefined' ? navigator.language : 'en', 'en'], { type: 'region' }) : null;
    } catch { regionNames = null; }
  }
  try { return (regionNames && regionNames.of(cc === 'UK' ? 'GB' : cc)) || cc; } catch { return cc; }
}

export function fmtShortTime(ms: number): string {
  try {
    return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}
