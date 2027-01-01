#!/usr/bin/env node
/**
 * Automated multi-store distributor for easyPLAY releases.
 *
 * Invoked after every tagged GitHub Release by .github/workflows/publish-stores.yml.
 * Uses STORE_SYNC_TOKEN (classic PAT with repo + workflow scope) for cross-repo
 * bucket/tap updates and upstream store PRs. When the token is absent, core
 * same-repo steps still run and credential-gated targets are reported as skipped.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const OWNER = process.env.STORE_OWNER || 'mjyoke1111';
const REPO = process.env.STORE_REPO || 'EasyPlay';
const API = 'https://api.github.com';
const OUT_DIR = path.join(ROOT, 'dist-stores');

const WINGET_ID = `${OWNER}.easyPLAY`;
const WINGET_PUBLISHER = 'mjyoke1111';
const WINGET_PACKAGE_NAME = 'easyPLAY';

const KOMI_TOPICS = [
  'android-app',
  'android-tv',
  'windows',
  'windows-app',
  'desktop',
  'macos',
  'linux',
  'electron',
  'ios',
  'smart-tv',
  'samsung-tizen',
  'lg-webos',
  'media-player',
  'video-player',
  'streaming',
  'iptv',
  'stremio-addon',
  'debrid',
  'self-hosted',
  'open-source'
];

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');

async function releaseFetch(url, options = {}) {
  const method = options.method || 'GET';
  if (dryRun && method !== 'GET' && method !== 'HEAD') {
    throw new Error(`dry run blocked ${method} request`);
  }
  return fetch(url, options);
}
const onlyArg = args.find((a) => a.startsWith('--only='))?.slice('--only='.length);
const only = onlyArg ? new Set(onlyArg.split(',').map((s) => s.trim()).filter(Boolean)) : null;
const tagArg = args.find((a) => a.startsWith('--tag='))?.slice('--tag='.length);
const tag = (tagArg || process.env.TAG || process.env.GITHUB_REF_NAME || process.env.RELEASE_TAG || '').trim();
const version = tag.replace(/^v/i, '');

const syncToken = (process.env.STORE_SYNC_TOKEN || process.env.TIZEN_MIRROR_TOKEN || process.env.GITHUB_STORE_TOKEN || '').trim();
const ghToken = (process.env.GITHUB_TOKEN || syncToken || '').trim();

const broker = {
  summary: [],
  report: { generatedAt: new Date().toISOString(), tag, version, dryRun, targets: [] },
};

function enabled(name) {
  return !only || only.has(name);
}

function record(target, status, detail, extra = {}) {
  const line = `- **${target}**: ${status}${detail ? ` — ${detail}` : ''}`;
  broker.summary.push(line);
  broker.report.targets.push({ target, status, detail, ...extra });
  console.log(`[${status.toUpperCase()}] ${target}: ${detail || ''}`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function gh(method, relOrUrl, opts = {}) {
  const { token = syncToken || ghToken, body, accept = 'application/vnd.github+json', apiVersion = true } = opts;
  const url = relOrUrl.startsWith('http') ? relOrUrl : `${API}/${relOrUrl.replace(/^\/+/, '')}`;
  const headers = {
    Accept: accept,
    'User-Agent': 'easyplay-publish-stores'
  };
  if (apiVersion) headers['X-GitHub-Api-Version'] = '2022-11-28';
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await releaseFetch(url, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {})
  });
  const text = await res.text();
  let data = text;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }
  return { ok: res.ok, status: res.status, data, text };
}

async function fetchText(url, headers = {}) {
  const res = await releaseFetch(url, { headers: { 'User-Agent': 'easyplay-publish-stores', ...headers } });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.text();
}

function parseSums(text) {
  const out = {};
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = /^([0-9a-f]{64})\s+\*?(.+?)\s*$/i.exec(line.trim());
    if (m) out[m[2].trim()] = m[1].toLowerCase();
  }
  return out;
}

function encodePath(p) {
  return p.split('/').map(encodeURIComponent).join('/');
}

async function downloadTextAsset(release, name) {
  const asset = (release.assets || []).find((a) => a.name === name);
  if (!asset) throw new Error(`release asset missing: ${name}`);
  if (asset.browser_download_url) {
    try {
      return await fetchText(asset.browser_download_url);
    } catch {
      /* fall through to authenticated asset API */
    }
  }
  const res = await gh('GET', `repos/${OWNER}/${REPO}/releases/assets/${asset.id}`, {
    accept: 'application/octet-stream',
    token: ghToken
  });
  if (!res.ok) throw new Error(`failed to download ${name}: HTTP ${res.status}`);
  return res.text;
}

async function loadReleaseContext() {
  if (!/^v\d+\.\d+\.\d+$/.test(tag)) throw new Error('expected stable release tag vX.Y.Z');
  if (`${OWNER}/${REPO}`.toLowerCase() !== 'mjyoke1111/easyplay') throw new Error('refusing release from a different repository');
  const relRes = await gh('GET', `repos/${OWNER}/${REPO}/releases/tags/${encodeURIComponent(tag)}`, { token: ghToken });
  if (!relRes.ok) throw new Error(`cannot fetch release ${tag}: HTTP ${relRes.status}`);
  const release = relRes.data;
  const repoRes = await gh('GET', `repos/${OWNER}/${REPO}`, { token: ghToken });
  if (!repoRes.ok || repoRes.data?.private !== false || repoRes.data?.full_name?.toLowerCase() !== 'mjyoke1111/easyplay') {
    throw new Error('could not verify the canonical public release repository');
  }
  if (release.draft !== false || release.prerelease !== false || release.tag_name !== tag) {
    throw new Error('release must be public, stable and match the requested tag');
  }
  const repoMeta = repoRes.data;
  const hashes = {};
  for (const sumName of [
    'SHA256SUMS-windows.txt',
    'SHA256SUMS-macos.txt',
    'SHA256SUMS-linux-x64.txt',
    'SHA256SUMS-linux-arm64.txt',
    'SHA256SUMS-android.txt',
    'SHA256SUMS-tv.txt'
  ]) {
    try {
      const txt = await downloadTextAsset(release, sumName);
      Object.assign(hashes, parseSums(txt));
    } catch (err) {
      console.warn(`[WARN] checksum file ${sumName} unavailable: ${err.message}`);
    }
  }
  return { release, repoMeta, hashes };
}

async function ensureRepo(repoName, description, homepage) {
  if (!syncToken) throw new Error('STORE_SYNC_TOKEN / TIZEN_MIRROR_TOKEN missing');
  let res = await gh('GET', `repos/${OWNER}/${repoName}`, { token: syncToken });
  let created = false;
  if (res.status === 404) {
    if (dryRun) return { repoName, defaultBranch: 'main', created: false, dryRun: true };
    const create = await gh('POST', 'user/repos', {
      token: syncToken,
      body: {
        name: repoName,
        description,
        homepage,
        private: false,
        auto_init: true,
        has_issues: true,
        has_wiki: false
      }
    });
    if (!create.ok && create.status !== 422) {
      throw new Error(`create repo ${OWNER}/${repoName} failed: HTTP ${create.status} ${JSON.stringify(create.data).slice(0, 200)}`);
    }
    created = create.status === 201;
    for (let i = 0; i < 15; i++) {
      await sleep(1000);
      res = await gh('GET', `repos/${OWNER}/${repoName}`, { token: syncToken });
      if (res.ok) break;
    }
    if (!res.ok) throw new Error(`repo ${OWNER}/${repoName} did not become ready`);
  } else if (!res.ok) {
    throw new Error(`GET repo ${OWNER}/${repoName}: HTTP ${res.status}`);
  }
  const defaultBranch = res.data?.default_branch || 'main';
  return { repoName, defaultBranch, created };
}

async function putRepoFile(repoName, branch, filePath, content, message) {
  if (dryRun) return { status: 'dry-run' };
  const existing = await gh('GET', `repos/${OWNER}/${repoName}/contents/${encodePath(filePath)}?ref=${encodeURIComponent(branch)}`, {
    token: syncToken
  });
  let sha;
  if (existing.ok && existing.data?.sha) {
    const current = Buffer.from(String(existing.data.content || '').replace(/\n/g, ''), 'base64').toString('utf8');
    if (current === content) return { status: 'unchanged', path: filePath };
    sha = existing.data.sha;
  } else if (existing.status !== 404) {
    throw new Error(`GET ${repoName}/${filePath}: HTTP ${existing.status}`);
  }
  const put = await gh('PUT', `repos/${OWNER}/${repoName}/contents/${encodePath(filePath)}`, {
    token: syncToken,
    body: {
      message,
      content: Buffer.from(content, 'utf8').toString('base64'),
      branch,
      ...(sha ? { sha } : {})
    }
  });
  if (!put.ok) throw new Error(`PUT ${repoName}/${filePath}: HTTP ${put.status} ${JSON.stringify(put.data).slice(0, 200)}`);
  return { status: 'updated', path: filePath };
}

async function ensureFork(upstreamOwner, upstreamRepo, baseBranch, waitMs = 90000) {
  if (!syncToken) throw new Error('STORE_SYNC_TOKEN / TIZEN_MIRROR_TOKEN missing');
  let fork = await gh('GET', `repos/${OWNER}/${upstreamRepo}`, { token: syncToken });
  if (fork.status === 404) {
    if (dryRun) return { dryRun: true };
    const fr = await gh('POST', `repos/${upstreamOwner}/${upstreamRepo}/forks`, {
      token: syncToken,
      body: { default_branch_only: true }
    });
    if (!fr.ok && fr.status !== 422) {
      throw new Error(`fork ${upstreamOwner}/${upstreamRepo} failed: HTTP ${fr.status}`);
    }
  }
  const deadline = Date.now() + waitMs;
  let upstreamSha = '';
  const up = await gh('GET', `repos/${upstreamOwner}/${upstreamRepo}/git/ref/heads/${baseBranch}`, { token: syncToken });
  if (up.ok) upstreamSha = up.data?.object?.sha || '';
  while (Date.now() < deadline) {
    fork = await gh('GET', `repos/${OWNER}/${upstreamRepo}`, { token: syncToken });
    if (fork.ok) {
      const ref = await gh('GET', `repos/${OWNER}/${upstreamRepo}/git/ref/heads/${baseBranch}`, { token: syncToken });
      if (ref.ok) return { fork, baseSha: ref.data?.object?.sha || upstreamSha };
    }
    if (dryRun) return { dryRun: true, baseSha: upstreamSha };
    await sleep(3000);
  }
  throw new Error(`fork ${OWNER}/${upstreamRepo} not ready after ${Math.round(waitMs / 1000)}s`);
}

async function openUpstreamPr({ upstreamOwner, upstreamRepo, baseBranch = 'master', branchName, files, title, body, existingPath, forkWaitMs }) {
  if (dryRun) return { status: 'dry-run', detail: `would open PR ${OWNER}:${branchName} -> ${upstreamOwner}/${upstreamRepo}:${baseBranch}` };
  if (!syncToken) return { status: 'skipped', detail: 'needs STORE_SYNC_TOKEN / TIZEN_MIRROR_TOKEN' };
  if (existingPath) {
    const exists = await gh('GET', `repos/${upstreamOwner}/${upstreamRepo}/contents/${encodePath(existingPath)}`, { token: syncToken });
    if (exists.ok) return { status: 'skipped', detail: `${upstreamOwner}/${upstreamRepo}:${existingPath} already exists upstream` };
  }
  const prSearch = await gh('GET', `repos/${upstreamOwner}/${upstreamRepo}/pulls?head=${encodeURIComponent(`${OWNER}:${branchName}`)}&state=open`, { token: syncToken });
  if (prSearch.ok && Array.isArray(prSearch.data) && prSearch.data.length > 0) {
    return { status: 'skipped', detail: `PR already open: ${prSearch.data[0].html_url}`, prUrl: prSearch.data[0].html_url };
  }

  const { baseSha } = await ensureFork(upstreamOwner, upstreamRepo, baseBranch, forkWaitMs);
  // Create branch on fork if needed.
  const branchRef = await gh('GET', `repos/${OWNER}/${upstreamRepo}/git/ref/heads/${encodeURIComponent(branchName)}`, { token: syncToken });
  if (!branchRef.ok) {
    for (let attempt = 0; attempt < 8; attempt++) {
      const mk = await gh('POST', `repos/${OWNER}/${upstreamRepo}/git/refs`, {
        token: syncToken,
        body: { ref: `refs/heads/${branchName}`, sha: baseSha }
      });
      if (mk.ok || mk.status === 422) break;
      await sleep(2000);
    }
  }
  // Create blobs, tree, commit, update ref.
  const treeEntries = [];
  for (const f of files) {
    const blob = await gh('POST', `repos/${OWNER}/${upstreamRepo}/git/blobs`, {
      token: syncToken,
      body: { content: Buffer.from(f.content, 'utf8').toString('base64'), encoding: 'base64' }
    });
    if (!blob.ok) throw new Error(`blob upload failed: HTTP ${blob.status}`);
    treeEntries.push({ path: f.path, mode: '100644', type: 'blob', sha: blob.data.sha });
  }
  const tree = await gh('POST', `repos/${OWNER}/${upstreamRepo}/git/trees`, {
    token: syncToken,
    body: { base_tree: baseSha, tree: treeEntries }
  });
  if (!tree.ok) throw new Error(`tree create failed: HTTP ${tree.status}`);
  const commit = await gh('POST', `repos/${OWNER}/${upstreamRepo}/git/commits`, {
    token: syncToken,
    body: { message: title, tree: tree.data.sha, parents: [baseSha] }
  });
  if (!commit.ok) throw new Error(`commit create failed: HTTP ${commit.status}`);
  const upd = await gh('PATCH', `repos/${OWNER}/${upstreamRepo}/git/refs/heads/${encodeURIComponent(branchName)}`, {
    token: syncToken,
    body: { sha: commit.data.sha, force: true }
  });
  if (!upd.ok) throw new Error(`ref update failed: HTTP ${upd.status}`);
  const pr = await gh('POST', `repos/${upstreamOwner}/${upstreamRepo}/pulls`, {
    token: syncToken,
    body: { title, head: `${OWNER}:${branchName}`, base: baseBranch, body }
  });
  if (!pr.ok) throw new Error(`PR creation failed: HTTP ${pr.status} ${JSON.stringify(pr.data).slice(0, 200)}`);
  return { status: 'published', detail: pr.data.html_url, prUrl: pr.html_url };
}

async function publishObtainium({ release, repoMeta }) {
  if (!enabled('obtainium')) return;
  const apk = (release.assets || []).find((a) => a.name === 'EasyPlay.apk');
  const config = {
    id: 'app.easyplay.mobile',
    url: `https://github.com/${OWNER}/${REPO}`,
    author: OWNER,
    name: 'easyPLAY'
  };
  const deepLink = `https://apps.obtainium.imranr.dev/redirect?r=obtainium://app/${encodeURIComponent(JSON.stringify(config))}`;
  await fs.mkdir(path.join(OUT_DIR, 'obtainium'), { recursive: true });
  await fs.writeFile(path.join(OUT_DIR, 'obtainium', 'easyplay.json'), JSON.stringify(config, null, 2) + '\n');
  await fs.writeFile(path.join(OUT_DIR, 'obtainium', 'badge-url.txt'), deepLink + '\n');
  if (dryRun && apk) {
    record('Obtainium', 'prepared', 'local GitHub source configuration and badge generated; no listing submitted');
    return;
  }
  if (!apk) {
    record('Obtainium', 'warn', 'EasyPlay.apk missing from release; GitHub source still tracks release but APK absent');
    return;
  }
  const createdAt = Date.parse(repoMeta.created_at || '');
  const ageDays = Number.isFinite(createdAt) ? Math.floor((Date.now() - createdAt) / 86400000) : 0;
  const stars = Number(repoMeta.stargazers_count || 0);
  const eligible = stars >= 100 && ageDays >= 240;
  if (eligible) {
    const dirConfig = {
      config,
      icon: `https://raw.githubusercontent.com/${OWNER}/${REPO}/main/assets/icon-512.png`,
      categories: ['entertainment', 'video'],
      description: {
        en: 'Multi-platform open-source cinema media player, Stremio/Nuvio addon engine and IPTV.'
      }
    };
    try {
      const res = await openUpstreamPr({
        upstreamOwner: 'ImranR98',
        upstreamRepo: 'apps.obtainium.imranr.dev',
        baseBranch: 'main',
        branchName: `add-easyplay-${version}`,
        existingPath: 'public/data/apps/simple/app.easyplay.mobile.json',
        files: [{ path: 'public/data/apps/simple/app.easyplay.mobile.json', content: JSON.stringify(dirConfig, null, 2) + '\n' }],
        title: 'Add easyPLAY (app.easyplay.mobile)',
        body: `Adds easyPLAY Android app configuration.\n\n- Repository: https://github.com/${OWNER}/${REPO}\n- Version: ${version}\n- APK asset: EasyPlay.apk`
      });
      record('Obtainium', res.status === 'published' ? 'ok' : 'skipped', `deep link ready; directory PR ${res.detail}`);
    } catch (err) {
      record('Obtainium', 'warn', `deep link ready; directory PR failed: ${err.message}`);
    }
  } else {
    record(
      'Obtainium',
      'ok',
      `GitHub release (EasyPlay.apk) auto-tracked by Obtainium + one-click badge ready; crowdsourced directory auto-PR deferred until >=100 stars (now ${stars}) and >=8 months old (${ageDays}d)`
    );
  }
}

async function publishKomi({ repoMeta }) {
  if (!enabled('komi')) return;
  const current = Array.isArray(repoMeta.topics) ? repoMeta.topics : [];
  const merged = Array.from(new Set([...current, ...KOMI_TOPICS])).slice(0, 20);
  if (dryRun) {
    record('Komi Store', 'planned', `would sync ${merged.length} topics and request a refresh; no request sent`);
    return;
  }
  try {
    if (!dryRun) {
      const put = await gh('PUT', `repos/${OWNER}/${REPO}/topics`, {
        token: syncToken || ghToken,
        accept: 'application/vnd.github.mercy-preview+json',
        apiVersion: false,
        body: { names: merged }
      });
      if (!put.ok) throw new Error(`topics HTTP ${put.status}`);
    }
    const refresh = await releaseFetch('https://api.github-store.org/v1/repo/' + encodeURIComponent(OWNER) + '/' + encodeURIComponent(REPO) + '/refresh', {
      method: 'POST',
      headers: { Accept: 'application/json', 'User-Agent': 'easyplay-publish-stores' }
    });
    if (!refresh.ok && refresh.status !== 429) {
      throw new Error(`Komi API HTTP ${refresh.status}`);
    }
    const detail = refresh.ok ? 'indexed & refreshed via Komi Prism API' : 'Komi API cooldown (429); topics set, next crawler pass will index';
    record('Komi Store', 'ok', `topics synced (${merged.length}); ${detail}`);
  } catch (err) {
    // Never block release if third-party Komi API is temporarily unavailable; retain topic update result.
    record('Komi Store', 'warn', `topics attempted; Komi refresh warning: ${err.message}`);
  }
}

async function publishScoop({ hashes }) {
  if (!enabled('scoop')) return;
  const portable = `easyPLAY-${version}-win-x64-portable.exe`;
  const hash = hashes[portable];
  if (!hash) {
    record('Scoop', 'warn', `missing SHA256 for ${portable}`);
    return;
  }
  if (dryRun) {
    record('Scoop', 'planned', 'would prepare this channel; no changes submitted');
    return;
  }
  if (!syncToken) {
    record('Scoop', 'skipped', 'STORE_SYNC_TOKEN / TIZEN_MIRROR_TOKEN not configured');
    return;
  }
  const manifest = {
    version,
    description: 'easyPLAY — multi-platform open-source cinema media player, Stremio/Nuvio addon engine and IPTV.',
    homepage: 'https://mjyoke1111.github.io/EasyPlay/',
    license: 'MIT',
    architecture: {
      '64bit': {
        url: `https://github.com/${OWNER}/${REPO}/releases/download/${tag}/${portable}`,
        hash,
        bin: portable,
        shortcuts: [[portable, 'easyPLAY']]
      }
    },
    checkver: {
      github: `https://github.com/${OWNER}/${REPO}`
    },
    autoupdate: {
      architecture: {
        '64bit': {
          url: `https://github.com/${OWNER}/${REPO}/releases/download/v$version/easyPLAY-$version-win-x64-portable.exe`,
          hash: {
            url: '$baseurl/SHA256SUMS-windows.txt'
          }
        }
      }
    }
  };
  const { defaultBranch } = await ensureRepo('scoop-bucket', 'Scoop bucket for easyPLAY', 'https://github.com/mjyoke1111/EasyPlay');
  await putRepoFile('scoop-bucket', defaultBranch, 'bucket/easyplay.json', JSON.stringify(manifest, null, 2) + '\n', `release(${tag}): update scoop manifest for easyPLAY ${version}`);
  record('Scoop', 'ok', `bucket mjyoke1111/scoop-bucket updated (bucket/easyplay.json, v${version}) — scoop install easyplay`);
}

async function publishHomebrew({ hashes }) {
  if (!enabled('homebrew')) return;
  const dmgArm = `easyPLAY-${version}-mac-arm64.dmg`;
  const dmgIntel = `easyPLAY-${version}-mac-x64.dmg`;
  const shaArm = hashes[dmgArm];
  const shaIntel = hashes[dmgIntel];
  if (!shaArm || !shaIntel) {
    record('Homebrew', 'warn', 'missing macOS DMG checksums');
    return;
  }
  if (dryRun) {
    record('Homebrew', 'planned', 'would prepare this channel; no changes submitted');
    return;
  }
  if (!syncToken) {
    record('Homebrew', 'skipped', 'STORE_SYNC_TOKEN / TIZEN_MIRROR_TOKEN not configured');
    return;
  }
  const cask = `cask "easyplay" do
  arch arm: "arm64", intel: "x64"

  version "${version}"
  sha256 arm:   "${shaArm}",
         intel: "${shaIntel}"

  url "https://github.com/${OWNER}/${REPO}/releases/download/v#{version}/easyPLAY-#{version}-mac-#{arch}.dmg"
  name "easyPLAY"
  desc "Multi-platform open-source cinema media player, Stremio/Nuvio addon engine and IPTV"
  homepage "https://github.com/${OWNER}/${REPO}"

  livecheck do
    url :url
    strategy :github_latest
  end

  app "easyPLAY.app"

  zap trash: [
    "~/Library/Application Support/easyPLAY",
    "~/Library/Caches/app.easyplay.desktop",
    "~/Library/Caches/app.easyplay.desktop.ShipIt",
    "~/Library/Preferences/app.easyplay.desktop.plist",
    "~/Library/Saved Application State/app.easyplay.desktop.savedState",
  ]
end
`;
  const { defaultBranch } = await ensureRepo('homebrew-easyplay', 'Homebrew tap for easyPLAY', 'https://github.com/mjyoke1111/EasyPlay');
  await putRepoFile('homebrew-easyplay', defaultBranch, 'Casks/easyplay.rb', cask, `release(${tag}): update homebrew cask for easyPLAY ${version}`);
  let detail = `tap mjyoke1111/easyplay updated (brew install --cask mjyoke1111/easyplay/easyplay)`;
  if (process.env.HOMEBREW_UPSTREAM_PR === '1') {
    try {
      const res = await openUpstreamPr({
        upstreamOwner: 'Homebrew',
        upstreamRepo: 'homebrew-cask',
        baseBranch: 'main',
        branchName: `easyplay-${version}`,
        existingPath: 'Casks/e/easyplay.rb',
        files: [{ path: 'Casks/e/easyplay.rb', content: cask }],
        title: `easyplay ${version}`,
        body: `New cask for easyPLAY ${version}: https://github.com/${OWNER}/${REPO}`,
        forkWaitMs: 120000
      });
      detail += `; upstream PR ${res.status}: ${res.detail}`;
    } catch (err) {
      detail += `; upstream PR warning: ${err.message}`;
    }
  }
  record('Homebrew', 'ok', detail);
}

async function publishWinget({ hashes, release }) {
  if (!enabled('winget')) return;
  const installerName = `easyPLAY-${version}-win-x64.exe`;
  const sha = hashes[installerName];
  if (!sha) {
    record('WinGet', 'warn', `missing SHA256 for ${installerName}`);
    return;
  }
  if (dryRun) {
    record('WinGet', 'planned', 'would prepare this channel; no changes submitted');
    return;
  }
  if (!syncToken) {
    record('WinGet', 'skipped', 'STORE_SYNC_TOKEN / TIZEN_MIRROR_TOKEN not configured');
    return;
  }
  const date = (release.published_at || new Date().toISOString()).slice(0, 10);
  const relUrl = `https://github.com/${OWNER}/${REPO}/releases/download/${tag}/${installerName}`;
  const verYaml = `# Created by easyPLAY publish-stores
# yaml-language-server: $schema=https://aka.ms/winget-manifest.version.1.28.0.schema.json
PackageIdentifier: ${WINGET_ID}
PackageVersion: ${version}
DefaultLocale: en-US
ManifestType: version
ManifestVersion: 1.28.0
`;
  const instYaml = `# Created by easyPLAY publish-stores
# yaml-language-server: $schema=https://aka.ms/winget-manifest.installer.1.28.0.schema.json
PackageIdentifier: ${WINGET_ID}
PackageVersion: ${version}
InstallerType: nullsoft
InstallerLocale: en-US
Installers:
- Architecture: x64
  Scope: user
  InstallerUrl: ${relUrl}
  InstallerSha256: ${sha.toUpperCase()}
  InstallerSwitches:
    Silent: /S
    SilentWithProgress: /S
ReleaseDate: ${date}
ManifestType: installer
ManifestVersion: 1.28.0
`;
  const locYaml = `# Created by easyPLAY publish-stores
# yaml-language-server: $schema=https://aka.ms/winget-manifest.defaultLocale.1.28.0.schema.json
PackageIdentifier: ${WINGET_ID}
PackageVersion: ${version}
PackageLocale: en-US
Publisher: easyPLAY
PublisherUrl: https://github.com/${OWNER}/${REPO}
Author: ${WINGET_PUBLISHER}
PackageName: ${WINGET_PACKAGE_NAME}
PackageUrl: https://mjyoke1111.github.io/EasyPlay/
License: MIT
LicenseUrl: https://github.com/${OWNER}/${REPO}/blob/main/LICENSE
ShortDescription: Multi-platform open-source cinema media player, Stremio/Nuvio addon engine and IPTV.
Description: easyPLAY is a multi-platform media player and self-hosted Stremio/Nuvio addon engine with Debrid, IPTV, Smart TV, mobile, desktop and web support.
Tags:
- media-player
- video-player
- streaming
- iptv
- stremio
- debrid
ManifestType: defaultLocale
ManifestVersion: 1.28.0
`;
  const folder = `manifests/m/${OWNER}/${WINGET_PACKAGE_NAME}/${version}`;
  try {
    const res = await openUpstreamPr({
      upstreamOwner: 'microsoft',
      upstreamRepo: 'winget-pkgs',
      baseBranch: 'master',
      branchName: `easyplay-${version}`,
      existingPath: `${folder}/${WINGET_ID}.yaml`,
      files: [
        { path: `${folder}/${WINGET_ID}.yaml`, content: verYaml },
        { path: `${folder}/${WINGET_ID}.installer.yaml`, content: instYaml },
        { path: `${folder}/${WINGET_ID}.locale.en-US.yaml`, content: locYaml }
      ],
      title: `${WINGET_ID} ${version}`,
      body: `Automated WinGet manifest update for easyPLAY ${version}.\n\n- Release: ${release.html_url}\n- Installer: ${installerName}\n- SHA256: ${sha}`,
      forkWaitMs: 120000
    });
    record('WinGet', res.status === 'published' ? 'ok' : 'skipped', res.detail);
  } catch (err) {
    record('WinGet', 'warn', `upstream PR warning: ${err.message}`);
  }
}

async function publishAppImageHub() {
  if (!enabled('appimagehub')) return;
  if (dryRun) {
    record('AppImageHub', 'planned', 'would prepare this channel; no changes submitted');
    return;
  }
  if (!syncToken) {
    record('AppImageHub', 'skipped', 'STORE_SYNC_TOKEN / TIZEN_MIRROR_TOKEN not configured');
    return;
  }
  try {
    const res = await openUpstreamPr({
      upstreamOwner: 'AppImage',
      upstreamRepo: 'appimage.github.io',
      baseBranch: 'master',
      branchName: `add-easyplay-${version}`,
      existingPath: 'data/easyplay',
      files: [{ path: 'data/easyplay', content: `https://github.com/${OWNER}/${REPO}\n` }],
      title: 'Add easyPLAY AppImage',
      body: `Adds the easyPLAY AppImage repository (https://github.com/${OWNER}/${REPO}) to AppImageHub.`,
      forkWaitMs: 120000
    });
    record('AppImageHub', res.status === 'published' ? 'ok' : 'skipped', res.detail);
  } catch (err) {
    record('AppImageHub', 'warn', err.message);
  }
}

async function prepareAurAndChoco({ hashes, release }) {
  const appimageX64 = `easyPLAY-${version}-linux-x86_64.AppImage`;
  const appimageArm = `easyPLAY-${version}-linux-arm64.AppImage`;
  const shaX64 = hashes[appimageX64];
  const shaArm = hashes[appimageArm];
  if (shaX64 && shaArm) {
    const pkgbuild = `# Maintainer: mjyoke1111
pkgname=easyplay-bin
pkgver=${version}
pkgrel=1
pkgdesc="Multi-platform open-source cinema media player, Stremio/Nuvio addon engine and IPTV"
arch=('x86_64' 'aarch64')
url="https://github.com/${OWNER}/${REPO}"
license=('MIT')
depends=('gtk3' 'nss' 'libxss' 'alsa-lib' 'at-spi2-core' 'libnotify' 'xdg-utils')
optdepends=('fuse2: AppImage runtime')
provides=('easyplay')
conflicts=('easyplay')
options=('!strip' '!debug')
source_x86_64=("https://github.com/${OWNER}/${REPO}/releases/download/${tag}/${appimageX64}")
source_aarch64=("https://github.com/${OWNER}/${REPO}/releases/download/${tag}/${appimageArm}")
sha256sums_x86_64=('${shaX64}')
sha256sums_aarch64=('${shaArm}')

package() {
  install -d "\${pkgdir}/opt/easyplay" "\${pkgdir}/usr/bin" "\${pkgdir}/usr/share/applications"
  install -m755 "\${srcdir}/${appimageX64}" "\${pkgdir}/opt/easyplay/easyplay.AppImage"
  ln -s /opt/easyplay/easyplay.AppImage "\${pkgdir}/usr/bin/easyplay"
  cat > "\${pkgdir}/usr/share/applications/easyplay.desktop" <<EOF
[Desktop Entry]
Name=easyPLAY
Exec=/usr/bin/easyplay %U
Type=Application
Terminal=false
Categories=AudioVideo;Player;
EOF
}
`;
    const srcinfo = `pkgbase = easyplay-bin
\tpkgdesc = Multi-platform open-source cinema media player, Stremio/Nuvio addon engine and IPTV
\tpkgver = ${version}
\tpkgrel = 1
\turl = https://github.com/${OWNER}/${REPO}
\tarch = x86_64
\tarch = aarch64
\tlicense = MIT
\tprovides = easyplay
\tconflicts = easyplay
\tdepends = gtk3
\tdepends = nss
\tdepends = libxss
\tdepends = alsa-lib
\tdepends = at-spi2-core
\tdepends = libnotify
\tdepends = xdg-utils
\toptdepends = fuse2: AppImage runtime
\toptions = !strip
\toptions = !debug
\tsource_x86_64 = ${appimageX64}
\tsha256sums_x86_64 = ${shaX64}
\tsource_aarch64 = ${appimageArm}
\tsha256sums_aarch64 = ${shaArm}

pkgname = easyplay-bin
`;
    await fs.mkdir(path.join(OUT_DIR, 'aur'), { recursive: true });
    await fs.writeFile(path.join(OUT_DIR, 'aur', 'PKGBUILD'), pkgbuild);
    await fs.writeFile(path.join(OUT_DIR, 'aur', '.SRCINFO'), srcinfo);
  }
  const installerName = `easyPLAY-${version}-win-x64.exe`;
  const sha = hashes[installerName];
  if (sha) {
    const nuspec = `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://schemas.microsoft.com/packaging/2015/06/nuspec.xsd">
  <metadata>
    <id>easyplay</id>
    <version>${version}</version>
    <title>easyPLAY</title>
    <authors>easyPLAY contributors</authors>
    <owners>mjyoke1111</owners>
    <projectUrl>https://github.com/${OWNER}/${REPO}</projectUrl>
    <licenseUrl>https://github.com/${OWNER}/${REPO}/blob/main/LICENSE</licenseUrl>
    <requireLicenseAcceptance>false</requireLicenseAcceptance>
    <description>Multi-platform open-source cinema media player, Stremio/Nuvio addon engine and IPTV.</description>
    <tags>easyplay media-player video-player streaming iptv stremio</tags>
  </metadata>
</package>
`;
    const chocoInstall = `$ErrorActionPreference = 'Stop'
$url64 = 'https://github.com/${OWNER}/${REPO}/releases/download/${tag}/${installerName}'
$packageArgs = @{
  packageName    = 'easyplay'
  fileType       = 'exe'
  url64bit       = $url64
  checksum64     = '${sha.toUpperCase()}'
  checksumType64 = 'sha256'
  silentArgs     = '/S'
  validExitCodes = @(0, 3010, 1641)
}
Install-ChocolateyPackage @packageArgs
`;
    await fs.mkdir(path.join(OUT_DIR, 'chocolatey', 'tools'), { recursive: true });
    await fs.writeFile(path.join(OUT_DIR, 'chocolatey', 'easyplay.nuspec'), nuspec);
    await fs.writeFile(path.join(OUT_DIR, 'chocolatey', 'tools', 'chocolateyInstall.ps1'), chocoInstall);
  }
  record('AUR', shaX64 && shaArm ? 'prepared' : 'blocked', shaX64 && shaArm ? 'local package recipes generated' : 'missing AppImage checksums');
  record('Chocolatey', sha ? 'prepared' : 'blocked', sha ? 'local package recipes generated' : 'missing Windows installer checksum');
}

async function main() {
  const ctx = await loadReleaseContext();
  await fs.mkdir(OUT_DIR, { recursive: true });
  const steps = [
    ['obtainium', () => publishObtainium(ctx)],
    ['komi', () => publishKomi(ctx)],
    ['scoop', () => publishScoop(ctx)],
    ['homebrew', () => publishHomebrew(ctx)],
    ['winget', () => publishWinget(ctx)],
    ['appimagehub', () => publishAppImageHub(ctx)],
    ['package-recipes', async () => {
      if (enabled('aur') || enabled('chocolatey')) await prepareAurAndChoco(ctx);
    }]
  ];
  for (const [name, fn] of steps) {
    if (!enabled(name) && name !== 'package-recipes') continue;
    try {
      await fn();
    } catch (err) {
      record(name, 'fail', err.message);
    }
  }
  broker.report.summary = broker.summary;
  await fs.writeFile(path.join(OUT_DIR, 'store-publish-report.json'), JSON.stringify(broker.report, null, 2) + '\n');
  if (process.env.GITHUB_STEP_SUMMARY) {
    await fs.appendFile(process.env.GITHUB_STEP_SUMMARY, `## easyPLAY ${tag} — Multi-Store Publishing\n\n${broker.summary.join('\n')}\n\n`);
  }
  console.log(`\nStore publishing completed for ${tag} (report: dist-stores/store-publish-report.json)`);
}

main().catch((err) => {
  console.error(`[FATAL] ${err.stack || err.message}`);
  process.exitCode = 1;
});
