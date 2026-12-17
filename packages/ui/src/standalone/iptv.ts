import { mergeIptvCategories, parseM3U, sortIptvCategories } from '@easyplay/core';
import type { IptvChannel, IptvHistoryEntry, IptvPin, IptvPlaylist, SiteSource } from '@easyplay/core';
import { iosNativeBridge } from '../tv-native';
import {
  IS_TV_CLASSIC, K, SA_UNHANDLED, fetchExternalText, localCrud, lsDel, lsSet, readJson, uid, writeJson
} from './store';

const CH_DB = 'easyplay-iptv';
const CH_STORE = 'kv';
const CH_KEY = 'channels';
let memChannels: IptvChannel[] | null = null;
let chLoadPromise: Promise<IptvChannel[]> | null = null;
let dbPromise: Promise<IDBDatabase | null> | null = null;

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
    const plsAll = readJson<IptvPlaylist[]>(K.playlists, []);
    const target = plId && plId !== 'all' ? plsAll.find((p) => p.id === plId) : plsAll[0];
    if (target?.url && !list.some((c) => c.playlistId === target.id)) {
      await refreshPlaylistById(target).catch(() => undefined);
      list = getChannels();
    }
    const scoped = plId && plId !== 'all' ? list.filter((c) => c.playlistId === plId) : list;
    const rawCats = new Set<string>();
    for (const c of scoped) for (const part of mergeIptvCategories(c.group).split(';')) { const clean = part.trim(); if (clean) rawCats.add(clean); }
    const q = (query.get('q') ?? '').trim().toLowerCase(), grp = query.get('group') ?? '', lang = query.get('language') ?? '';
    const ctry = (query.get('country') ?? '').trim().toUpperCase();
    const limit = Math.max(1, Math.min(20000, Number(query.get('limit') ?? 20000) || 20000));
    const filtered = scoped.filter((c) => {
      if (q && !c.name.toLowerCase().includes(q) && !(c.group ?? '').toLowerCase().includes(q)) return false;
      if (grp && c.group !== grp && !mergeIptvCategories(c.group).split(';').map((x) => x.trim()).includes(grp)) return false;
      if (ctry && (c.country ?? '').toUpperCase().split(';').map((x) => x.trim()).indexOf(ctry) < 0) return false;
      return !lang || c.language === lang;
    });
    const countries = new Set<string>();
    for (const c of scoped) for (const part of (c.country ?? '').split(';')) { const cc = part.trim().toUpperCase(); if (cc) countries.add(cc); }
    return {
      groups: sortIptvCategories([...rawCats]),
      languages: [...new Set(scoped.map((c) => c.language).filter((l): l is string => Boolean(l)))].sort(),
      countries: [...countries].sort(),
      channels: filtered.slice(0, limit), total: filtered.length, hidden: 0, workingCount: 0,
      check: { running: false, tested: 0, total: scoped.length, offline: 0 }
    };
  }
  if (pathname === '/api/iptv/history') {
    if (m === 'GET') return iptvHistStore.list();
    const entry = { channelId: String(b.channelId ?? ''), playlistId: String(b.playlistId ?? ''), name: String(b.name ?? ''), logo: b.logo ? String(b.logo) : undefined, group: b.group ? String(b.group) : undefined, at: new Date().toISOString() } as IptvHistoryEntry & Record<string, unknown>;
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
    const set = new Set(readJson<string[]>(K.workingChannels, []));
    if (b.id) set.add(String(b.id));
    writeJson(K.workingChannels, [...set]);
    return { ok: true };
  }
  if (pathname === '/api/iptv/check') return { started: false, running: false, tested: 0, total: 0, offline: 0 };
  if (pathname === '/api/iptv/offline') return { total: 0, channels: [] };
  if (pathname === '/api/iptv/restore') return { restored: 0 };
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
