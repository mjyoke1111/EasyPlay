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
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const isSafeKey = (key: string): boolean => Boolean(key) && !FORBIDDEN_KEYS.has(key);
const hasOwn = (obj: object, key: string): boolean => Object.prototype.hasOwnProperty.call(obj, key);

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
    for (const item of incoming) if (item && typeof item === 'object') items.push({ entry: item as Partial<ResumeEntry> });
  } else if (incoming && typeof incoming === 'object') {
    for (const [k, v] of Object.entries(incoming as Record<string, unknown>)) {
      if (isSafeKey(k) && v && typeof v === 'object') items.push({ keyHint: k, entry: v as Partial<ResumeEntry> });
    }
  }

  for (const { keyHint, entry } of items) {
    const url = typeof entry.url === 'string' ? entry.url.trim() : '';
    const rawKey = typeof entry.key === 'string' && entry.key.trim()
      ? entry.key.trim()
      : keyHint?.trim() || (url ? streamKey(url, entry.site) : '');
    if (!isSafeKey(rawKey)) continue;
    const existing = hasOwn(next, rawKey) ? next[rawKey] : undefined;
    if (!url && !existing) continue;

    const normalized: ResumeEntry = {
      key: rawKey,
      url: url || existing!.url,
      title: typeof entry.title === 'string' && entry.title.trim() ? entry.title.trim() : existing?.title || rawKey,
      ...(entry.site ? { site: String(entry.site) } : existing?.site ? { site: existing.site } : {}),
      position: Math.max(0, Number(entry.position) || 0),
      duration: Math.max(0, Number(entry.duration) || 0),
      updatedAt: toIsoTimestamp(entry.updatedAt, nowIso)
    };
    const inTs = toEpochMs(normalized.updatedAt);
    const curTs = existing ? toEpochMs(existing.updatedAt) : -1;
    if (!existing || inTs > curTs || (inTs === curTs && isHigherProgress(normalized, existing))) {
      next[rawKey] = normalized;
      merged += 1;
    }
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
    if (!item || typeof item !== 'object') continue;
    const key = (item.key || (item.url ? streamKey(item.url, item.site) : '')).trim();
    if (key) byKey.set(key, { ...item, key });
  }
  let merged = 0;
  if (Array.isArray(incoming)) {
    for (const raw of incoming) {
      if (!raw || typeof raw !== 'object') continue;
      const item = raw as Partial<FavoriteEntry> & { updatedAt?: string | number };
      const url = typeof item.url === 'string' ? item.url.trim() : '';
      const key = (typeof item.key === 'string' && item.key.trim() ? item.key.trim() : url ? streamKey(url, item.site) : '').trim();
      const title = typeof item.title === 'string' ? item.title.trim() : '';
      if (!key || !url || !title) continue;
      const kind: FavoriteEntry['kind'] =
        item.kind === 'site' || item.kind === 'channel' || item.kind === 'source' ? item.kind : 'stream';
      const normalized: FavoriteEntry = {
        key, url, title, kind,
        ...(item.site ? { site: String(item.site) } : {}),
        addedAt: toIsoTimestamp(item.addedAt ?? item.updatedAt, nowIso)
      };
      const existing = byKey.get(key);
      if (!existing || toEpochMs(normalized.addedAt) > toEpochMs(existing.addedAt)) {
        byKey.set(key, normalized);
        merged += 1;
      }
    }
  }
  const next = [...byKey.values()].sort((a, b) => toEpochMs(b.addedAt) - toEpochMs(a.addedAt) || a.key.localeCompare(b.key));
  return { next, merged };
}

export function mergeMyListItems(
  current: MyListItem[],
  incoming: unknown,
  nowIso = new Date().toISOString()
): { next: MyListItem[]; merged: number } {
  const byKey = new Map<string, MyListItem>();
  for (const item of current) {
    if (!item || typeof item !== 'object') continue;
    const key = (item.key || item.id || '').trim();
    if (key) byKey.set(key, { ...item, key, id: item.id || key });
  }
  let merged = 0;
  if (Array.isArray(incoming)) {
    for (const raw of incoming) {
      if (!raw || typeof raw !== 'object') continue;
      const item = raw as Partial<MyListItem> & { updatedAt?: string | number };
      const key = (typeof item.key === 'string' && item.key.trim() ? item.key : typeof item.id === 'string' ? item.id : '').trim();
      const name = typeof item.name === 'string' ? item.name.trim() : '';
      if (!key || !name) continue;
      const normalized: MyListItem = {
        key,
        id: typeof item.id === 'string' && item.id.trim() ? item.id.trim() : key,
        type: item.type === 'series' ? 'series' : 'movie',
        name,
        ...(item.poster ? { poster: String(item.poster) } : {}),
        ...(item.year ? { year: String(item.year) } : {}),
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
  const next = [...byKey.values()].sort((a, b) => toEpochMs(b.addedAt) - toEpochMs(a.addedAt) || a.key.localeCompare(b.key));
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
  keyOf: (item: Partial<T>) => string,
  build: (raw: Record<string, unknown>, id: string, name: string, url: string) => T
): { next: T[]; merged: number } {
  const next = current.map((x) => ({ ...x }));
  const seenKeys = new Set(next.map(keyOf).filter(Boolean));
  const seenIds = new Set(next.map((x) => x.id).filter(Boolean));
  let merged = 0;
  if (Array.isArray(incoming)) {
    for (const raw of incoming) {
      if (!raw || typeof raw !== 'object') continue;
      const item = raw as Record<string, unknown>;
      const url = typeof item.url === 'string' ? item.url.trim() : '';
      const name = typeof item.name === 'string' ? item.name.trim() : '';
      if (!name || !url || !/^https?:\/\//i.test(url)) continue;
      const key = keyOf({ ...item, url } as unknown as Partial<T>);
      if (!key || seenKeys.has(key)) continue;
      let id = typeof item.id === 'string' && item.id.trim() ? item.id.trim() : '';
      if (!id || seenIds.has(id)) id = `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      seenKeys.add(key);
      seenIds.add(id);
      next.push(build(item, id, name, url));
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
  return mergeUnionByUrl(current, incoming, 'iptv-sync', playlistDedupeKey, (item, id, name, url) => ({
    id, name, url,
    kind: item.kind === 'xtream' || item.kind === 'stalker' || item.kind === 'stream' ? item.kind : 'm3u',
    ...(item.epgUrl ? { epgUrl: String(item.epgUrl) } : {}),
    ...(item.username ? { username: String(item.username) } : {}),
    ...(item.password ? { password: String(item.password) } : {}),
    ...(item.mac ? { mac: String(item.mac) } : {}),
    enabled: item.enabled !== false,
    updatedAt: toIsoTimestamp(item.updatedAt, nowIso),
    ...(typeof item.channelCount === 'number' ? { channelCount: item.channelCount } : {})
  }));
}

export function mergeSitesList(
  current: SiteSource[],
  incoming: unknown,
  nowIso = new Date().toISOString()
): { next: SiteSource[]; merged: number } {
  return mergeUnionByUrl(current, incoming, 'src-sync', (s) => (s.url ? normalizeSyncUrl(s.url) : ''), (item, id, name, url) => ({
    id, name, url,
    category: typeof item.category === 'string' && item.category.trim() ? item.category.trim() : 'other',
    ...(item.language ? { language: String(item.language) } : {}),
    ...(item.search ? { search: String(item.search) } : {}),
    enabled: item.enabled !== false,
    addedAt: toIsoTimestamp(item.addedAt, nowIso),
    ...(item.type ? { type: String(item.type) } : {}),
    ...(item.adult !== undefined ? { adult: Boolean(item.adult) } : {})
  }));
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
    playlists: [...ctx.playlists.get()],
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
    for (const raw of payload.watched) {
      if (!raw || typeof raw !== 'object') continue;
      const w = raw as Partial<WatchedEntry>;
      const imdb = typeof w.imdb === 'string' ? w.imdb.trim() : '';
      const season = typeof w.season === 'number' && Number.isFinite(w.season) && w.season > 0 ? Math.floor(w.season) : undefined;
      const episode = typeof w.episode === 'number' && Number.isFinite(w.episode) && w.episode > 0 ? Math.floor(w.episode) : undefined;
      const key = typeof w.key === 'string' && w.key.trim() ? w.key.trim() : (season && episode ? `${imdb}:s${season}:e${episode}` : imdb);
      if (!imdb || !isSafeKey(key)) continue;
      cleanWatched.push({
        key,
        imdb,
        type: w.type === 'series' ? 'series' : 'movie',
        ...(season ? { season } : {}),
        ...(episode ? { episode } : {}),
        ...(typeof w.title === 'string' && w.title.trim() ? { title: w.title.trim() } : {}),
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
