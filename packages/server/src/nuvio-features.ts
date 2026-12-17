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
import { fetchBuffer, withTimeoutFallback, type Dispatcher } from './util';
import { assertSafeUrl, isSafeKey } from './ssrf';
import { buildStreamAddonUrl, normalizeStreamAddonUrl } from './streamaddon';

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

const hasOwn = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);

export function watchedKey(imdb: string, season?: number, episode?: number): string {
  const clean = imdb.trim();
  const hasEp = typeof season === 'number' && Number.isFinite(season) && season >= 0 && typeof episode === 'number' && Number.isFinite(episode) && episode >= 1;
  return hasEp ? `${clean}:s${season}:e${episode}` : clean;
}

/** Watched movies & episodes store with Trakt/Simkl bidirectional merge. */
export class WatchedManager {
  constructor(private readonly store: JsonStore<Record<string, WatchedEntry>>) {}

  version(): number {
    return this.store.version;
  }

  all(): Record<string, WatchedEntry> {
    return this.store.get();
  }

  list(): WatchedEntry[] {
    return Object.values(this.store.get()).sort((a, b) => (Date.parse(b.watchedAt) || 0) - (Date.parse(a.watchedAt) || 0));
  }

  has(imdb: string, season?: number, episode?: number): boolean {
    const key = watchedKey(imdb, season, episode);
    const map = this.store.get();
    return isSafeKey(key) && hasOwn(map, key) && Boolean(map[key]);
  }

  mark(entry: Omit<WatchedEntry, 'key' | 'watchedAt'> & { watchedAt?: string }): WatchedEntry {
    const key = watchedKey(entry.imdb, entry.season, entry.episode);
    const full: WatchedEntry = {
      ...entry,
      key,
      watchedAt: entry.watchedAt || new Date().toISOString()
    };
    if (isSafeKey(key)) this.store.update((map) => { map[key] = full; });
    return full;
  }

  unmark(imdb: string, season?: number, episode?: number): boolean {
    const key = watchedKey(imdb, season, episode);
    if (!isSafeKey(key)) return false;
    let removed = false;
    this.store.update((map) => {
      if (hasOwn(map, key)) { delete map[key]; removed = true; }
    });
    return removed;
  }

  clear(): void {
    this.store.set({});
  }

  setBatch(
    imdb: string,
    type: 'movie' | 'series',
    episodes: Array<{ season: number; episode: number; title?: string }>,
    watched: boolean
  ): number {
    const now = new Date().toISOString();
    let changed = 0;
    this.store.update((map) => {
      for (const ep of episodes) {
        const key = watchedKey(imdb, ep.season, ep.episode);
        if (!isSafeKey(key)) continue;
        if (watched) {
          if (!hasOwn(map, key)) changed += 1;
          map[key] = { key, imdb, type, season: ep.season, episode: ep.episode, title: ep.title, watchedAt: now, source: 'local' };
        } else if (hasOwn(map, key)) {
          delete map[key];
          changed += 1;
        }
      }
    });
    return changed;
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
        if (!e?.key || !e.imdb || !isSafeKey(e.key)) continue;
        const cur = hasOwn(map, e.key) ? map[e.key] : undefined;
        const inMs = Date.parse(e.watchedAt) || 0;
        const curMs = cur ? (Date.parse(cur.watchedAt) || 0) : -1;
        if (!cur || inMs > curMs) {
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
    return structuredClone({
      myList: this.stores.mylist.get(),
      continueList: this.stores.cont.get(),
      favorites: this.stores.favorites.get(),
      resume: this.stores.resume.get(),
      watched: this.stores.watched.get()
    });
  }

  private restoreSnapshot(snap?: ProfileSnapshot): void {
    const s = structuredClone(snap ?? { myList: [], continueList: [], favorites: [], resume: {}, watched: {} });
    this.stores.mylist.set(s.myList ?? []);
    this.stores.cont.set(s.continueList ?? []);
    this.stores.favorites.set(s.favorites ?? []);
    this.stores.resume.set(s.resume ?? {});
    this.stores.watched.set(s.watched ?? {});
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
    if (!isSafeKey(id)) throw new Error('Invalid profile id');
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

const CALENDAR_SHOW_CAP = 20;
const CALENDAR_META_CONCURRENCY = 5;
const CALENDAR_META_TIMEOUT_MS = 4000;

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
  const shows = [...showMap.values()].slice(0, CALENDAR_SHOW_CAP);
  if (!shows.length) return [];

  const DAY_MS = 86_400_000;
  const startOfToday = new Date(nowMs);
  startOfToday.setUTCHours(0, 0, 0, 0);
  const today0 = startOfToday.getTime();
  const minMs = today0 - 14 * DAY_MS;
  const maxMs = today0 + 35 * DAY_MS;

  const metas: Array<Awaited<ReturnType<CatalogService['meta']>> | null> = new Array(shows.length).fill(null);
  let cursor = 0;
  const workers = Math.min(CALENDAR_META_CONCURRENCY, shows.length);
  await Promise.all(
    Array.from({ length: workers }, async () => {
      while (cursor < shows.length) {
        const idx = cursor++;
        metas[idx] = await withTimeoutFallback(
          catalog.meta('series', shows[idx].id).catch(() => null),
          CALENDAR_META_TIMEOUT_MS,
          null
        );
      }
    })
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

export type StremioCatalogMediaType = 'movie' | 'series' | 'anime' | 'tv' | 'channel';

export interface StremioCatalogRef {
  addonUrl: string;
  addonName: string;
  type: StremioCatalogMediaType;
  id: string;
  name: string;
  defaultExtra?: string;
  supportsSearch?: boolean;
}

const ALLOWED_CATALOG_TYPES = new Set<StremioCatalogMediaType>(['movie', 'series', 'anime', 'tv', 'channel']);

/** Read declared movie/series/anime/tv catalogs from a Stremio addon manifest.json. */
export async function probeStremioCatalogAddon(
  url: string,
  dispatcher?: Dispatcher,
  opts?: { allowLoopback?: boolean }
): Promise<{
  ok: boolean;
  root?: string;
  name?: string;
  catalogs?: StremioCatalogRef[];
  searchCatalogs?: StremioCatalogRef[];
  error?: string;
}> {
  const root = normalizeStreamAddonUrl(url);
  if (!/^https?:\/\//i.test(root)) return { ok: false, error: 'Addon URL must start with http:// or https://' };
  const allowLoopback = Boolean(opts?.allowLoopback);
  try {
    assertSafeUrl(root, { allowLoopback });
    const res = await fetchBuffer(buildStreamAddonUrl(root, '/manifest.json'), {
      headers: { accept: 'application/json', 'user-agent': `EasyPlay/${APP_VERSION}` },
      dispatcher,
      timeoutMs: 8000,
      allowLoopback
    });
    if (res.status >= 400) return { ok: false, error: `HTTP ${res.status}` };
    const manifest = JSON.parse(res.body.toString('utf8')) as {
      name?: string;
      catalogs?: Array<{
        type?: string;
        id?: string;
        name?: string;
        extra?: Array<{ name?: string; isRequired?: boolean; options?: unknown[] }>;
      }>;
    };
    const addonName = (manifest.name ?? '').trim() || hostOf(root, 'Addon');
    const cats: StremioCatalogRef[] = [];
    const searchCats: StremioCatalogRef[] = [];
    for (const c of Array.isArray(manifest.catalogs) ? manifest.catalogs : []) {
      const rawType = String(c.type ?? '').toLowerCase().trim() as StremioCatalogMediaType;
      if (!ALLOWED_CATALOG_TYPES.has(rawType) || !c.id) continue;
      const extras = Array.isArray(c.extra) ? c.extra : [];
      const supportsSearch = extras.some((e) => e?.name === 'search');
      const requiredExtras = extras.filter((e) => e?.isRequired);
      const refBase: StremioCatalogRef = {
        addonUrl: root,
        addonName,
        type: rawType,
        id: String(c.id),
        name: String(c.name || c.id),
        ...(supportsSearch ? { supportsSearch: true } : {})
      };
      if (supportsSearch && searchCats.length < 6) {
        searchCats.push(refBase);
      }
      if (requiredExtras.length === 0) {
        if (cats.length < 16) cats.push(refBase);
        continue;
      }
      // If the only required extra is e.g. genre/filter with advertised options[], pick its default option so Home rows work!
      if (requiredExtras.length === 1 && requiredExtras[0].name && requiredExtras[0].name !== 'search') {
        const firstOpt = Array.isArray(requiredExtras[0].options)
          ? requiredExtras[0].options.find((o) => typeof o === 'string' && o.trim())
          : undefined;
        if (typeof firstOpt === 'string' && cats.length < 16) {
          cats.push({
            ...refBase,
            defaultExtra: `${encodeURIComponent(requiredExtras[0].name)}=${encodeURIComponent(firstOpt.trim())}`
          });
        }
      }
    }
    return { ok: true, root, name: addonName, catalogs: cats, searchCatalogs: searchCats };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}

export async function fetchStremioAddonCatalogItems(
  addonRoot: string,
  type: StremioCatalogMediaType,
  catId: string,
  dispatcher?: Dispatcher,
  opts?: { allowLoopback?: boolean; extra?: string; timeoutMs?: number }
): Promise<CatalogTitle[]> {
  const root = normalizeStreamAddonUrl(addonRoot);
  if (!/^https?:\/\//i.test(root) || !catId) return [];
  const allowLoopback = Boolean(opts?.allowLoopback);
  const safeExtra =
    typeof opts?.extra === 'string' && /^[a-z0-9_.-]+=[^/?#\r\n]{1,200}$/i.test(opts.extra.trim())
      ? opts.extra.trim()
      : '';
  const suffix = safeExtra
    ? `/catalog/${encodeURIComponent(type)}/${encodeURIComponent(catId)}/${safeExtra}.json`
    : `/catalog/${encodeURIComponent(type)}/${encodeURIComponent(catId)}.json`;
  const pathUrl = buildStreamAddonUrl(root, suffix);
  try {
    assertSafeUrl(root, { allowLoopback });
    const res = await fetchBuffer(pathUrl, {
      headers: { accept: 'application/json', 'user-agent': `EasyPlay/${APP_VERSION}` },
      dispatcher,
      timeoutMs: opts?.timeoutMs ?? 8000,
      allowLoopback
    });
    if (res.status !== 200) return [];
    const mappedType: 'movie' | 'series' = type === 'movie' ? 'movie' : 'series';
    const items = parseCinemetaList(res.body.toString('utf8'), mappedType).slice(0, 40);
    return type === 'anime' ? items.map((it) => ({ ...it, anime: true })) : items;
  } catch {
    return [];
  }
}
