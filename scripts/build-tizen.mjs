/**
 * Build the Samsung TV (Tizen) package.
 * Bundles the shared web UI with the Tizen config into an unsigned .wgt
 * (a plain zip). Sign it with your Samsung certificate via the Tizen Studio
 * Certificate Manager, then install with `tizen install -n EasyPlay.wgt`.
 *
 * Usage:
 *   node scripts/build-tizen.mjs        → EasyPlay.wgt + EasyPlay.tizen/
 *   node scripts/build-tizen.mjs --byo  → EasyPlay-BYO.wgt + EasyPlay-BYO.tizen/ (Apps2Samsung BYO mode)
 */
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const isByo = process.argv.includes('--byo') || process.env.EASYPLAY_TV_BYO === '1';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const uiDir = resolve(root, 'packages/ui');
const uiDist = resolve(uiDir, 'dist');
const uiDistTv = resolve(uiDir, isByo ? 'dist-tv-byo' : 'dist-tv');
const tizenPkg = resolve(root, 'packages/tizen');
const outDir = resolve(root, isByo ? 'EasyPlay-BYO.tizen' : 'EasyPlay.tizen');
const wgt = resolve(root, isByo ? 'EasyPlay-BYO.wgt' : 'EasyPlay.wgt');
const wgtName = basename(wgt);

function newestMtime(target) {
  if (!existsSync(target)) return 0;
  const st = statSync(target);
  if (!st.isDirectory()) return st.mtimeMs;
  let max = st.mtimeMs;
  for (const entry of readdirSync(target, { withFileTypes: true })) {
    const t = newestMtime(join(target, entry.name));
    if (t > max) max = t;
  }
  return max;
}

function ensureTvDist() {
  const tvIndex = resolve(uiDistTv, 'index.html');
  const distIndex = resolve(uiDist, 'index.html');
  if (process.env.EASYPLAY_SKIP_UI_BUILD === '1' && existsSync(tvIndex)) return;
  let needsBuild = process.env.FORCE_TV_BUILD === '1' || !existsSync(tvIndex);
  if (!needsBuild) {
    const tvMtime = statSync(tvIndex).mtimeMs;
    const latestInput = Math.max(
      newestMtime(distIndex),
      newestMtime(resolve(uiDir, 'index.html')),
      newestMtime(resolve(uiDir, 'vite.config.ts')),
      newestMtime(resolve(uiDir, 'package.json')),
      newestMtime(resolve(uiDir, 'public')),
      newestMtime(resolve(uiDir, 'src')),
      newestMtime(resolve(root, 'packages/core/src')),
      newestMtime(resolve(root, 'packages/core/dist/esm'))
    );
    if (tvMtime < latestInput) needsBuild = true;
    else {
      const html = readFileSync(tvIndex, 'utf8');
      if (!/assets\/index-tv-[\w-]+\.js/.test(html) || /type\s*=\s*["']?module\b/i.test(html)) {
        needsBuild = true;
      }
    }
  }
  if (!needsBuild) return;
  console.log(
    isByo
      ? 'Building classic non-module BYO TV UI bundle (packages/ui/dist-tv-byo)…'
      : 'Building classic non-module TV UI bundle (packages/ui/dist-tv)…'
  );
  const viteBin = existsSync(resolve(root, 'node_modules/vite/bin/vite.js'))
    ? resolve(root, 'node_modules/vite/bin/vite.js')
    : resolve(uiDir, 'node_modules/vite/bin/vite.js');
  execFileSync(process.execPath, [viteBin, 'build'], {
    cwd: uiDir,
    env: {
      ...process.env,
      EASYPLAY_TV_BUNDLE: '1',
      EASYPLAY_TV_BYO: isByo ? '1' : '0'
    },
    stdio: 'inherit'
  });
}

ensureTvDist();

if (!existsSync(resolve(uiDistTv, 'index.html'))) {
  console.error(`TV UI bundle failed to produce ${uiDistTv}/index.html`);
  process.exit(1);
}

rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

const TV_VENDORS = [
  ['hls.min.js', 'node_modules/hls.js/dist/hls.min.js'],
  ['dash.all.min.js', 'node_modules/dashjs/dist/dash.all.min.js'],
  ['mpegts.js', 'node_modules/mpegts.js/dist/mpegts.js']
];
const ES2018_RE = /\?\.(?!\d)|\?\?|\bcatch\s*\{|\\p\{|\(\?<[=!a-zA-Z_$]/;

async function stageTvVendors(destDir) {
  const vendorDir = resolve(destDir, 'vendor');
  mkdirSync(vendorDir, { recursive: true });
  let esbuild = null;
  for (const [outName, rel] of TV_VENDORS) {
    const srcPath = existsSync(resolve(root, rel)) ? resolve(root, rel) : resolve(uiDir, rel);
    if (!existsSync(srcPath)) {
      console.error(`Missing TV playback vendor: ${rel}`);
      process.exit(1);
    }
    const raw = readFileSync(srcPath, 'utf8').replace(/\r?\n?\/\/# sourceMappingURL=[^\r\n]*\s*$/, '');
    let code = raw;
    let needsDownlevel = ES2018_RE.test(raw);
    if (!needsDownlevel) {
      if (!esbuild) esbuild = await import('esbuild');
      const c63 = esbuild.transformSync(raw, { target: 'chrome63', minify: false, legalComments: 'none' }).code;
      const next = esbuild.transformSync(raw, { target: 'esnext', minify: false, legalComments: 'none' }).code;
      needsDownlevel = c63 !== next;
    }
    if (needsDownlevel) {
      if (!esbuild) esbuild = await import('esbuild');
      code = esbuild.transformSync(raw, { target: 'chrome63', minify: true, legalComments: 'none' }).code;
    }
    writeFileSync(resolve(vendorDir, outName), code, 'utf8');
  }
}

// UI files at package root (content src = index.html); strip APKs, PWA files, and unused icons
const TV_SKIP_FILES = new Set([
  'sw.js',
  'manifest.webmanifest',
  'icon-256.png',
  'icon-512.png',
  'icon-130.png',
  'logo.svg',
  'favicon.svg'
]);
cpSync(uiDistTv, outDir, {
  recursive: true,
  filter: (src) => {
    const lower = basename(src).toLowerCase();
    return !lower.endsWith('.apk') && !TV_SKIP_FILES.has(lower);
  }
});
await stageTvVendors(outDir);

// Inject Samsung TV WebAPIs script so screensaver prevention (webapis.appcommon.setScreenSaver),
// AVPlay, and HDR/UHD info work on Tizen 5.0-8.0 sets while staying non-fatal on browsers/simulators.
const tizenHtmlPath = resolve(outDir, 'index.html');
if (existsSync(tizenHtmlPath)) {
  let html = readFileSync(tizenHtmlPath, 'utf8');
  if (isByo) {
    html = html.replace(/<link\b[^>]*href=["']https?:\/\/raw\.githubusercontent\.com[^"']*["'][^>]*>\s*/gi, '');
  }
  if (!html.includes('webapis/webapis.js')) {
    html = html.replace('</head>', '  <script src="$WEBAPIS/webapis/webapis.js" onerror="void 0"></script>\n</head>');
  }
  writeFileSync(tizenHtmlPath, html, 'utf8');
}

// Tizen config + icon-117.png (the sole icon declared in config.xml).
const outConfigPath = resolve(outDir, 'config.xml');
cpSync(resolve(tizenPkg, 'config.xml'), outConfigPath);
if (isByo) {
  const byoCfg = readFileSync(outConfigPath, 'utf8')
    .replace(
      /<author\b[^>]*>[\s\S]*?<\/author>/i,
      '<author href="https://github.com/mjyoke1111/EasyPlay-Tizen">easyPLAY Tizen</author>'
    )
    .replace(
      /<description>[\s\S]*?<\/description>/i,
      '<description>easyPLAY is a Bring-Your-Own-Sources (BYO) media player for Samsung Smart TVs. Play your own Multi-Debrid cloud, IPTV playlists, direct streams, and Stremio addons, or connect to your easyPLAY server on the local network.</description>'
    );
  writeFileSync(outConfigPath, byoCfg, 'utf8');
}
const icon117 = resolve(root, 'assets', 'icon-117.png');
if (existsSync(icon117)) cpSync(icon117, resolve(outDir, 'icon-117.png'));

// Samsung Tizen requires an exact 10-character alphanumeric package id and public privileges only —
// validate here before zipping so bad manifests fail fast instead of on a TV.
const PUBLIC_TIZEN_PRIVILEGES = new Set([
  'http://tizen.org/privilege/internet',
  'http://tizen.org/privilege/network.get',
  'http://tizen.org/privilege/volume.set',
  'http://tizen.org/privilege/display',
  'http://tizen.org/privilege/tv.inputdevice'
]);
const cfg = readFileSync(outConfigPath, 'utf8');
const appId = /<tizen:application\s+id="([^"]+)"\s+package="([^"]+)"/.exec(cfg);
if (!appId) {
  console.error('config.xml has no <tizen:application id="…" package="…">');
  process.exit(1);
}
const [, appName, pkgName] = appId;
if (!/^[0-9a-zA-Z]{10}$/.test(pkgName)) {
  console.error(`Tizen package name "${pkgName}" must be exactly 10 alphanumeric characters (got ${pkgName.length}).`);
  process.exit(1);
}
if (!appName.startsWith(`${pkgName}.`)) {
  console.error(`Tizen app id "${appName}" must start with the package name "${pkgName}."`);
  process.exit(1);
}
for (const m of cfg.matchAll(/<tizen:privilege\b[^>]*\bname="([^"]+)"/g)) {
  if (!PUBLIC_TIZEN_PRIVILEGES.has(m[1])) {
    console.error(`Restricted/non-public Tizen privilege is forbidden: ${m[1]}`);
    process.exit(1);
  }
}

if (isByo) {
  // Enforce strict Apps2Samsung BYO separation: zero GPL/LGPL/AGPL runtime deps and zero preset domains.
  const uiPkg = JSON.parse(readFileSync(resolve(uiDir, 'package.json'), 'utf8'));
  for (const dep of Object.keys(uiPkg.dependencies ?? {})) {
    if (dep.startsWith('@easyplay/')) continue;
    const depPkgPath = existsSync(resolve(root, 'node_modules', dep, 'package.json'))
      ? resolve(root, 'node_modules', dep, 'package.json')
      : resolve(uiDir, 'node_modules', dep, 'package.json');
    if (existsSync(depPkgPath)) {
      const lic = String(JSON.parse(readFileSync(depPkgPath, 'utf8')).license ?? '');
      if (/\b(?:A?L?GPL)\b/i.test(lic)) {
        console.error(`BYO build rejected: runtime dependency "${dep}" has copyleft license "${lic}".`);
        process.exit(1);
      }
    }
  }
  const byoHtml = existsSync(tizenHtmlPath) ? readFileSync(tizenHtmlPath, 'utf8') : '';
  const jsMatch = /assets\/index-tv-[\w-]+\.js/.exec(byoHtml)?.[0];
  const byoJs = jsMatch && existsSync(resolve(outDir, jsMatch)) ? readFileSync(resolve(outDir, jsMatch), 'utf8') : '';
  const byoSurface = `${byoHtml}\n${byoJs}`;
  const forbiddenByo = [
    ['raw.githubusercontent.com', /raw\.githubusercontent\.com/i],
    ['non-Tizen mjyoke1111/EasyPlay URL', /mjyoke1111\/EasyPlay(?!-Tizen)/i],
    ['preset streaming domain', /cinejoy\.pk|rivestream\.app|vidplay\.to/i]
  ];
  for (const [label, re] of forbiddenByo) {
    if (re.test(byoSurface) || re.test(cfg)) {
      console.error(`BYO build rejected: found forbidden ${label} in staged package.`);
      process.exit(1);
    }
  }
}

// .wgt = zip with POSIX '/' entry separators. On Windows, use .NET ZipFile directly
// (Compress-Archive rejects .wgt and writes '\' backslashes that break Tizen WRT).
// Freshly copied files can be locked by antivirus scans — retry once after a pause.
rmSync(wgt, { force: true });
for (let attempt = 1; attempt <= 2; attempt++) {
  try {
    if (process.platform === 'win32') {
      const psScript = [
        'Add-Type -AssemblyName System.IO.Compression, System.IO.Compression.FileSystem',
        '$src = [System.IO.Path]::GetFullPath($env:EP_ZIP_SRC)',
        '$dst = [System.IO.Path]::GetFullPath($env:EP_ZIP_DST)',
        'if (Test-Path $dst) { Remove-Item -Force $dst }',
        '$zip = [System.IO.Compression.ZipFile]::Open($dst, [System.IO.Compression.ZipArchiveMode]::Create)',
        'try {',
        '  Get-ChildItem -LiteralPath $src -Recurse -File | ForEach-Object {',
        '    $rel = $_.FullName.Substring($src.Length).TrimStart("\\", "/").Replace("\\", "/")',
        '    [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, $_.FullName, $rel, [System.IO.Compression.CompressionLevel]::Optimal) | Out-Null',
        '  }',
        '} finally { $zip.Dispose() }'
      ].join('; ');
      execFileSync('powershell', ['-NoProfile', '-Command', psScript], {
        env: { ...process.env, EP_ZIP_SRC: outDir, EP_ZIP_DST: wgt },
        stdio: 'inherit'
      });
    } else {
      try {
        execFileSync('zip', ['-r', wgt, '.'], { cwd: outDir, stdio: 'inherit' });
      } catch (zipErr) {
        if (zipErr && zipErr.code === 'ENOENT') {
          const pyZip = [
            'import os, sys, zipfile',
            'src, dst = sys.argv[1], sys.argv[2]',
            'with zipfile.ZipFile(dst, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as zf:',
            '    for root_dir, _, files in os.walk(src):',
            '        for fn in sorted(files):',
            '            full = os.path.join(root_dir, fn)',
            '            rel = os.path.relpath(full, src).replace(os.sep, "/")',
            '            zf.write(full, rel)'
          ].join('\n');
          execFileSync('python3', ['-c', pyZip, outDir, wgt], { stdio: 'inherit' });
        } else {
          throw zipErr;
        }
      }
    }
    console.log(`\nBuilt ${wgt}\nNext: sign with Tizen Studio Certificate Manager, then: tizen install -n ${wgtName} -t <tv-name>`);
    break;
  } catch (err) {
    if (attempt === 1) {
      console.log('Zip raced an antivirus scan — waiting 6 s and retrying…');
      await new Promise((r) => setTimeout(r, 6000));
      try {
        rmSync(wgt, { force: true });
      } catch { /* keep going */ }
    } else {
      console.error('Zip step failed:', err.message);
      process.exit(1);
    }
  }
}
