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

1. **Use the CI workflow** — tag a release (`git tag v3.9.10 && git push --tags`) and
   collect the artifacts from the Actions run (NSIS/Portable `.exe`, DMG/ZIP, `x64`/`arm64` AppImage/`.deb`, Rust `.node` prebuilds, `EasyPlay.apk` / `EasyPlay-debug.apk`, `EasyPlay-ios-simulator.zip`, `EasyPlay.wgt`, `EasyPlay-BYO.wgt`, `app.easyplay.tv_*.ipk`, `easyplay-webos.zip`, plus `ghcr.io/mjyoke1111/easyplay:v3.9.10` and automatic single-asset `EasyPlay-Tizen.wgt` mirroring to `mjyoke1111/EasyPlay-Tizen`).
2. Add a Defender exclusion for the repo's `node_modules` folder, then retry
   `npx electron-builder --linux AppImage` — verified failing only at the AV rename.
3. Build on a Linux box/WSL2: `npm install && npm run build && npx electron-builder --linux AppImage`.

DMG additionally requires macOS for signing/quartz regardless of the AV question —
that is an electron-builder platform rule, not fixable from Windows.

## TV packages

`EasyPlay.wgt`, `EasyPlay-BYO.wgt` (Apps2Samsung BYO), and `easyplay-webos/` (LG) build on any OS and carry the classic `file://` ES2017 TV bundle. Signing and first-install steps: see [docs/TV-VERIFY.md](TV-VERIFY.md), [docs/BUILD-TV.md](BUILD-TV.md), and [docs/TESTING.md](TESTING.md).
