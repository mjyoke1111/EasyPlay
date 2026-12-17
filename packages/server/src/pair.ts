import { Router, type Request, type Response } from 'express';
import { APP_NAME, APP_VERSION, qrSvg, safeJsonForScript } from '@easyplay/core';
import { getAccessPin, pinMatches, type ServerCtx } from './api';
import { applyCorsHeaders, escapeHtml, generateShortCode, lanAddresses, normalizeShortCode, SHORT_CODE_ALPHABET } from './util';
import { clientIpOf, resolveSafeOrigin, validateHostHeader } from './ssrf';

/** Unambiguous 32-character uppercase alphabet (no 0/O/1/I). */
export const PAIR_ALPHABET = SHORT_CODE_ALPHABET;
export const PAIR_CODE_LENGTH = 6;
export const PAIR_TTL_MS = 5 * 60 * 1000;
export const PAIR_GRACE_MS = 30 * 1000;
export const PAIR_MAX_SESSIONS = 100;
export const PAIR_START_RATE_LIMIT = 20;
export const PAIR_COMPLETE_RATE_LIMIT = 15;
export const PAIR_RATE_WINDOW_MS = 60 * 1000;
export const PAIR_MAX_FAILED_PIN_ATTEMPTS = 5;

export type PairStatus = 'pending' | 'paired' | 'expired';

export interface PairSession {
  code: string;
  deviceName?: string;
  platform?: string;
  status: 'pending' | 'paired';
  createdAt: number;
  expiresAt: number;
  pairedAt?: number;
  serverUrl?: string;
  pin?: string;
  pinClaimed?: boolean;
  failedPinAttempts?: number;
}

export interface PairStoreOptions {
  ttlMs?: number;
  graceMs?: number;
  maxSessions?: number;
  now?: () => number;
}

export function normalizePairCode(raw: string): string {
  return normalizeShortCode(raw, PAIR_CODE_LENGTH);
}

/** Generate a 6-character uppercase pairing code with zero modulo bias. */
export function generatePairCode(): string {
  return generateShortCode(PAIR_CODE_LENGTH);
}

function sanitizeLabel(raw: unknown, maxLen = 64): string | undefined {
  if (typeof raw !== 'string') return undefined;
  return raw.replace(/[\r\n\t]+/g, ' ').trim().slice(0, maxLen) || undefined;
}

function normalizeServerUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed || !/^https?:\/\/[^\s]+$/i.test(trimmed)) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    return `${parsed.protocol}//${parsed.host}${parsed.pathname.replace(/\/+$/, '')}`;
  } catch {
    return undefined;
  }
}

/** Resolve the best LAN-reachable base URL for QR pairing links and TV callbacks. */
export function resolveLanBase(req: Request, port: number): string {
  const trustProxy = process.env.TRUST_PROXY === '1';
  const fwdProto = trustProxy ? String(req.header('x-forwarded-proto') ?? '').split(',')[0].trim().toLowerCase() : '';
  const rawFwdHost = trustProxy ? String(req.header('x-forwarded-host') ?? '').split(',')[0].trim() : '';
  const fwdHost = rawFwdHost ? validateHostHeader(rawFwdHost) : null;
  if (fwdProto === 'https' && fwdHost && !/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(fwdHost)) {
    return `https://${fwdHost}`;
  }
  const ips = lanAddresses();
  if (ips.length > 0) return `http://${ips[0]}:${port}`;
  return resolveSafeOrigin(req, port);
}

/** Bounded in-memory pairing store for TV Quick-Pair sessions (5m TTL, max 100, one-shot PIN). */
export class PairStore {
  private readonly sessions = new Map<string, PairSession>();
  private readonly ttlMs: number;
  private readonly graceMs: number;
  private readonly maxSessions: number;
  private readonly now: () => number;

  constructor(opts: PairStoreOptions = {}) {
    this.ttlMs = opts.ttlMs ?? PAIR_TTL_MS;
    this.graceMs = opts.graceMs ?? PAIR_GRACE_MS;
    this.maxSessions = opts.maxSessions ?? PAIR_MAX_SESSIONS;
    this.now = opts.now ?? (() => Date.now());
  }

  prune(): void {
    const t = this.now();
    for (const [code, s] of this.sessions) {
      if (t >= s.expiresAt) {
        this.sessions.delete(code);
      } else if (s.status === 'paired' && s.pairedAt !== undefined && t >= s.pairedAt + this.graceMs) {
        s.pin = undefined;
        s.pinClaimed = true;
        this.sessions.delete(code);
      }
    }
  }

  size(): number {
    this.prune();
    return this.sessions.size;
  }

  start(info: { deviceName?: string; platform?: string } = {}): PairSession {
    this.prune();
    while (this.sessions.size >= this.maxSessions) {
      const oldest = this.sessions.keys().next().value;
      if (!oldest) break;
      this.sessions.delete(oldest);
    }
    let code = generatePairCode();
    for (let i = 0; i < 16 && this.sessions.has(code); i++) code = generatePairCode();
    const createdAt = this.now();
    const session: PairSession = {
      code,
      deviceName: sanitizeLabel(info.deviceName, 64),
      platform: sanitizeLabel(info.platform, 32),
      status: 'pending',
      createdAt,
      expiresAt: createdAt + this.ttlMs
    };
    this.sessions.set(code, session);
    return session;
  }

  peek(rawCode: string): PairSession | null {
    this.prune();
    const code = normalizePairCode(rawCode);
    if (code.length !== PAIR_CODE_LENGTH) return null;
    const session = this.sessions.get(code);
    if (!session || this.now() >= session.expiresAt) {
      this.sessions.delete(code);
      return null;
    }
    return session;
  }

  readStatus(
    rawCode: string,
    opts: { peek?: boolean } = {}
  ): { status: PairStatus; serverUrl?: string; pin?: string; deviceName?: string; platform?: string; expiresAt?: number } {
    const s = this.peek(rawCode);
    if (!s) return { status: 'expired' };
    if (s.status === 'pending') {
      return {
        status: 'pending',
        ...(s.deviceName ? { deviceName: s.deviceName } : {}),
        ...(s.platform ? { platform: s.platform } : {}),
        expiresAt: s.expiresAt
      };
    }
    const base = {
      status: 'paired' as const,
      ...(s.serverUrl ? { serverUrl: s.serverUrl } : {}),
      ...(s.deviceName ? { deviceName: s.deviceName } : {})
    };
    if (opts.peek) return base;
    const pinToReturn = s.pin && !s.pinClaimed ? s.pin : undefined;
    if (pinToReturn) {
      s.pin = undefined;
      s.pinClaimed = true;
    }
    return pinToReturn ? { ...base, pin: pinToReturn } : base;
  }

  complete(rawCode: string, data: { serverUrl: string; pin?: string }): PairSession | null {
    const s = this.peek(rawCode);
    if (!s || s.status !== 'pending') return null;
    const t = this.now();
    s.status = 'paired';
    s.serverUrl = data.serverUrl;
    s.pin = data.pin || undefined;
    s.pinClaimed = false;
    s.pairedAt = t;
    s.expiresAt = Math.min(s.expiresAt, t + this.graceMs);
    return s;
  }

  recordFailedPin(
    rawCode: string,
    maxAttempts = PAIR_MAX_FAILED_PIN_ATTEMPTS
  ): { locked: boolean; attempts: number } {
    const s = this.peek(rawCode);
    if (!s || s.status !== 'pending') return { locked: false, attempts: 0 };
    const attempts = (s.failedPinAttempts ?? 0) + 1;
    s.failedPinAttempts = attempts;
    if (attempts >= maxAttempts) {
      this.sessions.delete(s.code);
      return { locked: true, attempts };
    }
    return { locked: false, attempts };
  }
}

class SlidingWindowLimiter {
  private readonly buckets = new Map<string, number[]>();
  private readonly maxKeys = 512;

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly now: () => number = () => Date.now()
  ) {}

  check(key: string): { allowed: boolean; retryAfterSec: number } {
    const t = this.now();
    const cutoff = t - this.windowMs;
    let stamps = this.buckets.get(key);
    if (stamps) {
      let idx = 0;
      while (idx < stamps.length && stamps[idx] <= cutoff) idx++;
      if (idx > 0) stamps = stamps.slice(idx);
    } else {
      stamps = [];
    }
    if (stamps.length >= this.limit) {
      this.buckets.set(key, stamps);
      const retryMs = Math.max(1000, stamps[0] + this.windowMs - t);
      return { allowed: false, retryAfterSec: Math.ceil(retryMs / 1000) };
    }
    stamps.push(t);
    if (this.buckets.has(key)) this.buckets.delete(key);
    this.buckets.set(key, stamps);
    while (this.buckets.size > this.maxKeys) {
      const oldest = this.buckets.keys().next().value;
      if (oldest === undefined) break;
      this.buckets.delete(oldest);
    }
    return { allowed: true, retryAfterSec: 0 };
  }
}

/** Zero-CDN, XSS-safe, mobile-responsive TV Quick-Pair HTML page for `/pair`. */
export function renderPairPageHtml(opts: {
  code: string;
  serverUrl: string;
  pinRequired: boolean;
  version: string;
}): string {
  const normCode = normalizePairCode(opts.code);
  const safeCode = escapeHtml(normCode);
  const safeServerUrl = escapeHtml(opts.serverUrl);
  const safeAppName = escapeHtml(APP_NAME);
  const safeVersion = escapeHtml(opts.version);
  const bootstrap = safeJsonForScript({ code: normCode, serverUrl: opts.serverUrl, pinRequired: Boolean(opts.pinRequired) });

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover" />
<title>${safeAppName} — Connect TV</title>
<style>
:root{color-scheme:dark}*{box-sizing:border-box}
body{margin:0;min-height:100vh;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:radial-gradient(circle at top,#1b142c 0%,#0e0c13 62%);color:#f4f2fa;display:flex;align-items:center;justify-content:center;padding:20px}
.card{width:100%;max-width:460px;background:#171320;border:1px solid rgba(255,255,255,.11);border-radius:20px;padding:26px 22px;box-shadow:0 24px 64px rgba(0,0,0,.55)}
h1{margin:0 0 6px;font-size:1.45rem;display:flex;align-items:center;flex-wrap:wrap;gap:10px}
.badge{font-size:.72rem;background:rgba(139,92,246,.22);color:#c4b5fd;padding:3px 10px;border-radius:999px;font-weight:600}
p.sub{margin:0 0 18px;color:#a79fb8;font-size:.94rem;line-height:1.48}
.device-pill{display:none;margin:0 0 16px;padding:11px 13px;border-radius:12px;background:rgba(139,92,246,.14);border:1px solid rgba(139,92,246,.32);color:#ddd6fe;font-size:.9rem;font-weight:600}
label{display:block;font-size:.84rem;color:#cfc9dc;margin:14px 0 6px;font-weight:600}
input{width:100%;background:#100d17;border:1px solid rgba(255,255,255,.16);color:#fff;border-radius:12px;padding:12px 14px;font-size:16px;outline:none}
input:focus{border-color:#8b5cf6;box-shadow:0 0 0 3px rgba(139,92,246,.25)}
#codeInput{text-align:center;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:1.65rem;letter-spacing:.28em;text-transform:uppercase;font-weight:700}
.server-box{margin-top:14px;padding:10px 12px;border-radius:12px;background:#0f0c16;border:1px solid rgba(255,255,255,.08);font-size:.82rem;color:#a79fb8;word-break:break-all}
.server-box code{color:#c4b5fd;font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
.btn{width:100%;margin-top:18px;padding:14px 16px;border-radius:12px;border:0;background:#8b5cf6;color:#fff;font-size:1rem;font-weight:700;cursor:pointer}
.btn:hover:not(:disabled){filter:brightness(1.08)}.btn:disabled{opacity:.6;cursor:not-allowed}
.status{margin-top:14px;min-height:22px;font-size:.9rem;line-height:1.45;border-radius:10px}
.status.ok{padding:12px 14px;background:rgba(34,197,94,.14);border:1px solid rgba(34,197,94,.35);color:#86efac;font-weight:600}
.status.err{padding:12px 14px;background:rgba(239,68,68,.14);border:1px solid rgba(239,68,68,.35);color:#fca5a5}
.status.info{color:#a79fb8}
</style>
</head>
<body>
<main class="card">
  <h1>&#9654; ${safeAppName} <span class="badge">v${safeVersion} &middot; Quick Pair</span></h1>
  <p class="sub">Confirm the 6-character code shown on your TV to connect it directly to this easyPLAY server.</p>
  <div id="devicePill" class="device-pill" role="status"></div>
  <form id="pairForm" novalidate>
    <label for="codeInput">TV Pairing Code</label>
    <input id="codeInput" name="code" type="text" inputmode="text" autocomplete="off" autocapitalize="characters" spellcheck="false" maxlength="6" placeholder="ABC234" value="${safeCode}" required />
    <label for="pinInput">Server Access PIN (${opts.pinRequired ? 'required' : 'optional'})</label>
    <input id="pinInput" name="pin" type="password" inputmode="numeric" autocomplete="${opts.pinRequired ? 'current-password' : 'off'}" placeholder="${opts.pinRequired ? 'Enter your easyPLAY PIN' : 'Leave blank (no PIN set)'}" ${opts.pinRequired ? 'required' : ''} />
    <div class="server-box">Server address: <code id="serverLabel">${safeServerUrl}</code></div>
    <button id="connectBtn" class="btn" type="submit">Connect TV</button>
    <div id="statusBox" class="status info" role="status" aria-live="polite"></div>
  </form>
</main>
<script>
(function(){
  var cfg=${bootstrap},$=function(i){return document.getElementById(i)};
  var form=$('pairForm'),codeIn=$('codeInput'),pinIn=$('pinInput'),btn=$('connectBtn'),box=$('statusBox'),pill=$('devicePill');
  var clean=function(v){return String(v||'').trim().toUpperCase().replace(/[^A-Z0-9]/g,'').slice(0,6)};
  var setStatus=function(k,t){box.className='status '+k;box.textContent=t};
  function check(c){
    pill.style.display='none';pill.textContent='';
    if(c.length!==6)return;
    fetch('/api/pair/status/'+encodeURIComponent(c)+'?peek=1').then(function(r){return r.json()}).then(function(d){
      if(!d||d.status==='expired')return setStatus('err','This pairing code has expired. Generate a new code on your TV.');
      if(d.status==='paired')return setStatus('ok','This TV is already connected! You can close this page.');
      pill.textContent=(d.deviceName?'Ready to pair: '+d.deviceName:'TV is waiting for confirmation')+(d.platform?' ('+d.platform+')':'');
      pill.style.display='block';setStatus('info','');
    }).catch(function(){});
  }
  codeIn.addEventListener('input',function(){var c=clean(codeIn.value);if(codeIn.value!==c)codeIn.value=c;if(c.length===6)check(c)});
  form.addEventListener('submit',function(ev){
    ev.preventDefault();
    var c=clean(codeIn.value);codeIn.value=c;
    if(c.length!==6){setStatus('err','Please enter the full 6-character pairing code shown on your TV.');return codeIn.focus()}
    var pin=pinIn?String(pinIn.value||'').trim():'';
    if(cfg.pinRequired&&!pin){setStatus('err','Server Access PIN is required to pair this TV.');return pinIn&&pinIn.focus()}
    btn.disabled=true;setStatus('info','Connecting TV...');
    var headers={'Content-Type':'application/json'},body={serverUrl:cfg.serverUrl};
    if(pin){headers['X-EasyPlay-Pin']=pin;body.pin=pin}
    fetch('/api/pair/complete/'+encodeURIComponent(c),{method:'POST',headers:headers,body:JSON.stringify(body)})
      .then(function(r){return r.json().then(function(d){return{ok:r.ok,status:r.status,d:d}})})
      .then(function(res){
        if(res.ok&&res.d&&res.d.ok){setStatus('ok','TV Connected! Your TV will finish setup automatically.');btn.textContent='Connected';return}
        btn.disabled=false;
        setStatus('err',(res.d&&res.d.error)||(res.status===401?'Invalid PIN. Please try again.':'Pairing failed. Generate a new code on your TV.'));
      })
      .catch(function(){btn.disabled=false;setStatus('err','Could not reach easyPLAY server. Check Wi-Fi and try again.')});
  });
  var init=clean(codeIn.value||cfg.code);
  if(init){codeIn.value=init;if(init.length===6)check(init)}
})();
</script>
</body>
</html>`;
}

export function pairPageHandler(ctx: ServerCtx): (req: Request, res: Response) => void {
  return (req: Request, res: Response): void => {
    const port = ctx.port || ctx.settings.get().port;
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).type('html').send(
      renderPairPageHtml({
        code: normalizePairCode(String(req.query.code ?? '')),
        serverUrl: resolveLanBase(req, port),
        pinRequired: Boolean(getAccessPin(ctx.settings)),
        version: APP_VERSION
      })
    );
  };
}

export function pairRoutes(ctx: ServerCtx, store = ctx.pair ?? new PairStore()): Router {
  const r = Router();
  const startLimiter = new SlidingWindowLimiter(PAIR_START_RATE_LIMIT, PAIR_RATE_WINDOW_MS);
  const completeLimiter = new SlidingWindowLimiter(PAIR_COMPLETE_RATE_LIMIT, PAIR_RATE_WINDOW_MS);

  r.use('/api/pair', (req, res, next) => {
    applyCorsHeaders(req, res);
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  r.post('/api/pair/start', (req, res) => {
    const rl = startLimiter.check(clientIpOf(req));
    if (!rl.allowed) {
      res.setHeader('Retry-After', String(rl.retryAfterSec));
      res.status(429).json({ ok: false, error: 'Too many pairing requests. Please wait a moment.' });
      return;
    }
    const body = (req.body ?? {}) as { deviceName?: string; platform?: string };
    const session = store.start({ deviceName: body.deviceName, platform: body.platform });
    const lanBase = resolveLanBase(req, ctx.port || ctx.settings.get().port);
    const pairUrl = `${lanBase}/pair?code=${session.code}`;
    res.json({ code: session.code, expiresAt: session.expiresAt, pairUrl, qrSvg: qrSvg(pairUrl, 220) });
  });

  r.get('/api/pair/status/:code', (req, res) => {
    const peek = req.query.peek === '1' || req.query.peek === 'true';
    res.json(store.readStatus(String(req.params.code ?? ''), { peek }));
  });

  r.post('/api/pair/complete/:code', (req, res) => {
    const ip = clientIpOf(req);
    const rl = completeLimiter.check(ip);
    if (!rl.allowed) {
      res.setHeader('Retry-After', String(rl.retryAfterSec));
      res.status(429).json({ ok: false, error: 'Too many pairing attempts. Please wait a moment.' });
      return;
    }
    const body = (req.body ?? {}) as { serverUrl?: string; pin?: string };
    const code = String(req.params.code ?? '');
    const expectedPin = getAccessPin(ctx.settings);
    if (expectedPin && ctx.pinLimiter) {
      const pinRl = ctx.pinLimiter.check(ip);
      if (!pinRl.allowed) {
        res.setHeader('Retry-After', String(pinRl.retryAfterSec));
        res.status(429).json({
          ok: false,
          locked: true,
          retryAfterSec: pinRl.retryAfterSec,
          error: 'Too many invalid PIN attempts'
        });
        return;
      }
    }

    const existing = store.peek(code);
    if (!existing) {
      res.status(404).json({ ok: false, status: 'expired', error: 'Pairing code expired or not found' });
      return;
    }
    if (existing.status !== 'pending') {
      res.status(409).json({ ok: false, status: 'paired', error: 'Pairing code already used' });
      return;
    }

    const providedPin = String(body.pin ?? req.header('x-easyplay-pin') ?? req.query.pin ?? '').trim();
    if (expectedPin) {
      if (!pinMatches(expectedPin, providedPin)) {
        const failOut = store.recordFailedPin(code);
        const limiterOut = ctx.pinLimiter?.recordFailure(ip);
        if (limiterOut?.locked) {
          res.setHeader('Retry-After', String(limiterOut.retryAfterSec));
        }
        if (failOut.locked || limiterOut?.locked) {
          res.status(429).json({
            ok: false,
            ...(failOut.locked ? { status: 'expired' } : {}),
            locked: true,
            ...(limiterOut?.retryAfterSec ? { retryAfterSec: limiterOut.retryAfterSec } : {}),
            error: failOut.locked
              ? 'Too many invalid PIN attempts; pairing code invalidated'
              : 'Too many invalid PIN attempts'
          });
          return;
        }
        res.status(401).json({ ok: false, error: 'PIN required or invalid', pinRequired: true });
        return;
      }
      ctx.pinLimiter?.recordSuccess(ip);
    }

    const rawServerUrl = typeof body.serverUrl === 'string' ? body.serverUrl.trim() : '';
    if (rawServerUrl && !/^https?:\/\//i.test(rawServerUrl)) {
      res.status(400).json({ ok: false, error: 'serverUrl must be an http(s) URL' });
      return;
    }
    const chosenUrl = rawServerUrl ? normalizeServerUrl(rawServerUrl) : resolveLanBase(req, ctx.port || ctx.settings.get().port);
    if (!chosenUrl) {
      res.status(400).json({ ok: false, error: 'invalid serverUrl' });
      return;
    }

    const completed = store.complete(code, { serverUrl: chosenUrl, pin: expectedPin || providedPin || undefined });
    if (!completed) {
      res.status(404).json({ ok: false, status: 'expired', error: 'Pairing code expired or not found' });
      return;
    }
    ctx.broadcast('pair:paired', { code: completed.code, ...(completed.deviceName ? { deviceName: completed.deviceName } : {}) });
    res.json({ ok: true, status: 'paired', serverUrl: completed.serverUrl });
  });

  return r;
}
