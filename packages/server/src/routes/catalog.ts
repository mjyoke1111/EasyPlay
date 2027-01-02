import type { Router } from 'express';
import { platformsForCountry, rankDeeplinks, type CatalogTitle } from '@easyplay/core';
import { sendPrecompressed } from '../compress';
import {
  fetchStremioAddonCatalogItems,
  probeStremioCatalogAddon,
  type StremioCatalogMediaType
} from '../nuvio-features';
import { resolvePersonPhotos } from '../catalog-people';
import { stremioRoutes } from '../stremio';
import { withTimeoutFallback } from '../util';
import {
  allowLoopbackProxy,
  asType,
  bodyObj,
  cachedCatalog,
  catalogCache,
  compactCard,
  fail,
  getCatalogAddons,
  wrap,
  type RouteDeps
} from './shared';

const MAX_PROBED_CATALOG_ADDONS = 128;

export function mountCatalogRoutes(r: Router, deps: RouteDeps): void {
  const { ctx, catalogResponseCache, probedCatalogAddons } = deps;
  const searchCorpusCache = new Map<string, { at: number; items: CatalogTitle[] }>();

  r.use(stremioRoutes(ctx));

  r.get('/api/catalog/aio/rows', catalogCache, wrap(async (_req, res) => res.json(await ctx.catalog.aio.homeRows())));
  r.post('/api/catalog/aio/validate', wrap(async (req, res) => res.json(await ctx.catalog.aio.validate(String(bodyObj<{ url?: string }>(req).url ?? ''), { allowLoopback: allowLoopbackProxy(req) }))));
  r.get('/api/catalog/:type/rows', catalogCache, wrap((req, res) => {
    const type = asType(req.params.type === 'anime' ? 'series' : req.params.type);
    if (!type) fail(400, 'type must be movie, series or anime');
    res.json(ctx.catalog.rows(req.params.type === 'anime' ? 'anime' : type, String(req.query.country ?? '')));
  }));
  r.get('/api/catalog/:type/list', catalogCache, wrap(async (req, res) => {
    const extra = String(req.query.extra ?? '');
    const country = String(req.query.country ?? '');
    const compact = req.query.compact === '1' || req.query.compact === 'true';
    const fastOnly = req.query.fast === '1' || req.query.fast === 'true';
    const rawSkip = Math.max(0, Math.min(1_000_000, Math.floor(Number(req.query.skip ?? 0) || 0)));
    const isSearch = extra.startsWith('search=');
    const catRev = deps.getCatalogRev();
    const catKey = `list:${req.params.type}|${extra}|${country}|${compact ? 1 : 0}|${rawSkip}|${fastOnly ? 1 : 0}`;
    if (!isSearch && req.query.refresh !== '1') {
      const hit = catalogResponseCache.get(catKey, catRev);
      if (hit) { sendPrecompressed(req, res, hit, 'public, max-age=180, stale-while-revalidate=900'); return; }
    }
    if (req.params.type === 'anime') {
      const skipExtra = rawSkip ? `skip=${rawSkip}` : '';
      let rows: CatalogTitle[];
      if (extra.startsWith('animegenre=')) {
        const [rawGenre, ...rest] = extra.slice('animegenre='.length).split('&');
        const sort = rest.find((x) => x.startsWith('sort='))?.slice(5) ?? 'popular';
        rows = await ctx.catalog.animeGenre(decodeURIComponent(rawGenre), sort, skipExtra);
      } else {
        const key = extra === 'new' ? 'animeNew'
          : extra === 'popular' ? 'animePopular'
          : extra === 'rated' ? 'animeRated'
          : extra === 'classics' ? 'animeClassics'
          : 'animeTrending';
        rows = await ctx.catalog[key](skipExtra);
      }
      const out = compact ? rows.map(compactCard) : rows;
      sendPrecompressed(req, res, catalogResponseCache.set(catKey, out, { rev: catRev }), 'public, max-age=180, stale-while-revalidate=900');
      return;
    }
    const type = asType(req.params.type) ?? fail(400, 'bad type');
    // `extra` may carry its own trailing skip (older callers/deep links). Do
    // not append a second skip that would corrupt the extra parser.
    const hasExtraSkip = /(?:^|&)skip=\d+(?:&|$)/.test(extra);
    const withSkip = rawSkip > 0 && !hasExtraSkip ? (extra ? `${extra}&skip=${rawSkip}` : `skip=${rawSkip}`) : extra;
    const rows = await ctx.catalog.list(type, withSkip, country, { fastOnly });
    if (rows === null) throw new Error('Catalog temporarily unavailable');
    const out = compact ? rows.map(compactCard) : rows;
    const skipEmptyCache = out.length === 0;
    if (!isSearch && !skipEmptyCache) {
      sendPrecompressed(req, res, catalogResponseCache.set(catKey, out, { rev: catRev }), 'public, max-age=180, stale-while-revalidate=900');
    } else {
      res.setHeader('Cache-Control', 'no-store');
      res.json(out);
    }
  }));

  r.get('/api/catalog/people/photos', catalogCache, wrap(async (req, res) => {
    const rawNames = String(req.query.names ?? '');
    const names = rawNames.split(/[|,]/).map((s) => s.trim()).filter(Boolean).slice(0, 12);
    if (!names.length) { res.json({}); return; }
    res.json(await resolvePersonPhotos(ctx.dispatcher, names));
  }));
  r.get('/api/catalog/:type/cast/:id', catalogCache, wrap(async (req, res) => {
    const type = asType(req.params.type) ?? fail(400, 'bad type');
    const rawNames = String(req.query.names ?? '');
    const names = rawNames.split(/[|,]/).map((s) => s.trim()).filter(Boolean).slice(0, 16);
    const catRev = deps.getCatalogRev();
    const key = `cast:${type}|${req.params.id}|${names.slice(0, 6).join(',')}`;
    await cachedCatalog(
      req,
      res,
      catalogResponseCache,
      key,
      () => ctx.catalog.castMeta(type, req.params.id, names),
      'public, max-age=600, stale-while-revalidate=3600',
      catRev
    );
  }));
  r.get('/api/catalog/:type/meta/:id', catalogCache, wrap(async (req, res) => {
    const type = asType(req.params.type) ?? fail(400, 'bad type');
    const country = String(req.query.country ?? '');
    const catRev = deps.getCatalogRev();
    const key = `meta:${type}|${req.params.id}|${country}`;
    await cachedCatalog(req, res, catalogResponseCache, key, async () => {
      const meta = await ctx.catalog.meta(type, req.params.id, country);
      if (!meta) fail(404, 'title not found');
      return meta;
    }, 'public, max-age=180, stale-while-revalidate=900', catRev);
  }));
  r.get('/api/catalog/:type/similar/:id', catalogCache, wrap(async (req, res) => {
    const type = asType(req.params.type) ?? fail(400, 'bad type');
    const country = String(req.query.country ?? '');
    const key = `similar:${type}|${req.params.id}|${country}`;
    await cachedCatalog(req, res, catalogResponseCache, key, () => ctx.recs.like(type, req.params.id, country));
  }));
  r.get('/api/catalog/:type/recs/:id', catalogCache, wrap(async (req, res) => {
    const type = asType(req.params.type) ?? fail(400, 'bad type');
    const country = String(req.query.country ?? '');
    const key = `recs:${type}|${req.params.id}|${country}`;
    await cachedCatalog(req, res, catalogResponseCache, key, async () => {
      const meta = await ctx.catalog.meta(type, req.params.id, country);
      return meta ? await ctx.recs.rows(meta, country) : [];
    });
  }));

  r.get('/api/catalog/search', catalogCache, wrap(async (req, res) => {
    const q = String(req.query.q ?? '').trim();
    if (!q) { res.json([]); return; }
    const rawSkip = Math.max(0, Math.min(1_000_000, Math.floor(Number(req.query.skip ?? 0) || 0)));
    const country = String(req.query.country ?? '');
    const enc = encodeURIComponent(q);
    const corpusKey = `${q.toLowerCase()}|${country}`;
    const cached = searchCorpusCache.get(corpusKey);
    let corpus = cached && Date.now() - cached.at < 90_000 ? cached : null;
    if (!corpus) {
      const allowLoopback = allowLoopbackProxy(req);
      const searchAddonCatalogs = async () => {
        const addons = await getCatalogAddons(ctx, deps, allowLoopback, 24, 6);
        const searchRefs = addons?.search ?? [];
        if (!searchRefs.length) return [];
        const batches = await Promise.all(
          searchRefs.slice(0, 4).map((ref) =>
            fetchStremioAddonCatalogItems(ref.addonUrl, ref.type, ref.id, ctx.dispatcher, {
              allowLoopback, extra: `search=${enc}`, timeoutMs: 850
            }).catch(() => [])
          )
        );
        return batches.flat();
      };
      const [movies, series, animeIds, addonHits] = await Promise.all([
        ctx.catalog.list('movie', `search=${enc}`, country),
        ctx.catalog.list('series', `search=${enc}`, country),
        withTimeoutFallback(ctx.catalog.animeTrending().catch(() => [] as never[]), 700, [] as never[]),
        withTimeoutFallback(searchAddonCatalogs(), 900, [])
      ]);
      if (movies === null || series === null) throw new Error('Catalog temporarily unavailable');
      const qLower = q.toLowerCase();
      const animeHits = animeIds.filter((t) => t.name.toLowerCase().includes(qLower)).map((t) => ({ ...t, anime: true }));
      const seen = new Set<string>();
      const merged: CatalogTitle[] = [];
      for (const item of [...(movies ?? []), ...(series ?? []), ...animeHits, ...addonHits]) {
        const k = `${item.type}:${item.id}`;
        if (seen.has(k)) continue;
        seen.add(k);
        merged.push(item);
      }
      corpus = { at: Date.now(), items: merged };
      if (merged.length > 0) {
        searchCorpusCache.set(corpusKey, corpus);
        if (searchCorpusCache.size > 64) searchCorpusCache.delete(searchCorpusCache.keys().next().value as string);
      }
    }
    // Full finite corpus when skip is absent/0; skip > 0 slices the same cached corpus.
    res.json(rawSkip > 0 ? corpus.items.slice(rawSkip, rawSkip + 50) : corpus.items);
  }));
  r.get('/api/catalog/platforms', catalogCache, (req, res) => res.json(platformsForCountry(String(req.query.country ?? ''))));
  r.get('/api/catalog/platform/:id/list', catalogCache, wrap(async (req, res) => {
    const type = asType(String(req.query.type ?? 'movie')) ?? 'movie';
    const skip = Math.max(0, Math.min(1_000_000, Math.floor(Number(req.query.skip ?? 0) || 0)));
    const genre = String(req.query.genre ?? '');
    const country = String(req.query.country ?? '');
    const key = `plat:${req.params.id}:${type}:${skip}:${genre}:${country}`;
    await cachedCatalog(req, res, catalogResponseCache, key, () => ctx.catalog.platformList(type, req.params.id, skip, genre, country));
  }));
  r.get('/api/catalog/brands/:platform', catalogCache, wrap(async (req, res) => {
    const key = `brands:${req.params.platform}`;
    await cachedCatalog(req, res, catalogResponseCache, key, () => ctx.catalog.brands(req.params.platform));
  }));

  r.post('/api/addons/catalog/probe', wrap(async (req, res) => {
    const b = bodyObj<{ url?: string }>(req);
    const out = await probeStremioCatalogAddon(String(b.url ?? ''), ctx.dispatcher, { allowLoopback: allowLoopbackProxy(req) });
    if (out.ok && out.root) {
      if (probedCatalogAddons.size >= MAX_PROBED_CATALOG_ADDONS && !probedCatalogAddons.has(out.root)) {
        const oldest = probedCatalogAddons.values().next().value;
        if (oldest !== undefined) probedCatalogAddons.delete(oldest);
      }
      probedCatalogAddons.add(out.root);
    }
    res.json(out);
  }));
  r.get('/api/addons/catalogs', wrap(async (req, res) => {
    const cached = await getCatalogAddons(ctx, deps, allowLoopbackProxy(req));
    res.json(cached?.data ?? []);
  }));
  r.get('/api/addons/catalog/items', catalogCache, wrap(async (req, res) => {
    const addon = String(req.query.addon ?? '').trim().replace(/\/+$/, '').replace(/\/manifest\.json$/i, '');
    const configured = new Set((ctx.settings.get().catalogAddons ?? []).map((a) => a.url.replace(/\/+$/, '').replace(/\/manifest\.json$/i, '')));
    if (!addon || (!configured.has(addon) && !probedCatalogAddons.has(addon))) fail(403, 'catalog addon not configured');
    const rawType = String(req.query.type ?? 'movie').toLowerCase().trim();
    const type: StremioCatalogMediaType =
      rawType === 'series' || rawType === 'anime' || rawType === 'tv' || rawType === 'channel' ? rawType : 'movie';
    const catId = String(req.query.id ?? '').trim();
    const extra = req.query.extra ? String(req.query.extra).trim() : undefined;
    res.json(await fetchStremioAddonCatalogItems(addon, type, catId, ctx.dispatcher, { allowLoopback: allowLoopbackProxy(req), extra }));
  }));

  r.get('/api/skip-times', wrap(async (req, res) => {
    res.json(await ctx.catalog.skipTimes({
      tmdb: req.query.tmdb ? String(req.query.tmdb) : undefined,
      imdb: req.query.imdb ? String(req.query.imdb) : undefined,
      season: req.query.season ? Number(req.query.season) : undefined,
      episode: req.query.episode ? Number(req.query.episode) : undefined,
      anime: req.query.anime === '1' || req.query.anime === 'true'
    }));
  }));
  r.get('/api/deeplinks', catalogCache, wrap(async (req, res) => {
    const type = asType(String(req.query.type ?? 'movie')) ?? 'movie';
    const anime = req.query.anime === '1' || req.query.anime === 'true';
    const sites = await ctx.catalog.resolveDeeplinks(
      String(req.query.tmdb ?? ''), type, Number(req.query.season ?? 1), Number(req.query.episode ?? 1), anime, String(req.query.imdb ?? '')
    );
    const s = ctx.settings.get();
    const favs = ctx.favorites.get().filter((f) => f.kind === 'site' || f.kind === 'source').map((f) => f.url);
    const ranked = rankDeeplinks(sites, s.siteRules ?? {}, {
      sitePlays: s.sitePlays,
      siteOrder: s.siteOrder?.[anime ? 'anime' : type],
      favorites: favs,
      hostStats: ctx.racer?.getHostStats?.()
    });
    if (ctx.racer?.probeHosts && ranked.length > 0) {
      const probeList = ranked.slice(0, 12);
      if (probeList.length > 0) {
        void ctx.racer.probeHosts(probeList, { allowLoopback: allowLoopbackProxy(req) }).catch(() => undefined);
      }
    }
    res.json(ranked);
  }));
  r.get('/api/deeplinks/hosts', catalogCache, wrap(async (_req, res) => res.json(await ctx.catalog.deeplinkHosts())));

  r.get('/api/mdblist/status', (_req, res) => res.json(ctx.mdblist?.status() ?? { configured: false }));
  r.post('/api/mdblist/batch', wrap(async (req, res) => {
    const rawIds = bodyObj<{ ids?: unknown }>(req).ids;
    const ids = Array.isArray(rawIds) ? rawIds.map((x) => String(x ?? '')).slice(0, 200) : [];
    res.json(await (ctx.mdblist?.batchRatings(ids) ?? Promise.resolve({ configured: false, ratings: {} })));
  }));
  r.get('/api/mdblist/ratings/:type/:id', catalogCache, wrap(async (req, res) => {
    const type = asType(req.params.type) ?? 'movie';
    const tmdb = req.query.tmdb ? String(req.query.tmdb) : undefined;
    res.json((await ctx.mdblist?.ratings(req.params.id, type, tmdb)) ?? null);
  }));
  r.get('/api/mdblist/lists', wrap(async (_req, res) => res.json(await (ctx.mdblist?.userLists() ?? Promise.resolve([])))));
  r.get('/api/mdblist/lists/:id', catalogCache, wrap(async (req, res) => res.json(await (ctx.mdblist?.listItems(req.params.id) ?? Promise.resolve([])))));

  r.get('/api/sports/events', wrap(async (req, res) => {
    res.json(await ctx.events.list(
      String(req.query.country ?? ''),
      req.query.refresh === '1' || req.query.refresh === 'true',
      { allowLoopback: allowLoopbackProxy(req) }
    ));
  }));
  r.get('/api/sports/channels', (req, res) => res.json({ channels: deps.readSportsChannels(String(req.query.country ?? '')) }));
}
