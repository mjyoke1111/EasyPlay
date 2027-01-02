import type { Router } from 'express';
import { defaultAutoPlayProfile, normalizeHomeRows, normalizeNavTabs, normalizeStartTab, platformsForCountry, type CatalogTitle } from '@easyplay/core';
import { sendPrecompressed } from '../compress';
import { isDirectLoopbackRequest } from '../ssrf';
import { compactCard, compactHero, fail, getAccessPin, pinMatches, warpStatusPayload, wrap, type HomeShared, type RouteDeps } from './shared';

const HOME_FRESH_MS = 60_000;
const HOME_STALE_MS = 10 * 60_000;

export function mountHomeRoutes(r: Router, deps: RouteDeps): void {
  const { ctx, debrid, homeCache, homeInflight, homeResponseCache } = deps;

  const buildHomeShared = async (country: string): Promise<HomeShared> => {
    const pMovieNew = ctx.catalog.list('movie', 'new', country).then((x) => x ?? []).catch(() => [] as CatalogTitle[]);
    const pMoviePop = ctx.catalog.list('movie', '', country).then((x) => x ?? []).catch(() => [] as CatalogTitle[]);
    const pSeriesNew = ctx.catalog.list('series', 'new', country).then((x) => x ?? []).catch(() => [] as CatalogTitle[]);
    const pAio = ctx.catalog.aio.homeRows().catch(() => [] as Array<{ type: string; id: string; name: string; extra: string }>);
    const pEvents = ctx.events.list(country, false).catch(() => ({ events: [] as Awaited<ReturnType<typeof ctx.events.list>>['events'], updatedAt: null }));
    const pStudios = ctx.catalog.brands('studios').catch(() => [] as Awaited<ReturnType<typeof ctx.catalog.brands>>);
    const pKids = ctx.catalog.brands('kids').catch(() => [] as Awaited<ReturnType<typeof ctx.catalog.brands>>);
    const pSites = deps.readSitesDirectory(false).catch(() => ({ rows: {}, languages: {} }));

    const assemble = (
      movieNewRaw: CatalogTitle[],
      moviePopularRaw: CatalogTitle[],
      seriesNewRaw: CatalogTitle[],
      aioRows: Array<{ type: string; id: string; name: string; extra: string }>,
      eventsOut: { events: Awaited<ReturnType<typeof ctx.events.list>>['events'] },
      studiosRaw: Awaited<ReturnType<typeof ctx.catalog.brands>>,
      kidsRaw: Awaited<ReturnType<typeof ctx.catalog.brands>>,
      sites: HomeShared['sites']
    ): HomeShared => ({
      hero: movieNewRaw.filter((t) => t.background).slice(0, 6).map(compactHero),
      catalogs: {
        movieNew: movieNewRaw.slice(0, 24).map(compactCard),
        moviePopular: moviePopularRaw.slice(0, 24).map(compactCard),
        seriesNew: seriesNewRaw.slice(0, 24).map(compactCard)
      },
      aioRows,
      sportEvents: (eventsOut.events ?? []).slice(0, 24),
      studioBrands: studiosRaw.slice(0, 12).map(({ id, name, color }) => ({ id, name, color })),
      kidsBrands: kidsRaw.slice(0, 12).map(({ id, name, color }) => ({ id, name, color })),
      sites,
      at: Date.now()
    });

    const storeShared = (entry: HomeShared): void => {
      if (homeCache.size >= 16) {
        const oldest = homeCache.keys().next().value;
        if (oldest !== undefined) homeCache.delete(oldest);
      }
      homeCache.set(country, entry);
    };

    let anyTimedOut = false;
    const trackBudget = <T>(p: Promise<T>, ms: number, fallback: T): Promise<T> => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      return Promise.race([
        p,
        new Promise<T>((resolve) => {
          timer = setTimeout(() => { anyTimedOut = true; resolve(fallback); }, ms);
          timer.unref?.();
        })
      ]).finally(() => { if (timer) clearTimeout(timer); });
    };
    const [movieNewRaw, moviePopularRaw, seriesNewRaw, aioRows, eventsOut, studiosRaw, kidsRaw, sites] = await Promise.all([
      trackBudget(pMovieNew, 2200, []),
      trackBudget(pMoviePop, 2200, []),
      trackBudget(pSeriesNew, 2200, []),
      trackBudget(pAio, 2200, []),
      trackBudget(pEvents, 2200, { events: [] as Awaited<ReturnType<typeof ctx.events.list>>['events'], updatedAt: null }),
      trackBudget(pStudios, 2200, []),
      trackBudget(pKids, 2200, []),
      trackBudget(pSites, 2200, { rows: {}, languages: {} })
    ]);
    const built = assemble(movieNewRaw, moviePopularRaw, seriesNewRaw, aioRows, eventsOut, studiosRaw, kidsRaw, sites);
    const complete = !anyTimedOut && built.catalogs.movieNew.length > 0 && built.catalogs.moviePopular.length > 0 && built.catalogs.seriesNew.length > 0;
    if (complete) {
      storeShared(built);
    } else {
      storeShared({ ...built, at: Date.now() - HOME_FRESH_MS + 3_000 });
      void Promise.all([pMovieNew, pMoviePop, pSeriesNew, pAio, pEvents, pStudios, pKids, pSites])
        .then(([mn, mp, sn, ar, ev, st, kd, si]) => {
          const full = assemble(mn, mp, sn, ar, ev, st, kd, si);
          if (full.catalogs.movieNew.length > 0 || full.catalogs.moviePopular.length > 0 || full.catalogs.seriesNew.length > 0) storeShared(full);
        })
        .catch(() => undefined);
    }
    return built;
  };

  const getHomeShared = (country: string, forceFresh = false): Promise<HomeShared> => {
    const cached = !forceFresh ? homeCache.get(country) : undefined;
    const age = cached ? Date.now() - cached.at : Infinity;
    if (cached && age < HOME_FRESH_MS) return Promise.resolve(cached);
    let inflight = homeInflight.get(country);
    if (!inflight) {
      inflight = buildHomeShared(country).finally(() => homeInflight.delete(country));
      homeInflight.set(country, inflight);
    }
    if (cached && age < HOME_STALE_MS) {
      void inflight.catch(() => undefined);
      return Promise.resolve(cached);
    }
    return inflight;
  };

  r.get('/api/home', wrap(async (req, res) => {
    const country = String(req.query.country ?? '').trim();
    const forceRefresh = req.query.refresh === '1';
    const shared = await getHomeShared(country, forceRefresh);
    const expectedPin = getAccessPin(ctx.settings);
    const providedPin = String(req.header('x-easyplay-pin') ?? req.query.pin ?? '');
    const authBit = !expectedPin || isDirectLoopbackRequest(req) || pinMatches(expectedPin, providedPin) ? 1 : 0;
    const warpStatus = ctx.warp.status();
    const homeKey = `${country}|${expectedPin ? 1 : 0}|${authBit}`;
    const homeRev =
      `${shared.at}|${deps.getHomeSettingsRev()}|${ctx.sources.version}|${ctx.resume.version}|${ctx.favorites.version}|` +
      `${ctx.mylist?.version ?? 0}|${ctx.cont?.version ?? 0}|${ctx.watched?.version() ?? 0}|${ctx.playlists.version}|` +
      `${ctx.iptvState.version}|${ctx.iptvHistory.version}|${warpStatus.running}|${warpStatus.routeState}|${ctx.health.progress().offline}`;

    if (!forceRefresh) {
      const hit = homeResponseCache.get(homeKey, homeRev);
      if (hit) { sendPrecompressed(req, res, hit, 'private, no-cache'); return; }
    }

    const currentSettings = ctx.settings.get();
    const payload = {
      health: deps.buildHealth(req),
      sourceCount: ctx.sources.get().length,
      history: deps.readHistoryList(),
      favorites: ctx.favorites.get(),
      continueList: ctx.library.listContinue(),
      myList: ctx.library.listMyList(),
      watched: ctx.watched?.list() ?? [],
      profile: ctx.profiles?.list().active,
      profilesState: ctx.profiles?.list(),
      warp: warpStatusPayload(ctx),
      debridStatus: debrid.status(),
      homeRows: normalizeHomeRows(currentSettings.homeRows),
      navTabs: normalizeNavTabs(currentSettings.navTabs),
      startTab: normalizeStartTab(currentSettings.startTab, currentSettings.navTabs),
      autoPlayProfile: currentSettings.autoPlayProfile ?? defaultAutoPlayProfile(),
      platforms: platformsForCountry(country),
      hero: shared.hero,
      catalogs: shared.catalogs,
      aioRows: shared.aioRows,
      sportEvents: shared.sportEvents,
      sportChannels: deps.readSportsChannels(country),
      studioBrands: shared.studioBrands,
      kidsBrands: shared.kidsBrands,
      sites: shared.sites
    };
    sendPrecompressed(req, res, homeResponseCache.set(homeKey, payload, { rev: homeRev }), 'private, no-cache');
  }));

  r.delete('/api/data/:what', wrap(async (req, res) => {
    const what = String(req.params.what);
    const cleared: string[] = [];
    const actions: Array<[string, () => void]> = [
      ['favorites', () => ctx.favorites.set([])],
      ['history', () => ctx.resume.set({})],
      ['continue', () => ctx.library.clearContinue()],
      ['mylist', () => { ctx.library.clearMyList(); deps.setCalendarCache(null); }],
      ['watched', () => { ctx.watched?.clear(); deps.setCalendarCache(null); }],
      ['iptv-history', () => ctx.iptvHistory.set([])],
      ['intros', () => ctx.intros.set({})]
    ];
    for (const [name, fn] of actions) if (what === 'all' || what === name) { fn(); cleared.push(name); }
    if (what === 'web') { await ctx.site.clearWebsiteData(); cleared.push('web'); }
    if (!cleared.length) fail(400, 'what must be all, favorites, history, continue, mylist, iptv-history, intros or web');
    res.json({ cleared });
  }));
}
