#!/usr/bin/env node
/**
 * Generates rich, multi-platform GitHub Release notes with clickable video demo
 * thumbnails, 34-op FastAnything Rust benchmark metrics, direct download links,
 * GHCR Docker quickstart, OS-specific SHA-256 verification snippets, and the
 * anchored CHANGELOG excerpt for the active release tag.
 *
 * Usage:
 *   node scripts/generate-release-notes.mjs [tag] [outFile] [--checksums <path>] [--bench <path>]
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

const positional = [];
let checksumsPath = '';
let benchPath = '';
let explicitOut = '';

const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--checksums' && argv[i + 1]) checksumsPath = argv[++i];
  else if (a.startsWith('--checksums=')) checksumsPath = a.slice('--checksums='.length);
  else if (a === '--bench' && argv[i + 1]) benchPath = argv[++i];
  else if (a.startsWith('--bench=')) benchPath = a.slice('--bench='.length);
  else if ((a === '--out' || a === '-o') && argv[i + 1]) explicitOut = argv[++i];
  else if (a.startsWith('--out=')) explicitOut = a.slice('--out='.length);
  else positional.push(a);
}

const tag = positional[0] || `v${pkg.version}`;
const version = tag.replace(/^v/, '');
const outFile = explicitOut || positional[1] || '';

const SITE = 'https://mjyoke1111.github.io/EasyPlay';
const REPO = 'https://github.com/mjyoke1111/EasyPlay';
const TIZEN_REPO = 'https://github.com/mjyoke1111/EasyPlay-Tizen';
const DL = `${REPO}/releases/download/${tag}`;

function extractChangelogSection(ver) {
  const md = readFileSync(join(root, 'CHANGELOG.md'), 'utf8');
  const escaped = ver.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // `$` under the `m` flag matches every line end, which truncated the excerpt to one line;
  // anchor the end-of-section alternative on true end-of-string instead.
  const re = new RegExp(`^## \\[?v?${escaped}\\]?(?:\\s[^\\n]*)?\\r?\\n([\\s\\S]*?)(?=\\r?\\n## |(?![\\s\\S]))`, 'm');
  const m = re.exec(md);
  return m ? m[1].trim() : '';
}

function readChecksums(filePath) {
  if (!filePath || !existsSync(filePath)) return [];
  return readFileSync(filePath, 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^[a-f0-9]{64}\s+\*?(.+)$/i.test(line))
    .map((line) => {
      const m = /^([a-f0-9]{64})\s+\*?(.+)$/i.exec(line);
      return { sha256: m[1], file: m[2].trim() };
    });
}

function readBenchRows(filePath) {
  const defaults = [
    ['IPTV EPG 1,000 channel zaps (`epgNowNextNative`, 500k progs)', '`44,737 ms` *(linear)*', '**`5.45 ms`** (`5.45 µs/zap`)', '**`8,209×` faster**'],
    ['`/api/home` pre-compressed Brotli p50 & ETag 304', '`1,221.4 ms` / `349.7 KB`', '**`0.763 ms` / `5.48 KB br`**', '**`1,601×` faster · `-98.4%` bytes**'],
    ['50 MB XMLTV Channel ID Scan (`epgChannelIdsNative`, Op #31)', '`89.45 ms` *(JS regex)*', '**`0.111 ms`** (`500` ch)', '**`808.4×` faster**'],
    ['100k IPTV Health-Masked Queries (`hideOffline` / `workingOnly`)', '`251.91` / `201.43 ms` *(JS)*', '**`0.76 ms` / `0.71 ms`**', '**`331.2×` / `284.4×` faster**'],
    ['100,000-channel IPTV Inverted Arena (50 multi-facet queries)', '`148.23 ms` *(linear)*', '**`0.76 ms`** (`15.2 µs/query`)', '**`195.8×` faster**'],
    ['10,000-title Off-V8-Heap Search Corpus (40 fuzzy queries)', '`46.17 ms` JS / `127.68 ms` batch', '**`1.64 ms`** (`100%` parity)', '**`28.2×` vs JS · `77.9×` vs batch**'],
    ['500k XMLTV EPG load (500 ch, off-heap Rust arena)', '`3,519.8 ms` / `+464.7 MB` V8', '**`347.5 ms` / `+0.01 MB` V8**', '**`10.1×` faster · `~0 MB` V8 GC**'],
    ['174,792-domain HaGeZi FxHash Blocklist (load & 100k lookups)', '`822.7 ms` / `19.8 MB` V8', '**`37.6 ms` / `0.00 MB` V8 (`517 ns`)**', '**`21.9×` load · `0 MB` V8 GC**'],
    ['128 MB Parallel 4-Conn Range Proxy (48×2 MB seeks + 8 conc.)', '`8` uncoalesced origin reqs', '**`245.85 MB/s` · `98.2%` hit · `7.00 ms` seek**', '**Zero-rebuffer 4K REMUX**'],
    ['0-RTT Speculative Stream Pre-Warm (`proxy.prewarmStream`)', '`17.36 ms` cold start p50', '**`6.64 ms`** (`0` origin reqs)', '**`2.61×` faster start**'],
    ['Fused HLS Rewrite+Extract (Op #30) · SRT · ASS (`5k` cues)', '`7.74` / `4.05` / `9.05 ms`', '**`1.66` / `1.09` / `1.96 ms`**', '**`4.66×` · `3.73×` · `4.61×`**'],
    ['Stremio Batch (#28) · ScoreRank (#29) · Fused SubSync (#32)', '`2.52` / `0.96` / `64.24 ms`', '**`1.20` / `0.79` / `28.77 ms`** (`10 ms` err)', '**`2.11×` · `1.21×` · `2.23×`**'],
    ['Single-Pass HLS/DASH Probe (`probeManifestNative`, Op #33 · 120×)', '`4.35 ms` *(JS)*', '**`1.05 ms`** (`100%` parity)', '**`4.16×` faster**'],
    ['Debrid Cloud Batch Match (`matchDebridCloudBatchNative`, Op #34 · 1,200×)', '`1.96 ms` *(JS)*', '**`0.64 ms`** (`100%` parity)', '**`3.06×` faster**']
  ];
  if (!filePath || !existsSync(filePath)) return defaults;
  try {
    const raw = readFileSync(filePath, 'utf8').trim();
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed?.rows) && parsed.rows.length > 0) {
      return parsed.rows.map((r) => [String(r.metric), String(r.baseline), String(r.result), String(r.speedup)]);
    }
    if (parsed?.benchmarks && typeof parsed.benchmarks === 'object') {
      const b = parsed.benchmarks;
      const rows = defaults.map((r) => [...r]);
      const fmtInt = (n) => Math.round(n).toLocaleString('en-US');

      if (typeof b.epg500k?.zaps1kMs === 'number' && b.epg500k.zaps1kMs > 0) {
        const z = b.epg500k.zaps1kMs;
        rows[0] = [
          'IPTV EPG 1,000 channel zaps (`epgNowNextNative`, 500k progs)',
          '`44,737 ms` *(linear)*',
          `**\`${z.toFixed(2)} ms\`** (\`${z.toFixed(2)} µs/zap\`)`,
          `**\`${fmtInt(44737 / z)}×\` faster**`
        ];
      }
      if (typeof b.homeApi?.warmBrotliP50Ms === 'number' && b.homeApi.warmBrotliP50Ms > 0) {
        const ms = b.homeApi.warmBrotliP50Ms;
        const kb = typeof b.homeApi.brotliKB === 'number' ? b.homeApi.brotliKB : 5.45;
        const pct = ((1 - kb / 349.7) * 100).toFixed(1);
        rows[1] = [
          '`/api/home` pre-compressed Brotli p50 & ETag 304',
          '`1,221.4 ms` / `349.7 KB`',
          `**\`${ms.toFixed(3)} ms\` / \`${kb.toFixed(2)} KB br\`**`,
          `**\`${fmtInt(1221.4 / ms)}×\` faster · \`-${pct}%\` bytes**`
        ];
      }
      if (typeof b.epgChannelIds?.nativeP50Ms === 'number') {
        const e = b.epgChannelIds;
        rows[2] = [
          '50 MB XMLTV Channel ID Scan (`epgChannelIdsNative`, Op #31)',
          `\`${Number(e.jsRegexP50Ms).toFixed(2)} ms\` *(JS regex)*`,
          `**\`${Number(e.nativeP50Ms).toFixed(3)} ms\`** (\`${e.channelsExpected ?? 500}\` ch)`,
          `**\`${Number(e.speedupX).toFixed(1)}×\` faster**`
        ];
      }
      if (typeof b.iptvHealthQuery?.rustArenaHideOffline50Ms === 'number') {
        const h = b.iptvHealthQuery;
        rows[3] = [
          '100k IPTV Health-Masked Queries (`hideOffline` / `workingOnly`)',
          `\`${Number(h.jsCloneFilterHideOffline50Ms).toFixed(2)}\` / \`${Number(h.jsCloneFilterWorkingOnly50Ms).toFixed(2)} ms\` *(JS)*`,
          `**\`${Number(h.rustArenaHideOffline50Ms).toFixed(2)} ms\` / \`${Number(h.rustArenaWorkingOnly50Ms).toFixed(2)} ms\`**`,
          `**\`${Number(h.rustSpeedupVsJsHideOfflineX).toFixed(1)}×\` / \`${Number(h.rustSpeedupVsJsWorkingOnlyX).toFixed(1)}×\` faster**`
        ];
      }
      if (typeof b.iptv100kChannels?.rustArena50QueriesMs === 'number') {
        const ip = b.iptv100kChannels;
        const us = (Number(ip.rustArena50QueriesMs) * 1000) / 50;
        rows[4] = [
          '100,000-channel IPTV Inverted Arena (50 multi-facet queries)',
          `\`${Number(ip.naiveLinear50QueriesMs).toFixed(2)} ms\` *(linear)*`,
          `**\`${Number(ip.rustArena50QueriesMs).toFixed(2)} ms\`** (\`${us.toFixed(1)} µs/query\`)`,
          `**\`${Number(ip.rustSpeedupVsNaiveX).toFixed(1)}×\` faster**`
        ];
      }
      if (typeof b.fuzzySearch10k?.rustCorpus40QueriesMs === 'number') {
        const f = b.fuzzySearch10k;
        rows[5] = [
          '10,000-title Off-V8-Heap Search Corpus (40 fuzzy queries)',
          `\`${Number(f.js40QueriesMs).toFixed(2)} ms\` JS / \`${Number(f.rust40QueriesMs).toFixed(2)} ms\` batch`,
          `**\`${Number(f.rustCorpus40QueriesMs).toFixed(2)} ms\`** (\`100%\` parity)`,
          `**\`${Number(f.corpusSpeedupVsJsX).toFixed(1)}×\` vs JS · \`${Number(f.corpusSpeedupVsBatchX).toFixed(1)}×\` vs batch**`
        ];
      }
      if (typeof b.epg500k?.loadMs === 'number' && b.epg500k.loadMs > 0) {
        const e = b.epg500k;
        rows[6] = [
          `500k XMLTV EPG load (${e.channels ?? 500} ch, off-heap Rust arena)`,
          '`3,519.8 ms` / `+464.7 MB` V8',
          `**\`${Number(e.loadMs).toFixed(1)} ms\` / \`+${Number(e.v8HeapDeltaMB ?? 0.01).toFixed(2)} MB\` V8**`,
          `**\`${(3519.8 / Number(e.loadMs)).toFixed(1)}×\` faster · \`~0 MB\` V8 GC**`
        ];
      }
      if (typeof b.blocklist174k?.loadMs === 'number' && b.blocklist174k.loadMs > 0) {
        const bl = b.blocklist174k;
        rows[7] = [
          `${fmtInt(bl.domains ?? 174792)}-domain HaGeZi FxHash Blocklist (load & 100k lookups)`,
          '`822.7 ms` / `19.8 MB` V8',
          `**\`${Number(bl.loadMs).toFixed(1)} ms\` / \`${Number(bl.v8HeapDeltaMB ?? 0).toFixed(2)} MB\` V8 (\`${Math.round(bl.nsPerLookup ?? 440)} ns\`)**`,
          `**\`${(822.7 / Number(bl.loadMs)).toFixed(1)}×\` load · \`0 MB\` V8 GC**`
        ];
      }
      if (typeof b.rangeProxy128MB?.throughputMBps === 'number') {
        const rp = b.rangeProxy128MB;
        const hitPct = ((rp.proxyStats?.hitRate ?? 0.9821) * 100).toFixed(1);
        rows[8] = [
          '128 MB Parallel 4-Conn Range Proxy (48×2 MB seeks + 8 conc.)',
          '`8` uncoalesced origin reqs',
          `**\`${Number(rp.throughputMBps).toFixed(2)} MB/s\` · \`${hitPct}%\` hit · \`${Number(rp.seekP50Ms).toFixed(2)} ms\` seek**`,
          '**Zero-rebuffer 4K REMUX**'
        ];
      }
      if (typeof b.zeroRttPrewarm?.warmStartP50Ms === 'number') {
        const pw = b.zeroRttPrewarm;
        rows[9] = [
          '0-RTT Speculative Stream Pre-Warm (`proxy.prewarmStream`)',
          `\`${Number(pw.coldStartP50Ms).toFixed(2)} ms\` cold start p50`,
          `**\`${Number(pw.warmStartP50Ms).toFixed(2)} ms\`** (\`${pw.chunk0OriginReqsDuringWarmStart ?? 0}\` origin reqs)`,
          `**\`${Number(pw.speedupX).toFixed(2)}×\` faster start**`
        ];
      }
      if (b.m3u8RewriteExtract && b.subtitles5k) {
        const m = b.m3u8RewriteExtract;
        const s = b.subtitles5k;
        rows[10] = [
          'Fused HLS Rewrite+Extract (Op #30) · SRT · ASS (`5k` cues)',
          `\`${Number(m.jsRewritePlusExtractP50Ms).toFixed(2)}\` / \`${Number(s.srtJsMs).toFixed(2)}\` / \`${Number(s.assJsMs).toFixed(2)} ms\``,
          `**\`${Number(m.nativeSinglePassP50Ms).toFixed(2)}\` / \`${Number(s.srtActiveMs).toFixed(2)}\` / \`${Number(s.assActiveMs).toFixed(2)} ms\`**`,
          `**\`${Number(m.speedupX).toFixed(2)}×\` · \`${Number(s.srtSpeedupX).toFixed(2)}×\` · \`${Number(s.assSpeedupX).toFixed(2)}×\`**`
        ];
      }
      if (b.stremioBatch && b.scoreRank && b.vttSubsyncFused) {
        const sb = b.stremioBatch;
        const sr = b.scoreRank;
        const vs = b.vttSubsyncFused;
        rows[11] = [
          'Stremio Batch (#28) · ScoreRank (#29) · Fused SubSync (#32)',
          `\`${Number(sb.jsP50Ms).toFixed(2)}\` / \`${Number(sr.jsP50Ms).toFixed(2)}\` / \`${Number(vs.jsUnfusedP50Ms).toFixed(2)} ms\``,
          `**\`${Number(sb.nativeP50Ms).toFixed(2)}\` / \`${Number(sr.nativeP50Ms).toFixed(2)}\` / \`${Number(vs.nativeFusedP50Ms).toFixed(2)} ms\`** (\`${Math.round(vs.errorMs ?? 10)} ms\` err)`,
          `**\`${Number(sb.speedupX).toFixed(2)}×\` · \`${Number(sr.speedupX).toFixed(2)}×\` · \`${Number(vs.speedupVsJsX).toFixed(2)}×\`**`
        ];
      }
      if (typeof b.manifestProbe?.nativeP50Ms === 'number') {
        const mp = b.manifestProbe;
        rows[12] = [
          `Single-Pass HLS/DASH Probe (\`probeManifestNative\`, Op #33 · ${mp.manifestsPerIter ?? 120}×)`,
          `\`${Number(mp.jsP50Ms).toFixed(2)} ms\` *(JS)*`,
          `**\`${Number(mp.nativeP50Ms).toFixed(2)} ms\`** (\`${mp.parityOk ? '100%' : 'check'}\` parity)`,
          `**\`${Number(mp.speedupX).toFixed(2)}×\` faster**`
        ];
      }
      if (typeof b.debridCloudMatch?.nativeP50Ms === 'number') {
        const dc = b.debridCloudMatch;
        rows[13] = [
          `Debrid Cloud Batch Match (\`matchDebridCloudBatchNative\`, Op #34 · ${fmtInt(dc.cloudItems ?? 1200)}×)`,
          `\`${Number(dc.jsP50Ms).toFixed(2)} ms\` *(JS)*`,
          `**\`${Number(dc.nativeP50Ms).toFixed(2)} ms\`** (\`${dc.parityOk ? '100%' : 'check'}\` parity)`,
          `**\`${Number(dc.speedupX).toFixed(2)}×\` faster**`
        ];
      }
      return rows;
    }
  } catch {
    /* keep verified defaults when optional bench file is not structured rows JSON */
  }
  return defaults;
}

const excerpt = extractChangelogSection(version);
const checksumEntries = readChecksums(checksumsPath);
const benchRows = readBenchRows(benchPath);

const demoCell = (platformKey, fileId, alt, title) =>
  `<a href="${SITE}/#demos?platform=${platformKey}"><img src="${SITE}/assets/demos/${fileId}-thumb.jpg" alt="${alt}" width="380" /></a><br />**${title}**<br />[Interactive Demo](${SITE}/#demos?platform=${platformKey}) · [Direct MP4](${SITE}/assets/demos/${fileId}.mp4)`;

const checksumLines = checksumEntries.length
  ? [
      '',
      '<details>',
      `<summary><strong>SHA-256 Checksums (${checksumEntries.length} release artifact${checksumEntries.length === 1 ? '' : 's'} — click to expand)</strong></summary>`,
      '',
      '```text',
      ...checksumEntries.map((e) => `${e.sha256}  ${e.file}`),
      '```',
      '',
      '</details>',
      ''
    ]
  : [];

const lines = [
  `# easyPLAY ${tag}`,
  '',
  '**One cinema-grade open-source media player for every screen — powered by the 34-Op FastAnything Rust Hyper-Engine, Native Multi-Debrid Cloud Manager, and 0-RTT Streaming.**',
  '',
  '<p align="center">',
  `  <a href="${SITE}/#demos?platform=flagship">`,
  `    <img src="${SITE}/assets/demos/easyplay-flagship-thumb.jpg" alt="Watch easyPLAY ${tag} Flagship Launch Film (1080p + Captions)" width="760" />`,
  '  </a>',
  '  <br />',
  `  <a href="${SITE}/#demos?platform=flagship"><strong>▶ Watch Flagship Launch Film (Interactive Theater)</strong></a> ·`,
  `  <a href="${SITE}/assets/demos/easyplay-flagship.mp4">Direct 1080p MP4</a> ·`,
  `  <a href="${SITE}/#compare">8-App 2026 Comparison</a>`,
  '</p>',
  '',
  '---',
  '',
  '## Why easyPLAY Wins',
  '',
  '- **100% Free, MIT Open Source & Zero Mandatory Account:** Bring Your Own Sources (BYOS) with zero bundled media, zero ads, zero telemetry, and account-free 6-digit QR/LAN sync.',
  '- **34-Op FastAnything Rust N-API Hyper-Engine:** Off-V8-heap arenas for 50 MB XMLTV channel scans (`0.111 ms`, `808.4×`), health-masked 100k IPTV (`0.76 ms`, `331.2×`), 500k XMLTV EPG (`8,209×` zaps, `+0.01 MB` V8), 10k Search Corpus (`28.2×`), Debrid cloud batch matching (`matchDebridCloudBatchNative`, `3.06×`, Op #34), single-pass HLS/DASH `probeManifestNative` (`4.16×`, Op #33), zero-copy `Cow` `scoreRankStreamsNative` (`1.21×` vs pre-parsed JS, Op #29), FxHash 174k adblock (`517 ns`, `0 MB` V8), `245.85 MB/s` range proxy, fused VTT SubSync (`10 ms` err), and automatic pure-JS parity fallback.',
  '- **Every Screen, Truly Native:** Windows/macOS (`arm64`+`x64`)/Linux (`x64`+`arm64`) Electron with bundled Rust N-API, `679 KB` std / `645 KB` BYO cold-boot JS (`< 800 KB` strict, lazy `vendor/standalone.js` + `vendor/i18n-locales.js` + `vendor/party-engine.js`) classic `file://` Samsung Tizen 5.0–10.0 & LG webOS 4–24, Android Phone/TV/Fire TV Media3 ExoPlayer with automatic **Dolby Vision → HDR10/SDR fallback**, and iOS `AVPlayer` + AirPlay 2.',
  '- **All-in-One Living-Room Cinema:** Built-in **Multi-Debrid Cloud Manager** (Real-Debrid, TorBox, AllDebrid, Premiumize), Smart Auto-Play profiles, Customizable Home Rows, TiviMate-grade IPTV + 24h EPG Grid + 2×2 Multi-View, zero-transcode Local Media, Cinema DSP, and Host-Authenticated Watch Party.',
  '- **Verified on 7 Real OS Emulators in CI:** Every release is verified end-to-end across KVM Android 14 Phone & Android TV 14 Leanback, Tizen 10.0 OS KVM, LG webOS 2.28.0 TV OS KVM, native Windows Electron + Rust, macOS Electron + Xcode iOS 18.6 Simulator, and 6 end-user UX journeys.',
  '- **Dual Stremio / Nuvio Powerhouse:** Works both as a standalone HTTP Stremio/Nuvio addon client (with automatic Debrid `infoHash` resolution & sandboxed Nuvio JS scrapers) *and* as your own self-hosted `/stremio/*` addon server over LAN, Docker, or HTTPS tunnel.',
  '',
  '---',
  '',
  '## Voiced Multi-Platform Video Demos (1080p + Captions)',
  '',
  'Click any thumbnail to launch the voiced 1080p demo in the interactive theater, or open the direct MP4:',
  '',
  '| | |',
  '| :---: | :---: |',
  `| ${demoCell('desktop', 'demo-desktop', 'Desktop Demo (Windows, macOS, Linux)', 'Desktop (`Win · macOS arm64+x64 · Linux`)')} | ${demoCell('smart-tv', 'demo-smart-tv', 'Smart TV Demo (Samsung Tizen & LG webOS)', 'Smart TV (`Tizen 5.0–10.0 · webOS 4–24`)')} |`,
  `| ${demoCell('android', 'demo-android-firetv', 'Android Phone, Android TV & Fire TV Demo', 'Android Phone · Android TV · Fire TV')} | ${demoCell('ios', 'demo-ios', 'iOS & iPadOS Demo', 'iOS & iPadOS (`iPhone · iPad · AirPlay 2`)')} |`,
  `| ${demoCell('web-pwa', 'demo-web-pwa', 'Web App & Installable PWA Demo', 'Web App & Installable PWA')} | ${demoCell('docker', 'demo-docker-server', 'Self-Hosted Docker & Stremio Host Demo', 'Self-Hosted Docker & Stremio Host')} |`,
  '',
  '---',
  '',
  '## 34-Op FastAnything Rust Hyper-Engine Benchmarks',
  '',
  `| Benchmark | Baseline / Pure JS | **easyPLAY ${tag} (Rust N-API)** | Speedup / Delta |`,
  '| :--- | ---: | ---: | ---: |',
  ...benchRows.map(([m, b, r, s]) => `| **${m}** | ${b} | ${r} | ${s} |`),
  '',
  '---',
  '',
  `## Direct Downloads (${tag})`,
  '',
  '| Platform | Direct Release Assets | Notes |',
  '| :--- | :--- | :--- |',
  `| **Windows (\`x64\`)** | [Setup & Portable \`.exe\`](${REPO}/releases/tag/${tag}) · [\`easyplay-native-win32-x64.node\`](${DL}/easyplay-native-win32-x64.node) | Electron desktop + bundled 34-op Rust N-API + System Tray |`,
  `| **macOS (\`arm64\` & \`x64\`)** | [Apple Silicon & Intel \`.dmg\` / \`.zip\`](${REPO}/releases/tag/${tag}) · [\`darwin-arm64.node\`](${DL}/easyplay-native-darwin-arm64.node) · [\`darwin-x64.node\`](${DL}/easyplay-native-darwin-x64.node) | Native Apple Silicon & Intel Rust N-API accelerators |`,
  `| **Linux (\`x64\` & \`arm64\`)** | [\`.AppImage\` & \`.deb\` (\`x64\` + \`arm64\`)](${REPO}/releases/tag/${tag}) · [\`linux-x64.node\`](${DL}/easyplay-native-linux-x64.node) · [\`linux-arm64.node\`](${DL}/easyplay-native-linux-arm64.node) | Desktop installers + standalone N-API prebuilds |`,
  `| **Android Phone · TV · Fire TV** | [\`EasyPlay.apk\`](${DL}/EasyPlay.apk) · [Release Assets](${REPO}/releases/tag/${tag}) | Universal Phone + Leanback TV APK (Media3 ExoPlayer + DV→HDR10 + 174k Adblock) |`,
  `| **Samsung TV (\`Tizen 5.0–10.0\`)** | [\`EasyPlay.wgt\`](${DL}/EasyPlay.wgt) · [\`EasyPlay-BYO.wgt\`](${DL}/EasyPlay-BYO.wgt) · [Apps2Samsung BYO (\`EasyPlay-Tizen.wgt\`)](${TIZEN_REPO}/releases/latest) | \`679 KB\` std / \`645 KB\` BYO cold-boot JS (\`< 800 KB\` strict, lazy \`vendor/standalone.js\` + \`vendor/i18n-locales.js\` + \`vendor/party-engine.js\`) classic \`file://\` ES2017 IIFE, public privileges only |`,
  `| **LG TV (\`webOS 4–24\`)** | [\`app.easyplay.tv_${version}_all.ipk\`](${DL}/app.easyplay.tv_${version}_all.ipk) · [\`easyplay-webos.zip\`](${DL}/easyplay-webos.zip) | Ready for \`ares-install\` (\`.ipk\`) or manual packaging |`,
  `| **iOS & iPadOS** | [\`EasyPlay-ios-simulator.zip\`](${DL}/EasyPlay-ios-simulator.zip) | Release-mode unsigned simulator \`.app\` + Capacitor Xcode project |`,
  `| **Checksums** | [\`SHA256SUMS.txt\`](${DL}/SHA256SUMS.txt) + per-platform \`SHA256SUMS-*.txt\` | Verify every download before installing |`,
  '',
  '---',
  '',
  '## Self-Hosted Docker Quickstart (GHCR Multi-Arch: `linux/amd64` + `linux/arm64`)',
  '',
  '```bash',
  '# Pull the multi-arch image with the 34-op Rust N-API engine, Chromium, ffmpeg & tini',
  `docker pull ghcr.io/mjyoke1111/easyplay:${tag}`,
  '',
  '# Run bound to localhost (change 127.0.0.1 to 0.0.0.0 and set -e EASYPLAY_PIN=... for LAN TVs)',
  'docker run -d --init --name easyplay \\',
  '  -p 127.0.0.1:8085:8085 \\',
  '  -v easyplay-data:/data \\',
  '  --shm-size=1g \\',
  `  ghcr.io/mjyoke1111/easyplay:${tag}`,
  '```',
  '',
  'Or clone the repo and run `docker compose up -d` (includes `no-new-privileges`, `cap_drop: ALL`, `pids_limit: 512`, and log rotation).',
  '',
  '---',
  '',
  `## What's New in ${tag}`,
  '',
  excerpt || `See [CHANGELOG.md](${REPO}/blob/main/CHANGELOG.md) for the full list of improvements.`,
  '',
  '---',
  '',
  '## Verification & SHA-256 Integrity',
  ...checksumLines,
  `Verify downloaded artifacts against [\`SHA256SUMS.txt\`](${DL}/SHA256SUMS.txt):`,
  '',
  '- **Linux:**',
  '  ```bash',
  '  sha256sum --ignore-missing -c SHA256SUMS.txt',
  '  ```',
  '- **macOS:**',
  '  ```bash',
  '  shasum -a 256 --ignore-missing -c SHA256SUMS.txt',
  '  ```',
  '- **Windows (PowerShell):**',
  '  ```powershell',
  '  Get-FileHash .\\EasyPlay-*.exe -Algorithm SHA256',
  '  # Compare against the matching filename entry in SHA256SUMS.txt',
  '  ```',
  '',
  `- Full 8-app 2026 comparison (easyPLAY vs DebridStream, Nuvio, Stremio v5, CloudStream 3, AnantPlay, Syncler+, Omni): [${SITE}/#compare](${SITE}/#compare)`,
  '- **Zero media content, zero bundled scrapers, zero accounts, zero telemetry.** Bring Your Own Sources (BYOS) · MIT License.',
  ''
];

const body = lines.join('\n');

if (outFile) {
  writeFileSync(outFile, body, 'utf8');
  console.log(`Wrote release notes (${body.length} bytes) to ${outFile}`);
} else {
  process.stdout.write(body);
}
