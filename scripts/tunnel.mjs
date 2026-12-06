/**
 * Public HTTPS tunnel for local Easy Play.
 *
 * The one-tap `stremio://` and `nuvio://` install buttons only work over HTTPS:
 * both apps rewrite the deep link to https:// before fetching it. A plain
 * http:// LAN address therefore installs by copy/paste instead of one tap.
 *
 * This starts a free Cloudflare quick tunnel — no account, no card — and prints
 * the https:// URL to open.
 *
 *   npm run tunnel
 *
 * The URL changes every run. For a stable one use a named Cloudflare tunnel
 * (needs a free Cloudflare account + a domain) or host the container instead.
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const isWin = process.platform === 'win32';
const PORT = process.env.PORT || process.env.EASYPLAY_PORT || '8085';
// Use 127.0.0.1 explicitly to avoid IPv6 (::1) vs IPv4 localhost mismatches on Windows/Linux.
const TARGET = `http://127.0.0.1:${PORT}`;

function findCloudflared() {
  if (process.env.CLOUDFLARED_BIN && existsSync(process.env.CLOUDFLARED_BIN)) {
    return process.env.CLOUDFLARED_BIN;
  }
  const binDir = join(process.cwd(), 'node_modules', '.bin');
  const localCandidates = isWin
    ? [join(binDir, 'cloudflared.exe'), join(binDir, 'cloudflared.cmd'), join(binDir, 'cloudflared')]
    : [join(binDir, 'cloudflared')];
  for (const candidate of localCandidates) {
    if (existsSync(candidate)) return candidate;
  }
  if (isWin) {
    const pf = process.env.ProgramFiles || 'C:\\Program Files';
    const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    for (const candidate of [
      join(pf, 'cloudflared', 'cloudflared.exe'),
      join(pf86, 'cloudflared', 'cloudflared.exe')
    ]) {
      if (existsSync(candidate)) return candidate;
    }
    return 'cloudflared.exe';
  }
  return 'cloudflared';
}

function printInstallHelp() {
  console.error('\nInstall cloudflared first:');
  console.error('  Windows: winget install --id Cloudflare.cloudflared');
  console.error('  macOS:   brew install cloudflared');
  console.error('  Linux:   https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/');
  console.error('  Docker:  docker compose up tunnel   (uncomment the tunnel service in docker-compose.yml)');
  console.error('\nOr set CLOUDFLARED_BIN to the full path of your cloudflared executable.');
}

const bin = findCloudflared();
const needsShell = isWin && /\.(cmd|bat)$/i.test(bin);

console.log(`Easy Play tunnel → ${TARGET}`);
console.log('Starting a free Cloudflare quick tunnel (no account needed)...\n');

const child = spawn(bin, ['tunnel', '--no-autoupdate', '--url', TARGET], {
  stdio: ['ignore', 'pipe', 'pipe'],
  shell: needsShell,
  windowsHide: true
});

let printed = false;
let shuttingDown = false;
let tailBuf = '';
const stderrLines = [];

const scan = (chunk, isErr = false) => {
  const text = chunk.toString();
  tailBuf = (tailBuf + text).slice(-1024);
  if (isErr) {
    for (const line of text.split(/\r?\n/)) {
      const t = line.trim();
      if (t) stderrLines.push(t);
    }
    if (stderrLines.length > 20) stderrLines.splice(0, stderrLines.length - 20);
  }
  const m = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i.exec(tailBuf);
  if (m && !printed) {
    printed = true;
    const base = m[0];
    console.log('\n  Public HTTPS URL:\n');
    console.log(`    ${base}`);
    console.log('\n  Install page (open this, then tap Install in Nuvio / Stremio):\n');
    console.log(`    ${base}/stremio/configure`);
    console.log(`\n  Manifest URL:\n\n    ${base}/stremio/manifest.json\n`);
  }
  if (process.env.EASYPLAY_TUNNEL_VERBOSE === '1') process.stdout.write(text);
};

child.stdout.on('data', (c) => scan(c, false));
child.stderr.on('data', (c) => scan(c, true));

child.on('error', (err) => {
  const code = /** @type {NodeJS.ErrnoException} */ (err).code;
  if (code === 'ENOENT') {
    console.error(`cloudflared binary not found (${bin}).`);
  } else {
    console.error(`Could not start cloudflared (${bin}): ${err.message}`);
  }
  printInstallHelp();
  process.exit(1);
});

child.on('exit', (code, signal) => {
  if (shuttingDown) {
    process.exit(0);
  }
  if (code !== 0) {
    console.error(`cloudflared exited unexpectedly (${signal ? `signal ${signal}` : `code ${code}`})`);
    if (!printed && stderrLines.length) {
      console.error('\nLast cloudflared output:');
      for (const line of stderrLines.slice(-8)) console.error(`  ${line}`);
    }
  }
  process.exit(code ?? (signal ? 1 : 0));
});

const shutdown = (sig) => {
  if (shuttingDown) return;
  shuttingDown = true;
  if (child.exitCode === null && !child.killed) {
    try {
      if (isWin && needsShell && child.pid) {
        // When spawned through cmd.exe (.cmd/.bat shim), terminate the entire process tree.
        spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
          stdio: 'ignore',
          windowsHide: true
        });
      } else {
        // Windows does not support POSIX SIGTERM reliably; default kill() terminates cleanly.
        child.kill(isWin ? undefined : sig);
      }
    } catch {
      /* already gone */
    }
    const forceTimer = setTimeout(() => {
      try {
        if (child.exitCode === null) {
          if (isWin && child.pid) {
            spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
              stdio: 'ignore',
              windowsHide: true
            });
          } else {
            child.kill('SIGKILL');
          }
        }
      } catch {
        /* ignore */
      }
      process.exit(0);
    }, 3000);
    forceTimer.unref?.();
    return;
  }
  process.exit(0);
};

for (const sig of isWin ? ['SIGINT', 'SIGTERM'] : ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(sig, () => shutdown(sig));
}
