/** Spatial navigation for TV remotes & gamepads: arrows move focus by geometry, Enter activates, Back pops. */
import { getPlatformInfo } from './api';
import { lsDel, lsGet, lsSet } from './storage';

type Dir = 'left' | 'right' | 'up' | 'down';

const BACK_CODES = new Set([10009, 461, 462, 4]);
const BACK_KEYS = new Set(['GoBack', 'BrowserBack', 'XF86Back']);
const MODAL_SEL = '.cmd-palette, .trailer-overlay, .stream-picker-overlay, .stream-picker, .profile-modal, .mv-picker, .p-dsp, .p-modal, .p-party.is-open, .p-epg-drawer, .p-menu, .p-episodes, .menu, .cast-ask, .mobile-tools-pop, .race-curtain, .launch-curtain, .p-error, .p-upnext, .quick-theme-pop, .browse-tools-pop, .player';
const HORIZ_ROW_SEL = '.row, .poster-rail, .cast-rail, .p-epstrip, .epg-slots-track';
const ROW_ZONE_SEL = '.row, .poster-rail, .cast-rail, .p-epstrip, .epg-slots-track, .p-corner';
const OVERLAY_PRIORITY: Record<string, number> = {
  'cmd-palette': 0,
  'trailer-overlay': 1,
  'stream-picker-overlay': 2,
  'stream-picker': 3,
  'profile-modal': 4,
  'mv-picker': 5,
  'p-dsp': 6,
  'p-modal': 7,
  'p-party': 8,
  'p-epg-drawer': 9,
  menu: 10,
  'cast-ask': 11,
  'mobile-tools-pop': 12,
  'quick-theme-pop': 13,
  'p-error': 14,
  'p-menu': 15,
  'p-episodes': 16,
  'p-upnext': 17,
  player: 18,
  'race-curtain': 19,
  'launch-curtain': 20,
  'browse-tools-pop': 21
};
const HARD_OVERLAYS = new Set(['cmd-palette', 'trailer-overlay', 'stream-picker-overlay', 'stream-picker', 'profile-modal', 'mv-picker', 'p-dsp', 'p-modal', 'p-party', 'p-epg-drawer', 'player', 'race-curtain', 'launch-curtain', 'menu', 'cast-ask', 'mobile-tools-pop']);

const isRtlDoc = (): boolean => typeof document !== 'undefined' && document.documentElement?.dir === 'rtl';
const NAV_KEY_MAP: Record<string, 'ArrowLeft' | 'ArrowRight' | 'ArrowUp' | 'ArrowDown' | 'Enter'> = {
  ArrowLeft: 'ArrowLeft', Left: 'ArrowLeft', '37': 'ArrowLeft',
  ArrowUp: 'ArrowUp', Up: 'ArrowUp', '38': 'ArrowUp',
  ArrowRight: 'ArrowRight', Right: 'ArrowRight', '39': 'ArrowRight',
  ArrowDown: 'ArrowDown', Down: 'ArrowDown', '40': 'ArrowDown',
  Enter: 'Enter', '13': 'Enter'
};

export const TV_OVERSCAN_KEY = 'easyplay.tvOverscan';

export function getTvOverscan(): boolean {
  return lsGet(TV_OVERSCAN_KEY) === '1';
}

export function applyTvOverscan(enabled = getTvOverscan()): void {
  if (typeof document === 'undefined' || !document.documentElement) return;
  if (enabled) document.documentElement.setAttribute('data-overscan', '1');
  else document.documentElement.removeAttribute('data-overscan');
}

function markKeyboardModality(): void {
  if (typeof document !== 'undefined' && document.documentElement && document.documentElement.classList) {
    document.documentElement.classList.add('input-kbd');
  }
}

function clearKeyboardModality(): void {
  if (typeof document !== 'undefined' && document.documentElement && document.documentElement.classList) {
    document.documentElement.classList.remove('input-kbd');
  }
}

export function setTvOverscan(enabled: boolean): void {
  if (enabled) lsSet(TV_OVERSCAN_KEY, '1');
  else lsDel(TV_OVERSCAN_KEY);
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

const hasClass = (cl: DOMTokenList | undefined, name: string): boolean =>
  Boolean(cl && (typeof cl.contains === 'function' ? cl.contains(name) : typeof (cl as unknown as Set<string>).has === 'function' && (cl as unknown as Set<string>).has(name)));

function isNavHiddenOrInert(el: HTMLElement): boolean {
  if (el.style?.pointerEvents === 'none' || el.style?.visibility === 'hidden' || el.style?.display === 'none') return true;
  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    try {
      const cs = window.getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden' || cs.pointerEvents === 'none') return true;
    } catch { /* ignore */ }
  }
  let cur: HTMLElement | null = el;
  while (cur) {
    if (cur.hasAttribute?.('hidden') || cur.getAttribute?.('aria-hidden') === 'true') return true;
    const cl = cur.classList;
    if (hasClass(cl, 'hidden') || hasClass(cl, 'gone')) return true;
    if (cur.style?.display === 'none' || cur.style?.visibility === 'hidden') return true;
    if (cur !== el && cur.style?.pointerEvents === 'none' && !hasClass(cl, 'p-center')) return true;
    if ((hasClass(cl, 'p-top') || hasClass(cl, 'p-bottom')) && hasClass(cur.parentElement?.classList, 'is-party-open')) return true;
    cur = cur.parentElement;
  }
  return false;
}

export const isNavTarget = (el: Element | null): el is HTMLElement =>
  Boolean(
    el &&
    el.hasAttribute('data-nav') &&
    !(el as HTMLButtonElement).disabled &&
    !isNavHiddenOrInert(el as HTMLElement)
  );
const rectOf = (el: HTMLElement, cache: Map<HTMLElement, DOMRect>): DOMRect => {
  let r = cache.get(el);
  if (!r) { r = el.getBoundingClientRect(); cache.set(el, r); }
  return r;
};
const visibleWith = (el: HTMLElement, cache: Map<HTMLElement, DOMRect>): boolean => {
  if (isNavHiddenOrInert(el)) return false;
  const r = rectOf(el, cache);
  return r.width > 0 && r.height > 0;
};

function overlayRank(el: HTMLElement): number {
  let best = 999;
  const list = el.classList;
  if (!list) return best;
  for (let i = 0; i < list.length; i++) {
    const rank = OVERLAY_PRIORITY[list[i]];
    if (rank !== undefined && rank < best) best = rank;
  }
  return best;
}

function isHardOverlay(el: HTMLElement): boolean {
  const list = el.classList;
  if (!list) return false;
  if (list.contains('p-party') && !list.contains('is-open')) return false;
  for (let i = 0; i < list.length; i++) {
    if (HARD_OVERLAYS.has(list[i])) return true;
  }
  return false;
}

/** O(1) horizontal row fast path: walks direct siblings inside a horizontal rail with zero querySelectorAll and zero layout reflows. */
export function findRowSiblingFast(from: HTMLElement, dir: 'left' | 'right'): HTMLElement | null {
  const row = from.closest(HORIZ_ROW_SEL);
  if (!row || from.parentElement !== row) return null;
  const walkNext = isRtlDoc() ? dir === 'left' : dir === 'right';
  let sib: Element | null = walkNext ? from.nextElementSibling : from.previousElementSibling;
  while (sib) {
    if (isNavTarget(sib)) return sib;
    sib = walkNext ? sib.nextElementSibling : sib.previousElementSibling;
  }
  return null;
}

function canUseFastPathFor(el: HTMLElement): boolean {
  const firstOverlay = document.querySelector<HTMLElement>(MODAL_SEL);
  if (!firstOverlay) return true;
  const overlays = typeof document.querySelectorAll === 'function'
    ? Array.from(document.querySelectorAll<HTMLElement>(MODAL_SEL))
    : [firstOverlay];
  const cache = new Map<HTMLElement, DOMRect>();
  let topOverlay: HTMLElement | null = null;
  let topRank = Infinity;
  for (let i = 0; i < overlays.length; i++) {
    const ov = overlays[i];
    if (!visibleWith(ov, cache)) continue;
    const rank = overlayRank(ov);
    if (rank < topRank) {
      topRank = rank;
      topOverlay = ov;
    }
  }
  if (!topOverlay) return true;
  return topOverlay.contains(el);
}

export function getNavCandidates(cache: Map<HTMLElement, DOMRect>): HTMLElement[] {
  const firstOverlay = document.querySelector<HTMLElement>(MODAL_SEL);
  if (firstOverlay) {
    const rawOverlays = typeof document.querySelectorAll === 'function'
      ? Array.from(document.querySelectorAll<HTMLElement>(MODAL_SEL))
      : [firstOverlay];
    const overlays = rawOverlays.length > 1
      ? rawOverlays.sort((a, b) => overlayRank(a) - overlayRank(b))
      : rawOverlays.length === 1
        ? rawOverlays
        : [firstOverlay];
    for (let i = 0; i < overlays.length; i++) {
      const ov = overlays[i];
      if (visibleWith(ov, cache)) {
        const scoped = Array.from(ov.querySelectorAll<HTMLElement>('[data-nav]')).filter((el) => isNavTarget(el) && visibleWith(el, cache));
        if (scoped.length) return scoped;
        if (isHardOverlay(ov)) return [];
      }
    }
  }
  return Array.from(document.querySelectorAll<HTMLElement>('[data-nav]')).filter((el) => isNavTarget(el) && visibleWith(el, cache));
}

export function pick(from: HTMLElement, dir: Dir, candidates: HTMLElement[], cache: Map<HTMLElement, DOMRect>): HTMLElement | null {
  const modal = from.closest(MODAL_SEL);
  const zone = !modal && (dir === 'up' || dir === 'down')
    ? (from.closest('.rail') ?? from.closest('main'))
    : null;
  const rowForwardDir: Dir = isRtlDoc() ? 'left' : 'right';
  const row = !modal && dir === rowForwardDir
    ? from.closest(ROW_ZONE_SEL)
    : null;
  const fromRect = rectOf(from, cache);
  const cx = fromRect.left + fromRect.width / 2;
  const cy = fromRect.top + fromRect.height / 2;
  const horiz = dir === 'left' || dir === 'right';
  const sign = dir === 'left' || dir === 'up' ? -1 : 1;
  let best: HTMLElement | null = null;
  let bestScore = Infinity;
  for (let i = 0; i < candidates.length; i++) {
    const el = candidates[i];
    if (el === from) continue;
    if (modal) {
      if (!modal.contains(el)) continue;
    } else if (zone) {
      if (!zone.contains(el)) continue;
    } else if (row) {
      if (!row.contains(el)) continue;
      const br = rectOf(el, cache);
      if (!(br.top < fromRect.bottom && fromRect.top < br.bottom)) continue;
    }
    const r = rectOf(el, cache);
    const dx = r.left + r.width / 2 - cx;
    const dy = r.top + r.height / 2 - cy;
    const primary = (horiz ? dx : dy) * sign;
    if (primary <= 8) continue;
    const score = primary + Math.abs(horiz ? dy : dx) * 1.6;
    if (score < bestScore) { bestScore = score; best = el; }
  }
  return best;
}

function focusNavTarget(el: HTMLElement): void {
  el.focus();
  if (typeof el.scrollIntoView === 'function') {
    try { el.scrollIntoView({ block: 'nearest', inline: 'nearest' }); } catch { el.scrollIntoView(false); }
  }
}

export function moveSpatialNav(
  dir: Dir,
  pre?: { cache: Map<HTMLElement, DOMRect>; all: HTMLElement[]; current: HTMLElement | null }
): boolean {
  markKeyboardModality();
  if (!pre && (dir === 'left' || dir === 'right')) {
    const active = document.activeElement as HTMLElement | null;
    if (isNavTarget(active) && canUseFastPathFor(active)) {
      const fastNext = findRowSiblingFast(active, dir);
      if (fastNext) {
        focusNavTarget(fastNext);
        return true;
      }
    }
  }
  const cache = pre ? pre.cache : new Map<HTMLElement, DOMRect>();
  const all = pre ? pre.all : getNavCandidates(cache);
  if (!all.length) return false;
  let current: HTMLElement | null = pre ? pre.current : null;
  if (!pre) {
    const ae = document.activeElement as HTMLElement | null;
    if (isNavTarget(ae) && all.indexOf(ae) >= 0) {
      current = ae;
    } else if (ae && typeof ae.closest === 'function') {
      const parentNav = ae.closest<HTMLElement>('[data-nav]');
      if (parentNav && isNavTarget(parentNav) && all.indexOf(parentNav) >= 0) {
        current = parentNav;
      }
    }
  }
  if (!current) { all[0].focus(); return true; }
  const next = pick(current, dir, all, cache);
  if (!next) return false;
  focusNavTarget(next);
  return true;
}

function activateSpatialNav(): boolean {
  markKeyboardModality();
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
  if (ev.keyCode === 65376 || ev.keyCode === 65385) {
    const active = document.activeElement as HTMLElement | null;
    const activeTag = (active?.tagName ?? '').toLowerCase();
    if (activeTag === 'input' || activeTag === 'textarea' || active?.isContentEditable) {
      ev.preventDefault();
      const moved = ev.keyCode === 65376 && moveSpatialNav('down');
      if (!moved && typeof active?.blur === 'function') active.blur();
      else if (typeof active?.blur === 'function' && document.activeElement === active) active.blur();
      return;
    }
  }
  if (ev.key === 'ContextMenu' || ev.keyCode === 93) {
    const active = document.activeElement as HTMLElement | null;
    if (active && isNavTarget(active)) {
      ev.preventDefault();
      const r = active.getBoundingClientRect();
      active.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 }));
    }
    return;
  }
  if (ev.key === 'Tab' || ev.keyCode === 9) {
    markKeyboardModality();
    return;
  }
  const navKey = NAV_KEY_MAP[ev.key] ?? NAV_KEY_MAP[String(ev.keyCode)];
  if (!navKey) return;
  markKeyboardModality();
  const activeEl = document.activeElement as HTMLElement | null;
  const tag = (activeEl?.tagName ?? '').toLowerCase();
  if (activeEl?.isContentEditable) return;
  if (tag === 'input' || tag === 'textarea' || tag === 'select') {
    if (navKey === 'Enter') return;
    const dir = navKey.slice(5).toLowerCase() as Dir;
    if (tag === 'select') {
      if ((dir === 'left' || dir === 'right') && moveSpatialNav(dir)) ev.preventDefault();
      return;
    }
    if (tag === 'textarea') {
      const ta = activeEl as HTMLTextAreaElement;
      const val = ta.value || '';
      let ss: number | null = null;
      let se: number | null = null;
      try {
        ss = typeof ta.selectionStart === 'number' ? ta.selectionStart : null;
        se = typeof ta.selectionEnd === 'number' ? ta.selectionEnd : null;
      } catch { ss = null; se = null; }
      const atBound =
        dir === 'left' ? (!val.length || ss === null || (ss === 0 && se === 0))
          : dir === 'right' ? (!val.length || ss === null || (ss === val.length && se === val.length))
            : dir === 'up' ? (!val.length || ss === null || ss === 0 || val.lastIndexOf('\n', ss - 1) === -1)
              : (!val.length || se === null || val.indexOf('\n', se) === -1);
      if (atBound && moveSpatialNav(dir)) ev.preventDefault();
      return;
    }
    const inp = activeEl as HTMLInputElement;
    const itype = (inp.type || 'text').toLowerCase();
    if (itype === 'range') {
      if ((dir === 'up' || dir === 'down') && moveSpatialNav(dir)) ev.preventDefault();
      return;
    }
    if (itype === 'checkbox' || itype === 'radio' || itype === 'button' || itype === 'submit') {
      if (moveSpatialNav(dir)) ev.preventDefault();
      return;
    }
    if (dir === 'up' || dir === 'down') {
      if (moveSpatialNav(dir)) ev.preventDefault();
      return;
    }
    const val = inp.value || '';
    let ss: number | null = null;
    let se: number | null = null;
    try {
      ss = typeof inp.selectionStart === 'number' ? inp.selectionStart : null;
      se = typeof inp.selectionEnd === 'number' ? inp.selectionEnd : null;
    } catch { ss = null; se = null; }
    const atEdge = dir === 'left'
      ? (!val.length || ss === null || (ss === 0 && se === 0))
      : (!val.length || ss === null || (ss === val.length && se === val.length));
    if (atEdge && moveSpatialNav(dir)) ev.preventDefault();
    return;
  }
  if (navKey === 'Enter') {
    if (document.querySelector('.p-zap-osd')) return;
    const active = document.activeElement as HTMLElement | null;
    if (isNavTarget(active) && canUseFastPathFor(active)) {
      if (!ev.defaultPrevented && active.getAttribute('data-nav') !== 'native') { ev.preventDefault(); active.click(); }
      return;
    }
    const cache = new Map<HTMLElement, DOMRect>();
    const all = getNavCandidates(cache);
    if (!all.length) return;
    const current = isNavTarget(active) && all.indexOf(active) >= 0 ? active : null;
    if (!current) { all[0].focus(); ev.preventDefault(); return; }
    if (!ev.defaultPrevented && current.getAttribute('data-nav') !== 'native') { ev.preventDefault(); current.click(); }
    return;
  }
  if (moveSpatialNav(navKey.slice(5).toLowerCase() as Dir)) ev.preventDefault();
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
  if (getPlatformInfo().isTv && typeof document !== 'undefined' && document.documentElement) {
    if (document.documentElement.dataset) document.documentElement.dataset.tv = '1';
    if (document.documentElement.classList) document.documentElement.classList.add('is-tv');
  }
  applyTvOverscan();
  registerTizenKeys();
  const w = window as unknown as { __epHandleBack?: () => boolean };
  w.__epHandleBack = dispatchBack;
  const onPointer = (): void => { clearKeyboardModality(); };
  const passiveCapture: AddEventListenerOptions = { passive: true, capture: true };
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('keydown', onKey);
    window.addEventListener('pointerdown', onPointer, passiveCapture);
    window.addEventListener('mousedown', onPointer, passiveCapture);
    window.addEventListener('touchstart', onPointer, passiveCapture);
  }
  const backHandler = (ev: Event): void => { ev.preventDefault?.(); dispatchBack(); };
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('backbutton' as keyof DocumentEventMap, backHandler as EventListener);
  }
  const unGamepad = initGamepadNav();
  return () => {
    if (w.__epHandleBack === dispatchBack) delete w.__epHandleBack;
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('pointerdown', onPointer, true);
      window.removeEventListener('mousedown', onPointer, true);
      window.removeEventListener('touchstart', onPointer, true);
    }
    if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
      document.removeEventListener('backbutton' as keyof DocumentEventMap, backHandler as EventListener);
    }
    unGamepad();
  };
}
