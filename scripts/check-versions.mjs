/**
 * One version, everywhere. A release whose package.json says 1.0.1 while
 * APP_VERSION says 1.0.0 produces installers that disagree with the about screen
 * and the update check — and it is invisible until someone compares them.
 *
 * Run: node scripts/check-versions.mjs        (npm run check:versions)
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(root, p), 'utf8');

const problems = [];
const versions = new Map();

const rootPkg = JSON.parse(read('package.json'));
versions.set('package.json', rootPkg.version);

for (const entry of readdirSync(join(root, 'packages'), { withFileTypes: true })) {
  if (!entry.isDirectory()) continue;
  try {
    const pkg = JSON.parse(read(`packages/${entry.name}/package.json`));
    if (pkg.version) versions.set(`packages/${entry.name}/package.json`, pkg.version);
  } catch {
    /* a package without a manifest is fine */
  }
}

// the version the app reports to itself, the update check and every client
const constTs = read('packages/core/src/const.ts');
const appVersion = /APP_VERSION\s*=\s*'([^']+)'/.exec(constTs)?.[1];
if (!appVersion) problems.push('packages/core/src/const.ts has no APP_VERSION');
else versions.set('const.ts APP_VERSION', appVersion);

// The TV and store manifests carry the version a shop lists and an installer
// reports. They were not checked at all, so a release could ship a Tizen package
// that said 1.0.0 while the app said 1.0.1 — invisible until a store review or a
// user comparing the About screen. Each one is parsed with its own format.
const manifests = [
  {
    where: 'packages/tizen/config.xml',
    // <widget … version="1.0.0">
    read: () => /<widget\b[^>]*\bversion="([^"]+)"/.exec(read('packages/tizen/config.xml'))?.[1]
  },
  {
    where: 'packages/webos/appinfo.json',
    read: () => JSON.parse(read('packages/webos/appinfo.json')).version
  },
  {
    where: 'packages/mobile/twa-manifest.json',
    read: () => JSON.parse(read('packages/mobile/twa-manifest.json')).appVersion
  },
  {
    where: 'packages/mobile/android/app/build.gradle',
    // versionName "1.0.0"
    read: () => /versionName\s+"([^"]+)"/.exec(read('packages/mobile/android/app/build.gradle'))?.[1]
  },
  {
    where: 'packages/mobile/ios/App/App.xcodeproj/project.pbxproj',
    read: () => {
      const matches = [...read('packages/mobile/ios/App/App.xcodeproj/project.pbxproj').matchAll(/MARKETING_VERSION\s*=\s*([^;]+);/g)].map((m) => m[1].trim());
      if (!matches.length) return undefined;
      return matches.every((v) => v === matches[0]) ? matches[0] : matches.join(',');
    }
  }
];
for (const m of manifests) {
  let value;
  try {
    value = m.read();
  } catch {
    problems.push(`${m.where} could not be read`);
    continue;
  }
  if (!value) problems.push(`${m.where} has no version`);
  else versions.set(m.where, value);
}

const wanted = rootPkg.version;
for (const [where, version] of versions) {
  if (version !== wanted) problems.push(`${where} says ${version}, package.json says ${wanted}`);
}

// the update check compares GitHub tags with APP_VERSION, so tag builds must match the tag
const isTagRef = process.env.GITHUB_REF_TYPE === 'tag' || (process.env.GITHUB_REF ?? '').startsWith('refs/tags/');
const tag = isTagRef ? (process.env.GITHUB_REF_NAME ?? '') : '';
if (tag && `v${wanted}` !== tag && wanted !== tag) {
  problems.push(`the tag is ${tag} but the version is ${wanted} (tag v${wanted})`);
}

if (problems.length) {
  console.error('Version mismatch:');
  for (const p of problems) console.error(`  - ${p}`);
  process.exit(1);
}
console.log(`versions agree: ${wanted}`);
