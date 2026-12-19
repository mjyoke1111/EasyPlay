import type { Request, Router } from 'express';
import { hostOf, mergeIptvCategories, type EpgProgram, type IptvHistoryEntry, type IptvPin, type IptvPlaylist } from '@easyplay/core';
import { validateStalkerMac } from '../iptv';
import { isMaskedPlaylistPassword, sanitizeIptvPlaylist } from '../sync';
import { isBlockedProxyTarget } from '../util';
import { allowLoopbackProxy, assertAllowedProxyTarget, bodyObj, fail, getAccessPin, persistIptv, wrap, type RouteDeps } from './shared';

export function mountIptvRoutes(r: Router, deps: RouteDeps): void {
  const { ctx, proxy } = deps;

  const handleChannelQuery = (req: Request, playlistIdOverride?: string, fromBody = false) => {
    const src = fromBody ? bodyObj<Record<string, unknown>>(req) : (req.query as Record<string, unknown>);
    const playlistId = String(playlistIdOverride ?? src.playlistId ?? '');
    const q = String(src.q ?? '').trim();
    const group = String(src.group ?? '').trim();
    const language = String(src.language ?? '').trim();
    const country = String(src.country ?? '').trim();
    const show = String(src.show ?? '').trim();
    const rawLimit = Number(src.limit ?? 500);
    const limit = Math.max(1, Math.min(Number.isFinite(rawLimit) && rawLimit > 0 ? Math.floor(rawLimit) : 500, 20000));
    const rawOffset = Number(src.offset ?? 0);
    const offset = Number.isFinite(rawOffset) && rawOffset > 0 ? Math.floor(rawOffset) : 0;
    const check = ctx.health.progress();
    const hideOffline = ctx.settings.get().hideOffline !== false;
    const healthMode: 0 | 1 | 2 | 3 =
      show === 'offline' ? 3 : show === 'working' ? 2 : (hideOffline && show !== 'all') ? 1 : 0;

    const fast = ctx.iptv.queryChannels(playlistId, {
      q, group, language, country, offset, limit, healthMode,
      healthMaskFor: (_pid, chs) => ctx.health.buildMask(chs)
    });
    return {
      groups: fast.groups,
      languages: fast.languages,
      countries: fast.countries,
      countryCounts: fast.countryCounts ?? {},
      channels: fast.channels,
      total: fast.total,
      hidden: fast.hidden ?? 0,
      workingCount: fast.workingCount ?? 0,
      check
    };
  };

  r.get('/api/iptv/playlists', (_req, res) => res.json(ctx.playlists.get().map(sanitizeIptvPlaylist)));
  r.post('/api/iptv/playlists', wrap(async (req, res) => {
    const b = req.body as Partial<IptvPlaylist>;
    if (!b.name || !b.kind) fail(400, 'name and kind required');
    if (b.kind !== 'stalker' && !b.url) fail(400, 'url required');
    if (b.url) assertAllowedProxyTarget(req, String(b.url));
    if (b.epgUrl) assertAllowedProxyTarget(req, String(b.epgUrl));
    let validatedMac = b.mac;
    if (b.kind === 'stalker') {
      try { validatedMac = validateStalkerMac(b.mac); } catch (err) { fail(400, (err as Error).message); }
    }
    const allowLoopback = allowLoopbackProxy(req);
    const id = `iptv-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    if (b.kind === 'stream') {
      const name = b.name || hostOf(String(b.url), 'stream');
      ctx.iptvState.update((state) => { state.channels[id] = [{ id: `${id}:stream`, playlistId: id, name, url: String(b.url), group: 'My streams' }]; });
      const single: IptvPlaylist = { id, name, kind: 'stream', url: b.url, enabled: true, channelCount: 1, updatedAt: new Date().toISOString() };
      ctx.playlists.update((list) => list.push(single));
      persistIptv(ctx);
      res.status(201).json(single);
      return;
    }
    let resolvedPassword = typeof b.password === 'string' ? b.password : undefined;
    if (resolvedPassword && isMaskedPlaylistPassword(resolvedPassword)) {
      const existing = ctx.playlists.get().find((p) => p.url === b.url && p.username === b.username);
      resolvedPassword = existing?.password;
    }
    const playlist: IptvPlaylist = {
      id, name: b.name, kind: b.kind, url: b.url, epgUrl: b.epgUrl,
      username: b.username, ...(resolvedPassword !== undefined ? { password: resolvedPassword } : {}),
      mac: validatedMac, enabled: true, updatedAt: new Date().toISOString()
    };
    ctx.playlists.update((list) => list.push(playlist));
    try {
      const count = await deps.refreshOnePlaylist(playlist, allowLoopback);
      res.status(201).json(sanitizeIptvPlaylist({ ...playlist, channelCount: count }));
    } catch (err) {
      res.status(201).json(sanitizeIptvPlaylist({ ...playlist, error: (err as Error).message }));
    }
  }));
  r.post('/api/iptv/refresh-all', wrap(async (req, res) => {
    const allowLoopback = allowLoopbackProxy(req);
    const due = ctx.playlists.get().filter((p) => p.kind === 'm3u' && p.url);
    const results = await Promise.allSettled(due.map((pl) => deps.refreshOnePlaylist(pl, allowLoopback)));
    let refreshed = 0, channels = 0;
    results.forEach((rItem, i) => {
      if (rItem.status === 'fulfilled') { refreshed += 1; channels += rItem.value; }
      else ctx.log.warn({ err: rItem.reason, playlist: due[i].id }, 'playlist refresh failed');
    });
    res.json({ refreshed, channels, playlists: ctx.playlists.get().map(sanitizeIptvPlaylist) });
  }));
  r.post('/api/iptv/playlists/:id/refresh', wrap(async (req, res) => {
    const playlist = ctx.playlists.get().find((p) => p.id === req.params.id) ?? fail(404, 'playlist not found');
    if (playlist.url) assertAllowedProxyTarget(req, playlist.url);
    if (playlist.epgUrl) assertAllowedProxyTarget(req, playlist.epgUrl);
    const channelCount = playlist.kind === 'stream'
      ? ctx.iptv.channelsFor(playlist.id).length
      : await deps.refreshOnePlaylist(playlist, allowLoopbackProxy(req));
    res.json({ ok: true, channelCount });
  }));
  r.delete('/api/iptv/playlists/:id', (req, res) => {
    ctx.playlists.set(ctx.playlists.get().filter((p) => p.id !== req.params.id));
    ctx.iptv.clearPlaylist(req.params.id);
    persistIptv(ctx);
    res.status(204).end();
  });

  r.get('/api/iptv/channels', (req, res) => res.json(handleChannelQuery(req)));
  r.get('/api/iptv/:id/channels', (req, res) => res.json(handleChannelQuery(req, String(req.params.id ?? ''))));
  r.post('/api/iptv/channels/query', (req, res) => res.json(handleChannelQuery(req, undefined, true)));

  r.post('/api/iptv/prewarm', wrap((req, res) => {
    const b = bodyObj<{ urls?: Array<{ url?: string; headers?: Record<string, string> }> }>(req);
    const list = Array.isArray(b.urls) ? b.urls.slice(0, 4) : [];
    const pin = getAccessPin(ctx.settings);
    const allowLoopback = allowLoopbackProxy(req);
    let warmed = 0;
    let firstBlocked: string | null = null;
    for (const item of list) {
      const targetUrl = typeof item?.url === 'string' ? item.url.trim() : '';
      if (!/^https?:\/\//i.test(targetUrl)) continue;
      const blocked = isBlockedProxyTarget(targetUrl, { allowLoopback });
      if (blocked) { if (!firstBlocked) firstBlocked = blocked; continue; }
      const cleanHdrs: Record<string, string> = {};
      if (item.headers && typeof item.headers === 'object' && !Array.isArray(item.headers)) {
        for (const [k, v] of Object.entries(item.headers)) {
          if (typeof v === 'string' && v.trim() && !/[\r\n]/.test(v)) cleanHdrs[k.toLowerCase()] = v.trim();
        }
      }
      proxy.prewarm(targetUrl, cleanHdrs, pin, { allowLoopback });
      warmed += 1;
    }
    if (warmed === 0 && firstBlocked) fail(403, `blocked target URL: ${firstBlocked}`);
    res.json({ warmed });
  }));

  r.post('/api/iptv/working', wrap((req, res) => {
    const id = String(bodyObj<{ id?: string }>(req).id ?? '').trim();
    if (!id) fail(400, 'id required');
    ctx.health.markWorking(id);
    res.json({ ok: true });
  }));
  r.get('/api/iptv/check', (_req, res) => res.json(ctx.health.progress()));
  r.post('/api/iptv/check', (req, res) => {
    if (ctx.health.progress().running) { res.json({ started: false, ...ctx.health.progress() }); return; }
    const b = bodyObj<{ playlistId?: string; onlyUnchecked?: boolean }>(req);
    const onlyUnchecked = Boolean(b.onlyUnchecked);
    if (onlyUnchecked && ctx.settings.get().hideOffline === false) {
      res.json({ started: false, ...ctx.health.progress() });
      return;
    }
    const playlistId = String(b.playlistId ?? '');
    const channels = playlistId ? ctx.iptv.channelsFor(playlistId) : ctx.iptv.allChannels();
    const kinds = Object.fromEntries(ctx.playlists.get().map((p) => [p.id, p.kind]));
    void ctx.health.check(channels, kinds, { allowLoopback: allowLoopbackProxy(req), onlyUnchecked }).catch(() => undefined);
    const prog = ctx.health.progress();
    res.json({ started: prog.running, ...prog });
  });
  r.get('/api/iptv/offline', (_req, res) => {
    const names = Object.fromEntries(ctx.playlists.get().map((p) => [p.id, p.name]));
    const hidden = ctx.iptv.allChannels().filter((c) => ctx.health.offline(c.id));
    res.json({ total: hidden.length, channels: hidden.slice(0, 500).map((c) => ({ ...c, playlistName: names[c.playlistId] ?? '' })) });
  });
  r.post('/api/iptv/restore', wrap((req, res) => {
    const b = bodyObj<{ id?: string; all?: boolean }>(req);
    if (b.all) {
      const ids = ctx.iptv.allChannels().filter((c) => ctx.health.offline(c.id)).map((c) => c.id);
      res.json({ restored: ctx.health.restoreAll(ids) });
      return;
    }
    if (!b.id) fail(400, 'id or all required');
    ctx.health.restore(String(b.id));
    res.json({ restored: 1 });
  }));

  r.get('/api/iptv/pins', (_req, res) => res.json(ctx.pins.get()));
  r.post('/api/iptv/pins', wrap((req, res) => {
    const b = bodyObj<{ name?: string; playlistId?: string; group?: string; language?: string; country?: string }>(req);
    if (!b.name) fail(400, 'name required');
    const pin: IptvPin = {
      id: `pin-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      name: b.name, playlistId: b.playlistId || undefined, group: b.group || undefined,
      language: b.language || undefined,
      ...(b.country ? { country: String(b.country).trim().toUpperCase() } : {}),
      createdAt: new Date().toISOString()
    };
    ctx.pins.update((list) => list.push(pin));
    res.status(201).json({ pin, pins: ctx.pins.get() });
  }));
  r.delete('/api/iptv/pins/:id', (req, res) => {
    ctx.pins.update((list) => { const at = list.findIndex((p) => p.id === req.params.id); if (at >= 0) list.splice(at, 1); });
    res.status(204).end();
  });

  r.get('/api/iptv/history', (_req, res) =>
    res.json(ctx.iptvHistory.get().slice(0, 24).map((h) => ({ ...h, group: h.group ? mergeIptvCategories(h.group) : h.group })))
  );
  r.post('/api/iptv/history', wrap((req, res) => {
    const b = bodyObj<Partial<IptvHistoryEntry>>(req);
    if (!b.channelId) fail(400, 'channelId required');
    const rawCountry = typeof b.country === 'string' ? b.country.trim().toUpperCase() : '';
    const rawUrl = typeof b.url === 'string' ? b.url.trim() : '';
    const safeUrl = /^https?:\/\//i.test(rawUrl) ? rawUrl : undefined;
    const entry: IptvHistoryEntry = {
      channelId: String(b.channelId), playlistId: String(b.playlistId ?? ''), name: String(b.name ?? 'Channel'),
      logo: b.logo, group: b.group ? mergeIptvCategories(b.group) : b.group,
      ...(rawCountry ? { country: rawCountry } : {}),
      ...(safeUrl ? { url: safeUrl } : {}),
      at: new Date().toISOString()
    };
    ctx.iptvHistory.update((list) => {
      const at = list.findIndex((h) => h.channelId === entry.channelId);
      if (at >= 0) list.splice(at, 1);
      list.unshift(entry);
      if (list.length > 40) list.length = 40;
    });
    res.status(201).json(entry);
  }));

  r.get('/api/iptv/epg', (req, res) => {
    const playlistId = String(req.query.playlistId ?? '');
    const channel = ctx.iptv.channelById(playlistId, String(req.query.channelId ?? ''));
    res.json(channel ? ctx.iptv.nowNext(playlistId, channel) : {});
  });
  r.get('/api/iptv/:id/epg/grid', (req, res) => {
    const playlistId = String(req.params.id ?? '');
    const now = Date.now();
    const rawStart = Number(req.query.start);
    const start = Number.isFinite(rawStart) && rawStart > 0 ? Math.floor(rawStart) : now - 3600_000;
    const rawEnd = Number(req.query.end);
    const end = Number.isFinite(rawEnd) && rawEnd > start ? Math.floor(rawEnd) : start + 6 * 3600_000;
    const limit = Math.max(1, Math.min(500, Number(req.query.limit ?? 100) || 100));
    const channelsParam = String(req.query.channels ?? '').trim();
    const plChannels = ctx.iptv.channelsFor(playlistId);
    const byId = ctx.iptv.channelMap(playlistId);

    const reqPairs: Array<{ outKey: string; epgKey: string }> = [];
    const seenOut = new Set<string>();
    if (channelsParam) {
      for (const rawTok of channelsParam.split(',')) {
        const tok = rawTok.trim();
        if (!tok || seenOut.has(tok)) continue;
        seenOut.add(tok);
        const ch = byId.get(tok);
        reqPairs.push({ outKey: tok, epgKey: ch ? (ch.epgId || ch.epgName || tok) : tok });
        if (reqPairs.length >= limit) break;
      }
    } else {
      for (const ch of plChannels) {
        const epgKey = ch.epgId || ch.epgName;
        if (!epgKey || seenOut.has(epgKey)) continue;
        seenOut.add(epgKey);
        reqPairs.push({ outKey: epgKey, epgKey });
        if (reqPairs.length >= limit) break;
      }
      if (!reqPairs.length) {
        for (const cid of ctx.iptv.epgChannelIds(playlistId, limit)) {
          if (!cid || seenOut.has(cid)) continue;
          seenOut.add(cid);
          reqPairs.push({ outKey: cid, epgKey: cid });
          if (reqPairs.length >= limit) break;
        }
      }
    }

    const rawGrid = ctx.iptv.epgWindow(playlistId, [...new Set(reqPairs.map((p) => p.epgKey))], start, end);
    const grid: Record<string, EpgProgram[]> = {};
    for (const { outKey, epgKey } of reqPairs) {
      const matched = rawGrid[epgKey];
      if (matched && matched.length) grid[outKey] = matched;
    }
    res.json({ playlistId, start, end, grid });
  });
  r.get('/api/iptv/:id/epg/search', (req, res) => {
    const q = String(req.query.q ?? '').trim();
    const limit = Math.max(1, Math.min(100, Number(req.query.limit ?? 50) || 50));
    res.json(q ? ctx.iptv.epgSearch(String(req.params.id ?? ''), q, limit) : []);
  });
  r.get('/api/iptv/stalker-link', wrap(async (req, res) => {
    const playlistId = String(req.query.playlistId ?? '');
    const playlist = ctx.playlists.get().find((p) => p.id === playlistId);
    const channel = ctx.iptv.channelById(playlistId, String(req.query.channelId ?? ''));
    if (!playlist || playlist.kind !== 'stalker' || !channel) fail(404, 'stalker playlist/channel not found');
    if (playlist.url) assertAllowedProxyTarget(req, playlist.url);
    res.json({ url: await ctx.iptv.stalkerLink(playlist, channel.url, { allowLoopback: allowLoopbackProxy(req) }) });
  }));
  const findXtream = (id: string) => {
    const pl = ctx.playlists.get().find((p) => p.id === id);
    return pl && pl.kind === 'xtream' ? pl : fail(404, 'xtream playlist not found');
  };
  r.get('/api/iptv/xtream/:playlistId/series', wrap(async (req, res) => {
    const playlist = findXtream(req.params.playlistId);
    if (playlist.url) assertAllowedProxyTarget(req, playlist.url);
    res.json(await ctx.iptv.xtreamSeries(playlist, { allowLoopback: allowLoopbackProxy(req) }));
  }));
  r.get('/api/iptv/xtream/:playlistId/series/:seriesId', wrap(async (req, res) => {
    const playlist = findXtream(req.params.playlistId);
    if (playlist.url) assertAllowedProxyTarget(req, playlist.url);
    const info = (await ctx.iptv.xtreamSeriesInfo(playlist, req.params.seriesId, { allowLoopback: allowLoopbackProxy(req) })) as unknown as {
      episodes?: Record<string, Array<Record<string, unknown>>>;
    };
    const base = playlist.url!.replace(/\/+$/, '');
    const encUser = encodeURIComponent(playlist.username ?? '');
    const encPass = encodeURIComponent(playlist.password ?? '');
    const seasons: Record<string, Array<{ id: string; title: string; num: number; url: string }>> = {};
    for (const [season, eps] of Object.entries(info.episodes ?? {})) {
      seasons[season] = eps.map((e) => {
        const rawExt = String(e.container_extension ?? 'mp4').trim();
        const safeExt = /^[a-z0-9]{1,8}$/i.test(rawExt) ? rawExt : 'mp4';
        return {
          id: String(e.id),
          title: String(e.title ?? `Episode ${e.episode_num}`),
          num: Number(e.episode_num ?? 0),
          url: `${base}/series/${encUser}/${encPass}/${encodeURIComponent(String(e.id ?? ''))}.${safeExt}`
        };
      });
    }
    res.json({ seasons });
  }));
}
