/**
 * Dependency hygiene audit:
 * 1. Ensures root package.json carries zero production `dependencies` (dev/packaging tools
 *    such as app-builder-bin must live in their owning workspace's devDependencies so Docker
 *    production installs never pull hundreds of megabytes of desktop tooling).
 * 2. Detects dependencies declared in a workspace but never imported there.
 */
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
  'app-builder-bin',
  '@capacitor/android',
  '@capacitor/cli',
  '@capacitor/core',
  '@capacitor/ios',
  // a workspace link used by electron-builder's resolver, not by code
  '@easyplay/ui'
]);

let hasIssues = false;

// Check root package.json: private monorepo root must not declare runtime dependencies.
const rootManifest = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
const rootDeps = Object.keys(rootManifest.dependencies ?? {});
if (rootDeps.length > 0) {
  hasIssues = true;
  console.log(
    `root (dependencies): ${rootDeps.join(', ')} — move runtime deps to the owning workspace or build tools to its devDependencies`
  );
}

for (const pkg of ['core', 'server', 'ui', 'desktop', 'mobile']) {
  const pkgDir = join(ROOT, 'packages', pkg);
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'));
  } catch {
    continue;
  }
  const deps = Object.keys({ ...(manifest.dependencies ?? {}), ...(manifest.devDependencies ?? {}) }).filter(
    (d) => !TOOLING.has(d)
  );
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
    hasIssues = true;
    console.log(`${pkg}: ${unused.join(', ')}`);
  }
}
if (hasIssues) process.exitCode = 1;
