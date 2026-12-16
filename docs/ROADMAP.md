# Roadmap & Continuation Guide

This document records the **current verified baseline** of **easyPLAY**, the **end-user verification standard** required for production releases, and the concrete **Phase 2 roadmap** so any maintainer or AI session can continue smoothly from here.

---

## 1. Current Verified Baseline (`v3.8.1` + `main`)

| Area | Current State | Verification Evidence |
| :--- | :--- | :--- |
| **Core Monorepo CI** (`.github/workflows/ci.yml`) | **4/4 GREEN** | `118` Rust N-API tests (`0` clippy warnings), Core, Server + Ponytail security & Watch Party Lounge tests (native & pure-JS), Desktop, UI, Android JVM JUnit 4 tests + APK + `aapt2`, `100,000+` parity fuzz, Docker `/api/health` |
| **7-Platform Real OS Emulators** (`.github/workflows/emulator-e2e.yml`) | **7/7 GREEN** | Real Android 14 Phone KVM, Real Android TV 14 Leanback KVM, Real Tizen 10.0 OS KVM, Real LG webOS 2.28.0 TV OS KVM, Real Windows Electron + `win32-x64` Rust, Real macOS Electron + Xcode iOS 18.6 Simulator, Smart TV `file://` + 6 End-User Journeys + Web/Mobile + Live Media |
| **Target Release (`v3.8.1`)** | **38 assets** | Multi-OS installers, signed `EasyPlay.apk`, iOS Simulator archive, Tizen `.wgt`, LG webOS `.ipk`/`.zip`, standalone Rust `.node` prebuilds, unified `SHA256SUMS.txt`, multi-arch GHCR Docker images |
| **Sibling Repos & Homepage** | **Synced** | `gh-pages` homepage (all 17 direct download URLs & doc links verified), `mjyoke1111/EasyPlay-Tizen` (`EasyPlay-Tizen.wgt`), `mjyoke1111/EasyPlay-Feeds` (`validate.yml` green) |

> **Baseline notes:** `v3.8.1` delivers live Chromium-benchmarked 147-host feed ranking (`38` direct-extraction hosts prioritized, `22` dead hosts demoted), top-SPA `StreamRacer` priority scheduling, expanded Android proxied HLS/DASH stream sniffing, and an upgraded **Watch Party Lounge** (camera tile visibility fixed across Android ExoPlayer, iOS AVPlayer, and Desktop with queued runtime WebView `onPermissionRequest` grant, Android `exoSetVoiceChat` AudioFocus coexistence, Electron `setDisplayMediaRequestHandler` + macOS camera/mic entitlements, and synchronized `exoSetViewportInsets` / `avSetViewportInsets` native surface resizing; **draggable floating Circle `◯` / Box `▢` camera bubbles** with `S`/`M`/`L` sizing, `Float`/`Dock` mode, corner snap, and mic-only self bubble; **dual-engine real-time voice-reactive halos** with animated ripple and 3-bar equalizer bars via `AudioContext` RMS + `RTCPeerConnection.getStats()`; `356px` desktop / `288px` phone landscape / `42vh`-`58vh` mobile portrait layout; WebRTC participant Spotlight, per-peer local volume/mute, camera flip, and screen share; Shared Video Queue with live in-room media switching, Live Group Polls, customizable Room Name & 4 Ambiance Themes `Cinema`/`Cozy`/`Drive-In`/`Neon`, Live Chat with typing indicators & emoji reactions, host Room Lock/Kick, Invite Link & QR Code, and Quick Activities `Roll Dice` / `Flip Coin` / `Random Queue Pick`) on top of `v3.7.0` and `v3.6.x`. Published release tags and checksums remain immutable; all fixes land in new semver tags.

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

## 3. Phase 2 Roadmap — Expanding Real Emulator End-User UI Verification

Phase 1 proved that **all 7 real OS runtimes** boot, sign/install, launch `easyPLAY`, pass security/SSRF/deep-link guards, expose native bridges, and survive basic input without crashing. **Phase 2** expands each real emulator from boot/runtime verification into full interactive end-user UI journeys:

| Platform | Phase 1 (Verified Today) | Phase 2 (Planned End-User Emulator UI Expansion) |
| :--- | :--- | :--- |
| **Android 14 Phone (KVM)** (`scripts/e2e-android-emulator.sh`) | APK install, `MainActivity`, `LocalProxyServer` `/api/health`, SSRF IMDS `403`, `StremioHost`, valid + malicious `stremio://`/`nuvio://` intents, screenshots, 0 crashes/ANRs | Attach Android WebView DevTools (CDP via `adb forward`) + UI Automator to drive full human flows: Home → Search → Addon import UI → Stream Picker → real Media3 `NativeExoPlayer` HLS/MP4 playback → subtitle & gesture HUD → Kids profile → relaunch persistence + visual checks |
| **Android TV 14 Leanback (KVM)** (`scripts/e2e-android-emulator.sh`) | Leanback TV launch, proxy + SSRF `403`, hardware D-Pad keys, 10-foot screenshots, 0 crashes/ANRs | Complete 10-foot remote-only D-Pad journey across Home, Search, Title, Stream Picker, ExoPlayer overlay, IPTV/EPG grid, Settings, and Profiles — asserting visible focus ring on every step, hold-OK menus, and zero focus traps/dead ends |
| **LG webOS 2.28.0 TV OS (KVM)** (`scripts/e2e-webos-emulator.sh`) | `ares-package` + `ares-install` `.ipk`, `WebAppManager` launch, live CDP bridge/DOM check (`webOSSystem`/`PalmSystem`, `.is-tv`, `overflowX: 0`), QMP D-Pad, screenshots | Expand the live WebAppMgr CDP harness to run full interactive 10-foot end-user flows: D-Pad navigation across all screens, Magic Remote `cursorStateChange` simulation, standalone addon/IPTV import against a local test fixture, `<video>` playback + subtitle/settings modals, and screenshot baselines |
| **Samsung Tizen 10.0 OS (KVM)** (`scripts/e2e-tizen-emulator.sh`) | Signs & installs unmodified `EasyPlay.wgt` & `EasyPlay-BYO.wgt`, launches `EasyPlayTV.EasyPlay` in Chromium EFL WRT, D-Pad keys, 1080p screenshots, `dlog` archive | Attach Remote Web Inspector CDP inside the Tizen 10.0 VM to execute the same full 10-foot interactive end-user journey suite (Home → Addons → Player → IPTV → Settings → BYO compliance check); add optional CI secret support (`TIZEN_SAMSUNG_CERT_P12`) to also test commercial `TV-SAMSUNG-Public-Emulator` alongside `TIZEN-10.0-Emulator` |
| **iOS 18.6 Simulator (`macos-15`)** (`.github/workflows/emulator-e2e.yml`) | Release `App.app` build, real iPhone Simulator boot, live `LocalIosProxy` `/api/health` + SSRF `403`, valid + malicious deep-links, screenshots, 0 `.ips` crashes | Add XCUITest / WebKit interactive end-user flows on both iPhone and iPad simulators: touch navigation, catalog browse & search, deep-link import confirmation UI, native `NativeAvPlayer` playback + subtitle/AirPlay controls, safe-area/notch visual checks |
| **Windows & macOS Desktop Electron** (`scripts/smoke-desktop.mjs`) | Native `win32-x64` / `darwin-arm64` Rust build + 15 Electron GUI, `contextIsolation`, SSRF IPC, `SITE_PARTITION` loopback & HLS capture checks | Expand `smoke-desktop.mjs` with full end-user desktop journeys: Settings + Debrid/Stremio/Nuvio import, IPTV + 2×2 Multi-View, Local Media playback, Watch Party host/guest sync, `Ctrl+K` Command Palette, keyboard shortcuts, and window/tray lifecycle |
| **Web / PWA / Smart TV `file://`** (`scripts/smoke-user-journeys.mjs`, `scripts/smoke-site.mjs`, `scripts/smoke-tv.mjs`) | 6 end-user journeys + 154 Web/Mobile checks + 25 TV `file://` checks + 13 live media checks | Add visual regression snapshot diffing across 1080p Desktop, 10-foot TV (`1920×1080` + 5% overscan), `390×844` Mobile, all 6 themes (incl. Daylight contrast), and Arabic RTL layout; expand playback/error-recovery and offline-mode user journeys |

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

## 5. Next Session Continuation Checklist (Post-`v3.8.1` / Phase 2)

When picking up development after `v3.8.1`:

1. **Expand End-User Emulator UI Automation (Phase 2):**
   - Start with CDP-driven multi-screen end-user journeys on **LG webOS 2.28.0**, **Tizen 10.0**, and **Android 14 Phone/TV** emulators, then extend **Desktop Electron** (`scripts/smoke-desktop.mjs`) and **iOS Simulator** (XCUITest).
   - Keep every emulator check fast, deterministic, and artifact-backed (screenshots + logs on failure).
2. **Dependency Hygiene (Careful Major-Bump Review):**
   - Evaluate open Dependabot PRs individually; preserve **React 18 / Vite 5 / ES2017** compatibility for Samsung Tizen 5.0 (Chrome 63) & LG webOS 4 (Chrome 53) classic `file://` bundles and verify with `node scripts/verify-tv.mjs --strict`.
3. **Cut Subsequent Semver Releases:**
   - Bump versions in sync (`npm run check:versions`) so new Phase 2 verification and features ship in fresh release assets across `EasyPlay`, `gh-pages`, `EasyPlay-Tizen` (`EasyPlay-Tizen.wgt` single-asset rule), and multi-arch GHCR Docker images.
   - Verify `npm run check:versions`, `npm run check:docs`, `npm run audit:deps`, `ci.yml` (`4/4`), and `emulator-e2e.yml` (`7/7`) all pass green before publishing.

---

## 6. Hard-Won Emulator, CI & Operations Invariants (Do Not Regress)

Every rule below was discovered and fixed live on GitHub Actions runners — preserve them when expanding Phase 2 tests:

- **Android 14 Phone & Android TV 14 KVM (`.github/workflows/emulator-e2e.yml`, `scripts/e2e-android-emulator.sh`):**
  - Keep `Vulkan = off` in `~/.android/advancedFeatures.ini`, `-feature -Vulkan`, and `-gpu guest` (`google_apis` for Phone, `android-tv` / `x86` for TV) — Android Emulator `37.3.10.0` segfaults headless under `gfxstream`/Vulkan.
  - Capture screenshots via non-blocking QEMU console (`adb emu screenrecord screenshot`) with `adb exec-out screencap -p` fallback (`adb screencap` wedges under guest GPU).
  - Never send `KEYCODE_BACK` from Home on Android TV before asserting the app PID (it exits the activity).
- **Xcode iOS 18.6 Simulator (`.github/workflows/emulator-e2e.yml`):**
  - Keep the Apple job pinned to **`macos-15`** preferring pre-installed **`iOS 18.x`** (`iOS 18.6`). Do not switch back to `macos-latest` (`macos-26-arm64` / iOS 26.5) until Apple fixes its headless `CoreLocationMigrator` boot deadlock.
  - Keep bounded `simctl` timeouts (`150s` launch + 5s SpringBoard settle + 1-shot retry) and pipefail-safe crash counting.
- **LG webOS 2.28.0 TV OS KVM (`scripts/e2e-webos-emulator.sh`):**
  - Boot official LG webOS OSE `v2.28.0` `qemux86-64` with `virtio-vga-gl` + `virgl` + `virtio-rng-pci`.
  - Keep explicit `timeout` guards on every `@webos-tools/cli` (`ares-*`) call — `v3.2.6` has upstream callback hang bugs under Node 22 on empty stdout — and keep direct session-aware Luna (`-c <sessionId>` via `sessionmanager/getSessionList`) fallback.
  - Reuse the existing SSH-forwarded `WebAppManager` CDP target (`inspectorWam`) for Phase 2 interactive 10-foot UI automation.
- **Samsung Tizen 10.0 OS KVM (`scripts/e2e-tizen-emulator.sh`):**
  - Run under `dbus-run-session` so headless `gnome-keyring` unlocks cleanly for `tizen package -t wgt`, preserve full template names (`"HD1080 Tizen"` — never split on whitespace), and sign with Tizen Studio 6.1's 2032 `sdk-public` distributor chain.
  - Headless CI targets official `TIZEN-10.0-Emulator` (`Unified 10.0.0`, `org.tizen.chromium-efl`); commercial `TV-SAMSUNG-Public-Emulator` (`7.0.1+`) rejects offline SDK certs (`install failed[118, -12]`) unless an interactive Samsung Account OAuth distributor cert is provisioned.
- **Desktop Electron CI (`windows-latest` & `macos-15`):**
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
   - Tracking Issue: **[Issue #19](https://github.com/mjyoke1111/EasyPlay/issues/19)** (*Phase 2 — End-User Interactive UI Verification Across All 7 Real OS Emulators & `v3.4.2`*)
   - Target Milestone: **[Milestone `v3.4.2`](https://github.com/mjyoke1111/EasyPlay/milestone/1)**
   - Live Workflows: **`.github/workflows/ci.yml`** (`4/4`) & **`.github/workflows/emulator-e2e.yml`** (`7/7`)
   - Live Homepage: `https://mjyoke1111.github.io/EasyPlay/` (served from branch `gh-pages`)
3. **Recommended next milestone task:** Expand `scripts/e2e-webos-emulator.sh`, `scripts/e2e-tizen-emulator.sh`, and `scripts/e2e-android-emulator.sh` for Phase 2 multi-screen interactive end-user UI flows over CDP / UI Automator, then extend `scripts/smoke-desktop.mjs` and the Xcode iOS Simulator job.
