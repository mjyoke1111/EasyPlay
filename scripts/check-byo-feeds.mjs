/**
 * Guard the BYO feed shims.
 *
 * BYO builds replace packages/core/src/fallback-feeds.ts with an inline shim that re-declares its
 * exports, in two places: the vite plugin in packages/ui/vite.config.ts and the esbuild plugin in
 * scripts/tv-common.mjs. A new export in fallback-feeds.ts that the shims do not declare fails the
 * BYO TV bundle late, in the last step of CI (that is how v3.12.0 broke on FILM_SERIES_MIRRORS).
 *
 * This compares the three lists and fails fast with the missing names.
 */
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const read = (rel) => readFileSync(resolve(root, rel), 'utf8');

// Value exports only: types are erased before the shim matters.
const exportsOf = (source) => {
  const names = new Set();
  for (const m of source.matchAll(/^export\s+(?:const|let|var|function|class)\s+([A-Za-z_$][\w$]*)/gm)) {
    names.add(m[1]);
  }
  return names;
};

// The declarations a shim block emits, e.g. 'export var FILM_SERIES_MIRRORS = [];'
const declaredIn = (source, startMarker, endMarker) => {
  const start = source.indexOf(startMarker);
  if (start === -1) throw new Error(`shim block not found: ${startMarker}`);
  const end = source.indexOf(endMarker, start);
  const block = end === -1 ? source.slice(start) : source.slice(start, end);
  const names = new Set();
  for (const m of block.matchAll(/export\s+var\s+([A-Za-z_$][\w$]*)/g)) names.add(m[1]);
  return names;
};

const shims = [
  {
    label: 'packages/ui/vite.config.ts (V_BYO_FEEDS)',
    names: declaredIn(read('packages/ui/vite.config.ts'), 'if (id === V_BYO_FEEDS)', '\n      }')
  },
  {
    label: 'scripts/tv-common.mjs (tv-byo-feeds)',
    names: declaredIn(read('scripts/tv-common.mjs'), "namespace: 'tv-byo-feeds'", "loader: 'js'")
  }
];

const wanted = exportsOf(read('packages/core/src/fallback-feeds.ts'));
if (wanted.size === 0) {
  console.error('check-byo-feeds: parsed no exports from packages/core/src/fallback-feeds.ts');
  process.exit(1);
}

let failed = false;
for (const shim of shims) {
  const missing = [...wanted].filter((n) => !shim.names.has(n)).sort();
  const extra = [...shim.names].filter((n) => !wanted.has(n)).sort();
  if (missing.length) {
    failed = true;
    console.error(`check-byo-feeds: ${shim.label} does not declare: ${missing.join(', ')}`);
    console.error('  Add them, or the BYO TV bundle will fail on a missing export.');
  }
  if (extra.length) {
    console.warn(`check-byo-feeds: ${shim.label} declares names fallback-feeds.ts no longer exports: ${extra.join(', ')}`);
  }
}

if (failed) process.exit(1);
console.log(`check-byo-feeds: both shims declare all ${wanted.size} exports of fallback-feeds.ts`);
