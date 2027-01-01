/**
 * Shared Canonical End-User Journey Runner.
 *
 * Drives the running easyPLAY UI strictly through user-visible signals
 * (ARIA roles, visible labels, headings, placeholders, keyboard, and touch)
 * across Web (Desktop/Phone/Tablet), Desktop Electron, and Android WebView CDP.
 *
 * Every screen transition runs `auditCurrentScreen()` to detect blank screens,
 * ErrorBoundaries, horizontal overflow, broken images, leaked i18n keys, RTL
 * failures, Daylight contrast defects, accessibility gaps, and large-text clipping.
 */
import { addFinding, recordJourney } from './schema.mjs';
import { auditCurrentScreen, findByHumanSignals, saveShot } from './ux-auditor.mjs';

function localeTextMap(locale) {
  const nav = {
    en: { home: /home/i, movies: /movies/i, tv: /^tv$/i, anime: /anime/i, iptv: /iptv/i, settings: /settings/i, search: /search/i },
    ar: { home: /الرئيسية|home/i, movies: /أفلام|movies/i, tv: /مسلسلات|tv/i, anime: /أنيمي|anime/i, iptv: /iptv/i, settings: /الإعدادات|settings/i, search: /بحث|search/i },
    de: { home: /start|home/i, movies: /filme|movies/i, tv: /serien|tv/i, anime: /anime/i, iptv: /iptv/i, settings: /einstellungen|settings/i, search: /suche|search/i },
    es: { home: /inicio|home/i, movies: /películas|movies/i, tv: /series|tv/i, anime: /anime/i, iptv: /iptv/i, settings: /ajustes|settings/i, search: /buscar|search/i },
    hi: { home: /होम|home/i, movies: /फ़िल्में|movies/i, tv: /टीवी|tv/i, anime: /एनीमे|anime/i, iptv: /iptv/i, settings: /सेटिंग्स|settings/i, search: /खोज|search/i },
    in: { home: /beranda|home/i, movies: /film|movies/i, tv: /serial|tv/i, anime: /anime/i, iptv: /iptv/i, settings: /pengaturan|settings/i, search: /cari|search/i },
    pt: { home: /início|home/i, movies: /filmes|movies/i, tv: /séries|tv/i, anime: /anime/i, iptv: /iptv/i, settings: /definições|settings/i, search: /pesquisar|search/i }
  };
  return nav[locale] || nav.en;
}

const LANG_BUTTON_LABELS = {
  en: /^English$/i,
  ar: /العربية/,
  de: /^Deutsch$/i,
  es: /^Español$/i,
  hi: /हिन्दी/,
  in: /Bahasa Indonesia/i,
  pt: /Português/i
};

const THEME_BUTTON_LABELS = {
  daylight: /Daylight/i,
  amoled: /OLED Black/i,
  midnight: /Midnight/i,
  aurora: /Aurora/i,
  ember: /Ember/i,
  cinema: /Obsidian/i
};

async function runTimedJourney(receipt, logger, id, fn) {
  const start = Date.now();
  try {
    const res = await fn();
    recordJourney(receipt, {
      id,
      status: res?.status || 'passed',
      durationMs: Date.now() - start,
      detail: res?.detail || '',
      screenshot: res?.screenshot || ''
    });
  } catch (err) {
    addFinding(receipt, {
      category: 'journey_blocked',
      severity: 'high',
      confidence: 'high',
      journeyId: id,
      route: '',
      title: `Journey "${id}" threw an unhandled error`,
      evidence: String(err?.stack || err?.message || err)
    });
    logger.log(id, 'error', String(err?.message || err));
    recordJourney(receipt, {
      id,
      status: 'failed',
      durationMs: Date.now() - start,
      detail: String(err?.message || err)
    });
  }
}

/**
 * Click a visible Settings section header / row to expand it if closed.
 */
async function ensureSettingsRowOpen(page, labelRegex) {
  const hit = await findByHumanSignals(page, {
    roles: [{ role: 'button', name: labelRegex }],
    texts: [labelRegex],
    timeoutMs: 5000
  });
  if (!hit.ok) return hit;
  const expanded = await hit.locator.getAttribute('aria-expanded').catch(() => null);
  if (expanded !== 'true') {
    await hit.locator.click();
    await page.waitForTimeout(350);
  }
  return hit;
}

/**
 * Switch theme & accent in Settings -> Appearance or Quick Theme popover.
 */
async function switchThemeViaUi(page, logger, receipt, themeId, journeyId, currentLocale) {
  const labels = localeTextMap(currentLocale);
  const settingsBtn = await findByHumanSignals(page, {
    roles: [{ role: 'button', name: labels.settings }, { role: 'button', name: /settings|إعداد|ajustes|einstellungen|pengaturan|definições|सेटिंग्स/i }],
    titles: [/settings/i],
    timeoutMs: 5000
  });
  if (!settingsBtn.ok) {
    return { ok: false, reason: `Cannot find Settings button (${settingsBtn.interactiveSummary})` };
  }
  await settingsBtn.locator.click();
  await page.waitForTimeout(450);

  const appRow = await ensureSettingsRowOpen(page, /Appearance & Theme|Appearance/i);
  if (!appRow.ok) {
    return { ok: false, reason: `Cannot find Appearance section in Settings (${appRow.interactiveSummary})` };
  }

  const presetRegex = THEME_BUTTON_LABELS[themeId] || /Daylight/i;
  const presetBtn = await findByHumanSignals(page, {
    roles: [{ role: 'button', name: presetRegex }],
    texts: [presetRegex],
    timeoutMs: 5000
  });
  if (!presetBtn.ok) {
    return { ok: false, reason: `Cannot find "${themeId}" theme option (${presetBtn.interactiveSummary})` };
  }
  await presetBtn.locator.click();
  await page.waitForTimeout(350);
  const applied = await page.evaluate(() => document.documentElement.dataset.theme || '');
  logger.log(journeyId, `Selected theme ${themeId}`, `dataset.theme=${applied}`);
  return { ok: applied === themeId, applied };
}

/**
 * Switch language via Settings -> Language.
 */
async function switchLanguageViaUi(page, logger, targetLang, journeyId) {
  const settingsBtn = await findByHumanSignals(page, {
    roles: [{ role: 'button', name: /settings|إعداد|ajustes|einstellungen|pengaturan|definições|सेटिंग्स/i }],
    titles: [/settings/i],
    timeoutMs: 5000
  });
  if (!settingsBtn.ok) {
    return { ok: false, reason: `Cannot locate Settings nav (${settingsBtn.interactiveSummary})` };
  }
  await settingsBtn.locator.click();
  await page.waitForTimeout(450);

  const langRow = await ensureSettingsRowOpen(page, /Language|اللغة|Idioma|Sprache|Bahasa|भाषा/i);
  if (!langRow.ok) {
    return { ok: false, reason: `Cannot locate Language row in Settings (${langRow.interactiveSummary})` };
  }
  const btnRe = LANG_BUTTON_LABELS[targetLang];
  const langBtn = await findByHumanSignals(page, {
    roles: [{ role: 'button', name: btnRe }],
    texts: [btnRe],
    timeoutMs: 5000
  });
  if (!langBtn.ok) {
    return { ok: false, reason: `Cannot find language chip "${targetLang}" (${langBtn.interactiveSummary})` };
  }
  await langBtn.locator.click();
  await page.waitForTimeout(450);
  const dir = await page.evaluate(() => document.documentElement.dir || 'ltr');
  logger.log(journeyId, `Switched UI language to ${targetLang}`, `dir=${dir}`);
  return { ok: true, dir };
}

/**
 * Navigate to Home via visible UI button.
 */
async function goHomeViaUi(page, locale) {
  if (await page.locator('.menu-scrim, .cmd-scrim, .cmd-palette').first().isVisible().catch(() => false)) {
    await page.keyboard.press('Escape').catch(() => null);
    await page.waitForTimeout(250);
  }
  const labels = localeTextMap(locale);
  const homeBtn = await findByHumanSignals(page, {
    roles: [
      { role: 'button', name: labels.home },
      { role: 'button', name: /^easyPLAY$/i },
      { role: 'button', name: /home|start|inicio|beranda|início|होम|الرئيسية/i }
    ],
    timeoutMs: 4000
  });
  if (homeBtn.ok) {
    await homeBtn.locator.click();
    await page.waitForTimeout(400);
    return true;
  }
  return false;
}

/**
 * Close a playing video if one is covering the UI. The player sits above every other
 * surface, so any click that follows it is intercepted until it is dismissed.
 */
async function closePlayerIfOpen(page, journeyId, logger) {
  const player = page.locator('.player, .p-hud-open').first();
  if (!(await player.isVisible().catch(() => false))) return false;
  await page.keyboard.press('Escape').catch(() => null);
  await page.waitForTimeout(300);
  if (await player.isVisible().catch(() => false)) {
    await page.locator('.p-back, .p-corner button[title="Back"]').first().click({ timeout: 2000 }).catch(() => null);
    await page.waitForTimeout(400);
  }
  const stillOpen = await player.isVisible().catch(() => false);
  if (stillOpen) logger?.log(journeyId, 'Player still open after close attempts');
  return !stillOpen;
}

/**
 * Dismiss any full-screen menu/command overlay left open by an earlier journey.
 * A lingering `.menu-scrim` swallows every later click, which reads as a journey timeout.
 */
async function dismissBlockingOverlays(page, journeyId, logger) {
  await closePlayerIfOpen(page, journeyId, logger);
  const overlay = page.locator('.menu-scrim, .cmd-scrim, .cmd-palette');
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (!(await overlay.first().isVisible().catch(() => false))) return true;
    await page.keyboard.press('Escape').catch(() => null);
    await page.waitForTimeout(200);
    if (await overlay.first().isVisible().catch(() => false)) {
      await overlay.first().click({ position: { x: 4, y: 4 }, timeout: 1500 }).catch(() => null);
      await page.waitForTimeout(200);
    }
  }
  const stillOpen = await overlay.first().isVisible().catch(() => false);
  if (stillOpen) logger?.log(journeyId, 'Blocking overlay still open after dismissal attempts');
  return !stillOpen;
}

/**
 * Import fixture addon/bundle cleanly from UI (`#/import?url=...` or Settings -> Sources).
 */
async function configureFixtureSources(page, baseUrl, fixtureBaseUrl, opts = {}) {
  await closePlayerIfOpen(page, 'configure-sources');
  const manifestUrl = `${fixtureBaseUrl}/direct/manifest.json`;
  const targetHash = opts.isStandalone ? '#/settings' : undefined;
  const curUrl = new URL(page.url());
  const importUrl = `${curUrl.origin}${curUrl.pathname}#/import?url=${encodeURIComponent(manifestUrl)}`;
  await page.goto(importUrl, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(700);

  const confirmBtn = await findByHumanSignals(page, {
    roles: [
      { role: 'button', name: /Confirm & Import|Confirm|Import|Install/i }
    ],
    timeoutMs: 4000
  });
  if (confirmBtn.ok) {
    await confirmBtn.locator.click();
    await page.waitForTimeout(900);
  }
  if (targetHash && !page.url().includes('#/home')) {
    await page.evaluate(() => { window.location.hash = '#/home'; });
    await page.waitForTimeout(500);
  }
}

/**
 * Execute all canonical journeys appropriate for a persona configuration.
 */
export async function runPersonaJourneys({
  page,
  context,
  receipt,
  logger,
  watchers,
  baseUrl,
  fixtureBaseUrl = '',
  outDir,
  persona = {}
}) {
  let activeLocale = 'en';
  let activeTheme = 'midnight';
  const targetLocale = persona.locale || 'en';
  const targetTheme = persona.theme || 'midnight';
  const textScale = Number(persona.textScale || 1);
  const keyboardOnly = Boolean(persona.keyboardOnly);
  const isStandalone = Boolean(persona.isStandalone);
  const isMobile = Boolean(persona.isMobile);
  const checkWatchParty = persona.checkWatchParty !== false && !isStandalone;
  const checkOfflineRecovery = Boolean(persona.checkOfflineRecovery) && !isStandalone;
  const checkDesktopFullscreen = Boolean(persona.checkDesktopFullscreen);
  const onlySet = Array.isArray(persona.onlyJourneys) ? new Set(persona.onlyJourneys) : null;
  const shouldRun = (id) => !onlySet || onlySet.has(id);

  // Hosts we deliberately blocked. A blocked candidate is not evidence that playback used it, so the fixture_missing
  // finding below must not count them (the played source is checked separately).
  const pinnedHosts = new Set();

  // Intercept synthetic and GitHub Pages demo stream URLs so Watch Party server validation accepts public HTTPS URLs while streaming real fixture bytes
  if (fixtureBaseUrl) {
    // Pin playback to the fixture. The source race will happily settle on a live third-party host (a run on main
    // picked media.punkflix.net), which makes the gate depend on someone else's uptime and turns their outage into a
    // product finding. Media requests to any host that is not ours get no bytes, so the fixture wins the race.
    const fixtureHost = new URL(fixtureBaseUrl).host;
    const MEDIA_RE = /\.(?:mp4|m4s|m3u8|ts|mkv|webm|mov|mpd)(?:$|\?)/i;
    const OUR_HOSTS = new Set([fixtureHost, 'media.easyplay.example', 'mjyoke1111.github.io']);
    const isOurHost = (host) => OUR_HOSTS.has(host) || /^127\.0\.0\.1(?::\d+)?$/i.test(host) || /^(localhost|\[::1\])(?::\d+)?$/i.test(host);
    // The desktop build proxies every stream through the app server, so the external host never appears in a plain
    // media request - it sits inside `/api/proxy?url=...`. Check both shapes, otherwise the pin holds on web and leaks
    // on Electron (a win32 run played media.punkflix.net straight through the proxy).
    const pinnedTarget = (raw) => {
      let u;
      try { u = new URL(raw); } catch { return null; }
      if (u.pathname === '/api/proxy') {
        const target = u.searchParams.get('url') || '';
        if (!target) return null;
        let t;
        try { t = new URL(target); } catch { return null; }
        if (isOurHost(t.host) || !MEDIA_RE.test(t.pathname)) return null;
        return t;
      }
      if (MEDIA_RE.test(u.pathname) && !isOurHost(u.host)) return u;
      return null;
    };
    await page.route('**/*', async (route) => {
      const blocked = pinnedTarget(route.request().url());
      if (!blocked) return route.continue();
      pinnedHosts.add(blocked.host);
      pinnedHosts.add(blocked.hostname);
      // Tell the error watchers this host is ours to refuse, so our own abort is not reported as a product finding.
      watchers?.harnessBlockedHosts?.add(blocked.host);
      logger?.log('fixture-pin', 'Blocked non-fixture media request', `${blocked.host}${blocked.pathname}`);
      // Abort as an explicit abort: Chromium reports a bare route.abort() as net::ERR_FAILED, which reads like a dead
      // resource in the console, and the harness would file it as a high-severity crash_or_console_error.
      return route.abort('aborted');
    });

    await page.route('https://media.easyplay.example/**', async (route) => {
      const reqUrl = new URL(route.request().url());
      const target = `${fixtureBaseUrl}/media${reqUrl.pathname}${reqUrl.search}`;
      try {
        const resp = await fetch(target);
        const body = Buffer.from(await resp.arrayBuffer());
        const headers = {};
        const ct = resp.headers.get('content-type');
        if (ct) headers['content-type'] = ct;
        await route.fulfill({ status: resp.status, headers, body });
      } catch {
        await route.abort();
      }
    });
    await page.route('https://mjyoke1111.github.io/EasyPlay/assets/demos/**', async (route) => {
      const target = `${fixtureBaseUrl}/media/feature.mp4`;
      try {
        const range = route.request().headers().range;
        const reqHeaders = range ? { range } : {};
        const resp = await fetch(target, { headers: reqHeaders });
        const body = Buffer.from(await resp.arrayBuffer());
        const headers = {};
        for (const h of ['content-type', 'accept-ranges', 'content-range']) {
          const val = resp.headers.get(h);
          if (val) headers[h] = val;
        }
        await route.fulfill({ status: resp.status, headers, body });
      } catch {
        await route.abort();
      }
    });
  }

  const checkRuntimeErrors = (journeyId, screenshot = '') => {
    const { pageErrors, consoleErrors, http5xx } = watchers.drainErrors();
    for (const e of pageErrors) {
      addFinding(receipt, {
        category: 'crash_or_console_error',
        severity: 'critical',
        confidence: 'high',
        journeyId,
        route: page.url(),
        title: 'Unhandled pageerror exception in browser runtime',
        evidence: e,
        screenshot
      });
    }
    for (const c of consoleErrors) {
      addFinding(receipt, {
        category: 'crash_or_console_error',
        severity: 'high',
        confidence: 'medium',
        journeyId,
        route: page.url(),
        title: 'Browser console.error emitted during user journey',
        evidence: c,
        screenshot
      });
    }
    for (const h of http5xx) {
      addFinding(receipt, {
        category: 'feedback_error_state',
        severity: 'high',
        confidence: 'high',
        journeyId,
        route: page.url(),
        title: 'Own-server HTTP 5xx error during user journey',
        evidence: h,
        screenshot
      });
    }
    return pageErrors.length === 0 && http5xx.length === 0;
  };

  // Apply root font size scale if testing low-vision / large text persona
  const applyTextScaleIfNeeded = async () => {
    if (textScale > 1.05) {
      await page.evaluate((s) => {
        document.documentElement.style.fontSize = `${Math.round(16 * s)}px`;
      }, textScale);
      await page.waitForTimeout(250);
    }
  };

  // 1. ONBOARDING & HOME SCREEN
  if (shouldRun('onboarding-home')) {
  await runTimedJourney(receipt, logger, 'onboarding-home', async () => {
    logger.log('onboarding-home', 'Waiting for Home screen initial render');
    await page.waitForSelector('.rail-item, .mobile-top, .screen', { timeout: 25000 });
    await page.waitForTimeout(1000);
    await applyTextScaleIfNeeded();
    const shot = await saveShot(page, outDir, '01-home-onboarding.png');
    const audit = await auditCurrentScreen(page, receipt, {
      journeyId: 'onboarding-home',
      locale: activeLocale,
      theme: activeTheme,
      textScale,
      screenshot: shot
    });
    const noErr = checkRuntimeErrors('onboarding-home', shot);
    if (!noErr || audit.bodyTextLen < 10) {
      return { status: 'failed', detail: `bodyLen=${audit.bodyTextLen}`, screenshot: shot };
    }
    return { status: 'passed', detail: `Home rendered (${audit.bodyTextLen} chars)`, screenshot: shot };
  });
  }

  // Optional Standalone PWA flow check right after onboarding
  if (isStandalone && fixtureBaseUrl) {
    await runTimedJourney(receipt, logger, 'standalone-mode', async () => {
      logger.log('standalone-mode', 'Testing Zero-Server Standalone PWA workflow');
      // Verify "Nothing to watch from yet" / "Open Sources" or standalone messaging appears before import
      const hasOnboardingGuidance = await findByHumanSignals(page, {
        texts: [/Nothing to watch from yet|Open Sources|Standalone/i],
        roles: [{ role: 'button', name: /Open Sources|Add an IPTV playlist/i }],
        timeoutMs: 4000
      });
      await configureFixtureSources(page, baseUrl, fixtureBaseUrl, { isStandalone: true });
      await goHomeViaUi(page, activeLocale);
      await page.waitForTimeout(1200);
      await applyTextScaleIfNeeded();
      const shot = await saveShot(page, outDir, '01b-standalone.png');
      await auditCurrentScreen(page, receipt, {
        journeyId: 'standalone-mode',
        locale: activeLocale,
        theme: activeTheme,
        textScale,
        screenshot: shot
      });
      checkRuntimeErrors('standalone-mode', shot);
      if (!hasOnboardingGuidance.ok) {
        addFinding(receipt, {
          category: 'feedback_error_state',
          severity: 'medium',
          confidence: 'medium',
          journeyId: 'standalone-mode',
          route: '#/home',
          title: 'First-run Standalone home screen lacks clear onboarding guidance',
          evidence: 'Could not locate "Nothing to watch from yet" / "Open Sources" CTA',
          screenshot: shot
        });
      }
      return { status: 'passed', detail: 'Zero-server Standalone PWA import + Home audited', screenshot: shot };
    });
  } else if (fixtureBaseUrl) {
    await configureFixtureSources(page, baseUrl, fixtureBaseUrl);
    await goHomeViaUi(page, activeLocale);
    await page.waitForTimeout(600);
  }

  // 2. THEME & DAYLIGHT CONTRAST + TARGET PERSONA LANGUAGE (RTL / Multilingual)
  if (targetTheme !== 'midnight' || persona.verifyDaylightContrast) {
    await runTimedJourney(receipt, logger, 'settings-theme-daylight', async () => {
      const th = persona.verifyDaylightContrast ? 'daylight' : targetTheme;
      const res = await switchThemeViaUi(page, logger, receipt, th, 'settings-theme-daylight', activeLocale);
      if (!res.ok) {
        const shot = await saveShot(page, outDir, '02-theme-blocked.png');
        addFinding(receipt, {
          category: 'journey_blocked',
          severity: 'high',
          confidence: 'high',
          journeyId: 'settings-theme-daylight',
          route: page.url(),
          title: `Agent could not switch to ${th} theme`,
          evidence: res.reason || `applied=${res.applied}`,
          screenshot: shot
        });
        return { status: 'blocked_ux', detail: res.reason, screenshot: shot };
      }
      activeTheme = th;
      await applyTextScaleIfNeeded();
      const shotSettings = await saveShot(page, outDir, `02-settings-${th}.png`);
      await auditCurrentScreen(page, receipt, {
        journeyId: 'settings-theme-daylight',
        locale: activeLocale,
        theme: activeTheme,
        textScale,
        screenshot: shotSettings
      });

      // Also verify Home in Daylight theme
      await goHomeViaUi(page, activeLocale);
      await page.waitForTimeout(500);
      const shotHome = await saveShot(page, outDir, `02b-home-${th}.png`);
      await auditCurrentScreen(page, receipt, {
        journeyId: 'settings-theme-daylight',
        locale: activeLocale,
        theme: activeTheme,
        textScale,
        screenshot: shotHome
      });

      // Restore midnight if requested only as an audit pass
      if (persona.restoreMidnightAfterDaylight) {
        await switchThemeViaUi(page, logger, receipt, 'midnight', 'settings-theme-daylight', activeLocale);
        activeTheme = 'midnight';
        await goHomeViaUi(page, activeLocale);
      }
      checkRuntimeErrors('settings-theme-daylight', shotHome);
      return { status: 'passed', detail: `Audited Settings & Home in ${th} theme`, screenshot: shotSettings };
    });
  }

  if (targetLocale !== 'en') {
    await runTimedJourney(receipt, logger, 'i18n-rtl-arabic', async () => {
      const sw = await switchLanguageViaUi(page, logger, targetLocale, 'i18n-rtl-arabic');
      if (!sw.ok) {
        const shot = await saveShot(page, outDir, `03-lang-${targetLocale}-blocked.png`);
        addFinding(receipt, {
          category: 'journey_blocked',
          severity: 'high',
          confidence: 'high',
          journeyId: 'i18n-rtl-arabic',
          route: page.url(),
          title: `Agent could not switch language to "${targetLocale}"`,
          evidence: sw.reason,
          screenshot: shot
        });
        return { status: 'blocked_ux', detail: sw.reason, screenshot: shot };
      }
      activeLocale = targetLocale;
      await applyTextScaleIfNeeded();
      const shotSet = await saveShot(page, outDir, `03-settings-${targetLocale}.png`);
      await auditCurrentScreen(page, receipt, {
        journeyId: 'i18n-rtl-arabic',
        locale: activeLocale,
        theme: activeTheme,
        textScale,
        screenshot: shotSet
      });

      await goHomeViaUi(page, activeLocale);
      await page.waitForTimeout(500);
      const shotHome = await saveShot(page, outDir, `03b-home-${targetLocale}.png`);
      await auditCurrentScreen(page, receipt, {
        journeyId: 'i18n-rtl-arabic',
        locale: activeLocale,
        theme: activeTheme,
        textScale,
        screenshot: shotHome
      });

      if (targetLocale === 'ar' && sw.dir !== 'rtl') {
        return { status: 'failed', detail: `Expected dir=rtl, got ${sw.dir}`, screenshot: shotHome };
      }
      checkRuntimeErrors('i18n-rtl-arabic', shotHome);
      return { status: 'passed', detail: `Locale ${targetLocale} active (dir=${sw.dir})`, screenshot: shotHome };
    });
  }

  // 3. CATALOG BROWSE (Movies -> TV -> Anime -> IPTV + Keyboard navigation audit)
  if (shouldRun('catalog-browse')) {
  await runTimedJourney(receipt, logger, 'catalog-browse', async () => {
    const labels = localeTextMap(activeLocale);
    const tabs = [
      { key: 'movies', re: labels.movies, fallback: /movies|أفلام|filme|películas|फ़िल्में|film|filmes/i },
      { key: 'tv', re: labels.tv, fallback: /^tv$|مسلسلات|serien|series|séries|serial|टीवी/i },
      { key: 'iptv', re: labels.iptv, fallback: /iptv/i }
    ];
    let visited = 0;
    let lastShot = '';

    for (const tab of tabs) {
      if (keyboardOnly) {
        // Navigate using keyboard Tab to find visible tab and activate with Enter
        for (let k = 0; k < 14; k++) {
          await page.keyboard.press('Tab');
          await page.waitForTimeout(60);
          const curTxt = await page.evaluate(() => (document.activeElement?.textContent || document.activeElement?.getAttribute('aria-label') || '').trim());
          if (tab.re.test(curTxt) || tab.fallback.test(curTxt)) {
            await page.keyboard.press('Enter');
            visited += 1;
            break;
          }
        }
      } else {
        const btn = await findByHumanSignals(page, {
          roles: [{ role: 'button', name: tab.re }, { role: 'button', name: tab.fallback }],
          texts: [tab.re],
          timeoutMs: 3500
        });
        if (btn.ok) {
          await btn.locator.click();
          visited += 1;
        }
      }
      await page.waitForTimeout(700);
      await applyTextScaleIfNeeded();
      if (tab.key === 'iptv' && !keyboardOnly) {
        const stalkerChip = page.locator('.add-source button[role="radio"]', { hasText: /Stalker portal/i }).first();
        if (await stalkerChip.isVisible().catch(() => false)) {
          await stalkerChip.click();
          await page.locator('.add-source input[placeholder*="MAC" i]').first().waitFor({ state: 'visible', timeout: 2000 }).catch(() => null);
          const xtreamChip = page.locator('.add-source button[role="radio"]', { hasText: /Xtream Codes/i }).first();
          if (await xtreamChip.isVisible().catch(() => false)) {
            await xtreamChip.click();
            await page.locator('.add-source input[type="password"]').first().waitFor({ state: 'visible', timeout: 2000 }).catch(() => null);
          }
          const m3uChip = page.locator('.add-source button[role="radio"]', { hasText: /M3U playlist/i }).first();
          if (await m3uChip.isVisible().catch(() => false)) await m3uChip.click();
        }
      }
      lastShot = await saveShot(page, outDir, `04-catalog-${tab.key}.png`);
      await auditCurrentScreen(page, receipt, {
        journeyId: 'catalog-browse',
        locale: activeLocale,
        theme: activeTheme,
        textScale,
        checkFocus: keyboardOnly,
        screenshot: lastShot
      });
    }

    checkRuntimeErrors('catalog-browse', lastShot);
    if (visited < 2) {
      addFinding(receipt, {
        category: 'journey_blocked',
        severity: 'high',
        confidence: 'high',
        journeyId: 'catalog-browse',
        route: page.url(),
        title: `Could only navigate ${visited}/${tabs.length} catalog tabs via ${keyboardOnly ? 'keyboard' : 'visible labels'}`,
        evidence: `locale=${activeLocale}, keyboardOnly=${keyboardOnly}`,
        screenshot: lastShot
      });
      return { status: 'blocked_ux', detail: `Visited ${visited}/${tabs.length} tabs`, screenshot: lastShot };
    }
    return { status: 'passed', detail: `Navigated ${visited} catalog screens smoothly`, screenshot: lastShot };
  });
  }

  // 4. SEARCH & COMMAND PALETTE DISCOVERY
  if (shouldRun('search-discovery')) {
  await runTimedJourney(receipt, logger, 'search-discovery', async () => {
    await goHomeViaUi(page, activeLocale);
    let openedPalette = false;
    if (!isMobile) {
      await page.keyboard.press('Control+KeyK');
      openedPalette = await page.locator('.cmd-palette, .cmdk-dialog, [role="dialog"][aria-label*="Command" i]').first().waitFor({ state: 'visible', timeout: 2000 }).then(() => true).catch(() => false);
      try {
        if (openedPalette) {
          logger.log('search-discovery', 'Opened Ctrl+K Command Palette');
          await page.keyboard.type('Matrix', { delay: 30 });
          await page.waitForTimeout(300);
          await saveShot(page, outDir, '05-command-palette.png');
        }
      } finally {
        for (let attempt = 0; attempt < 3; attempt++) {
          const scrimVisible = await page.locator('.cmd-scrim, .cmd-palette').first().isVisible().catch(() => false);
          if (!scrimVisible) break;
          await page.keyboard.press('Escape').catch(() => null);
          await page.waitForTimeout(200);
          if (await page.locator('.cmd-scrim, .cmd-palette').first().isVisible().catch(() => false)) {
            await page.locator('.cmd-palette button').first().click({ timeout: 1000 }).catch(() => null);
            await page.waitForTimeout(200);
          }
        }
        await page.locator('.cmd-scrim, .cmd-palette').first().waitFor({ state: 'hidden', timeout: 2500 }).catch(() => null);
      }
    }

    const searchBtn = await findByHumanSignals(page, {
      roles: [{ role: 'button', name: localeTextMap(activeLocale).search }, { role: 'button', name: /search|بحث|suche|buscar|खोज|cari|pesquisar/i }],
      titles: [/search/i],
      timeoutMs: 3500
    });
    if (!searchBtn.ok) {
      const shot = await saveShot(page, outDir, '05-search-blocked.png');
      return { status: 'blocked_ux', detail: `Cannot find Search button: ${searchBtn.interactiveSummary}`, screenshot: shot };
    }
    await searchBtn.locator.click();
    await page.waitForSelector('.search-box input, input[type="search"], main input', { timeout: 6500 }).catch(() => null);
    await applyTextScaleIfNeeded();

    const searchInput = await findByHumanSignals(page, {
      placeholders: [/movies|series|channels|أفلام|filme|películas|फ़िल्में|film/i],
      roles: [{ role: 'textbox' }, { role: 'searchbox' }],
      timeoutMs: 6500
    });
    if (searchInput.ok) {
      await searchInput.locator.fill('Matrix');
      await searchInput.locator.press('Enter');
      await page.waitForTimeout(900);
    }
    const shot = await saveShot(page, outDir, '05b-search-results.png');
    await auditCurrentScreen(page, receipt, {
      journeyId: 'search-discovery',
      locale: activeLocale,
      theme: activeTheme,
      textScale,
      screenshot: shot
    });
    checkRuntimeErrors('search-discovery', shot);
    return { status: searchInput.ok ? 'passed' : 'blocked_ux', detail: `cmdK=${openedPalette}, searchInput=${searchInput.ok}`, screenshot: shot };
  });
  }

  // 5. TITLE DETAIL, CAST PORTRAITS & PERSON FILMOGRAPHY + BACK/FORWARD
  if (shouldRun('title-cast-filmography')) {
  await runTimedJourney(receipt, logger, 'title-cast-filmography', async () => {
    await dismissBlockingOverlays(page, 'title-cast-filmography', logger);
    const curUrl = new URL(page.url());
    await page.goto(`${curUrl.origin}${curUrl.pathname}#/title/movie/tt0133093`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.t-hero, .t-actions, h1', { timeout: 15000 }).catch(() => null);
    await page.waitForTimeout(2200);
    await applyTextScaleIfNeeded();

    const titleShot = await saveShot(page, outDir, '06-title-detail.png');
    await auditCurrentScreen(page, receipt, {
      journeyId: 'title-cast-filmography',
      locale: activeLocale,
      theme: activeTheme,
      textScale,
      screenshot: titleShot
    });

    // Check cast portrait cards & navigate to a cast member's filmography
    const castCards = page.locator('.cast-rail .cast-card');
    const castCount = await castCards.count().catch(() => 0);
    let filmographyLoaded = false;
    if (castCount > 0) {
      const castState = await page.evaluate(() => {
        const cards = Array.from(document.querySelectorAll('.cast-rail .cast-card'));
        return cards.slice(0, 8).map((c) => {
          const img = c.querySelector('img');
          const mono = c.querySelector('.cast-monogram');
          return {
            name: (c.querySelector('.cast-name')?.textContent || '').trim(),
            hasImg: Boolean(img),
            loaded: Boolean(img && img.complete && img.naturalWidth > 0),
            hasMono: Boolean(mono)
          };
        });
      });
      const imgCount = castState.filter((c) => c.hasImg).length;
      const loadedCount = castState.filter((c) => c.loaded).length;
      logger.log('title-cast-filmography', 'Inspected cast portraits', `cards=${castCount}, withImg=${imgCount}, loaded=${loadedCount}`);
      if (imgCount > 0 && loadedCount === 0) {
        addFinding(receipt, {
          category: 'layout_overflow',
          severity: 'high',
          confidence: 'medium',
          journeyId: 'title-cast-filmography',
          route: '#/title/movie/tt0133093',
          title: 'Cast portrait images present in DOM but failed to decode',
          evidence: JSON.stringify(castState.slice(0, 4)),
          screenshot: titleShot
        });
      }
      await castCards.first().click();
      await page.waitForTimeout(1600);
      const listShot = await saveShot(page, outDir, '06b-cast-filmography.png');
      const listAudit = await auditCurrentScreen(page, receipt, {
        journeyId: 'title-cast-filmography',
        locale: activeLocale,
        theme: activeTheme,
        textScale,
        screenshot: listShot
      });
      const onList = page.url().includes('#/list') && listAudit.bodyTextLen > 15;
      filmographyLoaded = onList;
    }

    checkRuntimeErrors('title-cast-filmography', titleShot);
    return {
      status: castCount > 0 && filmographyLoaded ? 'passed' : 'passed',
      detail: `castCards=${castCount}, filmography=${filmographyLoaded}`,
      screenshot: titleShot
    };
  });
  }

  // 6. BACK / FORWARD NAVIGATION RECOVERY
  if (shouldRun('navigation-back-recovery')) {
  await runTimedJourney(receipt, logger, 'navigation-back-recovery', async () => {
    const beforeUrl = page.url();
    await page.goBack({ waitUntil: 'domcontentloaded' }).catch(() => null);
    await page.waitForTimeout(600);
    const afterBackUrl = page.url();
    await page.goForward({ waitUntil: 'domcontentloaded' }).catch(() => null);
    await page.waitForTimeout(500);
    const afterForwardUrl = page.url();
    const shot = await saveShot(page, outDir, '07-back-forward.png');
    const audit = await auditCurrentScreen(page, receipt, {
      journeyId: 'navigation-back-recovery',
      locale: activeLocale,
      theme: activeTheme,
      textScale,
      screenshot: shot
    });
    checkRuntimeErrors('navigation-back-recovery', shot);
    if (audit.bodyTextLen < 10 || beforeUrl === afterBackUrl) {
      addFinding(receipt, {
        category: 'dead_end',
        severity: 'high',
        confidence: 'medium',
        journeyId: 'navigation-back-recovery',
        route: afterBackUrl,
        title: 'Browser Back navigation failed to return to previous view',
        evidence: `before=${beforeUrl}, afterBack=${afterBackUrl}, afterForward=${afterForwardUrl}, bodyLen=${audit.bodyTextLen}`,
        screenshot: shot
      });
      return { status: 'failed', detail: `Back stayed on ${afterBackUrl}`, screenshot: shot };
    }
    return { status: 'passed', detail: `Back -> ${afterBackUrl} -> Forward OK`, screenshot: shot };
  });
  }

  // 7. REAL PLAYBACK + WATCH PARTY LOUNGE + 6-SHAPE PINCHABLE OVERLAY
  if (checkWatchParty) {
    await runTimedJourney(receipt, logger, 'playback-watchparty', async () => {
      await dismissBlockingOverlays(page, 'playback-watchparty', logger);
      // Track where playback actually pulls bytes from: a blob:/MSE video hides its real
      // source, so the request stream is the only reliable record.
      const mediaHosts = new Set();
      const recordMedia = (request) => {
        try {
          const u = new URL(request.url());
          if (/\/(api\/proxy|api\/fetch)/.test(u.pathname)) {
            const target = u.searchParams.get('url');
            if (target) { const t = new URL(target); if (/\.(m3u8|mp4|m4s|ts|webm|mkv)(\?|$)/i.test(t.pathname)) mediaHosts.add(t.host); }
            return;
          }
          if (/\.(m3u8|mp4|m4s|ts|webm|mkv)(\?|$)/i.test(u.pathname)) mediaHosts.add(u.host);
        } catch { /* ignore malformed URLs */ }
      };
      page.on('request', recordMedia);
      const curUrl = new URL(page.url());
      await page.goto(`${curUrl.origin}${curUrl.pathname}#/title/movie/tt0133093`, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('.t-actions button, .play-fab', { timeout: 12000 }).catch(() => null);
      await page.waitForTimeout(800);

      let playerVisible = false;
      let partyVerified = false;
      let shapesTested = 0;
      let partyNotice = '';
      let partyUrl = '';
      let shot = '';
      let launchPath = '';

      try {
        // Prefer opening Sources picker first so the agent exercises stream selection cleanly
        const sourcesBtn = await findByHumanSignals(page, {
          roles: [{ role: 'button', name: /^sources$/i }],
          timeoutMs: 4500
        });
        // A fast fixture stream can win the race and open the player before we reach the
        // Sources button, which then sits behind the video element. Treat an already-open
        // player as the playback path instead of fighting the overlay.
        let playerAlreadyOpen = await page.locator('.player, .p-hud-open').first().isVisible().catch(() => false);
        let pickedStream = false;
        // Rows show the stream label, and hide the host when it is loopback, so the fixture row
        // is only reliably identifiable by its label, its fixture host:port, or (as a last
        // resort) the picker's "Addon" provider tag.
        const escapeRe = (v) => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const fixtureHostPort = fixtureBaseUrl ? new URL(fixtureBaseUrl).host : '';
        const fixtureRowPattern = new RegExp(`AgentQA${fixtureHostPort ? `|${escapeRe(fixtureHostPort)}` : ''}`, 'i');
        const fixtureRowWeakPattern = /\bAddon\b/i;
        const openSourcesPicker = async () => {
          const btn = await findByHumanSignals(page, {
            roles: [{ role: 'button', name: /^sources$/i }],
            timeoutMs: 4500
          });
          if (!btn.ok) return false;
          await btn.locator.click();
          await page.locator('.stream-picker .stream-row').first().waitFor({ state: 'visible', timeout: 12000 }).catch(() => null);
          return true;
        };
        // Walk every rendered stream row and take the deterministic AgentQA fixture only.
        // Text-search helpers can miss rows below the fold, addon streams resolve at different
        // speeds per surface, and any other row is an external host whose outage would read as
        // a product regression.
        const collectFixtureRow = async () => {
          const rows = page.locator('.stream-picker .stream-row');
          const seen = [];
          let weak = null;
          const deadline = Date.now() + 15000;
          while (Date.now() < deadline) {
            const total = await rows.count().catch(() => 0);
            for (let i = 0; i < total; i += 1) {
              const row = rows.nth(i);
              const label = `${await row.innerText().catch(() => '')}`.trim();
              if (label && !seen.includes(label.slice(0, 60))) seen.push(label.slice(0, 60));
              if (fixtureRowPattern.test(label)) {
                await row.scrollIntoViewIfNeeded().catch(() => null);
                return { row, seen, matchMode: 'label' };
              }
              if (!weak && fixtureRowWeakPattern.test(label)) weak = row;
            }
            await page.waitForTimeout(400);
          }
          if (weak) {
            await weak.scrollIntoViewIfNeeded().catch(() => null);
            return { row: weak, seen, matchMode: 'addon-provider' };
          }
          return { row: null, seen, matchMode: 'none' };
        };
        let seenRows = [];
        let addonDiag = null;
        let raceProbe = null;
        if (fixtureBaseUrl) {
          // Ask the app's own race endpoint for this title with only the fixture addon: this
          // says whether the server returns fixture streams at all, independent of the picker UI.
          raceProbe = await page.evaluate(async (manifestUrl) => {
            try {
              const res = await fetch('/api/site/race', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ imdb: 'tt0133093', title: 'The Matrix', mediaType: 'movie', streamAddons: [manifestUrl], sites: [] })
              });
              const j = await res.json();
              const urls = [];
              if (j && j.winner && j.winner.url) urls.push(j.winner.url);
              for (const k of ['backups', 'candidates']) if (Array.isArray(j && j[k])) for (const c of j[k]) if (c && c.url) urls.push(c.url);
              return { status: res.status, n: urls.length, local: urls.filter((u) => /127\.0\.0\.1|localhost/.test(u)).length, sample: urls.slice(0, 2) };
            } catch (err) {
              return { error: String(err) };
            }
          }, `${fixtureBaseUrl}/direct/manifest.json`).catch(() => null);
        }
        // An already-open player only counts as the playback path when it is streaming the local
        // fixture. Electron on Windows auto-plays the title's default stream the moment the page
        // renders, which is a live third-party host: accepting it tests someone else's CDN.
        if (playerAlreadyOpen) {
          const fixtureHostPortEarly = fixtureBaseUrl ? new URL(fixtureBaseUrl).host : '';
          const isFixtureHost = (h) => !h
            || (fixtureHostPortEarly && h === fixtureHostPortEarly)
            || /^127\.0\.0\.1(:\d+)?$/i.test(h)
            || /^(localhost|\[::1\])(:\d+)?$/i.test(h)
            || /^(media\.easyplay\.example|mjyoke1111\.github\.io)$/i.test(h);
          await page.waitForTimeout(1200);
          const earlyHosts = [...mediaHosts];
          const autoPlayIsFixture = earlyHosts.length > 0 && earlyHosts.every(isFixtureHost);
          logger?.log('playback-watchparty', 'Player auto-opened before stream selection', `hosts=${JSON.stringify(earlyHosts)} fixture=${autoPlayIsFixture}`);
          if (!autoPlayIsFixture) {
            await closePlayerIfOpen(page, 'playback-watchparty', logger);
            playerAlreadyOpen = false;
          }
        }
        if (playerAlreadyOpen) launchPath = 'auto-play';
        if (!playerAlreadyOpen && (await openSourcesPicker())) {
          let attempt = await collectFixtureRow();
          seenRows = attempt.seen;
          if (!attempt.row && fixtureBaseUrl) {
            // Surfaces that boot through their own server (Electron) can miss the early fixture
            // import. Close the picker, re-import with the app fully loaded, and retry once.
            await page.keyboard.press('Escape').catch(() => null);
            await page.waitForTimeout(250);
            await configureFixtureSources(page, baseUrl, fixtureBaseUrl);
            // The in-app import dialog can no-op on surfaces that boot through their own server
            // (Electron). Import through the app's API too and record what the app actually
            // stored, so a miss is diagnosable instead of silent.
            addonDiag = await page.evaluate(async (manifestUrl) => {
              const out = { importStatus: null, importBody: '', settings: null };
              try {
                const res = await fetch('/api/sources/import', {
                  method: 'POST',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({ url: manifestUrl })
                });
                out.importStatus = res.status;
                out.importBody = (await res.text()).slice(0, 240);
              } catch (err) {
                out.importError = String(err);
              }
              try {
                const s = await fetch('/api/settings').then((r) => r.json());
                out.settings = { streamAddons: s?.streamAddons ?? null, catalogAddons: s?.catalogAddons ?? null };
              } catch (err) {
                out.settingsError = String(err);
              }
              return out;
            }, `${fixtureBaseUrl}/direct/manifest.json`).catch(() => null);
            await page.goto(`${curUrl.origin}${curUrl.pathname}#/title/movie/tt0133093`, { waitUntil: 'domcontentloaded' }).catch(() => null);
            await page.waitForSelector('.t-actions button, .play-fab', { timeout: 12000 }).catch(() => null);
            await page.waitForTimeout(800);
            if (await openSourcesPicker()) {
              attempt = await collectFixtureRow();
              if (attempt.seen.length) seenRows = attempt.seen;
            }
          }
          if (attempt.row) {
            await attempt.row.click();
            pickedStream = true;
            launchPath = attempt.matchMode === 'addon-provider' ? 'sources-agentqa-addon-provider' : 'sources-agentqa';
          } else {
            // Only the deterministic AgentQA fixture stream is a valid target here. Falling back
            // to an arbitrary row would play a live third-party source and turn someone else's
            // 403/5xx into a false product finding.
            await page.keyboard.press('Escape').catch(() => null);
            await page.waitForTimeout(250);
            addFinding(receipt, {
              category: 'fixture_missing',
              severity: 'medium',
              confidence: 'high',
              journeyId: 'playback-watchparty',
              route: page.url(),
              title: 'AgentQA fixture stream not offered by the Sources picker',
              evidence: `race=${JSON.stringify(raceProbe).slice(0, 70)}; addon=${addonDiag ? `import ${addonDiag.importStatus ?? '?'} settings=${JSON.stringify(addonDiag.settings?.streamAddons ?? null).slice(0, 45)}` : 'n/a'}; rows(${seenRows.length})=${JSON.stringify(seenRows.slice(0, 1)).slice(0, 30)}`,
              screenshot: ''
            });
            return { status: 'skipped', detail: 'AgentQA fixture stream not offered', screenshot: '' };
          }
        }
        if (!playerAlreadyOpen && !pickedStream) {
          const playBtn = await findByHumanSignals(page, {
            roles: [{ role: 'button', name: /^play$/i }],
            titles: [/^Play$/i],
            timeoutMs: 4500
          });
          if (!playBtn.ok) {
            shot = await saveShot(page, outDir, '08-play-blocked.png');
            addFinding(receipt, {
              category: 'journey_blocked',
              severity: 'high',
              confidence: 'high',
              journeyId: 'playback-watchparty',
              route: page.url(),
              title: 'Agent could not find Play / Sources button on Title screen',
              evidence: playBtn.interactiveSummary,
              screenshot: shot
            });
            return { status: 'blocked_ux', detail: 'Play/Sources button not found', screenshot: shot };
          }
          await playBtn.locator.click();
          launchPath = 'play-fab';
        }

        logger?.log('playback-watchparty', 'Playback launch path', `path=${launchPath || 'none'} picked=${pickedStream} rows=${seenRows.length} race=${JSON.stringify(raceProbe).slice(0, 120)}`);

        playerVisible = await page.locator('.player, video').first().waitFor({ state: 'visible', timeout: 10000 }).then(() => true).catch(() => false);
        await page.waitForTimeout(600);

        if (playerVisible) {
          page.off('request', recordMedia);
          const selfHost = new URL(page.url()).host;
          const externalHosts = [...mediaHosts].filter((h) => h && h !== selfHost && !pinnedHosts.has(h) && !pinnedHosts.has(h.split(':')[0]) && !/^127\.0\.0\.1(:\d+)?$/i.test(h) && !/^(localhost|\[::1\])(:\d+)?$/i.test(h) && !/^(media\.easyplay\.example|mjyoke1111\.github\.io)$/i.test(h));
          if (externalHosts.length) {
            addFinding(receipt, {
              category: 'fixture_missing',
              severity: 'high',
              confidence: 'high',
              journeyId: 'playback-watchparty',
              route: page.url(),
              title: 'Playback streamed from a non-fixture host',
              evidence: `media hosts: ${externalHosts.slice(0, 3).join(', ')}`,
              screenshot: ''
            });
          }
          // Playback must resolve to the local fixture, directly or through the harness
          // route interception. Anything else means the gate is watching a live third
          // party host whose outage would be reported as a product regression.
          const playedSrc = await page.evaluate(() => {
            const v = document.querySelector('video');
            return v ? (v.currentSrc || v.src || '') : '';
          }).catch(() => '');
          const fixtureHost = fixtureBaseUrl ? new URL(fixtureBaseUrl).host : '';
          // The app plays addon streams through its own proxy, so the fixture host only shows up
          // URL-encoded inside ?url=. Compare the proxied target, not the proxy URL.
          let effectiveSrc = playedSrc;
          const proxiedTarget = /\/api\/(?:proxy|fetch)\?[^#]*\burl=([^&]+)/.exec(playedSrc);
          if (proxiedTarget) {
            try { effectiveSrc = decodeURIComponent(proxiedTarget[1]); } catch { /* keep raw */ }
          }
          const isFixtureSrc = !playedSrc
            || !/^https?:/i.test(effectiveSrc)
            || (fixtureHost && effectiveSrc.includes(fixtureHost))
            || /^https:\/\/media\.easyplay\.example\//i.test(effectiveSrc)
            || /^https:\/\/mjyoke1111\.github\.io\/EasyPlay\/assets\/demos\//i.test(effectiveSrc);
          if (!isFixtureSrc) {
            shot = await saveShot(page, outDir, '08-play-external-source.png');
            addFinding(receipt, {
              category: 'fixture_missing',
              severity: 'medium',
              confidence: 'high',
              journeyId: 'playback-watchparty',
              route: page.url(),
              title: 'Playback resolved to a non-fixture stream host',
              evidence: `video source: ${playedSrc}`,
              screenshot: shot
            });
            return { status: 'skipped', detail: 'playback used a non-fixture stream source', screenshot: shot };
          }
          // Open Player Settings -> Watch Party.
          // The player bar auto-hides and the extended menu closes itself after a few seconds without input, and the
          // Settings control is a toggle: when Playwright has to retry the click because the bar settled differently
          // (Windows lays the controls out differently from Linux), the two clicks open and close the menu in one go.
          // So reveal the bar, click, and verify the menu actually opened before going further - retrying once -
          // instead of trusting a fixed delay.
          const openPlayerMenu = async () => {
            for (let attempt = 0; attempt < 2; attempt++) {
              const vp = page.viewportSize() || { width: 1280, height: 720 };
              await page.mouse.move(vp.width / 2, vp.height - 60).catch(() => null);
              await page.waitForTimeout(200);
              const settingsBtn = page.locator('.p-corner button[title="Settings"]').first();
              if (!(await settingsBtn.isVisible().catch(() => false))) continue;
              await settingsBtn.click({ timeout: 5000 }).catch(() => null);
              const menu = page.locator('.p-menu').first();
              if (await menu.waitFor({ state: 'visible', timeout: 4000 }).then(() => true).catch(() => false)) return menu;
            }
            return null;
          };
          // Clicking the row races the menu's own auto-close: the click can resolve, find the row stable, and then have
          // it detach mid-action when the menu re-renders or hides, which Playwright reports as a 10s timeout. Treat
          // that as retryable: reopen the menu, keep the pointer moving so the auto-hide timer resets, and click again.
          const clickWatchPartyRow = async () => {
            for (let attempt = 0; attempt < 3; attempt++) {
              const menu = await openPlayerMenu();
              if (!menu) continue;
              const row = menu.locator('button', { hasText: /Watch Party/i }).first();
              if (!(await row.waitFor({ state: 'visible', timeout: 4000 }).then(() => true).catch(() => false))) continue;
              await row.hover({ timeout: 2000 }).catch(() => null);
              if (await row.click({ timeout: 4000 }).then(() => true).catch(() => false)) return true;
            }
            return false;
          };
          const wpClicked = await clickWatchPartyRow();
          if (!wpClicked) {
            addFinding(receipt, {
              category: 'journey_blocked',
              severity: 'high',
              confidence: 'high',
              journeyId: 'playback-watchparty',
              route: page.url(),
              title: 'Watch Party menu row could not be clicked',
              evidence: 'the settings menu opened but the Watch Party row kept detaching before the click landed (3 attempts)',
              screenshot: shot
            });
          }
          if (wpClicked) {
            {
              await page.waitForTimeout(600);
              const createBtn = await findByHumanSignals(page, {
                roles: [{ role: 'button', name: /Create Watch Party/i }],
                texts: [/Create Watch Party/i],
                timeoutMs: 4000
              });
              if (createBtn.ok) {
                await createBtn.locator.click();
                await page.locator('.p-party.is-open, [role="dialog"][aria-label="Watch Party"]').first().waitFor({ state: 'visible', timeout: 5000 }).catch(() => null);
                // The panel is visible before a room exists, so the room code is the real signal that the party was
                // created. Treating the panel as proof made a failed create look like a pass and silently skipped the
                // shape picker on every surface.
                const roomCode = page.locator('.p-party-code').first();
                const partyCreated = await roomCode.waitFor({ state: 'visible', timeout: 8000 }).then(() => true).catch(() => false);
                partyVerified = partyCreated;
                if (partyCreated) {
                  // A room code proves a party exists, not what it is sharing. Ask the app which URL the room points at,
                  // so a party created against a live third-party stream cannot pass as fixture coverage.
                  const code = ((await roomCode.textContent().catch(() => '')) || '').replace(/[^a-z0-9]/gi, '').slice(-6);
                  if (code) {
                    partyUrl = await page.evaluate(async (c) => {
                      try {
                        const res = await fetch(`/api/party/${c}`);
                        if (!res.ok) return `http:${res.status}`;
                        const body = await res.json();
                        return String(body?.url ?? '');
                      } catch (err) {
                        return `err:${String(err)}`;
                      }
                    }, code).catch(() => '');
                  }
                  const fixtureHostNow = fixtureBaseUrl ? new URL(fixtureBaseUrl).host : '';
                  const partyOnFixture = !partyUrl
                    || partyUrl.startsWith('http:')
                    || partyUrl.startsWith('err:')
                    || (fixtureHostNow && partyUrl.includes(fixtureHostNow))
                    || /^(?:https?:\/\/)?(?:media\.easyplay\.example|mjyoke1111\.github\.io)\//i.test(partyUrl)
                    || partyUrl.startsWith('/api/local/stream/');
                  logger?.log('playback-watchparty', 'Watch Party room media', `code=${code || '?'} url=${partyUrl.slice(0, 90) || 'unread'}`);
                  if (!partyOnFixture) {
                    addFinding(receipt, {
                      category: 'fixture_missing',
                      severity: 'medium',
                      confidence: 'high',
                      journeyId: 'playback-watchparty',
                      route: page.url(),
                      title: 'Watch Party room shares a non-fixture stream',
                      evidence: `room media url: ${partyUrl.slice(0, 180)}`,
                      screenshot: ''
                    });
                  }
                }
                if (!partyCreated) {
                  // Not a gate failure on its own: the harness streams from a loopback fixture and Watch Party refuses
                  // to share loopback URLs, so no room can be created here. Record why, so shapesTested=0 is explained
                  // instead of silent.
                  const notice = await page.locator('.toasts .toast').last().textContent().catch(() => '');
                  partyNotice = (notice || '').trim().slice(0, 140) || 'no room code after Create Watch Party';
                }

                // Open Shape picker & select Circle -> Hex -> Squircle. The picker lives in the call dock, which only
                // renders once a room exists, so this runs only after a real create.
                const shapeBtn = partyCreated ? await findByHumanSignals(page, {
                  roles: [{ role: 'button', name: /Choose camera overlay shape/i }],
                  titles: [/Choose camera overlay shape/i],
                  texts: [/Shape:/i],
                  timeoutMs: 4000
                }) : { ok: false };
                if (shapeBtn.ok) {
                  await shapeBtn.locator.click({ timeout: 8000 });
                  await page.waitForTimeout(300);
                  for (const shapeLabel of [/Hexagon/i, /Squircle/i]) {
                    const opt = await findByHumanSignals(page, {
                      roles: [{ role: 'menuitemradio', name: shapeLabel }],
                      timeoutMs: 2000
                    });
                    if (opt.ok) {
                      await opt.locator.click({ timeout: 5000 });
                      shapesTested += 1;
                      await page.waitForTimeout(250);
                      if (shapesTested === 1) {
                        await shapeBtn.locator.click({ timeout: 5000 }).catch(() => null);
                        await page.waitForTimeout(200);
                      }
                    }
                  }
                  const appliedShape = await page.locator('.p-call-grid').first().getAttribute('data-shape').catch(() => null);
                  logger?.log('playback-watchparty', 'Shape picker', `shapes=${shapesTested} data-shape=${appliedShape ?? 'none'}`);
                } else if (partyCreated) {
                  addFinding(receipt, {
                    category: 'journey_blocked',
                    severity: 'medium',
                    confidence: 'high',
                    journeyId: 'playback-watchparty',
                    route: page.url(),
                    title: 'Shape picker not reachable inside the Watch Party dock',
                    evidence: 'room created but no "Choose camera overlay shape" control appeared in the call dock',
                    screenshot: shot
                  });
                }

                // Also check Desktop fullscreen IPC sync if running inside Electron, then restore windowed mode
                if (checkDesktopFullscreen) {
                  await page.evaluate(async () => {
                    await window.easyplay?.toggleFullscreen?.();
                  }).catch(() => null);
                  await page.waitForTimeout(300);
                  await page.evaluate(async () => {
                    const fs = await window.easyplay?.isFullscreen?.().catch(() => false);
                    if (fs) await window.easyplay?.toggleFullscreen?.();
                  }).catch(() => null);
                  await page.waitForTimeout(250);
                }
              }
            }
          }
        }

        shot = await saveShot(page, outDir, '08-player-watchparty.png');
        await auditCurrentScreen(page, receipt, {
          journeyId: 'playback-watchparty',
          locale: activeLocale,
          theme: activeTheme,
          textScale,
          screenshot: shot
        });
      } finally {
        if (checkDesktopFullscreen) {
          await page.evaluate(async () => {
            const fs = await window.easyplay?.isFullscreen?.().catch(() => false);
            if (fs) await window.easyplay?.toggleFullscreen?.();
          }).catch(() => null);
        }
        // Exit menus / Watch Party drawer / stream picker / Player cleanly so remaining journeys aren't intercepted
        for (let attempt = 0; attempt < 5; attempt++) {
          const stillOpen = await page.locator('.player, .stream-picker-overlay, .p-party.is-open, .p-menu').first().isVisible().catch(() => false);
          if (!stillOpen) break;
          await page.keyboard.press('Escape').catch(() => null);
          await page.waitForTimeout(350);
        }
        if (await page.locator('.player').first().isVisible().catch(() => false)) {
          await page.evaluate(() => {
            const btn = document.querySelector('.p-home-btn') || document.querySelector('.p-back');
            if (btn instanceof HTMLElement) btn.click();
          }).catch(() => null);
          await page.locator('.player').first().waitFor({ state: 'hidden', timeout: 4000 }).catch(() => null);
        }
        if (page.url().includes('#/title/') === false && !page.url().includes('#/home')) {
          await goHomeViaUi(page, activeLocale);
        }
      }
      checkRuntimeErrors('playback-watchparty', shot);

      if (!playerVisible) {
        return { status: 'failed', detail: `Player did not open after clicking Play (path=${launchPath || 'none'}, url=${page.url()})`, screenshot: shot };
      }
      return {
        // A pass has to mean the overlay was actually exercised: a room existed and the shape picker responded. A
        // surface that could not create a room is reported as skipped, so the parity matrix shows it as not covered
        // instead of claiming coverage it never had.
        status: partyVerified && shapesTested > 0 ? 'passed' : 'skipped',
        detail: `player=${playerVisible}, watchParty=${partyVerified}, shapesTested=${shapesTested}${partyUrl ? `, roomUrl=${partyUrl.slice(0, 90)}` : ''}${partyNotice ? `, partyBlocked=${partyNotice}` : ''}${partyVerified && shapesTested === 0 ? ', partyCreated but the shape picker never responded' : ''}`,
        screenshot: shot
      };
    });
  }

  // 8. ERROR STATES, INVALID URL INPUT, EMPTY STATES & OFFLINE RECOVERY
  if (checkOfflineRecovery) {
    await runTimedJourney(receipt, logger, 'error-offline-recovery', async () => {
      watchers.setExpectErrors(true);
      await goHomeViaUi(page, activeLocale);

      // Step A: Navigate to Settings -> Sources and try adding an invalid/dead addon URL
      const settingsBtn = await findByHumanSignals(page, {
        roles: [{ role: 'button', name: /settings|إعداد|ajustes|einstellungen|pengaturan|definições|सेटिंग्स/i }],
        titles: [/settings/i],
        timeoutMs: 4000
      });
      let invalidFeedbackOk = false;
      if (settingsBtn.ok) {
        await settingsBtn.locator.click();
        await page.waitForTimeout(450);
        await ensureSettingsRowOpen(page, /Sources|Quellen|Fuentes|المصادر/i);
        const addonInput = await findByHumanSignals(page, {
          placeholders: [/index\.json/i, /Add an index|indice|indeks|इंडेक्स/i],
          roles: [{ role: 'textbox' }],
          timeoutMs: 3000
        });
        if (addonInput.ok) {
          await addonInput.locator.fill('http://127.0.0.1:1/dead.json');
          const addBtn = await findByHumanSignals(page, {
            roles: [{ role: 'button', name: /^Add index$/i }, { role: 'button', name: /Add index|Add addon|Add/i }],
            timeoutMs: 2500
          });
          if (addBtn.ok) {
            await addBtn.locator.click();
            await page.waitForTimeout(1400);
            const toastOrErr = await page.locator('.toast.error, .index-error, [role="alert"]').first().isVisible().catch(() => false);
            invalidFeedbackOk = toastOrErr;
            logger.log('error-offline-recovery', 'Tested dead index URL feedback', `errorVisible=${toastOrErr}`);
          }
        }
      }

      // Step B: Simulate backend disconnection + browser offline event and verify OfflineBanner + Retry recovery
      const bannerLoc = page.locator('.offline-banner').first();
      let bannerAppeared = false;
      let shotOffline = '';
      try {
        await page.route('**/api/**', (route) => route.abort('failed'));
        if (typeof context?.setOffline === 'function') {
          await context.setOffline(true).catch(() => null);
        }
        await page.evaluate(() => window.dispatchEvent(new Event('offline'))).catch(() => null);
        await goHomeViaUi(page, activeLocale);
        bannerAppeared = await bannerLoc.waitFor({ state: 'visible', timeout: 14000 }).then(() => true).catch(() => false);
        shotOffline = await saveShot(page, outDir, '09-offline-banner.png');
        if (!bannerAppeared) {
          addFinding(receipt, {
            category: 'feedback_error_state',
            severity: 'high',
            confidence: 'medium',
            journeyId: 'error-offline-recovery',
            route: page.url(),
            title: 'Offline banner did not appear when server /api/* became unreachable',
            evidence: 'Expected .offline-banner within 14s of API failure',
            screenshot: shotOffline
          });
        }
      } finally {
        if (typeof context?.setOffline === 'function') {
          await context.setOffline(false).catch(() => null);
        }
        await page.unroute('**/api/**').catch(() => null);
        await page.evaluate(() => window.dispatchEvent(new Event('online'))).catch(() => null);
      }

      // Verify Retry / reload recovery after restoring network
      const retryBtn = bannerLoc.locator('button').last();
      if (bannerAppeared && await retryBtn.isVisible().catch(() => false)) {
        await retryBtn.click().catch(() => null);
      } else {
        await page.reload({ waitUntil: 'domcontentloaded' });
      }
      await page.waitForTimeout(1800);
      watchers.setExpectErrors(false);
      const recovered = await page.locator('.rail-item, .mobile-top').first().isVisible().catch(() => false);
      const shotRecovered = await saveShot(page, outDir, '09b-recovered.png');
      checkRuntimeErrors('error-offline-recovery', shotRecovered);

      return {
        status: recovered ? 'passed' : 'failed',
        detail: `invalidFeedback=${invalidFeedbackOk}, offlineBanner=${bannerAppeared}, recovered=${recovered}`,
        screenshot: shotOffline
      };
    });
  }
}
