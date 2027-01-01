import { mergeIptvCategories, parseM3U, sortIptvCategories } from '@easyplay/core';
import type { IptvChannel, IptvHistoryEntry, IptvPin, IptvPlaylist, SiteSource } from '@easyplay/core';
import { iosNativeBridge } from '../tv-native';
import {
  IS_TV_CLASSIC, K, SA_UNHANDLED, dispatchSaEvent, fetchExternalText, getSettings, localCrud, lsDel, lsSet, proxyBase, readJson, uid, writeJson
} from './store';

type SaHealthEntry = { ok: boolean; at: number; never?: boolean };
type SaHealthMap = Record<string, SaHealthEntry>;
const HEALTH_KEY = 'health';
const WORKING_MS = 7 * 24 * 3600 * 1000;
const FAILING_MS = 2 * 24 * 3600 * 1000;
const PROBE_TIMEOUT_MS = 5000;
const PROBE_CONCURRENCY = 6;
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const CH_DB = 'easyplay-iptv';
const CH_STORE = 'kv';
const CH_KEY = 'channels';
let memChannels: IptvChannel[] | null = null;
let chLoadPromise: Promise<IptvChannel[]> | null = null;
let memHealth: SaHealthMap | null = null;
let healthLoadPromise: Promise<SaHealthMap> | null = null;
let dbPromise: Promise<IDBDatabase | null> | null = null;
let checkRunning = false;
let checkTested = 0;
let checkTotal = 0;

export const iptvHistStore = localCrud<IptvHistoryEntry & Record<string, unknown>>(K.iptvHistory, 'channelId', 50);

function chDb(): Promise<IDBDatabase | null> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve) => {
    try {
      if (typeof indexedDB === 'undefined') { dbPromise = null; resolve(null); return; }
      const req = indexedDB.open(CH_DB, 1);
      req.onupgradeneeded = () => { try { req.result.createObjectStore(CH_STORE); } catch { /* exists */ } };
      req.onsuccess = () => {
        const db = req.result;
        db.onclose = () => { dbPromise = null; };
        db.onversionchange = () => { try { db.close(); } catch { /* ignore */ } dbPromise = null; };
        resolve(db);
      };
      req.onerror = () => { dbPromise = null; resolve(null); };
      req.onblocked = () => { dbPromise = null; resolve(null); };
    } catch { dbPromise = null; resolve(null); }
  });
  return dbPromise;
}

async function idbGetChannels(): Promise<IptvChannel[] | null> {
  const db = await chDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const r = db.transaction(CH_STORE, 'readonly').objectStore(CH_STORE).get(CH_KEY);
      r.onsuccess = () => resolve(Array.isArray(r.result) ? (r.result as IptvChannel[]) : null);
      r.onerror = () => resolve(null);
    } catch { resolve(null); }
  });
}

async function idbPutChannels(list: IptvChannel[]): Promise<boolean> {
  const db = await chDb();
  if (!db) return false;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(CH_STORE, 'readwrite');
      tx.objectStore(CH_STORE).put(list, CH_KEY);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
      tx.onabort = () => resolve(false);
    } catch { resolve(false); }
  });
}

async function idbGetHealth(): Promise<SaHealthMap | null> {
  const db = await chDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const r = db.transaction(CH_STORE, 'readonly').objectStore(CH_STORE).get(HEALTH_KEY);
      r.onsuccess = () => resolve(r.result && typeof r.result === 'object' ? (r.result as SaHealthMap) : null);
      r.onerror = () => resolve(null);
    } catch { resolve(null); }
  });
}

async function idbPutHealth(map: SaHealthMap): Promise<boolean> {
  const db = await chDb();
  if (!db) return false;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(CH_STORE, 'readwrite');
      tx.objectStore(CH_STORE).put(map, HEALTH_KEY);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
      tx.onabort = () => resolve(false);
    } catch { resolve(false); }
  });
}

async function loadHealthStore(): Promise<SaHealthMap> {
  if (memHealth) return memHealth;
  if (!healthLoadPromise) {
    healthLoadPromise = (async () => {
      const fromIdb = await idbGetHealth();
      memHealth = fromIdb ?? {};
      return memHealth;
    })();
  }
  return healthLoadPromise;
}

function isHealthWorking(e: SaHealthEntry | undefined, now: number): boolean {
  return Boolean(e && e.ok && now - e.at < WORKING_MS);
}

function isHealthOffline(e: SaHealthEntry | undefined, now: number): boolean {
  return Boolean(e && !e.never && !e.ok && now - e.at < FAILING_MS);
}

function isHealthFresh(e: SaHealthEntry | undefined, now: number): boolean {
  if (!e) return false;
  if (e.never) return true;
  return e.ok ? now - e.at < WORKING_MS : now - e.at < FAILING_MS;
}

function countOffline(map: SaHealthMap): number {
  const now = Date.now();
  const keys = Object.keys(map);
  let offline = 0;
  for (let i = 0; i < keys.length; i++) {
    if (isHealthOffline(map[keys[i]], now)) offline += 1;
  }
  return offline;
}

function healthProgress(): { running: boolean; tested: number; total: number; offline: number } {
  return { running: checkRunning, tested: checkTested, total: checkTotal, offline: countOffline(memHealth ?? {}) };
}

function tallySaCountryCodes(raw: string, counts: Record<string, number>): void {
  const trimmed = raw.trim().toUpperCase();
  if (!trimmed) return;
  if (trimmed.indexOf(';') < 0) {
    if (!UNSAFE_KEYS.has(trimmed)) {
      counts[trimmed] = (Object.prototype.hasOwnProperty.call(counts, trimmed) ? counts[trimmed] : 0) + 1;
    }
    return;
  }
  const seen = new Set<string>();
  const parts = trimmed.split(';');
  for (let i = 0; i < parts.length; i++) {
    const cc = parts[i].trim();
    if (cc && !UNSAFE_KEYS.has(cc) && !seen.has(cc)) {
      seen.add(cc);
      counts[cc] = (Object.prototype.hasOwnProperty.call(counts, cc) ? counts[cc] : 0) + 1;
    }
  }
}

async function probeChannelViaProxy(url: string, pb: string): Promise<boolean> {
  const proxied = `${pb}/api/proxy?url=${encodeURIComponent(url)}`;
  const doFetch = async (method: 'HEAD' | 'GET'): Promise<Response> => {
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const tmr = window.setTimeout(() => { try { ctrl?.abort(); } catch { /* ignore */ } }, PROBE_TIMEOUT_MS);
    try {
      const init: RequestInit = method === 'GET' ? { method: 'GET', headers: { Range: 'bytes=0-0' } } : { method: 'HEAD' };
      if (ctrl) init.signal = ctrl.signal;
      return await fetch(proxied, init);
    } finally {
      window.clearTimeout(tmr);
    }
  };
  try {
    let res = await doFetch('HEAD');
    try { if (res.body && typeof res.body.cancel === 'function') void res.body.cancel().catch(() => undefined); } catch { /* ignore */ }
    if (res.status === 405 || res.status === 501) {
      res = await doFetch('GET');
      try { if (res.body && typeof res.body.cancel === 'function') void res.body.cancel().catch(() => undefined); } catch { /* ignore */ }
    }
    return res.status > 0 && res.status < 400;
  } catch {
    return false;
  }
}

async function runStandaloneHealthCheck(todo: IptvChannel[], allCount: number, startTested: number, pb: string): Promise<void> {
  const health = await loadHealthStore();
  checkRunning = true;
  checkTotal = allCount;
  checkTested = startTested;
  dispatchSaEvent('easyplay:iptv-check', healthProgress());
  let dirty = 0;
  let index = 0;
  const worker = async (): Promise<void> => {
    while (index < todo.length) {
      if (typeof document !== 'undefined' && document.querySelector('.player')) {
        await new Promise((r) => window.setTimeout(r, 400));
      }
      const ch = todo[index++];
      const ok = await probeChannelViaProxy(ch.url, pb);
      const prev = health[ch.id];
      health[ch.id] = { ok, at: Date.now(), ...(prev?.never ? { never: true } : {}) };
      dirty += 1;
      checkTested += 1;
      if (dirty >= 25) {
        dirty = 0;
        void idbPutHealth(health);
      }
      if (checkTested % 10 === 0 || checkTested === checkTotal) {
        dispatchSaEvent('easyplay:iptv-check', healthProgress());
      }
    }
  };
  try {
    const workers: Promise<void>[] = [];
    const n = Math.min(PROBE_CONCURRENCY, todo.length || 1);
    for (let i = 0; i < n; i++) workers.push(worker());
    await Promise.all(workers);
  } finally {
    await idbPutHealth(health);
    checkRunning = false;
    dispatchSaEvent('easyplay:iptv-check', healthProgress());
  }
}

export function getChannels(): IptvChannel[] {
  return memChannels ?? readJson<IptvChannel[]>(K.channels, []);
}

export async function loadChannelStore(): Promise<IptvChannel[]> {
  if (memChannels) return memChannels;
  if (!chLoadPromise) {
    chLoadPromise = (async () => {
      const fromIdb = await idbGetChannels();
      const legacy = readJson<IptvChannel[]>(K.channels, []);
      memChannels = fromIdb && fromIdb.length ? fromIdb : legacy;
      if ((!fromIdb || !fromIdb.length) && legacy.length && (await idbPutChannels(legacy))) lsDel(K.channels);
      return memChannels;
    })();
  }
  return chLoadPromise;
}

export function setChannels(list: IptvChannel[]): void {
  memChannels = list;
  void idbPutChannels(list).then((ok) => {
    if (ok) lsDel(K.channels);
    else lsSet(K.channels, JSON.stringify(list));
  });
}

export function syncPlaylistSource(src: SiteSource, action: 'add' | 'remove'): void {
  if (src.type !== 'playlist') return;
  const pls = readJson<IptvPlaylist[]>(K.playlists, []);
  if (action === 'add') {
    if (!pls.some((p) => p.url === src.url)) {
      writeJson(K.playlists, [...pls, { id: src.id, name: src.name, kind: 'm3u', url: src.url, enabled: true }]);
    }
  } else {
    writeJson(K.playlists, pls.filter((p) => p.id !== src.id && p.url !== src.url));
    void loadChannelStore().then((all) => setChannels(all.filter((c) => c.playlistId !== src.id)));
  }
}

export async function refreshPlaylistById(pl: IptvPlaylist): Promise<IptvChannel[]> {
  if (pl.kind === 'stalker') {
    throw new Error('Stalker portals require a connected easyPLAY host server (Settings → Connection).');
  }
  if (pl.kind === 'stream' && pl.url) {
    const ch: IptvChannel = { id: `ch-${pl.id}-0`, playlistId: pl.id, name: pl.name, url: pl.url, group: 'General' };
    await loadChannelStore();
    setChannels([...getChannels().filter((c) => c.playlistId !== pl.id), ch]);
    writeJson(K.playlists, readJson<IptvPlaylist[]>(K.playlists, []).map((p) => (p.id === pl.id ? { ...p, channelCount: 1, updatedAt: new Date().toISOString() } : p)));
    return [ch];
  }
  if (!pl.url) return [];
  const fetchUrl = pl.kind === 'xtream' && !/get\.php/i.test(pl.url)
    ? `${pl.url.replace(/\/+$/, '')}/get.php?username=${encodeURIComponent(pl.username || '')}&password=${encodeURIComponent(pl.password || '')}&type=m3u_plus&output=ts`
    : pl.url;
  const text = await fetchExternalText(fetchUrl, { timeoutMs: 25_000, force: true });
  if (!text) throw new Error('Could not download playlist (check the URL or connect an easyPLAY host server if blocked by CORS)');
  const parsed: IptvChannel[] = parseM3U(text).map((e, i) => ({
    id: `ch-${pl.id}-${i}`, playlistId: pl.id, name: e.name, url: e.url, logo: e.logo,
    group: mergeIptvCategories(e.group), language: e.language, country: e.country,
    epgId: e.epgId, epgName: e.epgName, userAgent: e.userAgent, referrer: e.referrer
  }));
  if (parsed.length === 0) {
    throw new Error('No channels found in playlist (check the URL or connect an easyPLAY host server if blocked by CORS)');
  }
  await loadChannelStore();
  setChannels([...getChannels().filter((c) => c.playlistId !== pl.id), ...parsed]);
  writeJson(K.playlists, readJson<IptvPlaylist[]>(K.playlists, []).map((p) => (p.id === pl.id ? { ...p, channelCount: parsed.length, updatedAt: new Date().toISOString() } : p)));
  return parsed;
}

export async function getSportsChannelsList(): Promise<{ channels: IptvChannel[] }> {
  await loadChannelStore();
  return { channels: getChannels().filter((c) => /sport/i.test(c.group ?? '') || /sport|espn|fox|sky|dazn|bein|ten|star/i.test(c.name)).slice(0, 60) };
}

export async function handleIptvRoutes(
  pathname: string,
  m: string,
  query: URLSearchParams,
  b: Record<string, unknown>,
  ensureBootstrapped: () => Promise<void>
): Promise<unknown> {
  if (pathname === '/api/sports/channels') return getSportsChannelsList();
  if (pathname === '/api/iptv/playlists') {
    await ensureBootstrapped();
    const list = readJson<IptvPlaylist[]>(K.playlists, []);
    if (m === 'GET') return list;
    if (m === 'POST') {
      if (b.kind === 'stalker') {
        throw new Error('Stalker portals require a connected easyPLAY host server (Settings → Connection).');
      }
      const p: IptvPlaylist = {
        id: uid('pl'),
        name: String(b.name ?? 'Playlist'),
        kind: (b.kind as IptvPlaylist['kind']) ?? 'm3u',
        url: b.url ? String(b.url) : undefined,
        epgUrl: b.epgUrl ? String(b.epgUrl) : undefined,
        ...(b.username ? { username: String(b.username) } : {}),
        ...(b.password ? { password: String(b.password) } : {}),
        ...(b.mac ? { mac: String(b.mac) } : {}),
        enabled: true
      };
      writeJson(K.playlists, [...list, p]);
      let loadError = '';
      if (p.url) {
        try {
          await refreshPlaylistById(p);
        } catch (err) {
          loadError = (err as Error)?.message || 'Could not load playlist';
        }
      }
      const saved = readJson<IptvPlaylist[]>(K.playlists, []).find((x) => x.id === p.id) ?? p;
      return loadError ? { ...saved, error: loadError } : saved;
    }
  }
  if (pathname.startsWith('/api/iptv/playlists/')) {
    const rest = pathname.slice('/api/iptv/playlists/'.length);
    if (m === 'DELETE') {
      const id = decodeURIComponent(rest);
      writeJson(K.playlists, readJson<IptvPlaylist[]>(K.playlists, []).filter((p) => p.id !== id));
      await loadChannelStore();
      setChannels(getChannels().filter((c) => c.playlistId !== id));
      return undefined;
    }
    if (rest.endsWith('/refresh') && m === 'POST') {
      const pl = readJson<IptvPlaylist[]>(K.playlists, []).find((p) => p.id === decodeURIComponent(rest.slice(0, -'/refresh'.length)));
      if (!pl) throw new Error('Playlist not found');
      return { channelCount: (await refreshPlaylistById(pl)).length };
    }
  }
  if (pathname === '/api/iptv/refresh-all' && m === 'POST') {
    const allPls = readJson<IptvPlaylist[]>(K.playlists, []);
    let refreshed = 0;
    for (let i = 0; i < allPls.length; i++) {
      try {
        await refreshPlaylistById(allPls[i]);
        refreshed += 1;
      } catch { /* skip failing playlist */ }
    }
    return { refreshed, channels: getChannels().length, playlists: readJson<IptvPlaylist[]>(K.playlists, []) };
  }
  if (pathname === '/api/iptv/channels') {
    const plId = query.get('playlistId') ?? '';
    let list = await loadChannelStore();
    const health = await loadHealthStore();
    const plsAll = readJson<IptvPlaylist[]>(K.playlists, []);
    const target = plId && plId !== 'all' ? plsAll.find((p) => p.id === plId) : plsAll[0];
    if (target?.url && !list.some((c) => c.playlistId === target.id)) {
      await refreshPlaylistById(target).catch(() => undefined);
      list = getChannels();
    }
    const scoped = plId && plId !== 'all' ? list.filter((c) => c.playlistId === plId) : list;
    const now = Date.now();
    let hidden = 0;
    let workingCount = 0;
    for (let i = 0; i < scoped.length; i++) {
      const e = health[scoped[i].id];
      if (isHealthWorking(e, now)) workingCount += 1;
      else if (isHealthOffline(e, now)) hidden += 1;
    }
    const show = (query.get('show') ?? '').trim();
    const hideOffline = getSettings().hideOffline !== false;
    const visibleScoped = scoped.filter((c) => {
      const e = health[c.id];
      if (show === 'offline') return isHealthOffline(e, now);
      if (show === 'working') return isHealthWorking(e, now);
      if (hideOffline && show !== 'all') return !isHealthOffline(e, now);
      return true;
    });
    const rawCats = new Set<string>();
    const countryCounts: Record<string, number> = {};
    for (let i = 0; i < visibleScoped.length; i++) {
      const c = visibleScoped[i];
      for (const part of mergeIptvCategories(c.group).split(';')) { const clean = part.trim(); if (clean) rawCats.add(clean); }
      if (c.country) tallySaCountryCodes(c.country, countryCounts);
    }
    const q = (query.get('q') ?? '').trim().toLowerCase(), grp = query.get('group') ?? '', lang = query.get('language') ?? '';
    const ctry = (query.get('country') ?? '').trim().toUpperCase();
    const limit = Math.max(1, Math.min(20000, Number(query.get('limit') ?? 20000) || 20000));
    const offset = Math.max(0, Math.floor(Number(query.get('offset') ?? 0) || 0));
    const filtered = visibleScoped.filter((c) => {
      if (q && !c.name.toLowerCase().includes(q) && !(c.group ?? '').toLowerCase().includes(q)) return false;
      if (grp && c.group !== grp && !mergeIptvCategories(c.group).split(';').map((x) => x.trim()).includes(grp)) return false;
      if (ctry && (c.country ?? '').toUpperCase().split(';').map((x) => x.trim()).indexOf(ctry) < 0) return false;
      return !lang || c.language === lang;
    });
    const countries = Object.keys(countryCounts).sort();
    return {
      groups: sortIptvCategories([...rawCats]),
      languages: [...new Set(visibleScoped.map((c) => c.language).filter((l): l is string => Boolean(l)))].sort(),
      countries,
      countryCounts,
      channels: filtered.slice(offset, offset + limit), total: filtered.length, hidden, workingCount,
      check: (checkRunning || checkTested > 0) ? healthProgress() : { running: false, tested: 0, total: scoped.length, offline: hidden }
    };
  }
  if (pathname === '/api/iptv/history') {
    if (m === 'GET') return iptvHistStore.list();
    const rawCountry = typeof b.country === 'string' ? b.country.trim().toUpperCase() : '';
    const rawUrl = typeof b.url === 'string' ? b.url.trim() : '';
    const safeUrl = /^https?:\/\//i.test(rawUrl) ? rawUrl : undefined;
    const entry = {
      channelId: String(b.channelId ?? ''), playlistId: String(b.playlistId ?? ''),
      name: String(b.name ?? ''), logo: b.logo ? String(b.logo) : undefined, group: b.group ? String(b.group) : undefined,
      ...(rawCountry ? { country: rawCountry } : {}),
      ...(safeUrl ? { url: safeUrl } : {}),
      at: new Date().toISOString()
    } as IptvHistoryEntry & Record<string, unknown>;
    iptvHistStore.upsert(entry);
    return entry;
  }
  if (pathname === '/api/iptv/pins') {
    type PinWithCountry = IptvPin & { country?: string };
    const list = readJson<PinWithCountry[]>(K.iptvPins, []);
    if (m === 'GET') return list;
    const pin: PinWithCountry = {
      id: uid('pin'),
      name: String(b.name ?? 'Pin'),
      playlistId: b.playlistId ? String(b.playlistId) : undefined,
      group: b.group ? String(b.group) : undefined,
      language: b.language ? String(b.language) : undefined,
      ...(b.country ? { country: String(b.country) } : {}),
      createdAt: new Date().toISOString()
    };
    writeJson(K.iptvPins, [...list, pin]);
    return { pin };
  }
  if (pathname.startsWith('/api/iptv/pins/') && m === 'DELETE') {
    writeJson(K.iptvPins, readJson<IptvPin[]>(K.iptvPins, []).filter((p) => p.id !== decodeURIComponent(pathname.slice('/api/iptv/pins/'.length))));
    return undefined;
  }
  if (pathname === '/api/iptv/working') {
    const id = b.id ? String(b.id) : '';
    const set = new Set(readJson<string[]>(K.workingChannels, []));
    if (id) set.add(id);
    writeJson(K.workingChannels, [...set]);
    if (id) {
      const health = await loadHealthStore();
      health[id] = { ok: true, at: Date.now(), ...(health[id]?.never ? { never: true } : {}) };
      void idbPutHealth(health);
    }
    return { ok: true };
  }
  if (pathname === '/api/iptv/check') {
    if (m === 'GET') {
      await loadHealthStore();
      return healthProgress();
    }
    const pb = proxyBase();
    if (!pb) return { started: false, running: false, tested: 0, total: 0, offline: 0 };
    const health = await loadHealthStore();
    if (checkRunning) return { started: false, ...healthProgress() };
    const onlyUnchecked = Boolean(b.onlyUnchecked);
    if (onlyUnchecked && getSettings().hideOffline === false) {
      return { started: false, ...healthProgress() };
    }
    const plId = b.playlistId ? String(b.playlistId) : '';
    const list = await loadChannelStore();
    const plsAll = readJson<IptvPlaylist[]>(K.playlists, []);
    const kinds: Record<string, string> = {};
    for (let i = 0; i < plsAll.length; i++) kinds[plsAll[i].id] = plsAll[i].kind;
    const scoped = plId ? list.filter((c) => c.playlistId === plId) : list;
    const allM3u = scoped.filter((c) => /^https?:\/\//i.test(c.url) && (kinds[c.playlistId] ?? 'm3u') === 'm3u');
    const now = Date.now();
    const todo = onlyUnchecked ? allM3u.filter((c) => !isHealthFresh(health[c.id], now)) : allM3u;
    if (todo.length === 0) {
      checkTotal = allM3u.length;
      checkTested = allM3u.length;
      return { started: false, ...healthProgress() };
    }
    const startTested = onlyUnchecked ? allM3u.length - todo.length : 0;
    checkRunning = true;
    checkTotal = allM3u.length;
    checkTested = startTested;
    void runStandaloneHealthCheck(todo, allM3u.length, startTested, pb).catch(() => undefined);
    return { started: true, ...healthProgress() };
  }
  if (pathname === '/api/iptv/offline') {
    const list = await loadChannelStore();
    const health = await loadHealthStore();
    const plsAll = readJson<IptvPlaylist[]>(K.playlists, []);
    const names: Record<string, string> = {};
    for (let i = 0; i < plsAll.length; i++) names[plsAll[i].id] = plsAll[i].name;
    const now = Date.now();
    const off = list.filter((c) => isHealthOffline(health[c.id], now));
    return { total: off.length, channels: off.slice(0, 500).map((c) => ({ ...c, playlistName: names[c.playlistId] ?? '' })) };
  }
  if (pathname === '/api/iptv/restore') {
    const health = await loadHealthStore();
    const now = Date.now();
    if (b.all) {
      const list = await loadChannelStore();
      let restored = 0;
      for (let i = 0; i < list.length; i++) {
        const id = list[i].id;
        if (isHealthOffline(health[id], now)) {
          health[id] = { ok: true, at: now, never: true };
          restored += 1;
        }
      }
      await idbPutHealth(health);
      return { restored };
    }
    if (b.id) {
      health[String(b.id)] = { ok: true, at: now, never: true };
      await idbPutHealth(health);
      return { restored: 1 };
    }
    return { restored: 0 };
  }
  if (pathname === '/api/iptv/epg') return {};
  if (pathname === '/api/iptv/stalker-link') throw new Error('Stalker portals require a connected easyPLAY host server (Settings → Connection).');
  if (pathname.startsWith('/api/iptv/xtream/')) return pathname.endsWith('/series') ? [] : { seasons: {} };
  const epgGridM = /^\/api\/iptv\/([^/]+)\/epg\/grid$/.exec(pathname);
  if (epgGridM) {
    const start = Number(query.get('start') ?? Date.now());
    return { playlistId: decodeURIComponent(epgGridM[1]), start, end: Number(query.get('end') ?? start + 24 * 3600_000), grid: {} };
  }
  if (/^\/api\/iptv\/[^/]+\/epg\/search$/.test(pathname)) return [];
  if (pathname === '/api/iptv/prewarm') {
    let warmed = 0;
    if (!IS_TV_CLASSIC) {
      const ios = iosNativeBridge();
      const rawList = Array.isArray(b.urls) ? b.urls : Array.isArray(b.channels) ? b.channels : [];
      const chs = rawList as Array<{ url?: string; headers?: Record<string, string> }>;
      if (ios?.avPrewarm) {
        for (let i = 0; i < Math.min(3, chs.length); i++) {
          const item = chs[i];
          if (item?.url && /\.m3u8(\?|#|$)/i.test(item.url)) {
            ios.avPrewarm(JSON.stringify({ url: item.url, headers: item.headers ?? {} }));
            warmed += 1;
          }
        }
      }
    }
    return { warmed };
  }
  return SA_UNHANDLED;
}
