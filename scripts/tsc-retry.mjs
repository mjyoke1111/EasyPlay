/**
 * tsc, but it survives a file lock.
 *
 * This machine runs TeraBox and OneDrive, which grab handles on freshly written
 * files. When a build output is held for a second, tsc dies with TS5033 EBUSY and
 * the whole build fails for no good reason. Retry a few times with a pause, and
 * clear the stale file in between.
 *
 * Usage: node scripts/tsc-retry.mjs -p tsconfig.json   (run from the package dir)
 */
import { spawnSync } from 'node:child_process';
import { rmSync, existsSync } from 'node:fs';

const attempts = Number(process.env.TSC_ATTEMPTS ?? 5);
const pauseMs = Number(process.env.TSC_PAUSE_MS ?? 4000);
const args = process.argv.slice(2);

// tsc lives in the workspace root's node_modules
const tsc = new URL('../node_modules/typescript/bin/tsc', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');

let last = '';
for (let attempt = 1; attempt <= attempts; attempt++) {
  const run = spawnSync(process.execPath, [tsc, ...args], { stdio: 'pipe', encoding: 'utf8' });
  const out = `${run.stdout ?? ''}${run.stderr ?? ''}`;
  if (run.status === 0) {
    if (out.trim()) process.stdout.write(out);
    process.exit(0);
  }
  last = out;
  const locked = /EBUSY|EPERM|resource busy or locked/i.test(out);
  if (!locked || attempt === attempts) break;
  // the lock is on an output file: remove what we can and let tsc write again
  if (existsSync('dist')) {
    try {
      rmSync('dist', { recursive: true, force: true, maxRetries: 3, retryDelay: 500 });
    } catch {
      /* a sync client still holds something; tsc will overwrite what it can */
    }
  }
  console.log(`tsc: output was locked (attempt ${attempt}/${attempts}), retrying…`);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, pauseMs);
}

process.stderr.write(last);
process.exit(1);
