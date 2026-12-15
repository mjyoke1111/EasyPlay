import type { Router } from 'express';
import { continueTitle, streamKey, type ContinueEntry, type FavoriteEntry, type ResumeEntry } from '@easyplay/core';
import { isSafeKey } from '../ssrf';
import { bodyObj, fail, pruneRecord, wrap, type RouteDeps } from './shared';

const MAX_RESUME_ENTRIES = 2000;
const MAX_INTRO_ENTRIES = 2000;

export function mountLibraryRoutes(r: Router, deps: RouteDeps): void {
  const { ctx } = deps;

  r.get('/api/mylist', (_req, res) => res.json(ctx.library.listMyList()));
  r.post('/api/mylist', wrap((req, res) => {
    const b = bodyObj<{ id?: string; type?: 'movie' | 'series'; name?: string; poster?: string; year?: string }>(req);
    if (!b.id || !b.name) fail(400, 'id and name required');
    res.json(ctx.library.toggleMyList({
      key: b.id, id: b.id, type: b.type === 'series' ? 'series' : 'movie', name: b.name, poster: b.poster, year: b.year
    }));
  }));
  r.delete('/api/mylist/:key', (req, res) => res.status(ctx.library.removeMyList(req.params.key) ? 204 : 404).end());
  r.delete('/api/mylist', (_req, res) => { ctx.library.clearMyList(); res.status(204).end(); });

  r.get('/api/continue', (_req, res) => res.json(ctx.library.listContinue()));
  r.put('/api/continue/:key', wrap((req, res) => {
    const b = bodyObj<Partial<ContinueEntry>>(req);
    if (!b.id) fail(400, 'id required');
    let name = continueTitle(String(b.name ?? b.id), b.site);
    if (!name && !b.name) {
      const rawId = String(b.id).trim();
      if (rawId && !/^webpage not available$/i.test(rawId)) name = rawId;
    }
    const key = String(req.params.key);
    const entry = ctx.library.putContinue({
      key, id: String(b.id), type: b.type === 'series' ? 'series' : 'movie', name,
      poster: b.poster, season: b.season, episode: b.episode,
      position: Number(b.position) || 0, duration: Number(b.duration) || 0, live: Boolean(b.live),
      site: b.site ? String(b.site) : undefined, siteUrl: b.siteUrl ? String(b.siteUrl) : undefined,
      pageUrl: b.pageUrl ? String(b.pageUrl) : undefined, tmdb: b.tmdb ? String(b.tmdb) : undefined,
      anime: b.anime !== undefined ? Boolean(b.anime) : undefined, done: b.done !== undefined ? Boolean(b.done) : undefined
    });
    if (!entry) { res.status(204).end(); return; }
    if (!b.live && b.site && (b.pageUrl || b.siteUrl)) {
      const pref = { host: String(b.site), siteUrl: b.siteUrl ? String(b.siteUrl) : undefined, pageUrl: b.pageUrl ? String(b.pageUrl) : undefined };
      if (b.type === 'series' && b.season && b.episode) deps.upsertTitleSource(`${key}:s${Number(b.season)}:e${Number(b.episode)}`, pref);
      deps.upsertTitleSource(key, pref);
      if (b.tmdb && String(b.tmdb) !== key) deps.upsertTitleSource(String(b.tmdb), pref);
    }
    ctx.broadcast('continue', entry);
    res.json(entry);
  }));
  r.delete('/api/continue/:key', (req, res) => res.status(ctx.library.removeContinue(req.params.key) ? 204 : 404).end());
  r.delete('/api/continue', (_req, res) => { ctx.library.clearContinue(); res.status(204).end(); });

  r.get('/api/resume', (_req, res) => res.json(ctx.resume.get()));
  r.get('/api/history', (_req, res) => res.json(deps.readHistoryList()));
  r.put('/api/resume/:key', wrap((req, res) => {
    const key = req.params.key;
    if (!isSafeKey(key)) fail(400, 'invalid resume key');
    const e = req.body as ResumeEntry;
    ctx.resume.update((map) => {
      map[key] = { key, url: e.url, title: e.title ?? key, site: e.site, position: Number(e.position) || 0, duration: Number(e.duration) || 0, updatedAt: new Date().toISOString() };
      pruneRecord(map, MAX_RESUME_ENTRIES, key, (v) => Date.parse(v?.updatedAt ?? '') || 0);
    });
    ctx.broadcast('resume', ctx.resume.get()[key]);
    res.status(204).end();
  }));
  r.delete('/api/resume/:key', (req, res) => {
    if (!isSafeKey(req.params.key)) { res.status(400).json({ error: 'invalid resume key' }); return; }
    ctx.resume.update((map) => delete map[req.params.key]);
    res.status(204).end();
  });

  r.get('/api/favorites', (_req, res) => res.json(ctx.favorites.get()));
  r.post('/api/favorites', wrap((req, res) => {
    const e = req.body as Partial<FavoriteEntry>;
    if (!e.url || !e.title) fail(400, 'url and title required');
    const key = e.key ?? streamKey(e.url, e.site);
    ctx.favorites.update((list) => {
      if (!list.some((f) => f.key === key)) {
        list.unshift({ key, url: e.url!, title: e.title!, kind: e.kind ?? 'stream', site: e.site, addedAt: new Date().toISOString() });
      }
    });
    res.status(201).json(ctx.favorites.get().find((f) => f.key === key));
  }));
  r.delete('/api/favorites/:key', (req, res) => {
    ctx.favorites.set(ctx.favorites.get().filter((f) => f.key !== req.params.key));
    res.status(204).end();
  });

  r.get('/api/intros', (_req, res) => res.json(ctx.intros.get()));
  r.post('/api/intros', wrap((req, res) => {
    const { key, start, end } = bodyObj<{ key?: string; start?: number; end?: number }>(req);
    if (!key || !isSafeKey(key) || start === undefined || end === undefined) fail(400, 'valid key, start, end required');
    ctx.intros.update((map) => {
      map[key] = { start: Number(start), end: Number(end) };
      pruneRecord(map, MAX_INTRO_ENTRIES, key);
    });
    res.status(204).end();
  }));
  r.delete('/api/intros/:key', (req, res) => {
    if (!isSafeKey(req.params.key)) { res.status(400).json({ error: 'invalid intro key' }); return; }
    ctx.intros.update((map) => delete map[req.params.key]);
    res.status(204).end();
  });
}
