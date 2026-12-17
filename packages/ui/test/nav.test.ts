import test from 'node:test';
import assert from 'node:assert/strict';

interface RectBox {
  left: number;
  top: number;
  width: number;
  height: number;
}

class MockDOMRect {
  left: number;
  top: number;
  width: number;
  height: number;
  right: number;
  bottom: number;
  x: number;
  y: number;
  constructor(box: RectBox) {
    this.left = box.left;
    this.top = box.top;
    this.width = box.width;
    this.height = box.height;
    this.right = box.left + box.width;
    this.bottom = box.top + box.height;
    this.x = box.left;
    this.y = box.top;
  }
}

class MockClassList {
  private set: Set<string>;
  constructor(classes: string[]) {
    this.set = new Set(classes.filter(Boolean));
  }
  get length(): number {
    return this.set.size;
  }
  add(...names: string[]): void {
    for (const n of names) this.set.add(n);
  }
  remove(...names: string[]): void {
    for (const n of names) this.set.delete(n);
  }
  contains(name: string): boolean {
    return this.set.has(name);
  }
  [Symbol.iterator](): IterableIterator<string> {
    return this.set.values();
  }
  // Indexed access helper via Proxy in constructor if needed
  toArray(): string[] {
    return Array.from(this.set);
  }
}

function makeClassList(classes: string[]): MockClassList & { [i: number]: string } {
  const base = new MockClassList(classes);
  return new Proxy(base as MockClassList & { [i: number]: string }, {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && /^\d+$/.test(prop)) {
        return target.toArray()[Number(prop)];
      }
      const val = Reflect.get(target, prop, receiver);
      return typeof val === 'function' ? val.bind(target) : val;
    }
  });
}

function matchesSingleSelector(el: MockEl, sel: string): boolean {
  const trimmed = sel.trim();
  if (!trimmed) return false;
  if (trimmed === '[data-nav]') return el.hasAttribute('data-nav');
  if (trimmed.startsWith('.')) return el.classList.contains(trimmed.slice(1));
  return el.tagName.toLowerCase() === trimmed.toLowerCase();
}

function matchesSelectorList(el: MockEl, selector: string): boolean {
  const parts = selector.split(',');
  for (let i = 0; i < parts.length; i++) {
    if (matchesSingleSelector(el, parts[i])) return true;
  }
  return false;
}

class MockEl {
  tagName: string;
  id: string;
  classList: MockClassList & { [i: number]: string };
  attrs = new Map<string, string>();
  dataset: Record<string, string> = {};
  style: Record<string, string> = {};
  disabled = false;
  isContentEditable = false;
  type = '';
  value = '';
  selectionStart: number | null = null;
  selectionEnd: number | null = null;
  blurred = false;
  parentElement: MockEl | null = null;
  children: MockEl[] = [];
  rect: RectBox;
  clicked = 0;
  scrolled = 0;
  closestCalls = 0;
  private doc: MockDoc;

  constructor(doc: MockDoc, tag: string, opts?: {
    id?: string;
    classes?: string[];
    nav?: boolean | string;
    rect?: RectBox;
    disabled?: boolean;
    hidden?: boolean;
    ariaHidden?: string;
    type?: string;
    value?: string;
    selectionStart?: number | null;
    selectionEnd?: number | null;
  }) {
    this.doc = doc;
    this.tagName = tag.toUpperCase();
    this.id = opts?.id ?? '';
    this.classList = makeClassList(opts?.classes ?? []);
    this.rect = opts?.rect ?? { left: 0, top: 0, width: 100, height: 40 };
    if (opts?.nav === true) this.attrs.set('data-nav', '');
    else if (typeof opts?.nav === 'string') this.attrs.set('data-nav', opts.nav);
    if (opts?.disabled) this.disabled = true;
    if (opts?.hidden) this.attrs.set('hidden', '');
    if (opts?.ariaHidden) this.attrs.set('aria-hidden', opts.ariaHidden);
    if (opts?.type !== undefined) this.type = opts.type;
    if (opts?.value !== undefined) this.value = opts.value;
    if (opts?.selectionStart !== undefined) this.selectionStart = opts.selectionStart;
    if (opts?.selectionEnd !== undefined) this.selectionEnd = opts.selectionEnd;
  }

  append(...kids: MockEl[]): this {
    for (const k of kids) {
      k.parentElement = this;
      this.children.push(k);
    }
    return this;
  }

  get nextElementSibling(): MockEl | null {
    if (!this.parentElement) return null;
    const idx = this.parentElement.children.indexOf(this);
    return idx >= 0 && idx + 1 < this.parentElement.children.length ? this.parentElement.children[idx + 1] : null;
  }

  get previousElementSibling(): MockEl | null {
    if (!this.parentElement) return null;
    const idx = this.parentElement.children.indexOf(this);
    return idx > 0 ? this.parentElement.children[idx - 1] : null;
  }

  hasAttribute(name: string): boolean {
    return this.attrs.has(name);
  }
  getAttribute(name: string): string | null {
    return this.attrs.has(name) ? (this.attrs.get(name) ?? '') : null;
  }
  setAttribute(name: string, val: string): void {
    this.attrs.set(name, val);
  }
  removeAttribute(name: string): void {
    this.attrs.delete(name);
  }

  contains(other: MockEl | null): boolean {
    let cur: MockEl | null = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentElement;
    }
    return false;
  }

  closest(selector: string): MockEl | null {
    this.closestCalls += 1;
    let cur: MockEl | null = this;
    while (cur) {
      if (matchesSelectorList(cur, selector)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  querySelector(selector: string): MockEl | null {
    const stack = [...this.children];
    while (stack.length) {
      const node = stack.shift()!;
      if (matchesSelectorList(node, selector)) return node;
      if (node.children.length) stack.unshift(...node.children);
    }
    return null;
  }

  querySelectorAll(selector: string): MockEl[] {
    const out: MockEl[] = [];
    const walk = (n: MockEl): void => {
      for (const c of n.children) {
        if (matchesSelectorList(c, selector)) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }

  getBoundingClientRect(): MockDOMRect {
    this.doc.getRectCalls += 1;
    return new MockDOMRect(this.rect);
  }

  focus(): void {
    const prev = this.doc.activeElement;
    this.blurred = false;
    this.doc.activeElement = this;
    if (prev && prev !== this) prev.blur();
  }

  blur(): void {
    this.blurred = true;
    if (this.doc.activeElement === this) this.doc.activeElement = this.doc.body;
  }

  scrollIntoView(): void {
    this.scrolled += 1;
  }

  click(): void {
    this.clicked += 1;
  }
}

class MockEvent {
  type: string;
  defaultPrevented = false;
  key: string;
  keyCode: number;
  constructor(type: string, init?: { cancelable?: boolean; bubbles?: boolean; key?: string; keyCode?: number }) {
    this.type = type;
    this.key = init?.key ?? '';
    this.keyCode = init?.keyCode ?? 0;
  }
  preventDefault(): void {
    this.defaultPrevented = true;
  }
}

class MockDoc {
  documentElement: MockEl;
  body: MockEl;
  activeElement: MockEl | null = null;
  hidden = false;
  querySelectorCalls = 0;
  querySelectorAllCalls = 0;
  getRectCalls = 0;
  private listeners = new Map<string, Array<{ fn: (ev: MockEvent) => void; capture: boolean }>>();

  constructor() {
    this.documentElement = new MockEl(this, 'html', { rect: { left: 0, top: 0, width: 1920, height: 1080 } });
    this.body = new MockEl(this, 'body', { rect: { left: 0, top: 0, width: 1920, height: 1080 } });
    this.documentElement.append(this.body);
  }

  resetCounters(): void {
    this.querySelectorCalls = 0;
    this.querySelectorAllCalls = 0;
    this.getRectCalls = 0;
  }

  querySelector(selector: string): MockEl | null {
    this.querySelectorCalls += 1;
    return this.documentElement.querySelector(selector);
  }

  querySelectorAll(selector: string): MockEl[] {
    this.querySelectorAllCalls += 1;
    return this.documentElement.querySelectorAll(selector);
  }

  addEventListener(type: string, fn: (ev: MockEvent) => void, opts?: boolean | { capture?: boolean; passive?: boolean }): void {
    const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
    const arr = this.listeners.get(type) ?? [];
    arr.push({ fn, capture });
    this.listeners.set(type, arr);
  }

  removeEventListener(type: string, fn: (ev: MockEvent) => void, opts?: boolean | { capture?: boolean; passive?: boolean }): void {
    const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
    const arr = this.listeners.get(type);
    if (!arr) return;
    this.listeners.set(type, arr.filter((entry) => entry.fn !== fn || entry.capture !== capture));
  }

  listenerCount(type: string): number {
    return (this.listeners.get(type) ?? []).length;
  }

  dispatchEvent(ev: MockEvent): boolean {
    const arr = this.listeners.get(ev.type) ?? [];
    for (const entry of [...arr]) entry.fn(ev);
    return !ev.defaultPrevented;
  }
}

function setGlobalProp(key: string, value: unknown): () => void {
  const prevDesc = Object.getOwnPropertyDescriptor(globalThis, key);
  Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  return () => {
    if (prevDesc) Object.defineProperty(globalThis, key, prevDesc);
    else delete (globalThis as Record<string, unknown>)[key];
  };
}

function installDomEnv() {
  const doc = new MockDoc();
  const storageMap = new Map<string, string>();
  const winListeners = new Map<string, Array<{ fn: (ev: MockEvent) => void; capture: boolean }>>();

  const mockStorage = {
    getItem: (k: string) => (storageMap.has(k) ? storageMap.get(k)! : null),
    setItem: (k: string, v: string) => { storageMap.set(k, String(v)); },
    removeItem: (k: string) => { storageMap.delete(k); },
    clear: () => { storageMap.clear(); }
  };

  const mockWin = {
    addEventListener: (type: string, fn: (ev: MockEvent) => void, opts?: boolean | { capture?: boolean; passive?: boolean }) => {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
      const arr = winListeners.get(type) ?? [];
      arr.push({ fn, capture });
      winListeners.set(type, arr);
    },
    removeEventListener: (type: string, fn: (ev: MockEvent) => void, opts?: boolean | { capture?: boolean; passive?: boolean }) => {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
      const arr = winListeners.get(type);
      if (!arr) return;
      winListeners.set(type, arr.filter((entry) => entry.fn !== fn || entry.capture !== capture));
    },
    listenerCount: (type: string) => (winListeners.get(type) ?? []).length,
    dispatchEvent: (ev: MockEvent) => {
      const arr = winListeners.get(ev.type) ?? [];
      for (const entry of [...arr]) entry.fn(ev);
      return !ev.defaultPrevented;
    }
  };

  setGlobalProp('document', doc);
  setGlobalProp('window', mockWin);
  setGlobalProp('localStorage', mockStorage);
  setGlobalProp('CustomEvent', MockEvent);
  setGlobalProp('navigator', { userAgent: 'Mozilla/5.0 SmartTV' });

  return { doc, mockWin, mockStorage };
}

test('nav O(1) horizontal row fast-path walks siblings with zero querySelectorAll and zero getBoundingClientRect', async () => {
  const { doc } = installDomEnv();
  const nav = await import('../src/nav');

  const rail = new MockEl(doc, 'aside', { classes: ['rail'], rect: { left: 0, top: 0, width: 88, height: 1080 } });
  const railHome = new MockEl(doc, 'button', { id: 'rail-home', nav: true, rect: { left: 10, top: 100, width: 68, height: 50 } });
  rail.append(railHome);

  const main = new MockEl(doc, 'main', { rect: { left: 88, top: 0, width: 1832, height: 1080 } });
  const posterRail = new MockEl(doc, 'div', { classes: ['poster-rail'], rect: { left: 100, top: 100, width: 1700, height: 240 } });
  const c0 = new MockEl(doc, 'button', { id: 'c0', nav: true, rect: { left: 100, top: 100, width: 160, height: 220 } });
  const c1 = new MockEl(doc, 'button', { id: 'c1', nav: true, rect: { left: 280, top: 100, width: 160, height: 220 } });
  const c2Disabled = new MockEl(doc, 'button', { id: 'c2', nav: true, disabled: true, rect: { left: 460, top: 100, width: 160, height: 220 } });
  const c3 = new MockEl(doc, 'button', { id: 'c3', nav: true, rect: { left: 640, top: 100, width: 160, height: 220 } });
  posterRail.append(c0, c1, c2Disabled, c3);
  main.append(posterRail);
  doc.body.append(rail, main);

  c0.focus();
  doc.resetCounters();

  // Move right: c0 -> c1
  assert.equal(nav.moveSpatialNav('right'), true);
  assert.strictEqual(doc.activeElement, c1);
  assert.equal(doc.querySelectorAllCalls, 0);
  assert.equal(doc.getRectCalls, 0);

  // Move right: c1 -> skips disabled c2 -> c3
  assert.equal(nav.moveSpatialNav('right'), true);
  assert.strictEqual(doc.activeElement, c3);
  assert.equal(doc.querySelectorAllCalls, 0);
  assert.equal(doc.getRectCalls, 0);

  // Move left: c3 -> skips disabled c2 -> c1 -> c0
  assert.equal(nav.moveSpatialNav('left'), true);
  assert.strictEqual(doc.activeElement, c1);
  assert.equal(nav.moveSpatialNav('left'), true);
  assert.strictEqual(doc.activeElement, c0);
  assert.equal(doc.querySelectorAllCalls, 0);
  assert.equal(doc.getRectCalls, 0);

  // Left from first card c0 falls back to spatial nav and jumps cleanly to left rail
  assert.equal(nav.moveSpatialNav('left'), true);
  assert.strictEqual(doc.activeElement, railHome);
});

test('pick() directional scoring and hoisted container lookup', async () => {
  const { doc } = installDomEnv();
  const nav = await import('../src/nav');

  const main = new MockEl(doc, 'main', { rect: { left: 100, top: 0, width: 1600, height: 900 } });
  const from = new MockEl(doc, 'button', { id: 'from', nav: true, rect: { left: 200, top: 100, width: 100, height: 50 } });
  const alignedDown = new MockEl(doc, 'button', { id: 'aligned', nav: true, rect: { left: 205, top: 260, width: 100, height: 50 } });
  const misalignedCloserY = new MockEl(doc, 'button', { id: 'skewed', nav: true, rect: { left: 480, top: 210, width: 100, height: 50 } });

  const fillers: MockEl[] = [];
  for (let i = 0; i < 40; i++) {
    fillers.push(new MockEl(doc, 'button', { id: `f-${i}`, nav: true, rect: { left: 200 + i * 20, top: 500, width: 80, height: 40 } }));
  }
  main.append(from, alignedDown, misalignedCloserY, ...fillers);
  doc.body.append(main);

  from.closestCalls = 0;
  const cache = new Map<HTMLElement, DOMRect>();
  const picked = nav.pick(
    from as unknown as HTMLElement,
    'down',
    [from, alignedDown, misalignedCloserY, ...fillers] as unknown as HTMLElement[],
    cache
  );

  // Aligned item beats misaligned item due to 1.6x cross-axis penalty
  assert.strictEqual(picked, alignedDown as unknown as HTMLElement);
  // Container lookup was hoisted before loop (modal + rail + main <= 3 calls, NOT 40+)
  assert.ok(from.closestCalls <= 3, `Expected hoisted closest() calls <= 3, got ${from.closestCalls}`);
});

test('getNavCandidates uses single combined overlay check and traps focus inside active modal', async () => {
  const { doc } = installDomEnv();
  const nav = await import('../src/nav');

  const main = new MockEl(doc, 'main', { rect: { left: 0, top: 0, width: 1920, height: 1080 } });
  const bgBtn = new MockEl(doc, 'button', { id: 'bg', nav: true, rect: { left: 20, top: 20, width: 100, height: 40 } });
  main.append(bgBtn);
  doc.body.append(main);

  // No overlay open -> single document.querySelector(MODAL_SEL) call!
  doc.resetCounters();
  const normal = nav.getNavCandidates(new Map());
  assert.equal(doc.querySelectorCalls, 1);
  assert.equal(normal.length, 1);
  assert.strictEqual(normal[0], bgBtn as unknown as HTMLElement);

  // Open .player with nested .p-menu -> priority traps strictly inside .p-menu
  const player = new MockEl(doc, 'div', { classes: ['player'], rect: { left: 0, top: 0, width: 1920, height: 1080 } });
  const playBtn = new MockEl(doc, 'button', { id: 'play', nav: true, rect: { left: 40, top: 960, width: 60, height: 60 } });
  const pMenu = new MockEl(doc, 'div', { classes: ['p-menu'], rect: { left: 1500, top: 200, width: 320, height: 500 } });
  const menuOpt = new MockEl(doc, 'button', { id: 'opt', nav: true, rect: { left: 1520, top: 240, width: 280, height: 44 } });
  pMenu.append(menuOpt);
  player.append(playBtn, pMenu);
  doc.body.append(player);

  doc.resetCounters();
  const modalCands = nav.getNavCandidates(new Map());
  assert.equal(doc.querySelectorCalls, 1);
  assert.equal(modalCands.length, 1);
  assert.strictEqual(modalCands[0], menuOpt as unknown as HTMLElement);
});

test('dispatchBack 120ms debounce and Tizen 10009 / webOS 461 / XF86Back handling', async () => {
  const { doc, mockWin } = installDomEnv();
  const nav = await import('../src/nav');

  const realNow = Date.now;
  let fakeNow = 10_000;
  Date.now = () => fakeNow;

  let backCount = 0;
  const onBack = (ev: MockEvent) => {
    backCount += 1;
    ev.preventDefault();
  };
  doc.addEventListener('easyplay:back', onBack);

  const dispose = nav.initSpatialNav();
  try {
    // Immediate double call within 120ms debounces the second
    assert.equal(nav.dispatchBack(), true);
    fakeNow += 50;
    assert.equal(nav.dispatchBack(), true);
    assert.equal(backCount, 1);

    // After >120ms, dispatches again
    fakeNow += 100;
    assert.equal(nav.dispatchBack(), true);
    assert.equal(backCount, 2);

    // Tizen 10009
    fakeNow += 200;
    const tizenEv = new MockEvent('keydown', { key: 'Return', keyCode: 10009 });
    mockWin.dispatchEvent(tizenEv);
    assert.equal(tizenEv.defaultPrevented, true);
    assert.equal(backCount, 3);

    // webOS 461
    fakeNow += 200;
    const webosEv = new MockEvent('keydown', { key: 'Back', keyCode: 461 });
    mockWin.dispatchEvent(webosEv);
    assert.equal(webosEv.defaultPrevented, true);
    assert.equal(backCount, 4);

    // XF86Back key name
    fakeNow += 200;
    const xfEv = new MockEvent('keydown', { key: 'XF86Back', keyCode: 0 });
    mockWin.dispatchEvent(xfEv);
    assert.equal(xfEv.defaultPrevented, true);
    assert.equal(backCount, 5);
  } finally {
    dispose();
    doc.removeEventListener('easyplay:back', onBack);
    Date.now = realNow;
  }
});

test('setTvOverscan toggles localStorage and html[data-overscan]', async () => {
  const { doc, mockStorage } = installDomEnv();
  const nav = await import('../src/nav');

  assert.equal(nav.getTvOverscan(), false);
  nav.setTvOverscan(true);
  assert.equal(nav.getTvOverscan(), true);
  assert.equal(mockStorage.getItem(nav.TV_OVERSCAN_KEY), '1');
  assert.equal(doc.documentElement.getAttribute('data-overscan'), '1');

  nav.setTvOverscan(false);
  assert.equal(nav.getTvOverscan(), false);
  assert.equal(mockStorage.getItem(nav.TV_OVERSCAN_KEY), null);
  assert.equal(doc.documentElement.getAttribute('data-overscan'), null);
});

test('canUseFastPathFor blocks horizontal fast-path in .player when a higher-priority sibling overlay (.menu) is open', async () => {
  const { doc } = installDomEnv();
  const nav = await import('../src/nav');

  // .player appears BEFORE sibling .menu in DOM order
  const player = new MockEl(doc, 'div', { classes: ['player'], rect: { left: 0, top: 0, width: 1920, height: 1080 } });
  const epStrip = new MockEl(doc, 'div', { classes: ['p-epstrip'], rect: { left: 100, top: 800, width: 1600, height: 120 } });
  const ep1 = new MockEl(doc, 'button', { id: 'ep1', nav: true, rect: { left: 100, top: 800, width: 200, height: 100 } });
  const ep2 = new MockEl(doc, 'button', { id: 'ep2', nav: true, rect: { left: 320, top: 800, width: 200, height: 100 } });
  epStrip.append(ep1, ep2);
  player.append(epStrip);

  const menu = new MockEl(doc, 'div', { classes: ['menu'], rect: { left: 600, top: 300, width: 320, height: 220 } });
  const m1 = new MockEl(doc, 'button', { id: 'm1', nav: true, rect: { left: 620, top: 320, width: 280, height: 44 } });
  const m2 = new MockEl(doc, 'button', { id: 'm2', nav: true, rect: { left: 620, top: 380, width: 280, height: 44 } });
  menu.append(m1, m2);

  doc.body.append(player, menu);

  // Focus is still on ep1 inside .player when sibling .menu opens
  ep1.focus();
  assert.equal(nav.moveSpatialNav('right'), true);
  // Must NOT fast-path to ep2 inside .player; must jump into higher-priority sibling .menu!
  assert.strictEqual(doc.activeElement, m1);

  // Hidden higher-priority overlay (0x0 rect) must NOT block fast-path inside .player
  menu.rect = { left: 0, top: 0, width: 0, height: 0 };
  ep1.focus();
  assert.equal(nav.moveSpatialNav('right'), true);
  assert.strictEqual(doc.activeElement, ep2);
});

test('initSpatialNav manages html.input-kbd modality across keyboard/gamepad/pointer events and cleans up listeners', async () => {
  const { doc, mockWin } = installDomEnv();
  const nav = await import('../src/nav');

  const main = new MockEl(doc, 'main', { rect: { left: 0, top: 0, width: 1920, height: 1080 } });
  const b1 = new MockEl(doc, 'button', { id: 'b1', nav: true, rect: { left: 100, top: 100, width: 140, height: 48 } });
  const b2 = new MockEl(doc, 'button', { id: 'b2', nav: true, rect: { left: 280, top: 100, width: 140, height: 48 } });
  main.append(b1, b2);
  doc.body.append(main);
  b1.focus();

  const dispose = nav.initSpatialNav();
  let disposed = false;
  try {
    assert.equal(doc.documentElement.classList.contains('input-kbd'), false);

    mockWin.dispatchEvent(new MockEvent('keydown', { key: 'Tab', keyCode: 9 }));
    assert.equal(doc.documentElement.classList.contains('input-kbd'), true);

    mockWin.dispatchEvent(new MockEvent('pointerdown'));
    assert.equal(doc.documentElement.classList.contains('input-kbd'), false);

    mockWin.dispatchEvent(new MockEvent('keydown', { key: 'ArrowRight', keyCode: 39 }));
    assert.equal(doc.documentElement.classList.contains('input-kbd'), true);
    assert.strictEqual(doc.activeElement, b2);

    mockWin.dispatchEvent(new MockEvent('mousedown'));
    assert.equal(doc.documentElement.classList.contains('input-kbd'), false);

    // Gamepad / spatial move sets input-kbd
    assert.equal(nav.moveSpatialNav('left'), true);
    assert.equal(doc.documentElement.classList.contains('input-kbd'), true);
    assert.strictEqual(doc.activeElement, b1);

    mockWin.dispatchEvent(new MockEvent('touchstart'));
    assert.equal(doc.documentElement.classList.contains('input-kbd'), false);

    dispose();
    disposed = true;

    assert.equal(mockWin.listenerCount('keydown'), 0);
    assert.equal(mockWin.listenerCount('pointerdown'), 0);
    assert.equal(mockWin.listenerCount('mousedown'), 0);
    assert.equal(mockWin.listenerCount('touchstart'), 0);
    assert.equal(doc.listenerCount('backbutton'), 0);

    // Post-dispose events must not mutate input-kbd
    mockWin.dispatchEvent(new MockEvent('keydown', { key: 'Tab', keyCode: 9 }));
    mockWin.dispatchEvent(new MockEvent('keydown', { key: 'ArrowRight', keyCode: 39 }));
    assert.equal(doc.documentElement.classList.contains('input-kbd'), false);

    doc.documentElement.classList.add('input-kbd');
    mockWin.dispatchEvent(new MockEvent('pointerdown'));
    mockWin.dispatchEvent(new MockEvent('mousedown'));
    mockWin.dispatchEvent(new MockEvent('touchstart'));
    assert.equal(doc.documentElement.classList.contains('input-kbd'), true);
  } finally {
    if (!disposed) dispose();
  }
});

test('onKey escapes text/range/select/checkbox inputs with spatial nav and handles Tizen IME Done/Cancel', async () => {
  const { doc, mockWin } = installDomEnv();
  const nav = await import('../src/nav');

  const main = new MockEl(doc, 'main', { rect: { left: 0, top: 0, width: 1920, height: 1080 } });
  const aboveBtn = new MockEl(doc, 'button', { id: 'above', nav: true, rect: { left: 300, top: 80, width: 240, height: 48 } });
  const leftBtn = new MockEl(doc, 'button', { id: 'leftBtn', nav: true, rect: { left: 40, top: 200, width: 180, height: 48 } });
  const textInp = new MockEl(doc, 'input', {
    id: 'textInp', nav: 'native', type: 'text', value: 'http://portal', selectionStart: 3, selectionEnd: 3,
    rect: { left: 300, top: 200, width: 240, height: 48 }
  });
  const rightBtn = new MockEl(doc, 'button', { id: 'rightBtn', nav: true, rect: { left: 620, top: 200, width: 180, height: 48 } });
  const toggleLbl = new MockEl(doc, 'label', { id: 'toggleLbl', classes: ['switch'], nav: true, rect: { left: 300, top: 320, width: 240, height: 48 } });
  const innerCheck = new MockEl(doc, 'input', { id: 'innerCheck', type: 'checkbox', rect: { left: 310, top: 332, width: 20, height: 20 } });
  toggleLbl.append(innerCheck);
  const rangeInp = new MockEl(doc, 'input', { id: 'rangeInp', nav: 'native', type: 'range', rect: { left: 300, top: 440, width: 240, height: 40 } });
  const selectEl = new MockEl(doc, 'select', { id: 'selectEl', nav: 'native', rect: { left: 300, top: 540, width: 240, height: 48 } });
  const belowBtn = new MockEl(doc, 'button', { id: 'belowBtn', nav: true, rect: { left: 300, top: 660, width: 240, height: 48 } });

  main.append(aboveBtn, leftBtn, textInp, rightBtn, toggleLbl, rangeInp, selectEl, belowBtn);
  doc.body.append(main);

  const dispose = nav.initSpatialNav();
  try {
    textInp.focus();
    const downEv = new MockEvent('keydown', { key: 'ArrowDown', keyCode: 40 });
    mockWin.dispatchEvent(downEv);
    assert.equal(downEv.defaultPrevented, true);
    assert.strictEqual(doc.activeElement, toggleLbl);

    textInp.focus();
    const upEv = new MockEvent('keydown', { key: 'ArrowUp', keyCode: 38 });
    mockWin.dispatchEvent(upEv);
    assert.equal(upEv.defaultPrevented, true);
    assert.strictEqual(doc.activeElement, aboveBtn);

    textInp.selectionStart = 5;
    textInp.selectionEnd = 5;
    textInp.focus();
    const midLeft = new MockEvent('keydown', { key: 'ArrowLeft', keyCode: 37 });
    mockWin.dispatchEvent(midLeft);
    assert.equal(midLeft.defaultPrevented, false);
    assert.strictEqual(doc.activeElement, textInp);

    const midRight = new MockEvent('keydown', { key: 'ArrowRight', keyCode: 39 });
    mockWin.dispatchEvent(midRight);
    assert.equal(midRight.defaultPrevented, false);
    assert.strictEqual(doc.activeElement, textInp);

    textInp.selectionStart = 0;
    textInp.selectionEnd = 0;
    const edgeLeft = new MockEvent('keydown', { key: 'ArrowLeft', keyCode: 37 });
    mockWin.dispatchEvent(edgeLeft);
    assert.equal(edgeLeft.defaultPrevented, true);
    assert.strictEqual(doc.activeElement, leftBtn);

    textInp.selectionStart = textInp.value.length;
    textInp.selectionEnd = textInp.value.length;
    textInp.focus();
    const edgeRight = new MockEvent('keydown', { key: 'ArrowRight', keyCode: 39 });
    mockWin.dispatchEvent(edgeRight);
    assert.equal(edgeRight.defaultPrevented, true);
    assert.strictEqual(doc.activeElement, rightBtn);

    innerCheck.focus();
    const chkDown = new MockEvent('keydown', { key: 'ArrowDown', keyCode: 40 });
    mockWin.dispatchEvent(chkDown);
    assert.equal(chkDown.defaultPrevented, true);
    assert.strictEqual(doc.activeElement, rangeInp);

    rangeInp.focus();
    const rngLeft = new MockEvent('keydown', { key: 'ArrowLeft', keyCode: 37 });
    mockWin.dispatchEvent(rngLeft);
    assert.equal(rngLeft.defaultPrevented, false);
    assert.strictEqual(doc.activeElement, rangeInp);

    const rngDown = new MockEvent('keydown', { key: 'ArrowDown', keyCode: 40 });
    mockWin.dispatchEvent(rngDown);
    assert.equal(rngDown.defaultPrevented, true);
    assert.strictEqual(doc.activeElement, selectEl);

    selectEl.focus();
    const selDown = new MockEvent('keydown', { key: 'ArrowDown', keyCode: 40 });
    mockWin.dispatchEvent(selDown);
    assert.equal(selDown.defaultPrevented, false);
    assert.strictEqual(doc.activeElement, selectEl);

    const selRight = new MockEvent('keydown', { key: 'ArrowRight', keyCode: 39 });
    mockWin.dispatchEvent(selRight);
    assert.equal(selRight.defaultPrevented, true);
    assert.strictEqual(doc.activeElement, rightBtn);

    textInp.focus();
    const imeDone = new MockEvent('keydown', { key: 'Done', keyCode: 65376 });
    mockWin.dispatchEvent(imeDone);
    assert.equal(imeDone.defaultPrevented, true);
    assert.equal(textInp.blurred, true);
    assert.strictEqual(doc.activeElement, toggleLbl);

    textInp.focus();
    const imeCancel = new MockEvent('keydown', { key: 'Cancel', keyCode: 65385 });
    mockWin.dispatchEvent(imeCancel);
    assert.equal(imeCancel.defaultPrevented, true);
    assert.equal(textInp.blurred, true);
    assert.strictEqual(doc.activeElement, doc.body);
  } finally {
    dispose();
  }
});
