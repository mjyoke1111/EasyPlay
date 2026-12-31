#!/usr/bin/env node
/**
 * Cross-Surface End-User QA Judge, Parity Comparator & PR Report Generator.
 *
 * Recursively collects all `receipt-*.json` and `*-blocker.json` files emitted
 * by cloud agent jobs across Web (Desktop/Phone/Tablet/TV file://), Desktop
 * Electron (Linux/Windows/macOS), Android Phone & Android TV KVM, iOS Simulator,
 * LG webOS & Samsung Tizen KVM, Server CLI/API, and optional Midscene Vision-LLM.
 *
 * Produces:
 *   1. Cross-Surface × Canonical Journey Parity Matrix
 *   2. Synthesized `cross_surface_parity` findings (passes on >=1 surface, fails on >=1)
 *   3. Triaged findings separating high-confidence product/UX bugs from
 *      medium polish warnings and environment/credential blockers
 *   4. Markdown (`triaged-report.md` with PR comment marker) & JSON reports
 *
 * Exits with code 1 if any journey failed/blocked (`blocked_ux`), any cross-surface
 * parity regression occurred, zero receipts were collected, or any high-confidence
 * critical/high product bug was reported.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { CANONICAL_JOURNEYS } from './schema.mjs';

const argv = process.argv.slice(2);
let inDir = 'all-qa-artifacts';
let outDir = 'unified-qa-report';
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--in' && argv[i + 1]) inDir = path.resolve(argv[++i]);
  else if (a === '--out' && argv[i + 1]) outDir = path.resolve(argv[++i]);
}
fs.mkdirSync(outDir, { recursive: true });

function walkFiles(dir, matchFn, acc = []) {
  if (!fs.existsSync(dir)) return acc;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walkFiles(full, matchFn, acc);
    else if (matchFn(ent.name, full)) acc.push(full);
  }
  return acc;
}

const receiptFiles = walkFiles(inDir, (name) => /^receipt-.*\.json$/i.test(name));
const blockerFiles = walkFiles(inDir, (name) => /-blocker\.json$/i.test(name));

const receipts = [];
for (const rf of receiptFiles) {
  try {
    const parsed = JSON.parse(fs.readFileSync(rf, 'utf8'));
    receipts.push({ file: rf, data: parsed });
  } catch (err) {
    console.error(`[judge] Failed to parse receipt ${rf}:`, err.message);
  }
}

const envBlockers = [];
for (const bf of blockerFiles) {
  try {
    envBlockers.push(JSON.parse(fs.readFileSync(bf, 'utf8')));
  } catch { /* ignore */ }
}
for (const { data } of receipts) {
  for (const b of data.blockers || []) {
    envBlockers.push({ tool: `${data.surface}/${data.persona}`, status: 'env_blocker', reason: String(b) });
  }
}

const upstreamFindings = [];
if (process.env.UPSTREAM_RESULTS) {
  try {
    const needsMap = JSON.parse(process.env.UPSTREAM_RESULTS);
    for (const [jobName, info] of Object.entries(needsMap || {})) {
      const res = info?.result;
      if (res === 'failure') {
        upstreamFindings.push({
          id: `upstream-${jobName}`,
          category: 'crash_or_console_error',
          severity: 'critical',
          confidence: 'high',
          isRealBug: true,
          surface: jobName,
          platform: 'GitHub Actions',
          persona: 'workflow-job',
          journeyId: 'global',
          route: '',
          title: `Upstream cloud QA job "${jobName}" failed`,
          evidence: 'Check GitHub Actions job logs'
        });
      } else if (res === 'cancelled') {
        envBlockers.push({
          tool: `github-actions/${jobName}`,
          status: 'runner_cancelled',
          reason: `Upstream cloud QA job "${jobName}" was cancelled before completing (e.g. hosted runner acquisition/capacity timeout)`
        });
      }
    }
  } catch { /* ignore invalid UPSTREAM_RESULTS JSON */ }
}

// Aggregate surface outcomes per canonical journey
const surfaceMap = new Map();
for (const { data } of receipts) {
  const s = data.surface || 'unknown';
  if (!surfaceMap.has(s)) surfaceMap.set(s, { surface: s, personas: [], journeys: new Map(), findings: [] });
  const entry = surfaceMap.get(s);
  entry.personas.push(data.persona);
  for (const j of data.journeys || []) {
    const prev = entry.journeys.get(j.id);
    // Worst status wins per surface: failed > blocked_ux > passed
    const rank = { failed: 3, blocked_ux: 2, passed: 1, skipped: 0 };
    if (!prev || (rank[j.status] ?? 0) > (rank[prev.status] ?? 0)) {
      entry.journeys.set(j.id, j);
    }
  }
  for (const f of data.findings || []) entry.findings.push(f);
}

const allSurfaces = Array.from(surfaceMap.keys()).sort();

// Cross-surface parity detection
const parityFindings = [];
for (const cj of CANONICAL_JOURNEYS) {
  const passingSurfaces = [];
  const failingSurfaces = [];
  for (const s of allSurfaces) {
    const j = surfaceMap.get(s).journeys.get(cj.id);
    if (!j || j.status === 'skipped') continue;
    if (j.status === 'passed') passingSurfaces.push(s);
    else failingSurfaces.push(`${s} (${j.status}: ${j.detail || 'failed'})`);
  }
  if (passingSurfaces.length > 0 && failingSurfaces.length > 0) {
    parityFindings.push({
      id: `parity-${cj.id}`,
      category: 'cross_surface_parity',
      severity: 'high',
      confidence: 'high',
      isRealBug: true,
      surface: 'cross-surface',
      platform: 'All',
      persona: 'parity-judge',
      journeyId: cj.id,
      route: '',
      title: `Cross-surface parity mismatch on "${cj.label}"`,
      evidence: `Passed on [${passingSurfaces.join(', ')}] but failed/blocked on [${failingSurfaces.join('; ')}]`
    });
  }
}

const allFindings = [
  ...receipts.flatMap((r) => r.data.findings || []),
  ...parityFindings,
  ...upstreamFindings
];

const blockingFindings = allFindings.filter(
  (f) => f.isRealBug !== false && (
    f.severity === 'critical' ||
    (f.severity === 'high' && f.confidence === 'high') ||
    f.category === 'journey_blocked' ||
    f.category === 'cross_surface_parity'
  )
);
const warningFindings = allFindings.filter((f) => !blockingFindings.includes(f));

const failedJourneys = [];
for (const { data } of receipts) {
  for (const j of data.journeys || []) {
    if (j.status === 'failed' || j.status === 'blocked_ux') {
      failedJourneys.push({
        surface: data.surface,
        persona: data.persona,
        platform: data.platform,
        ...j
      });
    }
  }
}

// Journeys the harness could not set up are reported, not silently dropped: a row of dashes should say why.
const skippedJourneys = [];
for (const { data } of receipts) {
  for (const j of data.journeys || []) {
    if (j.status !== 'skipped') continue;
    skippedJourneys.push({ surface: data.surface, persona: data.persona, id: j.id, label: j.name || j.id, detail: j.detail || '' });
  }
}

const passed =
  receipts.length > 0 &&
  blockingFindings.length === 0 &&
  failedJourneys.length === 0;

// Render Markdown summary (suitable for both GitHub Step Summary & PR comment)
const icon = (st) => (st === 'passed' ? '✅' : st === 'blocked_ux' ? '🚧' : st === 'failed' ? '❌' : '—');
const md = [];
md.push('<!-- easyplay-agent-qa-report -->');
md.push(`## ${passed ? '✅' : '❌'} Autonomous End-User Agent QA Report`);
md.push('');
md.push(`- **Overall Verdict:** **${passed ? 'PASSED' : 'BLOCKED / FAILED'}**`);
md.push(`- **Surfaces Covered:** ${allSurfaces.length} (${allSurfaces.join(', ') || 'none'})`);
md.push(`- **Receipts Collected:** ${receipts.length} persona runs`);
md.push(`- **Blocking Product / UX Findings:** ${blockingFindings.length} · **Failed/Blocked Journeys:** ${failedJourneys.length} · **Warnings:** ${warningFindings.length}`);
md.push('');

if (allSurfaces.length > 0) {
  md.push('### Cross-Surface Journey Parity Matrix');
  md.push('');
  const header = ['User Journey', ...allSurfaces];
  md.push(`| ${header.join(' | ')} |`);
  md.push(`| :--- | ${allSurfaces.map(() => ':---:').join(' | ')} |`);
  for (const cj of CANONICAL_JOURNEYS) {
    const cells = allSurfaces.map((s) => {
      const j = surfaceMap.get(s).journeys.get(cj.id);
      return j ? icon(j.status) : '·';
    });
    if (cells.every((c) => c === '·')) continue;
    md.push(`| **${cj.label}** | ${cells.join(' | ')} |`);
  }
  md.push('');
  md.push('Legend: ✅ Passed · ❌ Failed · 🚧 UX Blocked (*agent could not figure out how to use it*) · — Not exercised (*the harness could not create the state, so the journey proves nothing*) · · Not targeted on surface');
  md.push('');
}

if (blockingFindings.length > 0) {
  md.push('### ❌ Blocking Product & UX Findings');
  md.push('');
  for (const f of blockingFindings.slice(0, 40)) {
    md.push(`- **[${f.severity.toUpperCase()} · ${f.category}]** \`${f.surface}\` (${f.persona} · \`${f.journeyId || 'global'}\`): **${f.title}**`);
    if (f.evidence) md.push(`  - Evidence: \`${String(f.evidence).replace(/\n/g, ' ').slice(0, 280)}\``);
    if (f.screenshot) md.push(`  - Screenshot: \`${f.screenshot}\``);
  }
  md.push('');
}

if (failedJourneys.length > 0) {
  md.push('### ❌ Failed / Stuck User Journeys');
  md.push('');
  for (const fj of failedJourneys) {
    md.push(`- **${fj.surface}** (\`${fj.persona}\`) -> \`${fj.id}\` (**${fj.status}**): ${fj.detail || 'No detail'}`);
  }
  md.push('');
}

if (skippedJourneys.length > 0) {
  md.push('### — Journeys Not Exercised');
  md.push('');
  for (const sj of skippedJourneys.slice(0, 20)) {
    md.push(`- **${sj.surface}** (\`${sj.persona}\`) -> \`${sj.id}\`: ${sj.detail || 'no detail recorded'}`);
  }
  md.push('');
}

if (warningFindings.length > 0) {
  md.push('### ⚠️ Medium / Low UX & Polish Findings');
  md.push('');
  for (const f of warningFindings.slice(0, 30)) {
    md.push(`- **[${f.severity} · ${f.category}]** \`${f.surface}\` (${f.persona}): ${f.title}${f.evidence ? ` — \`${String(f.evidence).replace(/\n/g, ' ').slice(0, 180)}\`` : ''}`);
  }
  md.push('');
}

if (envBlockers.length > 0) {
  md.push('### ℹ️ Environment / Credential Blockers (Non-Product)');
  md.push('');
  for (const b of envBlockers) {
    md.push(`- **${b.tool || 'runner'}**: ${b.reason}${b.howToEnable ? ` *(Enable: ${b.howToEnable})*` : ''}`);
  }
  md.push('');
}

if (receipts.length === 0) {
  md.push('### ❌ No Receipts Found');
  md.push('Zero surface receipts were produced in this workflow run. Check upstream job failures.');
  md.push('');
}

const reportMd = md.join('\n');
const reportJson = {
  generatedAt: new Date().toISOString(),
  passed,
  surfaces: allSurfaces,
  receiptCount: receipts.length,
  blockingFindings,
  failedJourneys,
  warningFindings,
  envBlockers,
  parityFindings,
  receipts: receipts.map((r) => ({ file: path.basename(r.file), ...r.data }))
};

fs.writeFileSync(path.join(outDir, 'triaged-report.md'), reportMd);
fs.writeFileSync(path.join(outDir, 'triaged-report.json'), JSON.stringify(reportJson, null, 2));

if (process.env.GITHUB_ACTIONS === 'true') {
  const esc = (s) => String(s || '').replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
  const pickDiverse = (arr, limit) => {
    const out = [];
    const seenSurfaces = new Set();
    for (const item of arr) {
      const k = item.surface || '';
      if (!seenSurfaces.has(k)) {
        seenSurfaces.add(k);
        out.push(item);
        if (out.length >= limit) return out;
      }
    }
    for (const item of arr) {
      if (!out.includes(item)) {
        out.push(item);
        if (out.length >= limit) return out;
      }
    }
    return out;
  };
  const fjBrief = pickDiverse(failedJourneys, 12).map((fj) => `${fj.surface}/${fj.persona}:${fj.id}=${fj.status}`).join('; ');
  console.log(
    `::notice title=QA Summary::${esc(
      `passed=${passed} surfaces=${allSurfaces.length} (${allSurfaces.join(',')}) receipts=${receipts.length} blocking=${blockingFindings.length} failedJourneys=${failedJourneys.length} warnings=${warningFindings.length} blockers=${envBlockers.length}` +
      (fjBrief ? ` | failed=[${fjBrief.slice(0, 350)}]` : '')
    )}`
  );
  for (const fj of pickDiverse(failedJourneys, 4)) {
    console.log(`::error title=${esc(`Failed Journey ${fj.surface}/${fj.persona}`)}::${esc(`${fj.id} (${fj.status}): ${fj.detail || 'No detail'}`)}`);
  }
  for (const f of pickDiverse(blockingFindings, 5)) {
    console.log(`::error title=${esc(`Blocking [${f.severity}:${f.category}] ${f.surface}`)}::${esc(`${f.persona}/${f.journeyId || 'global'}: ${f.title} | ${String(f.evidence || '').slice(0, 220)}`)}`);
  }
  for (const b of envBlockers.filter((x) => x.status === 'runner_cancelled').slice(0, 4)) {
    console.log(`::warning title=${esc('Runner Blocker')}::${esc(`${b.tool}: ${b.reason}`)}`);
  }
}

console.log(reportMd);
process.exit(passed ? 0 : 1);
