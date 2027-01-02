import type { Request, Router } from 'express';
import {
  EASYPLAY_INDEX_URL,
  EASYPLAY_SITES_URL,
  buildSearchUrl,
  detectStreamType,
  hostOf,
  inferHeightFromTextLoose,
  normalizeCatalog,
  parseHlsMaster,
  parseM3U,
  pickBestHlsVariant,
  type IptvPlaylist,
  type SiteSource,
  type SourceIndex
} from '@easyplay/core';
import { extractFromPage } from '../extract';
import { isNuvioPluginManifestObject, normalizeNuvioPluginUrl } from '../nuvio-plugins';
import { SsrfError } from '../ssrf';
import { normalizeStreamAddonUrl, probeStreamAddonManifest } from '../streamaddon';
import { fetchBuffer, isBlockedProxyTarget } from '../util';
import {
  HttpError,
  allowLoopbackProxy,
  assertAllowedProxyTarget,
  bodyObj,
  enableDefaultSources,
  fail,
  upsertNuvioPlugin,
  wrap,
  type RouteDeps
} from './shared';

export function mountSourcesRoutes(r: Router, deps: RouteDeps): void {
  const { ctx, nuvioSvc } = deps;

  r.get('/api/sources', (_req, res) => {
    const list = ctx.sources.get();
    res.json(ctx.profiles?.list().active.kids ? list.filter((s) => !s.adult) : list);
  });
  r.post('/api/sources', wrap((req, res) => {
    const body = req.body as Partial<SiteSource>;
    if (!body.name || !body.url || !/^https?:\/\//i.test(body.url)) fail(400, 'name and http(s) url required');
    const src: SiteSource = {
      id: `src-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      name: body.name, url: body.url, category: body.category ?? 'other',
      language: body.language, search: body.search, enabled: true, addedAt: new Date().toISOString()
    };
    ctx.sources.update((list) => list.push(src));
    ctx.events.clear();
    ctx.catalog.clearDeeplinks();
    res.status(201).json(src);
  }));
  r.delete('/api/sources/:id', (req, res) => {
    let removed: SiteSource | undefined;
    ctx.sources.update((list) => {
      const i = list.findIndex((s) => s.id === req.params.id);
      if (i >= 0) removed = list.splice(i, 1)[0];
    });
    if (removed) { deps.syncPlaylistSource(removed, 'remove'); ctx.events.clear(); ctx.catalog.clearDeeplinks(); }
    res.status(removed ? 204 : 404).end();
  });
  r.post('/api/sources/import', wrap(async (req, res) => {
    const { url, preset } = bodyObj<{ url?: string; preset?: string }>(req);
    const allowLoopback = allowLoopbackProxy(req);
    if (url) assertAllowedProxyTarget(req, url);
    const targets = [...(url ? [url] : []), ...(preset === 'easyplay' || preset === 'default' || !url ? [EASYPLAY_INDEX_URL, EASYPLAY_SITES_URL] : [])];
    const existing = new Set(ctx.sources.get().map((s) => `${s.name}|${new URL(s.url).hostname}`));
    let imported = 0;
    for (const target of targets) {
      try {
        const text = (await fetchBuffer(target, { dispatcher: ctx.dispatcher, allowLoopback })).body.toString('utf8');
        let parsed: unknown;
        try { parsed = JSON.parse(text); } catch {
          parsed = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#')).map((line) => {
            const [label = '', u = ''] = line.split('|');
            const tag = label.trim().toLowerCase();
            return {
              name: label.replace(/^@/, ''), url: u.trim(),
              category: tag.startsWith('@deeplinks') ? 'movies' : tag.startsWith('@events') ? 'sports' : 'other',
              ...(tag.startsWith('@events') ? { type: 'events' } : {})
            };
          });
        }
        for (const src of normalizeCatalog(parsed)) {
          const dedupeKey = `${src.name}|${new URL(src.url).hostname}`;
          if (existing.has(dedupeKey)) continue;
          existing.add(dedupeKey);
          ctx.sources.update((list) => list.push(src));
          imported++;
        }
      } catch (err) {
        ctx.log.warn({ err, target }, 'source import failed for target');
      }
    }
    if (imported) ctx.events.clear();
    res.json({ imported, sources: ctx.sources.get() });
  }));
  r.post('/api/sources/search-url', wrap((req, res) => {
    const { sourceId, query } = bodyObj<{ sourceId?: string; query?: string }>(req);
    const src = ctx.sources.get().find((s) => s.id === sourceId);
    if (!src || !query) fail(400, 'sourceId and query required');
    res.json({ url: buildSearchUrl(src, query) });
  }));
  r.get('/api/sources/sites', wrap(async (req, res) => {
    const force = req.query.refresh === '1' || req.query.refresh === 'true';
    try {
      const parsed = await deps.readSitesDirectory(force);
      if (Object.keys(parsed.rows ?? {}).length > 0 || Object.keys(parsed.languages ?? {}).length > 0) {
        res.setHeader('Cache-Control', 'public, max-age=120, stale-while-revalidate=600');
      }
      res.json(parsed);
    } catch (err) {
      fail(502, (err as Error).message);
    }
  }));
  r.post('/api/sources/import-index', wrap(async (req, res) => {
    ctx.catalog.clearFailedCache();
    ctx.catalog.clearMemo();
    const url = String(bodyObj<{ url?: string }>(req).url ?? EASYPLAY_INDEX_URL);
    const allowLoopback = allowLoopbackProxy(req);
    assertAllowedProxyTarget(req, url);
    const idx = JSON.parse((await fetchBuffer(url, { dispatcher: ctx.dispatcher, timeoutMs: 20000, allowLoopback })).body.toString('utf8')) as {
      sources?: Array<Record<string, unknown>>;
    };
    const adultOn = Boolean(ctx.settings.get().showAdult);
    let added = 0;
    for (const o of idx.sources ?? []) {
      const e = {
        id: `cat-${String(o.id ?? o.url)}`, name: String(o.name ?? o.id ?? o.url), url: String(o.url ?? ''),
        category: String(o.type ?? 'other'), type: String(o.type ?? 'playlist'),
        description: o.description ? String(o.description) : undefined, adult: Boolean(o.adult),
        enabled: true, addedAt: new Date().toISOString()
      } as unknown as SiteSource;
      if (!e.url.startsWith('http') || (e.adult && !adultOn)) continue;
      let pushed = false;
      ctx.sources.update((list) => { if (!list.some((s) => s.id === e.id)) { list.push(e); pushed = true; } });
      if (pushed) { deps.syncPlaylistSource(e, 'add'); added++; }
    }
    res.json({ imported: added, sources: ctx.sources.get() });
  }));

  r.post('/api/sources/import-bundle', wrap(async (req, res) => {
    const rawUrl = String(bodyObj<{ url?: string }>(req).url ?? '').trim();
    const target = normalizeNuvioPluginUrl(rawUrl);
    if (!/^https?:\/\//i.test(target)) fail(400, 'Enter a valid http(s)://, stremio://, or nuvio:// URL');
    const allowLoopback = allowLoopbackProxy(req);
    const topBlocked = isBlockedProxyTarget(target, { allowLoopback });
    if (topBlocked) fail(403, `blocked target URL: ${topBlocked}`);

    const added = { streamAddons: 0, catalogAddons: 0, subtitleAddons: 0, nuvioPlugins: 0, aio: false, subtitleAddon: false, playlists: 0, indexes: 0 };
    const notes: string[] = [];

    const addStreamAddon = (u: string): void => {
      const root = normalizeStreamAddonUrl(u);
      if (!/^https?:\/\//i.test(root)) return;
      const cur = Array.isArray(ctx.settings.get().streamAddons) ? [...ctx.settings.get().streamAddons!] : [];
      if (!cur.includes(root) && cur.length < 24) {
        ctx.settings.update((s) => { s.streamAddons = [...cur, root]; });
        added.streamAddons += 1;
      }
    };
    const addCatalogAddon = (u: string, name: string): void => {
      const root = normalizeStreamAddonUrl(u);
      if (!/^https?:\/\//i.test(root)) return;
      const cur = Array.isArray(ctx.settings.get().catalogAddons) ? [...ctx.settings.get().catalogAddons!] : [];
      if (!cur.some((a) => normalizeStreamAddonUrl(a.url) === root) && cur.length < 16) {
        ctx.settings.update((s) => { s.catalogAddons = [...cur, { url: root, name: name || hostOf(root, 'Catalog Addon'), enabled: true }]; });
        deps.setCatalogAddonsCache(null);
        added.catalogAddons += 1;
      }
    };
    const addSubtitleAddon = (u: string): void => {
      const root = normalizeStreamAddonUrl(u);
      if (!/^https?:\/\//i.test(root)) return;
      const manifestUrl = `${root}/manifest.json`;
      const curList = Array.isArray(ctx.settings.get().subtitleAddons) ? [...ctx.settings.get().subtitleAddons!] : [];
      const legacy = ctx.settings.get().subtitleAddon?.trim();
      if (legacy && !curList.some((x) => normalizeStreamAddonUrl(x) === normalizeStreamAddonUrl(legacy))) curList.unshift(legacy);
      if (!curList.some((x) => normalizeStreamAddonUrl(x) === root) && curList.length < 8) {
        curList.push(manifestUrl);
        ctx.settings.update((s) => { s.subtitleAddons = curList; if (!s.subtitleAddon) s.subtitleAddon = manifestUrl; });
        added.subtitleAddons += 1;
        added.subtitleAddon = true;
      }
    };
    const addNuvioPlugin = (probe: { kind?: 'repo' | 'script'; name?: string; url?: string; scrapers?: import('@easyplay/core').NuvioPluginConfig['scrapers'] }): void => {
      if (upsertNuvioPlugin(ctx, nuvioSvc, probe).added) added.nuvioPlugins += 1;
    };
    const addM3uPlaylist = async (name: string, plUrl: string, kind: IptvPlaylist['kind'] = 'm3u', epgUrl?: string): Promise<void> => {
      if (!/^https?:\/\//i.test(plUrl) || isBlockedProxyTarget(plUrl, { allowLoopback })) return;
      const safeEpg = epgUrl && !isBlockedProxyTarget(epgUrl, { allowLoopback }) ? epgUrl : undefined;
      if (ctx.playlists.get().some((p) => p.url === plUrl)) return;
      const pl: IptvPlaylist = {
        id: `iptv-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        name: name || hostOf(plUrl, 'IPTV Playlist'), kind, url: plUrl, epgUrl: safeEpg, enabled: true, updatedAt: new Date().toISOString()
      };
      ctx.playlists.update((list) => list.push(pl));
      added.playlists += 1;
      await deps.refreshOnePlaylist(pl, allowLoopback).catch(() => undefined);
    };

    if (/^https?:\/\/github\.com\/[^/\s]+\/[^/\s#?]+(?:\.git)?\/?$/i.test(target) || /\.m?js(\?|#|$)/i.test(target)) {
      const probe = await nuvioSvc.probePluginUrl(target, { allowLoopback });
      if (!probe.ok || !probe.scrapers?.length) fail(400, probe.error || 'Could not import Nuvio plugin from that URL');
      addNuvioPlugin(probe);
      res.json({ ok: true, summary: `Nuvio plugin: ${probe.name} (${probe.scrapers.length} scraper${probe.scrapers.length === 1 ? '' : 's'})`, added });
      return;
    }

    const fetched = await fetchBuffer(target, { dispatcher: ctx.dispatcher, timeoutMs: 20000, allowLoopback });
    if (fetched.status >= 400 || !fetched.body.length) fail(502, `URL returned HTTP ${fetched.status}`);
    const text = fetched.body.toString('utf8').trim();

    if (/^#EXTM3U/i.test(text) || /\.m3u8?(\?|$)/i.test(target)) {
      await addM3uPlaylist(hostOf(target, 'IPTV Playlist'), target);
      res.json({ ok: true, summary: added.playlists ? 'Added IPTV playlist' : 'IPTV playlist already added', added });
      return;
    }

    if (!text.startsWith('{') && !text.startsWith('[') && /\bgetStreams\b/.test(text)) {
      const probe = await nuvioSvc.probePluginUrl(target, { allowLoopback });
      if (probe.ok && probe.scrapers?.length) {
        addNuvioPlugin(probe);
        res.json({ ok: true, summary: `Nuvio plugin: ${probe.name} (1 scraper)`, added });
        return;
      }
    }

    let obj: Record<string, unknown>;
    try {
      const parsed = JSON.parse(text);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) fail(400, 'URL must point to a Stremio/Nuvio manifest.json, JS scraper, index.json, M3U, or bundle JSON');
      obj = parsed as Record<string, unknown>;
    } catch (err) {
      if (err instanceof HttpError) throw err;
      fail(400, 'URL did not return valid JSON, a Nuvio JS scraper, or an M3U playlist');
    }

    if (isNuvioPluginManifestObject(obj)) {
      const probe = await nuvioSvc.probePluginUrl(target, { allowLoopback });
      if (!probe.ok || !probe.scrapers?.length) fail(400, probe.error || 'Nuvio manifest contains no valid scrapers');
      addNuvioPlugin(probe);
      res.json({ ok: true, summary: `Nuvio plugin repo: ${probe.name} (${probe.scrapers.length} scraper${probe.scrapers.length === 1 ? '' : 's'})`, added });
      return;
    }

    if (Array.isArray(obj.resources)) {
      const hasRes = (n: string) => (obj.resources as unknown[]).some((x) => x === n || (x && typeof x === 'object' && (x as { name?: unknown }).name === n));
      const addonName = typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim() : hostOf(target, 'Addon');
      const root = normalizeStreamAddonUrl(target);
      if (hasRes('stream')) { addStreamAddon(root); notes.push(`Stream addon: ${addonName}`); }
      if (hasRes('meta') && (!ctx.settings.get().aioUrl || !hasRes('stream'))) {
        ctx.settings.update((s) => { s.aioUrl = root; });
        ctx.catalog.clearMemo();
        added.aio = true;
        notes.push(`AIOMetadata: ${addonName}`);
      }
      if (hasRes('catalog') && (!hasRes('meta') || hasRes('stream'))) { addCatalogAddon(root, addonName); notes.push(`Catalog addon: ${addonName}`); }
      if (hasRes('subtitles')) { addSubtitleAddon(root); notes.push(`Subtitle addon: ${addonName}`); }
      if (!notes.length) fail(400, `${addonName} does not advertise stream, catalog, meta, or subtitle resources`);
      res.json({ ok: true, summary: notes.join(' · '), added });
      return;
    }

    const isBundle = ['streamAddons', 'aioUrl', 'subtitleAddon', 'subtitleAddons', 'catalogAddons', 'nuvioPlugins', 'playlists', 'indexes'].some((k) => k in obj);
    if (isBundle) {
      if (Array.isArray(obj.streamAddons)) for (const u of obj.streamAddons) if (typeof u === 'string') addStreamAddon(u);
      if (typeof obj.aioUrl === 'string' && obj.aioUrl.trim() && !isBlockedProxyTarget(obj.aioUrl.trim().replace(/^(?:stremio|nuvio):\/\//i, 'https://'), { allowLoopback })) {
        const check = await ctx.catalog.aio.validate(obj.aioUrl.trim(), { allowLoopback });
        if (check.ok && check.cleanUrl) { ctx.settings.update((s) => { s.aioUrl = check.cleanUrl; }); ctx.catalog.clearMemo(); added.aio = true; }
      }
      if (typeof obj.subtitleAddon === 'string' && /^(?:https?|stremio|nuvio):\/\//i.test(obj.subtitleAddon.trim())) {
        const subUrl = obj.subtitleAddon.trim().replace(/^(?:stremio|nuvio):\/\//i, 'https://');
        if (!isBlockedProxyTarget(subUrl, { allowLoopback })) {
          ctx.settings.update((s) => { s.subtitleAddon = subUrl; });
          addSubtitleAddon(subUrl);
          added.subtitleAddon = true;
        }
      }
      if (Array.isArray(obj.subtitleAddons)) {
        for (const u of obj.subtitleAddons) if (typeof u === 'string' && !isBlockedProxyTarget(normalizeStreamAddonUrl(u), { allowLoopback })) addSubtitleAddon(u);
      }
      if (Array.isArray(obj.catalogAddons)) {
        for (const c of obj.catalogAddons) {
          const u = typeof c === 'string' ? c : (c && typeof c === 'object' ? String((c as { url?: unknown }).url ?? '') : '');
          const n = c && typeof c === 'object' ? String((c as { name?: unknown }).name ?? '') : '';
          if (u && !isBlockedProxyTarget(normalizeStreamAddonUrl(u), { allowLoopback })) addCatalogAddon(u, n);
        }
      }
      if (Array.isArray(obj.nuvioPlugins)) {
        for (const np of obj.nuvioPlugins) {
          const u = typeof np === 'string' ? np : (np && typeof np === 'object' ? String((np as { url?: unknown }).url ?? '') : '');
          if (!u) continue;
          const pr = await nuvioSvc.probePluginUrl(u, { allowLoopback }).catch(() => null);
          if (pr?.ok) addNuvioPlugin(pr);
        }
      }
      if (Array.isArray(obj.playlists)) {
        for (const p of obj.playlists as Array<Record<string, unknown>>) {
          if (p && typeof p.url === 'string') await addM3uPlaylist(String(p.name ?? ''), p.url, 'm3u', typeof p.epgUrl === 'string' ? p.epgUrl : undefined);
        }
      }
      if (Array.isArray(obj.indexes)) {
        for (const u of obj.indexes) {
          if (typeof u !== 'string' || !/^https?:\/\//i.test(u.trim()) || isBlockedProxyTarget(u.trim(), { allowLoopback })) continue;
          try {
            const idx = await ctx.indexes.add(u.trim(), { allowLoopback });
            enableDefaultSources(idx.sources, deps.addIndexEntry);
            added.indexes += 1;
          } catch { /* skip bad index */ }
        }
      }
      if (added.streamAddons) notes.push(`${added.streamAddons} stream addon${added.streamAddons === 1 ? '' : 's'}`);
      if (added.catalogAddons) notes.push(`${added.catalogAddons} catalog addon${added.catalogAddons === 1 ? '' : 's'}`);
      if (added.nuvioPlugins) notes.push(`${added.nuvioPlugins} Nuvio plugin${added.nuvioPlugins === 1 ? '' : 's'}`);
      if (added.aio) notes.push('AIOMetadata');
      if (added.subtitleAddons || added.subtitleAddon) notes.push('subtitle addon');
      if (added.playlists) notes.push(`${added.playlists} IPTV playlist${added.playlists === 1 ? '' : 's'}`);
      if (added.indexes) notes.push(`${added.indexes} source index${added.indexes === 1 ? '' : 'es'}`);
      res.json({ ok: true, summary: notes.length ? `Imported ${notes.join(', ')}` : 'Everything in this bundle was already configured', added });
      return;
    }

    if (Array.isArray(obj.sources)) {
      const idx = await ctx.indexes.add(target, { allowLoopback });
      const enabledCount = enableDefaultSources(idx.sources, deps.addIndexEntry);
      added.indexes = 1;
      if (enabledCount > 0) { ctx.events.clear(); ctx.catalog.clearDeeplinks(); }
      res.json({ ok: true, summary: `${idx.name}: ${enabledCount || idx.sources.length} sources added`, added });
      return;
    }

    fail(400, 'Unrecognized JSON format — expected a Stremio manifest, easyPLAY bundle, or source index');
  }));

  r.post('/api/extract', wrap(async (req, res) => {
    const { pageUrl } = bodyObj<{ pageUrl?: string }>(req);
    if (!pageUrl || !/^https?:\/\//i.test(pageUrl)) fail(400, 'pageUrl required');
    assertAllowedProxyTarget(req, pageUrl);
    res.json(await extractFromPage(pageUrl, {
      adblock: ctx.settings.get().adblock, dispatcher: ctx.dispatcher, log: ctx.log,
      blocked: (host) => ctx.blocklist.blocked(host), allowLoopback: allowLoopbackProxy(req)
    }));
  }));
  r.post('/api/extract/resolve', wrap(async (req, res) => {
    const { streamUrl } = bodyObj<{ streamUrl?: string }>(req);
    if (!streamUrl) fail(400, 'streamUrl required');
    const type = detectStreamType(streamUrl);
    if (type === 'hls' && /^https?:\/\//i.test(streamUrl)) {
      assertAllowedProxyTarget(req, streamUrl);
      try {
        const variants = parseHlsMaster((await fetchBuffer(streamUrl, { dispatcher: ctx.dispatcher, allowLoopback: allowLoopbackProxy(req) })).body.toString('utf8'), streamUrl);
        if (variants.length) {
          const peak = pickBestHlsVariant(variants);
          const heightOf = (v: { url: string; resolution?: string; bandwidth: number }): number => {
            const rm = /(\d+)x(\d+)/i.exec(v.resolution ?? '');
            if (rm) {
              const w = Number(rm[1]) || 0;
              const h = Number(rm[2]) || 0;
              return Math.max(h, w >= 3800 ? 2160 : w >= 2500 ? 1440 : w >= 1900 ? 1080 : w >= 1260 ? 720 : 0);
            }
            return inferHeightFromTextLoose(v.url);
          };
          const ordered = [...variants].sort((a, b) => {
            if (peak) {
              if (a.url === peak.url && b.url !== peak.url) return -1;
              if (b.url === peak.url && a.url !== peak.url) return 1;
            }
            const ha = heightOf(a);
            const hb = heightOf(b);
            return hb !== ha ? hb - ha : b.bandwidth - a.bandwidth;
          });
          res.json({
            type: 'hls',
            qualities: ordered.map((v) => ({
              url: v.url, label: v.resolution ?? `${Math.round(v.bandwidth / 1000)} kbps`, bandwidth: v.bandwidth
            }))
          });
          return;
        }
      } catch (err) { ctx.log.debug({ err }, 'hls resolve failed, returning plain url'); }
    }
    res.json({ type, qualities: [{ url: streamUrl, label: 'auto' }] });
  }));

  r.get('/api/indexes', (_req, res) => res.json(ctx.indexes.list().map((i) => deps.publicIndex(i))));
  r.post('/api/indexes', wrap(async (req, res) => {
    const body = bodyObj<{ url?: string; enableDefaults?: boolean }>(req);
    const rawIdxUrl = String(body.url ?? '').trim();
    const allowLoopback = allowLoopbackProxy(req);
    if (rawIdxUrl) assertAllowedProxyTarget(req, rawIdxUrl);
    const tryAddM3uAsPlaylist = async (targetUrl: string): Promise<{ kind: 'playlist'; alreadyAdded: boolean; playlist: IptvPlaylist } | null> => {
      if (!/^https?:\/\//i.test(targetUrl)) return null;
      const existing = ctx.playlists.get().find((p) => p.url === targetUrl);
      if (existing) return { kind: 'playlist', alreadyAdded: true, playlist: existing };
      const fetched = await fetchBuffer(targetUrl, { dispatcher: ctx.dispatcher, timeoutMs: 15000, allowLoopback });
      if (fetched.status >= 400 || !fetched.body.length) return null;
      const text = fetched.body.toString('utf8').replace(/^\uFEFF/, '').trimStart();
      if (!/^#EXTM3U\b/i.test(text) && parseM3U(text).length === 0) return null;
      const pl: IptvPlaylist = {
        id: `iptv-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        name: hostOf(targetUrl, 'IPTV Playlist'),
        kind: 'm3u',
        url: targetUrl,
        enabled: true,
        updatedAt: new Date().toISOString()
      };
      ctx.playlists.update((list) => list.push(pl));
      ctx.broadcast('iptv', ctx.playlists.get());
      void deps.refreshOnePlaylist(pl, allowLoopback).then(() => ctx.broadcast('iptv', ctx.playlists.get())).catch(() => undefined);
      return { kind: 'playlist', alreadyAdded: false, playlist: pl };
    };
    if (rawIdxUrl && /\.m3u8?(\?|$)/i.test(rawIdxUrl)) {
      const m3u = await tryAddM3uAsPlaylist(rawIdxUrl).catch(() => null);
      if (m3u) { res.status(m3u.alreadyAdded ? 200 : 201).json(m3u); return; }
    }
    let added: SourceIndex;
    try {
      added = await ctx.indexes.add(rawIdxUrl, { allowLoopback });
    } catch (err) {
      if (err instanceof SsrfError) throw err;
      if (rawIdxUrl) {
        const m3u = await tryAddM3uAsPlaylist(rawIdxUrl).catch(() => null);
        if (m3u) { res.status(m3u.alreadyAdded ? 200 : 201).json(m3u); return; }
      }
      fail(400, (err as Error).message);
    }
    let enabledCount = 0;
    if (body.enableDefaults) {
      enabledCount = enableDefaultSources(added.sources, deps.addIndexEntry);
      if (enabledCount > 0) {
        ctx.events.clear();
        ctx.catalog.clearDeeplinks();
        void ctx.catalog.ensureSitesMeta().catch(() => undefined);
        void ctx.events.refresh(true, { allowLoopback }).catch(() => undefined);
      }
    }
    ctx.offerEvents?.();
    res.status(201).json({ ...deps.publicIndex(added), ...(body.enableDefaults ? { enabledCount } : {}) });
  }));
  r.delete('/api/indexes/:id', (req, res) => res.status(ctx.indexes.remove(req.params.id) ? 204 : 404).end());
  r.post('/api/indexes/:id/refresh', wrap(async (req, res) => {
    ctx.catalog.clearFailedCache();
    ctx.catalog.clearMemo();
    const index = await ctx.indexes.refresh(req.params.id, { allowLoopback: allowLoopbackProxy(req) });
    if (!index) fail(404, 'index not found');
    ctx.offerEvents?.();
    res.json(deps.publicIndex(index));
  }));
  const findIndexEntry = (req: Request) => {
    const index = ctx.indexes.list().find((i) => i.id === req.params.id);
    return index?.sources.find((s) => s.id === req.body?.sourceId) ?? fail(404, 'source not found in that index');
  };
  r.post('/api/indexes/:id/add', wrap((req, res) => {
    const entry = findIndexEntry(req);
    const added = deps.addIndexEntry(entry);
    if (added) {
      if (entry.type === 'events') ctx.events.clear();
      if (entry.type === 'deeplinks') ctx.catalog.clearDeeplinks();
    }
    res.status(added ? 201 : 200).json({ added, sources: ctx.sources.get() });
  }));
  r.post('/api/indexes/:id/remove', wrap((req, res) => {
    const entry = findIndexEntry(req);
    ctx.sources.update((list) => { const at = list.findIndex((s) => s.url === entry.url); if (at >= 0) list.splice(at, 1); });
    deps.syncPlaylistSource(entry, 'remove');
    if (entry.type === 'events') ctx.events.clear();
    if (entry.type === 'deeplinks') ctx.catalog.clearDeeplinks();
    res.json({ removed: true, sources: ctx.sources.get() });
  }));

  r.post('/api/addons/nuvio/probe', wrap(async (req, res) => {
    const b = bodyObj<{ url?: string }>(req);
    res.json(await nuvioSvc.probePluginUrl(String(b.url ?? ''), { allowLoopback: allowLoopbackProxy(req) }));
  }));
  r.post('/api/addons/nuvio/refresh', wrap(async (req, res) => {
    const b = bodyObj<{ id?: string; url?: string }>(req);
    const cur = Array.isArray(ctx.settings.get().nuvioPlugins) ? ctx.settings.get().nuvioPlugins! : [];
    const target = cur.find((p) => (b.id && p.id === b.id) || (b.url && p.url === b.url));
    if (!target) fail(404, 'Nuvio plugin not found');
    const probe = await nuvioSvc.probePluginUrl(target.url, { allowLoopback: allowLoopbackProxy(req) });
    if (!probe.ok || !probe.scrapers?.length) fail(502, probe.error || 'Could not refresh Nuvio plugin');
    const out = upsertNuvioPlugin(ctx, nuvioSvc, { ...probe, url: target.url });
    res.json({ ok: true, plugin: out.plugin });
  }));

  r.post('/api/stream-addons/probe', wrap(async (req, res) => {
    res.json(await probeStreamAddonManifest(String(bodyObj<{ url?: string }>(req).url ?? ''), ctx.dispatcher, { allowLoopback: allowLoopbackProxy(req) }));
  }));
  r.get('/api/adblock/status', (_req, res) => res.json({ domains: ctx.blocklist.size() }));
  r.post('/api/adblock/refresh', wrap(async (_req, res) => res.json({ ok: await ctx.blocklist.refresh(), domains: ctx.blocklist.size() })));
}
