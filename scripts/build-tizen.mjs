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
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { basename, resolve } from 'node:path';
import { ROOT, ensureTvDist, findCopyleftDeps, stageTvVendors } from './tv-common.mjs';

const isByo = process.argv.includes('--byo') || process.env.EASYPLAY_TV_BYO === '1';
const tizenPkg = resolve(ROOT, 'packages/tizen');
const outDir = resolve(ROOT, isByo ? 'EasyPlay-BYO.tizen' : 'EasyPlay.tizen');
const wgt = resolve(ROOT, isByo ? 'EasyPlay-BYO.wgt' : 'EasyPlay.wgt');
const wgtName = basename(wgt);

const uiDistTv = ensureTvDist({ isByo });

rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

// UI files at package root (content src = index.html); strip APKs, PWA files, and unused icons
const TV_SKIP_FILES = new Set([
  'sw.js',
  'manifest.webmanifest',
  'icon-192.png',
  'icon-256.png',
  'icon-512.png',
  'icon-maskable-512.png',
  'apple-touch-icon.png',
  'icon-130.png',
  'logo.svg',
  'favicon.svg'
]);
cpSync(uiDistTv, outDir, {
  recursive: true,
  filter: (src) => {
    const norm = src.replace(/\\/g, '/');
    if (isByo && /(?:^|\/)brands(?:\/|$)/i.test(norm)) return false;
    const lower = basename(src).toLowerCase();
    return !lower.endsWith('.apk') && !TV_SKIP_FILES.has(lower);
  }
});
await stageTvVendors(outDir, { isByo });

// Inject Samsung TV WebAPIs script so screensaver prevention (webapis.appcommon.setScreenSaver),
// AVPlay, and HDR/UHD info work on Tizen 5.0-8.0 sets while staying non-fatal on browsers/simulators.
const tizenHtmlPath = resolve(outDir, 'index.html');
if (existsSync(tizenHtmlPath)) {
  let html = readFileSync(tizenHtmlPath, 'utf8');
  if (isByo) {
    html = html.replace(/<link\b[^>]*href=["']https?:\/\/(?:raw\.githubusercontent\.com|[^"']*baby-beamup\.club)[^"']*["'][^>]*>\s*/gi, '');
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
      /<shortdescription>[\s\S]*?<\/shortdescription>/i,
      '<shortdescription>Bring-your-own-sources media, Stremio &amp; IPTV player.</shortdescription>'
    )
    .replace(
      /<description>[\s\S]*?<\/description>/i,
      '<description>easyPLAY is a Bring-Your-Own-Sources (BYO) media player for Samsung Smart TVs. Play your own Multi-Debrid cloud, IPTV playlists, direct streams, and Stremio addons, or connect to your easyPLAY server on the local network.</description>'
    );
  writeFileSync(outConfigPath, byoCfg, 'utf8');
}
const icon117 = resolve(ROOT, 'assets', 'icon-117.png');
if (existsSync(icon117)) cpSync(icon117, resolve(outDir, 'icon-117.png'));

// Samsung Tizen requires an exact 10-character alphanumeric package id and public privileges only —
// validate here before zipping so bad manifests fail fast instead of on a TV.
const PUBLIC_TIZEN_PRIVILEGES = new Set([
  'http://tizen.org/privilege/internet',
  'http://tizen.org/privilege/network.get',
  'http://tizen.org/privilege/volume.set',
  'http://tizen.org/privilege/display',
  'http://tizen.org/privilege/tv.inputdevice',
  'http://developer.samsung.com/privilege/productinfo'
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
  // Enforce strict Apps2Samsung BYO separation: zero GPL/LGPL/AGPL direct or transitive
  // runtime dependencies and zero preset domains or non-Tizen EasyPlay references.
  const copyleft = findCopyleftDeps();
  if (copyleft.length > 0) {
    console.error(`BYO build rejected: copyleft runtime dependencies found: ${copyleft.join(', ')}`);
    process.exit(1);
  }
  const byoHtml = existsSync(tizenHtmlPath) ? readFileSync(tizenHtmlPath, 'utf8') : '';
  const jsMatch = /assets\/index-tv-[\w-]+\.js/.exec(byoHtml)?.[0];
  const byoJs = jsMatch && existsSync(resolve(outDir, jsMatch)) ? readFileSync(resolve(outDir, jsMatch), 'utf8') : '';
  const byoStandalone = existsSync(resolve(outDir, 'vendor/standalone.js')) ? readFileSync(resolve(outDir, 'vendor/standalone.js'), 'utf8') : '';
  const byoSurface = `${byoHtml}\n${byoJs}\n${byoStandalone}`;
  const forbiddenByo = [
    ['raw.githubusercontent.com', /raw\.githubusercontent\.com/i],
    ['EasyPlay-Feeds reference', /EasyPlay-Feeds/i],
    ['non-Tizen mjyoke1111/EasyPlay URL', /mjyoke1111\/EasyPlay(?!-Tizen)/i],
    ['AnantPlay reference', /anantplay/i],
    ['FMHY reference', /\bfmhy\b/i],
    ['Matchora / CricHD reference', /\b(?:matchora|crichd)\b/i],
    ['opensubtitles-v3.strem.io default addon', /opensubtitles-v3\.strem\.io/i],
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
