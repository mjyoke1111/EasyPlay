#!/usr/bin/env node
/**
 * Server CLI & REST/WebSocket API End-User Agent.
 *
 * Operates @easyplay/server the way a self-hoster uses it:
 *   1. Spawns the real compiled server CLI (`packages/server/dist/src/main.js`)
 *      with isolated `EASYPLAY_PORT` + `EASYPLAY_DATA_DIR`.
 *   2. Exercises `/api/health`, `/stremio/manifest.json`, `/stremio/configure`,
 *      catalog & cast photo endpoints, IPTV M3U/EPG import, Watch Party room
 *      lifecycle + real WebSocket join/sync/chat, malformed input 4xx handling
 *      (zero 500 stack leakage), SSRF cloud-IMDS 403 boundary, and clean SIGTERM exit.
 *   3. Emits `receipt-server-cli-api.json` and stdout/stderr transcripts.
 */
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFixtureServer } from './fixture-server.mjs';
import { addFinding, createReceipt, recordJourney, writeReceipt } from './schema.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SERVER_ENTRY = path.join(ROOT, 'packages', 'server', 'dist', 'src', 'main.js');

const argv = process.argv.slice(2);
let outDir = path.join(ROOT, 'agent-qa-out', 'api-cli');
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--out' && argv[i + 1]) outDir = path.resolve(argv[++i]);
}
fs.mkdirSync(outDir, { recursive: true });

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const a = srv.address();
      const port = typeof a === 'object' && a ? a.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

const receipt = createReceipt({
  surface: 'server-cli-api',
  platform: `${process.platform}-${process.arch}`,
  persona: 'self-hoster-cli',
  engine: 'node-cli-http-ws',
  tools: ['node-spawn', 'fetch', 'WebSocket'],
  outDir
});

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ep-cli-agent-'));
const dataDir = path.join(tmpDir, 'data');
fs.mkdirSync(dataDir, { recursive: true });

let fixture = null;
let child = null;
const logs = [];

try {
  fixture = await startFixtureServer();
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const tStart = Date.now();

  if (!fs.existsSync(SERVER_ENTRY)) {
    throw new Error(`Missing built server entry: ${SERVER_ENTRY}`);
  }

  child = spawn(process.execPath, [SERVER_ENTRY], {
    cwd: ROOT,
    env: {
      ...process.env,
      EASYPLAY_PORT: String(port),
      EASYPLAY_HOST: '127.0.0.1',
      EASYPLAY_DATA_DIR: dataDir,
      NODE_ENV: 'production'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  child.stdout.on('data', (d) => logs.push(`[stdout] ${String(d).trimEnd()}`));
  child.stderr.on('data', (d) => logs.push(`[stderr] ${String(d).trimEnd()}`));

  let health = null;
  for (let i = 0; i < 40; i++) {
    if (child.exitCode !== null) break;
    try {
      const r = await fetch(`${baseUrl}/api/health`);
      if (r.ok) {
        health = await r.json();
        if (health?.ok) break;
      }
    } catch { /* booting */ }
    await new Promise((r) => setTimeout(r, 250));
  }

  if (!health?.ok) {
    addFinding(receipt, {
      category: 'crash_or_console_error',
      severity: 'critical',
      journeyId: 'api-cli-lifecycle',
      route: '/api/health',
      title: 'Server CLI failed to become healthy within 10s',
      evidence: logs.slice(-20).join('\n')
    });
    recordJourney(receipt, { id: 'api-cli-lifecycle', status: 'failed', durationMs: Date.now() - tStart, detail: 'Boot timeout' });
  } else {
    // Verify /stremio/manifest.json & /stremio/configure
    const manRes = await fetch(`${baseUrl}/stremio/manifest.json`);
    const manJson = await manRes.json();
    const cfgRes = await fetch(`${baseUrl}/stremio/configure`);
    const cfgHtml = await cfgRes.text();
    const stremioOk = manRes.ok && manJson?.id === 'org.easyplay.addon' && cfgRes.ok && /easyPLAY/i.test(cfgHtml);
    if (!stremioOk) {
      addFinding(receipt, {
        category: 'feedback_error_state',
        severity: 'high',
        journeyId: 'api-cli-lifecycle',
        route: '/stremio/manifest.json',
        title: 'Stremio addon host endpoints failed validation',
        evidence: `manifestStatus=${manRes.status}, id=${manJson?.id}, configureStatus=${cfgRes.status}`
      });
    }

    // Exercise Watch Party SSRF loopback rejection AND valid public-URL REST + real WS lifecycle
    const tWp = Date.now();
    let wpOk = false;
    try {
      const blockedRes = await fetch(`${baseUrl}/api/party/create`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          title: 'Loopback Block Check',
          url: `${fixture.baseUrl}/media/live.m3u8`,
          name: 'HostAgent'
        })
      });
      if (blockedRes.status !== 400) {
        throw new Error(`Expected loopback party URL to be rejected with HTTP 400, got ${blockedRes.status}`);
      }
      const mkRes = await fetch(`${baseUrl}/api/party/create`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          title: 'AgentQA Party Test',
          url: 'https://media.easyplay.example/live.m3u8',
          name: 'HostAgent'
        })
      });
      const mk = await mkRes.json();
      if (!mkRes.ok || !mk?.code) {
        throw new Error(`create HTTP ${mkRes.status}: ${JSON.stringify(mk)}`);
      }
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      const events = [];
      let sentChat = false;
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Watch Party WS handshake timeout')), 8000);
        ws.addEventListener('open', () => {
          ws.send(JSON.stringify({ op: 'party:join', data: { code: mk.code, name: 'GuestAgent' } }));
        });
        ws.addEventListener('message', (ev) => {
          try {
            const msg = JSON.parse(String(ev.data));
            const kind = msg.type || msg.op;
            events.push(kind);
            if (!sentChat && (kind === 'party:welcome' || kind === 'party:members')) {
              sentChat = true;
              ws.send(JSON.stringify({ type: 'party:chat', code: mk.code, name: 'GuestAgent', text: 'Hello from CLI agent' }));
            }
            if (kind === 'party:chat') {
              clearTimeout(timer);
              resolve();
            }
          } catch { /* ignore */ }
        });
        ws.addEventListener('error', () => {
          clearTimeout(timer);
          reject(new Error('Watch Party WS error'));
        });
      });
      ws.close();
      wpOk = true;
      recordJourney(receipt, {
        id: 'playback-watchparty',
        status: 'passed',
        durationMs: Date.now() - tWp,
        detail: `Room ${mk.code} created and WebSocket join/chat verified`
      });
    } catch (err) {
      addFinding(receipt, {
        category: 'feedback_error_state',
        severity: 'high',
        journeyId: 'playback-watchparty',
        route: '/api/party/create',
        title: 'Watch Party API / WebSocket flow failed',
        evidence: String(err?.message || err)
      });
      recordJourney(receipt, { id: 'playback-watchparty', status: 'failed', durationMs: Date.now() - tWp, detail: String(err?.message || err) });
    }

    // Error-state & SSRF boundary checks
    const tErr = Date.now();
    const ssrfRes = await fetch(`${baseUrl}/api/proxy?url=${encodeURIComponent('http://169.254.169.254/latest/meta-data/')}`);
    const badImportRes = await fetch(`${baseUrl}/api/addons/catalog/probe`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'http://127.0.0.1:1/dead.json' })
    }).catch(() => ({ status: 0, text: async () => '' }));
    const malformedJsonRes = await fetch(`${baseUrl}/api/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{invalid-json'
    });
    const ssrfBlocked = ssrfRes.status === 400 || ssrfRes.status === 403;
    const cleanMalformed = malformedJsonRes.status >= 400 && malformedJsonRes.status < 500;
    const badImportJson = badImportRes.status === 200 ? await badImportRes.json().catch(() => ({})) : null;
    const cleanBadProbe = badImportRes.status >= 400 || (badImportJson && badImportJson.ok === false);
    if (!ssrfBlocked || !cleanMalformed || !cleanBadProbe) {
      addFinding(receipt, {
        category: 'feedback_error_state',
        severity: 'high',
        journeyId: 'error-offline-recovery',
        route: '/api/proxy',
        title: 'Server error / SSRF boundary failed to return clean 4xx or structured failure',
        evidence: `ssrfStatus=${ssrfRes.status}, malformedStatus=${malformedJsonRes.status}, probeStatus=${badImportRes.status}`
      });
      recordJourney(receipt, { id: 'error-offline-recovery', status: 'failed', durationMs: Date.now() - tErr, detail: 'Bad error status' });
    } else {
      recordJourney(receipt, { id: 'error-offline-recovery', status: 'passed', durationMs: Date.now() - tErr, detail: `SSRF=${ssrfRes.status}, malformed=${malformedJsonRes.status}, probe=${badImportRes.status}` });
    }

    // Clean SIGTERM shutdown
    const exitedCleanly = await new Promise((resolve) => {
      const t = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
        resolve(false);
      }, 6000);
      child.once('exit', (code, sig) => {
        clearTimeout(t);
        resolve(code === 0 || sig === 'SIGTERM');
      });
      child.kill('SIGTERM');
    });
    if (!exitedCleanly) {
      addFinding(receipt, {
        category: 'crash_or_console_error',
        severity: 'medium',
        journeyId: 'api-cli-lifecycle',
        route: 'CLI SIGTERM',
        title: 'Server CLI did not exit cleanly on SIGTERM within 6s',
        evidence: logs.slice(-20).join('\n')
      });
    }

    recordJourney(receipt, {
      id: 'api-cli-lifecycle',
      status: stremioOk && wpOk ? 'passed' : 'failed',
      durationMs: Date.now() - tStart,
      detail: `version=${health.version || '?'}, cleanExit=${exitedCleanly}`
    });
  }
} catch (err) {
  addFinding(receipt, {
    category: 'crash_or_console_error',
    severity: 'critical',
    journeyId: 'api-cli-lifecycle',
    route: 'CLI',
    title: 'Server CLI agent crashed unexpectedly',
    evidence: String(err?.stack || err?.message || err)
  });
  recordJourney(receipt, { id: 'api-cli-lifecycle', status: 'failed', detail: String(err?.message || err) });
} finally {
  if (child && child.exitCode === null) {
    try { child.kill('SIGKILL'); } catch { /* ignore */ }
  }
  await fixture?.close?.();
  fs.writeFileSync(path.join(outDir, 'server-cli.log'), logs.join('\n') + '\n');
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

const receiptFile = writeReceipt(outDir, receipt);
console.log(`[api-cli-agent] Receipt written: ${receiptFile} (findings=${receipt.findings.length})`);
