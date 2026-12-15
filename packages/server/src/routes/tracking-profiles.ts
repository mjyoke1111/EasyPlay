import type { Response, Router } from 'express';
import type { MyListItem, WatchedEntry } from '@easyplay/core';
import { getNativeOps, isNativeLoaded } from '../native';
import { buildEpisodeCalendar } from '../nuvio-features';
import { resolveSafeOrigin } from '../ssrf';
import { bodyObj, fail, trackerPage, wrap, type RouteDeps } from './shared';

export function mountTrackingProfileRoutes(r: Router, deps: RouteDeps): void {
  const { ctx, proxy, watchParty, localMedia, homeResponseCache } = deps;

  r.get('/auth/anilist', (_req, res) => {
    res.type('html').send(`<!doctype html><html><head><meta charset="utf-8"><title>easyPLAY · AniList</title>
<style>body{font-family:system-ui;background:#0f0f14;color:#ececf1;display:flex;align-items:center;justify-content:center;height:100vh;margin:0}
.card{max-width:520px;padding:32px;border-radius:16px;background:#1a1a24;text-align:center}h1{font-size:1.3rem;margin:0 0 10px}p{color:#9a9aa5}</style></head>
<body><div class="card"><h1 id="t">Connecting to AniList…</h1><p id="m">One moment.</p></div>
<script>(async()=>{const t=document.getElementById('t'),m=document.getElementById('m'),token=new URLSearchParams(location.hash.replace(/^#/,'')).get('access_token');
if(!token){t.textContent='No token came back';m.textContent='AniList may have refused the connection. Close this tab and try again.';return}
try{const r=await fetch('/api/tracking/anilist/token',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({token})});if(!r.ok)throw new Error('HTTP '+r.status);t.textContent='AniList connected';m.textContent='You can close this tab — anime episodes now update your AniList progress.';history.replaceState(null,'','/auth/anilist')}
catch(e){t.textContent='Could not save the token';m.textContent=String(e&&e.message?e.message:e)}})()</script></body></html>`);
  });

  const malRedirect = (req: import('express').Request) => `${resolveSafeOrigin(req, ctx.port || ctx.settings.get().port)}/auth/mal/callback`;
  r.get('/auth/mal', (req, res) => {
    const clientId = String(ctx.settings.get().malClientId ?? '').trim();
    const redirectUri = malRedirect(req);
    if (!clientId) {
      res.status(400).send(trackerPage('MyAnimeList needs an app', `Register one at myanimelist.net/apiconfig, paste its client id in Settings → Tracking, and add ${redirectUri} as its redirect URI.`));
      return;
    }
    res.redirect(ctx.tracking.malAuthUrl(clientId, redirectUri));
  });
  r.get('/auth/mal/callback', wrap(async (req, res) => {
    const code = String(req.query.code ?? '');
    if (!code) { res.status(400).send(trackerPage('MyAnimeList did not send a code', 'Close this tab and press Connect again.')); return; }
    try {
      await ctx.tracking.malExchange(code, malRedirect(req), req.query.state ? String(req.query.state) : undefined);
      res.send(trackerPage('MyAnimeList connected', 'You can close this tab — anime episodes now update your MAL progress.'));
    } catch (err) {
      res.status(400).send(trackerPage('Could not connect MyAnimeList', (err as Error).message));
    }
  }));

  r.get('/api/tracking/status', (_req, res) => res.json(deps.trackingSummary()));
  r.post('/api/tracking/simkl/key', (req, res) => { ctx.simkl.setClientId(String(bodyObj<{ clientId?: string }>(req).clientId ?? '')); res.json(ctx.simkl.status()); });
  r.post('/api/tracking/simkl/start', wrap(async (_req, res) => {
    try { res.json(await ctx.simkl.newCode()); } catch (err) { fail(400, (err as Error).message); }
  }));
  r.get('/api/tracking/simkl/poll', wrap(async (_req, res) => res.json({ result: await ctx.simkl.poll() })));
  r.post('/api/tracking/simkl/disconnect', (_req, res) => { ctx.simkl.signOut(); res.json(ctx.simkl.status()); });

  r.post('/api/tracking/punchplay/start', wrap(async (_req, res) => res.json(await ctx.punchplay.newCode())));
  r.get('/api/tracking/punchplay/poll', wrap(async (_req, res) => res.json({ result: await ctx.punchplay.poll() })));
  r.post('/api/tracking/punchplay/scrobble', (req, res) => {
    const b = bodyObj<{ action?: 'start' | 'pause' | 'stop'; imdb?: string; title?: string; type?: 'movie' | 'series'; season?: number; episode?: number; position?: number; duration?: number; session?: string }>(req);
    res.status(204).end();
    if (b.action && b.imdb && b.session) {
      const ep = b.type === 'series' && b.season && b.episode ? [b.season, b.episode] : null;
      ctx.punchplay.scrobble(b.action, b.imdb, b.title ?? '', ep, Number(b.position ?? 0), Number(b.duration ?? 0), b.session);
    }
  });

  r.post('/api/tracking/trakt/start', wrap(async (req, res) => {
    const { clientId, clientSecret } = bodyObj<{ clientId?: string; clientSecret?: string }>(req);
    if (!clientId) fail(400, 'clientId required (create a free app at trakt.tv/oauth/applications)');
    res.json(await ctx.tracking.traktStartPairing(clientId, clientSecret ?? ''));
  }));
  r.get('/api/tracking/trakt/poll', wrap(async (_req, res) => res.json({ result: await ctx.tracking.traktPoll() })));
  r.post('/api/tracking/anilist/token', (req, res) => {
    ctx.settings.update((s) => { s.aniListToken = bodyObj<{ token?: string }>(req).token || undefined; });
    res.status(204).end();
  });
  r.post('/api/tracking/mal/token', (req, res) => {
    const { token, refreshToken } = bodyObj<{ token?: string; refreshToken?: string }>(req);
    ctx.settings.update((s) => {
      s.malToken = token || undefined;
      s.malRefresh = refreshToken || undefined;
      s.malUntil = token ? Date.now() + 2_678_400_000 : undefined;
    });
    res.status(204).end();
  });

  const disconnectors: Record<string, () => void> = {
    trakt: () => ctx.settings.update((s) => { s.traktToken = undefined; s.traktRefresh = undefined; s.traktUntil = undefined; }),
    anilist: () => ctx.settings.update((s) => { s.aniListToken = undefined; }),
    mal: () => ctx.settings.update((s) => { s.malToken = undefined; s.malRefresh = undefined; s.malUntil = undefined; }),
    punchplay: () => ctx.punchplay.signOut()
  };
  for (const [svc, fn] of Object.entries(disconnectors)) {
    r.post(`/api/tracking/${svc}/disconnect`, (_req, res) => { fn(); res.json(deps.trackingSummary()); });
  }

  r.post('/api/tracking/mark', (req, res) => {
    const b = bodyObj<{ imdb?: string; type?: 'movie' | 'series'; season?: number; episode?: number; anime?: boolean; progress?: number; title?: string }>(req);
    res.status(204).end();
    void (async () => {
      const imdb = b.imdb ?? '';
      const progress = b.progress ?? 100;
      const ep = b.type === 'series' && b.season && b.episode ? [b.season, b.episode] : null;
      if (progress >= 80 && imdb.startsWith('tt')) {
        ctx.watched?.mark({ imdb, type: b.type === 'series' ? 'series' : 'movie', season: b.season, episode: b.episode, title: b.title, source: 'local' });
        ctx.broadcast?.('watched', ctx.watched?.list() ?? []);
      }
      if (ctx.tracking.signedInTrakt()) await ctx.tracking.traktScrobble('stop', imdb, ep, progress);
      if (progress >= 80) {
        void ctx.simkl.markWatched({ imdb, type: b.type === 'series' ? 'series' : 'movie', season: b.season, episode: b.episode }).catch(() => undefined);
      }
      if (b.anime && b.imdb) {
        const meta = await ctx.catalog.meta('series', b.imdb).catch(() => null);
        let episodesBefore = 0;
        const sNum = b.season ?? 1;
        const eNum = b.episode ?? 1;
        if (meta) for (const e of meta.episodes) if (e.season < sNum || (e.season === sNum && e.number <= eNum)) episodesBefore++;
        const ids = await ctx.catalog.animeIds(b.imdb, sNum, eNum, episodesBefore);
        if (ids.anilist !== undefined) await ctx.tracking.aniListWatched(Number(ids.anilist), ids.episode);
        if (ids.mal !== undefined) await ctx.tracking.malWatched(Number(ids.mal), ids.episode);
      }
    })().catch((err) => ctx.log.warn({ err }, 'tracking mark failed'));
  });

  r.post('/api/tracking/sync', wrap(async (_req, res) => {
    const providers: string[] = [];
    let importedWatched = 0, importedWatchlist = 0;
    const errors: string[] = [];
    const mergeItems = (w: WatchedEntry[], wl: MyListItem[]) => {
      if (ctx.watched) importedWatched += ctx.watched.merge(w);
      for (const item of wl) {
        if (!ctx.library.hasMyList(item.key)) {
          ctx.library.toggleMyList({ key: item.key, id: item.id, type: item.type, name: item.name, poster: item.poster, year: item.year });
          importedWatchlist += 1;
        }
      }
    };
    if (ctx.tracking.signedInTrakt()) {
      const tr = await ctx.tracking.traktPullSync();
      if (tr.ok) { providers.push('Trakt'); mergeItems(tr.watched, tr.watchlist); }
      else if (tr.error) errors.push(`Trakt: ${tr.error}`);
    }
    if (ctx.simkl.status().connected) {
      const sk = await ctx.simkl.pullSync();
      if (sk.ok) { providers.push('Simkl'); mergeItems(sk.watched, sk.watchlist); }
      else if (sk.error) errors.push(`Simkl: ${sk.error}`);
    }
    if (importedWatched > 0) ctx.broadcast?.('watched', ctx.watched?.list() ?? []);
    if (importedWatchlist > 0) ctx.broadcast?.('mylist', ctx.library.listMyList());
    res.json({ ok: providers.length > 0 || errors.length === 0, providers, importedWatched, importedWatchlist, errors });
  }));

  r.get('/api/watched', (_req, res) => res.json(ctx.watched?.list() ?? []));
  r.post('/api/watched/toggle', wrap(async (req, res) => {
    const b = bodyObj<{ imdb?: string; type?: 'movie' | 'series'; season?: number; episode?: number; title?: string; watched?: boolean }>(req);
    const imdb = String(b.imdb ?? '').trim();
    if (!imdb) fail(400, 'imdb required');
    const type: 'movie' | 'series' = b.type === 'series' ? 'series' : 'movie';
    const result = ctx.watched?.toggle({ imdb, type, season: b.season, episode: b.episode, title: b.title, watched: b.watched, source: 'local' }) ?? { watched: false };
    deps.setCalendarCache(null);
    ctx.broadcast?.('watched', ctx.watched?.list() ?? []);
    if (imdb.startsWith('tt') && (type === 'movie' || (b.season !== undefined && b.episode !== undefined))) {
      if (ctx.tracking.signedInTrakt()) void ctx.tracking.traktMarkWatched(imdb, type, b.season, b.episode, result.watched).catch(() => undefined);
      if (ctx.simkl.status().connected) {
        if (result.watched) void ctx.simkl.markWatched({ imdb, type, title: b.title, season: b.season, episode: b.episode }).catch(() => undefined);
        else void ctx.simkl.removeWatched({ imdb, type, season: b.season, episode: b.episode }).catch(() => undefined);
      }
    }
    res.json({ ...result, list: ctx.watched?.list() ?? [] });
  }));
  r.post('/api/watched/batch', wrap(async (req, res) => {
    const b = bodyObj<{
      imdb?: string; season?: number; title?: string;
      episodes?: Array<number | { season?: number; episode: number; title?: string }>;
      watched?: boolean;
    }>(req);
    const imdb = String(b.imdb ?? '').trim();
    if (!imdb || !Array.isArray(b.episodes) || !b.episodes.length) fail(400, 'imdb and episodes required');
    const watched = b.watched !== false;
    const defSeason = typeof b.season === 'number' && Number.isFinite(b.season) ? b.season : NaN;
    const defTitle = b.title ? String(b.title) : undefined;
    const cleanEps = b.episodes
      .slice(0, 500)
      .map((e) => typeof e === 'number'
        ? { season: defSeason, episode: e, title: defTitle }
        : { season: Number(e?.season ?? defSeason), episode: Number(e?.episode), title: e?.title ? String(e.title) : defTitle }
      )
      .filter((e) => Number.isFinite(e.season) && e.season >= 0 && Number.isFinite(e.episode) && e.episode >= 1);
    const changed = ctx.watched?.setBatch(imdb, 'series', cleanEps, watched) ?? 0;
    deps.setCalendarCache(null);
    ctx.broadcast?.('watched', ctx.watched?.list() ?? []);
    if (imdb.startsWith('tt') && Number.isFinite(defSeason)) {
      if (ctx.tracking.signedInTrakt()) void ctx.tracking.traktMarkWatched(imdb, 'series', defSeason, undefined, watched).catch(() => undefined);
      if (ctx.simkl.status().connected) {
        if (watched) void ctx.simkl.markWatched({ imdb, type: 'series', season: defSeason }).catch(() => undefined);
        else void ctx.simkl.removeWatched({ imdb, type: 'series', season: defSeason }).catch(() => undefined);
      }
    }
    res.json({ ok: true, count: cleanEps.length, changed, watched, list: ctx.watched?.list() ?? [] });
  }));

  r.get('/api/calendar', wrap(async (req, res) => {
    if (!ctx.watched) { res.json([]); return; }
    const profileId = ctx.profiles?.list().activeId ?? 'default';
    const cur = deps.getCalendarCache();
    if (req.query.refresh !== '1' && cur && cur.profileId === profileId && Date.now() - cur.at < 300_000) {
      res.json(cur.data);
      return;
    }
    const data = await buildEpisodeCalendar(ctx.library, ctx.catalog, ctx.watched);
    deps.setCalendarCache({ at: Date.now(), profileId, data });
    res.json(data);
  }));

  const profileMutation = (res: Response, status: number, op: () => Record<string, unknown>): void => {
    if (!ctx.profiles) fail(500, 'profiles unavailable');
    try { res.status(status).json(op()); } catch (err) { fail(400, (err as Error).message); }
  };

  r.get('/api/profiles', (_req, res) => res.json(ctx.profiles?.list() ?? { activeId: 'default', profiles: [] }));
  r.post('/api/profiles', wrap((req, res) => {
    const b = bodyObj<{ name?: string; avatar?: string; color?: string; kids?: boolean }>(req);
    profileMutation(res, 201, () => {
      const created = ctx.profiles!.create({ name: b.name ?? '', avatar: b.avatar, color: b.color, kids: b.kids });
      ctx.broadcast?.('profiles', ctx.profiles!.list());
      return { created, ...ctx.profiles!.list() };
    });
  }));
  r.put('/api/profiles/:id', wrap((req, res) => {
    const b = bodyObj<{ name?: string; avatar?: string; color?: string; kids?: boolean }>(req);
    profileMutation(res, 200, () => {
      const updated = ctx.profiles!.update(req.params.id, b);
      ctx.broadcast?.('profiles', ctx.profiles!.list());
      return { updated, ...ctx.profiles!.list() };
    });
  }));
  r.delete('/api/profiles/:id', wrap((req, res) => {
    profileMutation(res, 200, () => {
      const next = ctx.profiles!.remove(req.params.id);
      ctx.broadcast?.('profiles', next);
      return next as unknown as Record<string, unknown>;
    });
  }));
  r.post('/api/profiles/activate', wrap((req, res) => {
    const b = bodyObj<{ id?: string }>(req);
    profileMutation(res, 200, () => {
      const next = ctx.profiles!.activate(String(b.id ?? 'default'));
      deps.setCalendarCache(null);
      ctx.broadcast?.('profiles', next);
      ctx.broadcast?.('continue', ctx.library.listContinue());
      ctx.broadcast?.('mylist', ctx.library.listMyList());
      ctx.broadcast?.('watched', ctx.watched?.list() ?? []);
      return next as unknown as Record<string, unknown>;
    });
  }));

  r.get('/api/perf', (_req, res) => {
    const mem = process.memoryUsage();
    const proxyStats = proxy.stats();
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      nativeLoaded: isNativeLoaded(),
      nativeOps: getNativeOps(),
      proxy: { ...proxyStats, prewarmHits: proxyStats.prewarmHits ?? 0 },
      homeCache: homeResponseCache.stats(),
      epgPrograms: ctx.iptv.epgTotalCount(),
      iptvChannels: ctx.iptv.totalChannelCount(),
      blocklistSize: ctx.blocklist.size(),
      uptimeSec: Math.floor(process.uptime()),
      watchPartyRooms: watchParty.roomCount(),
      watchPartyMembers: watchParty.memberCount(),
      localMediaItems: localMedia.cachedCount(),
      memoryMB: {
        rss: Number((mem.rss / 1048576).toFixed(1)),
        heapUsed: Number((mem.heapUsed / 1048576).toFixed(1))
      }
    });
  });
}
