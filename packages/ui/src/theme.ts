import { useSyncExternalStore } from 'react';

export type ThemeId = 'midnight' | 'amoled' | 'cinema' | 'aurora' | 'ember' | 'daylight';
export type AccentId = 'rose' | 'violet' | 'cyan' | 'emerald' | 'amber' | 'cobalt';
export type DensityId = 'comfortable' | 'compact';

export interface ThemePreset { id: ThemeId; name: string; desc: string; bg: string; surface: string; rail: string; light?: boolean; }
export interface AccentPreset { id: AccentId; name: string; hex: string; hex2: string; }
export interface ThemeState { theme: ThemeId; accent: AccentId; density: DensityId; reducedMotion: boolean; }
export interface SubStyle { size: number; pos: number; color: string; background: number; timing: number; }

export const THEMES: ThemePreset[] = [
  { id: 'midnight', name: 'Midnight', desc: 'Classic velvet dark', bg: '#0E0C13', surface: '#1A1721', rail: '#131019' },
  { id: 'amoled', name: 'OLED Black', desc: 'True black contrast', bg: '#000000', surface: '#0D0D12', rail: '#060609' },
  { id: 'cinema', name: 'Obsidian', desc: 'Deep cinema slate', bg: '#090D16', surface: '#121A2A', rail: '#0C1220' },
  { id: 'aurora', name: 'Aurora', desc: 'Nordic deep teal', bg: '#071117', surface: '#10212A', rail: '#09171E' },
  { id: 'ember', name: 'Ember', desc: 'Warm theater dark', bg: '#120E0D', surface: '#201917', rail: '#161110' },
  { id: 'daylight', name: 'Daylight', desc: 'Crisp studio light', bg: '#F5F6FA', surface: '#FFFFFF', rail: '#ECEEF6', light: true }
];

export const ACCENTS: AccentPreset[] = [
  { id: 'rose', name: 'Rose', hex: '#FF3B5C', hex2: '#FF5C77' },
  { id: 'violet', name: 'Violet', hex: '#8B5CF6', hex2: '#A78BFA' },
  { id: 'cyan', name: 'Cyan', hex: '#06B6D4', hex2: '#22D3EE' },
  { id: 'emerald', name: 'Emerald', hex: '#10B981', hex2: '#34D399' },
  { id: 'amber', name: 'Amber', hex: '#F59E0B', hex2: '#FBBF24' },
  { id: 'cobalt', name: 'Cobalt', hex: '#3B82F6', hex2: '#60A5FA' }
];

const THEME_IDS = new Set<string>(THEMES.map((t) => t.id));
const ACCENT_IDS = new Set<string>(ACCENTS.map((a) => a.id));
const KEYS = ['easyplay.theme', 'easyplay.accent', 'easyplay.density', 'easyplay.motion'] as const;
const DEFAULT_STATE: ThemeState = { theme: 'midnight', accent: 'rose', density: 'comfortable', reducedMotion: false };

function readStoredThemeState(): ThemeState {
  try {
    const [t, a, d, m] = KEYS.map((k) => localStorage.getItem(k) ?? '');
    return {
      theme: THEME_IDS.has(t) ? (t as ThemeId) : 'midnight',
      accent: ACCENT_IDS.has(a) ? (a as AccentId) : 'rose',
      density: d === 'compact' ? 'compact' : 'comfortable',
      reducedMotion: m === 'reduced'
    };
  } catch {
    return DEFAULT_STATE;
  }
}

let currentState: ThemeState = typeof window !== 'undefined' ? readStoredThemeState() : DEFAULT_STATE;
const listeners = new Set<() => void>();

function applyDomTheme(state: ThemeState): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  root.dataset.theme = state.theme;
  root.dataset.accent = state.accent;
  root.dataset.density = state.density;
  if (state.reducedMotion) root.dataset.motion = 'reduced';
  else delete root.dataset.motion;
  const preset = THEMES.find((t) => t.id === state.theme) ?? THEMES[0];
  const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (meta) meta.content = preset.bg;
  try {
    (window as unknown as { EasyPlayNative?: { setSystemBarColor?: (h: string, l: boolean) => void } }).EasyPlayNative?.setSystemBarColor?.(preset.bg, Boolean(preset.light));
  } catch { /* non-Android */ }
}

export const getThemeState = (): ThemeState => currentState;
export function hasLocalThemeOverrides(): boolean {
  try { return KEYS.some((k) => Boolean(localStorage.getItem(k))); } catch { return false; }
}
export function initThemeFromStorage(): ThemeState {
  currentState = readStoredThemeState();
  applyDomTheme(currentState);
  return currentState;
}

export function applyThemeState(
  patch: Partial<{ theme: string; accent: string; density: string; uiDensity: string; reducedMotion: boolean }>,
  opts?: { persist?: boolean }
): ThemeState {
  const rawD = patch.density ?? patch.uiDensity;
  const next: ThemeState = {
    theme: patch.theme && THEME_IDS.has(patch.theme) ? (patch.theme as ThemeId) : currentState.theme,
    accent: patch.accent && ACCENT_IDS.has(patch.accent) ? (patch.accent as AccentId) : currentState.accent,
    density: rawD === 'compact' || rawD === 'comfortable' ? rawD : currentState.density,
    reducedMotion: typeof patch.reducedMotion === 'boolean' ? patch.reducedMotion : currentState.reducedMotion
  };
  const changed = next.theme !== currentState.theme || next.accent !== currentState.accent || next.density !== currentState.density || next.reducedMotion !== currentState.reducedMotion;
  currentState = next;
  if (opts?.persist !== false) {
    try {
      const vals = [next.theme, next.accent, next.density, next.reducedMotion ? 'reduced' : 'normal'];
      KEYS.forEach((k, i) => localStorage.setItem(k, vals[i]));
    } catch { /* storage unavailable */ }
  }
  applyDomTheme(currentState);
  if (changed) for (const cb of listeners) cb();
  return currentState;
}

export const subscribeTheme = (cb: () => void): (() => void) => { listeners.add(cb); return () => listeners.delete(cb); };
export const useTheme = (): ThemeState => useSyncExternalStore(subscribeTheme, getThemeState, getThemeState);

export const SUB_STYLE_KEY = 'easyplay.substyle';
export const SUB_STYLE_DEFAULT: SubStyle = { size: 26, pos: 64, color: '#ffffff', background: 60, timing: 0 };
export const SUB_COLOR_CHOICES: Array<[string, string]> = [
  ['#ffffff', 'White'], ['#ffe14d', 'Yellow'], ['#7fe7ff', 'Cyan'], ['#8cff8c', 'Green'], ['#ffb3d1', 'Pink'], ['#ffa64d', 'Orange']
];

export function loadSubStyle(): SubStyle {
  try {
    const raw = JSON.parse(window.localStorage.getItem(SUB_STYLE_KEY) ?? '{}') as Partial<SubStyle>;
    const num = (v: unknown, d: number): number => (typeof v === 'number' ? v : d);
    return {
      size: num(raw.size, SUB_STYLE_DEFAULT.size),
      pos: num(raw.pos, SUB_STYLE_DEFAULT.pos),
      color: typeof raw.color === 'string' && raw.color ? raw.color : SUB_STYLE_DEFAULT.color,
      background: num(raw.background, SUB_STYLE_DEFAULT.background),
      timing: num(raw.timing, SUB_STYLE_DEFAULT.timing)
    };
  } catch {
    return SUB_STYLE_DEFAULT;
  }
}
