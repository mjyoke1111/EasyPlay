/** One-off audit: dependencies declared in a package but never imported there. */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Dependencies that are never imported on purpose: compilers, type packages and CLIs
 * run from the command line. Everything else must appear in an import (static,
 * dynamic or require) or it is dead weight.
 */
const TOOLING = new Set([
  'typescript',
  '@types/node',
  '@types/express',
  '@types/ws',
  '@types/react',
  '@types/react-dom',
  'electron-builder',
  '@capacitor/android',
  '@capacitor/core',
  '@capacitor/ios',
  // a workspace link used by electron-builder's resolver, not by code
  '@easyplay/ui'
]);

let hasUnused = false;
for (const pkg of ['core', 'server', 'ui', 'desktop', 'mobile']) {
  const pkgDir = join(ROOT, 'packages', pkg);
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'));
  } catch {
    continue;
  }
  const deps = Object.keys({ ...(manifest.dependencies ?? {}), ...(manifest.devDependencies ?? {}) }).filter((d) => !TOOLING.has(d));
  const sources = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir)) {
      if (
        entry === 'node_modules' ||
        entry === 'dist' ||
        entry.startsWith('dist-') ||
        entry === 'android' ||
        entry === 'ios'
      ) {
        continue;
      }
      const full = join(dir, entry);
      const st = statSync(full);
      if (st.isDirectory()) walk(full);
      else if (/\.(ts|tsx|js|cjs|mjs)$/.test(entry)) sources.push(full);
    }
  };
  try {
    walk(pkgDir);
  } catch {
    /* no sources */
  }
  const text = sources.map((f) => readFileSync(f, 'utf8')).join('\n');
  const unused = deps.filter((d) => {
    // static import, require, dynamic import() and side-effect import all count —
    // dashjs, mpegts.js and castv2-client are only ever loaded lazily, and a check
    // that misses that reports three false positives (it did)
    const name = escape(d);
    const re = new RegExp(`(from\\s+['"]|require\\(\\s*['"]|import\\(\\s*['"]|import\\s+['"])${name}(/|['"])`);
    return !re.test(text);
  });
  if (unused.length) {
    hasUnused = true;
    console.log(`${pkg}: ${unused.join(', ')}`);
  }
}
if (hasUnused) process.exitCode = 1;
