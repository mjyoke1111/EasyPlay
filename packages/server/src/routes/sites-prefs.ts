import type { Router } from 'express';
import { inferHeightFromTextLoose, siteStem, titleKey } from '@easyplay/core';
import { siteRoutes } from '../engine/routes';
import { isSafeKey } from '../ssrf';
import { abortableDelay } from '../util';
import { bodyObj, fail, pruneRecord, warpStatusPayload, wrap, type RouteDeps } from './shared';

const DEBRID_RACE_TIMEOUT_MS = 2000;
const MAX_SITE_RULES_ENTRIES = 1000;
const MAX_SITE_PLAYS_ENTRIES = 1000;

export function mountSitesPrefsRoutes(r: Router, deps: RouteDeps): void {
  const { ctx, debrid } = deps;

  const resolveRaceDebridStreams = async (
    title: string,
    season?: number,
    episode?: number,
    signal?: AbortSignal
  ): Promise<import('../engine/racer').RaceDebridStreamInput[]> => {
    const cleaned = title.trim();
    if (!cleaned || signal?.aborted || !debrid.hasEnabledProvider()) return [];
    const localAc = new AbortController();
    const onAbort = (): void => localAc.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    const timeoutWait = abortableDelay(DEBRID_RACE_TIMEOUT_MS, localAc.signal);
    const resolveWork = async (): Promise<import('../engine/racer').RaceDebridStreamInput[]> => {
      const matches = await debrid.resolveForTitle(cleaned, season, episode);
      if (localAc.signal.aborted) return [];
      const ready = matches
        .filter((m) => m.status === 'ready')
        .sort((a, b) => inferHeightFromTextLoose(b.name) - inferHeightFromTextLoose(a.name))
        .slice(0, 4);
      if (!ready.length) return [];
      const resolved = await Promise.allSettled(
        ready.map(async (item): Promise<import('../engine/racer').RaceDebridStreamInput | null> => {
          let url = item.streamUrl;
          if (!url && item.link) {
            url = (await debrid.unrestrictUrl(item.provider, item.link, {
              signal: localAc.signal,
              timeoutMs: DEBRID_RACE_TIMEOUT_MS
            })).url;
          }
          if (!url || !/^https?:\/\//i.test(url)) return null;
          return {
            url, label: item.name, provider: item.provider,
            ...(item.sizeBytes ? { sizeBytes: item.sizeBytes } : {}),
            ...(item.meta ? { meta: item.meta } : {})
          };
        })
      );
      const out: import('../engine/racer').RaceDebridStreamInput[] = [];
      for (const item of resolved) if (item.status === 'fulfilled' && item.value) out.push(item.value);
      return out;
    };
    try {
      return await Promise.race([
        resolveWork().catch(() => []),
        timeoutWait.promise.then(() => [] as import('../engine/racer').RaceDebridStreamInput[])
      ]);
    } finally {
      timeoutWait.cancel();
      signal?.removeEventListener('abort', onAbort);
      localAc.abort();
    }
  };

  r.use(siteRoutes(ctx.site, {
    racer: ctx.racer,
    resolveSticky: (key) => ctx.settings.get().titleSources?.[key],
    getMaxQuality: () => Number(ctx.settings.get().maxQuality ?? 0) || 0,
    getConcurrency: () => { const c = Number(ctx.settings.get().raceConcurrency ?? 0) || 0; return c >= 1 ? c : undefined; },
    getAutoPlayProfile: () => ctx.settings.get().autoPlayProfile,
    hasDebridProvider: () => debrid.hasEnabledProvider(),
    resolveDebridStreams: resolveRaceDebridStreams
  }));

  r.get('/api/title-sources', (_req, res) => res.json(ctx.settings.get().titleSources ?? {}));
  r.post('/api/title-sources', wrap((req, res) => {
    const b = bodyObj<{ key?: string; imdb?: string; tmdb?: string; host?: string; siteUrl?: string; pageUrl?: string; qualityHeight?: number; qualityLabel?: string }>(req);
    const host = String(b.host ?? '');
    const keys = [b.key, b.imdb, b.tmdb].filter((k): k is string => Boolean(k && String(k).trim()));
    if (!keys.length || !host.trim()) fail(400, 'key and host required');
    for (const k of keys) {
      deps.upsertTitleSource(String(k), {
        host,
        siteUrl: b.siteUrl ? String(b.siteUrl) : undefined,
        pageUrl: b.pageUrl ? String(b.pageUrl) : undefined,
        qualityHeight: Number(b.qualityHeight ?? 0) || undefined,
        qualityLabel: b.qualityLabel ? String(b.qualityLabel) : undefined
      });
    }
    res.json(ctx.settings.get().titleSources ?? {});
  }));

  r.get('/api/site-rules', (_req, res) => res.json(ctx.settings.get().siteRules ?? {}));
  r.post('/api/site-rules', wrap((req, res) => {
    const b = bodyObj<{ host?: string; adblock?: boolean; nativePlayer?: boolean; warp?: boolean }>(req);
    const host = String(b.host ?? '').trim().toLowerCase();
    if (!host || !isSafeKey(host)) fail(400, 'valid host required');
    ctx.settings.update((s) => {
      const rules = { ...(s.siteRules ?? {}) };
      if (b.adblock === undefined && b.nativePlayer === undefined && b.warp === undefined) delete rules[host];
      else {
        rules[host] = {
          ...(rules[host] ?? {}),
          ...(b.adblock === undefined ? {} : { adblock: Boolean(b.adblock) }),
          ...(b.nativePlayer === undefined ? {} : { nativePlayer: Boolean(b.nativePlayer) }),
          ...(b.warp === undefined ? {} : { warp: Boolean(b.warp) })
        };
        pruneRecord(rules, MAX_SITE_RULES_ENTRIES, host);
      }
      s.siteRules = rules;
    });
    if (b.warp !== undefined) ctx.broadcast('warp:status', warpStatusPayload(ctx));
    res.json(ctx.settings.get().siteRules ?? {});
  }));
  r.post('/api/site-rules/outcome', wrap((req, res) => {
    const b = bodyObj<{ host?: string; ok?: boolean }>(req);
    const host = String(b.host ?? '').trim().replace(/^www\./i, '').toLowerCase();
    if (!host || !isSafeKey(host)) fail(400, 'valid host required');
    const ok = Boolean(b.ok);
    ctx.settings.update((s) => {
      const rules = { ...(s.siteRules ?? {}) };
      const cur = rules[host] ?? {};
      rules[host] = { ...cur, wins: (Number(cur.wins ?? 0) || 0) + (ok ? 1 : 0), fails: (Number(cur.fails ?? 0) || 0) + (ok ? 0 : 1), lastOutcomeAt: Date.now() };
      pruneRecord(rules, MAX_SITE_RULES_ENTRIES, host, (v) => Number(v?.lastOutcomeAt ?? 0));
      s.siteRules = rules;
    });
    res.json(ctx.settings.get().siteRules ?? {});
  }));

  r.get('/api/sites/prefs', (_req, res) => res.json({ plays: deps.getSitePlaysCounts(), order: ctx.settings.get().siteOrder ?? {} }));
  r.post('/api/sites/played', wrap((req, res) => {
    const b = bodyObj<{ siteUrl?: string; host?: string; title?: string }>(req);
    const stem = siteStem(String(b.siteUrl ?? b.host ?? ''));
    const tk = titleKey(String(b.title ?? ''));
    if (!stem || !isSafeKey(stem) || !tk) fail(400, 'siteUrl (or host) and title required');
    deps.getSitePlaysCounts();
    ctx.settings.update((s) => {
      const plays = { ...(s.sitePlays ?? {}) };
      const existing = Array.isArray(plays[stem]) ? [...plays[stem]] : [];
      if (!existing.includes(tk)) {
        existing.unshift(tk);
        if (existing.length > 200) existing.length = 200;
        plays[stem] = existing;
        pruneRecord(plays, MAX_SITE_PLAYS_ENTRIES, stem);
        s.sitePlays = plays;
      }
    });
    res.json({ plays: deps.getSitePlaysCounts() });
  }));
  r.put('/api/sites/order', wrap((req, res) => {
    const b = bodyObj<{ kind?: string; order?: unknown }>(req);
    const kind = String(b.kind ?? '');
    if (kind !== 'movie' && kind !== 'series' && kind !== 'anime') fail(400, 'kind must be movie, series or anime');
    const clean = Array.isArray(b.order) ? b.order.map((x) => String(x).trim()).filter(Boolean).slice(0, 200) : [];
    ctx.settings.update((s) => {
      const next = { ...(s.siteOrder ?? {}) };
      if (clean.length) next[kind] = clean;
      else delete next[kind];
      s.siteOrder = next;
    });
    res.json({ order: ctx.settings.get().siteOrder ?? {} });
  }));
}
