/**
 * Human-perspective UX, accessibility, layout, contrast, translation/RTL, and
 * console/network auditor shared across Web (Playwright), Desktop Electron, and
 * Android WebView CDP agents.
 *
 * Design principles:
 * - Interact via visible human signals (roles, visible text, aria-label, title,
 *   placeholders) rather than brittle internal CSS selectors; if a user control
 *   cannot be understood/located by visible signals, flag `journey_blocked`.
 * - Keep audits high-precision so real product bugs stand out clearly without
 *   false-positive noise.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { addFinding } from './schema.mjs';

/**
 * Create a step-by-step action log writer persisted as JSON and plain text.
 */
export function createActionLogger(outDir, name = 'agent') {
  fs.mkdirSync(outDir, { recursive: true });
  const entries = [];
  const jsonPath = path.join(outDir, `action-log-${name}.json`);
  const txtPath = path.join(outDir, `action-log-${name}.txt`);

  const log = (step, action, detail = '', screenshot = '', route = '') => {
    const entry = {
      idx: entries.length + 1,
      ts: new Date().toISOString(),
      step,
      action,
      detail: String(detail || ''),
      route: String(route || ''),
      screenshot: screenshot || ''
    };
    entries.push(entry);
    const line = `[${entry.idx}] ${entry.ts} (${step}) ${action}${detail ? ` — ${detail}` : ''}`;
    console.log(`  ${line}`);
  };

  const flush = () => {
    fs.writeFileSync(jsonPath, JSON.stringify(entries, null, 2));
    fs.writeFileSync(
      txtPath,
      entries.map((e) => `[${e.idx}] ${e.ts} [${e.step}] ${e.action} | route=${e.route} | ${e.detail}`).join('\n') + '\n'
    );
  };

  return { log, flush, entries, jsonPath, txtPath };
}

/**
 * Capture screenshot safely, returning file basename when saved.
 */
export async function saveShot(page, outDir, filename) {
  if (!outDir || !page) return '';
  fs.mkdirSync(outDir, { recursive: true });
  const target = path.join(outDir, filename);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await page.screenshot({ path: target, timeout: 10000 });
      return filename;
    } catch {
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  return '';
}

/**
 * Attach pageerror, console.error, and own-origin HTTP 5xx watchers.
 * Supports toggling `setExpectErrors(true)` during intentional offline or invalid-URL tests.
 */
export function attachErrorWatchers(page, { ownOriginPrefix = '' } = {}) {
  let expectErrors = false;
  const pageErrors = [];
  const consoleErrors = [];
  const http5xx = [];
  // Hosts the harness itself refused to serve (see the fixture pin in journeys-runner). A request we aborted is not a
  // product defect, but Electron reports our abort as net::ERR_FAILED rather than net::ERR_ABORTED, so the text filter
  // below cannot catch it on its own. Callers add hosts here as they block them.
  const harnessBlockedHosts = new Set();

  page.on('pageerror', (err) => {
    if (expectErrors) return;
    pageErrors.push(String(err?.stack || err?.message || err));
  });

  page.on('console', (msg) => {
    if (expectErrors) return;
    if (msg.type() !== 'error') return;
    const text = msg.text();
    // Filter expected browser noise when probing intentionally offline external endpoints
    if (/Failed to load resource: the server responded with a status of (404|403)/i.test(text)) return;
    if (/net::ERR_ABORTED|net::ERR_BLOCKED_BY_CLIENT/i.test(text)) return;
    // A resource-load failure only says net::ERR_FAILED; name the resource so a finding is actionable.
    let source = '';
    try { source = msg.location?.()?.url || ''; } catch { /* no location */ }
    if (harnessBlockedHosts.size && /net::ERR_FAILED/i.test(text) && source) {
      try { if (harnessBlockedHosts.has(new URL(source).host)) return; } catch { /* keep it */ }
    }
    consoleErrors.push((source ? `${text} <- ${source}` : text).slice(0, 400));
  });

  page.on('response', (res) => {
    if (expectErrors) return;
    const st = res.status();
    if (st < 500) return;
    const url = res.url();
    if (ownOriginPrefix && !url.startsWith(ownOriginPrefix)) return;
    http5xx.push(`${st} ${url}`);
  });

  return {
    harnessBlockedHosts,
    setExpectErrors(v) {
      expectErrors = Boolean(v);
    },
    drainErrors() {
      const out = {
        pageErrors: pageErrors.splice(0),
        consoleErrors: consoleErrors.splice(0),
        http5xx: http5xx.splice(0)
      };
      return out;
    }
  };
}

/**
 * Locate an interactive control strictly by user-visible signals (ARIA role + name,
 * label, placeholder, title, or visible text) — like a human user scanning the UI.
 */
export async function findByHumanSignals(page, {
  roles = [],
  texts = [],
  titles = [],
  placeholders = [],
  timeoutMs = 5000
} = {}) {
  const perProbe = Math.max(400, Math.floor(timeoutMs / Math.max(1, roles.length + texts.length + titles.length + placeholders.length)));

  for (const r of roles) {
    try {
      const loc = page.getByRole(r.role, { name: r.name, exact: Boolean(r.exact) }).first();
      await loc.waitFor({ state: 'visible', timeout: perProbe });
      return { ok: true, locator: loc, matchedBy: `role:${r.role}(${String(r.name)})` };
    } catch { /* try next */ }
  }
  for (const p of placeholders) {
    try {
      const loc = page.getByPlaceholder(p).first();
      await loc.waitFor({ state: 'visible', timeout: perProbe });
      return { ok: true, locator: loc, matchedBy: `placeholder:${String(p)}` };
    } catch { /* try next */ }
  }
  for (const t of titles) {
    try {
      const loc = page.getByTitle(t).first();
      await loc.waitFor({ state: 'visible', timeout: perProbe });
      return { ok: true, locator: loc, matchedBy: `title:${String(t)}` };
    } catch { /* try next */ }
  }
  for (const txt of texts) {
    try {
      const loc = page.getByText(txt).first();
      await loc.waitFor({ state: 'visible', timeout: perProbe });
      // Hand back the nearest clickable ancestor when there is one. A bare text node is never actionable, and in a
      // single-page app the same words can also appear as static copy somewhere else on the screen (a marketing tile
      // on Home, for instance) - clicking that hangs until Playwright's actionability timeout instead of failing fast.
      const clickable = loc.locator('xpath=ancestor-or-self::*[self::button or self::a or @role="button" or @role="menuitem" or @role="option" or @role="tab"][1]');
      if (await clickable.count().catch(() => 0)) {
        const target = clickable.first();
        if (await target.waitFor({ state: 'visible', timeout: perProbe }).then(() => true).catch(() => false)) {
          return { ok: true, locator: target, matchedBy: `text:${String(txt)}` };
        }
      }
      return { ok: true, locator: loc, matchedBy: `text:${String(txt)}` };
    } catch { /* try next */ }
  }

  // Gather diagnostic snapshot of visible interactive controls to aid triage
  let interactiveSummary = '';
  try {
    interactiveSummary = await page.evaluate(() => {
      const items = [];
      for (const el of document.querySelectorAll('button, a[href], input, [role="button"]')) {
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) continue;
        const label = (el.getAttribute('aria-label') || el.getAttribute('title') || el.textContent || '').trim().replace(/\s+/g, ' ');
        if (label) items.push(`${el.tagName.toLowerCase()}:"${label.slice(0, 48)}"`);
        if (items.length >= 25) break;
      }
      return items.join(', ');
    });
  } catch { /* ignore */ }

  return { ok: false, locator: null, matchedBy: '', interactiveSummary };
}

/**
 * Audit the currently displayed screen from a human end-user perspective and
 * append any high-confidence / medium-confidence findings to `receipt`.
 */
export async function auditCurrentScreen(page, receipt, {
  journeyId = '',
  locale = 'en',
  theme = 'midnight',
  textScale = 1,
  checkFocus = false,
  isTv = false,
  screenshot = ''
} = {}) {
  const result = await page.evaluate(({ locale: loc, theme: th, textScale: scale, checkFocus: chkFocus, isTv: tv }) => {
    const findings = [];
    const route = window.location.hash || window.location.pathname || '/';
    const html = document.documentElement;
    const bodyText = (document.body?.innerText || '').trim();

    // 1. Blank screen or ErrorBoundary crash fallback
    if (bodyText.length < 5) {
      findings.push({
        category: 'dead_end',
        severity: 'critical',
        confidence: 'high',
        title: 'Rendered screen appears blank',
        evidence: `route=${route}, bodyTextLen=${bodyText.length}`
      });
    }
    const errHeading = Array.from(document.querySelectorAll('h1, h2')).find((h) => /something went wrong/i.test(h.textContent || ''));
    if (errHeading) {
      findings.push({
        category: 'crash_or_console_error',
        severity: 'critical',
        confidence: 'high',
        title: 'React ErrorBoundary fallback displayed to user',
        evidence: `route=${route}, text="${(errHeading.parentElement?.innerText || errHeading.textContent || '').trim().slice(0, 200)}"`
      });
    }

    // 2. Horizontal layout overflow & non-scrollable control clipping
    const vw = window.innerWidth;
    const overflowX = Math.max(0, Math.round(html.scrollWidth - vw));
    if (overflowX > 6) {
      findings.push({
        category: 'layout_overflow',
        severity: 'high',
        confidence: 'high',
        title: `Horizontal page overflow (${overflowX}px beyond ${vw}px viewport)`,
        evidence: `route=${route}, scrollWidth=${html.scrollWidth}, innerWidth=${vw}`
      });
    }

    const isInHorizontalScroller = (el) => {
      let cur = el.parentElement;
      while (cur && cur !== document.body) {
        const cs = getComputedStyle(cur);
        if (cs.overflowX === 'auto' || cs.overflowX === 'scroll' || cur.classList.contains('scroll-row') || cur.classList.contains('cast-rail') || cur.classList.contains('hero-track')) {
          return true;
        }
        cur = cur.parentElement;
      }
      return false;
    };

    const clippedControls = [];
    for (const el of document.querySelectorAll('button, a[href], input, select, h1, h2')) {
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      if (r.top >= window.innerHeight || r.bottom <= 0) continue;
      const cs = getComputedStyle(el);
      if (cs.visibility === 'hidden' || cs.display === 'none' || Number(cs.opacity) < 0.1) continue;
      if (isInHorizontalScroller(el)) continue;
      if (r.right > vw + 8 || r.left < -8) {
        const lbl = (el.getAttribute('aria-label') || el.getAttribute('title') || el.textContent || el.className || '').trim().replace(/\s+/g, ' ').slice(0, 40);
        clippedControls.push(`${el.tagName.toLowerCase()}("${lbl}" left=${Math.round(r.left)} right=${Math.round(r.right)} vw=${vw})`);
        if (clippedControls.length >= 4) break;
      }
    }
    if (clippedControls.length > 0) {
      findings.push({
        category: 'layout_overflow',
        severity: 'high',
        confidence: 'high',
        title: 'Visible interactive control clipped outside horizontal viewport bounds',
        evidence: `route=${route}: ${clippedControls.join('; ')}`
      });
    }

    // 3. Broken visible images (focus on non-hidden loaded DOM images, especially localhost/fixture/cast portraits)
    const brokenImgs = [];
    for (const img of document.querySelectorAll('img')) {
      const r = img.getBoundingClientRect();
      if (r.width < 12 || r.height < 12) continue;
      const cs = getComputedStyle(img);
      if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) < 0.1) continue;
      if (img.complete && img.naturalWidth === 0) {
        const src = (img.currentSrc || img.getAttribute('src') || '').slice(0, 120);
        // Only treat same-origin/fixture/data images as high-confidence broken images (external public CDNs may vary offline)
        if (/^(?:https?:\/\/(?:127\.0\.0\.1|localhost)|data:|file:|\/|\.)/i.test(src)) {
          brokenImgs.push(`${img.className || 'img'} src=${src}`);
        }
      }
    }
    if (brokenImgs.length > 0) {
      findings.push({
        category: 'layout_overflow',
        severity: 'high',
        confidence: 'high',
        title: 'Broken visible image asset (naturalWidth === 0)',
        evidence: `route=${route}: ${brokenImgs.slice(0, 4).join('; ')}`
      });
    }

    // 4. Raw leaked translation keys & RTL / localization integrity
    const rawKeyMatch = bodyText.match(/\b(?:nav|set|pl|home|title|common|desc|first|net|iptv|dl|search|browse|player|settings)\.[a-z][A-Za-z]+\b/);
    if (rawKeyMatch) {
      findings.push({
        category: 'i18n_translation',
        severity: 'high',
        confidence: 'high',
        title: `Raw translation key leaked in UI: "${rawKeyMatch[0]}"`,
        evidence: `route=${route}, locale=${loc}`
      });
    }
    if (loc === 'ar') {
      if (html.dir !== 'rtl') {
        findings.push({
          category: 'i18n_translation',
          severity: 'high',
          confidence: 'high',
          title: 'Arabic locale active without dir="rtl" on <html>',
          evidence: `route=${route}, dir="${html.dir}"`
        });
      }
      if (!/[\u0600-\u06FF]/.test(bodyText)) {
        findings.push({
          category: 'i18n_translation',
          severity: 'high',
          confidence: 'high',
          title: 'Arabic locale selected but no Arabic script rendered in visible UI',
          evidence: `route=${route}, sample="${bodyText.slice(0, 120)}"`
        });
      }
    }

    // 5. Contrast check on solid opaque containers (especially Daylight light theme vs dark elements)
    const parseRgba = (s) => {
      const m = /rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([\d.]+))?\s*\)/i.exec(s || '');
      if (!m) return null;
      return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a: m[4] === undefined ? 1 : Number(m[4]) };
    };
    const compositeOver = (fg, bg) => ({
      r: fg.r * fg.a + bg.r * (1 - fg.a),
      g: fg.g * fg.a + bg.g * (1 - fg.a),
      b: fg.b * fg.a + bg.b * (1 - fg.a),
      a: 1
    });
    const relLum = ({ r, g, b }) => {
      const lin = [r, g, b].map((c) => {
        const v = c / 255;
        return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
      });
      return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
    };
    const contrast = (c1, c2) => {
      const l1 = relLum(c1);
      const l2 = relLum(c2);
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    };
    const baseBg = parseRgba(getComputedStyle(document.body).backgroundColor) ||
      (th === 'daylight' ? { r: 245, g: 246, b: 250, a: 1 } : { r: 14, g: 12, b: 19, a: 1 });
    const resolveEffectiveBg = (el) => {
      const layers = [];
      let cur = el;
      while (cur && cur.nodeType === 1) {
        const cs = getComputedStyle(cur);
        // Skip contrast checks when an ancestor uses background imagery or is a video/hero overlay
        if (
          (cs.backgroundImage && cs.backgroundImage !== 'none') ||
          cur.classList.contains('hero') ||
          cur.classList.contains('t-hero') ||
          cur.classList.contains('poster') ||
          cur.classList.contains('resume-card') ||
          cur.classList.contains('player')
        ) {
          return null;
        }
        const col = parseRgba(cs.backgroundColor);
        if (col && col.a > 0.02) layers.unshift(col);
        if (col && col.a >= 0.99) break;
        cur = cur.parentElement;
      }
      let out = baseBg;
      for (const layer of layers) out = compositeOver(layer, out);
      return out;
    };

    const lowContrastItems = [];
    for (const el of document.querySelectorAll('h1, h2, .set-row .sl, .rail-item span, .mobile-nav-label')) {
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0 || r.top < 0 || r.bottom > window.innerHeight) continue;
      const cs = getComputedStyle(el);
      if (cs.visibility === 'hidden' || cs.display === 'none' || Number(cs.opacity) < 0.7) continue;
      const txt = (el.textContent || '').trim();
      if (!txt) continue;
      const fg = parseRgba(cs.color);
      const bg = resolveEffectiveBg(el);
      if (!fg || !bg) continue;
      const ratio = contrast(compositeOver(fg, bg), bg);
      const fsPx = parseFloat(cs.fontSize) || 14;
      const threshold = fsPx >= 18 ? 2.8 : 3.2;
      if (ratio < threshold) {
        lowContrastItems.push(`"${txt.slice(0, 32)}" (${ratio.toFixed(2)}:1 fg=${cs.color} on rgb(${Math.round(bg.r)},${Math.round(bg.g)},${Math.round(bg.b)}))`);
        if (lowContrastItems.length >= 3) break;
      }
    }
    if (lowContrastItems.length > 0) {
      findings.push({
        category: 'visual_contrast_theme',
        severity: 'high',
        confidence: 'high',
        title: `Low text contrast in ${th} theme`,
        evidence: `route=${route}: ${lowContrastItems.join('; ')}`
      });
    }

    // 6. Accessibility: unlabeled visible interactive buttons/links
    const unlabeled = [];
    for (const el of document.querySelectorAll('button, a[href], [role="button"]')) {
      if (el.getAttribute('aria-hidden') === 'true') continue;
      const r = el.getBoundingClientRect();
      if (r.width < 8 || r.height < 8 || r.bottom < 0 || r.top > window.innerHeight) continue;
      const cs = getComputedStyle(el);
      if (cs.visibility === 'hidden' || cs.display === 'none' || Number(cs.opacity) < 0.1) continue;
      const text = (el.textContent || '').trim();
      const aria = (el.getAttribute('aria-label') || '').trim();
      const title = (el.getAttribute('title') || '').trim();
      const imgAlt = (el.querySelector('img[alt]')?.getAttribute('alt') || '').trim();
      if (!text && !aria && !title && !imgAlt) {
        unlabeled.push(`${el.tagName.toLowerCase()}.${String(el.className || '').replace(/\s+/g, '.')}`);
        if (unlabeled.length >= 5) break;
      }
    }
    if (unlabeled.length > 0) {
      findings.push({
        category: 'accessibility',
        severity: 'medium',
        confidence: 'high',
        title: `Visible interactive controls missing accessible name/title (${unlabeled.length})`,
        evidence: `route=${route}: ${unlabeled.join(', ')}`
      });
    }

    // 7. Keyboard / D-Pad active focus ring verification
    if (chkFocus) {
      const ae = document.activeElement;
      if (!ae || ae === document.body || ae === html) {
        findings.push({
          category: 'accessibility',
          severity: 'high',
          confidence: 'medium',
          title: 'Keyboard/D-Pad focus lost to document.body',
          evidence: `route=${route}`
        });
      } else {
        const cs = getComputedStyle(ae);
        const noOutline = cs.outlineStyle === 'none' || cs.outlineWidth === '0px';
        const noShadow = !cs.boxShadow || cs.boxShadow === 'none';
        if (tv && noOutline && noShadow) {
          findings.push({
            category: 'accessibility',
            severity: 'high',
            confidence: 'medium',
            title: 'Focused TV [data-nav] control has no visible focus ring (outline/box-shadow none)',
            evidence: `route=${route}, tag=${ae.tagName}, class="${ae.className}"`
          });
        }
      }
    }

    // 8. Large-text overflow / clipping (when textScale >= 1.5)
    if (scale >= 1.5) {
      const textClip = [];
      for (const el of document.querySelectorAll('button, .rail-item, .chipbtn, .t-listbtn')) {
        const r = el.getBoundingClientRect();
        if (r.width < 20 || r.height < 14 || r.top < 0 || r.bottom > window.innerHeight) continue;
        const cs = getComputedStyle(el);
        if (cs.overflowX === 'hidden' && cs.textOverflow !== 'ellipsis' && el.scrollWidth > el.clientWidth + 24) {
          textClip.push(`"${(el.textContent || '').trim().slice(0, 30)}" (sw=${el.scrollWidth} > cw=${el.clientWidth})`);
          if (textClip.length >= 4) break;
        }
      }
      if (textClip.length > 0) {
        findings.push({
          category: 'layout_overflow',
          severity: 'medium',
          confidence: 'medium',
          title: `Large text (${Math.round(scale * 100)}%) causes text clipping in controls`,
          evidence: `route=${route}: ${textClip.join('; ')}`
        });
      }
    }

    return { route, findings, bodyTextLen: bodyText.length };
  }, { locale, theme, textScale, checkFocus, isTv });

  for (const f of result.findings) {
    addFinding(receipt, {
      ...f,
      journeyId,
      route: result.route,
      screenshot
    });
  }
  return result;
}
