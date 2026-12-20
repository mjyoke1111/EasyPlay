# Roadmap & Continuation Guide

This document records the **current verified baseline** of **easyPLAY**, the **end-user verification standard** required for production releases, and the concrete **Phase 2 roadmap** so any maintainer or AI session can continue smoothly from here.

---

## 1. Current Verified Baseline (`v3.9.8` + `main`)

| Area | Current State | Verification Evidence |
| :--- | :--- | :--- |
| **Core Monorepo CI** (`.github/workflows/ci.yml`) | **4/4 GREEN** | Rust N-API tests (`0` clippy warnings), Core, Server + Ponytail security & Watch Party Lounge tests, Desktop, UI (`110` tests), Android JVM JUnit 4 + APK + `aapt2`, `50,000+`-case scalable parity fuzz, Docker `/api/health` |
| **7-Platform Real OS Emulators** (`.github/workflows/emulator-e2e.yml`) | **7/7 GREEN** | Real Android 14 Phone KVM (`connectedDebugAndroidTest` instrumentation + R8 Release APK + hardware rotation & `/api/fetch` cross-site check), Real Android TV 14 Leanback KVM (R8 Release APK), Real Tizen 10.0 OS KVM, Real LG webOS 2.28.0 TV OS KVM, Real Windows Electron + `win32-x64` Rust, Real macOS Electron + Xcode iOS Simulator (`macos-15-intel`), Smart TV `file://` + 6 End-User Journeys + Web/Mobile + Live Media |
| **Autonomous End-User Agent QA** (`.github/workflows/end-user-agent-qa.yml`) | **14/14 GREEN** | **13 shipped surfaces**, **18 personas**, `0` blocking bugs, `0` failed journeys, `0` warnings across Chromium/Firefox/WebKit Web & PWA, Linux/Windows/macOS Electron, Android 14 Phone & TV KVM, iOS Simulator, LG webOS & Samsung Tizen KVM, and Server CLI/API |
| **Target Release (`v3.9.8`)** | **Releasing** | Multi-OS installers, signed `EasyPlay.apk`, iOS Simulator archive, Tizen `.wgt`, LG webOS `.ipk`/`.zip`, standalone Rust `.node` prebuilds, unified `SHA256SUMS.txt`, multi-arch GHCR Docker images |
| **Sibling Repos & Homepage** | **Synced** | `gh-pages` homepage (all direct download URLs & doc links verified), `mjyoke1111/EasyPlay-Tizen` (`EasyPlay-Tizen.wgt`), `mjyoke1111/EasyPlay-Feeds` (verified 4K-first feeds + `validate.yml` green) |

> **Baseline notes:** `v3.9.8` fixes stale old-content video frames playing alongside new-content audio across Android (`NativeExoPlayer` fresh `TextureView` + black `shutterView` gated on `onRenderedFirstFrame()`), iOS (`NativeAvPlayer` fresh `AVPlayer`/`PlayerContainerView` + `\.isReadyForDisplay` shutter + `playbackGeneration` guards + `onMain` ordering + active PiP stop), and Web/Desktop/TV (`shouldDeferNativeCurtainLift`, `resetVideoElement`, `hls.detachMedia`, `dash.reset`) atop `v3.9.7` verified 4K-first source racing (rejecting false-4K tags, Slot #0 4K placement, peak `maxHeight` persistence, quality-tier-first scoring & UI winner selection, dash.js/HLS.js/ExoPlayer/AVPlayer 4K startup, `AVERAGE-BANDWIDTH` & multi-`<AdaptationSet>` DASH manifest ordering), instant cast/catalog/prewarm, pooled muted Desktop racing windows, Nuvio result caching, `RangeRing` header-ready/MKV-tail/`finalUrl` upgrades, and Android/iOS native hardening atop `v3.9.6` country-first IPTV hub, `v3.9.5` TV/Desktop D-pad/IME fixes, `v3.9.4` consistent cast portraits & 6-shape Watch Party overlay, `v3.9.3` Android fullscreen/`EasyPlayForegroundService`, `v3.9.2` playback/cast hardening, `v3.9.1` loopback/metadata resilience, and `v3.9.0`'s **34-op FastAnything Rust N-API Hyper-Engine**. Published release tags and checksums remain immutable; all fixes land in new semver tags.

---

## 2. Core Engineering Standard — End-User Perspective First

**easyPLAY is production-grade software.** Even without physical devices on hand, our emulators and test suites must progressively **mimic real end-user behavior** from launch to playback rather than stopping at installation or health-check smoke tests.

Every future UI, player, addon, or platform change should verify real human journeys across screens:

1. **First-Run & Onboarding:** Clean launch in standalone mode and paired LAN / 6-digit QR mode without dead ends or cryptic errors.
2. **Discovery & Search:** Home rows, Continue Watching, platform/studio hubs, search & `Ctrl+K` / TV on-screen keyboard input.
3. **Bring-Your-Own Sources Setup:** 1-click `stremio://` & `nuvio://` import, Multi-Debrid cloud + P2P `infoHash` resolution, sandboxed Nuvio JS scrapers, and IPTV M3U/Xtream/EPG loading.
4. **Stream Selection & Real Media Playback:** Stream Picker filtering/badges, real `<video>` / Media3 ExoPlayer / AVPlayer playback, seek, subtitle switching/timing/dual-subs, audio tracks, mirror failover, and sleep timer.
5. **Personalization & Household Isolation:** Multi-Profile switching, Kids Mode isolation, themes (Obsidian/OLED/Daylight), RTL languages (`ar`), and persisted settings across relaunch.
6. **Platform-Native Ergonomics & Visual Integrity:** Touch gestures on mobile/tablet, 10-foot D-Pad focus rings & 5% overscan on TVs, keyboard shortcuts & tray on Desktop, zero horizontal overflow, zero clipped modals, and zero uncaught console/runtime errors.

---

## 3. Phase 2 Roadmap — Expanding Real Emulator End-User UI Verification (**COMPLETED in `v3.9.5`**)

Phase 1 proved that **all 7 real OS runtimes** boot, sign/install, launch `easyPLAY`, pass security/SSRF/deep-link guards, expose native bridges, and survive basic input without crashing. **Phase 2** expanded every real emulator and shipped surface into interactive autonomous end-user UI journeys via [`.github/workflows/end-user-agent-qa.yml`](../.github/workflows/end-user-agent-qa.yml) (**13 surfaces, 18 personas, 0 blocking findings, 0 warnings**):

| Platform | Phase 1 Baseline | Phase 2 Delivered (`v3.9.5` Verified) |
| :--- | :--- | :--- |
| **Android 14 Phone (KVM)** (`scripts/e2e-android-emulator.sh`, `scripts/agent-qa/android-agent.sh`) | APK install, `MainActivity`, `LocalProxyServer`, SSRF `403`, `StremioHost`, deep-link intents, `connectedDebugAndroidTest` | **Completed:** `callstack/agent-device` accessibility snapshot, `mobile-dev-inc/maestro` declarative touch journeys, live Android WebView DevTools CDP audit (`scripts/agent-qa/android-webview-cdp-audit.mjs`), OS `font_scale=1.35` + rotation stress |
| **Android TV 14 Leanback (KVM)** (`scripts/e2e-android-emulator.sh`, `scripts/agent-qa/android-agent.sh`) | Leanback TV launch, proxy + SSRF `403`, hardware D-Pad keys | **Completed:** 10-foot WebView CDP + `agent-device` accessibility & hardware D-Pad navigation verification across screens with visible focus rings and zero traps |
| **LG webOS 2.28.0 TV OS (KVM)** (`scripts/e2e-webos-emulator.sh`, `scripts/agent-qa/smart-tv-os-agent.sh`) | `ares-package` + `ares-install` `.ipk`, `WebAppManager` launch, QMP D-Pad | **Completed:** Live `WebAppManager` CDP interactive 10-foot flows (`scripts/agent-qa/tv-cdp-agent.mjs`) verifying `.is-tv`, D-pad focus progression, zero overflow, and screenshot capture |
| **Samsung Tizen 10.0 OS (KVM)** (`scripts/e2e-tizen-emulator.sh`, `scripts/agent-qa/smart-tv-os-agent.sh`) | Signs & installs `EasyPlay.wgt` & `EasyPlay-BYO.wgt`, WRT launch, D-Pad keys | **Completed:** Live Tizen 10.0 WRT D-pad & CDP verification (`scripts/agent-qa/tv-cdp-agent.mjs`), spatial arrow escape across inputs/`ToggleRow` checkboxes, and Samsung IME `65376`/`65385` handling |
| **iOS Simulator (`macos-15-intel`)** (`.github/workflows/emulator-e2e.yml`, `scripts/agent-qa/ios-agent.sh`) | Release `App.app` build, `LocalIosProxy` `/api/health` + SSRF `403`, deep-links, 0 `.ips` crashes | **Completed:** `agent-device` iOS accessibility snapshot + `maestro` declarative touch journey + deep-link & crash-delta verification on `macos-15-intel` |
| **Windows, macOS & Linux Desktop Electron** (`scripts/smoke-desktop.mjs`, `scripts/agent-qa/desktop-persona-agent.mjs`) | Native Rust N-API build + 16 Electron GUI, `contextIsolation`, SSRF & `SITE_PARTITION` checks | **Completed:** Multi-OS Electron personas driving full Settings, Debrid/IPTV/Sites, `Ctrl+K` Command Palette, Watch Party Lounge, Daylight contrast, and Arabic RTL journeys |
| **Web / PWA / Smart TV `file://`** (`scripts/smoke-user-journeys.mjs`, `scripts/agent-qa/web-persona-agent.mjs`) | 6 end-user journeys + 158 Web/Mobile + 25 TV `file://` + 18 live media checks | **Completed:** Multi-engine Chromium, Firefox, and WebKit matrix covering Desktop, Arabic RTL Touch Mobile, Standalone PWA Tablet, Keyboard/`200%` text scale/`reducedMotion`, Offline recovery, and Smart TV `file://` D-pad |

---

## 4. Emulator vs. Physical Hardware Verification Boundaries

To keep expectations transparent for contributors and end users, here is what automated emulators prove versus what still benefits from physical device spot-checks (see [docs/TV-VERIFY.md](TV-VERIFY.md)):

| Verification Dimension | Real OS Emulators (CI) | Physical Hardware Needed? |
| :--- | :---: | :--- |
| Packaging, manifests, signing & OS installer acceptance (`.apk`, `.wgt`, `.ipk`, `.app`, `.exe`, `.dmg`, `.AppImage`) | **Verified** | Spot-check only on commercial Samsung TV with Samsung Account cert |
| App boot, WRT/WebAppMgr/WebView startup, ES2017 & CSS compatibility, native bridges (`EasyPlayNative`, `webOSSystem`, `tizen`, `NativeAvPlayer`) | **Verified** | No |
| End-user UI workflows, D-Pad/touch/keyboard navigation, layouts, themes, RTL, SSRF/deep-link security & local proxy | **Verified** *(expanding in Phase 2)* | No |
| TV/mobile hardware video decoders (4K HEVC 10-bit, Dolby Vision profile fallback, HDR tone-mapping, refresh-rate switching) | Software render (`llvmpipe`/virgl/guest GPU) | **Yes** — physical TV/phone panel needed for real hardware-decoder validation |
| Physical remotes & LAN peripherals (IR/Magic Remote, real AirPlay 2 / Chromecast receivers, Samsung Seller Office / Apps2Samsung resign) | Simulated keycodes & loopback/mDNS | **Yes** — physical living-room spot-check per [docs/TV-VERIFY.md](TV-VERIFY.md) |

---

## 5. Next Session Continuation Checklist (Post-`v3.9.5`)

When picking up development after `v3.9.5`:

1. **Preserve Phase 2 Cross-Surface QA Gate:**
   - Keep `end-user-agent-qa.yml` (`13` surfaces, `18` personas) green alongside `ci.yml` (`4/4`) and `emulator-e2e.yml` (`7/7`) on every PR and release.
2. **Dependency Hygiene (Careful Major-Bump Review):**
   - Evaluate open Dependabot PRs individually; preserve **React 18 / Vite 5 / ES2017** compatibility for Samsung Tizen 5.0 (Chrome 63) & LG webOS 4 (Chrome 53) classic `file://` bundles and verify with `node scripts/verify-tv.mjs --strict`.
3. **Cut Subsequent Semver Releases:**
   - Bump versions in sync (`npm run check:versions`) so new fixes and features ship in fresh release assets across `EasyPlay`, `gh-pages`, `EasyPlay-Tizen` (`EasyPlay-Tizen.wgt` single-asset rule), and multi-arch GHCR Docker images.
   - Verify `npm run check:versions`, `npm run check:docs`, `npm run audit:deps`, `ci.yml` (`4/4`), `emulator-e2e.yml` (`7/7`), and `end-user-agent-qa.yml` (`14/14`) all pass green before publishing.

---

## 6. Hard-Won Emulator, CI & Operations Invariants (Do Not Regress)

Every rule below was discovered and fixed live on GitHub Actions runners — preserve them when expanding Phase 2 tests:

- **Android 14 Phone & Android TV 14 KVM (`.github/workflows/emulator-e2e.yml`, `scripts/e2e-android-emulator.sh`):**
  - Keep `Vulkan = off` in `~/.android/advancedFeatures.ini`, `-feature -Vulkan`, and `-gpu guest` (`google_apis` for Phone, `android-tv` / `x86` for TV) — Android Emulator `37.3.10.0` segfaults headless under `gfxstream`/Vulkan.
  - Capture screenshots via non-blocking QEMU console (`adb emu screenrecord screenshot`) with `adb exec-out screencap -p` fallback (`adb screencap` wedges under guest GPU).
  - Never send `KEYCODE_BACK` from Home on Android TV before asserting the app PID (it exits the activity).
- **Xcode iOS Simulator (`.github/workflows/emulator-e2e.yml`, `.github/workflows/end-user-agent-qa.yml`, `.github/workflows/release.yml`):**
  - Keep Apple CI jobs pinned to **`macos-15-intel`** preferring pre-installed **`iOS 18.x`**. Do not switch back to `macos-latest` (`macos-26-arm64` / iOS 26.5) until Apple fixes its headless `CoreLocationMigrator` boot deadlock, nor `macos-15` (arm64 runner capacity timeouts).
  - Keep bounded `simctl` timeouts (`150s` launch + 5s SpringBoard settle + 1-shot retry) and pipefail-safe crash counting.
- **LG webOS 2.28.0 TV OS KVM (`scripts/e2e-webos-emulator.sh`):**
  - Boot official LG webOS OSE `v2.28.0` `qemux86-64` with `virtio-vga-gl` + `virgl` + `virtio-rng-pci`.
  - Keep explicit `timeout` guards on every `@webos-tools/cli` (`ares-*`) call — `v3.2.6` has upstream callback hang bugs under Node 22 on empty stdout — and keep direct session-aware Luna (`-c <sessionId>` via `sessionmanager/getSessionList`) fallback.
  - Reuse the existing SSH-forwarded `WebAppManager` CDP target (`inspectorWam`) for Phase 2 interactive 10-foot UI automation.
- **Samsung Tizen 10.0 OS KVM (`scripts/e2e-tizen-emulator.sh`):**
  - Run under `dbus-run-session` so headless `gnome-keyring` unlocks cleanly for `tizen package -t wgt`, preserve full template names (`"HD1080 Tizen"` — never split on whitespace), and sign with Tizen Studio 6.1's 2032 `sdk-public` distributor chain.
  - Headless CI targets official `TIZEN-10.0-Emulator` (`Unified 10.0.0`, `org.tizen.chromium-efl`); commercial `TV-SAMSUNG-Public-Emulator` (`7.0.1+`) rejects offline SDK certs (`install failed[118, -12]`) unless an interactive Samsung Account OAuth distributor cert is provisioned.
- **Desktop Electron CI (`windows-latest` & `macos-15-intel`):**
  - Keep explicit `node node_modules/electron/install.js` before `npm run smoke:desktop` in CI so the Electron binary is always present.
- **Distribution, Sibling Repos & Compute Hygiene:**
  - `mjyoke1111/EasyPlay-Tizen` GitHub Releases MUST contain **only** `EasyPlay-Tizen.wgt` (strict single-asset rule for Apps2Samsung).
  - Keep `mjyoke1111/EasyPlay-Feeds` strictly segregated from the public `EasyPlay` README and BYO builds.
  - Never mutate published release assets or checksums; ship fixes in new semver releases.
  - If optional GPU/Colab compute is ever used for full 18-gate validation (`scripts/colab-full-test.py`), terminate the EasyPlay Colab session immediately upon completion so no compute is wasted.

---

## 7. Cold-Start Continuation Guide (Continue From Anywhere)

Any maintainer or AI agent starting a fresh session on any machine can pick up seamlessly with zero prior chat history:

1. **Clone & read the canonical map:**
   ```bash
   git clone https://github.com/mjyoke1111/EasyPlay.git && cd EasyPlay
   npm install && npm run check:versions && npm run check:docs
   ```
   Read **[AGENTS.md](../AGENTS.md)**, **[docs/ROADMAP.md](ROADMAP.md)** (this file), **[docs/TESTING.md](TESTING.md)**, and **[docs/STATUS.md](STATUS.md)**.
2. **Check live GitHub state:**
   - Completed Phase 2 Tracking Issue: **[Issue #19](https://github.com/mjyoke1111/EasyPlay/issues/19)** (*Completed & closed in `v3.9.5`*)
   - Completed Milestone: **[Milestone `v3.4.2`](https://github.com/mjyoke1111/EasyPlay/milestone/1)** (*Completed & closed in `v3.9.5`*)
   - Live Workflows: **`.github/workflows/ci.yml`** (`4/4`), **`.github/workflows/emulator-e2e.yml`** (`7/7`), & **`.github/workflows/end-user-agent-qa.yml`** (`14/14`)
   - Live Homepage: `https://mjyoke1111.github.io/EasyPlay/` (served from branch `gh-pages`)
3. **Ongoing maintenance focus:** Keep all 4 Core CI + 7 Real OS Emulator + 13-Surface End-User Agent QA workflows green across future changes.
