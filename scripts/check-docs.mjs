/**
 * Do the commands, links, images, and script references in the docs still exist?
 * A README that tells a reader to run `npm run dist` and gets "missing script" or
 * renders a broken image is worse than no README.
 *
 * Run: node scripts/check-docs.mjs        (npm run check:docs)
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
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

const staticDocs = [
  'README.md',
  'CHANGELOG.md',
  'AGENTS.md',
  'CLAUDE.md',
  'CONTRIBUTING.md',
  'SECURITY.md',
  'SUPPORT.md',
  'NOTICE.md',
  'packages/mobile/README.md',
  '.github/PULL_REQUEST_TEMPLATE.md'
];

const docs = [
  ...staticDocs.filter((p) => existsSync(join(root, p))),
  ...readdirSync(join(root, 'docs'))
    .filter((f) => f.endsWith('.md'))
    .map((f) => `docs/${f}`)
];

const problems = [];
let checked = 0;

function checkLocalRef(doc, rawTarget, kind) {
  const cleaned = rawTarget.trim().replace(/^<|>$/g, '').split('#')[0].split('?')[0];
  if (!cleaned) return;
  if (/^(?:https?:|mailto:|data:|stremio:|nuvio:|easyplay:)/i.test(cleaned)) return;
  if (/[*<>{}$]/.test(cleaned)) return;
  checked += 1;
  const resolved = join(dirname(doc), cleaned);
  if (!existsSync(join(root, resolved))) {
    problems.push(`${doc}: ${kind} ${rawTarget} does not exist (resolved: ${resolved})`);
  }
}

for (const doc of docs) {
  const text = read(doc);
  const pkgMatch = /^packages\/([^/]+)\//.exec(doc);
  const localPkgScripts = pkgMatch ? pkgScripts.get(pkgMatch[1]) : null;

  // 1. npm run <script> [-w @easyplay/<workspace>]
  for (const m of text.matchAll(/npm run ([\w:.-]+)(?:\s+-w\s+@easyplay\/(\w+))?/g)) {
    const [, script, workspace] = m;
    checked += 1;
    if (workspace) {
      const set = pkgScripts.get(workspace);
      if (!set) {
        problems.push(`${doc}: npm run ${script} -w @easyplay/${workspace} — no such package`);
      } else if (!set.has(script)) {
        problems.push(`${doc}: npm run ${script} -w @easyplay/${workspace} — no such script`);
      }
    } else if (!rootScripts.has(script) && !(localPkgScripts && localPkgScripts.has(script))) {
      problems.push(`${doc}: npm run ${script} — no such script`);
    }
  }

  // 2. Markdown links [text](target) and images ![alt](target) pointing into the repo
  for (const m of text.matchAll(/(!?)\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
    const isImg = m[1] === '!';
    const target = m[2];
    if (/^(?:https?:|mailto:|data:|#)/i.test(target)) continue;
    // Check images always, and check links to repo files (by extension or known root filenames)
    const bare = target.split('#')[0].split('?')[0];
    if (
      isImg ||
      /\.(?:md|json|ts|tsx|js|cjs|mjs|py|yml|yaml|svg|png|jpe?g|webp|gif|xml|gradle|swift|java|rs|toml)$/i.test(bare) ||
      /(?:^|\/)(?:Dockerfile|LICENSE|docker-compose\.yml)$/i.test(bare)
    ) {
      checkLocalRef(doc, target, isImg ? 'image' : 'link');
    }
  }

  // 2b. Dedicated Markdown image pass so nested badge images [![alt](src)](href) are never skipped
  for (const m of text.matchAll(/!\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
    const target = m[1];
    if (/^(?:https?:|mailto:|data:|#)/i.test(target)) continue;
    checkLocalRef(doc, target, 'image');
  }

  // 3. HTML <img src="..."> tags pointing to local files
  for (const m of text.matchAll(/<img\b[^>]*\bsrc=["']([^"']+)["']/gi)) {
    checkLocalRef(doc, m[1], 'img src');
  }

  // 4. Referenced repo script paths in CLI commands (skip historical CHANGELOG entries)
  if (doc !== 'CHANGELOG.md') {
    for (const m of text.matchAll(/\b(?:node(?:\s+--[\w-]+)*|python3?)\s+([^\n`]+)/g)) {
      const tokens = m[1].trim().split(/\s+/);
      for (const rawTok of tokens) {
        if (rawTok === '&&' || rawTok === '||' || rawTok === '|' || rawTok === ';') break;
        const tok = rawTok.replace(/^['"`]|['"`,;)]$/g, '');
        if (!tok || tok.startsWith('-')) continue;
        if (tok.includes('*') || tok.includes('/dist/')) continue;
        if (/^(?:scripts\/[\w./-]+\.(?:mjs|cjs|js|py)|packages\/desktop\/[\w.-]+\.cjs)$/.test(tok)) {
          checked += 1;
          if (!existsSync(join(root, tok))) {
            problems.push(`${doc}: script ${tok} does not exist`);
          }
        }
      }
    }
  }
}

if (problems.length) {
  console.error(`Documentation references that do not resolve (${problems.length}):`);
  for (const p of problems) console.error(`  - ${p}`);
  process.exit(1);
}
console.log(`${checked} doc references resolve across ${docs.length} docs`);
