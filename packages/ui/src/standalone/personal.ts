import { APP_VERSION, compareSemver, hostOf, sanitizeDebridSettings, siteStem } from '@easyplay/core';
import type {
  AppSettings, ContinueEntry, FavoriteEntry, IptvPlaylist, MyListItem, ResumeEntry,
  SiteSource, TitleSourcePref, UserProfile, WatchedEntry
} from '@easyplay/core';
import type { NativeAndroidBridge, UpdateCheckResult } from '../api-types';
import {
  K, SA_STARTED_AT, SA_UNHANDLED, dispatchSaEvent, fetchExternalText, getSettings, healthPayload, isSafeKey, localCrud,
  lsDel, memTextCache, mergeTimestampedList, nativeAndroidBridge, proxyBase, readJson, saListWatched, saProfilesState,
  saReadWatched, saWatchedKey, setSettings, uid, writeJson
} from './store';
import { warmStandaloneAddons } from './racer';

const SA_UPDATE_API = import.meta.env.VITE_BYO_SOURCES === '1'
  ? 'https://api.github.com/repos/mjyoke1111/EasyPlay-Tizen/releases/latest'
  : 'https://api.github.com/repos/mjyoke1111/EasyPlay/releases/latest';
const SA_UPDATE_PAGE = import.meta.env.VITE_BYO_SOURCES === '1'
  ? 'https://github.com/mjyoke1111/EasyPlay-Tizen/releases/latest'
  : 'https://github.com/mjyoke1111/EasyPlay/releases/latest';
const SA_UPDATE_CACHE_MS = 5 * 60_000;
const SA_UPDATE_ERR_BACKOFF_MS = 60_000;
const SA_RELEASE_TAG_RE = /\/releases\/tag\/v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/i;
let lastSaUpdateFailAt = 0;
let coldBootChecked = false;

export function resetStandaloneUpdateBackoff(): void {
  lastSaUpdateFailAt = 0;
  coldBootChecked = false;
}

export function parseReleaseTagFromHtml(html: string): string {
  if (!html) return '';
  const m = SA_RELEASE_TAG_RE.exec(html);
  return m ? m[1] : '';
}

interface NativeUpdateRaw {
  current?: string;
  latest?: string;
  available?: boolean;
  error?: string;
  releaseUrl?: string;
  downloaded?: boolean;
  downloadedVersion?: string;
  downloadPercent?: number;
}

function readNativeUpdateStatus(nat: NativeAndroidBridge | null, force: boolean): NativeUpdateRaw | null {
  if (!nat) return null;
  let raw = '';
  try {
    if (force && typeof nat.checkForUpdate === 'function') raw = nat.checkForUpdate();
    else if (typeof nat.getUpdateStatus === 'function') raw = nat.getUpdateStatus();
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as NativeUpdateRaw;
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function mergeNativeUpdateFlags(base: UpdateCheckResult, natSt: NativeUpdateRaw | null): UpdateCheckResult {
  if (!natSt) return base;
  const dlVer = String(natSt.downloadedVersion ?? '').trim().replace(/^v/i, '');
  const natLatest = String(natSt.latest ?? '').trim().replace(/^v/i, '');
  const verMatch = !base.latest || !((dlVer && dlVer !== base.latest) || (natLatest && natLatest !== base.latest));
  if (!verMatch) return base;
  const pct = typeof natSt.downloadPercent === 'number' && isFinite(natSt.downloadPercent)
    ? Math.max(0, Math.min(100, Math.round(natSt.downloadPercent)))
    : undefined;
  const downloaded = Boolean(natSt.downloaded);
  if (!downloaded && pct === undefined) return base;
  return {
    ...base,
    ...(downloaded ? { downloaded: true, downloadedVersion: dlVer || base.latest, downloadPercent: 100 } : {}),
    ...(!downloaded && pct !== undefined ? { downloadPercent: pct } : {})
  };
}

export async function checkStandaloneUpdate(force: boolean, nat: NativeAndroidBridge | null): Promise<UpdateCheckResult> {
  const checkedAt = new Date().toISOString();
  const nativeSt = readNativeUpdateStatus(nat, force);
  if (!force && nativeSt) {
    const natCurrent = String(nativeSt.current ?? '').trim().replace(/^v/i, '') || APP_VERSION;
    const natLatest = String(nativeSt.latest ?? '').trim().replace(/^v/i, '');
    const natAvailable = Boolean(natLatest) && (Boolean(nativeSt.available) || compareSemver(natLatest, natCurrent) > 0);
    if (natAvailable) {
      coldBootChecked = true;
      const natUrl = typeof nativeSt.releaseUrl === 'string' && /^https?:\/\//i.test(nativeSt.releaseUrl)
        ? nativeSt.releaseUrl : SA_UPDATE_PAGE;
      return mergeNativeUpdateFlags({
        current: natCurrent,
        latest: natLatest,
        url: natUrl,
        available: true,
        error: nativeSt.error || undefined,
        checkedAt
      }, nativeSt);
    }
  }

  if (!force) {
    const cached = readJson<{ at?: number; info?: UpdateCheckResult } | null>(K.updateCache, null);
    const cacheAge = cached && typeof cached.at === 'number' ? Date.now() - cached.at : Infinity;
    const coldReverify = !coldBootChecked && cached?.info?.available === false && cacheAge > 60_000;
    coldBootChecked = true;
    if (
      !coldReverify &&
      cached &&
      cacheAge < SA_UPDATE_CACHE_MS &&
      cached.info &&
      cached.info.current === APP_VERSION
    ) {
      return mergeNativeUpdateFlags(cached.info, nativeSt);
    }
    if (lastSaUpdateFailAt && Date.now() - lastSaUpdateFailAt < SA_UPDATE_ERR_BACKOFF_MS) {
      return { current: APP_VERSION, available: false, checkedAt };
    }
  } else {
    coldBootChecked = true;
  }

  memTextCache.delete(SA_UPDATE_API);
  memTextCache.delete(SA_UPDATE_PAGE);
  const txt = await fetchExternalText(SA_UPDATE_API, { timeoutMs: 8000, ttlMs: SA_UPDATE_CACHE_MS, force: true });
  if (txt) {
    try {
      const body = JSON.parse(txt) as { tag_name?: string; html_url?: string; draft?: boolean; prerelease?: boolean };
      if (!body || typeof body !== 'object') throw new Error('Invalid update payload');
      if (body.draft || body.prerelease) {
        const info: UpdateCheckResult = { current: APP_VERSION, available: false, checkedAt };
        lastSaUpdateFailAt = 0;
        writeJson(K.updateCache, { at: Date.now(), info });
        return mergeNativeUpdateFlags(info, nativeSt);
      }
      const latest = String(body.tag_name ?? '').trim().replace(/^v/i, '');
      if (latest) {
        const url = typeof body.html_url === 'string' && /^https?:\/\//i.test(body.html_url)
          ? body.html_url : SA_UPDATE_PAGE;
        const info: UpdateCheckResult = {
          current: APP_VERSION,
          latest,
          url,
          available: compareSemver(latest, APP_VERSION) > 0,
          checkedAt
        };
        lastSaUpdateFailAt = 0;
        writeJson(K.updateCache, { at: Date.now(), info });
        return mergeNativeUpdateFlags(info, nativeSt);
      }
    } catch {
      /* fall through to HTML fallback */
    }
  }

  // The release page is github.com HTML, which carries no CORS header, so a direct browser fetch can never read it -
  // the request is refused before the body is seen and every check leaves a console error. It only works when the
  // request goes out through a native proxy, so skip it in a zero-server browser PWA and report the failure instead.
  if (proxyBase()) {
    const pageHtml = await fetchExternalText(SA_UPDATE_PAGE, { timeoutMs: 8000, ttlMs: SA_UPDATE_CACHE_MS, force: true });
    const htmlTag = parseReleaseTagFromHtml(pageHtml || '');
    if (htmlTag) {
      const info: UpdateCheckResult = {
        current: APP_VERSION,
        latest: htmlTag,
        url: SA_UPDATE_PAGE.replace(/\/releases\/latest$/i, `/releases/tag/v${htmlTag}`),
        available: compareSemver(htmlTag, APP_VERSION) > 0,
        checkedAt
      };
      lastSaUpdateFailAt = 0;
      writeJson(K.updateCache, { at: Date.now(), info });
      return mergeNativeUpdateFlags(info, nativeSt);
    }
  }

  lastSaUpdateFailAt = Date.now();
  if (nativeSt) {
    const natCurrent = String(nativeSt.current ?? '').trim().replace(/^v/i, '') || APP_VERSION;
    const natLatest = String(nativeSt.latest ?? '').trim().replace(/^v/i, '');
    const natUrl = typeof nativeSt.releaseUrl === 'string' && /^https?:\/\//i.test(nativeSt.releaseUrl)
      ? nativeSt.releaseUrl : SA_UPDATE_PAGE;
    return mergeNativeUpdateFlags({
      current: natCurrent,
      ...(natLatest ? { latest: natLatest } : {}),
      url: natUrl,
      available: Boolean(natLatest) && (Boolean(nativeSt.available) || compareSemver(natLatest, natCurrent) > 0),
      error: nativeSt.error || (force ? "Can't reach GitHub for updates" : undefined),
      checkedAt
    }, nativeSt);
  }
  return {
    current: APP_VERSION,
    available: false,
    checkedAt,
    ...(force ? { error: "Can't reach GitHub for updates" } : {})
  };
}

const continueStore = localCrud<ContinueEntry & Record<string, unknown>>(K.continueList, 'key', 100);
const favStore = localCrud<FavoriteEntry & Record<string, unknown>>(K.favorites, 'key', 200);

function activateProfile(targetId: string) {
  const state = saProfilesState();
  const target = state.profiles.find((p) => p.id === targetId);
  if (!target) throw new Error('Profile not found');
  if (state.activeId !== target.id) {
    const vault = readJson<Record<string, { myList?: MyListItem[]; continueList?: ContinueEntry[]; favorites?: FavoriteEntry[]; resume?: Record<string, ResumeEntry>; watched?: Record<string, WatchedEntry> }>>(K.profileVault, {});
    vault[state.activeId] = {
      myList: readJson<MyListItem[]>(K.mylist, []),
      continueList: readJson<ContinueEntry[]>(K.continueList, []),
      favorites: readJson<FavoriteEntry[]>(K.favorites, []),
      resume: readJson<Record<string, ResumeEntry>>(K.resume, {}),
      watched: saReadWatched()
    };
    const snap = vault[target.id] ?? {};
    writeJson(K.profileVault, vault);
    writeJson(K.mylist, snap.myList ?? []);
    writeJson(K.continueList, snap.continueList ?? []);
    writeJson(K.favorites, snap.favorites ?? []);
    writeJson(K.resume, snap.resume ?? {});
    writeJson(K.watched, snap.watched ?? {});
    setSettings({ activeProfileId: target.id, ...(target.kids ? { showAdult: false } : {}) });
  }
  return saProfilesState();
}

export async function handlePersonalRoutes(
  pathname: string,
  m: string,
  query: URLSearchParams,
  b: Record<string, unknown>,
  deps: { getChannelCount: () => number; memTextCacheSize: () => number }
): Promise<unknown> {
  const nat = nativeAndroidBridge();

  if (pathname === '/api/discover') {
    const h = healthPayload(nat);
    return {
      app: h.app, version: h.version, platform: h.platform, hostname: 'standalone', port: 0, urls: [],
      stremioUrl: nat?.getStremioAddonUrl?.() ?? null, pinRequired: false,
      capabilities: {
        siteEngine: h.siteEngine, stremio: Boolean(nat?.getStremioAddonUrl?.()), sync: true, cast: false,
        downloads: Boolean(nat?.hasNativeDownloader?.())
      }
    };
  }
  if (pathname === '/api/sync/snapshot') {
    return {
      exportedAt: Date.now(), version: 1,
      resume: readJson<Record<string, ResumeEntry>>(K.resume, {}),
      favorites: readJson<FavoriteEntry[]>(K.favorites, []),
      myList: readJson<MyListItem[]>(K.mylist, []),
      playlists: readJson<IptvPlaylist[]>(K.playlists, []),
      sites: readJson<SiteSource[]>(K.sources, []),
      watched: saListWatched()
    };
  }
  if (pathname === '/api/sync/merge' && m === 'POST') {
    const curResume = readJson<Record<string, ResumeEntry>>(K.resume, {});
    const inc = b.resume;
    const resumeEntries: ResumeEntry[] = Array.isArray(inc)
      ? (inc as ResumeEntry[])
      : inc && typeof inc === 'object' ? Object.entries(inc as Record<string, ResumeEntry>).filter(([k]) => isSafeKey(k)).map(([, v]) => v) : [];
    let mergedResume = 0;
    for (const item of resumeEntries) {
      if (!item || !isSafeKey(item.key)) continue;
      const existing = Object.prototype.hasOwnProperty.call(curResume, item.key) ? curResume[item.key] : undefined;
      const inTs = Date.parse(item.updatedAt || '') || 0;
      const exTs = existing ? (Date.parse(existing.updatedAt || '') || 0) : -1;
      if (!existing || inTs > exTs || (inTs === exTs && (item.position || 0) > (existing.position || 0))) {
        curResume[item.key] = item; mergedResume += 1;
      }
    }
    writeJson(K.resume, curResume);
    const fav = mergeTimestampedList<FavoriteEntry>(K.favorites, b.favorites);
    const ml = mergeTimestampedList<MyListItem>(K.mylist, b.myList);
    const normUrl = (u?: string): string => String(u ?? '').trim().replace(/\/+$/, '').toLowerCase();
    const curPlaylists = readJson<IptvPlaylist[]>(K.playlists, []);
    let mergedPlaylists = 0;
    for (const item of Array.isArray(b.playlists) ? (b.playlists as IptvPlaylist[]) : []) {
      if (!item || (!item.url && !item.id)) continue;
      const nu = normUrl(item.url);
      if (!curPlaylists.some((p) => (nu && normUrl(p.url) === nu) || p.id === item.id)) { curPlaylists.push(item); mergedPlaylists += 1; }
    }
    writeJson(K.playlists, curPlaylists);
    const curSites = readJson<SiteSource[]>(K.sources, []);
    let mergedSites = 0;
    for (const item of Array.isArray(b.sites) ? (b.sites as SiteSource[]) : []) {
      if (!item || !item.url) continue;
      const nu = normUrl(item.url);
      if (!curSites.some((s) => normUrl(s.url) === nu)) { curSites.push(item); mergedSites += 1; }
    }
    writeJson(K.sources, curSites);
    const curWatched = saReadWatched();
    let mergedWatched = 0;
    for (const raw of Array.isArray(b.watched) ? (b.watched as WatchedEntry[]) : []) {
      if (!raw?.imdb || !raw.key || !isSafeKey(raw.key)) continue;
      const ex = Object.prototype.hasOwnProperty.call(curWatched, raw.key) ? curWatched[raw.key] : undefined;
      if (!ex || String(raw.watchedAt || '') > String(ex.watchedAt || '')) { curWatched[raw.key] = raw; if (!ex) mergedWatched += 1; }
    }
    if (mergedWatched > 0) writeJson(K.watched, curWatched);
    return {
      ok: true,
      merged: { resume: mergedResume, favorites: fav.merged, myList: ml.merged, playlists: mergedPlaylists, sites: mergedSites, ...(mergedWatched > 0 ? { watched: mergedWatched } : {}) },
      snapshot: { exportedAt: Date.now(), version: 1, resume: curResume, favorites: fav.next, myList: ml.next, playlists: curPlaylists, sites: curSites, watched: saListWatched() }
    };
  }
  if (pathname === '/api/health') return healthPayload(nat);
  if (pathname === '/api/update') return checkStandaloneUpdate(query.get('force') === '1', nat);
  if (pathname === '/api/adblock/status') return { domains: nat?.getAdblockDomains ? nat.getAdblockDomains() : (nat ? 80 : 0) };
  if (pathname === '/api/adblock/refresh' && m === 'POST') {
    nat?.refreshAdblock?.();
    return { ok: true, domains: nat?.getAdblockDomains ? nat.getAdblockDomains() : (nat ? 80 : 0) };
  }
  if (pathname === '/api/settings') return m === 'POST' ? { ...setSettings(b as Partial<AppSettings>), restartRequired: false } : getSettings();
  if (pathname.startsWith('/api/data/') && m === 'DELETE') {
    const what = pathname.slice('/api/data/'.length);
    const cleared: string[] = [];
    const targets: Array<[string, string]> = [
      ['favorites', K.favorites], ['history', K.resume], ['continue', K.continueList],
      ['mylist', K.mylist], ['iptv-history', K.iptvHistory], ['intros', K.intros], ['watched', K.watched]
    ];
    for (const [name, key] of targets) if (what === 'all' || what === name) { lsDel(key); cleared.push(name); }
    if (what === 'all' || what === 'web') cleared.push('web');
    return { cleared };
  }
  if (pathname === '/api/clients') return [];
  if (pathname === '/api/downloads') {
    if (nat?.hasNativeDownloader?.()) {
      if (m === 'GET') try { return JSON.parse(nat.downloadList?.() || '[]'); } catch { return []; }
      if (m === 'POST') {
        const s = getSettings();
        const raw = nat.downloadAdd?.(JSON.stringify({ ...b, connections: Number(b.connections ?? s.downloadConnections ?? 4) || 4 })) || '{}';
        const parsed = (() => { try { return JSON.parse(raw) as Record<string, unknown>; } catch { return { error: 'Download failed' }; } })();
        if (parsed.error) throw new Error(String(parsed.error));
        return parsed;
      }
    }
    if (m === 'POST') throw new Error('Offline downloads require easyPLAY on Android, Desktop, or a paired server.');
    return [];
  }
  if (pathname.startsWith('/api/downloads/') && nat?.hasNativeDownloader?.()) {
    const [rawId, action = ''] = pathname.slice('/api/downloads/'.length).split('/');
    const dlId = decodeURIComponent(rawId ?? '');
    if (m === 'POST' && action === 'pause') { nat.downloadPause?.(dlId); return { ok: true }; }
    if (m === 'POST' && action === 'resume') { nat.downloadResume?.(dlId); return { ok: true }; }
    if (m === 'DELETE' && !action) { nat.downloadRemove?.(dlId, query.get('file') === 'keep'); return { ok: true }; }
  }
  if (pathname === '/api/tracking/status') return { trakt: false, anilist: false, mal: false, punchplay: false, simkl: { connected: false, hasKey: false } };
  if (pathname === '/api/tracking/mark' && m === 'POST') {
    const imdb = String(b.imdb ?? '').trim();
    if (Number(b.progress ?? 100) >= 80 && imdb.startsWith('tt')) {
      const season = typeof b.season === 'number' && b.season >= 0 ? b.season : undefined;
      const episode = typeof b.episode === 'number' && b.episode > 0 ? b.episode : undefined;
      const key = saWatchedKey(imdb, season, episode);
      if (isSafeKey(key)) {
        const map = saReadWatched();
        map[key] = { key, imdb, type: b.type === 'series' ? 'series' : 'movie', season, episode, title: b.title ? String(b.title) : undefined, watchedAt: new Date().toISOString(), source: 'local' };
        writeJson(K.watched, map);
        dispatchSaEvent('easyplay:watched', saListWatched());
      }
    }
    return undefined;
  }
  if (pathname === '/api/tracking/sync' && m === 'POST') return { ok: false, providers: [], importedWatched: 0, importedWatchlist: 0, errors: ['Connect a PC/Desktop server to run Trakt & Simkl OAuth sync'] };
  if (pathname.startsWith('/api/tracking/')) {
    if (pathname.endsWith('/disconnect') || m === 'DELETE') return { ok: true, connected: false, hasKey: false };
    throw new Error('Account tracking OAuth requires a connected easyPLAY host server (Settings → Connection).');
  }
  if (pathname === '/api/watched') return saListWatched();
  if (pathname === '/api/watched/batch' && m === 'POST') {
    const imdb = String(b.imdb ?? '').trim();
    const eps = Array.isArray(b.episodes) ? (b.episodes as Array<number | { season?: number; episode?: number; title?: string }>) : [];
    const defSeason = typeof b.season === 'number' && Number.isFinite(b.season) ? b.season : NaN;
    const defTitle = b.title ? String(b.title) : undefined;
    const watched = b.watched !== false;
    const map = saReadWatched(), now = new Date().toISOString();
    let changed = 0, count = 0;
    for (const ep of eps) {
      const s = typeof ep === 'number' ? defSeason : Number(ep?.season ?? defSeason);
      const e = typeof ep === 'number' ? ep : Number(ep?.episode);
      const title = typeof ep === 'number' ? defTitle : (ep?.title ? String(ep.title) : defTitle);
      if (!Number.isFinite(s) || s < 0 || !Number.isFinite(e) || e < 1) continue;
      count += 1;
      const key = saWatchedKey(imdb, s, e);
      if (!isSafeKey(key)) continue;
      if (watched) {
        if (!Object.prototype.hasOwnProperty.call(map, key)) changed += 1;
        map[key] = { key, imdb, type: 'series', season: s, episode: e, title, watchedAt: now, source: 'local' };
      } else if (Object.prototype.hasOwnProperty.call(map, key)) {
        delete map[key]; changed += 1;
      }
    }
    writeJson(K.watched, map);
    const list = saListWatched();
    dispatchSaEvent('easyplay:watched', list);
    return { ok: true, count, changed, watched, list };
  }
  if (pathname === '/api/watched/toggle' && m === 'POST') {
    const imdb = String(b.imdb ?? '').trim();
    if (!imdb) throw new Error('imdb required');
    const season = typeof b.season === 'number' && b.season >= 0 ? b.season : undefined;
    const episode = typeof b.episode === 'number' && b.episode > 0 ? b.episode : undefined;
    const key = saWatchedKey(imdb, season, episode);
    if (!isSafeKey(key)) throw new Error('invalid key');
    const map = saReadWatched();
    const target = b.watched !== undefined ? Boolean(b.watched) : !Object.prototype.hasOwnProperty.call(map, key);
    let entry: WatchedEntry | undefined;
    if (target) {
      entry = { key, imdb, type: b.type === 'series' ? 'series' : 'movie', season, episode, title: b.title ? String(b.title) : undefined, watchedAt: new Date().toISOString(), source: 'local' };
      map[key] = entry;
    } else delete map[key];
    writeJson(K.watched, map);
    const list = saListWatched();
    dispatchSaEvent('easyplay:watched', list);
    return { watched: target, entry, list };
  }
  if (pathname === '/api/profiles') {
    const state = saProfilesState();
    if (m === 'GET') return state;
    if (m === 'POST') {
      if (state.profiles.length >= 8) throw new Error('Maximum 8 profiles supported');
      const name = String(b.name ?? '').trim().slice(0, 28);
      if (!name) throw new Error('Profile name is required');
      const kids = Boolean(b.kids);
      const prof: UserProfile = {
        id: uid('prof'), name, avatar: String(b.avatar || (kids ? '🧸' : '🍿')).slice(0, 4),
        color: /^#[0-9a-fA-F]{6}$/.test(String(b.color ?? '')) ? String(b.color) : (kids ? '#38BDF8' : '#8B5CF6'),
        kids, createdAt: new Date().toISOString()
      };
      setSettings({ profiles: [...state.profiles, prof] });
      const vault = readJson<Record<string, unknown>>(K.profileVault, {});
      vault[prof.id] = { myList: [], continueList: [], favorites: [], resume: {}, watched: {} };
      writeJson(K.profileVault, vault);
      return { created: prof, ...saProfilesState() };
    }
  }
  if (pathname === '/api/profiles/activate' && m === 'POST') return activateProfile(String(b.id ?? 'default'));
  if (pathname.startsWith('/api/profiles/')) {
    const id = decodeURIComponent(pathname.slice('/api/profiles/'.length));
    const state = saProfilesState();
    if (m === 'PUT') {
      const cur = state.profiles.find((p) => p.id === id);
      if (!cur) throw new Error('Profile not found');
      const updated: UserProfile = {
        ...cur,
        ...(b.name && String(b.name).trim() ? { name: String(b.name).trim().slice(0, 28) } : {}),
        ...(b.avatar && String(b.avatar).trim() ? { avatar: String(b.avatar).trim().slice(0, 4) } : {}),
        ...(b.color && /^#[0-9a-fA-F]{6}$/.test(String(b.color)) ? { color: String(b.color) } : {}),
        ...(b.kids !== undefined && id !== 'default' ? { kids: Boolean(b.kids) } : {})
      };
      setSettings({ profiles: state.profiles.map((p) => (p.id === id ? updated : p)), ...(state.activeId === id && updated.kids ? { showAdult: false } : {}) });
      return { updated, ...saProfilesState() };
    }
    if (m === 'DELETE') {
      if (id === 'default') throw new Error('Main profile cannot be deleted');
      if (state.activeId === id) activateProfile('default');
      setSettings({ profiles: saProfilesState().profiles.filter((p) => p.id !== id) });
      const vault = readJson<Record<string, unknown>>(K.profileVault, {});
      delete vault[id];
      writeJson(K.profileVault, vault);
      return saProfilesState();
    }
  }
  if (pathname === '/api/auth/verify') return { ok: true };
  if (pathname === '/api/warp/status') return { running: false, paired: false, socksUrl: '' };
  if (pathname === '/api/warp/stop') return { running: false, paired: false, socksUrl: '', stopped: true };
  if (pathname === '/api/warp/start') throw new Error('Cloudflare WARP requires a desktop or PC host server');
  if (pathname === '/api/warp/log') return { log: 'WARP requires a desktop or PC host server.' };
  if (pathname === '/api/prefetch/title') {
    const type = b.type === 'series' ? 'series' : 'movie';
    const id = String(b.id ?? '').trim();
    if (id) warmStandaloneAddons(type, id, b.season !== undefined ? Number(b.season) : undefined, b.episode !== undefined ? Number(b.episode) : undefined);
    return { ok: true };
  }

  if (pathname === '/api/continue') return continueStore.list();
  if (pathname.startsWith('/api/continue/')) {
    const key = decodeURIComponent(pathname.slice('/api/continue/'.length));
    if (m === 'DELETE') { continueStore.remove(key); return undefined; }
    const existing = continueStore.list().find((x) => x.key === key);
    const entry = { ...(existing ?? {}), ...b, key, updatedAt: new Date().toISOString() } as ContinueEntry & Record<string, unknown>;
    continueStore.upsert(entry);
    dispatchSaEvent('easyplay:continue', entry);
    return entry;
  }
  if (pathname === '/api/mylist') {
    const list = readJson<MyListItem[]>(K.mylist, []);
    if (m === 'GET') return list;
    if (m === 'POST') {
      const id = String(b.id ?? ''), type = b.type === 'series' ? 'series' : 'movie';
      const idx = list.findIndex((x) => x.key === id || x.id === id || x.key === `${type}:${id}`);
      const added = idx < 0;
      if (idx >= 0) list.splice(idx, 1);
      else list.unshift({ key: id, id, type, name: String(b.name ?? id), poster: b.poster ? String(b.poster) : undefined, year: b.year ? String(b.year) : undefined, addedAt: new Date().toISOString() });
      writeJson(K.mylist, list);
      dispatchSaEvent('easyplay:mylist', list);
      return { added, list };
    }
  }
  if (pathname.startsWith('/api/mylist/') && m === 'DELETE') {
    const next = readJson<MyListItem[]>(K.mylist, []).filter((x) => x.key !== decodeURIComponent(pathname.slice('/api/mylist/'.length)));
    writeJson(K.mylist, next);
    dispatchSaEvent('easyplay:mylist', next);
    return undefined;
  }
  if (pathname === '/api/favorites') {
    if (m === 'GET') return favStore.list();
    if (m === 'POST') {
      const url = String(b.url ?? '');
      favStore.upsert({
        key: `${b.kind ?? 'site'}:${url}`, url, title: String(b.title ?? hostOf(url, url)),
        kind: (b.kind as FavoriteEntry['kind']) ?? 'site', site: b.site ? String(b.site) : undefined, addedAt: new Date().toISOString()
      } as FavoriteEntry & Record<string, unknown>);
      return undefined;
    }
  }
  if (pathname.startsWith('/api/favorites/') && m === 'DELETE') { favStore.remove(decodeURIComponent(pathname.slice('/api/favorites/'.length))); return undefined; }
  if (pathname === '/api/resume') return readJson<Record<string, ResumeEntry>>(K.resume, {});
  if (pathname.startsWith('/api/resume/')) {
    const key = decodeURIComponent(pathname.slice('/api/resume/'.length));
    const map = readJson<Record<string, ResumeEntry>>(K.resume, {});
    if (m === 'DELETE') delete map[key];
    else map[key] = { ...(map[key] ?? {}), ...(b as Partial<ResumeEntry>), key, updatedAt: new Date().toISOString() } as ResumeEntry;
    writeJson(K.resume, map);
    return undefined;
  }
  if (pathname === '/api/history') return Object.values(readJson<Record<string, ResumeEntry>>(K.resume, {})).sort((a, b2) => Date.parse(b2.updatedAt) - Date.parse(a.updatedAt)).slice(0, 100);
  if (pathname === '/api/intros') {
    const map = readJson<Record<string, { start: number; end: number }>>(K.intros, {});
    if (m === 'GET') return map;
    map[String(b.key ?? '')] = { start: Number(b.start ?? 0), end: Number(b.end ?? 0) };
    writeJson(K.intros, map);
    return undefined;
  }
  if (pathname.startsWith('/api/intros/') && m === 'DELETE') {
    const map = readJson<Record<string, { start: number; end: number }>>(K.intros, {});
    delete map[decodeURIComponent(pathname.slice('/api/intros/'.length))];
    writeJson(K.intros, map);
    return undefined;
  }
  if (pathname === '/api/title-sources') {
    const map = readJson<Record<string, TitleSourcePref>>(K.titleSources, {});
    if (m === 'GET') return map;
    const key = String(b.key ?? b.imdb ?? b.tmdb ?? '');
    if (key && b.host) {
      map[key] = {
        host: String(b.host), siteUrl: b.siteUrl ? String(b.siteUrl) : undefined, pageUrl: b.pageUrl ? String(b.pageUrl) : undefined,
        qualityHeight: typeof b.qualityHeight === 'number' ? b.qualityHeight : undefined, qualityLabel: b.qualityLabel ? String(b.qualityLabel) : undefined,
        updatedAt: new Date().toISOString()
      };
      writeJson(K.titleSources, map);
    }
    return map;
  }
  if (pathname === '/api/site-rules') {
    const rules = getSettings().siteRules ?? {};
    if (m === 'GET') return rules;
    const host = String(b.host ?? '').replace(/^www\./i, '').toLowerCase();
    if (!host) return rules;
    const next = { ...rules };
    if (b.adblock === undefined && b.nativePlayer === undefined && b.warp === undefined) delete next[host];
    else next[host] = { ...(next[host] ?? {}), ...(b as Record<string, unknown>) };
    setSettings({ siteRules: next });
    return next;
  }
  if (pathname === '/api/site-rules/outcome' && m === 'POST') {
    const host = String(b.host ?? '').replace(/^www\./i, '').toLowerCase();
    const rules = { ...(getSettings().siteRules ?? {}) };
    if (host) {
      const prev = rules[host] ?? {};
      rules[host] = { ...prev, wins: (prev.wins ?? 0) + (b.ok ? 1 : 0), fails: (prev.fails ?? 0) + (b.ok ? 0 : 1), lastOutcomeAt: Date.now() };
      setSettings({ siteRules: rules });
    }
    return rules;
  }
  if (pathname === '/api/sites/prefs') {
    const s = getSettings(), plays: Record<string, number> = {};
    for (const [k, v] of Object.entries(s.sitePlays ?? {})) plays[k] = Array.isArray(v) ? v.length : 0;
    return { plays, order: s.siteOrder ?? {} };
  }
  if (pathname === '/api/sites/played' && m === 'POST') {
    const stem = siteStem(String(b.host ?? hostOf(String(b.siteUrl ?? '')))), title = String(b.title ?? '').trim().toLowerCase();
    const nextPlays = { ...(getSettings().sitePlays ?? {}) };
    if (stem && title) {
      const arr = nextPlays[stem] ?? [];
      if (!arr.includes(title)) nextPlays[stem] = [...arr, title].slice(-200);
      setSettings({ sitePlays: nextPlays });
    }
    const plays: Record<string, number> = {};
    for (const [k, v] of Object.entries(nextPlays)) plays[k] = v.length;
    return { plays };
  }
  if (pathname === '/api/sites/order' && m === 'PUT') {
    const nextOrder = { ...(getSettings().siteOrder ?? {}), [String(b.kind ?? 'movie')]: Array.isArray(b.order) ? b.order.map(String) : [] };
    setSettings({ siteOrder: nextOrder });
    return { order: nextOrder };
  }
  if (pathname === '/api/local/folders') {
    if (m === 'GET') return { folders: [], standalone: true, message: 'Standalone mode: use "Open local file…" or drag & drop, or connect a host server.' };
    if (m === 'POST') throw new Error('Server folder indexing requires a connected easyPLAY host server. Use "Open local file…" or drag & drop instead.');
    return { ok: true, folders: [], itemCount: 0, standalone: true };
  }
  if (pathname === '/api/local/items') return { items: [], standalone: true };
  if (pathname.startsWith('/api/local/')) return { ok: false, folders: [], items: [], standalone: true, message: 'Local library folders require a connected easyPLAY host server.' };
  if (pathname.startsWith('/api/addons/nuvio/')) throw new Error('Nuvio JS scraper plugins require a paired easyPLAY PC/Docker server (Settings → Connection).');
  if (pathname === '/api/debrid/status') return { ok: true, providers: sanitizeDebridSettings(getSettings().debrid) };
  if (pathname === '/api/debrid/cloud') return { ok: true, items: [], providers: sanitizeDebridSettings(getSettings().debrid) };
  if (pathname === '/api/debrid/match') return { ok: true, items: [] };
  if (pathname === '/api/debrid/test' && m === 'POST') return { ok: false, provider: String(b.provider ?? 'realdebrid'), error: 'Testing Debrid credentials requires a connected easyPLAY host server (Settings → Connection).' };
  if (pathname === '/api/debrid/unrestrict' && m === 'POST') throw new Error('Debrid link unrestriction requires a connected easyPLAY host server (Settings → Connection).');
  if (pathname === '/api/perf') {
    const blocklistSize = nat?.getAdblockDomains ? nat.getAdblockDomains() : (nat ? 80 : 0);
    let heapUsed = 0, rss = 0;
    try {
      const perfMem = (typeof performance !== 'undefined' ? (performance as Performance & { memory?: { usedJSHeapSize?: number; totalJSHeapSize?: number } }).memory : undefined);
      if (perfMem?.usedJSHeapSize) heapUsed = Number((perfMem.usedJSHeapSize / 1048576).toFixed(1));
      if (perfMem?.totalJSHeapSize) rss = Number((perfMem.totalJSHeapSize / 1048576).toFixed(1));
    } catch { /* ignore */ }
    return {
      standalone: true, nativeLoaded: false, nativeOps: [],
      proxy: { hits: 0, misses: 0, hitRate: 0, segCacheBytes: 0, rangeCacheBytes: 0, rangeHits: 0, rangeCoalesced: 0, prewarmHits: 0 },
      prewarmHits: 0, homeCache: { cachedKeys: deps.memTextCacheSize(), compressedBytes: 0 }, epgPrograms: 0,
      iptvChannels: deps.getChannelCount(), watchPartyRooms: 0, watchPartyMembers: 0, localMediaItems: 0,
      blocklistSize, uptimeSec: Math.max(0, Math.floor((Date.now() - SA_STARTED_AT) / 1000)), memoryMB: { rss, heapUsed }
    };
  }
  return SA_UNHANDLED;
}
