import {
  APP_VERSION,
  hostOf,
  parseCinemetaList,
  type AppSettings,
  type CalendarEpisode,
  type CatalogTitle,
  type ContinueEntry,
  type FavoriteEntry,
  type MyListItem,
  type ResumeEntry,
  type UserProfile,
  type WatchedEntry
} from '@easyplay/core';
import type { JsonStore } from './storage';
import type { CatalogService } from './catalog';
import type { LibraryService } from './library';
import { fetchBuffer, type Dispatcher } from './util';

export const DEFAULT_PROFILE: UserProfile = {
  id: 'default',
  name: 'Main',
  avatar: '🎬',
  color: '#FF2E5B',
  kids: false,
  createdAt: '2026-01-01T00:00:00.000Z'
};

export interface ProfileSnapshot {
  myList: MyListItem[];
  continueList: ContinueEntry[];
  favorites: FavoriteEntry[];
  resume: Record<string, ResumeEntry>;
  watched: Record<string, WatchedEntry>;
}

export function watchedKey(imdb: string, season?: number, episode?: number): string {
  const clean = imdb.trim();
  return season && episode ? `${clean}:s${season}:e${episode}` : clean;
}

/** Watched movies & episodes store with Trakt/Simkl bidirectional merge. */
export class WatchedManager {
  constructor(private readonly store: JsonStore<Record<string, WatchedEntry>>) {}

  all(): Record<string, WatchedEntry> {
    return this.store.get();
  }

  list(): WatchedEntry[] {
    return Object.values(this.store.get()).sort((a, b) => b.watchedAt.localeCompare(a.watchedAt));
  }

  has(imdb: string, season?: number, episode?: number): boolean {
    return Boolean(this.store.get()[watchedKey(imdb, season, episode)]);
  }

  mark(entry: Omit<WatchedEntry, 'key' | 'watchedAt'> & { watchedAt?: string }): WatchedEntry {
    const key = watchedKey(entry.imdb, entry.season, entry.episode);
    const full: WatchedEntry = {
      ...entry,
      key,
      watchedAt: entry.watchedAt || new Date().toISOString()
    };
    this.store.update((map) => { map[key] = full; });
    return full;
  }

  unmark(imdb: string, season?: number, episode?: number): boolean {
    const key = watchedKey(imdb, season, episode);
    let removed = false;
    this.store.update((map) => {
      if (map[key]) { delete map[key]; removed = true; }
    });
    return removed;
  }

  toggle(entry: Omit<WatchedEntry, 'key' | 'watchedAt'> & { watched?: boolean }): { watched: boolean; entry?: WatchedEntry } {
    const exists = this.has(entry.imdb, entry.season, entry.episode);
    const target = entry.watched !== undefined ? entry.watched : !exists;
    if (target) {
      return { watched: true, entry: this.mark(entry) };
    }
    this.unmark(entry.imdb, entry.season, entry.episode);
    return { watched: false };
  }

  merge(entries: WatchedEntry[]): number {
    let added = 0;
    this.store.update((map) => {
      for (const e of entries) {
        if (!e?.key || !e.imdb) continue;
        const cur = map[e.key];
        if (!cur || e.watchedAt > cur.watchedAt) {
          map[e.key] = e;
          if (!cur) added += 1;
        }
      }
    });
    return added;
  }
}

/** Household multi-profile manager (Nuvio-style isolated libraries + Kids Mode). */
export class ProfileManager {
  constructor(
    private readonly settings: JsonStore<AppSettings>,
    private readonly vault: JsonStore<Record<string, ProfileSnapshot>>,
    private readonly stores: {
      mylist: JsonStore<MyListItem[]>;
      cont: JsonStore<ContinueEntry[]>;
      favorites: JsonStore<FavoriteEntry[]>;
      resume: JsonStore<Record<string, ResumeEntry>>;
      watched: JsonStore<Record<string, WatchedEntry>>;
    }
  ) {
    this.ensureDefault();
  }

  private ensureDefault(): UserProfile[] {
    const s = this.settings.get();
    const list = Array.isArray(s.profiles) && s.profiles.length ? s.profiles : [DEFAULT_PROFILE];
    if (!Array.isArray(s.profiles) || !s.profiles.length || !s.activeProfileId) {
      this.settings.update((st) => {
        st.profiles = list;
        st.activeProfileId = st.activeProfileId || list[0].id;
      });
    }
    return list;
  }

  list(): { activeId: string; active: UserProfile; profiles: UserProfile[] } {
    const profiles = this.ensureDefault();
    const activeId = this.settings.get().activeProfileId || 'default';
    const active = profiles.find((p) => p.id === activeId) ?? profiles[0];
    return { activeId: active.id, active, profiles };
  }

  private captureCurrent(): ProfileSnapshot {
    return {
      myList: [...this.stores.mylist.get()],
      continueList: [...this.stores.cont.get()],
      favorites: [...this.stores.favorites.get()],
      resume: { ...this.stores.resume.get() },
      watched: { ...this.stores.watched.get() }
    };
  }

  private restoreSnapshot(snap?: ProfileSnapshot): void {
    const s = snap ?? { myList: [], continueList: [], favorites: [], resume: {}, watched: {} };
    this.stores.mylist.set([...(s.myList ?? [])]);
    this.stores.cont.set([...(s.continueList ?? [])]);
    this.stores.favorites.set([...(s.favorites ?? [])]);
    this.stores.resume.set({ ...(s.resume ?? {}) });
    this.stores.watched.set({ ...(s.watched ?? {}) });
  }

  create(input: { name: string; avatar?: string; color?: string; kids?: boolean }): UserProfile {
    const profiles = this.ensureDefault();
    if (profiles.length >= 8) throw new Error('Maximum 8 profiles supported');
    const name = String(input.name ?? '').trim().slice(0, 28);
    if (!name) throw new Error('Profile name is required');
    const prof: UserProfile = {
      id: `prof-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      name,
      avatar: (input.avatar || (input.kids ? '🧸' : '🍿')).slice(0, 4),
      color: /^#[0-9a-fA-F]{6}$/.test(input.color || '') ? input.color! : (input.kids ? '#38BDF8' : '#8B5CF6'),
      kids: Boolean(input.kids),
      createdAt: new Date().toISOString()
    };
    this.settings.update((st) => {
      st.profiles = [...(st.profiles ?? [DEFAULT_PROFILE]), prof];
    });
    this.vault.update((v) => {
      v[prof.id] = { myList: [], continueList: [], favorites: [], resume: {}, watched: {} };
    });
    return prof;
  }

  update(id: string, patch: { name?: string; avatar?: string; color?: string; kids?: boolean }): UserProfile {
    const { profiles } = this.list();
    const cur = profiles.find((p) => p.id === id);
    if (!cur) throw new Error('Profile not found');
    const updated: UserProfile = {
      ...cur,
      ...(patch.name !== undefined && patch.name.trim() ? { name: patch.name.trim().slice(0, 28) } : {}),
      ...(patch.avatar !== undefined && patch.avatar.trim() ? { avatar: patch.avatar.trim().slice(0, 4) } : {}),
      ...(patch.color && /^#[0-9a-fA-F]{6}$/.test(patch.color) ? { color: patch.color } : {}),
      ...(patch.kids !== undefined && id !== 'default' ? { kids: Boolean(patch.kids) } : {})
    };
    this.settings.update((st) => {
      st.profiles = (st.profiles ?? [DEFAULT_PROFILE]).map((p) => (p.id === id ? updated : p));
      if (st.activeProfileId === id && updated.kids) st.showAdult = false;
    });
    return updated;
  }

  activate(targetId: string): { activeId: string; active: UserProfile; profiles: UserProfile[] } {
    const { activeId, profiles } = this.list();
    const target = profiles.find((p) => p.id === targetId);
    if (!target) throw new Error('Profile not found');
    if (activeId !== target.id) {
      const snap = this.captureCurrent();
      this.vault.update((v) => { v[activeId] = snap; });
      const nextSnap = this.vault.get()[target.id];
      this.restoreSnapshot(nextSnap);
      this.settings.update((st) => {
        st.activeProfileId = target.id;
        if (target.kids) st.showAdult = false;
      });
    }
    return this.list();
  }

  remove(id: string): { activeId: string; active: UserProfile; profiles: UserProfile[] } {
    if (id === 'default') throw new Error('Main profile cannot be deleted');
    const { activeId } = this.list();
    if (activeId === id) this.activate('default');
    this.settings.update((st) => {
      st.profiles = (st.profiles ?? [DEFAULT_PROFILE]).filter((p) => p.id !== id);
    });
    this.vault.update((v) => { delete v[id]; });
    return this.list();
  }
}

/** Build Upcoming & Recently Aired Episode Calendar from series in My List & Continue Watching. */
export async function buildEpisodeCalendar(
  library: LibraryService,
  catalog: CatalogService,
  watched: WatchedManager,
  nowMs = Date.now()
): Promise<CalendarEpisode[]> {
  const showMap = new Map<string, { id: string; name: string; poster?: string; tmdb?: string }>();
  for (const c of library.listContinue()) {
    if (c.type === 'series' && c.id && !showMap.has(c.id)) {
      showMap.set(c.id, { id: c.id, name: c.name, poster: c.poster, tmdb: c.tmdb });
    }
  }
  for (const m of library.listMyList()) {
    if (m.type === 'series' && m.id && !showMap.has(m.id)) {
      showMap.set(m.id, { id: m.id, name: m.name, poster: m.poster });
    }
  }
  const shows = [...showMap.values()].slice(0, 20);
  if (!shows.length) return [];

  const DAY_MS = 86_400_000;
  const startOfToday = new Date(nowMs);
  startOfToday.setUTCHours(0, 0, 0, 0);
  const today0 = startOfToday.getTime();
  const minMs = today0 - 14 * DAY_MS;
  const maxMs = today0 + 35 * DAY_MS;

  const metas = await Promise.all(
    shows.map((s) => catalog.meta('series', s.id).catch(() => null))
  );

  const out: CalendarEpisode[] = [];
  for (let i = 0; i < shows.length; i++) {
    const s = shows[i];
    const meta = metas[i];
    if (!meta?.episodes?.length) continue;
    for (const ep of meta.episodes) {
      if (!ep.released) continue;
      const airMs = Date.parse(ep.released);
      if (!Number.isFinite(airMs) || airMs < minMs || airMs > maxMs) continue;
      const bucket: CalendarEpisode['bucket'] =
        airMs >= today0 && airMs < today0 + DAY_MS
          ? 'today'
          : airMs >= today0 + DAY_MS && airMs < today0 + 7 * DAY_MS
            ? 'week'
            : airMs >= today0 + 7 * DAY_MS
              ? 'upcoming'
              : 'recent';
      out.push({
        imdb: meta.id || s.id,
        tmdb: meta.tmdb || s.tmdb,
        showName: meta.name || s.name,
        poster: meta.poster || s.poster,
        season: ep.season,
        episode: ep.number,
        episodeTitle: ep.title,
        overview: ep.overview,
        thumb: ep.thumb,
        released: ep.released,
        bucket,
        watched: watched.has(meta.id || s.id, ep.season, ep.number)
      });
    }
  }
  return out.sort((a, b) => Date.parse(a.released) - Date.parse(b.released));
}

export interface StremioCatalogRef {
  addonUrl: string;
  addonName: string;
  type: 'movie' | 'series';
  id: string;
  name: string;
}

/** Read declared movie/series catalogs from a Stremio addon manifest.json. */
export async function probeStremioCatalogAddon(
  url: string,
  dispatcher?: Dispatcher
): Promise<{ ok: boolean; root?: string; name?: string; catalogs?: StremioCatalogRef[]; error?: string }> {
  const root = url.trim().replace(/^stremio:\/\//i, 'https://').replace(/\/+$/, '').replace(/\/manifest\.json$/i, '');
  if (!/^https?:\/\//i.test(root)) return { ok: false, error: 'Addon URL must start with http:// or https://' };
  try {
    const res = await fetchBuffer(`${root}/manifest.json`, {
      headers: { accept: 'application/json', 'user-agent': `EasyPlay/${APP_VERSION}` },
      dispatcher,
      timeoutMs: 8000
    });
    if (res.status >= 400) return { ok: false, error: `HTTP ${res.status}` };
    const manifest = JSON.parse(res.body.toString('utf8')) as {
      name?: string;
      catalogs?: Array<{ type?: string; id?: string; name?: string; extra?: Array<{ name?: string; isRequired?: boolean }> }>;
    };
    const addonName = (manifest.name ?? '').trim() || hostOf(root, 'Addon');
    const cats: StremioCatalogRef[] = [];
    for (const c of Array.isArray(manifest.catalogs) ? manifest.catalogs : []) {
      const tp = c.type === 'series' ? 'series' : c.type === 'movie' ? 'movie' : null;
      if (!tp || !c.id) continue;
      if (Array.isArray(c.extra) && c.extra.some((e) => e.isRequired)) continue;
      cats.push({ addonUrl: root, addonName, type: tp, id: String(c.id), name: String(c.name || c.id) });
      if (cats.length >= 12) break;
    }
    return { ok: true, root, name: addonName, catalogs: cats };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}

export async function fetchStremioAddonCatalogItems(
  addonRoot: string,
  type: 'movie' | 'series',
  catId: string,
  dispatcher?: Dispatcher
): Promise<CatalogTitle[]> {
  const root = addonRoot.trim().replace(/\/+$/, '').replace(/\/manifest\.json$/i, '');
  if (!/^https?:\/\//i.test(root) || !catId) return [];
  try {
    const res = await fetchBuffer(`${root}/catalog/${type}/${encodeURIComponent(catId)}.json`, {
      headers: { accept: 'application/json', 'user-agent': `EasyPlay/${APP_VERSION}` },
      dispatcher,
      timeoutMs: 8000
    });
    if (res.status !== 200) return [];
    return parseCinemetaList(res.body.toString('utf8'), type).slice(0, 40);
  } catch {
    return [];
  }
}
