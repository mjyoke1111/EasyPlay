#!/usr/bin/env node
/**
 * Generates rich, multi-platform GitHub Release notes with platform demo video links,
 * per-OS download cards, 2026 competitor summary, and changelog excerpt for the active tag.
 *
 * Usage:
 *   node scripts/generate-release-notes.mjs [tag] [outFile]
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const tag = process.argv[2] || `v${pkg.version}`;
const version = tag.replace(/^v/, '');
const outFile = process.argv[3] || '';

const SITE = 'https://mjyoke1111.github.io/EasyPlay';
const REPO = 'https://github.com/mjyoke1111/EasyPlay';
const TIZEN_REPO = 'https://github.com/mjyoke1111/EasyPlay-Tizen';

function extractChangelogSection(ver) {
  const md = readFileSync(join(root, 'CHANGELOG.md'), 'utf8');
  const escaped = ver.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`## ${escaped}\\s*\\n([\\s\\S]*?)(?=\\n## |$)`);
  const m = re.exec(md);
  return m ? m[1].trim() : '';
}

const excerpt = extractChangelogSection(version);

const body = `# Easy Play ${tag}

**One cinema-grade open-source media player for every screen — powered by the 27-Op FastAnything Rust Hyper-Engine, Native Multi-Debrid Cloud Manager, and 0-RTT Streaming.**

> **Interactive Showcase & Voiced Platform Demos:** [${SITE}/#demos](${SITE}/#demos)

---

## Multi-Platform Voiced Video Demos (1080p + Captions)

Watch Easy Play ${tag} running live on every platform with studio voiceover and WebVTT captions:

| Platform | Watch Interactive Demo | Direct 1080p MP4 | Release Artifacts |
| :--- | :--- | :--- | :--- |
| **Flagship Overview (All Platforms)** | [Watch Flagship Film](${SITE}/#demos?platform=flagship) | [easyplay-flagship.mp4](${SITE}/assets/demos/easyplay-flagship.mp4) | All assets below + SHA-256 checksums |
| **Windows · macOS (\`arm64\` + \`x64\`) · Linux** | [Watch Desktop Demo](${SITE}/#demos?platform=desktop) | [demo-desktop.mp4](${SITE}/assets/demos/demo-desktop.mp4) | \`.exe\` (NSIS + Portable) · \`.dmg\` · \`.AppImage\` · \`.deb\` |
| **Samsung Tizen (5–8) & LG webOS (4–24)** | [Watch Smart TV Demo](${SITE}/#demos?platform=smart-tv) | [demo-smart-tv.mp4](${SITE}/assets/demos/demo-smart-tv.mp4) | [\`EasyPlay-Tizen.wgt\` (Apps2Samsung BYO)](${TIZEN_REPO}/releases/latest) · \`EasyPlay.wgt\` · \`easyplay-webos.zip\` |
| **Android Phone · Android TV · Fire TV** | [Watch Android / Fire TV Demo](${SITE}/#demos?platform=android) | [demo-android-firetv.mp4](${SITE}/assets/demos/demo-android-firetv.mp4) | \`EasyPlay.apk\` (Universal Phone + Leanback TV) |
| **iOS / iPadOS & Web / PWA** | [Watch iOS & Web Demo](${SITE}/#demos?platform=ios) | [demo-ios-web.mp4](${SITE}/assets/demos/demo-ios-web.mp4) | \`EasyPlay-ios-simulator.zip\` · Installable Safari PWA |
| **Self-Hosted Docker & Stremio / Nuvio Host** | [Watch Self-Host Demo](${SITE}/#demos?platform=selfhost) | [demo-selfhost-server.mp4](${SITE}/assets/demos/demo-selfhost-server.mp4) | \`docker compose up -d\` · \`/stremio/configure\` |

---

## What's New in ${tag}

${excerpt || 'See [CHANGELOG.md](' + REPO + '/blob/main/CHANGELOG.md) for the full list of improvements.'}

---

## Verification & Integrity

- Verify downloads using the attached \`SHA256SUMS-*.txt\` checksum manifests.
- Full 8-app 2026 comparison (Easy Play vs DebridStream, Nuvio, Stremio v5, CloudStream 3, AnantPlay, Syncler+, Omni) & measured Colab benchmarks: [${SITE}/#compare](${SITE}/#compare)
- **Zero media content, zero bundled scrapers, zero accounts, zero telemetry.** Bring Your Own Sources (BYOS) · MIT License.
`;

if (outFile) {
  writeFileSync(outFile, body, 'utf8');
  console.log(`Wrote release notes (${body.length} bytes) to ${outFile}`);
} else {
  process.stdout.write(body);
}
