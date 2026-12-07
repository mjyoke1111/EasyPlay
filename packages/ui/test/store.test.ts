import test from 'node:test';
import assert from 'node:assert/strict';
import {
  Store,
  ui,
  useStoreSelector,
  openPlayer,
  closePlayer,
  openMenu,
  closeMenu,
  currentRoute,
  navigate
} from '../src/store';

test('Store.set bails out on identical values with zero listener notifications', () => {
  const store = new Store({ connected: false, count: 0, label: 'init', nanVal: NaN, obj: { a: 1 } });
  let calls = 0;
  const unsub = store.subscribe(() => { calls += 1; });

  const snap0 = store.get();

  // Identical primitive patch (mirrors OfflineBanner's 10s health tick)
  store.set({ connected: false });
  assert.equal(calls, 0);
  assert.strictEqual(store.get(), snap0);

  // Identical NaN (Object.is(NaN, NaN) === true) and identical object ref
  store.set({ nanVal: NaN, obj: snap0.obj });
  assert.equal(calls, 0);
  assert.strictEqual(store.get(), snap0);

  // Empty patch
  store.set({});
  assert.equal(calls, 0);
  assert.strictEqual(store.get(), snap0);

  // Actual change notifies exactly once
  store.set({ connected: true });
  assert.equal(calls, 1);
  assert.equal(store.get().connected, true);
  assert.notStrictEqual(store.get(), snap0);

  // Repeated identical connected: true tick triggers 0 further notifications
  const snap1 = store.get();
  store.set({ connected: true });
  store.set({ connected: true, count: 0, label: 'init' });
  assert.equal(calls, 1);
  assert.strictEqual(store.get(), snap1);

  unsub();
});

test('Store.set applies partial updates without clobbering unrelated fields and respects Object.is', () => {
  const store = new Store<{ a: number; b: string; c?: string }>({ a: 0, b: 'keep', c: 'set' });
  let calls = 0;
  store.subscribe(() => { calls += 1; });

  // -0 vs +0 are distinct under Object.is
  store.set({ a: -0 });
  assert.equal(calls, 1);
  assert.equal(Object.is(store.get().a, -0), true);
  assert.equal(store.get().b, 'keep');

  // Explicit undefined transition
  store.set({ c: undefined });
  assert.equal(calls, 2);
  assert.equal(store.get().c, undefined);

  // Setting undefined again bails out
  store.set({ c: undefined });
  assert.equal(calls, 2);
});

test('Store.subscribe unsubscribe stops notifications cleanly and is idempotent', () => {
  const store = new Store({ v: 1 });
  let a = 0;
  let b = 0;
  const unsubA = store.subscribe(() => { a += 1; });
  const unsubB = store.subscribe(() => { b += 1; });

  store.set({ v: 2 });
  assert.equal(a, 1);
  assert.equal(b, 1);

  unsubA();
  unsubA(); // safe double unsubscribe

  store.set({ v: 3 });
  assert.equal(a, 1);
  assert.equal(b, 2);

  unsubB();
  store.set({ v: 4 });
  assert.equal(b, 2);
});

test('ui store actions (player, menu, repeated health ticks) behave cleanly', () => {
  const prevWin = (globalThis as Record<string, unknown>).window;
  (globalThis as Record<string, unknown>).window = { innerWidth: 1280, innerHeight: 720 };
  try {
    assert.equal(typeof useStoreSelector, 'function');

    // Set initial connected = true, then repeat identical patches
    ui.set({ connected: true, player: null, menu: null });
    let hits = 0;
    const unsub = ui.subscribe(() => { hits += 1; });

    ui.set({ connected: true });
    ui.set({ connected: true });
    assert.equal(hits, 0);

    // Empty menu items should be a no-op
    openMenu([]);
    assert.equal(hits, 0);
    assert.equal(ui.get().menu, null);

    // Opening and closing menu updates only menu slice
    const prevPlayer = ui.get().player;
    openMenu([{ label: 'Play', onSelect: () => undefined }], { x: 40, y: 80 });
    assert.equal(hits, 1);
    assert.equal(ui.get().menu?.items.length, 1);
    assert.equal(ui.get().menu?.x, 40);
    assert.strictEqual(ui.get().player, prevPlayer);

    closeMenu();
    assert.equal(hits, 2);
    assert.equal(ui.get().menu, null);
    closeMenu(); // already null -> bailout
    assert.equal(hits, 2);

    // openPlayer / closePlayer
    openPlayer({ url: 'https://example.com/v.m3u8', title: 'Test' });
    assert.equal(hits, 3);
    assert.equal(ui.get().player?.title, 'Test');
    closePlayer();
    assert.equal(hits, 4);
    assert.equal(ui.get().player, null);
    closePlayer(); // already null -> bailout
    assert.equal(hits, 4);

    unsub();
  } finally {
    if (prevWin === undefined) delete (globalThis as Record<string, unknown>).window;
    else (globalThis as Record<string, unknown>).window = prevWin;
  }
});

test('currentRoute and navigate parse hash routes accurately', () => {
  const prevLoc = (globalThis as Record<string, unknown>).location;
  const mockLoc = { hash: '' };
  (globalThis as Record<string, unknown>).location = mockLoc;
  try {
    assert.equal(currentRoute(), '/home');

    mockLoc.hash = '#';
    assert.equal(currentRoute(), '/home');

    navigate('/movies');
    assert.equal(mockLoc.hash, '/movies');
    assert.equal(currentRoute(), '/movies');

    mockLoc.hash = '#/title/series/tt0944947?s=1&e=2';
    assert.equal(currentRoute(), '/title/series/tt0944947?s=1&e=2');

    mockLoc.hash = '#/debrid';
    assert.equal(currentRoute(), '/debrid');
  } finally {
    if (prevLoc === undefined) delete (globalThis as Record<string, unknown>).location;
    else (globalThis as Record<string, unknown>).location = prevLoc;
  }
});
