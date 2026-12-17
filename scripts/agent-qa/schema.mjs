/**
 * Shared structured schema for Autonomous End-User Agent QA receipts, findings,
 * and canonical cross-surface journey IDs.
 *
 * Used by all surface agents (Web/PWA, Desktop Electron, Android Phone/TV,
 * iOS Simulator, LG webOS/Samsung Tizen, Server CLI/API) and the cross-surface
 * triage & parity judge (`judge-and-report.mjs`).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

export const CANONICAL_JOURNEYS = [
  { id: 'onboarding-home', label: 'Onboarding & Home Screen' },
  { id: 'catalog-browse', label: 'Catalog Browse (Movies/TV/Anime/IPTV)' },
  { id: 'search-discovery', label: 'Search & Command Palette Discovery' },
  { id: 'title-cast-filmography', label: 'Title Cast Portraits & Filmography' },
  { id: 'settings-theme-daylight', label: 'Settings & Daylight Contrast Theme' },
  { id: 'i18n-rtl-arabic', label: 'Multilingual & Arabic RTL Layout' },
  { id: 'playback-watchparty', label: 'Playback & Watch Party Overlay Shapes' },
  { id: 'error-offline-recovery', label: 'Error States, Invalid Input & Offline Recovery' },
  { id: 'navigation-back-recovery', label: 'Back / Forward History & Escape Recovery' },
  { id: 'standalone-mode', label: 'Zero-Server Standalone PWA Flow' },
  { id: 'api-cli-lifecycle', label: 'Server CLI, REST/WS API & Shutdown' }
];

/**
 * Create a new structured execution receipt for a surface/persona run.
 * @param {object} meta
 */
export function createReceipt({
  surface,
  platform,
  persona,
  engine = 'playwright',
  runner = process.platform,
  locale = 'en',
  theme = 'midnight',
  viewport = '',
  tools = [],
  outDir = ''
}) {
  return {
    schemaVersion: 1,
    startedAt: new Date().toISOString(),
    finishedAt: '',
    durationMs: 0,
    surface,
    platform,
    persona,
    engine,
    runner,
    locale,
    theme,
    viewport,
    tools,
    outDir,
    journeys: [],
    findings: [],
    metrics: {},
    blockers: []
  };
}

/**
 * Record the outcome of a canonical end-user journey.
 * status: 'passed' | 'failed' | 'blocked_ux' | 'skipped'
 * ('blocked_ux' means the agent could not figure out how to use a UI flow.)
 */
export function recordJourney(receipt, {
  id,
  name,
  status,
  durationMs = 0,
  detail = '',
  screenshot = ''
}) {
  receipt.journeys.push({
    id,
    name: name || (CANONICAL_JOURNEYS.find((j) => j.id === id)?.label ?? id),
    status,
    durationMs: Math.round(durationMs),
    detail: String(detail || ''),
    screenshot: screenshot || ''
  });
}

/**
 * Record a structured UX, accessibility, layout, i18n, or functional finding.
 * confidence: 'high' | 'medium' | 'low'
 * severity: 'critical' | 'high' | 'medium' | 'low'
 * isRealBug: true for reproducible product/UX issues; false for infra noise
 */
export function addFinding(receipt, {
  category,
  severity = 'high',
  confidence = 'high',
  isRealBug = true,
  journeyId = '',
  route = '',
  title,
  evidence = '',
  screenshot = '',
  reproSteps = []
}) {
  const id = `${receipt.surface}-${receipt.persona}-${receipt.findings.length + 1}`;
  // Avoid exact duplicate title + route + journeyId on the same receipt
  const dup = receipt.findings.some(
    (f) => f.title === title && f.route === route && f.journeyId === journeyId && f.category === category
  );
  if (dup) return;
  receipt.findings.push({
    id,
    category,
    severity,
    confidence,
    isRealBug,
    surface: receipt.surface,
    platform: receipt.platform,
    persona: receipt.persona,
    journeyId,
    route,
    title,
    evidence: String(evidence || '').slice(0, 1200),
    screenshot: screenshot || '',
    reproSteps: Array.isArray(reproSteps) ? reproSteps.slice(0, 8) : []
  });
}

/**
 * Finalize timestamps and persist `receipt-<slug>.json`.
 */
export function writeReceipt(outDir, receipt, filename = '') {
  receipt.finishedAt = new Date().toISOString();
  const start = Date.parse(receipt.startedAt);
  const end = Date.parse(receipt.finishedAt);
  if (Number.isFinite(start) && Number.isFinite(end)) {
    receipt.durationMs = Math.max(0, end - start);
  }
  fs.mkdirSync(outDir, { recursive: true });
  const slug = slugify(`${receipt.surface}-${receipt.persona}`);
  const file = path.join(outDir, filename || `receipt-${slug}.json`);
  fs.writeFileSync(file, JSON.stringify(receipt, null, 2));
  return file;
}

export function slugify(str) {
  return String(str || 'unknown')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'item';
}
