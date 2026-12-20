import type { Router } from 'express';
import * as path from 'node:path';
import {
  detectStreamType,
  inferHeightFromTextLoose,
  scoreStreamForProfile,
  type StreamType,
  type SubtitleCandidate
} from '@easyplay/core';
import { castToDevice, discoverCastDevices, isDiscoveredCastDevice, type CastDevice } from '../cast';
import { etagMatches } from '../compress';
import { parseLocalByteRange } from '../localmedia';
import { SsrfError } from '../ssrf';
import { isValidPartyUrl } from '../watchparty';
import { normalizeStreamAddonUrl, queryStreamAddons } from '../streamaddon';
import { decodeAddonId, searchAddon } from '../subaddon';
import { decodeToPcm, estimateOffset, estimateOffsetAdvanced, estimateOffsetFromVtt, fetchAudioHead } from '../subsync';
import {
  downloadRemoteSubtitleVtt,
  downloadSubdlVtt,
  downloadSubsourceVtt,
  downloadSubtitleVtt,
  mixSubtitleResults,
  searchOpenSubtitlesAddon,
  searchSubdl,
  searchSubsource,
  searchSubtitles,
  searchTheSubtitleDb,
  searchWyzie,
  type SubtitleDownloadHint
} from '../subtitles';
import { CORS_EXPOSE_HEADERS, setBoundedMap, withTimeoutFallback } from '../util';
import {
  allowLoopbackProxy,
  asType,
  assertAllowedProxyTarget,
  bodyObj,
  fail,
  getAccessPin,
  pipeFileRange,
  sendVtt,
  wrap,
  type RouteDeps
} from './shared';

export function mountMediaRoutes(r: Router, deps: RouteDeps): void {
  const { ctx, proxy, watchParty, localMedia, debrid, nuvioSvc } = deps;

  r.get('/api/downloads', (_req, res) => res.json(ctx.downloads.list()));
  r.post('/api/downloads', wrap((req, res) => {
    const { url, title, type, year, quality } = bodyObj<{ url?: string; title?: string; type?: 'hls' | 'dash' | 'file'; year?: string; quality?: string }>(req);
    if (!url || !/^https?:\/\//i.test(url)) fail(400, 'url required');
    assertAllowedProxyTarget(req, url);
    const detected = detectStreamType(url);
    const t = type ?? (detected === 'hls' ? 'hls' : detected === 'dash' ? 'dash' : 'file');
    res.status(201).json(ctx.downloads.start(url, title ?? 'easyPLAY download', t, { year, quality, allowLoopback: allowLoopbackProxy(req) }));
  }));
  r.post('/api/downloads/:id/pause', (req, res) => res.status(ctx.downloads.pause(req.params.id) ? 204 : 404).end());
  r.post('/api/downloads/:id/resume', (req, res) => res.status(ctx.downloads.resume(req.params.id) ? 204 : 404).end());
  r.post('/api/downloads/:id/convert', wrap(async (req, res) => {
    const out = await ctx.downloads.convert(req.params.id);
    if (!out.ok) fail(400, out.error ?? 'convert failed');
    res.json({ ok: true, filePath: out.filePath, jobs: ctx.downloads.list() });
  }));
  r.get('/api/downloads/:id/file', wrap((req, res) => {
    const file = ctx.downloads.fileOf(req.params.id);
    if (!file) fail(404, 'file not found');
    res.sendFile(file);
  }));
  r.delete('/api/downloads/:id', (req, res) => {
    res.status(ctx.downloads.remove(req.params.id, String(req.query.file ?? '') !== 'keep') ? 204 : 404).end();
  });

  const subSearchCache = new Map<string, { at: number; items: SubtitleCandidate[] }>();
  const subSearchInflight = new Map<string, Promise<SubtitleCandidate[]>>();

  r.get('/api/subtitles/search', wrap(async (req, res) => {
    const s = ctx.settings.get();
    const imdb = req.query.imdb ? String(req.query.imdb) : undefined;
    const tmdb = req.query.tmdb ? String(req.query.tmdb) : undefined;
    const subAddonUrls = [
      ...new Set(
        [s.subtitleAddon, ...(Array.isArray(s.subtitleAddons) ? s.subtitleAddons : [])]
          .filter((u): u is string => typeof u === 'string' && u.trim().length > 0)
          .map((u) => normalizeStreamAddonUrl(u))
          .filter((u) => /^https?:\/\//i.test(u))
      )
    ].slice(0, 8);
    const rawQuery = req.query.query ? String(req.query.query).trim() : '';
    if (!s.opensubtitlesKey && !s.subdlKey && !s.subsourceKey && !subAddonUrls.length && !imdb && !tmdb && !rawQuery) {
      fail(400, 'Open a title with an IMDb/TMDB id, or add an OpenSubtitles / SubDL / Subsource key or subtitle addon in Settings → Player');
    }
    const rawS = req.query.season;
    const rawE = req.query.episode;
    const season = rawS !== undefined && rawS !== '' && Number.isFinite(Number(rawS)) ? Number(rawS) : undefined;
    const episode = rawE !== undefined && rawE !== '' && Number.isFinite(Number(rawE)) ? Number(rawE) : undefined;
    const opts = {
      query: rawQuery || undefined,
      imdbId: imdb,
      tmdbId: tmdb,
      season,
      episode,
      languages: req.query.languages ? String(req.query.languages) : s.preferredLanguage,
      dispatcher: ctx.dispatcher
    };
    const allowLoopback = allowLoopbackProxy(req);
    const subType = season !== undefined && season >= 0 && episode !== undefined && episode >= 0 ? 'series' : 'movie';
    const keyFp = `${s.opensubtitlesKey?.slice(-4) ?? ''}:${s.subdlKey?.slice(-4) ?? ''}:${s.subsourceKey?.slice(-4) ?? ''}`;
    const cacheKey = `${imdb ?? ''}|${tmdb ?? ''}|${!imdb && !tmdb ? (opts.query ?? '') : ''}|${opts.season ?? ''}|${opts.episode ?? ''}|${opts.languages ?? ''}|${subAddonUrls.join(',')}|${keyFp}`;
    const cachedSubs = req.query.refresh === '1' ? undefined : subSearchCache.get(cacheKey);
    if (cachedSubs && Date.now() - cachedSubs.at < 10 * 60_000) { res.json(cachedSubs.items); return; }
    let job = req.query.refresh === '1' ? undefined : subSearchInflight.get(cacheKey);
    if (!job) {
      job = (async () => {
        const [osDirect, osKeyless, tsdbResults, wyzieResults, subdlResults, subsourceResults, addonBatches] = await Promise.all([
          s.opensubtitlesKey ? withTimeoutFallback(searchSubtitles(s.opensubtitlesKey, opts).catch(() => []), 3500, []) : Promise.resolve([]),
          imdb ? withTimeoutFallback(searchOpenSubtitlesAddon(opts).catch(() => []), 3500, []) : Promise.resolve([]),
          imdb ? withTimeoutFallback(searchTheSubtitleDb(opts).catch(() => []), 3500, []) : Promise.resolve([]),
          (imdb || tmdb) ? withTimeoutFallback(searchWyzie(opts).catch(() => []), 3500, []) : Promise.resolve([]),
          s.subdlKey ? withTimeoutFallback(searchSubdl(s.subdlKey, opts).catch(() => []), 3500, []) : Promise.resolve([]),
          s.subsourceKey ? withTimeoutFallback(searchSubsource(s.subsourceKey, opts).catch(() => []), 3500, []) : Promise.resolve([]),
          subAddonUrls.length
            ? Promise.all(subAddonUrls.map((u) => withTimeoutFallback(searchAddon(u, { imdb, type: subType, season: opts.season, episode: opts.episode, languages: opts.languages, allowLoopback, dispatcher: ctx.dispatcher }).catch(() => []), 3500, [])))
            : Promise.resolve([])
        ]);
        const addonResults = addonBatches.flat();
        const osResults = osDirect.length > 0 ? osDirect : osKeyless;
        const mixed = mixSubtitleResults(addonResults, [osResults, tsdbResults, wyzieResults, subdlResults, subsourceResults]).slice(0, 100);
        if (mixed.length > 0) setBoundedMap(subSearchCache, cacheKey, { at: Date.now(), items: mixed }, 128);
        return mixed;
      })().finally(() => {
        if (subSearchInflight.get(cacheKey) === job) subSearchInflight.delete(cacheKey);
      });
      subSearchInflight.set(cacheKey, job);
    }
    res.json(await job);
  }));
  r.get('/api/subtitles/proxy', wrap(async (req, res) => {
    const target = String(req.query.url ?? '').trim();
    if (!/^https?:\/\//i.test(target)) fail(400, 'valid http(s) url required');
    let host = '';
    try { host = new URL(target).hostname; } catch { fail(400, 'bad url'); }
    assertAllowedProxyTarget(req, target);
    const headers: Record<string, string> = {};
    if (req.query.ref) headers.referer = String(req.query.ref);
    if (req.query.ua) headers['user-agent'] = String(req.query.ua);
    const langHint = req.query.lang ? String(req.query.lang).trim() : undefined;
    sendVtt(res, await downloadRemoteSubtitleVtt(target, headers, ctx.dispatcherFor(host), { allowLoopback: allowLoopbackProxy(req), ...(langHint ? { hint: { langHint } } : {}) }));
  }));
  r.get('/api/subtitles/:fileId', wrap(async (req, res) => {
    const id = req.params.fileId;
    const s = ctx.settings.get();
    const allowLoopback = allowLoopbackProxy(req);
    const rawS = req.query.season;
    const rawE = req.query.episode;
    const season = rawS !== undefined && rawS !== '' && Number.isFinite(Number(rawS)) && Number(rawS) >= 0 ? Math.floor(Number(rawS)) : undefined;
    const episode = rawE !== undefined && rawE !== '' && Number.isFinite(Number(rawE)) && Number(rawE) >= 0 ? Math.floor(Number(rawE)) : undefined;
    const langHint = req.query.lang ? String(req.query.lang).trim() : undefined;
    const hint: SubtitleDownloadHint | undefined =
      season !== undefined || episode !== undefined || langHint ? { season, episode, langHint } : undefined;
    if (id.startsWith('sa:')) {
      const addonSubUrl = decodeAddonId(id);
      if (!addonSubUrl) fail(400, 'bad addon subtitle id');
      assertAllowedProxyTarget(req, addonSubUrl);
      return sendVtt(res, await downloadRemoteSubtitleVtt(addonSubUrl, {}, ctx.dispatcher, { allowLoopback, hint }));
    }
    if (id.startsWith('sd:')) {
      if (!s.subdlKey) fail(400, 'SubDL API key not configured');
      return sendVtt(res, await downloadSubdlVtt(s.subdlKey, Buffer.from(id.slice(3), 'base64url').toString('utf8'), ctx.dispatcher, hint));
    }
    if (id.startsWith('ts:')) {
      const target = Buffer.from(id.slice(3), 'base64url').toString('utf8');
      assertAllowedProxyTarget(req, target);
      return sendVtt(res, await downloadRemoteSubtitleVtt(target, {}, ctx.dispatcher, { allowLoopback, hint }));
    }
    if (id.startsWith('ss:')) {
      if (!s.subsourceKey) fail(400, 'Subsource API key not configured');
      return sendVtt(res, await downloadSubsourceVtt(s.subsourceKey, id.slice(3), ctx.dispatcher, hint));
    }
    if (!s.opensubtitlesKey) fail(400, 'OpenSubtitles API key not configured');
    sendVtt(res, await downloadSubtitleVtt(s.opensubtitlesKey, id, ctx.dispatcher, hint));
  }));

  r.post('/api/subsync', wrap(async (req, res) => {
    const b = bodyObj<{ url?: string; headers?: Record<string, string>; cues?: Array<{ start: number; end: number }>; vtt?: string; seconds?: number }>(req);
    if (!b.url || !/^https?:\/\//i.test(b.url)) fail(400, 'url required');
    assertAllowedProxyTarget(req, b.url);
    const cues = (b.cues ?? []).filter((c) => Number.isFinite(c.start) && Number.isFinite(c.end));
    const vttText = typeof b.vtt === 'string' && b.vtt.trim() ? b.vtt : '';
    if (!cues.length && !vttText) fail(400, 'cues or vtt required');
    try {
      const audio = await fetchAudioHead({ url: b.url, headers: b.headers, dispatcher: ctx.dispatcher, seconds: b.seconds ?? 180, allowLoopback: allowLoopbackProxy(req) });
      const pcm = await decodeToPcm(audio);
      let result = vttText && !cues.length ? estimateOffsetFromVtt(pcm, vttText) : estimateOffsetAdvanced(pcm, cues);
      if (result.score <= 0 && cues.length) {
        const legacy = estimateOffset(pcm, cues);
        if (legacy.score > 0) result = legacy;
      }
      if (result.score <= 0) { res.status(422).json({ error: "Can't hear this video's sound to sync it", ...result }); return; }
      res.json(result);
    } catch (err) {
      if (err instanceof SsrfError) throw err;
      fail(422, (err as Error).message);
    }
  }));

  r.get('/api/clients', (_req, res) => res.json(ctx.clients.list()));
  r.post('/api/cast-to', wrap((req, res) => {
    const b = bodyObj<{
      targetId?: string;
      from?: { id?: string; name?: string };
      stream?: {
        url?: string; title?: string; type?: string; headers?: Record<string, string>; site?: string;
        startSec?: number; imdb?: string; tmdb?: string; mediaType?: string; season?: number; episode?: number;
        poster?: string; backdrop?: string; live?: boolean;
        subtitles?: Array<{ url?: string; lang?: string; label?: string }>;
      };
    }>(req);
    const targetId = String(b.targetId ?? '');
    if (!targetId || !b.stream?.url) fail(400, 'targetId and stream.url required');
    const st = b.stream;
    const streamUrl = String(st.url).trim();
    if (!/^https?:\/\//i.test(streamUrl)) fail(400, 'stream.url must be http(s)');
    assertAllowedProxyTarget(req, streamUrl);
    if (typeof st.poster === 'string' && st.poster.trim() && /^https?:\/\//i.test(st.poster.trim())) {
      assertAllowedProxyTarget(req, st.poster.trim());
    } else if (typeof st.poster === 'string' && st.poster.trim()) {
      fail(400, 'stream.poster must be http(s)');
    }
    if (typeof st.backdrop === 'string' && st.backdrop.trim() && /^https?:\/\//i.test(st.backdrop.trim())) {
      assertAllowedProxyTarget(req, st.backdrop.trim());
    } else if (typeof st.backdrop === 'string' && st.backdrop.trim()) {
      fail(400, 'stream.backdrop must be http(s)');
    }
    const startSec = typeof st.startSec === 'number' && Number.isFinite(st.startSec) && st.startSec >= 0 ? Math.floor(st.startSec) : undefined;
    const season = typeof st.season === 'number' && Number.isFinite(st.season) && st.season > 0 ? Math.floor(st.season) : undefined;
    const episode = typeof st.episode === 'number' && Number.isFinite(st.episode) && st.episode > 0 ? Math.floor(st.episode) : undefined;
    const mediaType = st.mediaType === 'series' ? 'series' : st.mediaType === 'movie' ? 'movie' : undefined;
    const subtitles = Array.isArray(st.subtitles)
      ? st.subtitles
          .filter((s): s is { url: string; lang?: string; label?: string } => Boolean(s && typeof s.url === 'string' && s.url.trim()))
          .slice(0, 24)
          .map((s) => {
            const subUrl = s.url.trim();
            if (!/^https?:\/\//i.test(subUrl)) fail(400, 'subtitle url must be http(s)');
            assertAllowedProxyTarget(req, subUrl);
            return {
              url: subUrl,
              ...(typeof s.lang === 'string' && s.lang.trim() ? { lang: s.lang.trim().slice(0, 16) } : {}),
              ...(typeof s.label === 'string' && s.label.trim() ? { label: s.label.trim().slice(0, 64) } : {})
            };
          })
      : undefined;
    const ok = ctx.clients.offer(
      targetId,
      { id: String(b.from?.id ?? ''), name: String(b.from?.name ?? 'another screen') },
      {
        url: streamUrl, title: String(st.title ?? 'easyPLAY'), type: st.type, headers: st.headers, site: st.site,
        ...(startSec !== undefined ? { startSec } : {}),
        ...(typeof st.imdb === 'string' && st.imdb.trim() ? { imdb: st.imdb.trim().slice(0, 32) } : {}),
        ...(typeof st.tmdb === 'string' && st.tmdb.trim() ? { tmdb: st.tmdb.trim().slice(0, 32) } : {}),
        ...(mediaType ? { mediaType } : {}),
        ...(season !== undefined ? { season } : {}),
        ...(episode !== undefined ? { episode } : {}),
        ...(typeof st.poster === 'string' && st.poster.trim() ? { poster: st.poster.trim().slice(0, 512) } : {}),
        ...(typeof st.backdrop === 'string' && st.backdrop.trim() ? { backdrop: st.backdrop.trim().slice(0, 512) } : {}),
        ...(typeof st.live === 'boolean' ? { live: st.live } : {}),
        ...(subtitles?.length ? { subtitles } : {})
      }
    );
    res.status(ok ? 202 : 404).json({ ok, target: ctx.clients.nameOf(targetId) });
  }));
  r.get('/api/cast/devices', wrap(async (_req, res) => res.json(await discoverCastDevices())));
  r.post('/api/cast', wrap(async (req, res) => {
    const { device, url, title, type } = bodyObj<{ device?: CastDevice; url?: string; title?: string; type?: StreamType }>(req);
    if (!device || !url || !/^https?:\/\//i.test(String(url).trim())) fail(400, 'device and valid http(s) url required');
    const cleanUrl = String(url).trim();
    assertAllowedProxyTarget(req, cleanUrl);
    if (!isDiscoveredCastDevice(device)) fail(403, 'cast device must be discovered via SSDP first');
    res.json(await castToDevice(device, cleanUrl, title ?? 'easyPLAY', type ?? 'unknown', ctx.log));
  }));

  r.get('/api/proxy', proxy);
  r.post('/api/proxy/prewarm', wrap((req, res) => {
    const b = bodyObj<{ url?: string; headers?: Record<string, string> }>(req);
    const rawUrl = String(b.url ?? '').trim();
    if (!rawUrl || !/^https?:\/\//i.test(rawUrl)) fail(400, 'valid http(s) url required');
    assertAllowedProxyTarget(req, rawUrl);
    const allowedHdrs = new Set(['user-agent', 'referer', 'referrer', 'origin', 'cookie', 'accept-language']);
    const cleanHeaders: Record<string, string> = {};
    if (b.headers && typeof b.headers === 'object') {
      let count = 0;
      for (const [k, v] of Object.entries(b.headers)) {
        if (count >= 8) break;
        const lk = k.trim().toLowerCase();
        if (!allowedHdrs.has(lk) || typeof v !== 'string') continue;
        const cleanVal = v.replace(/[\r\n]+/g, ' ').trim().slice(0, 2048);
        if (!cleanVal) continue;
        cleanHeaders[lk] = cleanVal;
        count += 1;
      }
    }
    proxy.prewarm(rawUrl, Object.keys(cleanHeaders).length ? cleanHeaders : undefined, getAccessPin(ctx.settings), { allowLoopback: allowLoopbackProxy(req) });
    res.status(202).json({ ok: true });
  }));
  ctx.racer?.setPrewarm((url, headers, preOpts) => proxy.prewarm(url, headers, getAccessPin(ctx.settings), preOpts));
  ctx.racer?.setPrewarmStream((url, headers, preOpts) => proxy.prewarmStream(url, headers, getAccessPin(ctx.settings), preOpts));
  ctx.racer?.setSeedManifest((url, rawText, headers, preOpts) => proxy.seedManifest(url, rawText, headers, getAccessPin(ctx.settings), preOpts));
  ctx.site.setOnManifest((url, rawText, headers) => proxy.seedManifest(url, rawText, headers, getAccessPin(ctx.settings)));

  const prefetchSeen = new Map<string, number>();
  const prefetchInflight = new Set<string>();
  const prefetchTimestamps: number[] = [];

  r.post('/api/prefetch/title', wrap((req, res) => {
    const b = bodyObj<{ type?: string; id?: string; season?: number; episode?: number }>(req);
    const type = asType(String(b.type ?? ''));
    const id = String(b.id ?? '').trim();
    if (!type || !id) fail(400, 'type (movie|series) and id required');
    const season = b.season !== undefined && Number.isFinite(Number(b.season)) ? Number(b.season) : undefined;
    const episode = b.episode !== undefined && Number.isFinite(Number(b.episode)) ? Number(b.episode) : undefined;
    const allowLoopback = allowLoopbackProxy(req);
    res.status(202).json({ ok: true });

    const now = Date.now();
    while (prefetchTimestamps.length && now - prefetchTimestamps[0] > 10_000) prefetchTimestamps.shift();
    if (prefetchTimestamps.length >= 32 || prefetchInflight.size >= 8) return;
    const key = `${type}:${id}:${season ?? ''}:${episode ?? ''}`;
    const last = prefetchSeen.get(key);
    if ((last && now - last < 60_000) || prefetchInflight.has(key)) return;
    setBoundedMap(prefetchSeen, key, now, 256);
    prefetchTimestamps.push(now);
    prefetchInflight.add(key);

    void (async () => {
      try {
        const imdb = id.startsWith('tt') ? id : undefined;
        const directTmdb = id.startsWith('tmdb:') ? id.slice(5) : undefined;
        const s = ctx.settings.get();
        const addons = (s.streamAddons ?? []).filter((u) => /^https?:\/\//i.test(u));
        const nuvioPlugins = Array.isArray(s.nuvioPlugins) ? s.nuvioPlugins.filter((p) => p && p.enabled) : [];
        const autoPlayProfile = s.autoPlayProfile;
        const maxQuality = Number(s.maxQuality ?? 0) || 0;
        const profileActive = Boolean(autoPlayProfile && autoPlayProfile.enabled !== false);
        const profileMaxRes = profileActive && autoPlayProfile?.maxResolution ? Number(autoPlayProfile.maxResolution) || 0 : 0;
        const effMaxQ = maxQuality > 0 && profileMaxRes > 0 ? Math.min(maxQuality, profileMaxRes) : (maxQuality || profileMaxRes);
        const includeInfoHash = debrid.hasEnabledProvider();
        const pin = getAccessPin(ctx.settings);
        const rankPrefetchItem = (it: {
          url?: string;
          label?: string;
          qualityHeight?: number;
          qualityLabel?: string;
          addonHost?: string;
          meta?: import('@easyplay/core').StreamMetaTags;
        }): { tier: number; score: number } => {
          const rawH = (it.qualityHeight ?? 0) || inferHeightFromTextLoose(`${it.label ?? ''} ${it.url ?? ''}`);
          const violates =
            profileActive &&
            Boolean(
              (profileMaxRes > 0 && rawH > profileMaxRes) ||
              (autoPlayProfile?.avoidDolbyVision && it.meta?.hdr === 'DV') ||
              (autoPlayProfile?.maxSizeGb && it.meta?.sizeBytes && it.meta.sizeBytes > autoPlayProfile.maxSizeGb * 1024 * 1024 * 1024)
            );
          const cappedH = effMaxQ > 0 && rawH > effMaxQ ? effMaxQ : rawH;
          const tier = violates ? -1 : cappedH >= 2160 ? 5 : cappedH >= 1440 ? 4 : cappedH >= 1080 ? 3 : cappedH >= 720 ? 2 : cappedH >= 480 ? 1 : 0;
          const score = scoreStreamForProfile(
            { url: it.url, label: it.label, quality: it.qualityLabel, qualityHeight: rawH, source: it.addonHost, meta: it.meta },
            autoPlayProfile
          );
          return { tier, score };
        };
        const prewarmTopAddonItems = (
          items: Array<{
            url?: string;
            headers?: Record<string, string>;
            qualityHeight?: number;
            qualityLabel?: string;
            label?: string;
            addonHost?: string;
            meta?: import('@easyplay/core').StreamMetaTags;
          }>
        ): void => {
          const top = [...items]
            .filter((it) => it?.url && /^https?:\/\//i.test(it.url))
            .map((it) => ({ it, rank: rankPrefetchItem(it) }))
            .sort((a, b) => b.rank.tier - a.rank.tier || b.rank.score - a.rank.score)
            .slice(0, 2)
            .map((x) => x.it);
          for (const it of top) if (it.url) proxy.prewarm(it.url, it.headers, pin, { allowLoopback });
        };
        const addonTask = addons.length && (imdb || directTmdb)
          ? queryStreamAddons(addons, { imdb, tmdb: directTmdb, type, season, episode, dispatcher: ctx.dispatcher, timeoutMs: 2500, allowLoopback, includeInfoHash }).then(prewarmTopAddonItems).catch(() => undefined)
          : null;
        const earlyNuvioTask = nuvioPlugins.length && (imdb || directTmdb)
          ? nuvioSvc.queryPlugins(nuvioPlugins, {
              imdb, tmdb: directTmdb, mediaType: type, season, episode, allowLoopback, timeoutMs: 2500
            }).then(prewarmTopAddonItems).catch(() => undefined)
          : null;
        const earlyDeeplinksTask = directTmdb || imdb
          ? ctx.catalog.resolveDeeplinks(directTmdb ?? '', type, season ?? 1, episode ?? 1, false, imdb ?? '').catch(() => [])
          : null;

        const meta = await ctx.catalog.meta(type, id).catch(() => null);
        const tmdb = meta?.tmdb || directTmdb;
        const tasks: Array<Promise<unknown>> = [];
        if (addonTask) tasks.push(addonTask);
        else if (addons.length && tmdb) {
          tasks.push(queryStreamAddons(addons, { imdb, tmdb, type, season, episode, titleHint: meta?.name, dispatcher: ctx.dispatcher, timeoutMs: 2500, allowLoopback, includeInfoHash }).then(prewarmTopAddonItems).catch(() => undefined));
        }
        if (earlyNuvioTask) tasks.push(earlyNuvioTask);
        else if (nuvioPlugins.length && (imdb || tmdb)) {
          tasks.push(
            nuvioSvc.queryPlugins(nuvioPlugins, {
              imdb, tmdb, mediaType: type, season, episode, titleHint: meta?.name, allowLoopback, timeoutMs: 2500
            }).then(prewarmTopAddonItems).catch(() => undefined)
          );
        }
        if (includeInfoHash && meta?.name) {
          tasks.push(
            debrid.resolveForTitle(meta.name, season, episode).then(async (items) => {
              const ready = items
                .filter((it) => it.status === 'ready' && ((it.streamUrl && /^https?:\/\//i.test(it.streamUrl)) || it.link))
                .map((it) => ({
                  it,
                  rank: rankPrefetchItem({
                    url: it.streamUrl,
                    label: it.name,
                    qualityHeight: inferHeightFromTextLoose(it.name),
                    addonHost: it.provider,
                    meta: it.meta
                  })
                }))
                .sort((a, b) => b.rank.tier - a.rank.tier || b.rank.score - a.rank.score)
                .map((x) => x.it);
              const top = ready[0];
              if (!top) return;
              if (top.streamUrl && /^https?:\/\//i.test(top.streamUrl)) {
                proxy.prewarm(top.streamUrl, undefined, pin, { allowLoopback });
              } else if (top.link) {
                const unlocked = await debrid.unrestrictUrl(top.provider, top.link, { allowLoopback, timeoutMs: 2500 }).catch(() => null);
                if (unlocked?.url && /^https?:\/\//i.test(unlocked.url)) {
                  proxy.prewarm(unlocked.url, undefined, pin, { allowLoopback });
                }
              }
            }).catch(() => undefined)
          );
        }
        if (earlyDeeplinksTask && (!tmdb || tmdb === directTmdb) && !meta?.anime) tasks.push(earlyDeeplinksTask);
        else if (tmdb || imdb) {
          tasks.push(ctx.catalog.resolveDeeplinks(tmdb ?? '', type, season ?? 1, episode ?? 1, Boolean(meta?.anime), imdb ?? '').catch(() => []));
        }
        await Promise.allSettled(tasks);
      } finally {
        prefetchInflight.delete(key);
      }
    })();
  }));

  r.post('/api/party/create', wrap((req, res) => {
    const b = bodyObj<{
      title?: string;
      url?: string;
      type?: string;
      headers?: Record<string, string>;
      hostName?: string;
      allowGuestControl?: boolean;
      roomName?: string;
      ambiance?: string;
      media?: Record<string, unknown>;
    }>(req);
    const url = String(b.url ?? '').trim();
    if (!isValidPartyUrl(url)) {
      fail(400, 'valid stream url required');
    }
    res.status(201).json(watchParty.create({
      title: b.title,
      url,
      type: b.type,
      headers: b.headers,
      hostName: b.hostName,
      allowGuestControl: b.allowGuestControl === true,
      roomName: b.roomName,
      ambiance: b.ambiance,
      media: b.media
    }));
  }));
  r.get('/api/party/:code', (req, res) => {
    const room = watchParty.get(req.params.code);
    if (!room) { res.status(404).json({ error: 'party room not found' }); return; }
    res.setHeader('Cache-Control', 'no-store');
    res.json(room);
  });
  r.post('/api/party/:code/state', wrap((req, res) => {
    const b = bodyObj<{ hostToken?: string; playing?: boolean; time?: number; rate?: number }>(req);
    const out = watchParty.updateState(req.params.code, {
      hostToken: b.hostToken, playing: Boolean(b.playing), time: Number(b.time ?? 0), rate: b.rate !== undefined ? Number(b.rate) : undefined
    });
    if (!out.ok) { res.status(out.status).json({ error: out.error }); return; }
    res.json(out);
  }));

  r.get('/api/local/folders', (_req, res) => res.json({ folders: localMedia.listFolders() }));
  r.post('/api/local/folders', wrap(async (req, res) => {
    const b = bodyObj<{ path?: string; filePath?: string; file?: string }>(req);
    const rawFile = String(b.filePath ?? b.file ?? req.query.file ?? req.query.filePath ?? '').trim();
    const rawPath = String(b.path ?? '').trim() ||
      (rawFile && !rawFile.includes('\0') && !rawFile.split(/[\\/]+/).includes('..') && path.isAbsolute(rawFile) ? path.dirname(rawFile) : '');
    try {
      const out = await localMedia.addFolder(rawPath);
      if (rawFile) { res.json({ ok: true, ...out, matchedItem: localMedia.findItemByPath(rawFile) }); return; }
      res.json({ ok: true, ...out });
    } catch (err) {
      fail(400, (err as Error).message);
    }
  }));
  r.delete('/api/local/folders', wrap(async (req, res) => {
    const b = bodyObj<{ path?: string }>(req);
    const targetPath = String(b.path ?? req.query.path ?? '').trim();
    if (!targetPath) fail(400, 'path required');
    res.json({ ok: true, folders: await localMedia.removeFolder(targetPath) });
  }));
  r.get('/api/local/items', wrap(async (req, res) => {
    const items = await localMedia.listItems(req.query.refresh === '1');
    const etag = localMedia.itemsEtag();
    res.setHeader('ETag', etag);
    res.setHeader('Cache-Control', 'private, no-cache');
    if (etagMatches(req.header('if-none-match'), etag)) { res.status(304).end(); return; }
    res.json({ items });
  }));
  const streamLocalMedia = wrap(async (req, res) => {
    const id = req.params.id;
    const info = await localMedia.resolveVideo(id);
    if (!info) fail(404, 'local media item not found');
    const etag = `"${id}-${info.size}-${info.mtimeMs}"`;
    const rangeHeader = req.header('range');
    const isHead = req.method === 'HEAD';
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Expose-Headers', CORS_EXPOSE_HEADERS);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Type', info.mime);
    res.setHeader('Cache-Control', 'private, max-age=60');
    res.setHeader('ETag', etag);
    res.setHeader('Last-Modified', new Date(info.mtimeMs).toUTCString());
    if (etagMatches(req.header('if-none-match'), etag)) { res.status(304).end(); return; }
    if (rangeHeader) {
      const slice = parseLocalByteRange(rangeHeader, info.size);
      if (!slice) { res.status(416).setHeader('Content-Range', `bytes */${info.size}`).end(); return; }
      res.status(206)
        .setHeader('Content-Range', `bytes ${slice.start}-${slice.end}/${info.size}`)
        .setHeader('Content-Length', String(slice.end - slice.start + 1));
      if (isHead) { res.end(); return; }
      pipeFileRange(res, info.filePath, slice);
      return;
    }
    res.status(200).setHeader('Content-Length', String(info.size));
    if (isHead) { res.end(); return; }
    pipeFileRange(res, info.filePath);
  });
  r.head('/api/local/stream/:id', streamLocalMedia);
  r.get('/api/local/stream/:id', streamLocalMedia);
  r.get('/api/local/sub/:id/:idx', wrap(async (req, res) => {
    const vtt = await localMedia.resolveSubtitleVtt(req.params.id, Number(req.params.idx));
    if (!vtt) fail(404, 'local subtitle not found');
    sendVtt(res, vtt);
  }));
}
