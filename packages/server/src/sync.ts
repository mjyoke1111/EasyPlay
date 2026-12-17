import { Router } from 'express';
import {
  streamKey,
  type FavoriteEntry,
  type IptvPlaylist,
  type MyListItem,
  type ResumeEntry,
  type SiteSource,
  type WatchedEntry
} from '@easyplay/core';
import type { ServerCtx } from './api';
import { isSafeKey as isSafeKeyBase } from './ssrf';
import { applyCorsHeaders } from './util';

export interface SyncSnapshot {
  exportedAt: number;
  version: 1;
  resume: Record<string, ResumeEntry>;
  favorites: FavoriteEntry[];
  myList: MyListItem[];
  playlists: IptvPlaylist[];
  sites: SiteSource[];
  watched?: WatchedEntry[];
}

export interface SyncMergeCounts {
  resume: number;
  favorites: number;
  myList: number;
  playlists: number;
  sites: number;
  watched?: number;
}

export interface SyncMergeResult {
  ok: true;
  merged: SyncMergeCounts;
  snapshot: SyncSnapshot;
}

const MAX_EPOCH_MS = 8.64e15;
const MAX_FUTURE_SKEW_MS = 24 * 60 * 60 * 1000;
export const SYNC_MAX_RESUME = 2000;
export const SYNC_MAX_FAVORITES = 2000;
export const SYNC_MAX_MYLIST = 2000;
export const SYNC_MAX_PLAYLISTS = 200;
export const SYNC_MAX_SITES = 500;
export const SYNC_MAX_WATCHED = 5000;
const MAX_KEY_LEN = 512;
const MAX_URL_LEN = 4096;
const MAX_TEXT_LEN = 300;
const isSafeKey = (key: string): boolean => isSafeKeyBase(key, MAX_KEY_LEN);
const isPlainObject = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const cleanStr = (v: unknown, maxLen: number): string =>
  typeof v === 'string' ? v.replace(/[\0\r\n]+/g, ' ').trim().slice(0, maxLen) : '';
const hasOwn = (obj: object, key: string): boolean => Object.prototype.hasOwnProperty.call(obj, key);
const MASKED_PLAYLIST_PASSWORD = '\u2022\u2022\u2022\u2022';
const MASKED_PASSWORD_RE = /^\u2022{2,}$/;

export function isMaskedPlaylistPassword(password: unknown): boolean {
  return typeof password === 'string' && MASKED_PASSWORD_RE.test(password.trim());
}

export function sanitizeIptvPlaylist<T extends IptvPlaylist>(playlist: T): T {
  return typeof playlist.password === 'string' && playlist.password.length > 0
    ? { ...playlist, password: MASKED_PLAYLIST_PASSWORD }
    : playlist;
}

export function toEpochMs(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const t = value.trim();
    if (!t) return 0;
    const n = /^\d+$/.test(t) ? Number(t) : Date.parse(t);
    return Number.isFinite(n) ? n : 0;
  }
  return 0;
}

function toIsoTimestamp(value: unknown, fallbackIso: string): string {
  const maxAllowed = Math.min(MAX_EPOCH_MS, Date.now() + MAX_FUTURE_SKEW_MS);
  const ms = typeof value === 'string' && value.trim() ? toEpochMs(value) : typeof value === 'number' && Number.isFinite(value) ? value : 0;
  return ms > 0 && ms <= MAX_EPOCH_MS ? new Date(Math.min(ms, maxAllowed)).toISOString() : fallbackIso;
}

export function normalizeSyncUrl(raw: string): string {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return '';
  try {
    const u = new URL(trimmed);
    const proto = u.protocol.toLowerCase();
    const isDefaultPort = (proto === 'http:' && u.port === '80') || (proto === 'https:' && u.port === '443');
    return `${proto}//${u.hostname.toLowerCase()}${u.port && !isDefaultPort ? `:${u.port}` : ''}${u.pathname.replace(/\/+$/, '')}${u.search}`;
  } catch {
    return trimmed.replace(/\/+$/, '').toLowerCase();
  }
}

function isHigherProgress(
  a: Pick<ResumeEntry, 'position' | 'duration'>,
  b: Pick<ResumeEntry, 'position' | 'duration'>
): boolean {
  const aPos = Math.max(0, Number(a.position) || 0);
  const bPos = Math.max(0, Number(b.position) || 0);
  const aDur = Math.max(0, Number(a.duration) || 0);
  const bDur = Math.max(0, Number(b.duration) || 0);
  if (aDur > 0 && bDur > 0 && Math.abs(aPos / aDur - bPos / bDur) > 1e-6) return aPos / aDur > bPos / bDur;
  return aPos > bPos;
}

export function mergeResumeMap(
  current: Record<string, ResumeEntry>,
  incoming: unknown,
  nowIso = new Date().toISOString()
): { next: Record<string, ResumeEntry>; merged: number } {
  const next: Record<string, ResumeEntry> = {};
  for (const [k, v] of Object.entries(current)) if (isSafeKey(k)) next[k] = v;
  let merged = 0;

  const items: Array<{ keyHint?: string; entry: Partial<ResumeEntry> }> = [];
  if (Array.isArray(incoming)) {
    const cap = Math.min(incoming.length, SYNC_MAX_RESUME);
    for (let i = 0; i < cap; i++) {
      const item = incoming[i];
      if (isPlainObject(item)) items.push({ entry: item as Partial<ResumeEntry> });
    }
  } else if (isPlainObject(incoming)) {
    let seen = 0;
    for (const [k, v] of Object.entries(incoming)) {
      if (++seen > SYNC_MAX_RESUME) break;
      if (isSafeKey(k) && isPlainObject(v)) items.push({ keyHint: k, entry: v as Partial<ResumeEntry> });
    }
  }

  for (const { keyHint, entry } of items) {
    const url = cleanStr(entry.url, MAX_URL_LEN);
    const site = cleanStr(entry.site, MAX_TEXT_LEN) || undefined;
    const rawKey =
      cleanStr(entry.key, MAX_KEY_LEN) ||
      (keyHint ? cleanStr(keyHint, MAX_KEY_LEN) : '') ||
      (url ? streamKey(url, site).slice(0, MAX_KEY_LEN) : '');
    if (!isSafeKey(rawKey)) continue;
    const existing = hasOwn(next, rawKey) ? next[rawKey] : undefined;
    if (!url && !existing) continue;

    const rawPos = Number(entry.position);
    const rawDur = Number(entry.duration);
    const normalized: ResumeEntry = {
      key: rawKey,
      url: url || existing!.url,
      title: cleanStr(entry.title, MAX_TEXT_LEN) || existing?.title || rawKey,
      ...(site ? { site } : existing?.site ? { site: existing.site } : {}),
      position: Number.isFinite(rawPos) && rawPos > 0 ? rawPos : 0,
      duration: Number.isFinite(rawDur) && rawDur > 0 ? rawDur : 0,
      updatedAt: toIsoTimestamp(entry.updatedAt, nowIso)
    };
    const inTs = toEpochMs(normalized.updatedAt);
    const curTs = existing ? toEpochMs(existing.updatedAt) : -1;
    if (!existing || inTs > curTs || (inTs === curTs && isHigherProgress(normalized, existing))) {
      next[rawKey] = normalized;
      merged += 1;
    }
  }

  const keys = Object.keys(next);
  if (keys.length > SYNC_MAX_RESUME) {
    keys
      .sort((a, b) => toEpochMs(next[a].updatedAt) - toEpochMs(next[b].updatedAt))
      .slice(0, keys.length - SYNC_MAX_RESUME)
      .forEach((oldKey) => delete next[oldKey]);
  }
  return { next, merged };
}

export function mergeFavoritesList(
  current: FavoriteEntry[],
  incoming: unknown,
  nowIso = new Date().toISOString()
): { next: FavoriteEntry[]; merged: number } {
  const byKey = new Map<string, FavoriteEntry>();
  for (const item of current) {
    if (!isPlainObject(item)) continue;
    const key = (item.key || (item.url ? streamKey(item.url, item.site) : '')).trim();
    if (isSafeKey(key)) byKey.set(key, { ...item, key });
  }
  let merged = 0;
  if (Array.isArray(incoming)) {
    const cap = Math.min(incoming.length, SYNC_MAX_FAVORITES);
    for (let i = 0; i < cap; i++) {
      const raw = incoming[i];
      if (!isPlainObject(raw)) continue;
      const item = raw as Partial<FavoriteEntry> & { updatedAt?: string | number };
      const url = cleanStr(item.url, MAX_URL_LEN);
      const site = cleanStr(item.site, MAX_TEXT_LEN) || undefined;
      const key = cleanStr(item.key, MAX_KEY_LEN) || (url ? streamKey(url, site).slice(0, MAX_KEY_LEN) : '');
      const title = cleanStr(item.title, MAX_TEXT_LEN);
      if (!isSafeKey(key) || !url || !title) continue;
      const kind: FavoriteEntry['kind'] =
        item.kind === 'site' || item.kind === 'channel' || item.kind === 'source' ? item.kind : 'stream';
      const normalized: FavoriteEntry = {
        key, url, title, kind,
        ...(site ? { site } : {}),
        addedAt: toIsoTimestamp(item.addedAt ?? item.updatedAt, nowIso)
      };
      const existing = byKey.get(key);
      if (!existing || toEpochMs(normalized.addedAt) > toEpochMs(existing.addedAt)) {
        byKey.set(key, normalized);
        merged += 1;
      }
    }
  }
  const next = [...byKey.values()]
    .sort((a, b) => toEpochMs(b.addedAt) - toEpochMs(a.addedAt) || a.key.localeCompare(b.key))
    .slice(0, SYNC_MAX_FAVORITES);
  return { next, merged };
}

export function mergeMyListItems(
  current: MyListItem[],
  incoming: unknown,
  nowIso = new Date().toISOString()
): { next: MyListItem[]; merged: number } {
  const byKey = new Map<string, MyListItem>();
  for (const item of current) {
    if (!isPlainObject(item)) continue;
    const key = (item.key || item.id || '').trim();
    if (isSafeKey(key)) byKey.set(key, { ...item, key, id: item.id || key });
  }
  let merged = 0;
  if (Array.isArray(incoming)) {
    const cap = Math.min(incoming.length, SYNC_MAX_MYLIST);
    for (let i = 0; i < cap; i++) {
      const raw = incoming[i];
      if (!isPlainObject(raw)) continue;
      const item = raw as Partial<MyListItem> & { updatedAt?: string | number };
      const key = cleanStr(item.key, MAX_KEY_LEN) || cleanStr(item.id, MAX_KEY_LEN);
      const name = cleanStr(item.name, MAX_TEXT_LEN);
      if (!isSafeKey(key) || !name) continue;
      const poster = cleanStr(item.poster, MAX_URL_LEN);
      const year = cleanStr(item.year, 16);
      const normalized: MyListItem = {
        key,
        id: cleanStr(item.id, MAX_KEY_LEN) || key,
        type: item.type === 'series' ? 'series' : 'movie',
        name,
        ...(poster ? { poster } : {}),
        ...(year ? { year } : {}),
        addedAt: toIsoTimestamp(item.addedAt ?? item.updatedAt, nowIso)
      };
      const existing = byKey.get(key);
      if (!existing) {
        byKey.set(key, normalized);
        merged += 1;
      } else if (toEpochMs(normalized.addedAt) > toEpochMs(existing.addedAt)) {
        byKey.set(key, { ...normalized, poster: normalized.poster ?? existing.poster, year: normalized.year ?? existing.year });
        merged += 1;
      }
    }
  }
  const next = [...byKey.values()]
    .sort((a, b) => toEpochMs(b.addedAt) - toEpochMs(a.addedAt) || a.key.localeCompare(b.key))
    .slice(0, SYNC_MAX_MYLIST);
  return { next, merged };
}

function playlistDedupeKey(p: Partial<IptvPlaylist>): string {
  const normUrl = p.url ? normalizeSyncUrl(p.url) : '';
  if (!normUrl) return p.id ? `id:${String(p.id).trim()}` : '';
  if (p.kind === 'xtream' && p.username) return `xtream|${normUrl}|${String(p.username).trim().toLowerCase()}`;
  if (p.kind === 'stalker' && p.mac) return `stalker|${normUrl}|${String(p.mac).trim().toLowerCase()}`;
  return normUrl;
}

function mergeUnionByUrl<T extends { id: string }>(
  current: T[],
  incoming: unknown,
  prefix: string,
  maxItems: number,
  keyOf: (item: Partial<T>) => string,
  build: (raw: Record<string, unknown>, id: string, name: string, url: string) => T
): { next: T[]; merged: number } {
  const next = current.slice(0, maxItems).map((x) => ({ ...x }));
  const seenKeys = new Set(next.map(keyOf).filter(Boolean));
  const seenIds = new Set(next.map((x) => x.id).filter(Boolean));
  let merged = 0;
  if (Array.isArray(incoming)) {
    const cap = Math.min(incoming.length, maxItems);
    for (let i = 0; i < cap && next.length < maxItems; i++) {
      const raw = incoming[i];
      if (!isPlainObject(raw)) continue;
      const url = cleanStr(raw.url, MAX_URL_LEN);
      const name = cleanStr(raw.name, MAX_TEXT_LEN);
      if (!name || !url || !/^https?:\/\//i.test(url)) continue;
      const key = keyOf({ ...raw, url } as unknown as Partial<T>);
      if (!key || seenKeys.has(key)) continue;
      let id = cleanStr(raw.id, MAX_KEY_LEN);
      if (!id || !isSafeKey(id) || seenIds.has(id)) id = `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      seenKeys.add(key);
      seenIds.add(id);
      next.push(build(raw, id, name, url));
      merged += 1;
    }
  }
  return { next, merged };
}

export function mergePlaylistsList(
  current: IptvPlaylist[],
  incoming: unknown,
  nowIso = new Date().toISOString()
): { next: IptvPlaylist[]; merged: number } {
  const existingByKey = new Map<string, number>();
  const base = current.slice(0, SYNC_MAX_PLAYLISTS).map((x, idx) => {
    const k = playlistDedupeKey(x);
    if (k && !existingByKey.has(k)) existingByKey.set(k, idx);
    return { ...x };
  });
  const res = mergeUnionByUrl(base, incoming, 'iptv-sync', SYNC_MAX_PLAYLISTS, playlistDedupeKey, (item, id, name, url): IptvPlaylist => {
    const epgUrl = cleanStr(item.epgUrl, MAX_URL_LEN);
    const username = cleanStr(item.username, MAX_TEXT_LEN);
    const rawPassword = cleanStr(item.password, MAX_TEXT_LEN);
    const password = rawPassword && !isMaskedPlaylistPassword(rawPassword) ? rawPassword : '';
    const mac = cleanStr(item.mac, 64);
    const channelCount = typeof item.channelCount === 'number' && Number.isFinite(item.channelCount) && item.channelCount >= 0
      ? Math.floor(item.channelCount)
      : undefined;
    const kind: IptvPlaylist['kind'] =
      item.kind === 'xtream' || item.kind === 'stalker' || item.kind === 'stream' ? item.kind : 'm3u';
    return {
      id, name, url,
      kind,
      ...(epgUrl && /^https?:\/\//i.test(epgUrl) ? { epgUrl } : {}),
      ...(username ? { username } : {}),
      ...(password ? { password } : {}),
      ...(mac ? { mac } : {}),
      enabled: item.enabled !== false,
      updatedAt: toIsoTimestamp(item.updatedAt, nowIso),
      ...(channelCount !== undefined ? { channelCount } : {})
    };
  });
  // If an incoming entry matched an existing playlist by key and supplied a fresh non-masked password
  // while existing had none, or ensure masked passwords NEVER overwrite stored credentials.
  if (Array.isArray(incoming)) {
    const cap = Math.min(incoming.length, SYNC_MAX_PLAYLISTS);
    for (let i = 0; i < cap; i++) {
      const raw = incoming[i];
      if (!isPlainObject(raw)) continue;
      const url = cleanStr(raw.url, MAX_URL_LEN);
      if (!url) continue;
      const k = playlistDedupeKey({ ...raw, url } as unknown as Partial<IptvPlaylist>);
      const idx = k ? existingByKey.get(k) : undefined;
      if (idx === undefined) continue;
      const incomingPw = cleanStr(raw.password, MAX_TEXT_LEN);
      if (incomingPw && !isMaskedPlaylistPassword(incomingPw) && res.next[idx] && !res.next[idx].password) {
        res.next[idx].password = incomingPw;
        res.merged += 1;
      }
    }
  }
  return res;
}

export function mergeSitesList(
  current: SiteSource[],
  incoming: unknown,
  nowIso = new Date().toISOString()
): { next: SiteSource[]; merged: number } {
  return mergeUnionByUrl(current, incoming, 'src-sync', SYNC_MAX_SITES, (s) => (s.url ? normalizeSyncUrl(s.url) : ''), (item, id, name, url) => {
    const category = cleanStr(item.category, 64) || 'other';
    const language = cleanStr(item.language, 64);
    const search = cleanStr(item.search, MAX_URL_LEN);
    const type = cleanStr(item.type, 64);
    return {
      id, name, url,
      category,
      ...(language ? { language } : {}),
      ...(search ? { search } : {}),
      enabled: item.enabled !== false,
      addedAt: toIsoTimestamp(item.addedAt, nowIso),
      ...(type ? { type } : {}),
      ...(item.adult !== undefined ? { adult: Boolean(item.adult) } : {})
    };
  });
}

export function exportSyncSnapshot(ctx: ServerCtx): SyncSnapshot {
  const myList = (ctx.mylist ? [...ctx.mylist.get()] : ctx.library.listMyList()).sort(
    (a, b) => toEpochMs(b.addedAt) - toEpochMs(a.addedAt) || a.key.localeCompare(b.key)
  );
  return {
    exportedAt: Date.now(),
    version: 1,
    resume: { ...ctx.resume.get() },
    favorites: [...ctx.favorites.get()],
    myList,
    playlists: ctx.playlists.get().map(sanitizeIptvPlaylist),
    sites: [...ctx.sources.get()],
    ...(ctx.watched ? { watched: ctx.watched.list() } : {})
  };
}

export function applySyncMerge(ctx: ServerCtx, payload: Record<string, unknown>): SyncMergeResult {
  const nowIso = new Date().toISOString();
  const resumeRes = mergeResumeMap(ctx.resume.get(), payload.resume, nowIso);
  if (resumeRes.merged > 0) ctx.resume.set(resumeRes.next);

  const favRes = mergeFavoritesList(ctx.favorites.get(), payload.favorites, nowIso);
  if (favRes.merged > 0) ctx.favorites.set(favRes.next);

  const myListRes = mergeMyListItems(ctx.mylist ? ctx.mylist.get() : ctx.library.listMyList(), payload.myList, nowIso);
  if (myListRes.merged > 0) {
    if (ctx.mylist) ctx.mylist.set(myListRes.next);
    else {
      for (const item of myListRes.next) {
        if (!ctx.library.hasMyList(item.key)) {
          ctx.library.toggleMyList({ key: item.key, id: item.id, type: item.type, name: item.name, poster: item.poster, year: item.year });
        }
      }
    }
  }

  const playlistsRes = mergePlaylistsList(ctx.playlists.get(), payload.playlists, nowIso);
  if (playlistsRes.merged > 0) ctx.playlists.set(playlistsRes.next);

  const sitesRes = mergeSitesList(ctx.sources.get(), payload.sites, nowIso);
  if (sitesRes.merged > 0) {
    ctx.sources.set(sitesRes.next);
    ctx.events.clear();
    ctx.catalog.clearDeeplinks();
  }

  let watchedMerged = 0;
  if (ctx.watched && Array.isArray(payload.watched)) {
    const cleanWatched: WatchedEntry[] = [];
    const cap = Math.min(payload.watched.length, SYNC_MAX_WATCHED);
    for (let i = 0; i < cap; i++) {
      const raw = payload.watched[i];
      if (!isPlainObject(raw)) continue;
      const w = raw as Partial<WatchedEntry>;
      const imdb = cleanStr(w.imdb, 64);
      const season = typeof w.season === 'number' && Number.isFinite(w.season) && w.season > 0 ? Math.floor(w.season) : undefined;
      const episode = typeof w.episode === 'number' && Number.isFinite(w.episode) && w.episode > 0 ? Math.floor(w.episode) : undefined;
      const key = cleanStr(w.key, MAX_KEY_LEN) || (season && episode ? `${imdb}:s${season}:e${episode}` : imdb);
      const title = cleanStr(w.title, MAX_TEXT_LEN);
      if (!imdb || !isSafeKey(key)) continue;
      cleanWatched.push({
        key,
        imdb,
        type: w.type === 'series' ? 'series' : 'movie',
        ...(season ? { season } : {}),
        ...(episode ? { episode } : {}),
        ...(title ? { title } : {}),
        watchedAt: toIsoTimestamp(w.watchedAt, nowIso),
        source: w.source === 'trakt' || w.source === 'simkl' ? w.source : 'local'
      });
    }
    watchedMerged = ctx.watched.merge(cleanWatched);
    if (watchedMerged > 0) ctx.broadcast('watched', ctx.watched.list());
  }

  const merged: SyncMergeCounts = {
    resume: resumeRes.merged,
    favorites: favRes.merged,
    myList: myListRes.merged,
    playlists: playlistsRes.merged,
    sites: sitesRes.merged,
    ...(watchedMerged > 0 ? { watched: watchedMerged } : {})
  };
  const snapshot = exportSyncSnapshot(ctx);
  ctx.broadcast('sync', { merged, exportedAt: snapshot.exportedAt });
  return { ok: true, merged, snapshot };
}

export function syncRoutes(ctx: ServerCtx): Router {
  const r = Router();
  r.use('/api/sync', (req, res, next) => {
    applyCorsHeaders(req, res);
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  r.get('/api/sync/snapshot', (_req, res) => {
    res.json(exportSyncSnapshot(ctx));
  });

  r.post('/api/sync/merge', (req, res) => {
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
      res.status(400).json({ error: 'sync snapshot object required' });
      return;
    }
    res.json(applySyncMerge(ctx, req.body as Record<string, unknown>));
  });

  return r;
}
