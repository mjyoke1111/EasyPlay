import { Router, type Request, type Response } from 'express';
import { isSiteVerified4k, type AutoPlayProfile, type TitleSourcePref } from '@easyplay/core';
import { ah } from '../util';
import { isBlockedUrlTarget, isDirectLoopbackRequest } from '../ssrf';
import { HTTP_RE } from './constants';
import type { SiteManager } from './manager';
import type { SiteSession } from './site';
import type { StreamRacer, RaceRequest, RaceDebridStreamInput } from './racer';

export interface SiteRoutesOpts {
  racer?: StreamRacer;
  resolveSticky?: (key: string) => TitleSourcePref | undefined;
  getMaxQuality?: () => number;
  getConcurrency?: () => number | undefined;
  getAutoPlayProfile?: () => AutoPlayProfile | undefined;
  hasDebridProvider?: () => boolean;
  resolveDebridStreams?: (title: string, season?: number, episode?: number, signal?: AbortSignal) => Promise<RaceDebridStreamInput[]>;
}

function parseRaceRequestBody(
  rawBody: unknown,
  opts: SiteRoutesOpts,
  allowLoopback: boolean
): { parsed: RaceRequest | null; blockedError?: string } {
  const b = (rawBody ?? {}) as Record<string, unknown>;
  const rawSites = (Array.isArray(b.sites) ? b.sites : [])
    .filter((s): s is Record<string, unknown> => Boolean(s && typeof (s as { url?: unknown }).url === 'string' && HTTP_RE.test((s as { url: string }).url)))
    .map((s) => {
      const maxHeight = typeof s.maxHeight === 'number' && Number.isFinite(s.maxHeight) && s.maxHeight > 0 ? s.maxHeight : undefined;
      const directExtract = typeof s.directExtract === 'boolean' ? s.directExtract : undefined;
      const catalogCoverage = typeof s.catalogCoverage === 'number' && Number.isFinite(s.catalogCoverage) ? s.catalogCoverage : undefined;
      const tags = Array.isArray(s.tags) ? s.tags.map(String) : undefined;
      const has4k = isSiteVerified4k({
        maxHeight,
        has4k: Boolean(s.has4k),
        directExtract,
        catalogCoverage,
        tags
      });
      return {
        url: String(s.url),
        host: String(s.host || ''),
        search: Boolean(s.search),
        query: s.query ? String(s.query) : undefined,
        has4k,
        ...(typeof maxHeight === 'number' ? { maxHeight } : {}),
        ...(tags ? { tags } : {}),
        ...(typeof s.stable === 'boolean' ? { stable: s.stable } : {}),
        ...(directExtract !== undefined ? { directExtract } : {}),
        ...(typeof s.feedScore === 'number' && Number.isFinite(s.feedScore) ? { feedScore: s.feedScore } : {}),
        ...(typeof s.avgMs === 'number' && Number.isFinite(s.avgMs) ? { avgMs: s.avgMs } : {}),
        ...(catalogCoverage !== undefined ? { catalogCoverage } : {}),
        ...(typeof s.dead === 'boolean' ? { dead: s.dead } : {})
      };
    });
  let firstBlocked: string | undefined;
  const sites = rawSites.filter((s) => {
    const reason = isBlockedUrlTarget(s.url, { allowLoopback });
    if (reason && !firstBlocked) firstBlocked = reason;
    return !reason;
  });
  const rawAddons = Array.isArray(b.streamAddons) ? b.streamAddons.map(String).filter((u) => HTTP_RE.test(u)) : undefined;
  const streamAddons = rawAddons?.filter((u) => {
    const reason = isBlockedUrlTarget(u, { allowLoopback });
    if (reason && !firstBlocked) firstBlocked = reason;
    return !reason;
  });

  let debridStreams: RaceDebridStreamInput[] | undefined;
  if (Array.isArray(b.debridStreams)) {
    debridStreams = [];
    for (const raw of b.debridStreams) {
      if (!raw || typeof raw !== 'object') continue;
      const d = raw as Record<string, unknown>;
      const url = typeof d.url === 'string' ? d.url.trim() : '';
      if (!url) continue;
      if (!HTTP_RE.test(url)) return { parsed: null, blockedError: 'blocked target URL: unsupported protocol' };
      const reason = isBlockedUrlTarget(url, { allowLoopback });
      if (reason) return { parsed: null, blockedError: `blocked target URL: ${reason}` };
      debridStreams.push({
        url,
        label: typeof d.label === 'string' ? d.label : '',
        provider: typeof d.provider === 'string' ? d.provider : '',
        ...(typeof d.sizeBytes === 'number' && Number.isFinite(d.sizeBytes) ? { sizeBytes: d.sizeBytes } : {}),
        ...(d.meta && typeof d.meta === 'object' ? { meta: d.meta as RaceDebridStreamInput['meta'] } : {})
      });
    }
  }

  let sticky: TitleSourcePref | undefined;
  let stickyKey = '';
  for (const k of [b.titleKey, b.imdb, b.tmdb]) {
    if (k && opts.resolveSticky) {
      sticky = opts.resolveSticky(String(k));
      if (sticky) {
        stickyKey = String(k);
        break;
      }
    }
  }
  const sameTargetSticky = Boolean(sticky && (!b.titleKey || stickyKey === b.titleKey));
  const rawPreferredUrl = (b.preferredUrl as string | undefined) || (sameTargetSticky ? sticky?.pageUrl || sticky?.siteUrl : undefined);
  let preferredUrl = rawPreferredUrl;
  if (preferredUrl) {
    const reason = isBlockedUrlTarget(preferredUrl, { allowLoopback });
    if (reason) {
      if (!firstBlocked) firstBlocked = reason;
      preferredUrl = undefined;
    }
  }
  const titleStr = typeof b.title === 'string' ? b.title.trim() : '';
  const hasDebridTarget = Boolean(debridStreams?.length || (titleStr && opts.hasDebridProvider?.()));
  if (!sites.length && !preferredUrl && !(b.imdb || b.tmdb) && !hasDebridTarget) {
    return { parsed: null, blockedError: firstBlocked };
  }
  const autoPlayProfile = (b.autoPlayProfile as AutoPlayProfile | undefined) ?? opts.getAutoPlayProfile?.();
  return {
    parsed: {
      sites,
      title: b.title as string | undefined,
      year: b.year as string | undefined,
      imdb: b.imdb ? String(b.imdb) : undefined,
      tmdb: b.tmdb ? String(b.tmdb) : undefined,
      mediaType: b.mediaType === 'series' ? 'series' : b.mediaType === 'movie' ? 'movie' : undefined,
      season: b.season !== undefined && Number.isFinite(Number(b.season)) && Number(b.season) >= 0 ? Number(b.season) : undefined,
      episode: b.episode !== undefined && Number.isFinite(Number(b.episode)) && Number(b.episode) >= 0 ? Number(b.episode) : undefined,
      ...(b.expectedRuntimeMin !== undefined && Number.isFinite(Number(b.expectedRuntimeMin)) && Number(b.expectedRuntimeMin) > 0
        ? { expectedRuntimeMin: Number(b.expectedRuntimeMin) }
        : {}),
      streamAddons,
      ...(autoPlayProfile ? { autoPlayProfile } : {}),
      ...(debridStreams && debridStreams.length > 0 ? { debridStreams } : {}),
      enumerate: b.enumerate === true,
      manualFirst: Boolean(b.manualFirst),
      minQuality: b.minQuality ? Number(b.minQuality) : undefined,
      onlyQualities: Array.isArray(b.onlyQualities)
        ? b.onlyQualities.map(Number).filter((n) => Number.isFinite(n) && n > 0)
        : undefined,
      maxResults: b.maxResults ? Number(b.maxResults) : undefined,
      cacheKey: b.cacheKey as string | undefined,
      preferredHost: (b.preferredHost as string | undefined) || sticky?.host,
      preferredUrl,
      skipSticky: Boolean(b.skipSticky),
      forceFresh: Boolean(b.forceFresh),
      maxQuality: (b.maxQuality as number | undefined) ?? opts.getMaxQuality?.(),
      concurrency: (b.concurrency as number | undefined) ?? opts.getConcurrency?.(),
      perSiteTimeoutMs: b.perSiteTimeoutMs as number | undefined,
      graceMs: b.graceMs as number | undefined,
      hdSettleMs: b.hdSettleMs as number | undefined,
      raceBudgetMs: b.raceBudgetMs as number | undefined,
      enumerateBudgetMs: b.enumerateBudgetMs ? Number(b.enumerateBudgetMs) : undefined,
      allowLoopback
    }
  };
}

/** HTTP routes driving the server-side Chromium site browser and StreamRacer. */
export function siteRoutes(site: SiteManager, opts: SiteRoutesOpts = {}): Router {
  const r = Router();

  const withSession = (fn: (s: SiteSession, req: Request, res: Response) => Promise<void> | void) =>
    ah(async (req, res) => {
      const s = site.get(String(req.params.id));
      if (!s) {
        res.status(404).json({ error: 'site session not found' });
        return;
      }
      await fn(s, req, res);
    });

  r.get('/api/site/status', (_req, res) => res.json({ available: site.available(), why: site.why(), open: site.list().length }));
  r.post('/api/site/reset', ah(async (_req, res) => {
    await site.resetBrowser();
    res.json({ ok: true, available: site.available() });
  }));

  r.get('/api/site/race/progress', (req, res) => {
    res.json(opts.racer?.activeProgress(req.query.cacheKey ? String(req.query.cacheKey) : undefined) ?? { active: false });
  });
  r.get('/api/site/race/cached', (req, res) => {
    const key = req.query.cacheKey ? String(req.query.cacheKey) : '';
    const maxQuality = req.query.maxQuality !== undefined ? (Number(req.query.maxQuality) || 0) : opts.getMaxQuality?.();
    const hit = key ? opts.racer?.peekCached?.(key, { maxQuality, autoPlayProfile: opts.getAutoPlayProfile?.() }) : null;
    if (hit) res.json({ hit: true, winner: hit.winner, backups: hit.backups });
    else res.json({ hit: false, backups: [] });
  });
  r.get('/api/site/race/stats', (_req, res) => res.json(opts.racer?.getHostStats() ?? {}));
  r.delete('/api/site/race/stats', (_req, res) => {
    opts.racer?.resetHostStats();
    res.status(204).end();
  });
  // Same loopback policy the proxy routes use: a direct loopback caller, or an install that
  // opted in with EASYPLAY_ALLOW_LOOPBACK_PROXY=1 (the end-user QA harness runs its fixture
  // addon on 127.0.0.1). Without this the racer silently drops loopback addons.
  const raceAllowLoopback = (req: Request): boolean =>
    isDirectLoopbackRequest(req) || process.env.EASYPLAY_ALLOW_LOOPBACK_PROXY === '1';

  r.post('/api/site/race/probe', ah(async (req, res) => {
    if (!opts.racer) {
      res.status(503).json({ error: 'Stream racer unavailable' });
      return;
    }
    const body = (req.body ?? {}) as { sites?: unknown; force?: unknown };
    const rawSites = Array.isArray(body.sites) ? body.sites : [];
    const allowLoopback = raceAllowLoopback(req);
    const parsedSites: Array<{ url?: string; host?: string }> = [];
    for (const raw of rawSites) {
      if (!raw || typeof raw !== 'object') continue;
      const o = raw as { url?: unknown; host?: unknown };
      const url = typeof o.url === 'string' ? o.url.trim() : '';
      const host = typeof o.host === 'string' ? o.host.trim() : '';
      if (!url && !host) continue;
      parsedSites.push({ ...(url ? { url } : {}), ...(host ? { host } : {}) });
    }
    const out = await opts.racer.probeHosts(parsedSites, {
      force: body.force === true,
      allowLoopback
    });
    if (!res.writableEnded) res.json(out);
  }));

  const requireRace = (req: Request, res: Response): RaceRequest | null => {
    if (!opts.racer) {
      res.status(503).json({ error: 'Stream racer unavailable' });
      return null;
    }
    const allowLoopback = raceAllowLoopback(req);
    const { parsed, blockedError } = parseRaceRequestBody(req.body, opts, allowLoopback);
    if (!parsed) {
      res.status(blockedError ? 403 : 400).json({ error: blockedError ?? 'sites array with http(s) URLs required' });
      return null;
    }
    // Carry the same loopback policy the body was validated with into the race itself, so
    // tryStreamAddons does not re-filter a loopback addon that was just accepted (the local
    // fixture addon used by the end-user QA harness lives on 127.0.0.1).
    return allowLoopback ? { ...parsed, allowLoopback: true } : parsed;
  };

  const withDebridResolver = (parsed: RaceRequest): RaceRequest => {
    if (
      (parsed.debridStreams && parsed.debridStreams.length > 0) ||
      !parsed.title ||
      !opts.hasDebridProvider?.() ||
      !opts.resolveDebridStreams
    ) {
      return parsed;
    }
    const resolver = opts.resolveDebridStreams;
    const title = parsed.title;
    const season = parsed.season;
    const episode = parsed.episode;
    return {
      ...parsed,
      resolveDebridStreams: (sig) => resolver(title, season, episode, sig).catch(() => [])
    };
  };

  r.post('/api/site/race/warm', ah(async (req, res) => {
    const parsed = requireRace(req, res);
    if (!parsed) return;
    const out = opts.racer!.warmRace(withDebridResolver(parsed));
    if (!res.writableEnded) res.status(202).json(out);
  }));
  r.delete('/api/site/race/warm', (_req, res) => {
    opts.racer?.cancelWarm();
    res.status(204).end();
  });
  r.post('/api/site/race', ah(async (req, res) => {
    const parsed = requireRace(req, res);
    if (!parsed) return;
    const reqAc = new AbortController();
    const onDisconnect = (): void => {
      if (!res.writableEnded) reqAc.abort();
    };
    res.once('close', onDisconnect);
    try {
      const result = await opts.racer!.race({ ...withDebridResolver(parsed), signal: reqAc.signal });
      if (!res.writableEnded) res.json(result);
    } finally {
      res.off('close', onDisconnect);
    }
  }));
  r.delete('/api/site/race/:id', (req, res) => {
    const keep = req.query.keep ? String(req.query.keep) : undefined;
    res.status(opts.racer?.cancel(String(req.params.id), keep) ? 204 : 404).end();
  });

  r.get('/api/site', (_req, res) => res.json(site.list()));
  r.post('/api/site', ah(async (req, res) => {
    const body = (req.body ?? {}) as { url?: string; title?: string; search?: string; year?: string; autoPlay?: boolean };
    const url = String(body.url ?? '').trim();
    if (!HTTP_RE.test(url)) {
      res.status(400).json({ error: 'url must start with http:// or https://' });
      return;
    }
    const allowLoopback = isDirectLoopbackRequest(req);
    const blocked = isBlockedUrlTarget(url, { allowLoopback });
    if (blocked) {
      res.status(403).json({ error: blocked });
      return;
    }
    if (!site.available()) {
      res.status(503).json({ error: site.why() });
      return;
    }
    try {
      res.status(201).json(await site.open({
        url,
        title: body.title,
        search: body.search,
        year: body.year,
        autoPlay: body.autoPlay !== false,
        allowLoopback
      }));
    } catch (err) {
      res.status(502).json({ error: (err as Error).message });
    }
  }));

  r.get('/api/site/:id', withSession((s, _req, res) => { res.json(s.snapshot()); }));
  r.delete('/api/site/:id', ah(async (req, res) => {
    res.status((await site.close(String(req.params.id))) ? 204 : 404).end();
  }));
  r.post('/api/site/:id/navigate', withSession(async (s, req, res) => {
    const url = String((req.body as { url?: string })?.url ?? '');
    if (!HTTP_RE.test(url)) {
      res.status(400).json({ error: 'url must start with http:// or https://' });
      return;
    }
    const allowLoopback = Boolean(s.allowLoopback && isDirectLoopbackRequest(req));
    const blocked = isBlockedUrlTarget(url, { allowLoopback });
    if (blocked) {
      res.status(403).json({ error: blocked });
      return;
    }
    res.json(await s.navigate(url));
  }));
  r.post('/api/site/:id/scan', withSession(async (s, req, res) => {
    await s.scan(String((req.body as { gen?: string })?.gen ?? 'a'));
    res.json(s.snapshot());
  }));
  r.post('/api/site/:id/probe', withSession(async (s, _req, res) => { await s.probe(); res.json(s.snapshot()); }));
  r.post('/api/site/:id/play', withSession(async (s, _req, res) => { await s.play(); res.json(s.snapshot()); }));
  r.post('/api/site/:id/resume-page', withSession(async (s, _req, res) => { await s.resumePage(); res.json(s.snapshot()); }));
  r.post('/api/site/:id/back-from-player', withSession((s, _req, res) => { s.markBackFromPlayer(); res.json(s.snapshot()); }));
  r.post('/api/site/:id/choose', withSession(async (s, req, res) => {
    const { k, label, kind } = (req.body ?? {}) as { k?: string; label?: string; kind?: string };
    if (!k) {
      res.status(400).json({ error: 'k required' });
      return;
    }
    await s.choose(String(k), String(label ?? ''), String(kind ?? 's'));
    res.json(s.snapshot());
  }));
  r.post('/api/site/:id/episode', withSession(async (s, req, res) => {
    const { season, episode } = (req.body ?? {}) as { season?: number; episode?: number };
    await s.episode(Number(season ?? 1), Number(episode ?? 1));
    res.json(s.snapshot());
  }));
  r.post('/api/site/:id/back', withSession(async (s, _req, res) => { await s.back(); res.json(s.snapshot()); }));
  r.post('/api/site/:id/input', withSession(async (s, req, res) => {
    const b = (req.body ?? {}) as { kind?: string; key?: string; x?: number; y?: number; action?: string; value?: string; dx?: number; dy?: number };
    if (b.kind === 'key') await s.key(String(b.key ?? 'Enter'));
    else if (b.kind === 'pointer') await s.pointer(Number(b.x ?? 0), Number(b.y ?? 0), (b.action as 'move' | 'down' | 'up' | 'click' | 'dblclick') ?? 'click');
    else if (b.kind === 'text') await s.text(String(b.value ?? ''));
    else if (b.kind === 'scroll') await s.scroll(Number(b.dx ?? 0), Number(b.dy ?? 0));
    else {
      res.status(400).json({ error: 'unknown input kind' });
      return;
    }
    res.json({ ok: true });
  }));
  r.get('/api/site/:id/frame', withSession(async (s, _req, res) => {
    const frame = await s.frame();
    if (!frame) {
      res.status(502).json({ error: 'no frame available' });
      return;
    }
    res.setHeader('content-type', 'image/jpeg');
    res.setHeader('cache-control', 'no-store');
    res.send(Buffer.from(frame.jpeg, 'base64'));
  }));

  return r;
}
