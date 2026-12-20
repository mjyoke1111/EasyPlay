# Testing, Benchmarks & 7-Platform Real OS Emulator Verification

**easyPLAY** treats multiplatform reliability as a release blocker, not an afterthought. Every push and pull request runs automated unit, security, parity, packaging, and **real hardware-accelerated OS emulator** verification across all 7 target platforms on public GitHub Actions runners.

---

## 1. Continuous Verification Matrix (GitHub Actions)

### Workflow A — Core CI (`.github/workflows/ci.yml` · 4 Jobs)

| Job | Runner | What It Verifies |
| :--- | :--- | :--- |
| **1. Rust N-API (fmt, clippy, test)** | `ubuntu-latest` | `cargo fmt --check`, `cargo clippy --all-targets -- -D warnings` (`0` warnings), and **`124/124`** Rust unit tests across all 34 native ops |
| **2. Node, Server, UI, Desktop & Smart TV** | `ubuntu-latest` | Full monorepo build, compiled Rust `.node` build, `tsc --noEmit`, unit tests in **both** native Rust & `EASYPLAY_DISABLE_NATIVE=1` pure-JS modes, Rust-vs-JS parity fuzzing, `check:versions`, `check:docs`, `audit:deps`, `electron-builder` v27 config validation, and strict Smart TV verification (`EasyPlay.wgt`, `EasyPlay-BYO.wgt`, `easyplay-webos/`) |
| **3. Android Unit Tests, APK & iOS Manifest Check** | `ubuntu-latest` | `AndroidManifest.xml`, iOS `Info.plist`, & `PrivacyInfo.xcprivacy` validation; Capacitor Android sync; **`14` Android JVM JUnit 4 test classes (`94` tests)** via `./gradlew testDebugUnitTest`; `assembleDebug` APK + `aapt2 dump badging` Leanback TV verification |
| **4. Docker Build & `/api/health` Smoke** | `ubuntu-latest` | Multi-stage Docker image build (Rust N-API + Node + Chromium + `ffmpeg` + `tini`), live container startup, and `/api/health` readiness check |

### Workflow B — Real OS Emulators & End-User Journeys (`.github/workflows/emulator-e2e.yml` · 7 Jobs)

| # | Job | Real OS / Runtime | Verified End-to-End Checks |
| :- | :--- | :--- | :--- |
| **1** | **Real Android 14 Phone Emulator (KVM)** | Android 14 (API 34) `google_apis` x86_64 KVM (`scripts/e2e-android-emulator.sh`) | Runs `./gradlew connectedDebugAndroidTest` real-OS instrumentation tests (6.5s FGS watchdog soak, 10x play/pause race, landscape fullscreen & 5x rapid toggle keeping single `MainActivity`, `CustomView` reparenting, JS bridge pause/resume), then installs R8-minified Release APK (`EasyPlay.apk`), verifies live `LocalProxyServer` `/api/health`, Capacitor WebView `Sec-Fetch-Site: cross-site` `/api/fetch` `"The Matrix"` `200`, live SSRF IMDS & evil cross-site `403`, `StremioHost` `/stremio/manifest.json`, valid + malicious `stremio://` & `nuvio://` intents, hardware `user_rotation` stress with PID identity check, screenshots, and `0` crashes/FGS exceptions/signals/ANRs in `logcat` |
| **2** | **Real Android TV Emulator (KVM Leanback)** | Android TV 14 Leanback KVM (`scripts/e2e-android-emulator.sh`) | Installs & launches R8-minified Leanback TV Release APK, verifies `LocalProxyServer`, SSRF `403`, hardware D-Pad remote keys (`DPAD_RIGHT`/`DOWN`/`CENTER`), 10-foot screenshots, and `0` crashes/ANRs |
| **3** | **Real Tizen 10.0 OS Emulator (KVM)** | Official Tizen Studio 6.1 + `TIZEN-10.0-Emulator` x86_64 KVM (`scripts/e2e-tizen-emulator.sh`) | Signs **unmodified** production `EasyPlay.wgt` & `EasyPlay-BYO.wgt` with Tizen Studio's 2032 Public CA over headless `gnome-keyring`, boots Tizen 10.0 KVM VM, installs both `.wgt` packages (`pkgid EasyPlayTV`), launches `EasyPlayTV.EasyPlay` inside Chromium EFL WRT, drives D-Pad keys, captures 1080p screenshots, and archives `dlog` |
| **4** | **Real LG webOS 2.28.0 TV OS Emulator (KVM)** | Official LG webOS OSE `2.28.0` `qemux86-64` KVM + `virtio-vga-gl` (`scripts/e2e-webos-emulator.sh`) | Packages `app.easyplay.tv_3.9.10_all.ipk` with `@webos-tools/cli`, boots real webOS 2.28.0 (`0` failed systemd units), installs via `ares-install`, launches in `WebAppManager` (`Chromium 120`), inspects live DOM/JS via CDP (`window.webOS`, `PalmSystem`, `webOSSystem`, `EasyPlayTvNative.platform === "webos"`, `.is-tv`, `overflowX === 0`), drives QMP D-Pad keys, and captures screenshots |
| **5** | **Real Windows Desktop Electron GUI E2E** | `windows-latest` + native `win32-x64` Rust N-API (`scripts/smoke-desktop.mjs`) | Builds native 34-op Rust binary, launches real Electron desktop window, passes all 16 GUI + `contextIsolation` + fullscreen IPC + SSRF IPC block + `SITE_PARTITION` loopback block + live HLS capture checks |
| **6** | **Real macOS Desktop GUI & Real iOS Simulator** | `macos-15-intel` (`x64`) + Xcode iOS 18.x Simulator | Builds native `darwin-x64` Rust binary + passes 16/16 macOS Electron GUI checks (`release.yml` ships both `arm64` & `x64`); compiles `Release` iOS Simulator `App.app`, boots iPhone Simulator, verifies live `LocalIosProxy` `/api/health` + SSRF IMDS `403`, valid + malicious `stremio://`/`nuvio://` deep-links, screenshots, and `0` `.ips` crash reports |
| **7** | **Smart TV `file://`, 6 End-User Journeys, Web/Mobile & Live Playback** | `ubuntu-latest` + Chromium | Runs `smoke:tv` (**25 checks**: Tizen BYO + webOS `file://` `Origin: null` + PNA CORS + 26 remote keys), `smoke:journeys` (**6 end-user UX journeys / 22 checks**: live OpenSubtitles v3, 1-click `#/import` → Debrid `infoHash` + sandboxed Nuvio JS → `<video>` + multi-subs, themes + Arabic RTL + TV D-Pad + 390px mobile, Multi-Profile/Kids, IPTV M3U/EPG, zero-server Standalone), `smoke:site` (**158** Web + 12-route Mobile checks), and `smoke:live` (**18** live internet HLS/DASH/MPEG-TS/download/WebVTT checks) |

> **Note on Samsung commercial TV certificates:** Starting with Samsung TV Extension `7.0.1+`, the commercial `TV-SAMSUNG-Public-Emulator` image strictly requires an interactive Samsung Account OAuth distributor certificate (`cert-add-on`). In headless CI, `scripts/e2e-tizen-emulator.sh` uses Samsung/Tizen's official `TIZEN-10.0-Emulator` image (which trusts Tizen Studio's 2032 Public CA chain) to verify real `.wgt` signing, installation, WRT launch, D-Pad navigation, and runtime stability without storing private credentials in CI.

> **End-User Emulator Expansion Roadmap:** Phase 1 proves real OS boot, packaging/signing, install, native bridge detection, security/SSRF/deep-link enforcement, and basic navigation across all 7 platforms. Workflow C below adds the autonomous multi-persona end-user QA layer across every shipped surface; see [docs/ROADMAP.md](ROADMAP.md) for ongoing expansion notes.

### Workflow C — Autonomous Cloud End-User Agent QA (`../.github/workflows/end-user-agent-qa.yml`)

Runs on every pull request, manual dispatch, and twice-weekly schedule (`cron: '17 5 * * 1,4'`) without modifying or weakening Workflows A or B:

- **Web & PWA Persona Matrix (`web-agent-matrix`):** Runs headless **Chromium, Firefox, and WebKit** end-user personas across Desktop (`1440×900`), Mobile Touch Arabic RTL (`390×844`, `dir="rtl"`), Tablet Standalone PWA (`820×1180` zero-server), Keyboard-Only + `200%` Text Scale + `reducedMotion`, Flaky/Offline Network Recovery, Daylight light-theme contrast auditing, Title cast portraits + person filmography, Playback + Watch Party Lounge 6-shape overlay, Back/Forward history, and 10-foot TV `file://` D-pad (`scripts/agent-qa/web-persona-agent.mjs`).
- **Desktop Electron Personas (`desktop-agent-matrix`, `desktop-macos-agent`):** Drives live Electron windows on Linux (Xvfb), Windows, and macOS (`scripts/agent-qa/desktop-persona-agent.mjs`), auditing preload IPC, fullscreen sync, `Ctrl+K` Command Palette, Daylight contrast, and Arabic RTL.
- **Android 14 Phone & Android TV 14 KVM (`android-agent-matrix`):** Pairs `callstack/agent-device` accessibility snapshots, `mobile-dev-inc/maestro` declarative touch journeys, live Android WebView DevTools CDP audits (`scripts/agent-qa/android-webview-cdp-audit.mjs`), OS `font_scale=1.35`, rotation, screen recordings, and deep-links (`scripts/agent-qa/android-agent.sh`).
- **iOS Simulator & Smart TV OS KVM (`ios-simulator-agent`, `smart-tv-os-agent`):** Exercises `agent-device` + `maestro` on Xcode iOS Simulator (`scripts/agent-qa/ios-agent.sh`) plus 10-foot D-pad / CDP journeys on real LG webOS `2.28.0` KVM and Samsung Tizen `10.0` KVM (`scripts/agent-qa/smart-tv-os-agent.sh`).
- **Server CLI & API + Optional Vision-LLM (`api-cli-agent`, `midscene-vision-agent`):** Operates the CLI binary & Watch Party WebSockets (`scripts/agent-qa/api-cli-agent.mjs`), and automatically enables `web-infra-dev/midscene` vision-LLM exploration (`scripts/agent-qa/midscene-web-agent.mjs`) when `MIDSCENE_MODEL_API_KEY` or `OPENAI_API_KEY` is present (reporting an honest secret blocker otherwise).
- **Cross-Surface Parity Judge (`triage-and-judge`):** Compares canonical user journeys across all surfaces (`scripts/agent-qa/judge-and-report.mjs`), flags cross-surface regressions and *agent could not figure out how to use it* (`blocked_ux`) failures, archives unified evidence artifacts (`end-user-agent-qa-report`), posts/updates PR comments, and blocks CI on reproducible high-confidence bugs.

---

## 2. Unit & Security Test Inventory

| Workspace / Suite | Count | Command | Scope |
| :--- | ---: | :--- | :--- |
| **Rust N-API (`packages/server/native`)** | **124** | `cargo test --manifest-path packages/server/native/Cargo.toml` | All 34 native ops, arenas, rewriters, parsers, `probeManifestNative`, `matchDebridCloudBatchNative`, SubSync DF2T, FxHash adblock, PNG-TS unfiltering |
| **Core (`@easyplay/core`)** | **83** | `npm test -w @easyplay/core` | Parsers (M3U/HLS/XMLTV/SRT/ASS/VTT/Stremio), Multi-Debrid/AutoPlay/speed ranking helpers, `PlayerBarPin` contract, QR SVG, adblock, ES2017 guard |
| **Server (`@easyplay/server`)** | **233** *(226 headless)* | `npm test -w @easyplay/server` | Full API, Ponytail red-team security tests (SSRF/DNS-rebinding, XSS sandbox, CSWSH, PIN rate-limit, Watch Party Lounge queue/polls/themes/typing/activities/auth/kick/lock, secret masking), Nuvio VM sandbox, Multi-Debrid `infoHash`, DASH/HLS prewarm, instant racer & top-SPA priority scheduling, S1E1 direct episode & resilient TMDB/person filmography fallbacks, 34-op Rust vs JS parity + 50,000+-case scalable fuzz |
| **Desktop (`@easyplay/desktop`)** | **43** | `npm test -w @easyplay/desktop` | Loopback/IMDS SSRF isolation, `sandbox` + `contextIsolation` static audit, `setDisplayMediaRequestHandler` + macOS `askForMediaAccess`/`entitlements.mac.inherit.plist`, `sanitizeDeepLink`, `electron-builder` v27 validation, Discord RPC IPC, crash recovery |
| **UI (`@easyplay/ui`)** | **99** | `npm test -w @easyplay/ui` | Reactive store selectors, O(1) TV D-pad spatial navigation & element-aware input/ToggleRow/Tizen IME escape, standalone S1E1/non-alphabetical racer, CORS guard & IPTV Xtream/Stalker/M3U route validation, resilient `catalogMeta` / `catalogPerson` & `fetchExternalText` `503`/SSRF guards, `resolveNativePlaybackHeaders`, non-destructive stall watchdog, customizable `playerBarPins` + lazy overlays, Watch Party Lounge + floating Circle/Box bubbles + dual-engine VAD/stats voice halo & Chrome 53 CSS checks, deep-link sanitization, Frame-1 playback & URL/UX helpers |
| **Android JVM (`packages/mobile/android`)** | **94** *(14 classes)* | `(cd packages/mobile/android && ./gradlew testDebugUnitTest)` | `AppUpdaterTest`, `DeepLinkSanitizerTest`, `ExoPcmDspProcessorTest`, `ExoVideoFilterTest`, `LocalProxyServerTest` (incl. Capacitor WebView `Sec-Fetch-Site: cross-site`, keep-alive scaling & HEAD/VOD probe), `MainActivityPipTest`, `NativeAdBlockerTest`, `NativeCastTest`, `NativeDownloaderTest`, `NativeExoPlayerDvTest`, `NativeExoPlayerTracksTest` (incl. loopback proxy header strip), `NativeSiteEngineTest`, `StremioHostTest`, `WatchPartyAudioFocusTest` |

---

## 3. Running Verification Locally (Sequential Playbook)

Run heavy checks **sequentially** to prevent CPU contention between Playwright browsers and compilers:

```bash
# 1. Build all workspaces (+ optional 34-op Rust N-API accelerator)
npm run build
npm run build:native          # optional — requires Rust toolchain

# 2. Run all unit tests (native + pure-JS fallback) & TypeScript checks
npm test
EASYPLAY_DISABLE_NATIVE=1 npm test -w @easyplay/server
npm run typecheck

# 3. Run high-scale Rust vs JS parity fuzzing (54,000 cases at scale=50)
EASYPLAY_FUZZ_SCALE=50 node --test packages/server/dist/test/native.test.js

# 4. Version, documentation, and dependency hygiene
npm run check:versions
npm run check:docs
npm run audit:deps

# 5. Smart TV builds (Standard + Apps2Samsung BYO + LG webOS) & strict verifier
npm run tv
node scripts/build-tizen.mjs --byo
node scripts/verify-tv.mjs --strict

# 6. End-to-end browser, user journey, Smart TV, Desktop & live media suites
SMOKE_PORT=8199 npm run smoke:site
npm run smoke:journeys
npm run smoke:tv
npm run smoke:desktop         # requires display or xvfb-run on Linux
npm run smoke:live            # requires outbound internet

# 7. Performance benchmark & regression threshold gate (18 benchmarks / 30 thresholds)
npm run bench -- --check-thresholds
```

### Full 18-Gate Reproducible Harness

To run all 18 full-stack verification gates on a Linux x86_64 machine (or Google Colab):

```bash
python3 scripts/colab-full-test.py
```

---

## 4. Real OS Emulator Scripts (Local Linux KVM)

On any Linux host with `/dev/kvm`, you can invoke the exact scripts used in GitHub Actions:

```bash
# Real LG webOS 2.28.0 OS KVM Emulator (builds/installs .ipk + CDP verification)
npm run build:webos
bash scripts/e2e-webos-emulator.sh easyplay-webos

# Real Tizen 10.0 OS KVM Emulator (signs/installs Standard & BYO .wgt + WRT verification)
npm run build:tizen && node scripts/build-tizen.mjs --byo
dbus-run-session -- bash scripts/e2e-tizen-emulator.sh EasyPlay.tizen EasyPlay-BYO.tizen

# Real Android 14 Phone or Android TV Leanback Emulator (requires booted adb device)
bash scripts/e2e-android-emulator.sh phone packages/mobile/android/app/build/outputs/apk/debug/app-debug.apk
bash scripts/e2e-android-emulator.sh tv    packages/mobile/android/app/build/outputs/apk/debug/app-debug.apk
```
