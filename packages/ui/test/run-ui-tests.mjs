#!/usr/bin/env node
/**
 * Zero-dependency test runner for @easyplay/ui.
 * Bundles packages/ui/test/*.test.ts with the already-installed workspace esbuild
 * into a temporary directory and runs them with Node's built-in `node --test`.
 */
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { build } from 'esbuild';

const testDir = dirname(fileURLToPath(import.meta.url));
const uiRoot = resolve(testDir, '..');

const entryPoints = readdirSync(testDir)
  .filter((f) => f.endsWith('.test.ts'))
  .sort()
  .map((f) => join(testDir, f));

if (entryPoints.length === 0) {
  console.error('No *.test.ts files found in', testDir);
  process.exit(1);
}

const outDir = mkdtempSync(join(tmpdir(), 'easyplay-ui-tests-'));

try {
  await build({
    entryPoints,
    outdir: outDir,
    outExtension: { '.js': '.test.cjs' },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node18',
    jsx: 'automatic',
    external: ['node:*'],
    define: {
      'import.meta.env.VITE_BYO_SOURCES': '"0"',
      'import.meta.env.DEV': 'false',
      'import.meta.env.PROD': 'true',
      __TV_CLASSIC__: 'false'
    },
    logLevel: 'silent'
  });

  const bundledFiles = readdirSync(outDir)
    .filter((f) => f.endsWith('.test.cjs'))
    .sort()
    .map((f) => join(outDir, f));

  const res = spawnSync(process.execPath, ['--test', ...bundledFiles], {
    stdio: 'inherit',
    cwd: uiRoot
  });

  if (res.error) {
    console.error('Failed to launch node --test:', res.error);
    process.exit(1);
  }
  process.exit(res.status ?? 1);
} finally {
  rmSync(outDir, { recursive: true, force: true });
}
