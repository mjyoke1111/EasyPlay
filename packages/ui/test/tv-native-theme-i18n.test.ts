import test from 'node:test';
import assert from 'node:assert/strict';

function setGlobal(key: string, value: unknown): () => void {
  const prevDesc = Object.getOwnPropertyDescriptor(globalThis, key);
  Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  return () => {
    if (prevDesc) Object.defineProperty(globalThis, key, prevDesc);
    else delete (globalThis as Record<string, unknown>)[key];
  };
}

function createStorage() {
  const map = new Map<string, string>();
  return {
    map,
    api: {
      getItem: (k: string) => (map.has(k) ? map.get(k)! : null),
      setItem: (k: string, v: string) => { map.set(k, String(v)); },
      removeItem: (k: string) => { map.delete(k); },
      clear: () => { map.clear(); }
    }
  };
}

function createDocStub() {
  const metaTheme = { content: '' };
  const root = {
    dataset: {} as Record<string, string>,
    lang: 'en',
    dir: 'ltr'
  };
  return {
    metaTheme,
    root,
    doc: {
      documentElement: root,
      querySelector: (sel: string) => (sel === 'meta[name="theme-color"]' ? metaTheme : null)
    }
  };
}

test('tv-native detects Tizen, webOS, and standard browsers; handles screensaver & getDisplayCaps timeout fallback', async () => {
  const prevWinDesc = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const tv = await import('../src/tv-native');

  try {
    assert.deepEqual(tv.TV_COLOR_KEYS, { RED: 403, GREEN: 404, YELLOW: 405, BLUE: 406 });

    // 1. Standard browser (none)
    setGlobal('navigator', { userAgent: 'Mozilla/5.0 Chrome/120' });
    setGlobal('window', {
      screen: { width: 1920, height: 1080 },
      matchMedia: () => ({ matches: false }),
      setTimeout,
      clearTimeout
    });
    const noneBridge = tv.initTvNative();
    assert.equal(noneBridge.platform, 'none');
    assert.equal(noneBridge.hasAvPlay(), false);
    assert.deepEqual(await noneBridge.getDisplayCaps(), { hdr: false, uhd: false });

    // 2. Samsung Tizen detection + screensaver + display caps
    const saverCalls: number[] = [];
    setGlobal('navigator', { userAgent: 'Mozilla/5.0 (SMART-TV; Tizen 6.0)' });
    setGlobal('window', {
      tizen: {},
      webapis: {
        avplay: { open: () => undefined },
        appcommon: {
          AppCommonScreenSaverState: { SCREEN_SAVER_OFF: 0, SCREEN_SAVER_ON: 1 },
          setScreenSaver: (state: number) => { saverCalls.push(state); }
        },
        productinfo: { isUdPanelSupported: () => true },
        avinfo: { isHdrTvSupport: () => true }
      },
      screen: { width: 1920, height: 1080 },
      matchMedia: () => ({ matches: false }),
      setTimeout,
      clearTimeout
    });
    const tizenBridge = tv.initTvNative();
    assert.equal(tizenBridge.platform, 'tizen');
    assert.equal(tizenBridge.hasAvPlay(), true);
    tizenBridge.preventScreensaver(true);
    tizenBridge.preventScreensaver(false);
    assert.deepEqual(saverCalls, [0, 1]);
    assert.deepEqual(await tizenBridge.getDisplayCaps(), { hdr: true, uhd: true });

    // 3. LG webOS detection + Luna screensaver + deviceInfo callback
    const lunaCalls: Array<{ uri: string; state: unknown }> = [];
    setGlobal('navigator', { userAgent: 'Mozilla/5.0 (Web0S; Linux/SmartTV)' });
    setGlobal('window', {
      webOS: {
        service: {
          request: (uri: string, opts: { parameters?: Record<string, unknown> }) => {
            lunaCalls.push({ uri, state: opts.parameters?.state });
          }
        },
        deviceInfo: (cb: (info: { uhd?: boolean; hdr10?: boolean }) => void) => {
          cb({ uhd: true, hdr10: true });
        }
      },
      screen: { width: 1920, height: 1080 },
      matchMedia: () => ({ matches: false }),
      setTimeout,
      clearTimeout
    });
    const webosBridge = tv.initTvNative();
    assert.equal(webosBridge.platform, 'webos');
    assert.equal(webosBridge.hasAvPlay(), false);
    webosBridge.preventScreensaver(true);
    webosBridge.preventScreensaver(false);
    assert.deepEqual(lunaCalls, [
      { uri: 'luna://com.webos.service.tvpower', state: 'Active' },
      { uri: 'luna://com.webos.service.tvpower', state: 'Normal' }
    ]);
    assert.deepEqual(await webosBridge.getDisplayCaps(), { hdr: true, uhd: true });

    // 4. LG webOS getDisplayCaps timeout fallback when deviceInfo stalls
    let scheduledMs = 0;
    setGlobal('window', {
      webOS: {
        deviceInfo: () => {
          // Intentionally never invokes callback to exercise timeout fallback
        }
      },
      screen: { width: 3840, height: 2160 },
      matchMedia: (q: string) => ({ matches: q.includes('dynamic-range: high') }),
      setTimeout: (fn: () => void, ms: number) => {
        scheduledMs = ms;
        return setTimeout(fn, 5);
      },
      clearTimeout
    });
    const webosStalled = tv.initTvNative();
    const fallbackCaps = await webosStalled.getDisplayCaps();
    assert.equal(scheduledMs, 600);
    assert.deepEqual(fallbackCaps, { hdr: true, uhd: true });
  } finally {
    if (prevWinDesc) Object.defineProperty(globalThis, 'window', prevWinDesc);
    else delete (globalThis as Record<string, unknown>).window;
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc);
    else delete (globalThis as Record<string, unknown>).navigator;
  }
});

test('theme.ts supports all 6 themes x 6 accents, reducedMotion, storage persistence, and no-op bailout', async () => {
  const prevWin = (globalThis as Record<string, unknown>).window;
  const prevDoc = (globalThis as Record<string, unknown>).document;
  const prevLs = (globalThis as Record<string, unknown>).localStorage;

  const storage = createStorage();
  const dom = createDocStub();
  (globalThis as Record<string, unknown>).localStorage = storage.api;
  (globalThis as Record<string, unknown>).document = dom.doc;
  (globalThis as Record<string, unknown>).window = { localStorage: storage.api };

  try {
    const theme = await import('../src/theme');
    assert.equal(theme.THEMES.length, 6);
    assert.equal(theme.ACCENTS.length, 6);

    theme.initThemeFromStorage();
    let notifications = 0;
    const unsub = theme.subscribeTheme(() => { notifications += 1; });

    // Exercise every combination of 6 themes x 6 accents
    for (const preset of theme.THEMES) {
      for (const accent of theme.ACCENTS) {
        const st = theme.applyThemeState({ theme: preset.id, accent: accent.id });
        assert.equal(st.theme, preset.id);
        assert.equal(st.accent, accent.id);
        assert.equal(dom.root.dataset.theme, preset.id);
        assert.equal(dom.root.dataset.accent, accent.id);
        assert.equal(dom.metaTheme.content, preset.bg);
      }
    }

    // Identical patch must NOT fire theme subscribers
    const before = notifications;
    const cur = theme.getThemeState();
    theme.applyThemeState({ theme: cur.theme, accent: cur.accent, density: cur.density, reducedMotion: cur.reducedMotion });
    assert.equal(notifications, before);

    // reducedMotion toggles html[data-motion="reduced"] cleanly
    theme.applyThemeState({ reducedMotion: true, density: 'compact' });
    assert.equal(dom.root.dataset.motion, 'reduced');
    assert.equal(dom.root.dataset.density, 'compact');
    assert.equal(storage.api.getItem('easyplay.motion'), 'reduced');

    theme.applyThemeState({ reducedMotion: false });
    assert.equal('motion' in dom.root.dataset, false);
    assert.equal(storage.api.getItem('easyplay.motion'), 'normal');

    // Invalid theme/accent IDs are ignored safely
    const beforeInvalid = theme.getThemeState();
    const afterInvalid = theme.applyThemeState({ theme: 'bogus-theme', accent: 'bogus-accent' });
    assert.equal(afterInvalid.theme, beforeInvalid.theme);
    assert.equal(afterInvalid.accent, beforeInvalid.accent);

    // Subtitle style fallback & partial load
    assert.deepEqual(theme.loadSubStyle(), theme.SUB_STYLE_DEFAULT);
    storage.api.setItem(theme.SUB_STYLE_KEY, JSON.stringify({ size: 32, color: '#ffe14d' }));
    assert.deepEqual(theme.loadSubStyle(), { ...theme.SUB_STYLE_DEFAULT, size: 32, color: '#ffe14d' });

    unsub();
  } finally {
    if (prevWin === undefined) delete (globalThis as Record<string, unknown>).window;
    else (globalThis as Record<string, unknown>).window = prevWin;
    if (prevDoc === undefined) delete (globalThis as Record<string, unknown>).document;
    else (globalThis as Record<string, unknown>).document = prevDoc;
    if (prevLs === undefined) delete (globalThis as Record<string, unknown>).localStorage;
    else (globalThis as Record<string, unknown>).localStorage = prevLs;
  }
});

test('i18n.ts has 0 missing/empty keys across all 7 languages, RTL flag for ar, and 0 stale Easy Play strings', async () => {
  const storage = createStorage();
  const dom = createDocStub();
  const restoreLs = setGlobal('localStorage', storage.api);
  const restoreDoc = setGlobal('document', dom.doc);
  const restoreNav = setGlobal('navigator', { language: 'en-US' });

  try {
    const i18n = await import('../src/i18n');
    assert.equal(i18n.LANGS.length, 7);

    // Only Arabic should have rtl: true
    const rtlLangs = i18n.LANGS.filter((l) => l.rtl).map((l) => l.id);
    assert.deepEqual(rtlLangs, ['ar']);

    // Every language must define a non-empty translation for every key and text entry
    assert.ok(i18n.I18N_KEYS.length > 80, 'Expected substantial key dictionary');
    assert.ok(i18n.I18N_TEXT_KEYS.length > 40, 'Expected substantial text phrase dictionary');

    for (const { id: lang } of i18n.LANGS) {
      const dict = i18n.getDictForLang(lang);
      for (const key of i18n.I18N_KEYS) {
        const val = dict[key];
        assert.ok(typeof val === 'string' && val.trim().length > 0, `Missing/empty key "${key}" for lang "${lang}"`);
        assert.equal(/easy play/i.test(val), false, `Stale "Easy Play" brand string in key "${key}" (${lang}): ${val}`);
      }
      const txtDict = i18n.getTextDictForLang(lang);
      for (const phrase of i18n.I18N_TEXT_KEYS) {
        const val = txtDict[phrase];
        assert.ok(typeof val === 'string' && val.trim().length > 0, `Missing/empty text "${phrase}" for lang "${lang}"`);
        assert.equal(/easy play/i.test(val), false, `Stale "Easy Play" brand string in text "${phrase}" (${lang}): ${val}`);
      }
    }

    // setLang updates documentElement.lang and dir (RTL for ar, LTR otherwise)
    i18n.setLang('ar');
    assert.equal(dom.root.lang, 'ar');
    assert.equal(dom.root.dir, 'rtl');
    assert.equal(i18n.t('nav.home'), 'الرئيسية');
    assert.equal(i18n.tt('Server saved - reloading…'), 'تم حفظ الخادم - جارٍ إعادة التحميل…');

    i18n.setLang('de');
    assert.equal(dom.root.lang, 'de');
    assert.equal(dom.root.dir, 'ltr');
    assert.equal(i18n.t('nav.movies'), 'Filme');

    // Unknown key/text fallbacks
    i18n.setLang('en');
    assert.equal(i18n.t('does.not.exist'), 'does.not.exist');
    assert.equal(i18n.tt('Untranslated phrase'), 'Untranslated phrase');
  } finally {
    restoreNav();
    restoreDoc();
    restoreLs();
  }
});
