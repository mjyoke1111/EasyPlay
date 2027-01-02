# Packaging Notes (Multiplatform Releases)

## What builds where

| Target | Where | Status |
|---|---|---|
| Windows NSIS + Portable (`.exe`) | Windows (`npm run dist:desktop`) | Works — but see the antivirus note below |
| Linux AppImage + `.deb` (`x64` & `arm64`) | **Linux/CI** (`release.yml` workflow) | Cross-building from Windows fails (see below) |
| macOS DMG + ZIP (`arm64` + `x64`) | **macOS/CI** (`release.yml` workflow) | Needs a macOS runner (signing + quartz) |
| Standalone Rust N-API prebuilds (`.node`) | Native runners (`release.yml`) | `win32-x64`, `linux-x64`, `linux-arm64`, `darwin-arm64`, `darwin-x64` |
| Android APK (Phone / Android TV / Fire TV) | Any OS with JDK 17 + Android SDK / CI (`release.yml`) | Signed Release `EasyPlay.apk` (with keystore secret) or `EasyPlay-debug.apk` |
| iOS Release simulator archive (`.zip`) | **macOS/CI** (`release.yml` workflow) | Unsigned Release `EasyPlay-ios-simulator.zip` via Xcode |
| Samsung TV `.wgt` (`EasyPlay.wgt` & `EasyPlay-BYO.wgt`) | Any OS (`npm run build:tizen` / `node scripts/build-tizen.mjs --byo`) | ✅ verified — personal sideload or public Apps2Samsung BYO |
| LG TV package (`app.easyplay.tv_*.ipk` & `easyplay-webos.zip`) | Any OS (`npm run build:webos` / `ares-package`) | ✅ verified — `.ipk` packaged automatically in CI |
| Multi-arch Docker image (`linux/amd64`, `linux/arm64`) | CI (`release.yml`) / local `docker build` | Published to `ghcr.io/mjyoke1111/easyplay` with 34-op Rust N-API + `tini` |

`release.yml` (GitHub Actions) builds all desktop targets **on native runners** (`windows-latest`, `ubuntu-latest`, `ubuntu-24.04-arm`, `macos-15-intel` cross-compiling `arm64`+`x64`), Android & iOS mobile builds, all Smart TV packages (`EasyPlay.wgt`, `EasyPlay-BYO.wgt`, `app.easyplay.tv_*.ipk`, `easyplay-webos.zip`), standalone Rust N-API `.node` binaries, and multi-arch GHCR Docker images on every `v*` tag — then atomically verifies checksums (`SHA256SUMS.txt` + `SHA256SUMS-*.txt`) before publishing.

## The Windows cross-build limitation (documented, not a bug in easyPLAY)

Attempting `npx electron-builder --linux AppImage` on Windows was tried repeatedly
(10+ runs). electron-builder's "installing production dependencies" step re-runs npm
reify for every app-builder platform binary; Windows Defender holds the freshly
touched `node_modules/app-builder-bin/linux/arm/app-builder` ELF open, so the nested
npm dies with `EBUSY` on the same rename each time (three different root causes were
hit and fixed along the way: missing `app-builder-bin` install, blocked `microtime`
install script, stale staging dirs — all resolved; the AV lock remains).

Workarounds, in order of preference:

1. **Use the CI workflow** — tag a release (`git tag v3.10.0 && git push --tags`) and
   collect the artifacts from the Actions run (NSIS/Portable `.exe`, DMG/ZIP, `x64`/`arm64` AppImage/`.deb`, Rust `.node` prebuilds, `EasyPlay.apk` / `EasyPlay-debug.apk`, `EasyPlay-ios-simulator.zip`, `EasyPlay.wgt`, `EasyPlay-BYO.wgt`, `app.easyplay.tv_*.ipk`, `easyplay-webos.zip`, plus `ghcr.io/mjyoke1111/easyplay:v3.10.0` and automatic single-asset `EasyPlay-Tizen.wgt` mirroring to `mjyoke1111/EasyPlay-Tizen`).
2. Add a Defender exclusion for the repo's `node_modules` folder, then retry
   `npx electron-builder --linux AppImage` — verified failing only at the AV rename.
3. Build on a Linux box/WSL2: `npm install && npm run build && npx electron-builder --linux AppImage`.

DMG additionally requires macOS for signing/quartz regardless of the AV question —
that is an electron-builder platform rule, not fixable from Windows.

## TV packages

`EasyPlay.wgt`, `EasyPlay-BYO.wgt` (Apps2Samsung BYO), and `easyplay-webos/` (LG) build on any OS and carry the classic `file://` ES2017 TV bundle. Signing and first-install steps: see [docs/TV-VERIFY.md](TV-VERIFY.md), [docs/BUILD-TV.md](BUILD-TV.md), and [docs/TESTING.md](TESTING.md).

## Automated Multi-Store Publishing (every `v*` tag push)

Every release tag push runs **`release.yml` → `publish-stores`** (`.github/workflows/publish-stores.yml` + `scripts/publish-stores.mjs`) after the GitHub Release is published. No release is considered complete while it is GitHub-only. The job reads the published release's `SHA256SUMS-*.txt` assets and publishes/distributes automatically:

| Store / Directory | Platforms | Automatic action on every release | Secret / requirement |
|---|---|---|---|
| **GitHub Releases** | All | Builds 38 assets, verifies checksums, publishes Release | `GITHUB_TOKEN` (built in) |
| **GHCR Docker** | Linux `amd64` + `arm64` | Multi-arch image tags `:<tag>`, `:<version>`, `:latest` | `GITHUB_TOKEN` (built in) |
| **EasyPlay-Tizen / Apps2Samsung** | Samsung Tizen | Mirrors `EasyPlay-BYO.wgt` → `EasyPlay-Tizen.wgt` and publishes strict single-asset Release | `TIZEN_MIRROR_TOKEN` |
| **Obtainium** | Android | GitHub Release `EasyPlay.apk` is auto-tracked; one-click `obtainium://app` badge/deep-link is generated. Crowdsourced directory PR opens automatically once repo has ≥100 stars & ≥8 months age | No secret for badge; `STORE_SYNC_TOKEN` for directory PR |
| **Komi Store** | Android · Windows · macOS · Linux | **Live & indexed (`v3.16.0` refresh pending — upstream Komi API returned HTTP 502; prior index `v3.15.0`)**. Syncs platform topics (`android-app`, `windows`, `windows-app`, `macos`, `linux`, `electron`, …) and calls `POST /v1/repo/mjyoke1111/EasyPlay/refresh` on every release | No secret (public API) |
| **Scoop bucket** | Windows | **Live**. Updates `mjyoke1111/scoop-bucket` → `bucket/easyplay.json` with `shortcuts`, `checkver`, `autoupdate`, and `scoop-bucket` repo topic (`scoop install easyplay`) | `STORE_SYNC_TOKEN` |
| **Homebrew tap** | macOS | **Live**. Updates `mjyoke1111/homebrew-easyplay` → `Casks/easyplay.rb` with `livecheck`, `zap trash`, and `homebrew-tap` repo topic (`brew install --cask mjyoke1111/easyplay/easyplay`). Upstream `Homebrew/homebrew-cask` requires a human-template PR | `STORE_SYNC_TOKEN` |
| **WinGet** | Windows | **Under review** — [PR #526108](https://github.com/microsoft/winget-pkgs/pull/526108) opened for `v3.16.0`; earlier #525124, #525053 and #525001 covered prior releases and #523513 established the Microsoft CLA. Generates `mjyoke1111.easyPLAY` manifests on every release | `STORE_SYNC_TOKEN` (classic PAT, fork created automatically) |
| **AppImageHub** | Linux | **Live** — [appimage.github.io/easyplay](https://appimage.github.io/easyplay/) (merged via [PR #14569](https://github.com/AppImage/appimage.github.io/pull/14569)); catalog tracks GitHub Releases | `STORE_SYNC_TOKEN` |
| **AM / AppMan** | Linux (`x64` + `arm64`) | **Live** — [PR #3263](https://github.com/ivan-hc/AM/pull/3263) merged (AM v3.6 AppImage install/update scripts for both `x86_64` and `aarch64`); `am -i easyplay` | Auto-tracks GitHub Releases |
| **FlatPark** | Linux | **Under review** — [Issue #2559](https://github.com/flatpark/flatpark/issues/2559) | External review |
| **Docker Hub mirror** | Docker | Mirrors multi-arch GHCR image to `docker.io/<user>/easyplay:latest` | `DOCKERHUB_USERNAME`, `DOCKERHUB_TOKEN` |
| **AUR** | Arch Linux | Pushes generated `PKGBUILD` + `.SRCINFO` for `easyplay-bin` to `aur.archlinux.org` | `AUR_SSH_PRIVATE_KEY` |
| **Chocolatey** | Windows | Packs and pushes `easyplay.<version>.nupkg` | `CHOCOLATEY_API_KEY` |
| **Google Play** | Android | Uploads `EasyPlay.apk` to production track | `GOOGLE_PLAY_SERVICE_ACCOUNT_JSON` |
| **F-Droid / IzzyOnDroid** | Android | One-time inclusion submission needed (below); after acceptance, both auto-update from GitHub Releases | External maintainer review / GitLab account |
| **Flathub · Snapcraft** | Linux | Requires a new Flathub/Snapcraft package submission and store credentials | External account / review |
| **Amazon Appstore · Huawei AppGallery · Samsung Galaxy Store** | Android / TV | Requires developer-account upload or store API credentials | External seller account |
| **Apple App Store · Mac App Store** | iOS / macOS | Requires paid Apple Developer signing + App Store Connect API key | `APPLE_*` + App Store Connect |
| **Samsung TV Seller Store · LG Content Store** | Tizen / webOS | Manual seller account submission using `EasyPlay.wgt` and `.ipk` from each release | External partner account |
| **Morphe** | — | **Not a store.** Morphe is a ReVanced-style APK patcher for YouTube/YouTube Music/Reddit (`morphe.software`); easyPLAY is an app, not a patch, so it cannot be published there | N/A |

### Required / optional repository secrets

Set under **Settings → Secrets and variables → Actions**:

- `STORE_SYNC_TOKEN` — classic PAT (`repo` + `workflow` scopes) owned by `mjyoke1111`; enables Scoop bucket, Homebrew tap, and upstream store PRs (WinGet, AppImageHub, Obtainium directory).
- `TIZEN_MIRROR_TOKEN` — same PAT; enables the strict single-asset `EasyPlay-Tizen` mirror.
- Optional: `DOCKERHUB_USERNAME` + `DOCKERHUB_TOKEN`, `AUR_SSH_PRIVATE_KEY`, `CHOCOLATEY_API_KEY`, `GOOGLE_PLAY_SERVICE_ACCOUNT_JSON`. Each optional job activates automatically when its secret exists.

### Manual one-time store submissions (after which push releases are automatic)

1. **Homebrew official cask:** submit one human-authored PR using Homebrew's PR template to `Homebrew/homebrew-cask` (audit/install/uninstall must be run on macOS). The automatic `mjyoke1111/homebrew-easyplay` tap works immediately on every release.
2. **WinGet CLA:** comment `@microsoft-github-policy-service agree` once on the open `microsoft/winget-pkgs` PR (e.g. `#523513`) after reviewing it; subsequent tag pushes create manifest PRs automatically.
3. **Obtainium crowdsourced directory:** badge/deep-link works immediately; the directory PR auto-opens once the repo reaches ≥100 stars and is ≥8 months old.
4. **F-Droid:** submit the app metadata/recipe MR to `fdroiddata` (requires FOSS build recipe). After merge, F-Droid builds each new version tag automatically.
5. **IzzyOnDroid:** open the inclusion request on IzzyOnDroid's GitLab issue tracker pointing to `https://github.com/mjyoke1111/EasyPlay/releases`; it auto-updates from GitHub Releases (APK is already attached to tagged releases).
6. **Flathub & Snapcraft:** submit a manifest once (store review); subsequent releases are updated via their auto-update PR/build bots.
7. **Google Play / Amazon / Huawei / Samsung Galaxy Store / Apple / Samsung TV Seller / LG Content Store:** developer accounts and API credentials are required; once their secrets exist, the gated workflow jobs publish each tagged release automatically.
8. **Morphe:** not applicable — patcher only, not a distribution store.
