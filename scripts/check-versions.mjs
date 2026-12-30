/**
 * One version, everywhere. A release whose package.json says 3.2.0 while
 * APP_VERSION, sw.js SHELL, Cargo.toml, or a store manifest disagrees produces
 * installers and caches that drift silently — invisible until someone compares them.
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

// The version the app reports to itself, the update check and every client
const constTs = read('packages/core/src/const.ts');
const appVersion = /APP_VERSION\s*=\s*'([^']+)'/.exec(constTs)?.[1];
if (!appVersion) problems.push('packages/core/src/const.ts has no APP_VERSION');
else versions.set('const.ts APP_VERSION', appVersion);

// Parse [package] version in Cargo.toml without matching dependency version fields
function readCargoPackageVersion(path) {
  const toml = read(path);
  const pkgSection = /\[package\]([\s\S]*?)(?=\n\[|$)/.exec(toml)?.[1] ?? '';
  return /^\s*version\s*=\s*"([^"]+)"/m.exec(pkgSection)?.[1];
}

function readCargoLockPackageVersion(path, pkgName) {
  const lock = read(path);
  const re = new RegExp(`\\[\\[package\\]\\]\\r?\\nname\\s*=\\s*"${pkgName}"\\r?\\nversion\\s*=\\s*"([^"]+)"`);
  return re.exec(lock)?.[1];
}

// Every TV, mobile, PWA, and native manifest carries the version an installer or cache uses.
const manifests = [
  {
    where: 'packages/tizen/config.xml',
    read: () => /<widget\b[^>]*\bversion="([^"]+)"/.exec(read('packages/tizen/config.xml'))?.[1]
  },
  {
    where: 'packages/webos/appinfo.json',
    read: () => JSON.parse(read('packages/webos/appinfo.json')).version
  },
  {
    where: 'packages/ui/public/sw.js SHELL',
    read: () => /const\s+SHELL\s*=\s*['"]easyplay-shell-v([^'"]+)['"]/.exec(read('packages/ui/public/sw.js'))?.[1]
  },
  {
    where: 'packages/server/native/Cargo.toml',
    read: () => readCargoPackageVersion('packages/server/native/Cargo.toml')
  },
  {
    where: 'packages/server/native/Cargo.lock (easyplay-native)',
    read: () => readCargoLockPackageVersion('packages/server/native/Cargo.lock', 'easyplay-native')
  },
  {
    where: 'packages/mobile/twa-manifest.json (appVersion)',
    read: () => JSON.parse(read('packages/mobile/twa-manifest.json')).appVersion
  },
  {
    where: 'packages/mobile/twa-manifest.json (appVersionName)',
    read: () => JSON.parse(read('packages/mobile/twa-manifest.json')).appVersionName
  },
  {
    where: 'packages/mobile/android/app/build.gradle',
    read: () => /versionName\s+"([^"]+)"/.exec(read('packages/mobile/android/app/build.gradle'))?.[1]
  },
  {
    where: 'Dockerfile (ARG VERSION)',
    read: () => /^ARG\s+VERSION=([0-9]+\.[0-9]+\.[0-9]+)/m.exec(read('Dockerfile'))?.[1]
  },
  {
    where: 'README.md (Release badge)',
    // The README now embeds a self-hosted badge image, so fall back to the
    // version rendered inside that SVG when the inline text is gone.
    read: () =>
        /Release-v([0-9]+\.[0-9]+\.[0-9]+)/.exec(read('README.md'))?.[1] ??
        /Release: v([0-9]+\.[0-9]+\.[0-9]+)/.exec(read('docs/badge-release.svg'))?.[1]
  },
  {
    where: 'README.md (Direct Downloads heading)',
    read: () => /## Direct Downloads \(`v([0-9]+\.[0-9]+\.[0-9]+)`\)/.exec(read('README.md'))?.[1]
  },
  {
    where: 'packages/mobile/README.md (TWA version)',
    read: () => /`twa-manifest\.json`\s*\(`appVersionCode:\s*\d+`,\s*`([0-9]+\.[0-9]+\.[0-9]+)`\)/.exec(read('packages/mobile/README.md'))?.[1]
  },
  {
    where: 'packages/mobile/ios/App/App.xcodeproj/project.pbxproj (MARKETING_VERSION)',
    read: () => {
      const matches = [
        ...read('packages/mobile/ios/App/App.xcodeproj/project.pbxproj').matchAll(/MARKETING_VERSION\s*=\s*([^;]+);/g)
      ].map((m) => m[1].trim());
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

// Numeric build numbers must also stay synchronized across Android, iOS, and TWA manifests
let androidCode;
let twaCode;
let iosCodes = [];
try {
  const m = /\bversionCode\s+(\d+)/.exec(read('packages/mobile/android/app/build.gradle'));
  androidCode = m ? Number(m[1]) : undefined;
} catch {
  problems.push('packages/mobile/android/app/build.gradle versionCode could not be read');
}
try {
  const raw = JSON.parse(read('packages/mobile/twa-manifest.json')).appVersionCode;
  twaCode = typeof raw === 'number' ? raw : Number.isFinite(Number(raw)) ? Number(raw) : undefined;
} catch {
  problems.push('packages/mobile/twa-manifest.json appVersionCode could not be read');
}
try {
  iosCodes = [
    ...read('packages/mobile/ios/App/App.xcodeproj/project.pbxproj').matchAll(/CURRENT_PROJECT_VERSION\s*=\s*(\d+);/g)
  ].map((m) => Number(m[1]));
} catch {
  problems.push('packages/mobile/ios/App/App.xcodeproj/project.pbxproj CURRENT_PROJECT_VERSION could not be read');
}

if (!androidCode) problems.push('packages/mobile/android/app/build.gradle has no numeric versionCode');
if (!twaCode) problems.push('packages/mobile/twa-manifest.json has no numeric appVersionCode');
if (!iosCodes.length) {
  problems.push('packages/mobile/ios/App/App.xcodeproj/project.pbxproj has no numeric CURRENT_PROJECT_VERSION');
} else if (!iosCodes.every((c) => c === iosCodes[0])) {
  problems.push(`iOS CURRENT_PROJECT_VERSION values disagree across build configs: ${iosCodes.join(', ')}`);
}

if (androidCode && twaCode && androidCode !== twaCode) {
  problems.push(`twa-manifest.json appVersionCode (${twaCode}) != Android versionCode (${androidCode})`);
}
if (androidCode && iosCodes.length && iosCodes[0] !== androidCode) {
  problems.push(`iOS CURRENT_PROJECT_VERSION (${iosCodes[0]}) != Android versionCode (${androidCode})`);
}
if (twaCode && iosCodes.length && iosCodes[0] !== twaCode) {
  problems.push(`iOS CURRENT_PROJECT_VERSION (${iosCodes[0]}) != twa-manifest.json appVersionCode (${twaCode})`);
}
const mobileReadmeTwaCode = /`twa-manifest\.json`\s*\(`appVersionCode:\s*(\d+)`/.exec(read('packages/mobile/README.md'))?.[1];
if (!mobileReadmeTwaCode || Number(mobileReadmeTwaCode) !== twaCode) {
  problems.push(`packages/mobile/README.md TWA appVersionCode (${mobileReadmeTwaCode ?? 'missing'}) != twa-manifest.json (${twaCode})`);
}

// The update check compares GitHub tags with APP_VERSION, so tag builds must match the tag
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
console.log(`versions agree: ${wanted} (build code ${androidCode})`);
