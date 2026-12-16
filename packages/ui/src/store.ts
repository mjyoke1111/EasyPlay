import { useSyncExternalStore } from 'react';
import { api, type PlayerRequest, type UpdateCheckResult } from './api';

export class Store<T extends object> {
  private state: T;
  private listeners = new Set<() => void>();
  constructor(initial: T) {
    this.state = initial;
  }
  get = (): T => this.state;
  set = (patch: Partial<T>): void => {
    const keys = Object.keys(patch) as Array<keyof T>;
    let changed = false;
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (!Object.is(this.state[k], patch[k])) {
        changed = true;
        break;
      }
    }
    if (!changed) return;
    this.state = { ...this.state, ...patch };
    this.listeners.forEach((l) => l());
  };
  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };
}

export const useStore = <T extends object>(store: Store<T>): T => useSyncExternalStore(store.subscribe, store.get);

export function useStoreSelector<T extends object, S>(store: Store<T>, selector: (s: T) => S): S {
  const getSnapshot = (): S => selector(store.get());
  return useSyncExternalStore(store.subscribe, getSnapshot, getSnapshot);
}

export interface Toast { id: number; text: string; kind?: 'info' | 'error' | 'ok'; }
export interface MenuItem { label: string; onSelect: () => void; danger?: boolean; }
export interface BrowseChain {
  sites: Array<{ url: string; host: string; search?: boolean; query?: string }>;
  idx: number;
  meta: {
    title: string; year?: string; imdb?: string; tmdb?: string; name?: string;
    poster?: string; backdrop?: string; anime?: boolean; season?: number; episode?: number; fromStart?: boolean;
  };
}

interface UiState {
  toasts: Toast[];
  player: PlayerRequest | null;
  connected: boolean;
  siteServers: Array<{ k: string; label: string; on: boolean; kind: string }>;
  pendingSiteSwitch: boolean;
  chain: { active: boolean; idx: number; total: number; host: string };
  browseChain: BrowseChain | null;
  menu: { items: MenuItem[]; x: number; y: number } | null;
  remote: { id: string; name: string } | null;
  updateNotice: UpdateCheckResult | null;
}

export const ui = new Store<UiState>({
  toasts: [], player: null, connected: false, siteServers: [], pendingSiteSwitch: false,
  chain: { active: false, idx: 0, total: 0, host: '' }, browseChain: null, menu: null, remote: null,
  updateNotice: null
});

export function openMenu(items: MenuItem[], at?: { x: number; y: number }): void {
  if (!items.length) return;
  ui.set({ menu: { items, x: at?.x ?? Math.round(window.innerWidth / 2 - 110), y: at?.y ?? 120 } });
}
export const closeMenu = (): void => ui.set({ menu: null });

let toastSeq = 0;
export function toast(text: string, kind: Toast['kind'] = 'info'): void {
  const id = ++toastSeq;
  ui.set({ toasts: [...ui.get().toasts, { id, text, kind }] });
  setTimeout(() => ui.set({ toasts: ui.get().toasts.filter((t) => t.id !== id) }), 4000);
}

export const openPlayer = (req: PlayerRequest): void => ui.set({ player: req });
export const closePlayer = (): void => ui.set({ player: null });

export function requestEpisode(season: number, episode: number): void {
  const req = ui.get().player;
  if (!req) return;
  if (!req.siteSession) { toast('Pick the episode on the site', 'info'); return; }
  closePlayer();
  toast(`Opening S${season}E${episode}…`, 'info');
  void api.site.episode(req.siteSession, season, episode).catch(() => undefined);
  navigate(`/browse?session=${encodeURIComponent(req.siteSession)}`);
}

export const navigate = (hash: string): void => { location.hash = hash; };
export const currentRoute = (): string =>
  typeof location !== 'undefined' ? (location.hash.replace(/^#/, '') || '/home') : '/home';
export const useRoute = (): string =>
  useSyncExternalStore(
    (cb) => {
      window.addEventListener('hashchange', cb);
      return () => window.removeEventListener('hashchange', cb);
    },
    currentRoute
  );
