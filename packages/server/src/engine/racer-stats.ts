import { cleanHost, isSiteVerified4k, siteStem, type AppSettings } from '@easyplay/core';
import { MAX_HEIGHT, MAX_LATENCY_MS, MAX_TRIAL_COUNT, safeFiniteNonNeg } from './constants';

export interface HostStats {
  wins: number;
  fails: number;
  avgMs: number;
  avgHeight: number;
  maxHeight?: number;
  cooldownUntil: number;
  challengedUntil: number;
  httpWins?: number;
  httpMisses?: number;
  ewmaTtfbMs?: number;
  probeMs?: number;
  probeOk?: boolean;
  probeAt?: number;
  lastSeenAt?: number;
  directPlay?: boolean;
}

export interface HostStatsStore {
  get(): Record<string, HostStats>;
  set(v: Record<string, HostStats>): void;
}

const MAX_HOST_STATS = 512;
const MAX_TOTAL_TRIALS = Math.floor(Number.MAX_SAFE_INTEGER / 2);

function trialsOf(st: HostStats): number {
  return safeFiniteNonNeg(st.wins, MAX_TRIAL_COUNT) + safeFiniteNonNeg(st.fails, MAX_TRIAL_COUNT);
}

export class HostStatsTracker {
  private readonly hostStats = new Map<string, HostStats>();
  private persistTimer: ReturnType<typeof setTimeout> | null = null;
  private totalTrials = 0;

  constructor(
    private readonly getSiteRules: () => NonNullable<AppSettings['siteRules']>,
    private readonly statsStore?: HostStatsStore
  ) {
    if (!statsStore) return;
    const now = Date.now();
    for (const [k, raw] of Object.entries(statsStore.get() ?? {})) {
      if (!raw || typeof raw !== 'object') continue;
      const h = cleanHost(k);
      if (!h) continue;
      if (this.hostStats.size >= MAX_HOST_STATS) break;
      const cd = Number(raw.cooldownUntil);
      const ch = Number(raw.challengedUntil);
      const ewma = safeFiniteNonNeg(raw.ewmaTtfbMs, MAX_LATENCY_MS);
      const seen = Number(raw.lastSeenAt);
      const probeAtRaw = Number(raw.probeAt);
      const rawProbeOk = typeof raw.probeOk === 'boolean' ? raw.probeOk : undefined;
      const negExpired = rawProbeOk === false && Number.isFinite(probeAtRaw) && probeAtRaw > 0 && now - probeAtRaw >= 30 * 60_000;
      const probeMsVal = negExpired ? 0 : Math.round(safeFiniteNonNeg(raw.probeMs, MAX_LATENCY_MS));
      const maxHeightVal = Math.round(safeFiniteNonNeg(raw.maxHeight, MAX_HEIGHT));
      this.hostStats.set(h, {
        wins: Math.floor(safeFiniteNonNeg(raw.wins, MAX_TRIAL_COUNT)),
        fails: Math.floor(safeFiniteNonNeg(raw.fails, MAX_TRIAL_COUNT)),
        avgMs: Math.round(safeFiniteNonNeg(raw.avgMs, MAX_LATENCY_MS)),
        avgHeight: Math.round(safeFiniteNonNeg(raw.avgHeight, MAX_HEIGHT)),
        ...(maxHeightVal > 0 ? { maxHeight: maxHeightVal } : {}),
        cooldownUntil: Number.isFinite(cd) && cd > now ? cd : 0,
        challengedUntil: Number.isFinite(ch) && ch > now ? ch : 0,
        httpWins: Math.floor(safeFiniteNonNeg(raw.httpWins, MAX_TRIAL_COUNT)),
        httpMisses: Math.floor(safeFiniteNonNeg(raw.httpMisses, MAX_TRIAL_COUNT)),
        ...(ewma > 0 ? { ewmaTtfbMs: Math.round(ewma) } : {}),
        ...(probeMsVal > 0 ? { probeMs: probeMsVal } : {}),
        ...(!negExpired && rawProbeOk !== undefined ? { probeOk: rawProbeOk } : {}),
        ...(!negExpired && Number.isFinite(probeAtRaw) && probeAtRaw > 0 ? { probeAt: probeAtRaw } : {}),
        ...(Number.isFinite(seen) && seen > 0 ? { lastSeenAt: seen } : {}),
        ...(raw.directPlay === true ? { directPlay: true } : {})
      });
    }
    let total = 0;
    for (const st of this.hostStats.values()) {
      total += trialsOf(st);
      if (total > MAX_TOTAL_TRIALS) {
        total = MAX_TOTAL_TRIALS;
        break;
      }
    }
    this.totalTrials = total;
  }

  private schedulePersist(): void {
    if (!this.statsStore || this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      try {
        this.statsStore?.set(this.getHostStats());
      } catch {
        /* ignore store write failure */
      }
    }, 1500);
    this.persistTimer.unref?.();
  }

  private ensureStats(host: string): { h: string; st: HostStats } | null {
    const h = cleanHost(host);
    if (!h) return null;
    const st = this.hostStats.get(h) ?? {
      wins: 0,
      fails: 0,
      avgMs: 0,
      avgHeight: 0,
      cooldownUntil: 0,
      challengedUntil: 0,
      httpWins: 0,
      httpMisses: 0
    };
    return { h, st };
  }

  getHostStats(): Record<string, HostStats> {
    const out: Record<string, HostStats> = {};
    for (const [h, st] of this.hostStats) out[h] = { ...st };
    return out;
  }

  resetHostStats(): void {
    this.hostStats.clear();
    this.totalTrials = 0;
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    try {
      this.statsStore?.set({});
    } catch {
      /* ignore store write failure */
    }
  }

  httpWinsFor(host: string): number {
    return this.hostStats.get(cleanHost(host))?.httpWins ?? 0;
  }

  isDirectPlay(host: string): boolean {
    return Boolean(this.hostStats.get(cleanHost(host))?.directPlay);
  }

  avgHeightFor(host: string): number {
    return safeFiniteNonNeg(this.hostStats.get(cleanHost(host))?.avgHeight, MAX_HEIGHT);
  }

  maxHeightFor(host: string): number {
    return safeFiniteNonNeg(this.hostStats.get(cleanHost(host))?.maxHeight, MAX_HEIGHT);
  }

  speedMsFor(host: string): number {
    const st = this.hostStats.get(cleanHost(host));
    if (!st) return 0;
    const ewma = safeFiniteNonNeg(st.ewmaTtfbMs, MAX_LATENCY_MS);
    if (ewma > 0) return ewma;
    const avg = safeFiniteNonNeg(st.avgMs, MAX_LATENCY_MS);
    if (avg > 0) return avg;
    return st.probeOk ? safeFiniteNonNeg(st.probeMs, MAX_LATENCY_MS) : 0;
  }

  probeDue(host: string, force = false): boolean {
    const h = cleanHost(host);
    if (!h) return false;
    const st = this.hostStats.get(h);
    const lastAt = st?.probeAt ?? 0;
    if (!lastAt) return true;
    return Date.now() - lastAt >= (force ? 30_000 : 10 * 60_000);
  }

  private evictIfFull(h: string): void {
    if (this.hostStats.has(h) || this.hostStats.size < MAX_HOST_STATS) return;
    let oldestKey: string | undefined;
    let oldestSeen = Infinity;
    for (const [k, v] of this.hostStats) {
      const seen = v.lastSeenAt ?? v.probeAt ?? 0;
      if (seen < oldestSeen) {
        oldestSeen = seen;
        oldestKey = k;
      }
    }
    if (oldestKey !== undefined) {
      const removed = this.hostStats.get(oldestKey);
      if (removed) this.totalTrials = Math.max(0, this.totalTrials - trialsOf(removed));
      this.hostStats.delete(oldestKey);
    }
  }

  recordHostProbe(host: string, ok: boolean, ms: number, challenged = false): void {
    const entry = this.ensureStats(host);
    if (!entry) return;
    const { h, st } = entry;
    const now = Date.now();
    st.probeAt = now;
    st.probeMs = Math.max(1, Math.round(safeFiniteNonNeg(ms, MAX_LATENCY_MS) || 1));
    if (challenged) {
      st.probeOk = false;
      st.challengedUntil = now + 20 * 60_000;
      st.cooldownUntil = now + 20 * 60_000;
    } else if (ok) {
      st.probeOk = true;
      if (st.challengedUntil <= now) st.challengedUntil = 0;
    } else {
      st.probeOk = false;
    }
    this.evictIfFull(h);
    this.hostStats.set(h, st);
    this.schedulePersist();
  }

  recordHostOutcome(
    host: string,
    outcome: 'win' | 'fail' | 'challenged',
    elapsedMs?: number,
    qualityHeight?: number,
    ttfbMs?: number
  ): void {
    const entry = this.ensureStats(host);
    if (!entry) return;
    const { h, st } = entry;
    const now = Date.now();
    st.lastSeenAt = now;
    const trialsBefore = trialsOf(st);
    const alpha = 0.35;
    if (outcome === 'win') {
      st.wins = Math.min(MAX_TRIAL_COUNT, Math.floor(safeFiniteNonNeg(st.wins, MAX_TRIAL_COUNT)) + 1);
      st.cooldownUntil = 0;
      st.challengedUntil = 0;
      const safeElapsed = safeFiniteNonNeg(elapsedMs, MAX_LATENCY_MS);
      if (safeElapsed > 0) {
        const curAvg = safeFiniteNonNeg(st.avgMs, MAX_LATENCY_MS);
        st.avgMs = curAvg > 0 ? Math.round(curAvg * (1 - alpha) + safeElapsed * alpha) : Math.round(safeElapsed);
      }
      const safeTtfb = safeFiniteNonNeg(ttfbMs, MAX_LATENCY_MS);
      if (safeTtfb > 0) {
        const curTtfb = safeFiniteNonNeg(st.ewmaTtfbMs, MAX_LATENCY_MS);
        st.ewmaTtfbMs = curTtfb > 0 ? Math.round(curTtfb * (1 - alpha) + safeTtfb * alpha) : Math.round(safeTtfb);
      }
      const safeHeight = safeFiniteNonNeg(qualityHeight, MAX_HEIGHT);
      if (safeHeight > 0) {
        const curHeight = safeFiniteNonNeg(st.avgHeight, MAX_HEIGHT);
        st.avgHeight = curHeight > 0 ? Math.round(curHeight * (1 - alpha) + safeHeight * alpha) : Math.round(safeHeight);
        st.maxHeight = Math.max(safeFiniteNonNeg(st.maxHeight, MAX_HEIGHT), Math.round(safeHeight));
      }
    } else if (outcome === 'challenged') {
      st.challengedUntil = now + 30 * 60_000;
    } else {
      st.fails = Math.min(MAX_TRIAL_COUNT, Math.floor(safeFiniteNonNeg(st.fails, MAX_TRIAL_COUNT)) + 1);
      const exp = Math.min(4, Math.max(0, st.fails - 1));
      st.cooldownUntil = now + Math.min(30, 2 * Math.pow(2, exp)) * 60_000;
    }
    this.totalTrials = Math.min(MAX_TOTAL_TRIALS, Math.max(0, this.totalTrials + trialsOf(st) - trialsBefore));
    this.evictIfFull(h);
    this.hostStats.set(h, st);
    this.schedulePersist();
  }

  /** UCB1 + EWMA + live probe RTT + feed benchmark adaptive host priority (fastest reliable source first, never alphabetical). */
  hostPriority(
    host: string,
    meta?: { stable?: boolean; has4k?: boolean; maxHeight?: number; tags?: string[]; directExtract?: boolean; feedScore?: number; catalogCoverage?: number; avgMs?: number; dead?: boolean }
  ): number {
    if (meta?.dead) return -15_000;
    const h = cleanHost(host);
    const now = Date.now();
    const st = this.hostStats.get(h);
    if (this.getSiteRules()[h]?.challenged || (st && (st.challengedUntil > now || st.cooldownUntil > now))) return -1000;
    if (st?.probeOk === false && st.probeAt && now - st.probeAt < 30 * 60_000) return -600;

    const totalTrials = this.totalTrials;
    const logTerm = Math.log(Math.max(2, totalTrials + 2));

    const wins = st ? safeFiniteNonNeg(st.wins, MAX_TRIAL_COUNT) : 0;
    const fails = st ? safeFiniteNonNeg(st.fails, MAX_TRIAL_COUNT) : 0;
    const trials = wins + fails;
    const avgHeight = st ? safeFiniteNonNeg(st.avgHeight, MAX_HEIGHT) : 0;
    const peakH = Math.max(avgHeight, st ? safeFiniteNonNeg(st.maxHeight, MAX_HEIGHT) : 0);
    const hasExplicitMaxH = typeof meta?.maxHeight === 'number' && meta.maxHeight > 0;
    const verified4k = isSiteVerified4k(meta) && !(!hasExplicitMaxH && wins >= 2 && peakH > 0 && peakH < 1600);
    const directPlayBonus = st?.directPlay ? 260 : 0;
    const httpBonus = st && safeFiniteNonNeg(st.httpWins, MAX_TRIAL_COUNT) > 0 ? 75 : 0;
    const feedDirectBonus = meta?.directExtract ? 95 : 0;
    const feedScoreBonus = typeof meta?.feedScore === 'number' && meta.feedScore > 0
      ? Math.round(Math.min(1000, meta.feedScore) * 0.12)
      : 0;
    const feedCovBonus = typeof meta?.catalogCoverage === 'number' && meta.catalogCoverage > 0
      ? Math.round(Math.min(1, meta.catalogCoverage) * 35)
      : 0;
    const feedMetaBonus = (meta?.stable ? 32 : 0) + (verified4k ? 160 : 0) + feedDirectBonus + feedScoreBonus + feedCovBonus;

    if (!st || trials === 0) {
      const bonus = Math.min(45, Math.round(28 * Math.sqrt(Math.max(0, logTerm))));
      let probeBoost = 0;
      if (st?.probeOk && st.probeMs && st.probeMs > 0) {
        probeBoost = Math.max(-25, Math.min(45, Math.round(45 - st.probeMs * 0.06)));
      }
      const feedMsBonus = !probeBoost && typeof meta?.avgMs === 'number' && meta.avgMs > 0
        ? Math.max(0, Math.min(30, Math.round(30 - meta.avgMs * 0.005)))
        : 0;
      const total = bonus + probeBoost + feedMsBonus + directPlayBonus + httpBonus + feedMetaBonus;
      return Number.isFinite(total) ? total : 0;
    }

    if (wins === 0 && fails >= 1) {
      const total = -140 - Math.min(100, Math.round(fails)) * 45 + directPlayBonus + feedDirectBonus;
      return Number.isFinite(total) ? total : -185;
    }

    const winRate = (wins + 1) / (trials + 2);
    const winScore = Math.round((winRate - 0.5) * 160) + Math.min(60, Math.round(wins * 15)) + 80;
    const qualScore =
      peakH >= 2100 ? 260 : peakH >= 1440 ? 90 : peakH >= 1080 ? 40 : peakH >= 720 ? 15 : 0;
    const ewmaTtfb = safeFiniteNonNeg(st.ewmaTtfbMs, MAX_LATENCY_MS);
    const avgMs = safeFiniteNonNeg(st.avgMs, MAX_LATENCY_MS);
    const speedMs = ewmaTtfb > 0 ? ewmaTtfb : avgMs > 0 ? avgMs : (st.probeOk ? safeFiniteNonNeg(st.probeMs, MAX_LATENCY_MS) : 0);
    let speedScore = 0;
    if (speedMs > 0) {
      if (speedMs <= 1500) speedScore = Math.round(140 - speedMs * 0.04);
      else if (speedMs <= 4000) speedScore = Math.round(80 - (speedMs - 1500) * 0.032);
      else speedScore = Math.max(-30, Math.round(-(speedMs - 4000) * 0.012));
    }
    const ucbBonus = Math.min(40, Math.round(26 * Math.sqrt(Math.max(0, logTerm) / (trials + 1))));
    const staleDecay = fails > 0 && st.lastSeenAt && Number.isFinite(st.lastSeenAt) && now - st.lastSeenAt > 3600_000 ? 0.5 : 1;
    const failPenalty = Math.min(600, Math.round(fails * 12 * staleDecay));
    const total = winScore + qualScore + speedScore + httpBonus + directPlayBonus + feedMetaBonus + ucbBonus - failPenalty;
    return Number.isFinite(total) ? total : 0;
  }

  winRateFor(host: string): number {
    const rules = this.getSiteRules();
    const clean = cleanHost(host);
    let rule = rules[clean];
    if (!rule) {
      const stem = siteStem(clean);
      for (const k in rules) {
        if (Object.prototype.hasOwnProperty.call(rules, k) && siteStem(k) === stem) {
          rule = rules[k];
          break;
        }
      }
    }
    const st = this.hostStats.get(clean);
    const wins = safeFiniteNonNeg(rule?.wins, MAX_TRIAL_COUNT) + safeFiniteNonNeg(st?.wins, MAX_TRIAL_COUNT);
    const fails = safeFiniteNonNeg(rule?.fails, MAX_TRIAL_COUNT) + safeFiniteNonNeg(st?.fails, MAX_TRIAL_COUNT);
    if (wins + fails <= 0) return 0.5;
    const wr = (wins + 1) / (wins + fails + 2);
    return Number.isFinite(wr) ? Math.max(0, Math.min(1, wr)) : 0.5;
  }

  recordHttpAttempt(host: string, hit: boolean): void {
    const entry = this.ensureStats(host);
    if (!entry) return;
    if (hit) entry.st.httpWins = (entry.st.httpWins ?? 0) + 1;
    else entry.st.httpMisses = (entry.st.httpMisses ?? 0) + 1;
    this.hostStats.set(entry.h, entry.st);
    this.schedulePersist();
  }

  isKnownBrowserOnly(host: string): boolean {
    const st = this.hostStats.get(cleanHost(host));
    return Boolean(st && (st.httpMisses ?? 0) >= 2 && (st.httpWins ?? 0) === 0);
  }

  isChallenged(host: string): boolean {
    const clean = cleanHost(host);
    const st = this.hostStats.get(clean);
    return Boolean(this.getSiteRules()[clean]?.challenged) || Boolean(st && st.challengedUntil > Date.now());
  }
}
