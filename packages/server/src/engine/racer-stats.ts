import { cleanHost, siteStem, type AppSettings } from '@easyplay/core';
import { MAX_HEIGHT, MAX_LATENCY_MS, MAX_TRIAL_COUNT, safeFiniteNonNeg } from './constants';

export interface HostStats {
  wins: number;
  fails: number;
  avgMs: number;
  avgHeight: number;
  cooldownUntil: number;
  challengedUntil: number;
  httpWins?: number;
  httpMisses?: number;
  ewmaTtfbMs?: number;
  lastSeenAt?: number;
}

export interface HostStatsStore {
  get(): Record<string, HostStats>;
  set(v: Record<string, HostStats>): void;
}

const MAX_HOST_STATS = 512;

export class HostStatsTracker {
  private readonly hostStats = new Map<string, HostStats>();
  private persistTimer: ReturnType<typeof setTimeout> | null = null;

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
      this.hostStats.set(h, {
        wins: Math.floor(safeFiniteNonNeg(raw.wins, MAX_TRIAL_COUNT)),
        fails: Math.floor(safeFiniteNonNeg(raw.fails, MAX_TRIAL_COUNT)),
        avgMs: Math.round(safeFiniteNonNeg(raw.avgMs, MAX_LATENCY_MS)),
        avgHeight: Math.round(safeFiniteNonNeg(raw.avgHeight, MAX_HEIGHT)),
        cooldownUntil: Number.isFinite(cd) && cd > now ? cd : 0,
        challengedUntil: Number.isFinite(ch) && ch > now ? ch : 0,
        httpWins: Math.floor(safeFiniteNonNeg(raw.httpWins, MAX_TRIAL_COUNT)),
        httpMisses: Math.floor(safeFiniteNonNeg(raw.httpMisses, MAX_TRIAL_COUNT)),
        ...(ewma > 0 ? { ewmaTtfbMs: Math.round(ewma) } : {}),
        ...(Number.isFinite(seen) && seen > 0 ? { lastSeenAt: seen } : {})
      });
    }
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
      }
    } else if (outcome === 'challenged') {
      st.challengedUntil = now + 30 * 60_000;
    } else {
      st.fails = Math.min(MAX_TRIAL_COUNT, Math.floor(safeFiniteNonNeg(st.fails, MAX_TRIAL_COUNT)) + 1);
      const exp = Math.min(4, Math.max(0, st.fails - 1));
      st.cooldownUntil = now + Math.min(30, 2 * Math.pow(2, exp)) * 60_000;
    }
    if (!this.hostStats.has(h) && this.hostStats.size >= MAX_HOST_STATS) {
      let oldestKey: string | undefined;
      let oldestSeen = Infinity;
      for (const [k, v] of this.hostStats) {
        const seen = v.lastSeenAt ?? 0;
        if (seen < oldestSeen) {
          oldestSeen = seen;
          oldestKey = k;
        }
      }
      if (oldestKey !== undefined) this.hostStats.delete(oldestKey);
    }
    this.hostStats.set(h, st);
    this.schedulePersist();
  }

  /** UCB1 + EWMA adaptive host priority combining win rate, verified quality, EWMA TTFB, and exploration bonus. */
  hostPriority(host: string): number {
    const h = cleanHost(host);
    const now = Date.now();
    const st = this.hostStats.get(h);
    if (this.isChallenged(host) || (st && (st.challengedUntil > now || st.cooldownUntil > now))) return -1000;

    let totalTrials = 0;
    for (const s of this.hostStats.values()) {
      totalTrials += safeFiniteNonNeg(s.wins, MAX_TRIAL_COUNT) + safeFiniteNonNeg(s.fails, MAX_TRIAL_COUNT);
      if (totalTrials > Number.MAX_SAFE_INTEGER / 2) {
        totalTrials = Math.floor(Number.MAX_SAFE_INTEGER / 2);
        break;
      }
    }
    const logTerm = Math.log(Math.max(2, totalTrials + 2));

    const wins = st ? safeFiniteNonNeg(st.wins, MAX_TRIAL_COUNT) : 0;
    const fails = st ? safeFiniteNonNeg(st.fails, MAX_TRIAL_COUNT) : 0;
    const trials = wins + fails;

    if (!st || trials === 0) {
      const bonus = Math.min(45, Math.round(28 * Math.sqrt(Math.max(0, logTerm))));
      return Number.isFinite(bonus) ? bonus : 0;
    }

    const winRate = (wins + 1) / (trials + 2);
    const winScore = Math.round((winRate - 0.5) * 160) + Math.min(60, Math.round(wins * 15));
    const avgHeight = safeFiniteNonNeg(st.avgHeight, MAX_HEIGHT);
    const qualScore =
      avgHeight >= 2160 ? 65 : avgHeight >= 1440 ? 50 : avgHeight >= 1080 ? 40 : avgHeight >= 720 ? 15 : 0;
    const ewmaTtfb = safeFiniteNonNeg(st.ewmaTtfbMs, MAX_LATENCY_MS);
    const avgMs = safeFiniteNonNeg(st.avgMs, MAX_LATENCY_MS);
    const speedMs = ewmaTtfb > 0 ? ewmaTtfb : avgMs;
    const speedScore = speedMs > 0 ? Math.max(-25, Math.round(45 - speedMs / 150)) : 0;
    const ucbBonus = Math.min(40, Math.round(26 * Math.sqrt(Math.max(0, logTerm) / (trials + 1))));
    const staleDecay = fails > 0 && st.lastSeenAt && Number.isFinite(st.lastSeenAt) && now - st.lastSeenAt > 3600_000 ? 0.5 : 1;
    const failPenalty = Math.min(600, Math.round(fails * 12 * staleDecay));
    const total = winScore + qualScore + speedScore + ucbBonus - failPenalty;
    return Number.isFinite(total) ? total : 0;
  }

  winRateFor(host: string): number {
    const rules = this.getSiteRules();
    const clean = cleanHost(host);
    const stem = siteStem(clean);
    const rule = rules[clean] ?? Object.entries(rules).find(([k]) => siteStem(k) === stem)?.[1];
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
