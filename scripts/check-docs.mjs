/**
 * Do the commands in the docs still exist? A README that tells a reader to run
 * `npm run dist` and gets "missing script" is worse than no README, and after this many
 * rounds of renames that is exactly the risk.
 *
 * Run: node scripts/check-docs.mjs        (npm run check:docs)
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const root = process.cwd();
const read = (p) => readFileSync(join(root, p), 'utf8');

const rootScripts = new Set(Object.keys(JSON.parse(read('package.json')).scripts ?? {}));
const pkgScripts = new Map();
for (const entry of readdirSync(join(root, 'packages'), { withFileTypes: true })) {
  if (!entry.isDirectory()) continue;
  try {
    const pkg = JSON.parse(read(`packages/${entry.name}/package.json`));
    pkgScripts.set(entry.name, new Set(Object.keys(pkg.scripts ?? {})));
  } catch {
    /* a package without a manifest */
  }
}

const docs = ['README.md', 'CHANGELOG.md', 'AGENTS.md', 'CLAUDE.md', ...readdirSync(join(root, 'docs')).filter((f) => f.endsWith('.md')).map((f) => `docs/${f}`)];

const problems = [];
let checked = 0;
for (const doc of docs) {
  const text = read(doc);
  // npm run <script> [-w <workspace>]
  for (const m of text.matchAll(/npm run ([\w:.-]+)(?:\s+-w\s+@easyplay\/(\w+))?/g)) {
    const [, script, workspace] = m;
    checked += 1;
    const set = workspace ? pkgScripts.get(workspace) : rootScripts;
    if (!set) {
      problems.push(`${doc}: npm run ${script} -w @easyplay/${workspace} — no such package`);
    } else if (!set.has(script)) {
      problems.push(`${doc}: npm run ${script}${workspace ? ` -w @easyplay/${workspace}` : ''} — no such script`);
    }
  }
  // file references in backticks or markdown links that point into the repo
  for (const m of text.matchAll(/\]\(([^)#]+\.(?:md|json|ts|tsx|cjs|mjs|yml))\)/g)) {
    const target = m[1];
    if (/^https?:/.test(target)) continue;
    checked += 1;
    const resolved = join(doc.startsWith('docs/') ? 'docs' : '.', target);
    try {
      readFileSync(join(root, resolved));
    } catch {
      problems.push(`${doc}: link ${target} does not exist`);
    }
  }
}

if (problems.length) {
  console.error(`Documentation references that do not resolve (${problems.length}):`);
  for (const p of problems) console.error(`  - ${p}`);
  process.exit(1);
}
console.log(`${checked} doc references resolve`);
