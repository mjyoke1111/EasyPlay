import {
  cleanHost, detectStreamType, effectiveMaxQuality, extractIframeUrlsFromHtml, extractMediaUrlsFromHtml, filterStreamUrls,
  formatQualityLabel, hostOf, inferHeightFromTextLoose, interleave4kSites, isChallengeHtml, isTrailerOrPromoLabel, isTrailerOrPromoUrl,
  normalizeVideoHeight, parseHlsMaster, parseStremioStreamList, qualityTierOf, scoreHostSpeedPriority, scoreStreamForProfile
} from '@easyplay/core';
import type { AutoPlayProfile, HostSpeedTelemetry, TitleSourcePref } from '@easyplay/core';
import { iosNativeBridge } from '../tv-native';
import { rewriteCastLoopbackUrl, streamEffectiveHeight, streamHdrTag } from '../ux-helpers';
import {
  IS_TV_CLASSIC, K, SA_UNHANDLED, cleanAddonUrl, fetchExternalText, getSettings, lsDel, lsGet,
  nativeAndroidBridge, proxyBase, readJson, uid, writeJson
} from './store';

const IS_BYO_SOURCES = import.meta.env.VITE_BYO_SOURCES === '1';

export interface HostStatEntry extends HostSpeedTelemetry {
  wins: number;
  fails: number;
  avgMs: number;
  ewmaTtfbMs: number;
  avgHeight: number;
  httpWins: number;
  probeMs: number;
  probeOk?: boolean;
  probeAt: number;
  cooldownUntil: number;
  challengedUntil: number;
  lastSeenAt: number;
}
export interface RaceOutcomeInput {
  host: string;
  outcome: 'win' | 'fail' | 'challenged' | 'timeout' | string;
  ms?: number;
  height?: number;
  via?: string;
  directPlay?: boolean;
}
export interface HostProbeInput {
  ok?: boolean;
  ms?: number;
  status?: number;
  challenged?: boolean;
}
interface SaCastDevice { id: string; kind: 'chromecast' | 'dlna'; name: string; host: string; controlUrl?: string; }

const HOST_PROBE_RECHECK_MS = 10 * 60_000;
const HOST_PROBE_NEG_TTL_MS = 30 * 60_000;
const pendingNativeRaces = new Map<string, { resolve: (v: unknown) => void }>();
const pendingHostProbes = new Map<string, (v: { ok?: boolean; results?: Record<string, HostProbeInput> }) => void>();
const lastProbeScheduledAt = new Map<string, number>();
let probeInflight = false;
const pendingStandaloneCancels = new Map<string, () => void>();
const raceCache = new Map<string, { at: number; result: Record<string, unknown>; had4kSites: boolean }>();
const warmPromises = new Map<string, Promise<unknown>>();
let warmRaceId = '';
let currentProgress: Record<string, unknown> = { active: false };

type SortableRaceCand = {
  url: string;
  label?: string;
  host?: string;
  qualityLabel?: string;
  qualityHeight?: number;
  ttfbMs?: number;
  meta?: Record<string, unknown>;
};

function effectiveTierOf(item: SortableRaceCand, maxResCap: number, avoidDv: boolean): number {
  let h = streamEffectiveHeight(item);
  if (maxResCap > 0 && h > maxResCap) h = maxResCap;
  let tier = qualityTierOf(h);
  if (avoidDv && streamHdrTag(item) === 'DV') tier -= 2;
  return tier;
}

function compareCandidatesByTier(
  a: SortableRaceCand,
  b: SortableRaceCand,
  profile: AutoPlayProfile | undefined,
  maxQ: number
): number {
  const profileActive = Boolean(profile && profile.enabled !== false);
  const maxResCap = profileActive && profile ? effectiveMaxQuality(profile.maxResolution, maxQ) : maxQ;
  const avoidDv = Boolean(profileActive && profile && profile.avoidDolbyVision);
  const overA = maxResCap > 0 && streamEffectiveHeight(a) > maxResCap ? 1 : 0;
  const overB = maxResCap > 0 && streamEffectiveHeight(b) > maxResCap ? 1 : 0;
  if (overA !== overB) return overA - overB;
  const tDiff = effectiveTierOf(b, maxResCap, avoidDv) - effectiveTierOf(a, maxResCap, avoidDv);
  if (tDiff) return tDiff;
  if (profileActive && profile) {
    const scoreProfile = maxResCap > 0 && profile.maxResolution !== maxResCap
      ? { ...profile, maxResolution: maxResCap as AutoPlayProfile['maxResolution'] }
      : profile;
    const sa = scoreStreamForProfile({ url: a.url, label: a.label || a.host || '', quality: a.qualityLabel, qualityHeight: streamEffectiveHeight(a), source: a.host, meta: a.meta }, scoreProfile);
    const sb = scoreStreamForProfile({ url: b.url, label: b.label || b.host || '', quality: b.qualityLabel, qualityHeight: streamEffectiveHeight(b), source: b.host, meta: b.meta }, scoreProfile);
    if (sb !== sa) return sb - sa;
  }
  return (a.ttfbMs ?? 99999) - (b.ttfbMs ?? 99999);
}

function winnerHeightOf(res: Record<string, unknown>): number {
  const winner = res.winner as SortableRaceCand | undefined;
  return winner ? streamEffectiveHeight(winner) : 0;
}

const pendingCastScans = new Map<string, (devices: SaCastDevice[]) => void>();
const pendingCasts = new Map<string, (res: { ok: boolean; error?: string }) => void>();

function ensureNativeCastGlobals(): void {
  if (typeof window === 'undefined') return;
  const w = window as unknown as { __epCastScanDone?: (id: string, devices: unknown) => void; __epCastDone?: (id: string, res: unknown) => void };
  if (!w.__epCastScanDone) {
    w.__epCastScanDone = (id, devices) => {
      const r = pendingCastScans.get(id);
      if (r) { pendingCastScans.delete(id); r(Array.isArray(devices) ? devices as SaCastDevice[] : []); }
    };
  }
  if (!w.__epCastDone) {
    w.__epCastDone = (id, res) => {
      const r = pendingCasts.get(id);
      if (r) {
        pendingCasts.delete(id);
        const out = (res && typeof res === 'object') ? res as { ok?: boolean; error?: string } : {};
        r({ ok: Boolean(out.ok), error: out.error ? String(out.error) : undefined });
      }
    };
  }
}

async function nativeCastDevices(): Promise<SaCastDevice[]> {
  if (IS_TV_CLASSIC) return [];
  const nat = nativeAndroidBridge();
  if (!nat?.castScan) return [];
  ensureNativeCastGlobals();
  const reqId = 'cs-' + Math.random().toString(36).slice(2, 10);
  return new Promise<SaCastDevice[]>((resolve) => {
    const timer = window.setTimeout(() => { pendingCastScans.delete(reqId); resolve([]); }, 9000);
    pendingCastScans.set(reqId, (devices) => { window.clearTimeout(timer); resolve(devices); });
    try { nat.castScan?.(reqId); } catch { window.clearTimeout(timer); pendingCastScans.delete(reqId); resolve([]); }
  });
}

async function nativeCastPlay(device: SaCastDevice, url: string, title: string, type: string): Promise<{ ok: boolean; error?: string }> {
  if (IS_TV_CLASSIC) return { ok: false, error: 'Casting is not available on this TV build' };
  const nat = nativeAndroidBridge();
  if (!nat?.castTo) return { ok: false, error: 'Casting requires the easyPLAY Android app, Desktop app, or a paired host server.' };
  let targetUrl = url;
  if (/^http:\/\/(?:127\.0\.0\.1|localhost):\d+/i.test(targetUrl)) {
    let lan = '';
    try { lan = nat.getCastProxyBase?.() ?? ''; } catch { lan = ''; }
    if (!lan) return { ok: false, error: 'Could not expose the local stream proxy on your Wi-Fi network' };
    targetUrl = rewriteCastLoopbackUrl(targetUrl, lan);
  }
  ensureNativeCastGlobals();
  const reqId = 'cast-' + Math.random().toString(36).slice(2, 10);
  return new Promise<{ ok: boolean; error?: string }>((resolve) => {
    const timer = window.setTimeout(() => { pendingCasts.delete(reqId); resolve({ ok: false, error: 'Cast timed out' }); }, 25_000);
    pendingCasts.set(reqId, (res) => { window.clearTimeout(timer); resolve(res); });
    try {
      nat.castTo?.(reqId, JSON.stringify({
        device: { id: device.id, kind: device.kind, name: device.name, host: device.host || '', controlUrl: device.controlUrl || '' },
        url: targetUrl, title, type
      }));
    } catch (e) {
      window.clearTimeout(timer); pendingCasts.delete(reqId);
      resolve({ ok: false, error: String((e as Error)?.message || e) });
    }
  });
}

function normalizeStatEntry(raw: Partial<HostStatEntry> | undefined, now: number): HostStatEntry {
  const avgMs = Math.max(0, Math.round(Number(raw?.avgMs || 0)));
  const ewmaTtfbMs = Math.max(0, Math.round(Number(raw?.ewmaTtfbMs || avgMs || 0)));
  const probeAtRaw = Math.max(0, Number(raw?.probeAt || 0));
  const rawProbeOk = raw?.probeOk;
  const negExpired = rawProbeOk === false && probeAtRaw > 0 && now - probeAtRaw >= HOST_PROBE_NEG_TTL_MS;
  const maxSeenHeight = Math.max(0, Math.round(Number(raw?.maxSeenHeight || 0)));
  return {
    wins: Math.max(0, Math.floor(Number(raw?.wins || 0))),
    fails: Math.max(0, Math.floor(Number(raw?.fails || 0))),
    avgMs,
    ewmaTtfbMs,
    avgHeight: Math.max(0, Math.round(Number(raw?.avgHeight || 0))),
    ...(maxSeenHeight > 0 ? { maxSeenHeight } : {}),
    httpWins: Math.max(0, Math.floor(Number(raw?.httpWins || 0))),
    probeMs: negExpired ? 0 : Math.max(0, Math.round(Number(raw?.probeMs || 0))),
    ...(negExpired || typeof rawProbeOk !== 'boolean' ? {} : { probeOk: rawProbeOk }),
    probeAt: negExpired ? 0 : probeAtRaw,
    cooldownUntil: Number(raw?.cooldownUntil || 0) > now ? Number(raw?.cooldownUntil || 0) : 0,
    challengedUntil: Number(raw?.challengedUntil || 0) > now ? Number(raw?.challengedUntil || 0) : 0,
    lastSeenAt: Math.max(0, Number(raw?.lastSeenAt || 0)),
    ...(raw?.directPlay === true ? { directPlay: true } : {})
  };
}

let memoRaceRaw = '';
let memoRaceParsed: Record<string, Partial<HostStatEntry>> = {};
export function getRaceStats(now = Date.now()): Record<string, HostStatEntry> {
  const raw = lsGet(K.raceStats);
  if (raw !== memoRaceRaw) {
    memoRaceRaw = raw;
    try {
      const parsed = raw ? JSON.parse(raw) as Record<string, Partial<HostStatEntry>> : {};
      memoRaceParsed = parsed && typeof parsed === 'object' ? parsed : {};
    } catch { memoRaceParsed = {}; }
  }
  const out: Record<string, HostStatEntry> = {};
  for (const [k, v] of Object.entries(memoRaceParsed)) {
    const clean = cleanHost(k);
    if (!clean) continue;
    out[clean] = normalizeStatEntry(v, now);
  }
  return out;
}

export function applyRaceOutcome(
  stats: Record<string, HostStatEntry>,
  input: RaceOutcomeInput,
  now = Date.now()
): Record<string, HostStatEntry> {
  const clean = cleanHost(input.host);
  if (!clean) return stats;
  const cur = stats[clean] ? { ...stats[clean] } : normalizeStatEntry(undefined, now);
  const ms = Math.max(0, Math.round(Number(input.ms || 0)));
  const height = Math.max(0, Math.round(Number(input.height || 0)));
  cur.lastSeenAt = now;
  if (input.directPlay) cur.directPlay = true;
  if (input.outcome === 'win') {
    cur.wins += 1;
    if (ms > 0) {
      cur.avgMs = cur.avgMs > 0 ? Math.round((cur.avgMs + ms) / 2) : ms;
      cur.ewmaTtfbMs = cur.ewmaTtfbMs > 0 ? Math.round(cur.ewmaTtfbMs * 0.65 + ms * 0.35) : ms;
    }
    if (height > 0) {
      cur.avgHeight = cur.avgHeight > 0 ? Math.round((cur.avgHeight + height) / 2) : height;
      if (height > (cur.maxSeenHeight ?? 0)) cur.maxSeenHeight = height;
    }
    if (input.via === 'http') cur.httpWins += 1;
    cur.cooldownUntil = 0;
    cur.challengedUntil = 0;
    cur.probeOk = true;
    cur.probeAt = now;
    if (ms > 0 && cur.probeMs <= 0) cur.probeMs = Math.min(ms, 4000);
  } else if (input.outcome === 'challenged') {
    cur.fails += 1;
    cur.challengedUntil = now + 20 * 60_000;
    cur.cooldownUntil = now + 20 * 60_000;
    cur.probeOk = false;
    cur.probeAt = now;
  } else {
    cur.fails += 1;
    if (cur.fails - Math.floor(cur.wins / 2) >= 2) {
      cur.cooldownUntil = now + 10 * 60_000;
    }
  }
  stats[clean] = cur;
  return stats;
}

export function applyHostProbeResults(
  stats: Record<string, HostStatEntry>,
  results: Record<string, HostProbeInput>,
  now = Date.now()
): Record<string, HostStatEntry> {
  for (const [host, r] of Object.entries(results)) {
    const clean = cleanHost(host);
    if (!clean || !r || typeof r !== 'object') continue;
    const cur = stats[clean] ? { ...stats[clean] } : normalizeStatEntry(undefined, now);
    const ms = Math.max(1, Math.round(Number(r.ms || 0)));
    cur.probeAt = now;
    cur.probeMs = ms;
    if (r.challenged) {
      // Bare-HTTP probe 403/503 responses can be false-positive TLS/bot blocks; reserve 20-min ban for real browser challenges.
      cur.probeOk = false;
    } else if (r.ok) {
      cur.probeOk = true;
      if (cur.challengedUntil <= now) cur.challengedUntil = 0;
    } else {
      cur.probeOk = false;
    }
    stats[clean] = cur;
  }
  return stats;
}

function recordRaceStat(host: string, ok: boolean, ttfbMs = 0, height = 0, via?: string): void {
  if (!host) return;
  const stats = getRaceStats();
  applyRaceOutcome(stats, { host, outcome: ok ? 'win' : 'fail', ms: ttfbMs, height, via });
  writeJson(K.raceStats, stats);
}

export function rankStandaloneSites<T extends { url: string; host: string; search?: boolean; has4k?: boolean; maxHeight?: number; stable?: boolean; directExtract?: boolean; feedScore?: number; avgMs?: number; catalogCoverage?: number; dead?: boolean }>(
  sites: T[],
  stats: Record<string, HostStatEntry>,
  prefHost = '',
  now = Date.now(),
  maxQuality = 0
): Array<T & { httpFast?: boolean; has4k: boolean }> {
  const pref = prefHost ? cleanHost(prefHost) : '';
  const allow4k = maxQuality === 0 || maxQuality >= 2160;
  const resolveSite4k = (s: T, st: HostStatEntry | undefined): boolean => {
    const hasMeasuredMaxH = typeof s.maxHeight === 'number' && s.maxHeight > 0;
    const seenH = st ? (st.maxSeenHeight || st.avgHeight || 0) : 0;
    if (hasMeasuredMaxH) return s.maxHeight! >= 2100 || Boolean(s.has4k && s.maxHeight! >= 1600);
    if (st && st.wins >= 2 && seenH > 0 && seenH < 1600) return false;
    return Boolean(s.has4k || seenH >= 2100);
  };
  let healthy4kExists = false;
  if (allow4k) {
    for (let i = 0; i < sites.length; i++) {
      const s = sites[i];
      const clean = cleanHost(s.host || s.url);
      const st = clean ? stats[clean] : undefined;
      const is4k = resolveSite4k(s, st);
      if (!is4k || s.dead) continue;
      if (st && st.challengedUntil > now) continue;
      if (st && st.probeOk === false && st.probeAt > 0 && now - st.probeAt < HOST_PROBE_NEG_TTL_MS) continue;
      healthy4kExists = true;
      break;
    }
  }
  const scored: Array<{ site: T; idx: number; score: number; httpFast: boolean; is4k: boolean; healthy4k: boolean }> = [];
  for (let i = 0; i < sites.length; i++) {
    const s = sites[i];
    const clean = cleanHost(s.host || s.url);
    const st = clean ? stats[clean] : undefined;
    const baseScore = scoreHostSpeedPriority(
      st,
      {
        stable: s.stable,
        has4k: s.has4k,
        maxHeight: s.maxHeight,
        directExtract: s.directExtract,
        feedScore: s.feedScore,
        avgMs: s.avgMs,
        catalogCoverage: s.catalogCoverage,
        dead: s.dead
      },
      now
    );
    const is4k = resolveSite4k(s, st);
    const healthy4k = is4k && baseScore > -2000;
    const stickyBonus = pref && clean === pref && baseScore > -2000
      ? (allow4k && healthy4kExists && !is4k ? 150 : 100_000)
      : 0;
    scored.push({
      site: s,
      idx: i,
      score: stickyBonus + baseScore,
      httpFast: Boolean(st && (st.httpWins > 0 || st.directPlay)),
      is4k,
      healthy4k
    });
  }
  scored.sort((a, b) => (b.score - a.score) || (a.idx - b.idx));

  const ordered = allow4k && scored.length > 1
    ? interleave4kSites(scored, { is4k: (x) => x.healthy4k, maxPromoted: 4 })
    : scored;

  return ordered.map((entry) => ({
    ...entry.site,
    has4k: entry.is4k,
    ...(entry.httpFast ? { httpFast: true } : {})
  }));
}

const isCorsRestrictedBrowserOrigin = (): boolean => {
  if (IS_TV_CLASSIC || proxyBase()) return false;
  if (typeof window === 'undefined') return false;
  const proto = window.location?.protocol || '';
  return proto === 'http:' || proto === 'https:';
};

export async function probeStandaloneHosts(
  sites: Array<{ url?: string; host?: string }>,
  force = false
): Promise<{ ok: boolean; probed: number; results: Record<string, HostProbeInput> }> {
  const now = Date.now();
  const stats = getRaceStats(now);
  const recheckMs = force ? 30_000 : HOST_PROBE_RECHECK_MS;
  const targets: Array<{ url: string; host: string }> = [];
  const seen = new Set<string>();
  for (let i = 0; i < sites.length && targets.length < 24; i++) {
    const rawUrl = String(sites[i]?.url ?? '').trim();
    const rawHost = String(sites[i]?.host ?? '').trim() || rawUrl;
    const clean = cleanHost(rawHost);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    const st = stats[clean];
    const lastAt = Math.max(st?.probeAt ?? 0, lastProbeScheduledAt.get(clean) ?? 0);
    if (!force && lastAt > 0 && now - lastAt < recheckMs) continue;
    const url = /^https?:\/\//i.test(rawUrl) ? rawUrl : `https://${clean}/`;
    targets.push({ url, host: clean });
    lastProbeScheduledAt.set(clean, now);
  }
  if (!targets.length) return { ok: true, probed: 0, results: {} };

  const nat = IS_TV_CLASSIC ? null : nativeAndroidBridge();
  if (nat?.probeHosts) {
    if (typeof window !== 'undefined') {
      const w = window as unknown as { __epHostProbeDone?: (id: string, res: unknown) => void };
      if (!w.__epHostProbeDone) {
        w.__epHostProbeDone = (id, res) => {
          const resolver = pendingHostProbes.get(id);
          if (resolver) {
            pendingHostProbes.delete(id);
            resolver((res && typeof res === 'object' ? res : { ok: false, results: {} }) as { ok?: boolean; results?: Record<string, HostProbeInput> });
          }
        };
      }
    }
    const reqId = uid('hp');
    const nativeRes = await new Promise<{ ok?: boolean; results?: Record<string, HostProbeInput> }>((resolve) => {
      const timer = setTimeout(() => {
        if (pendingHostProbes.delete(reqId)) resolve({ ok: false, results: {} });
      }, 4_500);
      pendingHostProbes.set(reqId, (val) => {
        clearTimeout(timer);
        resolve(val);
      });
      try {
        nat.probeHosts!(reqId, JSON.stringify(targets));
      } catch {
        clearTimeout(timer);
        pendingHostProbes.delete(reqId);
        resolve({ ok: false, results: {} });
      }
    });
    const results = nativeRes.results && typeof nativeRes.results === 'object' ? nativeRes.results : {};
    if (Object.keys(results).length > 0) {
      const next = applyHostProbeResults(getRaceStats(), results, Date.now());
      writeJson(K.raceStats, next);
    }
    return { ok: true, probed: Object.keys(results).length, results };
  }

  if (isCorsRestrictedBrowserOrigin()) return { ok: true, probed: 0, results: {} };

  const batchStart = Date.now();
  const results: Record<string, HostProbeInput> = {};
  let anyOk = false;
  await new Promise<void>((resolve) => {
    let pending = targets.length;
    for (let i = 0; i < targets.length; i++) {
      const t = targets[i];
      const tStart = Date.now();
      void fetchExternalText(t.url, { timeoutMs: 2500, force: true }).then((txt) => {
        const ms = Math.max(1, Date.now() - tStart);
        if (txt) {
          const challenged = isChallengeHtml(txt);
          if (!challenged) anyOk = true;
          results[t.host] = { ok: !challenged, ms, status: challenged ? 403 : 200, challenged };
        } else {
          results[t.host] = { ok: false, ms, status: 0, challenged: false };
        }
      }, () => {
        results[t.host] = { ok: false, ms: Math.max(1, Date.now() - tStart), status: 0, challenged: false };
      }).then(() => {
        pending -= 1;
        if (pending <= 0) resolve();
      });
    }
  });
  const totalElapsed = Date.now() - batchStart;
  // Plain browser WebViews hit CORS on third-party mirrors in <150ms; avoid marking reachable servers dead
  if (anyOk || totalElapsed >= 150) {
    const next = applyHostProbeResults(getRaceStats(), results, Date.now());
    writeJson(K.raceStats, next);
  }
  return { ok: true, probed: targets.length, results };
}

export function maybeScheduleBackgroundProbe(sites: Array<{ url?: string; host?: string; search?: boolean; enabled?: boolean }>): void {
  if (probeInflight || IS_TV_CLASSIC || typeof fetch !== 'function') return;
  if (!nativeAndroidBridge()?.probeHosts && isCorsRestrictedBrowserOrigin()) return;
  const candidates: Array<{ url: string; host: string }> = [];
  for (let i = 0; i < sites.length && candidates.length < 12; i++) {
    const s = sites[i];
    if (!s || s.enabled === false || s.search || !s.url) continue;
    candidates.push({ url: s.url, host: s.host || hostOf(s.url, '') });
  }
  if (!candidates.length) return;
  probeInflight = true;
  void probeStandaloneHosts(candidates, false).then(
    () => { probeInflight = false; },
    () => { probeInflight = false; }
  );
}

const isLoopbackStandaloneUrl = (rawUrl: string): boolean => {
  try {
    const h = new URL(rawUrl).hostname.toLowerCase();
    return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]' || h.startsWith('127.');
  } catch {
    return false;
  }
};

const computeMinVodSecStandalone = (mediaType: 'movie' | 'series', expectedRuntimeMin = 0): number => {
  if (Number.isFinite(expectedRuntimeMin) && expectedRuntimeMin > 0) {
    return Math.max(240, Math.min(1500, Math.round(expectedRuntimeMin * 60 * 0.45)));
  }
  return mediaType === 'movie' ? 1500 : 360;
};

const parseHlsMasterStandalone = (
  text: string,
  baseUrl: string,
  cap = 0
): { isMaster: boolean; isVod: boolean; totalDurationSec: number; maxHeight: number; bestVariantUrl: string } => {
  let isMaster = false;
  let isVod = false;
  let totalDurationSec = 0;
  let maxHeight = 0;
  let maxBw = 0;
  let bestVariantUrl = '';
  let pending: { h: number; bw: number } | null = null;
  const lines = text.replace(/^\uFEFF/, '').split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    if (line[0] === '#') {
      if (/^#ext-x-stream-inf(?::|$)/i.test(line)) {
        isMaster = true;
        const attrs = line.slice(18);
        const rm = /RESOLUTION\s*=\s*"?(\d+)\s*[xX]\s*(\d+)/i.exec(attrs);
        const bm = /(?:^|,)\s*BANDWIDTH\s*=\s*(\d+)/i.exec(attrs);
        const am = /AVERAGE-BANDWIDTH\s*=\s*(\d+)/i.exec(attrs);
        const cm = /CODECS\s*=\s*"([^"]+)"/i.exec(attrs);
        const bw = Math.max(bm ? Number(bm[1]) || 0 : 0, am ? Number(am[1]) || 0 : 0);
        const modern = Boolean(cm && /hev1|hvc1|av01|vp09/i.test(cm[1]));
        let h = 0;
        if (rm) {
          h = normalizeVideoHeight(Number(rm[1]) || 0, Number(rm[2]) || 0);
        } else if (bw > 0) {
          h = bw >= (modern ? 5_500_000 : 9_000_000) ? 2160 : bw >= (modern ? 3_800_000 : 6_000_000) ? 1440 : bw >= 2_500_000 ? 1080 : bw >= 1_000_000 ? 720 : 480;
        }
        pending = { h, bw };
      } else if (/^#ext-x-endlist\b/i.test(line) || /^#ext-x-playlist-type:\s*vod\b/i.test(line)) {
        isVod = true;
      } else if (/^#extinf:/i.test(line)) {
        const dm = /^#extinf:\s*([0-9]+(?:\.[0-9]+)?)/i.exec(line);
        if (dm) {
          const d = Number(dm[1]);
          if (Number.isFinite(d) && d > 0) totalDurationSec += d;
        }
      }
      continue;
    }
    if (pending) {
      let resolved = line;
      try { resolved = new URL(line, baseUrl).toString(); } catch {}
      if ((!cap || pending.h <= cap) && (pending.h > maxHeight || (pending.h === maxHeight && pending.bw > maxBw) || !bestVariantUrl)) {
        maxHeight = pending.h;
        maxBw = pending.bw;
        bestVariantUrl = resolved;
      }
      pending = null;
    }
  }
  return { isMaster, isVod, totalDurationSec, maxHeight, bestVariantUrl };
};

const scanStandaloneHtml = (html: string, baseUrl: string): string[] => filterStreamUrls(extractMediaUrlsFromHtml(html, baseUrl), false);

async function queryStandaloneStreamAddons(
  payload: Record<string, unknown>,
  t0: number,
  onProgressBatch?: (items: Array<Record<string, unknown>>) => void
) {
  const settingsAddons = Array.isArray(getSettings().streamAddons) ? (getSettings().streamAddons as string[]) : [];
  const reqAddons = Array.isArray(payload.streamAddons) ? (payload.streamAddons as string[]) : settingsAddons;
  const unique = [...new Set(reqAddons.map(cleanAddonUrl).filter((u) => /^https?:\/\//i.test(u)))].slice(0, 24);
  const imdb = String(payload.imdb ?? ''), tmdb = String(payload.tmdb ?? '');
  const baseId = imdb.startsWith('tt') ? imdb : tmdb ? `tmdb:${tmdb}` : '';
  if (!unique.length || !baseId) return [];
  const season = Number(payload.season ?? 0), episode = Number(payload.episode ?? 0);
  const mediaType = payload.mediaType === 'series' || (season > 0 && episode > 0) ? 'series' : 'movie';
  const id = mediaType === 'series' && season > 0 && episode > 0 ? `${baseId}:${season}:${episode}` : baseId;
  const titleHint = typeof payload.title === 'string' ? payload.title : undefined;
  const minSampleBytes = mediaType === 'series' ? 15 * 1024 * 1024 : 80 * 1024 * 1024;
  const maxQuality = Number(payload.maxQuality ?? getSettings().maxQuality ?? 0) || 0;
  const enumerate = Boolean(payload.enumerate);
  const profile: AutoPlayProfile | undefined = payload.autoPlayProfile && typeof payload.autoPlayProfile === 'object'
    ? (payload.autoPlayProfile as AutoPlayProfile) : (getSettings().autoPlayProfile as AutoPlayProfile | undefined);
  const maxCap = enumerate ? Math.max(8, Math.min(30, Number(payload.maxResults ?? 16) || 16)) : 8;
  const seen = new Set<string>();
  type SaAddonCand = {
    url: string;
    type: ReturnType<typeof detectStreamType>;
    headers?: Record<string, string>;
    subtitles?: Array<{ url: string; lang?: string; label?: string }>;
    host: string;
    siteUrl: string;
    pageUrl: string;
    qualityHeight: number;
    qualityLabel: string;
    ttfbMs: number;
    via: 'addon';
    label?: string;
    meta?: Record<string, unknown>;
  };
  const out: SaAddonCand[] = [];
  const rankOut = (): SaAddonCand[] => {
    if (out.length > 1) {
      return [...out]
        .sort((a, b) => compareCandidatesByTier(a, b, profile, maxQuality))
        .slice(0, maxCap);
    }
    return [...out].slice(0, maxCap);
  };

  return new Promise<SaAddonCand[]>((resolve) => {
    let remaining = unique.length;
    let settled = false;
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      if (graceTimer) clearTimeout(graceTimer);
      resolve(rankOut());
    };
    for (let idx = 0; idx < unique.length; idx++) {
      const root = unique[idx];
      void fetchExternalText(`${root}/stream/${mediaType}/${encodeURIComponent(id)}.json`, {
        ttlMs: 180_000, timeoutMs: 4500, force: Boolean(payload.forceFresh)
      }).then((txt) => {
        if (!txt) return;
        let list: ReturnType<typeof parseStremioStreamList> = [];
        try { list = parseStremioStreamList(JSON.parse(txt), hostOf(root, 'addon'), { titleHint }); } catch { return; }
        let added = false;
        let hitPeak = false;
        for (const it of list) {
          if (seen.has(it.url)) continue;
          if (isTrailerOrPromoUrl(it.url, titleHint) || isTrailerOrPromoLabel(it.label, titleHint)) continue;
          const sz = it.meta?.sizeBytes;
          if (typeof sz === 'number' && Number.isFinite(sz) && sz > 0 && sz < minSampleBytes) continue;
          seen.add(it.url);
          const effH = it.qualityHeight > 0
            ? it.qualityHeight
            : streamEffectiveHeight({ qualityHeight: it.qualityHeight, qualityLabel: it.qualityLabel, label: it.label, url: it.url });
          if (maxQuality > 0 && effH > maxQuality && !enumerate) continue;
          const cand: SaAddonCand = {
            url: it.url, type: it.type, headers: it.headers, subtitles: it.subtitles, host: it.addonHost,
            siteUrl: it.url, pageUrl: it.url, qualityHeight: effH,
            qualityLabel: it.qualityLabel && it.qualityLabel !== 'Auto' ? it.qualityLabel : formatQualityLabel(effH),
            ttfbMs: Math.max(1, Date.now() - t0), via: 'addon',
            ...(it.label ? { label: it.label } : {}), ...(it.meta ? { meta: it.meta as Record<string, unknown> } : {})
          };
          out.push(cand);
          added = true;
          if (effH >= 2160 || (maxQuality > 0 && effH >= maxQuality)) hitPeak = true;
        }
        if (added) {
          if (onProgressBatch) onProgressBatch(rankOut());
          if (!enumerate && unique.length > 1) {
            if (hitPeak) finish();
            else if (!graceTimer) graceTimer = setTimeout(finish, 1200);
          }
        }
      }).catch(() => undefined).finally(() => {
        remaining -= 1;
        if (remaining <= 0) finish();
      });
    }
  });
}

export function warmStandaloneAddons(type: 'movie' | 'series', id: string, season?: number, episode?: number): void {
  const settingsAddons = Array.isArray(getSettings().streamAddons) ? (getSettings().streamAddons as string[]) : [];
  const unique = [...new Set(settingsAddons.map(cleanAddonUrl).filter((u) => /^https?:\/\//i.test(u)))].slice(0, 6);
  const baseId = id.startsWith('tt') ? id : id.startsWith('tmdb:') ? id : '';
  if (!unique.length || !baseId) return;
  const s = Number(season ?? 0), e = Number(episode ?? 0);
  const fullId = type === 'series' && s > 0 && e > 0 ? `${baseId}:${s}:${e}` : baseId;
  for (let i = 0; i < unique.length; i++) {
    void fetchExternalText(`${unique[i]}/stream/${type}/${encodeURIComponent(fullId)}.json`, {
      ttlMs: 180_000, timeoutMs: 4500, priority: 'low'
    }).catch(() => undefined);
  }
}

async function tier1HttpExtract(url: string): Promise<{ streams: Array<{ url: string; type: ReturnType<typeof detectStreamType> }>; referer: string }> {
  const origin = (() => { try { return new URL(url).origin + '/'; } catch { return url; } })();
  const html = await fetchExternalText(url, { timeoutMs: 3000, force: true });
  if (!html || isChallengeHtml(html)) return { streams: [], referer: origin };
  const direct = scanStandaloneHtml(html, url);
  if (direct.length) return { streams: direct.map((u) => ({ url: u, type: detectStreamType(u) })), referer: origin };
  const visited = new Set<string>([url]);
  const initialFrames = extractIframeUrlsFromHtml(html, url, { adblock: true, limit: 3 }).filter((u) => !visited.has(u));
  if (!initialFrames.length) return { streams: [], referer: origin };

  const hit = await new Promise<{ streams: Array<{ url: string; type: ReturnType<typeof detectStreamType> }>; referer: string } | null>((resolve) => {
    let active = 0, done = false, total = 0;
    const finish = (val: { streams: Array<{ url: string; type: ReturnType<typeof detectStreamType> }>; referer: string } | null): void => {
      if (!done) { done = true; resolve(val); }
    };
    const launch = (fUrl: string, ref: string, depth: number): void => {
      if (done || total >= 6 || visited.has(fUrl)) return;
      visited.add(fUrl); total += 1; active += 1;
      void (async () => {
        try {
          const fHtml = await fetchExternalText(fUrl, { timeoutMs: depth === 1 ? 2000 : 1400, force: true, ref });
          if (!fHtml || done || isChallengeHtml(fHtml)) return;
          const fRef = (() => { try { return new URL(fUrl).origin + '/'; } catch { return ref; } })();
          const list = scanStandaloneHtml(fHtml, fUrl);
          if (list.length) { finish({ streams: list.map((u) => ({ url: u, type: detectStreamType(u) })), referer: fRef }); return; }
          if (depth < 2 && !done) for (const n of extractIframeUrlsFromHtml(fHtml, fUrl, { adblock: true, limit: 2 })) launch(n, fRef, depth + 1);
        } catch { /* ignore */ } finally {
          active -= 1;
          if (active <= 0) finish(null);
        }
      })();
    };
    for (const fUrl of initialFrames) launch(fUrl, origin, 1);
    if (active === 0) finish(null);
  });
  return hit ?? { streams: [], referer: origin };
}

function cancelPendingNativeRace(id: string): void {
  if (!id) return;
  if (!IS_TV_CLASSIC) nativeAndroidBridge()?.cancelRace?.(id);
  const stopHttp = pendingStandaloneCancels.get(id);
  if (stopHttp) { pendingStandaloneCancels.delete(id); stopHttp(); }
  const entry = pendingNativeRaces.get(id);
  if (entry) {
    pendingNativeRaces.delete(id);
    entry.resolve({ ok: false, canceled: true, raceId: id, backups: [], tried: 0, elapsedMs: 0, error: 'Canceled' });
  }
}

function prepareStandaloneRace(payload: Record<string, unknown>) {
  const raceProfile: AutoPlayProfile | undefined = payload.autoPlayProfile && typeof payload.autoPlayProfile === 'object'
    ? (payload.autoPlayProfile as AutoPlayProfile)
    : (getSettings().autoPlayProfile as AutoPlayProfile | undefined);
  const maxQuality = effectiveMaxQuality(raceProfile?.enabled === false ? 0 : raceProfile?.maxResolution, Number(payload.maxQuality ?? getSettings().maxQuality));
  const sites = Array.isArray(payload.sites) ? (payload.sites as Array<{ url: string; host: string; search?: boolean; query?: string; has4k?: boolean; maxHeight?: number; dead?: boolean }>) : [];
  const t0 = Date.now();
  const stats = getRaceStats(t0);
  const manualFirst = Boolean(payload.manualFirst && !payload.enumerate && sites.length > 0);
  const manualChosen = manualFirst ? sites[0] : undefined;
  const prefHost = manualFirst ? String(manualChosen?.host ?? '') : (!payload.skipSticky ? String(payload.preferredHost ?? '') : '');
  const ordered = manualFirst
    ? [
        ...rankStandaloneSites([sites[0]], stats, '', t0, maxQuality),
        ...rankStandaloneSites(sites.slice(1), stats, '', t0, maxQuality)
      ]
    : rankStandaloneSites(sites, stats, prefHost, t0, maxQuality);
  const couldBeat = (s: typeof ordered[number], height: number): boolean => {
    if (s.dead || height >= 2160 || (maxQuality > 0 && height >= maxQuality)) return false;
    const st = stats[cleanHost(s.host || s.url)];
    if (st && (st.challengedUntil > t0 || (st.probeOk === false && st.probeAt > 0 && t0 - st.probeAt < HOST_PROBE_NEG_TTL_MS))) return false;
    if (s.maxHeight && s.maxHeight > 0) {
      const cappedPeak = maxQuality > 0 ? Math.min(s.maxHeight, maxQuality) : s.maxHeight;
      return cappedPeak > height;
    }
    const peak = Math.max(st?.avgHeight || 0, st?.maxSeenHeight || 0);
    const cappedPeakSeen = maxQuality > 0 && peak > maxQuality ? maxQuality : peak;
    if (peak > 0 && cappedPeakSeen > height) return true;
    if (s.has4k && (!maxQuality || maxQuality > height)) return true;
    if (height >= 1080) return false;
    return !peak || (st?.wins ?? 0) < 2;
  };
  const siteCouldBeatHeight = (height: number) => ordered.some((s) => couldBeat(s, height));
  const has4kSiteContender = siteCouldBeatHeight(1080);
  const cacheKey = String(payload.cacheKey ?? '');
  const hit = cacheKey && !payload.forceFresh && !payload.enumerate ? raceCache.get(cacheKey) : undefined;
  const cachedWinner = hit?.result?.winner as { host?: string; siteUrl?: string; url?: string } | undefined;
  const manualCacheMatch = (() => {
    if (!manualFirst || !manualChosen || !cachedWinner) return true;
    if (cachedWinner.siteUrl === manualChosen.url || cachedWinner.url === manualChosen.url) return true;
    const ch = cleanHost(cachedWinner.host || '');
    const mh = cleanHost(manualChosen.host || manualChosen.url);
    return Boolean(ch && mh && (ch === mh || ch.split('.')[0] === mh.split('.')[0]));
  })();
  const cachedH = hit ? winnerHeightOf(hit.result) : 0;
  const upgrade = Boolean(hit) && !manualFirst && siteCouldBeatHeight(cachedH);
  const cached = hit && t0 - hit.at < 300_000 && manualCacheMatch && !upgrade && (!maxQuality || cachedH <= maxQuality) ? hit.result : null;
  return { cacheKey, cached, t0, maxQuality, raceProfile, stats, ordered, manualFirst, manualChosen, couldBeat, siteCouldBeatHeight, has4kSiteContender };
}

async function runStandaloneRace(payload: Record<string, unknown>, fixedRaceId?: string, prepared = prepareStandaloneRace(payload)): Promise<Record<string, unknown>> {
  const { cacheKey, cached, t0, maxQuality, raceProfile, stats, ordered, manualFirst, manualChosen, couldBeat, siteCouldBeatHeight, has4kSiteContender } = prepared;
  const enumerate = Boolean(payload.enumerate);
  const maxResults = Math.max(1, Math.min(30, Number(payload.maxResults ?? (enumerate ? 16 : 4)) || (enumerate ? 16 : 4)));
  if (!enumerate && cacheKey && !payload.forceFresh) {
    if (cached) return { ...cached, fromCache: true };
    const inflight = warmPromises.get(cacheKey);
    if (inflight) return (await inflight) as Record<string, unknown>;
    if (warmRaceId && warmRaceId !== fixedRaceId) {
      cancelPendingNativeRace(warmRaceId);
      warmRaceId = '';
    }
  }
  const raceId = fixedRaceId || uid('sa-race');
  const cacheResult = (result: Record<string, unknown>): void => {
    if (enumerate || !cacheKey || !result.ok) return;
    raceCache.delete(cacheKey);
    raceCache.set(cacheKey, { at: Date.now(), result, had4kSites: has4kSiteContender });
    if (raceCache.size > 120) raceCache.delete(raceCache.keys().next().value!);
  };

  const addonP = queryStandaloneStreamAddons({ ...payload, maxQuality }, t0, (batch) => {
    if (!enumerate) return;
    const top = batch[0];
    currentProgress = {
      active: true, raceId, cacheKey, tried: batch.length, total: Math.max(ordered.length, batch.length),
      elapsedMs: Date.now() - t0, streams: batch.slice(0, maxResults),
      ...(top ? { bestQuality: top.qualityLabel || formatQualityLabel(streamEffectiveHeight(top)), bestHost: top.host || '' } : {})
    };
    if (typeof window !== 'undefined') {
      try { window.dispatchEvent(new CustomEvent('easyplay:race', { detail: currentProgress })); } catch { /* ignore */ }
    }
  });
  let addonSettled = false;
  let addonCands: Awaited<ReturnType<typeof queryStandaloneStreamAddons>> = [];
  const trackedAddonP = addonP.then(
    (list) => { addonCands = list; addonSettled = true; return list; },
    () => { addonSettled = true; return []; }
  );
  // Yield one microtask so empty/cached addon queries short-circuit before spawning WebViews
  await Promise.race([trackedAddonP, Promise.resolve()]);
  if (!manualFirst && addonCands.length > 0) {
    const [winner, ...rest] = addonCands;
    const addonHeight = Number(winner.qualityHeight ?? 0) || 0;
    const siteCanImprove = siteCouldBeatHeight(addonHeight);
    if (!ordered.length || (!enumerate && !siteCanImprove)) {
      const out = { ok: true, raceId, winner, backups: rest.slice(0, enumerate ? maxResults : 8), tried: addonCands.length, elapsedMs: Date.now() - t0 };
      cacheResult(out);
      if (!IS_TV_CLASSIC && winner.url) {
        nativeAndroidBridge()?.proxyPrewarm?.(winner.url, JSON.stringify(winner.headers ?? {}));
        iosNativeBridge()?.avPrewarm?.(JSON.stringify({ url: winner.url, headers: winner.headers ?? {} }));
      }
      currentProgress = { active: false };
      return out;
    }
  }
  if (!ordered.length) {
    await trackedAddonP;
    if (addonCands.length > 0) {
      const [winner, ...rest] = addonCands;
      const out = { ok: true, raceId, winner, backups: rest.slice(0, enumerate ? maxResults : 8), tried: addonCands.length, elapsedMs: Date.now() - t0 };
      cacheResult(out);
      currentProgress = { active: false };
      return out;
    }
    const configuredAddons = Array.isArray(payload.streamAddons)
      ? payload.streamAddons.filter(Boolean)
      : (Array.isArray(getSettings().streamAddons) ? (getSettings().streamAddons as string[]).filter(Boolean) : []);
    const byoErr = configuredAddons.length > 0
      ? 'No streams returned from your Stremio / Nuvio addons (request timed out after 7s or returned empty)'
      : 'Add a Stremio / Nuvio stream addon in Settings → Sources, or connect your easyPLAY host PC in Settings → Connection';
    return {
      ok: false,
      raceId: '',
      backups: [],
      tried: configuredAddons.length,
      elapsedMs: Date.now() - t0,
      error: configuredAddons.length > 0 || IS_BYO_SOURCES ? byoErr : 'No sites to race'
    };
  }

  const mergeWithAddons = (res: Record<string, unknown>): Record<string, unknown> => {
    if (!addonCands.length) return res;
    const combined: SortableRaceCand[] = [];
    const seen = new Set<string>();
    const pushItem = (c: unknown): void => {
      if (!c || typeof c !== 'object') return;
      const item = c as SortableRaceCand;
      if (!item.url || seen.has(item.url)) return;
      seen.add(item.url);
      combined.push(item);
    };
    for (let i = 0; i < addonCands.length; i++) pushItem(addonCands[i]);
    if (res.winner) pushItem(res.winner);
    if (Array.isArray(res.backups)) for (let i = 0; i < res.backups.length; i++) pushItem(res.backups[i]);
    if (!combined.length) return res;
    combined.sort((a, b) => compareCandidatesByTier(a, b, raceProfile, maxQuality));
    return {
      ok: true, raceId: String(res.raceId || raceId), winner: combined[0], backups: combined.slice(1, maxResults + 1),
      tried: Math.max(Number(res.tried ?? 0), addonCands.length), elapsedMs: Date.now() - t0
    };
  };

  const nat = IS_TV_CLASSIC ? null : nativeAndroidBridge();
  const tKey = String(payload.titleKey ?? payload.imdb ?? payload.tmdb ?? '');

  const runSiteRace = async (): Promise<Record<string, unknown>> => {
    if (nat?.raceSites) {
      if (typeof window !== 'undefined') {
        const w = window as unknown as { __epNativeRaceDone?: (id: string, result: unknown) => void };
        if (!w.__epNativeRaceDone) {
          w.__epNativeRaceDone = (id, result) => {
            const entry = pendingNativeRaces.get(id);
            if (entry) { pendingNativeRaces.delete(id); entry.resolve(result); }
          };
        }
      }
      currentProgress = { active: true, raceId, cacheKey, tried: 0, total: ordered.length, elapsedMs: 0 };
      const result = await new Promise<Record<string, unknown>>((resolve) => {
        const timer = setTimeout(() => {
          if (pendingNativeRaces.delete(raceId)) {
            nat.cancelRace?.(raceId);
            resolve({ ok: false, raceId, backups: [], tried: ordered.length, elapsedMs: Date.now() - t0, error: 'Source search timed out' });
          }
        }, 20_000);
        pendingNativeRaces.set(raceId, {
          resolve: (val) => {
            clearTimeout(timer);
            resolve((val && typeof val === 'object' ? val : { ok: false, raceId, backups: [], tried: 0, elapsedMs: Date.now() - t0 }) as Record<string, unknown>);
          }
        });
        nat.raceSites!(raceId, JSON.stringify({ ...payload, ...(manualFirst ? { manualFirst: true } : {}), maxQuality, sites: ordered }));
      });
      currentProgress = { active: false };
      if (result.canceled) return result;
      const w = result.winner as { host?: string; qualityHeight?: number; qualityLabel?: string; siteUrl?: string; pageUrl?: string; ttfbMs?: number; via?: string } | undefined;
      const outcomes = Array.isArray(result.hostOutcomes) ? (result.hostOutcomes as RaceOutcomeInput[]) : [];
      if (outcomes.length > 0) {
        const nextStats = getRaceStats();
        for (let i = 0; i < outcomes.length; i++) {
          if (outcomes[i]?.host) applyRaceOutcome(nextStats, outcomes[i]);
        }
        if (result.ok && w?.host) {
          applyRaceOutcome(nextStats, { host: w.host, outcome: 'win', ms: w.ttfbMs ?? 0, height: w.qualityHeight ?? 0, via: w.via });
        }
        writeJson(K.raceStats, nextStats);
      } else if (result.ok && w?.host) {
        recordRaceStat(w.host, true, w.ttfbMs ?? 0, w.qualityHeight ?? 0, w.via);
      }
      if (!enumerate && result.ok && w?.host && tKey) {
        const map = readJson<Record<string, TitleSourcePref>>(K.titleSources, {});
        map[tKey] = { host: w.host, siteUrl: w.siteUrl, pageUrl: w.pageUrl, qualityHeight: w.qualityHeight, qualityLabel: w.qualityLabel, updatedAt: new Date().toISOString() };
        writeJson(K.titleSources, map);
      }
      return result;
    }

    if (isCorsRestrictedBrowserOrigin()) {
      currentProgress = { active: false };
      return {
        ok: false,
        raceId,
        backups: [],
        tried: 0,
        elapsedMs: Date.now() - t0,
        error: IS_BYO_SOURCES
          ? 'No playable streams found from your addons — check Settings → Sources or connect your easyPLAY host PC in Settings → Connection'
          : 'Site stream extraction in a web browser requires an easyPLAY host PC in Settings → Connection'
      };
    }

    const allDirect = ordered.filter((s) => !s.search);
    const directCap = enumerate ? 10 : 8;
    const direct = allDirect.slice(0, directCap);
    if (allDirect.length > directCap) {
      for (let i = directCap; i < allDirect.length; i++) {
        if (allDirect[i].has4k) direct.push(allDirect[i]);
      }
    }
    currentProgress = { active: true, raceId, cacheKey, tried: direct.length, total: ordered.length, elapsedMs: 0, ...(addonCands.length ? { streams: addonCands } : {}) };
    if (direct.length) {
      type HttpCand = { url: string; type: ReturnType<typeof detectStreamType>; headers: Record<string, string>; host: string; siteUrl: string; pageUrl: string; qualityHeight: number; qualityLabel: string; ttfbMs: number; via: 'http' };
      const foundList: HttpCand[] = [];
      const failedHosts: Array<{ host: string; ms: number }> = [];
      let resolvedEarly = false;
      await new Promise<void>((resolve) => {
        const activeIndices = new Set<number>();
        for (let i = 0; i < direct.length; i++) activeIndices.add(i);
        let graceTimer: ReturnType<typeof setTimeout> | undefined;
        const graceState: { kind: 'none' | 'low' | '720' | '1080' } = { kind: 'none' };
        let bestSoFar = 0;
        const budgetTimer = setTimeout(done, enumerate
          ? Math.max(4000, Math.min(10_000, Number(payload.enumerateBudgetMs) || 10_000))
          : Math.max(6000, Math.min(20_000, Number(payload.raceBudgetMs) || 20_000)));
        function done(): void {
          if (resolvedEarly) return;
          resolvedEarly = true;
          pendingStandaloneCancels.delete(raceId);
          clearTimeout(budgetTimer);
          clearTimeout(graceTimer);
          resolve();
        }
        const scheduleGrace = (kind: 'low' | '720' | '1080', waitMs: number): void => {
          if (graceTimer !== undefined) clearTimeout(graceTimer);
          graceState.kind = kind;
          if (waitMs <= 0) done();
          else graceTimer = setTimeout(done, waitMs);
        };
        const hasHigherPotential = (height: number): boolean => {
          for (const idx of activeIndices) {
            if (couldBeat(direct[idx], height)) return true;
          }
          return false;
        };
        pendingStandaloneCancels.set(raceId, done);
        for (let siteIdx = 0; siteIdx < direct.length; siteIdx++) {
          const s = direct[siteIdx];
          const sStart = Date.now();
          void (async () => {
            const { streams, referer } = await tier1HttpExtract(s.url);
            if (!streams.length) {
              failedHosts.push({ host: s.host, ms: Math.max(1, Date.now() - sStart) });
              return;
            }
            if (resolvedEarly) return;
            const titleHint = typeof payload.title === 'string' ? payload.title : undefined;
            const seasonN = Number(payload.season ?? 0), episodeN = Number(payload.episode ?? 0);
            const mediaType: 'movie' | 'series' = payload.mediaType === 'series' || (seasonN > 0 && episodeN > 0) ? 'series' : 'movie';
            const minVodSec = computeMinVodSecStandalone(mediaType, Number(payload.expectedRuntimeMin ?? 0));
            const rankUrl = (u: string, tp: string): number =>
              inferHeightFromTextLoose(u) * 10 + (tp === 'hls' ? 3 : tp === 'dash' ? 2 : 0);
            const topStreams = [...streams]
              .filter((st) => !isTrailerOrPromoUrl(st.url, titleHint))
              .sort((a, b) => rankUrl(b.url, b.type) - rankUrl(a.url, a.type))
              .slice(0, 6);
            if (!topStreams.length) {
              failedHosts.push({ host: s.host, ms: Math.max(1, Date.now() - sStart) });
              return;
            }
            const probeOne = async (st: { url: string; type: ReturnType<typeof detectStreamType> }): Promise<HttpCand | null> => {
              if (resolvedEarly) return null;
              const enforceGate = Boolean(payload.enforceMinDuration) || (!Boolean(payload.allowLoopback) && !isLoopbackStandaloneUrl(st.url));
              let qualityHeight = 0, qualityLabel = 'Auto';
              if (st.type === 'hls') {
                const mText = await fetchExternalText(st.url, { timeoutMs: 2500, ref: referer });
                if (mText) {
                  const parsed = parseHlsMasterStandalone(mText, st.url, enumerate ? 0 : maxQuality);
                  if (parsed.isMaster) {
                    if (!enumerate && maxQuality && !parsed.bestVariantUrl) return null;
                    if (parsed.maxHeight > 0) {
                      qualityHeight = parsed.maxHeight;
                      qualityLabel = formatQualityLabel(parsed.maxHeight);
                    }
                    if (enforceGate && parsed.bestVariantUrl) {
                      if (isTrailerOrPromoUrl(parsed.bestVariantUrl, titleHint)) return null;
                      const childTxt = await fetchExternalText(parsed.bestVariantUrl, { timeoutMs: 1800, ref: referer });
                      if (childTxt) {
                        const cp = parseHlsMasterStandalone(childTxt, parsed.bestVariantUrl);
                        if (cp.isVod && cp.totalDurationSec > 0 && cp.totalDurationSec < minVodSec) return null;
                      }
                    }
                  } else if (enforceGate && parsed.isVod && parsed.totalDurationSec > 0 && parsed.totalDurationSec < minVodSec) {
                    return null;
                  }
                }
              }
              if (qualityHeight === 0) {
                const inferred = inferHeightFromTextLoose(st.url);
                if (inferred > 0) {
                  qualityHeight = inferred;
                  qualityLabel = formatQualityLabel(inferred);
                }
              }
              if (resolvedEarly || (!enumerate && maxQuality && qualityHeight > maxQuality)) return null;
              return {
                url: st.url, type: st.type, headers: { referer }, host: s.host, siteUrl: s.url, pageUrl: s.url,
                qualityHeight, qualityLabel, ttfbMs: Math.max(1, Date.now() - t0), via: 'http'
              };
            };
            const peakH = maxQuality > 0 ? Math.min(maxQuality, 2160) : 2160;
            const probeResults: HttpCand[] = [];
            await new Promise<void>((resolve) => {
              let pending = topStreams.length;
              let settled = false;
              const finish = (): void => { if (!settled) { settled = true; resolve(); } };
              for (const st of topStreams) {
                void probeOne(st).then((c) => {
                  if (!c) return;
                  if (!settled) probeResults.push(c);
                  const candH = streamEffectiveHeight(c);
                  if (candH >= peakH || (maxQuality > 0 && candH >= maxQuality)) finish();
                }).catch(() => undefined).finally(() => {
                  pending -= 1;
                  if (pending <= 0) finish();
                });
              }
              if (topStreams.length === 0) finish();
            });
            if (!probeResults.length || resolvedEarly) {
              if (!probeResults.length) failedHosts.push({ host: s.host, ms: Math.max(1, Date.now() - sStart) });
              return;
            }
            probeResults.sort((a, b) => b.qualityHeight - a.qualityHeight || a.ttfbMs - b.ttfbMs);
            const cand = probeResults[0];
            foundList.push(cand);
            const directPlay = !cand.qualityHeight && stats[cleanHost(s.host || s.url)]?.directPlay;
            bestSoFar = Math.max(bestSoFar, directPlay ? 1080 : cand.qualityHeight);
            recordRaceStat(s.host, true, cand.ttfbMs, cand.qualityHeight, 'http');
            const liveSorted = [...addonCands, ...foundList].sort((a, b) => compareCandidatesByTier(a, b, raceProfile, maxQuality));
            const liveTop = liveSorted[0];
            currentProgress = {
              active: true, raceId, cacheKey, tried: direct.length, total: ordered.length, elapsedMs: Date.now() - t0,
              ...(liveTop ? { bestQuality: liveTop.qualityLabel || formatQualityLabel(streamEffectiveHeight(liveTop)), bestHost: liveTop.host || '' } : {}),
              ...(enumerate ? { streams: liveSorted.slice(0, maxResults) } : {})
            };
            if (typeof window !== 'undefined') {
              try { window.dispatchEvent(new CustomEvent('easyplay:race', { detail: currentProgress })); } catch { /* ignore */ }
            }
            if (enumerate && foundList.length >= Math.min(maxResults, 8)) done();
            else if (manualFirst && manualChosen && (s.url === manualChosen.url || cleanHost(s.host) === cleanHost(manualChosen.host))) done();
          })().catch(() => undefined).finally(() => {
            activeIndices.delete(siteIdx);
            if (activeIndices.size <= 0) {
              done();
            } else if (!enumerate && !resolvedEarly && foundList.length > 0) {
              if (!hasHigherPotential(bestSoFar)) return done();
              const elapsed = Date.now() - t0;
              if (bestSoFar >= 1080) {
                if (graceState.kind !== '1080') scheduleGrace('1080', Math.min(1800, Math.max(700, 4500 - elapsed)));
              } else if (bestSoFar >= 720) {
                if (graceState.kind !== '720') scheduleGrace('720', Math.min(1500, Math.max(500, 3600 - elapsed)));
              } else if (graceState.kind === 'none') {
                scheduleGrace('low', hasHigherPotential(1080)
                  ? Math.min(1800, Math.max(800, 4200 - elapsed))
                  : Math.min(1600, Math.max(600, 3600 - elapsed)));
              }
            }
          });
        }
      });
      if (failedHosts.length > 0 && (foundList.length > 0 || Date.now() - t0 >= 250)) {
        const nextStats = getRaceStats();
        for (let i = 0; i < failedHosts.length; i++) {
          applyRaceOutcome(nextStats, { host: failedHosts[i].host, outcome: 'fail', ms: failedHosts[i].ms, via: 'http' });
        }
        writeJson(K.raceStats, nextStats);
      }
      if (foundList.length) {
        foundList.sort((a, b) => compareCandidatesByTier(a, b, raceProfile, maxQuality));
        const [winner, ...rest] = foundList;
        if (!IS_TV_CLASSIC && winner.url) {
          nativeAndroidBridge()?.proxyPrewarm?.(winner.url, JSON.stringify(winner.headers ?? {}));
          iosNativeBridge()?.avPrewarm?.(JSON.stringify({ url: winner.url, headers: winner.headers ?? {} }));
        }
        currentProgress = { active: false };
        return { ok: true, raceId, winner, backups: rest.slice(0, enumerate ? maxResults : 4), tried: direct.length, elapsedMs: Date.now() - t0 };
      }
    }
    currentProgress = { active: false };
    return {
      ok: false,
      raceId,
      backups: [],
      tried: direct.length,
      elapsedMs: Date.now() - t0,
      error: IS_BYO_SOURCES
        ? 'No playable streams found from your addons — check Settings → Sources or connect your easyPLAY host PC in Settings → Connection'
        : 'Site stream extraction on this device requires an easyPLAY host PC in Settings → Connection'
    };
  };

  const siteRaceP = runSiteRace();
  let siteResult: Record<string, unknown>;
  if (!enumerate && !manualFirst) {
    type EarlyOutcome =
      | { kind: 'addon'; list: typeof addonCands }
      | { kind: 'site'; res: Record<string, unknown> };
    const waitAddonOrSite = async (): Promise<EarlyOutcome> => {
      const list = await trackedAddonP;
      if (list.length > 0) return { kind: 'addon', list };
      return { kind: 'site', res: await siteRaceP };
    };
    const early = await Promise.race<EarlyOutcome>([
      siteRaceP.then((res): EarlyOutcome => ({ kind: 'site', res })),
      waitAddonOrSite()
    ]);
    if (early.kind === 'addon') {
      const topAddonH = early.list[0] ? streamEffectiveHeight(early.list[0]) : 0;
      if (siteCouldBeatHeight(topAddonH)) {
        const waitMs = Math.min(1800, Math.max(700, 4500 - (Date.now() - t0)));
        if (waitMs > 0) {
          let graceTmr: ReturnType<typeof setTimeout> | undefined;
          const settledSite = await Promise.race([
            siteRaceP,
            new Promise<null>((r) => { graceTmr = setTimeout(() => r(null), waitMs); })
          ]);
          clearTimeout(graceTmr);
          if (settledSite) {
            const merged = mergeWithAddons(settledSite);
            const mw = merged.winner as { url?: string; headers?: Record<string, string> } | undefined;
            if (!IS_TV_CLASSIC && mw?.url) {
              nativeAndroidBridge()?.proxyPrewarm?.(mw.url, JSON.stringify(mw.headers ?? {}));
              iosNativeBridge()?.avPrewarm?.(JSON.stringify({ url: mw.url, headers: mw.headers ?? {} }));
            }
            cacheResult(merged);
            return merged;
          }
        }
      }
      cancelPendingNativeRace(raceId);
      currentProgress = { active: false };
      const [winner, ...rest] = early.list;
      const out = { ok: true, raceId, winner, backups: rest.slice(0, 8), tried: early.list.length, elapsedMs: Date.now() - t0 };
      cacheResult(out);
      if (!IS_TV_CLASSIC && winner.url) {
        nativeAndroidBridge()?.proxyPrewarm?.(winner.url, JSON.stringify(winner.headers ?? {}));
        iosNativeBridge()?.avPrewarm?.(JSON.stringify({ url: winner.url, headers: winner.headers ?? {} }));
      }
      return out;
    }
    siteResult = early.res;
    if (!addonSettled) {
      const winH = (siteResult.winner as { qualityHeight?: number } | undefined)?.qualityHeight ?? 0;
      if (siteResult.ok && (winH >= 2160 || (maxQuality > 0 && winH >= maxQuality))) {
        // Instant 4K / capped-peak stream settles immediately with 0ms grace
      } else if (siteResult.ok) {
        let waitTmr: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          trackedAddonP,
          new Promise<void>((r) => { waitTmr = setTimeout(() => r(), 1400); })
        ]);
        clearTimeout(waitTmr);
      } else {
        await trackedAddonP;
      }
    }
  } else if (manualFirst) {
    siteResult = await siteRaceP;
  } else {
    const [, res] = await Promise.all([trackedAddonP, siteRaceP]);
    siteResult = res;
  }

  const finalOut = mergeWithAddons(siteResult);
  const fw = finalOut.winner as { url?: string; headers?: Record<string, string> } | undefined;
  if (!IS_TV_CLASSIC && fw?.url) {
    nativeAndroidBridge()?.proxyPrewarm?.(fw.url, JSON.stringify(fw.headers ?? {}));
    iosNativeBridge()?.avPrewarm?.(JSON.stringify({ url: fw.url, headers: fw.headers ?? {} }));
  }
  cacheResult(finalOut);
  return finalOut;
}

export async function handleRaceRoutes(
  pathname: string,
  m: string,
  b: Record<string, unknown>,
  query?: URLSearchParams
): Promise<unknown> {
  const nat = IS_TV_CLASSIC ? null : nativeAndroidBridge();
  if (pathname === '/api/cast/devices') {
    if (IS_TV_CLASSIC) return [];
    const list = await nativeCastDevices();
    return list.sort((a, b2) => (a.kind === b2.kind ? 0 : a.kind === 'chromecast' ? -1 : 1));
  }
  if (pathname === '/api/cast' && m === 'POST') {
    if (IS_TV_CLASSIC) return { ok: false, error: 'Casting is not available on this TV build' };
    const dev = (b.device && typeof b.device === 'object' ? b.device : null) as SaCastDevice | null;
    const url = String(b.url ?? '');
    if (!dev || !url) return { ok: false, error: 'device and url required' };
    return nativeCastPlay({ ...dev, kind: dev.kind === 'chromecast' ? 'chromecast' : 'dlna' }, url, String(b.title ?? 'easyPLAY'), String(b.type ?? 'unknown'));
  }
  if (pathname === '/api/site/status') {
    return { available: Boolean(nat?.raceSites || nat?.hasSiteEngine?.()), why: nat ? '' : 'On-device Chromium racing requires Android APK or Desktop PC host', open: 0 };
  }
  if (pathname === '/api/site/reset') return { ok: true };
  if (pathname === '/api/site/race' && m === 'POST') return runStandaloneRace(b);
  if (pathname === '/api/site/race/cached') {
    const ck = String(query?.get('cacheKey') ?? b.cacheKey ?? '');
    const hit = ck ? raceCache.get(ck) : undefined;
    if (hit && Date.now() - hit.at < 300_000 && hit.result?.winner) {
      return { hit: true, winner: hit.result.winner, backups: Array.isArray(hit.result.backups) ? hit.result.backups : [] };
    }
    return { hit: false, backups: [] };
  }
  if (pathname === '/api/proxy/prewarm' && m === 'POST') {
    const url = String(b.url ?? '').trim();
    const hdrs = (b.headers && typeof b.headers === 'object' ? b.headers : {}) as Record<string, string>;
    if (!IS_TV_CLASSIC && /^https?:\/\//i.test(url)) {
      nat?.proxyPrewarm?.(url, JSON.stringify(hdrs));
      iosNativeBridge()?.avPrewarm?.(JSON.stringify({ url, headers: hdrs }));
    }
    return { ok: true };
  }
  if (pathname === '/api/site/race/warm') {
    if (m === 'POST') {
      const ck = String(b.cacheKey ?? '');
      const hasWarmTargets = Boolean(
        nat?.raceSites ||
        (Array.isArray(b.streamAddons) && b.streamAddons.length > 0) ||
        (Array.isArray(getSettings().streamAddons) && (getSettings().streamAddons as string[]).length > 0) ||
        (Array.isArray(b.sites) && b.sites.length > 0)
      );
      if (!ck || !hasWarmTargets) return { started: false, cached: false };
      const prepared = prepareStandaloneRace(b);
      if (prepared.cached) return { started: true, cached: true };
      if (!warmPromises.has(ck)) {
        if (warmRaceId) cancelPendingNativeRace(warmRaceId);
        const raceId = uid('sa-race');
        warmRaceId = raceId;
        const doneWarm = (): void => { warmPromises.delete(ck); if (warmRaceId === raceId) warmRaceId = ''; };
        warmPromises.set(ck, runStandaloneRace(b, raceId, prepared).then((r) => { doneWarm(); return r; }, (err) => { doneWarm(); throw err; }));
        return { started: true, cached: false, raceId };
      }
      return { started: true, cached: false, raceId: warmRaceId || ck };
    }
    if (m === 'DELETE') { if (warmRaceId) cancelPendingNativeRace(warmRaceId); warmRaceId = ''; return undefined; }
  }
  if (pathname === '/api/site/race/progress') return currentProgress;
  if (pathname === '/api/site/race/probe' && m === 'POST') {
    const rawSites = Array.isArray(b.sites) ? (b.sites as Array<{ url?: string; host?: string }>) : [];
    return probeStandaloneHosts(rawSites, Boolean(b.force));
  }
  if (pathname === '/api/site/race/stats') {
    if (m === 'DELETE') { lsDel(K.raceStats); lastProbeScheduledAt.clear(); return undefined; }
    return getRaceStats();
  }
  if (pathname.startsWith('/api/site/race/') && m === 'DELETE') {
    cancelPendingNativeRace(decodeURIComponent(pathname.slice('/api/site/race/'.length)));
    return undefined;
  }
  if (pathname === '/api/stream-addons/probe' && m === 'POST') {
    const raw = cleanAddonUrl(String(b.url ?? ''));
    if (!/^https?:\/\//i.test(raw)) return { ok: false, error: 'Addon URL must start with http://, https://, or stremio://' };
    const txt = await fetchExternalText(`${raw}/manifest.json`, { timeoutMs: 8000, force: true });
    if (!txt) return { ok: false, error: 'Could not reach addon manifest.json' };
    try {
      const manifest = JSON.parse(txt) as { name?: unknown; resources?: unknown };
      const resources = Array.isArray(manifest.resources) ? manifest.resources : [];
      return {
        ok: true, root: raw,
        name: typeof manifest.name === 'string' && manifest.name.trim() ? manifest.name.trim() : hostOf(raw, 'addon'),
        hasStream: resources.some((r) => r === 'stream' || (r && typeof r === 'object' && (r as { name?: unknown }).name === 'stream'))
      };
    } catch { return { ok: false, error: 'Invalid addon manifest JSON' }; }
  }
  if (pathname === '/api/extract' && m === 'POST') {
    const pageUrl = String(b.pageUrl ?? '');
    const { streams, referer } = await tier1HttpExtract(pageUrl);
    return { ok: streams.length > 0, pageUrl, streams: streams.map((s) => ({ ...s, headers: { referer } })) };
  }
  if (pathname === '/api/extract/resolve' && m === 'POST') {
    const streamUrl = String(b.streamUrl ?? '');
    const txt = await fetchExternalText(streamUrl, { timeoutMs: 6000 });
    const qualities = (txt ? parseHlsMaster(txt, streamUrl) : [])
      .sort((a, b2) => b2.bandwidth - a.bandwidth)
      .map((v) => ({ url: v.url, label: v.name || v.resolution || `${Math.round(v.bandwidth / 1000)}k` }));
    return { type: detectStreamType(streamUrl), qualities };
  }
  return SA_UNHANDLED;
}
