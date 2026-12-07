/** Spatial navigation for TV remotes & gamepads: arrows move focus by geometry, Enter activates, Back pops. */
import { getPlatformInfo } from './api';

type Dir = 'left' | 'right' | 'up' | 'down';

const BACK_CODES = new Set([10009, 461, 462, 4]);
const BACK_KEYS = new Set(['GoBack', 'BrowserBack', 'XF86Back']);
const MODAL_SEL = '.cmd-palette, .stream-picker, .profile-modal, .mv-picker, .p-dsp, .p-modal, .p-party, .p-epg-drawer, .p-menu, .p-episodes, .menu, .cast-ask, .race-curtain, .launch-curtain, .p-error, .p-upnext, .quick-theme-pop, .browse-tools-pop, .player';
const OVERLAY_SELECTORS = ['.cmd-palette', '.stream-picker-overlay', '.stream-picker', '.profile-modal', '.mv-picker', '.p-dsp', '.p-modal', '.p-party', '.p-epg-drawer', '.menu', '.cast-ask', '.quick-theme-pop', '.p-error', '.p-menu', '.p-episodes', '.p-upnext', '.player', '.race-curtain', '.launch-curtain', '.browse-tools-pop'];
const HARD_OVERLAYS = new Set(['cmd-palette', 'stream-picker-overlay', 'stream-picker', 'profile-modal', 'mv-picker', 'p-dsp', 'p-modal', 'p-party', 'p-epg-drawer', 'player', 'race-curtain', 'launch-curtain', 'menu', 'cast-ask']);
const NAV_KEY_MAP: Record<string, 'ArrowLeft' | 'ArrowRight' | 'ArrowUp' | 'ArrowDown' | 'Enter'> = {
  ArrowLeft: 'ArrowLeft', Left: 'ArrowLeft', '37': 'ArrowLeft',
  ArrowUp: 'ArrowUp', Up: 'ArrowUp', '38': 'ArrowUp',
  ArrowRight: 'ArrowRight', Right: 'ArrowRight', '39': 'ArrowRight',
  ArrowDown: 'ArrowDown', Down: 'ArrowDown', '40': 'ArrowDown',
  Enter: 'Enter', '13': 'Enter'
};

export const TV_OVERSCAN_KEY = 'easyplay.tvOverscan';

export function getTvOverscan(): boolean {
  try { return typeof localStorage !== 'undefined' && localStorage.getItem(TV_OVERSCAN_KEY) === '1'; } catch { return false; }
}

export function applyTvOverscan(enabled = getTvOverscan()): void {
  if (typeof document === 'undefined' || !document.documentElement) return;
  if (enabled) document.documentElement.setAttribute('data-overscan', '1');
  else document.documentElement.removeAttribute('data-overscan');
}

export function setTvOverscan(enabled: boolean): void {
  try {
    if (enabled) localStorage.setItem(TV_OVERSCAN_KEY, '1');
    else localStorage.removeItem(TV_OVERSCAN_KEY);
  } catch { /* storage unavailable */ }
  applyTvOverscan(enabled);
}

applyTvOverscan();

export function isLowMemoryTv(): boolean {
  const mem = typeof navigator !== 'undefined' ? (navigator as Navigator & { deviceMemory?: number }).deviceMemory : undefined;
  return getPlatformInfo().isTv || Boolean(mem && mem <= 2);
}

let lastBackAt = 0;
export function dispatchBack(): boolean {
  const now = Date.now();
  if (now - lastBackAt < 120) return true;
  lastBackAt = now;
  const ev = new CustomEvent('easyplay:back', { bubbles: true, cancelable: true });
  document.dispatchEvent(ev);
  return ev.defaultPrevented;
}

export function exitTvAppIfSupported(): boolean {
  try {
    const tizen = (window as unknown as { tizen?: { application?: { getCurrentApplication?: () => { exit?: () => void } } } }).tizen;
    if (tizen?.application?.getCurrentApplication) { tizen.application.getCurrentApplication().exit?.(); return true; }
  } catch { /* non-Tizen */ }
  try {
    const webOS = (window as unknown as { webOS?: { platformBack?: () => void } }).webOS;
    if (webOS?.platformBack) { webOS.platformBack(); return true; }
    if (/Web0S|webOS/i.test(navigator.userAgent)) { window.close(); return true; }
  } catch { /* non-webOS */ }
  return false;
}

function registerTizenKeys(): void {
  try {
    const tvinput = (window as unknown as {
      tizen?: { tvinputdevice?: { registerKeyBatch?: (k: string[], ok?: () => void, err?: () => void) => void; registerKey?: (k: string) => void } };
    }).tizen?.tvinputdevice;
    if (!tvinput) return;
    const keys = [
      'MediaPlayPause', 'MediaPlay', 'MediaPause', 'MediaStop', 'MediaFastForward', 'MediaRewind',
      'MediaTrackNext', 'MediaTrackPrevious', 'ChannelUp', 'ChannelDown', 'Info', 'Caption',
      'ColorF0Red', 'ColorF1Green', 'ColorF2Yellow', 'ColorF3Blue',
      '0', '1', '2', '3', '4', '5', '6', '7', '8', '9'
    ];
    const each = (): void => {
      if (typeof tvinput.registerKey !== 'function') return;
      for (const k of keys) { try { tvinput.registerKey(k); } catch { /* unsupported key */ } }
    };
    if (typeof tvinput.registerKeyBatch === 'function') {
      try { tvinput.registerKeyBatch(keys, () => undefined, each); } catch { each(); }
    } else each();
  } catch { /* outside Tizen */ }
}

const isNavTarget = (el: Element | null): el is HTMLElement =>
  Boolean(el && el.hasAttribute('data-nav') && !(el as HTMLButtonElement).disabled && !el.hasAttribute('hidden') && el.getAttribute('aria-hidden') !== 'true');
const rectOf = (el: HTMLElement, cache: Map<HTMLElement, DOMRect>): DOMRect => {
  let r = cache.get(el);
  if (!r) { r = el.getBoundingClientRect(); cache.set(el, r); }
  return r;
};
const visibleWith = (el: HTMLElement, cache: Map<HTMLElement, DOMRect>): boolean => {
  const r = rectOf(el, cache);
  return r.width > 0 && r.height > 0;
};
const centerWith = (el: HTMLElement, cache: Map<HTMLElement, DOMRect>): { x: number; y: number } => {
  const r = rectOf(el, cache);
  return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
};

function getNavCandidates(cache: Map<HTMLElement, DOMRect>): HTMLElement[] {
  for (const sel of OVERLAY_SELECTORS) {
    const ov = document.querySelector<HTMLElement>(sel);
    if (ov && visibleWith(ov, cache)) {
      const scoped = [...ov.querySelectorAll<HTMLElement>('[data-nav]')].filter((el) => visibleWith(el, cache));
      if (scoped.length) return scoped;
      for (const cls of HARD_OVERLAYS) if (ov.classList.contains(cls)) return [];
    }
  }
  return [...document.querySelectorAll<HTMLElement>('[data-nav]')].filter((el) => visibleWith(el, cache));
}

function sameZone(from: HTMLElement, el: HTMLElement, dir: Dir, cache: Map<HTMLElement, DOMRect>): boolean {
  const modal = from.closest(MODAL_SEL);
  if (modal) return modal.contains(el);
  if (dir === 'up' || dir === 'down') {
    const z = from.closest('.rail') ?? from.closest('main');
    if (z) return z.contains(el);
  }
  if (dir === 'right') {
    const row = from.closest('.row, .poster-rail, .cast-rail, .p-epstrip, .p-corner');
    if (row) {
      if (!row.contains(el)) return false;
      const a = rectOf(from, cache), b = rectOf(el, cache);
      return b.top < a.bottom && a.top < b.bottom;
    }
  }
  return true;
}

function pick(from: HTMLElement, dir: Dir, candidates: HTMLElement[], cache: Map<HTMLElement, DOMRect>): HTMLElement | null {
  const c = centerWith(from, cache);
  const horiz = dir === 'left' || dir === 'right';
  const sign = dir === 'left' || dir === 'up' ? -1 : 1;
  let best: HTMLElement | null = null;
  let bestScore = Infinity;
  for (const el of candidates) {
    if (el === from || !sameZone(from, el, dir, cache)) continue;
    const t = centerWith(el, cache);
    const dx = t.x - c.x, dy = t.y - c.y;
    const primary = (horiz ? dx : dy) * sign;
    if (primary <= 8) continue;
    const score = primary + Math.abs(horiz ? dy : dx) * 1.6;
    if (score < bestScore) { bestScore = score; best = el; }
  }
  return best;
}

function moveSpatialNav(
  dir: Dir,
  pre?: { cache: Map<HTMLElement, DOMRect>; all: HTMLElement[]; current: HTMLElement | null }
): boolean {
  const cache = pre ? pre.cache : new Map<HTMLElement, DOMRect>();
  const all = pre ? pre.all : getNavCandidates(cache);
  if (!all.length) return false;
  const current = pre
    ? pre.current
    : isNavTarget(document.activeElement) && all.indexOf(document.activeElement) >= 0
      ? document.activeElement
      : null;
  if (!current) { all[0].focus(); return true; }
  const next = pick(current, dir, all, cache);
  if (!next) return false;
  next.focus();
  try { next.scrollIntoView({ block: 'nearest', inline: 'nearest' }); } catch { next.scrollIntoView(false); }
  return true;
}

function activateSpatialNav(): boolean {
  const cache = new Map<HTMLElement, DOMRect>();
  const all = getNavCandidates(cache);
  const current = isNavTarget(document.activeElement) && all.includes(document.activeElement) ? document.activeElement : null;
  if (current) {
    if (current.getAttribute('data-nav') !== 'native') { current.click(); return true; }
    return false;
  }
  const v = document.querySelector<HTMLVideoElement>('.player video');
  if (v) {
    if (v.paused) void v.play().catch(() => undefined);
    else v.pause();
    return true;
  }
  if (all.length) { all[0].focus(); return true; }
  return false;
}

function onKey(ev: KeyboardEvent): void {
  if (ev.keyCode === 10182 || ev.key === 'Exit') { ev.preventDefault(); exitTvAppIfSupported(); return; }
  if (BACK_CODES.has(ev.keyCode) || BACK_KEYS.has(ev.key)) { ev.preventDefault(); dispatchBack(); return; }
  if (ev.key === 'ContextMenu' || ev.keyCode === 93) {
    const active = document.activeElement as HTMLElement | null;
    if (active && isNavTarget(active)) {
      ev.preventDefault();
      const r = active.getBoundingClientRect();
      active.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 }));
    }
    return;
  }
  const navKey = NAV_KEY_MAP[ev.key] ?? NAV_KEY_MAP[String(ev.keyCode)];
  if (!navKey) return;
  const tag = (document.activeElement?.tagName ?? '').toLowerCase();
  if (tag === 'input' || tag === 'textarea' || tag === 'select' || (document.activeElement as HTMLElement | null)?.isContentEditable) return;
  const cache = new Map<HTMLElement, DOMRect>();
  const all = getNavCandidates(cache);
  if (!all.length) return;
  const current = isNavTarget(document.activeElement) && all.indexOf(document.activeElement) >= 0 ? document.activeElement : null;
  if (!current) { all[0].focus(); ev.preventDefault(); return; }
  if (navKey === 'Enter') {
    if (!ev.defaultPrevented && current.getAttribute('data-nav') !== 'native') { ev.preventDefault(); current.click(); }
    return;
  }
  if (moveSpatialNav(navKey.slice(5).toLowerCase() as Dir, { cache, all, current })) ev.preventDefault();
}

function initGamepadNav(): () => void {
  if (typeof window === 'undefined' || typeof navigator === 'undefined' || typeof navigator.getGamepads !== 'function') return () => undefined;
  let rafId = 0, running = false, heldDir: Dir | null = null, nextDirAt = 0, prevA = false, prevB = false, heldSh: -1 | 0 | 1 = 0, nextShAt = 0;
  const pressed = (b?: GamepadButton): boolean => Boolean(b && (b.pressed || b.value > 0.5));
  const readPads = (): Gamepad[] => {
    try { return [...(navigator.getGamepads?.() ?? [])].filter((g): g is Gamepad => Boolean(g?.connected)); } catch { return []; }
  };
  const stop = (): void => {
    running = false;
    if (rafId) { window.cancelAnimationFrame(rafId); rafId = 0; }
    heldDir = null; prevA = false; prevB = false; heldSh = 0;
  };
  const tick = (now: number): void => {
    if (!running) return;
    if (document.hidden) { rafId = window.requestAnimationFrame(tick); return; }
    const pads = readPads();
    if (!pads.length) { stop(); return; }
    let dir: Dir | null = null, a = false, b = false, lb = false, rb = false;
    for (const gp of pads) {
      const bt = gp.buttons || [], ax = gp.axes || [];
      if (pressed(bt[0])) a = true;
      if (pressed(bt[1])) b = true;
      if (pressed(bt[4])) lb = true;
      if (pressed(bt[5])) rb = true;
      if (!dir) {
        if (pressed(bt[12]) || (typeof ax[1] === 'number' && ax[1] < -0.5)) dir = 'up';
        else if (pressed(bt[13]) || (typeof ax[1] === 'number' && ax[1] > 0.5)) dir = 'down';
        else if (pressed(bt[14]) || (typeof ax[0] === 'number' && ax[0] < -0.5)) dir = 'left';
        else if (pressed(bt[15]) || (typeof ax[0] === 'number' && ax[0] > 0.5)) dir = 'right';
      }
    }
    if (dir && (dir !== heldDir || now >= nextDirAt)) {
      nextDirAt = now + (dir !== heldDir ? 360 : 145);
      heldDir = dir;
      moveSpatialNav(dir);
    } else if (!dir) heldDir = null;
    if (a && !prevA) activateSpatialNav();
    prevA = a;
    if (b && !prevB) dispatchBack();
    prevB = b;
    const sh: -1 | 0 | 1 = lb && !rb ? -1 : rb && !lb ? 1 : 0;
    if (sh !== 0 && (sh !== heldSh || now >= nextShAt)) {
      nextShAt = now + (sh !== heldSh ? 360 : 220);
      heldSh = sh;
      if (document.querySelector('.player')) window.dispatchEvent(new CustomEvent('easyplay:remote', { detail: { action: 'seek', value: sh * 10 } }));
    } else if (sh === 0) heldSh = 0;
    rafId = window.requestAnimationFrame(tick);
  };
  const start = (): void => { if (!running) { running = true; rafId = window.requestAnimationFrame(tick); } };
  const onDisc = (): void => { if (!readPads().length) stop(); };
  window.addEventListener('gamepadconnected', start);
  window.addEventListener('gamepaddisconnected', onDisc);
  if (readPads().length) start();
  return () => {
    window.removeEventListener('gamepadconnected', start);
    window.removeEventListener('gamepaddisconnected', onDisc);
    stop();
  };
}

export function initSpatialNav(): () => void {
  if (getPlatformInfo().isTv) {
    document.documentElement.dataset.tv = '1';
    document.documentElement.classList.add('is-tv');
  }
  applyTvOverscan();
  registerTizenKeys();
  const w = window as unknown as { __epHandleBack?: () => boolean };
  w.__epHandleBack = dispatchBack;
  window.addEventListener('keydown', onKey);
  const backHandler = (ev: Event): void => { ev.preventDefault?.(); dispatchBack(); };
  document.addEventListener('backbutton' as keyof DocumentEventMap, backHandler as EventListener);
  const unGamepad = initGamepadNav();
  return () => {
    if (w.__epHandleBack === dispatchBack) delete w.__epHandleBack;
    window.removeEventListener('keydown', onKey);
    document.removeEventListener('backbutton' as keyof DocumentEventMap, backHandler as EventListener);
    unGamepad();
  };
}
