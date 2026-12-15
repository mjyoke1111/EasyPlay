import type { Router } from 'express';
import { DEBRID_PROVIDERS, type DebridProvider } from '@easyplay/core';
import { SsrfError } from '../ssrf';
import { allowLoopbackProxy, bodyObj, fail, getAccessPin, isMaskedDebridKey, wrap, type RouteDeps } from './shared';

const PROVIDER_SET = new Set<string>(DEBRID_PROVIDERS.map((p) => p.id));
const isDebridProvider = (value: unknown): value is DebridProvider => typeof value === 'string' && PROVIDER_SET.has(value);

export function mountDebridRoutes(r: Router, deps: RouteDeps): void {
  const { ctx, debrid, proxy } = deps;

  r.get('/api/debrid/status', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: true, providers: debrid.status() });
  });

  r.post('/api/debrid/test', wrap(async (req, res) => {
    const b = bodyObj<{ provider?: unknown; apiKey?: unknown }>(req);
    if (!isDebridProvider(b.provider)) fail(400, 'valid debrid provider required (realdebrid|torbox|alldebrid|premiumize)');
    const rawKey = typeof b.apiKey === 'string' ? b.apiKey.trim() : '';
    const key = rawKey && !isMaskedDebridKey(rawKey) ? rawKey : String(ctx.settings.get().debrid?.[b.provider]?.apiKey ?? '').trim();
    if (!key) fail(400, 'apiKey required');
    res.setHeader('Cache-Control', 'no-store');
    res.json(await debrid.testAccount(b.provider, key));
  }));

  r.get('/api/debrid/cloud', wrap(async (req, res) => {
    const rawProv = String(req.query.provider ?? '').trim();
    let provider: DebridProvider | undefined;
    if (rawProv) {
      if (!isDebridProvider(rawProv)) fail(400, 'invalid debrid provider');
      provider = rawProv;
    }
    const forceRefresh = req.query.refresh === '1' || req.query.refresh === 'true';
    const items = await debrid.listCloud(provider, forceRefresh);
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: true, items, providers: debrid.status() });
  }));

  r.post('/api/debrid/unrestrict', wrap(async (req, res) => {
    const b = bodyObj<{ provider?: unknown; link?: unknown }>(req);
    if (!isDebridProvider(b.provider)) fail(400, 'valid debrid provider required');
    const link = typeof b.link === 'string' ? b.link.trim() : '';
    if (!link) fail(400, 'link required');
    const allowLoopback = allowLoopbackProxy(req);
    try {
      const unlocked = await debrid.unrestrictUrl(b.provider, link, { allowLoopback });
      void proxy.prewarmStream(unlocked.url, undefined, getAccessPin(ctx.settings), { allowLoopback }).catch(() => undefined);
      res.setHeader('Cache-Control', 'no-store');
      res.json({ ok: true, ...unlocked });
    } catch (err) {
      if (err instanceof SsrfError) throw err;
      const msg = (err as Error)?.message || 'Debrid unrestrict failed';
      if (/not configured|required|unsupported/i.test(msg)) fail(400, msg);
      fail(502, msg);
    }
  }));

  r.get('/api/debrid/match', wrap(async (req, res) => {
    const title = String(req.query.title ?? '').trim();
    if (!title) fail(400, 'title required');
    const rawSeason = String(req.query.season ?? '').trim();
    const rawEpisode = String(req.query.episode ?? '').trim();
    const season = rawSeason ? Number(rawSeason) : undefined;
    const episode = rawEpisode ? Number(rawEpisode) : undefined;
    const items = await debrid.resolveForTitle(
      title,
      season !== undefined && Number.isFinite(season) ? season : undefined,
      episode !== undefined && Number.isFinite(episode) ? episode : undefined
    );
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: true, items });
  }));
}
