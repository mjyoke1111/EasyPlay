import { normalizeWarpEndpoint } from '../warp';
import type { Router } from 'express';
import * as os from 'node:os';
import {
  APP_NAME,
  APP_VERSION,
  DEBRID_PROVIDERS,
  defaultAutoPlayProfile,
  normalizeHomeRows,
  normalizePlayerBarPins,
  sanitizeDebridSettings,
  type AppSettings,
  type AutoPlayProfile,
  type DebridProvider,
  type DebridSettings,
  type HomeRowConfig,
  type SanitizedDebridAccount
} from '@easyplay/core';
import { pairRoutes } from '../pair';
import { syncRoutes } from '../sync';
import { clientIpOf } from '../ssrf';
import { lanAddresses, validateProxyUrl } from '../util';
import {
  HEALTH_RETRY_AFTER_SYMBOL,
  PROXY_AUTH_MASK_RE,
  bodyObj,
  fail,
  getAccessPin,
  isMaskedDebridKey,
  maskProxyUrl,
  pinMatches,
  sanitizeSafeRecord,
  warpStatusPayload,
  wrap,
  type RouteDeps
} from './shared';

const DEBRID_PROVIDERS_LIST: readonly DebridProvider[] = DEBRID_PROVIDERS.map((p) => p.id);
const VALID_MAX_RES = new Set<number>([2160, 1080, 720, 480]);
const SECRET_SETTINGS_KEYS = [
  'accessPin', 'traktClientSecret', 'traktToken', 'traktRefresh',
  'aniListToken', 'malToken', 'malRefresh', 'ppToken', 'ppRefresh',
  'simklToken', 'opensubtitlesKey', 'subdlKey', 'subsourceKey',
  'omdbKey', 'mdblistKey'
] as const;
const MAX_SITE_RULES_ENTRIES = 1000;
const MAX_SITE_PLAYS_ENTRIES = 1000;

const ALLOWED_SETTINGS_KEYS = new Set<string>([
  'adblock', 'proxyUrl', 'warpCli', 'opensubtitlesKey', 'subdlKey', 'subsourceKey', 'subtitleAddon', 'subtitleAddons',
  'streamAddons', 'nuvioPlugins', 'omdbKey', 'aioUrl', 'preferredLanguage', 'introAutoskip', 'introWindowStart',
  'introWindowEnd', 'autoplayNextEpisode', 'showAdult', 'hideOffline', 'downloadConnections', 'downloadsFolder', 'autoSubs',
  'autoSubsLang', 'smoothVideo', 'warpBrowser', 'maxQuality', 'siteRules', 'sitePlayerMode', 'traktClientId',
  'traktClientSecret', 'anilistClientId', 'malClientId', 'simklClientId', 'mdblistKey', 'mdblistLists',
  'catalogAddons', 'warpDns', 'warpEndpoint', 'eventsOffered', 'accessPin', 'loadingStyle', 'showAddressBar',
  'cursorMode', 'cursorLook', 'cursorSize', 'swipeControls', 'autoPip', 'audioLanguage',
  'defaultVolumeBoost', 'defaultDialogBoost', 'defaultNightMode', 'defaultMonoAudio', 'defaultEqPreset', 'defaultVideoPreset', 'sitePlays', 'siteOrder', 'smartAutoPlay',
  'raceConcurrency', 'titleSources', 'theme', 'accent', 'uiDensity', 'reducedMotion',
  'debrid', 'autoPlayProfile', 'homeRows', 'playerBarPins'
]);

function restoreMaskedProxyUrl(incoming: string, current?: string): string {
  if (!incoming || !current) return incoming;
  const m = PROXY_AUTH_MASK_RE.exec(incoming);
  if (!m) return incoming;
  let passPart = m[2];
  try { passPart = decodeURIComponent(passPart); } catch { /* ignore */ }
  if (!isMaskedDebridKey(passPart)) return incoming;
  try {
    const incU = new URL(incoming);
    const curU = new URL(current);
    if (
      incU.protocol === curU.protocol &&
      incU.hostname.toLowerCase() === curU.hostname.toLowerCase() &&
      incU.port === curU.port &&
      incU.username === curU.username &&
      curU.password
    ) {
      return current;
    }
  } catch { /* fall through */ }
  return incoming;
}

function maskDebridForPublic(raw?: DebridSettings): {
  debrid: DebridSettings;
  debridStatus: Record<DebridProvider, SanitizedDebridAccount>;
} {
  const debridStatus = sanitizeDebridSettings(raw);
  const debrid: DebridSettings = {};
  for (const p of DEBRID_PROVIDERS_LIST) {
    const entry = debridStatus[p];
    if (entry.configured || raw?.[p]) {
      debrid[p] = {
        enabled: entry.enabled,
        ...(entry.maskedKey ? { apiKey: entry.maskedKey } : {}),
        ...(entry.label ? { label: entry.label } : {})
      };
    }
  }
  return { debrid, debridStatus };
}

function publicSettings(s: AppSettings): Omit<AppSettings, 'debrid'> & {
  debrid: DebridSettings;
  debridStatus: Record<DebridProvider, SanitizedDebridAccount>;
} {
  const { debrid, debridStatus } = maskDebridForPublic(s.debrid);
  const out = { ...s, debrid, debridStatus } as Record<string, unknown>;
  for (const key of SECRET_SETTINGS_KEYS) {
    const val = out[key];
    if (typeof val === 'string' && val.trim()) out[key] = '\u2022\u2022\u2022\u2022';
  }
  if (typeof out.proxyUrl === 'string' && out.proxyUrl) out.proxyUrl = maskProxyUrl(out.proxyUrl);
  return out as Omit<AppSettings, 'debrid'> & {
    debrid: DebridSettings;
    debridStatus: Record<DebridProvider, SanitizedDebridAccount>;
  };
}

function mergeDebridSettings(current: DebridSettings | undefined, incoming: unknown): DebridSettings | undefined {
  if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) return current;
  const src = incoming as Record<string, unknown>;
  const merged: DebridSettings = current ? { ...current } : {};
  for (const p of DEBRID_PROVIDERS_LIST) {
    if (!Object.prototype.hasOwnProperty.call(src, p)) continue;
    const rawEntry = src[p];
    if (rawEntry === null) { delete merged[p]; continue; }
    if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) continue;
    const entry = rawEntry as Record<string, unknown>;
    const prev = current?.[p];
    const prevKey = typeof prev?.apiKey === 'string' ? prev.apiKey.trim() : '';
    let nextKey = prevKey;
    if (typeof entry.apiKey === 'string') {
      const trimmed = entry.apiKey.trim();
      nextKey = !trimmed ? '' : isMaskedDebridKey(trimmed) ? prevKey : trimmed;
    } else if (entry.apiKey === null) {
      nextKey = '';
    }
    const nextEnabled = typeof entry.enabled === 'boolean' ? entry.enabled : Boolean(prev?.enabled);
    const nextLabel =
      typeof entry.label === 'string'
        ? entry.label.trim().slice(0, 64)
        : entry.label === null || !nextKey
          ? ''
          : (prev?.label ?? '');
    if (!nextKey && !nextLabel) delete merged[p];
    else {
      merged[p] = {
        enabled: nextEnabled && nextKey.length > 0,
        ...(nextKey ? { apiKey: nextKey } : {}),
        ...(nextLabel ? { label: nextLabel } : {})
      };
    }
  }
  return merged;
}

function normalizeAutoPlayProfile(current: AutoPlayProfile | undefined, incoming: unknown): AutoPlayProfile | undefined {
  if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) return current;
  const src = incoming as Record<string, unknown>;
  const base: AutoPlayProfile = { ...defaultAutoPlayProfile(), ...(current ?? {}) };
  if (typeof src.enabled === 'boolean') base.enabled = src.enabled;
  if (typeof src.maxResolution === 'number' && VALID_MAX_RES.has(src.maxResolution)) {
    base.maxResolution = src.maxResolution as 2160 | 1080 | 720 | 480;
  }
  if (typeof src.preferHdr === 'boolean') base.preferHdr = src.preferHdr;
  if (typeof src.avoidDolbyVision === 'boolean') base.avoidDolbyVision = src.avoidDolbyVision;
  if (typeof src.preferCached === 'boolean') base.preferCached = src.preferCached;
  if (typeof src.maxSizeGb === 'number' && Number.isFinite(src.maxSizeGb)) {
    base.maxSizeGb = Math.max(0, Math.min(500, src.maxSizeGb));
  }
  if (typeof src.preferredAudio === 'string') base.preferredAudio = src.preferredAudio.trim().slice(0, 32);
  if (typeof src.preferDebrid === 'boolean') base.preferDebrid = src.preferDebrid;
  return base;
}

export function mountAuthSettingsRoutes(r: Router, deps: RouteDeps): void {
  const { ctx, debrid, pinLimiter } = deps;

  r.get('/api/warp/status', (_req, res) => res.json(ctx.warp.status()));
  r.get('/api/warp/log', (req, res) => res.json({ log: ctx.warp.logTail(Math.min(400, Number(req.query.lines ?? 80) || 80)) }));
  r.post('/api/warp/start', wrap(async (_req, res) => {
    const out = await ctx.warp.start();
    await deps.notifyWarpChanged();
    res.json({ started: true, already: out.already, ...ctx.warp.status() });
  }));
  r.post('/api/warp/stop', wrap(async (_req, res) => {
    ctx.warp.stop();
    await deps.notifyWarpChanged();
    res.json({ stopped: true, ...ctx.warp.status() });
  }));
  r.post('/api/warp/register', wrap(async (_req, res) => res.json(await ctx.warp.registerAccount())));

  r.get('/api/update', wrap(async (req, res) => res.json(await ctx.update.check(String(req.query.force ?? '') === '1'))));
  r.get('/api/health', (req, res) => {
    const payload = deps.buildHealth(req);
    const retryAfterSec = (payload as Record<symbol, unknown>)[HEALTH_RETRY_AFTER_SYMBOL];
    if (typeof retryAfterSec === 'number' && retryAfterSec > 0) {
      res.setHeader('Retry-After', String(retryAfterSec));
      res.status(429).json({ ...payload, error: 'Too many invalid PIN attempts', retryAfterSec });
      return;
    }
    res.json(payload);
  });
  r.get('/api/discover', (_req, res) => {
    const port = ctx.port || ctx.settings.get().port;
    const lanUrls = lanAddresses().map((ip) => `http://${ip}:${port}`);
    res.setHeader('Cache-Control', 'no-cache');
    res.json({
      app: APP_NAME, version: APP_VERSION, platform: process.platform, hostname: os.hostname(),
      port, urls: lanUrls, stremioUrl: lanUrls[0] ? `${lanUrls[0]}/stremio/manifest.json` : null,
      pinRequired: Boolean(getAccessPin(ctx.settings)),
      capabilities: { siteEngine: Boolean(ctx.site?.available?.()), stremio: true, sync: true, cast: true, downloads: true }
    });
  });
  r.use(pairRoutes(ctx));
  r.use(syncRoutes(ctx));

  r.post('/api/auth/verify', (req, res) => {
    const expected = getAccessPin(ctx.settings);
    if (!expected) { res.json({ ok: true }); return; }
    const ip = clientIpOf(req);
    const rl = pinLimiter.check(ip);
    if (!rl.allowed) {
      res.setHeader('Retry-After', String(rl.retryAfterSec));
      res.status(429).json({ ok: false, error: 'Too many invalid PIN attempts', retryAfterSec: rl.retryAfterSec });
      return;
    }
    const ok = pinMatches(expected, String((req.body as { pin?: string })?.pin ?? ''));
    if (ok) {
      pinLimiter.recordSuccess(ip);
      res.json({ ok: true });
      return;
    }
    const failOut = pinLimiter.recordFailure(ip);
    if (failOut.locked) {
      res.setHeader('Retry-After', String(failOut.retryAfterSec));
      res.status(429).json({ ok: false, error: 'Too many invalid PIN attempts', retryAfterSec: failOut.retryAfterSec });
      return;
    }
    res.json({ ok: false });
  });

  r.get('/api/settings', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json(publicSettings(ctx.settings.get()));
  });
  r.post('/api/settings', wrap(async (req, res) => {
    const rawPatch = bodyObj<Record<string, unknown>>(req);
    const patch: Partial<AppSettings> = {};
    for (const [k, v] of Object.entries(rawPatch)) {
      if (ALLOWED_SETTINGS_KEYS.has(k)) (patch as Record<string, unknown>)[k] = v;
    }
    const cur = ctx.settings.get();
    const next: AppSettings = { ...cur, ...patch, port: cur.port };
    const curRec = cur as unknown as Record<string, unknown>;
    const nextRec = next as unknown as Record<string, unknown>;
    for (const key of SECRET_SETTINGS_KEYS) {
      if (Object.prototype.hasOwnProperty.call(patch, key)) {
        const incoming = (patch as Record<string, unknown>)[key];
        if (incoming === null || incoming === undefined || (typeof incoming === 'string' && !incoming.trim())) {
          delete nextRec[key];
        } else if (typeof incoming === 'string' && isMaskedDebridKey(incoming)) {
          nextRec[key] = curRec[key];
        }
      }
    }
    if (typeof patch.proxyUrl === 'string') {
      const restored = restoreMaskedProxyUrl(patch.proxyUrl, cur.proxyUrl);
      const checked = validateProxyUrl(restored);
      if (!checked.ok) fail(400, checked.error);
      next.proxyUrl = checked.url;
    } else if (patch.proxyUrl !== undefined) {
      if (patch.proxyUrl === null) next.proxyUrl = '';
      else fail(400, 'proxyUrl must be a string');
    }
    if (patch.siteRules !== undefined) next.siteRules = sanitizeSafeRecord(patch.siteRules, MAX_SITE_RULES_ENTRIES) ?? cur.siteRules;
    if (patch.sitePlays !== undefined) next.sitePlays = sanitizeSafeRecord(patch.sitePlays, MAX_SITE_PLAYS_ENTRIES) ?? cur.sitePlays;
    if (patch.titleSources !== undefined) next.titleSources = sanitizeSafeRecord(patch.titleSources, 500) ?? cur.titleSources;
    if (patch.debrid !== undefined) next.debrid = mergeDebridSettings(cur.debrid, patch.debrid);
    if (patch.autoPlayProfile !== undefined) next.autoPlayProfile = normalizeAutoPlayProfile(cur.autoPlayProfile, patch.autoPlayProfile);
    if (patch.homeRows !== undefined) {
      next.homeRows = normalizeHomeRows(Array.isArray(patch.homeRows) ? (patch.homeRows as HomeRowConfig[]) : undefined);
    }
    if (patch.playerBarPins !== undefined) {
      next.playerBarPins = normalizePlayerBarPins(patch.playerBarPins);
    }
    if (ctx.profiles?.list().active.kids) next.showAdult = false;
    if (patch.accessPin !== undefined && !String(next.accessPin ?? '').trim()) delete next.accessPin;
    ctx.settings.set(next);
    if (patch.debrid !== undefined) debrid.invalidateCache();
    if (patch.downloadConnections !== undefined) ctx.downloads.connections = Math.max(1, Math.min(8, Number(patch.downloadConnections) || 4));
    if (patch.warpDns !== undefined) ctx.warp.dns = String(patch.warpDns ?? '');
    if (patch.warpEndpoint !== undefined) {
      const rawEp = String(patch.warpEndpoint ?? '').trim();
      if (rawEp && !normalizeWarpEndpoint(rawEp)) fail(400, 'warpEndpoint must be host:port (e.g. 162.159.192.1:2408)');
      next.warpEndpoint = rawEp ? normalizeWarpEndpoint(rawEp) : undefined;
      ctx.warp.customEndpoint = next.warpEndpoint ?? '';
    }
    if (patch.downloadsFolder !== undefined) ctx.downloads.downloadsFolder = String(patch.downloadsFolder ?? '');
    if (patch.aioUrl !== undefined) { ctx.catalog.clearMemo(); deps.homeCache.clear(); }
    if (patch.mdblistKey !== undefined) ctx.mdblist?.clearCache();
    if (patch.catalogAddons !== undefined) deps.setCatalogAddonsCache(null);
    if (patch.nuvioPlugins !== undefined) ctx.nuvioPlugins?.clearCache();
    if (patch.proxyUrl !== undefined || patch.warpCli !== undefined || patch.warpBrowser !== undefined) await deps.notifyWarpChanged();
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ...publicSettings(next), restartRequired: false });
  }));
}
