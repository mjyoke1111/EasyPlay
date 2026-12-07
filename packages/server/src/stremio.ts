import { Router, type NextFunction, type Request, type Response } from 'express';
import {
  APP_NAME,
  APP_VERSION,
  cleanHost,
  DESKTOP_UA,
  isChallengeHtml,
  qrSvg,
  rankDeeplinks,
  type RaceStreamCandidate
} from '@easyplay/core';
import { isImageStreamUrl } from './unpng';
import { ah, applyCorsHeaders, escapeHtml, lanAddresses, streamRequest, type Dispatcher } from './util';
import { getAccessPin, isDirectLoopbackRequest, pinMatches, type ServerCtx } from './api';
import { resolveLanBase } from './pair';
import { PinRateLimiter, clientIpOf, resolveSafeOrigin } from './ssrf';

interface StremioConfig {
  pin?: string;
  maxQuality?: number;
  minQuality?: number;
  onlyQualities?: number[];
  maxSites?: number;
  mode?: 'proxy' | 'direct';
}

interface ProbeSite {
  url: string;
  host: string;
  has4k: boolean;
}

interface HostProbe {
  at: number;
  ms: number;
  ok: boolean;
  challenged: boolean;
}

const HTTP_RE = /^https?:\/\//i;
const QR_SCHEME_RE = /^(?:stremio|https?):\/\//i;
const LOOPBACK_HOST_RE = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i;
const STREMIO_QR_PATH_RE = /^\/stremio(?:\/[A-Za-z0-9_-]{1,512})?\/(?:manifest\.json|configure)$/;
const CTRL_RE = /[\x00-\x1f\x7f]/;
const PROBE_TTL = 6 * 60_000;
const PROBE_CACHE_MAX = 256;
const PROBE_MAX_BYTES = 16 * 1024;
const PROBE_BATCH = 12;

/** Per-host health cache so reordering or subsetting sites still hits cache. */
const hostProbeCache = new Map<string, HostProbe>();
const hostProbeInflight = new Map<string, Promise<HostProbe>>();

function parseConfigToken(raw?: string): StremioConfig {
  if (!raw) return {};
  try {
    const pad = raw.length % 4 === 0 ? raw : raw + '='.repeat(4 - (raw.length % 4));
    const obj = JSON.parse(Buffer.from(pad.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')) as Record<
      string,
      unknown
    >;
    const out: StremioConfig = {};
    if (typeof obj.pin === 'string' && obj.pin.trim()) out.pin = obj.pin.trim();
    const pos = (v: unknown) => {
      const n = Number(v ?? 0);
      return n > 0 && Number.isFinite(n) ? n : 0;
    };
    const mq = pos(obj.maxQuality);
    if (mq) out.maxQuality = mq;
    const minQ = pos(obj.minQuality);
    if (minQ) out.minQuality = minQ;
    if (Array.isArray(obj.onlyQualities)) {
      const list = obj.onlyQualities.map(Number).filter((n) => Number.isFinite(n) && n > 0);
      if (list.length) out.onlyQualities = list;
    }
    const mc = pos(obj.maxSites);
    if (mc) out.maxSites = Math.min(24, mc);
    if (obj.mode === 'direct' || obj.mode === 'proxy') out.mode = obj.mode;
    return out;
  } catch {
    return {};
  }
}

function buildProxyStreamUrl(origin: string, cand: RaceStreamCandidate, pin: string): string {
  const qs = new URLSearchParams({ url: cand.url });
  const h = cand.headers ?? {};
  if (h['user-agent']) qs.set('ua', h['user-agent']);
  if (h.referer) qs.set('ref', h.referer);
  if (h.origin) qs.set('origin', h.origin);
  if (h.cookie) qs.set('ck', h.cookie);
  if (pin) qs.set('pin', pin);
  return `${origin}/api/proxy?${qs.toString()}`;
}

function parseStremioId(
  type: 'movie' | 'series',
  rawId: string
): { imdb?: string; tmdb?: string; season: number; episode: number } | null {
  let clean: string;
  try {
    clean = decodeURIComponent(rawId).replace(/\.json$/i, '').trim();
  } catch {
    return null;
  }
  if (!clean) return null;
  const parts = clean.split(':');
  const ep = (i: number) => (type === 'series' ? Math.max(1, Number(parts[i] ?? 1) || 1) : 1);
  if (parts[0] === 'tmdb' && parts[1] && /^\d+$/.test(parts[1])) {
    return { tmdb: parts[1], season: ep(2), episode: ep(3) };
  }
  if (/^tt\d+$/i.test(parts[0])) {
    return { imdb: parts[0], season: ep(1), episode: ep(2) };
  }
  return null;
}

function formatStremioStream(
  cand: RaceStreamCandidate,
  origin: string,
  cfg: StremioConfig,
  pin: string
): Record<string, unknown> {
  const headers = cand.headers && Object.keys(cand.headers).length ? cand.headers : undefined;
  const needsProxy = cfg.mode !== 'direct' || isImageStreamUrl(cand.url);
  const finalUrl = needsProxy ? buildProxyStreamUrl(origin, cand, pin) : cand.url;
  const speedSec = (Math.max(1, cand.ttfbMs || cand.elapsedMs || 0) / 1000).toFixed(2);
  const qLabel =
    cand.qualityLabel || (cand.qualityHeight >= 2160 ? '4K' : cand.qualityHeight > 0 ? `${cand.qualityHeight}p` : 'Auto');
  const viaTag =
    cand.via === 'addon' ? 'Direct Addon' : cand.via === 'http' ? 'Fast HTTP' : cand.via === 'cache' ? 'Cached' : 'Browser';

  const behaviorHints: Record<string, unknown> = {
    bingeGroup: `easyplay-${cleanHost(cand.host) || 'stream'}`
  };
  if (!needsProxy && headers) {
    behaviorHints.notWebReady = true;
    behaviorHints.proxyHeaders = { request: headers };
  }

  const subtitles = (cand.subtitles ?? [])
    .filter((s) => s && HTTP_RE.test(s.url))
    .slice(0, 12)
    .map((s, idx) => ({ id: `ep-sub-${idx}`, url: s.url, lang: s.lang || s.label || 'eng' }));

  return {
    name: `▶ ${APP_NAME}\n${qLabel}`,
    title: `🎬 ${cand.host} · ${speedSec}s · ${String(cand.type || 'hls').toUpperCase()}\n⚡ ${viaTag} · ${needsProxy ? 'Proxy' : 'Direct'}`,
    url: finalUrl,
    behaviorHints,
    ...(subtitles.length ? { subtitles } : {})
  };
}

function putHostProbe(hostKey: string, entry: HostProbe): void {
  if (hostProbeCache.has(hostKey)) hostProbeCache.delete(hostKey);
  else if (hostProbeCache.size >= PROBE_CACHE_MAX) {
    const oldest = hostProbeCache.keys().next().value;
    if (oldest) hostProbeCache.delete(oldest);
  }
  hostProbeCache.set(hostKey, entry);
}

/** Read at most 16 KB from the response body and immediately cancel the stream. */
async function probeHost(site: ProbeSite, dispatcher: Dispatcher | undefined, allowLoopback = false): Promise<HostProbe> {
  const key = cleanHost(site.host) || site.host.toLowerCase();
  const cached = hostProbeCache.get(key);
  if (cached && Date.now() - cached.at < PROBE_TTL) return cached;
  const pending = hostProbeInflight.get(key);
  if (pending) return pending;

  const job = (async (): Promise<HostProbe> => {
    const t0 = Date.now();
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 4500);
    timer.unref?.();
    let entry: HostProbe = { at: Date.now(), ms: Number.POSITIVE_INFINITY, ok: false, challenged: false };
    try {
      const res = await streamRequest(site.url, {
        headers: { 'user-agent': DESKTOP_UA, accept: 'text/html,*/*' },
        dispatcher,
        timeoutMs: 4500,
        signal: ac.signal,
        allowLoopback
      });
      let head = '';
      if (res.body) {
        const reader = res.body.getReader();
        const chunks: Uint8Array[] = [];
        let total = 0;
        try {
          while (total < PROBE_MAX_BYTES) {
            const { done, value } = await reader.read();
            if (done || !value) break;
            const take = Math.min(value.length, PROBE_MAX_BYTES - total);
            chunks.push(take < value.length ? value.subarray(0, take) : value);
            total += take;
          }
        } finally {
          await reader.cancel().catch(() => undefined);
        }
        if (total > 0) head = Buffer.concat(chunks, total).toString('utf8');
      }
      entry = { at: Date.now(), ms: Date.now() - t0, ok: res.status < 400, challenged: isChallengeHtml(head) };
    } catch {
      /* unreachable host stays marked Infinity */
    } finally {
      clearTimeout(timer);
      putHostProbe(key, entry);
    }
    return entry;
  })();

  hostProbeInflight.set(key, job);
  try {
    return await job;
  } finally {
    hostProbeInflight.delete(key);
  }
}

/** Rank candidate sites by fast 16 KB HTTP probe using the per-host TTL health map. */
async function rankSitesByResponse(
  sites: ProbeSite[],
  limit: number,
  dispatcher: Dispatcher | undefined,
  allowLoopback = false
): Promise<ProbeSite[]> {
  if (!sites.length) return sites;
  const now = Date.now();
  const toProbe: ProbeSite[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < sites.length && i < limit; i++) {
    const s = sites[i];
    const key = cleanHost(s.host) || s.host.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const hit = hostProbeCache.get(key);
    if (!hit || now - hit.at >= PROBE_TTL) toProbe.push(s);
  }
  for (let i = 0; i < toProbe.length; i += PROBE_BATCH) {
    await Promise.allSettled(toProbe.slice(i, i + PROBE_BATCH).map((s) => probeHost(s, dispatcher, allowLoopback)));
  }
  const score = (s: ProbeSite): number => {
    const r = hostProbeCache.get(cleanHost(s.host) || s.host.toLowerCase());
    if (!r) return 5000;
    if (!Number.isFinite(r.ms)) return 9000;
    if (r.challenged) return 6000;
    return r.ms + (r.ok ? 0 : 2000);
  };
  return [...sites].sort((a, b) => score(a) - score(b) || Number(b.has4k) - Number(a.has4k));
}

/** Shortlist hosts proven reachable and unchallenged in the per-host TTL map. */
function aliveSites(sites: ProbeSite[]): ProbeSite[] {
  const now = Date.now();
  const hit = sites.filter((s) => {
    const r = hostProbeCache.get(cleanHost(s.host) || s.host.toLowerCase());
    return Boolean(r && now - r.at < PROBE_TTL && Number.isFinite(r.ms) && r.ok && !r.challenged);
  });
  return hit.length ? hit : sites;
}

function isAllowedStremioQrUrl(raw: string, allowedHosts: Set<string>): boolean {
  if (!raw || raw.length > 2048 || CTRL_RE.test(raw) || !QR_SCHEME_RE.test(raw)) return false;
  let parsed: URL;
  try {
    parsed = new URL(raw.replace(/^stremio:\/\//i, 'https://'));
  } catch {
    return false;
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return false;
  if (!STREMIO_QR_PATH_RE.test(parsed.pathname)) return false;
  return allowedHosts.has(parsed.host.toLowerCase());
}

function safeJsStr(val: string): string {
  return JSON.stringify(val)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function configureHtml(origin: string, rawConfig: string, pinRequired: boolean): string {
  const safeOrigin = escapeHtml(origin);
  const safeOriginJs = safeJsStr(origin);
  const safeCfg = safeJsStr(rawConfig);
  const qrData = `data:image/svg+xml;utf8,${encodeURIComponent(qrSvg(`${origin}/stremio/manifest.json`, 150))}`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${APP_NAME} — Stremio &amp; Nuvio Addon</title>
<style>
:root{color-scheme:dark}*{box-sizing:border-box}
body{margin:0;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#0e0c13;color:#f4f2fa;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px}
.card{width:100%;max-width:640px;background:#171320;border:1px solid rgba(255,255,255,.1);border-radius:18px;padding:28px;box-shadow:0 24px 64px rgba(0,0,0,.5)}
h1{margin:0 0 6px;font-size:1.55rem;display:flex;align-items:center;gap:10px}
.badge{font-size:.72rem;background:rgba(139,92,246,.22);color:#c4b5fd;padding:3px 9px;border-radius:999px;font-weight:600}
p.sub{margin:0 0 22px;color:#a79fb8;line-height:1.5;font-size:.95rem}
label{display:block;font-size:.84rem;color:#cfc9dc;margin:14px 0 6px;font-weight:600}
select,input{width:100%;background:#100d17;border:1px solid rgba(255,255,255,.14);color:#fff;border-radius:10px;padding:10px 12px;font-size:.95rem}
.urlbox{margin-top:18px;background:#0c0912;border:1px solid rgba(139,92,246,.35);border-radius:12px;padding:12px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:.82rem;color:#c4b5fd;word-break:break-all}
.actions{display:flex;flex-wrap:wrap;gap:10px;margin-top:18px}
.btn{display:inline-flex;align-items:center;justify-content:center;gap:8px;padding:11px 16px;border-radius:10px;font-weight:600;font-size:.92rem;text-decoration:none;border:1px solid rgba(255,255,255,.14);background:#231d32;color:#fff;cursor:pointer}
.btn.primary{background:#8b5cf6;border-color:#8b5cf6}.btn.nuvio{background:#0ea5e9;border-color:#0ea5e9}.btn:hover{filter:brightness(1.08)}
.divider{height:1px;background:rgba(255,255,255,.08);margin:22px 0}.muted{color:#9c94ad;font-size:.84rem;line-height:1.45}
.toast{margin-top:10px;min-height:20px;font-size:.85rem;color:#86efac}
.qr-card{display:flex;gap:14px;align-items:center;background:#0f0c16;border:1px solid rgba(255,255,255,.08);border-radius:14px;padding:14px;margin-bottom:6px}
.qr{background:#fff;border-radius:10px;padding:6px;flex:0 0 auto}.grow{flex:1 1 auto;min-width:0}.card-title{font-weight:600;font-size:.95rem}
.qgrid{display:flex;flex-wrap:wrap;gap:8px;margin-top:4px}
.qopt{display:inline-flex;align-items:center;gap:6px;background:#100d17;border:1px solid rgba(255,255,255,.14);border-radius:9px;padding:8px 11px;font-size:.88rem;cursor:pointer}
.qopt input{width:auto;margin:0}
</style></head><body><div class="card">
<h1>▶ ${APP_NAME} <span class="badge">v${APP_VERSION} · Stremio &amp; Nuvio</span></h1>
<p class="sub">Tap a button to install this as a stream addon. easyPLAY keeps finding the links on this machine; Stremio and Nuvio just show and play them.</p>
<div class="qr-card"><img class="qr" id="qrImg" src="${qrData}" width="150" height="150" alt="Install QR code" />
<div class="grow"><div class="card-title">Scan to install</div>
<p class="muted" style="margin:4px 0 0">Point your phone camera at the code, or open the address below on the device running Nuvio / Stremio.</p></div></div>
<div class="actions">
<a class="btn primary" id="stremioApp" href="#">⚡ Install in Stremio</a>
<a class="btn nuvio" id="nuvioApp" href="#">⚡ Install in Nuvio</a>
<a class="btn" id="stremioWeb" href="#" target="_blank" rel="noreferrer">🌐 Stremio Web</a></div>
<p class="muted" id="httpNote" style="display:none;margin:10px 0 0">This server is plain <b>HTTP</b>. Stremio and Nuvio turn a <code>stremio://</code> link into <code>https://</code>, which fails here — copy the URL and paste it into <b>Nuvio → Addons → Add Addon</b> (or <b>Stremio → Addons</b>).</p>
<div class="urlbox" id="manifestUrl">${safeOrigin}/stremio/manifest.json</div>
<div class="actions"><button class="btn" id="copyAddon" type="button">📋 Copy addon URL</button></div>
<div class="divider"></div>
<label>Qualities to list</label>
<div class="qgrid" id="qgrid">
<label class="qopt"><input type="checkbox" value="2160" data-q /> 4K (2160p)</label>
<label class="qopt"><input type="checkbox" value="1080" data-q /> 1080p</label>
<label class="qopt"><input type="checkbox" value="720" data-q /> 720p</label>
<label class="qopt"><input type="checkbox" value="480" data-q /> 480p</label>
<label class="qopt"><input type="checkbox" value="360" data-q /> 360p</label></div>
<p class="muted" style="margin:6px 0 0">Tick the qualities you want offered. Leave all unticked to list everything.</p>
<label for="maxSites">Sites to search</label>
<select id="maxSites"><option value="8">8 sites (fastest)</option><option value="16" selected>16 sites (balanced)</option><option value="24">24 sites (most results, slower)</option></select>
<label for="mode">Stream delivery</label>
<select id="mode"><option value="proxy">Smart proxy (recommended — fixes Referer, CORS &amp; PNG-TS)</option><option value="direct">Direct URLs + proxyHeaders (no proxy bandwidth)</option></select>
<label for="pin">Server access PIN ${pinRequired ? '(required on LAN/remote)' : '(optional)'}</label>
<input id="pin" type="password" placeholder="Leave blank if no PIN is configured" />
<div class="toast" id="toast"></div></div>
<script>(()=>{
const $=id=>document.getElementById(id),origin=${safeOriginJs}||location.origin,sitesEl=$('maxSites'),mEl=$('mode'),pEl=$('pin'),urlEl=$('manifestUrl'),appEl=$('stremioApp'),webEl=$('stremioWeb'),nuvioEl=$('nuvioApp'),qrEl=$('qrImg'),noteEl=$('httpNote'),toastEl=$('toast'),qEls=[...document.querySelectorAll('[data-q]')];
try{const raw=${safeCfg};if(raw){const pad=raw.length%4?raw+'='.repeat(4-raw.length%4):raw,cfg=JSON.parse(atob(pad.replace(/-/g,'+').replace(/_/g,'/')));if(Array.isArray(cfg.onlyQualities))qEls.forEach(el=>el.checked=cfg.onlyQualities.includes(+el.value));if(cfg.maxSites)sitesEl.value=String(cfg.maxSites);if(cfg.mode)mEl.value=cfg.mode;if(cfg.pin)pEl.value=cfg.pin;}}catch{}
const copy=async(text,msg)=>{try{await navigator.clipboard.writeText(text);toastEl.textContent=msg;}catch{toastEl.textContent=text;}};
const update=()=>{
const cfg={},picked=qEls.filter(el=>el.checked).map(el=>+el.value);
if(picked.length)cfg.onlyQualities=picked;if(+sitesEl.value!==16)cfg.maxSites=+sitesEl.value;if(mEl.value!=='proxy')cfg.mode=mEl.value;if(pEl.value.trim())cfg.pin=pEl.value.trim();
const hasCfg=Object.keys(cfg).length>0,token=hasCfg?btoa(JSON.stringify(cfg)).replace(/\\+/g,'-').replace(/\\//g,'_').replace(/=+$/g,''):'',manifest=hasCfg?origin+'/stremio/'+token+'/manifest.json':origin+'/stremio/manifest.json';
urlEl.textContent=manifest;const secure=origin.startsWith('https://'),deep=secure?manifest.replace(/^https?:\\/\\//i,'stremio://'):manifest;
appEl.href=nuvioEl.href=deep;appEl.textContent=secure?'⚡ Install in Stremio':'📋 Copy for Stremio';nuvioEl.textContent=secure?'⚡ Install in Nuvio':'📋 Copy for Nuvio';
appEl.onclick=secure?null:e=>{e.preventDefault();copy(manifest,'Copied — paste into Stremio → Addons');};
nuvioEl.onclick=secure?null:e=>{e.preventDefault();copy(manifest,'Copied — paste into Nuvio → Addons → Add Addon');};
noteEl.style.display=secure?'none':'block';webEl.href='https://web.stremio.com/#/addons?addon='+encodeURIComponent(manifest);qrEl.src='/stremio/qr.svg?u='+encodeURIComponent(manifest);
};
qEls.forEach(el=>el.addEventListener('change',update));sitesEl.addEventListener('change',update);mEl.addEventListener('change',update);pEl.addEventListener('input',update);update();
$('copyAddon').addEventListener('click',()=>copy(urlEl.textContent,'Copied — paste into Nuvio → Addons or Stremio → Addons'));
})();</script></body></html>`;
}

function withTimeout<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise<T>((resolve) => {
    let done = false;
    const finish = (val: T): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(val);
    };
    const timer = setTimeout(() => finish(fallback), ms);
    timer.unref?.();
    p.then(finish, () => finish(fallback));
  });
}

/** Stremio & Nuvio HTTP Addon router (`/stremio[/:config]/{manifest.json,configure,stream/:type/:id}`). */
export function stremioRoutes(ctx: ServerCtx): Router {
  const r = Router();

  r.options('/stremio*', (req, res) => {
    applyCorsHeaders(req, res);
    res.status(204).end();
  });

  const pinLimiter = ctx.pinLimiter ?? new PinRateLimiter();
  const serverPort = (): number => ctx.port || ctx.settings.get().port || 8085;
  const reqOrigin = (req: Request): string => resolveSafeOrigin(req, serverPort());
  const configureOrigin = (req: Request): string => {
    const origin = reqOrigin(req);
    try {
      const host = new URL(origin).host;
      if (LOOPBACK_HOST_RE.test(host)) return resolveLanBase(req, serverPort());
    } catch { /* keep origin */ }
    return origin;
  };
  const allowedQrHosts = (req: Request): Set<string> => {
    const hosts = new Set<string>();
    const addOrigin = (o: string): void => {
      try {
        const u = new URL(o);
        if (u.host) hosts.add(u.host.toLowerCase());
      } catch { /* ignore */ }
    };
    const p = serverPort();
    addOrigin(reqOrigin(req));
    addOrigin(resolveLanBase(req, p));
    for (const h of ['localhost', '127.0.0.1', '[::1]', ...lanAddresses()]) {
      addOrigin(`http://${h}:${p}`);
      addOrigin(`https://${h}:${p}`);
    }
    return hosts;
  };

  const checkPin = (req: Request, cfg: StremioConfig): { ok: boolean; pin: string; locked?: boolean; retryAfterSec?: number } => {
    const expected = getAccessPin(ctx.settings);
    if (!expected) return { ok: true, pin: '' };
    const provided = cfg.pin || String(req.header('x-easyplay-pin') ?? req.query.pin ?? '');
    if (isDirectLoopbackRequest(req)) return { ok: true, pin: pinMatches(expected, provided) ? expected : '' };
    const ip = clientIpOf(req);
    const rl = pinLimiter.check(ip);
    if (!rl.allowed) return { ok: false, pin: '', locked: true, retryAfterSec: rl.retryAfterSec };
    if (pinMatches(expected, provided)) {
      pinLimiter.recordSuccess(ip);
      return { ok: true, pin: provided };
    }
    const failOut = pinLimiter.recordFailure(ip);
    if (failOut.locked) return { ok: false, pin: '', locked: true, retryAfterSec: failOut.retryAfterSec };
    return { ok: false, pin: '' };
  };

  const sendManifest = (req: Request, res: Response): void => {
    applyCorsHeaders(req, res);
    const origin = reqOrigin(req);
    const cfg = parseConfigToken(req.params.config);
    const modeLabel = cfg.mode === 'direct' ? ' (Direct)' : '';
    const qualLabel = cfg.maxQuality
      ? ` · ≤${cfg.maxQuality}p`
      : cfg.onlyQualities?.length
        ? ` · ${cfg.onlyQualities.map((q) => (q >= 2160 ? '4K' : `${q}p`)).join('/')}`
        : '';
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      id: 'org.easyplay.addon',
      version: APP_VERSION,
      name: `${APP_NAME}${modeLabel}${qualLabel}`,
      description:
        'Multi-site scraped streams from easyPLAY (fast HTTP + 2-hop iframe + Chromium engine + header/PNG proxy) for Stremio and Nuvio.',
      logo: `${origin}/icon-256.png`,
      resources: ['stream'],
      types: ['movie', 'series'],
      idPrefixes: ['tt', 'tmdb:'],
      catalogs: [],
      behaviorHints: { configurable: true, configurationRequired: false }
    });
  };

  const sendConfigure = (req: Request, res: Response): void => {
    applyCorsHeaders(req, res);
    res.setHeader('Cache-Control', 'no-cache');
    res.type('html').send(configureHtml(configureOrigin(req), String(req.params.config ?? ''), Boolean(getAccessPin(ctx.settings))));
  };

  r.get('/stremio/manifest.json', sendManifest);
  r.get('/stremio/:config/manifest.json', sendManifest);
  r.get('/stremio', sendConfigure);
  r.get('/stremio/configure', sendConfigure);
  r.get('/stremio/:config/configure', sendConfigure);

  r.get('/stremio/qr.svg', (req, res) => {
    applyCorsHeaders(req, res);
    const u = String(req.query.u ?? '').trim();
    if (!isAllowedStremioQrUrl(u, allowedQrHosts(req))) {
      res.status(400).type('text').send('bad url');
      return;
    }
    res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.send(qrSvg(u, 220));
  });

  const handleStream = ah(async (req: Request, res: Response): Promise<void> => {
    applyCorsHeaders(req, res);
    const rawType = String(req.params.type ?? '');
    if (rawType !== 'movie' && rawType !== 'series') {
      res.status(400).json({ streams: [], error: 'unsupported type' });
      return;
    }
    const cfg = parseConfigToken(req.params.config);
    const auth = checkPin(req, cfg);
    if (!auth.ok) {
      if (auth.locked) {
        if (auth.retryAfterSec) res.setHeader('Retry-After', String(auth.retryAfterSec));
        res.status(429).json({ streams: [], error: 'Too many invalid PIN attempts. Please wait and try again.' });
        return;
      }
      res.status(401).json({ streams: [], error: 'PIN required — configure addon with your easyPLAY PIN' });
      return;
    }
    const parsedId = ctx.racer ? parseStremioId(rawType, String(req.params.id ?? '')) : null;
    if (!ctx.racer || !parsedId) {
      res.json({ streams: [] });
      return;
    }

    let imdb = parsedId.imdb ?? '';
    let tmdb = parsedId.tmdb ?? '';
    let title = '';
    let year = '';
    let anime = false;
    const metaLookupId = !tmdb && imdb ? imdb : tmdb && (!imdb || !title) ? `tmdb:${tmdb}` : '';
    if (metaLookupId) {
      const meta = await withTimeout(ctx.catalog.meta(rawType, metaLookupId), 8_000, null);
      if (meta) {
        if (!tmdb && meta.tmdb) tmdb = meta.tmdb;
        if (!imdb && /^tt\d+$/i.test(meta.id ?? '')) imdb = meta.id;
        title = meta.name ?? '';
        year = (meta.year ?? '').split(/[–-]/)[0].trim();
        anime = Boolean(meta.anime);
      }
    }

    const rawDeeplinks = tmdb || imdb
      ? await withTimeout(ctx.catalog.resolveDeeplinks(tmdb, rawType, parsedId.season, parsedId.episode, anime, imdb), 8_000, [])
      : [];
    const rankedUrls = rankDeeplinks(rawDeeplinks, ctx.settings.get().siteRules ?? {}).map((d) => ({
      url: d.url,
      host: d.host,
      has4k: Boolean(d.has4k)
    }));
    const allowLoopback = isDirectLoopbackRequest(req);
    const probeWindow = Math.min(48, rankedUrls.length);
    const probed = await rankSitesByResponse(rankedUrls.slice(0, probeWindow), probeWindow, ctx.dispatcher, allowLoopback);
    const probeRank = new Map<string, number>();
    probed.forEach((p, idx) => probeRank.set(p.url, idx));
    const ordered = [...rankedUrls].sort((a, b) => {
      const pa = ctx.racer?.hostPriority(a.host) ?? 0;
      const pb = ctx.racer?.hostPriority(b.host) ?? 0;
      if (pa !== pb) return pb - pa;
      if (a.has4k !== b.has4k) return Number(b.has4k) - Number(a.has4k);
      return (probeRank.get(a.url) ?? 999) - (probeRank.get(b.url) ?? 999);
    });
    const alive = aliveSites(ordered);
    const sites = (alive.length >= 4 ? alive : ordered).slice(0, cfg.maxSites ?? 16);
    const maxQuality = cfg.maxQuality ?? (Number(ctx.settings.get().maxQuality ?? 0) || 0);

    let raceResult: Awaited<ReturnType<typeof ctx.racer.race>>;
    try {
      raceResult = await ctx.racer.race({
        sites,
        title,
        year,
        imdb: imdb || undefined,
        tmdb: tmdb || undefined,
        mediaType: rawType,
        season: rawType === 'series' ? parsedId.season : undefined,
        episode: rawType === 'series' ? parsedId.episode : undefined,
        maxQuality: maxQuality || undefined,
        enumerate: true,
        minQuality: cfg.minQuality,
        onlyQualities: cfg.onlyQualities,
        maxResults: Math.min(40, sites.length + 8),
        enumerateBudgetMs: 20_000,
        perSiteTimeoutMs: 6_000,
        allowLoopback
      });
    } catch (err) {
      ctx.log.warn({ err, type: rawType, id: req.params.id }, 'stremio stream race failed');
      res.setHeader('Cache-Control', 'no-cache');
      res.json({ streams: [] });
      return;
    }

    if (raceResult.winner?.siteSession) {
      void ctx.site.close(raceResult.winner.siteSession).catch(() => undefined);
    }
    if (res.writableEnded || req.destroyed) return;
    if (!raceResult.ok || !raceResult.winner) {
      res.setHeader('Cache-Control', 'no-cache');
      res.json({ streams: [] });
      return;
    }

    const origin = reqOrigin(req);
    const seen = new Set<string>();
    const streams: Array<Record<string, unknown>> = [];
    for (const c of [raceResult.winner, ...raceResult.backups]) {
      if (!c?.url || seen.has(c.url)) continue;
      seen.add(c.url);
      streams.push(formatStremioStream(c, origin, cfg, auth.pin));
    }
    res.setHeader('Cache-Control', 'no-store');
    res.json({ streams });
  });

  r.get('/stremio/stream/:type/:id', handleStream);
  r.get('/stremio/:config/stream/:type/:id', handleStream);

  // Explicit JSON 404 for unsupported Stremio addon resources (e.g. /stremio/catalog/*)
  // so clients never receive SPA index.html as HTTP 200.
  const sendStremioNotFound = (req: Request, res: Response): void => {
    applyCorsHeaders(req, res);
    res.status(404).json({ err: 'not found' });
  };
  r.all('/stremio/catalog/*', sendStremioNotFound);
  r.all('/stremio/:config/catalog/*', sendStremioNotFound);
  r.all('/stremio/*', sendStremioNotFound);

  r.use((err: Error, req: Request, res: Response, next: NextFunction) => {
    if (err instanceof URIError && req.path.startsWith('/stremio/')) {
      applyCorsHeaders(req, res);
      if (req.path.includes('/stream/')) res.status(200).json({ streams: [] });
      else res.status(400).json({ error: 'invalid url encoding' });
      return;
    }
    next(err);
  });

  return r;
}
