# AGENTS.md — easyPLAY Multiplatform Engineering Guide

This file is the canonical technical map for any AI agent or contributor working on **easyPLAY** (`mjyoke1111/EasyPlay`). Read this — and [docs/ROADMAP.md](docs/ROADMAP.md) for the active continuation state, Phase 2 end-user emulator UI roadmap, and CI/emulator invariants — before editing code, branching, or running builds.

---

## 1. Repository & Distribution Topology

easyPLAY maintains a clean 3-repo separation between the **open-source app monorepo**, **optional external feeds**, and **public Apps2Samsung BYO Smart TV releases**:

| Repository | Visibility | Purpose |
| :--- | :--- | :--- |
| **`mjyoke1111/EasyPlay`** *(this repo)* | **Public (MIT)** | Clean open-source app monorepo for all platforms (Windows, macOS `arm64`+`x64`, Linux, Android/Fire TV, iOS, Samsung Tizen, LG webOS, Web/PWA, Stremio/Nuvio addon). Zero scrapers, zero generated feeds, zero hardcoded streaming domains (`BUNDLED_FALLBACK_DEEPLINKS` is empty). Runs free multi-OS GitHub Actions CI & releases. |
| **`mjyoke1111/EasyPlay-Feeds`** | **Public** | Segregated keyless feed scrapers (`scripts/feeds/*`), scheduled `feeds-refresh.yml` workflow, and generated JSON feeds (`feeds/index.json`, `sites.json`, `deeplinks.json`, `events.json`). Not advertised in the public `EasyPlay` README. |
| **`mjyoke1111/EasyPlay-Tizen`** | **Public** | Release-only repo (`README.md`, `LICENSE`, versioned semver GitHub Releases) hosting **only** the strict BYO Tizen package renamed to **`EasyPlay-Tizen.wgt`** (compiled via `node scripts/build-tizen.mjs --byo`, `VITE_BYO_SOURCES=1`, zero external feed links). |
| **`Apps2Samsung/tizen-community-packages`** | **Public (upstream)** | Community Samsung TV catalog (`packages/mjyoke1111__EasyPlay-Tizen.json`). |

### Platform Branches (for parallel multi-agent work)

| Branch | Owned Platform Domain | Strict Write Scopes (zero overlap) |
| :--- | :--- | :--- |
| **`main`** | Integrated, verified mainline | All files (integration, `.gitignore`, root `package.json`, cross-cutting releases) |
| **`platform/smart-tv`** | Samsung Tizen (5.0–10.0), LG webOS (4–24), Shared UI & Core TV compat | `packages/core/src/extract.ts`, `packages/ui/**`, `packages/tizen/**`, `packages/webos/**`, `scripts/tv-common.mjs`, `scripts/build-tizen.mjs`, `scripts/build-webos.mjs`, `scripts/verify-tv.mjs`, `docs/BUILD-TV.md` |
| **`platform/mobile`** | Android Phone, Android TV, Fire TV, iOS (iPhone & iPad) | `packages/mobile/**` |
| **`platform/desktop-server`** | Desktop (Win/macOS/Linux Electron), Backend Server, Stremio/Nuvio addon, Self-Hosting | `packages/desktop/**`, `packages/server/**`, `Dockerfile`, `docker-compose.yml`, `scripts/tunnel.mjs`, `.github/workflows/**` |

> **Using `git worktree` with npm workspaces:** Never symlink the entire `node_modules` directory into a worktree (relative `node_modules/@easyplay/*` links would resolve back to the main checkout). Instead, create `wt/node_modules/@easyplay`, symlink third-party entries from the root `node_modules/`, and point `wt/node_modules/@easyplay/{core,desktop,mobile,server,ui}` to `../../packages/<pkg>`.

---

## 2. Monorepo Structure & Platform Matrix

```text
EasyPlay/
├── packages/
│   ├── core/       @easyplay/core    Platform-neutral parsers (M3U, HLS, XMLTV, SRT/ASS), deep extractor,
│   │                                 QR SVG generator, Stremio stream parser, bundled offline feed fallbacks.
│   │                                 Dual CJS + ESM build.
│   ├── server/     @easyplay/server  Node/Express backend ("brain"): REST API, WS casting/sync, Multi-Debrid
│   │                                 Cloud + P2P infoHash resolver (debrid.ts), worker_threads + VM sandboxed
│   │                                 Nuvio JS plugin engine (nuvio-plugin-worker.ts, nuvio-plugins.ts),
│   │                                 Playwright browser site engine + StreamRacer v3.8, DNS-pinned SSRF guard
│   │                                 (ssrf.ts), HTTP/2 parallel range read-ahead HLS/DASH/PNG-TS proxy,
│   │                                 IPTV (inverted 100k channel arena + 500k off-heap EPG), Watch Party Lounge
│   │                                 rooms (queue, polls, themes, strict hostToken), Local Media, downloads, Stremio/Nuvio addon
│   │                                 (/stremio/*), mDNS, rate-limited TV Quick-Pair, sync, WARP, /api/perf.
│   │                                 Optional 34-op Rust N-API FastAnything crate in packages/server/native/.
│   ├── ui/         @easyplay/ui      Single React + Vite app for Web, PWA, Desktop, Android/iOS, Tizen & webOS.
│   │                                 Outputs:
│   │                                   - dist/        Code-split ESM (Web, Desktop, Android, iOS; entry <600 KB)
│   │                                   - dist-tv/     Classic single-file IIFE (file:// Tizen & webOS)
│   │                                   - dist-tv-byo/ Classic single-file IIFE with VITE_BYO_SOURCES=1
│   ├── desktop/    @easyplay/desktop Electron app (Windows NSIS/portable, macOS DMG, Linux AppImage/deb):
│   │                                 in-process server, loopback-isolated site browser, GPU/HEVC/AV1 switches,
│   │                                 Discord Rich Presence IPC, System Tray, powerSaveBlocker, easyplay://.
│   ├── mobile/     Capacitor app     Android (Phone + Android TV + Fire TV) & iOS (iPhone + iPad):
│   │                                 - android/.../MainActivity.java     TV remote keys, PiP actions, fullscreen, NSD, audio focus
│   │                                 - android/.../NativeExoPlayer.java  Media3 ExoPlayer (Frame-Rate Match, ExoPcmDspProcessor & ExoVideoFilter, SimpleCache)
│   │                                 - android/.../ExoPcmDspProcessor.java Media3 PCM DSP (5-band RBJ EQ, Dialog/Night/Mono, 400% soft-clip, ±5s delay)
│   │                                 - android/.../ExoVideoFilter.java   GPU 4×5 ColorMatrix TextureView video filter (API 31+ RenderEffect / layer Paint)
│   │                                 - android/.../LocalProxyServer.java On-device HTTP/HLS/DASH proxy + ProxySsrfGuard + ManifestRewriter + PngTsUnpacker
│   │                                 - android/.../NativeAdBlocker.java  174k+ HaGeZi lock-free domain blocker
│   │                                 - android/.../NativeDownloader.java Resumable on-device HLS/MP4 offline downloader
│   │                                 - android/.../NativeSiteEngine.java RAM-capped off-screen WebView extractor
│   │                                 - android/.../NativeCast.java       Chromecast / DLNA / DIAL discovery & SSRF-guarded cast
│   │                                 - android/.../AppUpdater.java       Single-pass GitHub Release APK updater & anti-downgrade guard
│   │                                 - android/.../StremioHost.java      On-device LAN Stremio/Nuvio addon server
│   │                                 - android/.../DeepLinkSanitizer.java SSRF/traversal guard for stremio:// & nuvio://
│   │                                 - ios/App/App/AppDelegate.swift     AVAudioSession + voice-chat recovery + NWBrowser Bonjour + deep-link guard
│   │                                 - ios/App/App/NativeAvPlayer.swift  Native AVPlayerLayer + CoreImage/Metal video filter + DSP bridge + AirPlay 2 + PiP + Now Playing + haptics
│   │                                 - ios/App/App/LocalIosProxy.swift   Loopback NWListener HLS/DASH/Range proxy with BoundedLruCache & SSRF guard
│   ├── tizen/      Samsung TV        config.xml manifest (package EasyPlayTV, id EasyPlayTV.EasyPlay, Tizen 5.0–10.0)
│   └── webos/      LG TV             appinfo.json manifest, webos-bridge.js (webOSSystem + PalmSystem) & splash.png
├── scripts/        Build, TV packaging, native Rust N-API builder, verification, real OS KVM emulator scripts,
│                   end-user journey & E2E smoke suites, tunnel & version/doc sync guards
├── .github/workflows/
│   ├── ci.yml                  PR/push CI (Rust fmt/clippy/test, Node/UI/Desktop/TV --strict, Android unit+APK+aapt2, Docker smoke)
│   ├── emulator-e2e.yml        7-platform Real OS Emulator E2E (Android 14 Phone & TV KVM, Tizen 10.0 KVM, LG webOS 2.28.0 KVM,
│   │                           Windows Electron + Rust, macOS Electron + Xcode iOS 18.x Simulator on macos-15-intel, Smart TV/Journeys/Web/Live)
│   ├── end-user-agent-qa.yml   13-surface, 18-persona Autonomous End-User QA & Cross-Surface Parity Judge (Web Chromium/Firefox/WebKit,
│   │                           Desktop Win/macOS/Linux, Android Phone & TV KVM, iOS Simulator, LG webOS KVM, Samsung Tizen KVM, CLI/API)
│   └── release.yml             Tagged v* multiplatform releases (Win/Mac arm64+x64/Linux x64+arm64, N-API prebuilds, APK, .wgt, webOS .ipk, iOS, GHCR Docker, optional Tizen mirror)
├── Dockerfile & docker-compose.yml   3-stage self-hosted Docker deployment (Rust N-API + Node/UI + Chromium/ffmpeg/tini, localhost default, healthcheck)
└── docs/           Architecture, Addons/Debrid/IPTV, API/Env, Testing/Emulators, TV/mobile/desktop packaging, self-hosting, parity & status docs
```

### Platform Capabilities at a Glance

| Platform | Runtime / Package | Site Extraction | LAN Discovery & Pairing |
| :--- | :--- | :--- | :--- |
| **Desktop** (Win/macOS/Linux) | Electron (`packages/desktop`) + `ui/dist` | Built-in Electron site browser + server fetch | Advertises mDNS `_easyplay._tcp.local`, serves `/pair` + System Tray LAN/Stremio copy |
| **Self-Hosted Server / Docker** | Node (`packages/server`) + `ui/dist` | Playwright Chromium + Tier-0/1 HTTP fetch | mDNS + `/api/discover` + `/api/pair/*` + `/api/sync/*` + `/stremio/*` |
| **Samsung TV (Tizen 5.0–10.0)** | Classic `file://` IIFE (`EasyPlay.wgt` / `EasyPlay-BYO.wgt`) | Via LAN easyPLAY server (standalone plays IPTV/direct/Stremio) | Wi-Fi scan (`easyplay.local`), Quick LAN presets, 6-digit/QR Quick-Pair |
| **LG TV (webOS 4–24)** | Classic `file://` IIFE (`easyplay-webos/` & `.ipk`) | Via LAN easyPLAY server (standalone plays IPTV/direct/Stremio) | Same as Tizen + webOS `backbutton` & keyCode `461` |
| **Android Phone / TV / Fire TV** | Capacitor APK (`packages/mobile/android`) + `ui/dist` | Built-in on-device `NativeSiteEngine` + `LocalProxyServer` | Native `NsdManager` (`_easyplay._tcp.`) + on-device LAN `StremioHost` |
| **iOS / iPadOS** | Capacitor Xcode (`packages/mobile/ios`) + `ui/dist` | Direct/IPTV/Stremio or via LAN easyPLAY server | Native `NWBrowser` Bonjour (`_easyplay._tcp`) |
| **Web / PWA / Chromecast** | Browser + `ui/dist` | Via connected easyPLAY server | Direct URL / QR / Cast target |

---

## 3. Hard Multiplatform Invariants (Do Not Break)

### Samsung Tizen 5.0–10.0 & LG webOS 4–24 (`packages/core`, `packages/ui`, `packages/tizen`, `packages/webos`)
1. **Classic `file://` TV bundles only:** Tizen `.wgt` and webOS packages boot from `file://` (`Origin: null`). `scripts/build-tizen.mjs` and `scripts/build-webos.mjs` MUST package `dist-tv/` (or `dist-tv-byo/` for `--byo`), built with `EASYPLAY_TV_BUNDLE=1` (single-file ES2017 IIFE, **no** `type="module"`, **no** `crossorigin`, **no** `modulepreload`). Never regress TV packages back to ESM `dist/`.
2. **ES2017 runtime only (Chrome 63+):** Vite transpiles syntax, **not** runtime methods. Never use `.matchAll()`, `.flatMap()`, `.flat()`, `.replaceAll()`, `.at()`, `Object.fromEntries`, `Object.hasOwn`, `Promise.allSettled`, `structuredClone`, `trimStart()`, bare `globalThis`, or ES2018 `\p{...}` Unicode property regex escapes in `packages/core/src/` or `packages/ui/src/`. (`verify:tv` fails if `.matchAll(`, `.flatMap(`, or `\p{` appears in the TV bundle.)
3. **Legacy TV CSS compatibility:**
   - **Never** use CSS `inset:` shorthand or 8-digit `#rrggbbaa` hex colors (`cssTarget: ['chrome53', 'safari13']`; `verify:tv` fails on both).
   - **Never** group `[data-nav]:focus` with `:focus-visible` in the same selector list (Chromium 53–85 drops the entire rule and hides TV focus rings).
   - Keep static fallbacks before `clamp()`, `min()`, `max()`, `env()`, and `100dvh`, and preserve `.no-flex-gap` / `.no-aspect-ratio` rules initialized in `packages/ui/src/main.tsx`.
   - Keep `enableWorker: false` on `file://` for `hls.js` / `mpegts.js` and bypass ServiceWorker on `file://`.
4. **Tizen `config.xml` rules:**
   - `package="EasyPlayTV"` must remain **exactly 10 alphanumeric characters** (`^[0-9a-zA-Z]{10}$`), `id="EasyPlayTV.EasyPlay"` must start with `EasyPlayTV.`, and version must match root `package.json`.
   - Keep `<access origin="*" subdomains="true" />`, `<tizen:content-security-policy>` (with `ws:` / `wss:`, never legacy `<tizen:csp>`), `hwkey-event="enable"`, MSE metadata, and **public privileges only** (`internet`, `network.get`, `volume.set`, `display`, `tv.inputdevice`) — never add restricted partner/elevated privileges.
5. **Apps2Samsung BYO separation (`EASYPLAY_TV_BYO=1` / `--byo`):**
   - `node scripts/build-tizen.mjs --byo` sets `VITE_BYO_SOURCES='1'` and outputs `EasyPlay-BYO.wgt` (uploaded publicly to `mjyoke1111/EasyPlay-Tizen` as `EasyPlay-Tizen.wgt`).
   - In BYO mode, the built `.wgt` MUST contain **zero** preset streaming-site URLs, **zero** preset source activation buttons, **zero** third-party brand leaks, and **zero** GPL/LGPL/AGPL runtime dependencies (`react`/`react-dom` MIT, `hls.js`/`mpegts.js` Apache-2.0, `dashjs` BSD-3-Clause).
   - Default (non-BYO) builds must remain unaffected so all `smoke:site` E2E checks pass.

### Backend Server & Smart TV / Stremio / Nuvio LAN Connectivity (`packages/server`)
1. **CORS + Private Network Access everywhere:** Every route (`/api/*`, `/api/proxy`, `/stremio/*`, `/pair`) must go through `applyCorsHeaders()` in `packages/server/src/util.ts` — returning `Access-Control-Allow-Origin: *`, `Access-Control-Allow-Private-Network: true` on `OPTIONS`/PNA requests, and `204` on `OPTIONS` **before** PIN middleware (Smart TV `file://` apps send `Origin: null`).
2. **IPv4-first & physical LAN IP selection:** Keep `dns.setDefaultResultOrder('ipv4first')`, `autoSelectFamily: false`, and `selectLanAddresses()` (filtering loopback, link-local, Docker `172.17.x.x`, WSL/VM, and VPN/Tailscale interfaces).
3. **100% keyless & zero shared server:** Never introduce mandatory maintainer API keys or central hosted servers; feeds remain keyless with bundled offline fallbacks in `@easyplay/core`.
4. **mDNS safety:** `startMdnsAdvertiser()` must auto-disable on `127.0.0.1` / `localhost` / `EASYPLAY_NO_MDNS=1` and fail non-fatally when UDP multicast is unavailable.
5. **Security hardening:**
   - **Proxy & fetch SSRF guard:** Always block cloud IMDS (`169.254.*`, `metadata.google.internal`, `fd00:ec2::254`), `0.0.0.0`, and non-HTTP(S) schemes; block host loopback for non-loopback LAN clients unless `EASYPLAY_ALLOW_LOOPBACK_PROXY=1`; strip `Cookie`/`Authorization` on cross-host redirects.
   - **Watch Party host auth:** `POST /api/party/:code/state` and WS `party:state` require a matching `hostToken` (403 / `party:error` otherwise) unless the room was explicitly created with `allowGuestControl: true`.
   - **Local Media & Pair/Sync:** Block sensitive system folders (`/etc`, `/proc`, `/sys`, `/dev`, `/boot`, `C:\Windows`), enforce realpath confinement inside configured roots, rate-limit `/api/pair/*` + lock out after 5 wrong PINs, and bound `/api/sync/merge` array sizes.

### Android / Android TV / Fire TV & iOS (`packages/mobile`)
1. **Android Java hygiene:** All 17 classes (`MainActivity.java`, `NativeExoPlayer.java`, `ExoDolbyVisionGuard.java`, `ExoAudioDsp.java`, `ExoPcmDspProcessor.java`, `ExoVideoFilter.java`, `LocalProxyServer.java`, `ProxySsrfGuard.java`, `ManifestRewriter.java`, `PngTsUnpacker.java`, `NativeAdBlocker.java`, `NativeDownloader.java`, `NativeSiteEngine.java`, `NativeCast.java`, `AppUpdater.java`, `StremioHost.java`, `DeepLinkSanitizer.java`) must compile cleanly with `javac -Xlint:all -Werror` (Gradle `compileDebugJavaWithJavac`, Android SDK 34).
2. **LAN proxy & Stremio parity:** `LocalProxyServer.java` must rewrite `.m3u8`/`.mpd` manifests against the caller's sanitized `Host` header (keying `manifestCache` by `proxyBase`), serve `/stremio/stream/:type/:id.json` (`seg.length >= 3`), include PNA CORS headers, and never block accept threads.
3. **Fire TV memory limits:** Keep `NativeSiteEngine.java` RAM-capped (2 concurrent off-screen WebViews on ≤2.2 GB devices) with single-destroy teardown.
4. **Manifest & R8:** Keep `LEANBACK_LAUNCHER`, `@drawable/tv_banner`, `touchscreen required="false"`, `networkSecurityConfig="@xml/network_security_config"`, `supportsPictureInPicture="true"`, and ProGuard `@JavascriptInterface` keep rules.
5. **iOS ATS & Bonjour:** Keep `NSAllowsArbitraryLoadsForMedia` and `NSAllowsArbitraryLoadsInWebContent` alongside `NSAllowsLocalNetworking`, `NSBonjourServices` (`_easyplay._tcp`), `AVAudioSession` `.playback` recovery, and `MARKETING_VERSION` synced with root `package.json`.

### Desktop Electron (`packages/desktop`)
1. Keep System Tray headless-safe (never crash on Linux without tray/icon), release `powerSaveBlocker` on pause/hide/close/quit, keep `shutdownApp()` graceful (no orphaned server/Chromium processes), and keep `packages/desktop/package.json` version synced with root `package.json`.

---

## 4. Shared Cross-Platform Contracts

### Server Discovery, Pairing & Sync HTTP API
- `GET /api/discover` *(PIN-exempt)* → `{ app, version, platform, hostname, port, urls, stremioUrl, pinRequired, capabilities }`
- `POST /api/pair/start` *(PIN-exempt)* `{ deviceName?, platform? }` → `{ code, expiresAt, pairUrl, qrSvg }`
- `GET /api/pair/status/:code` *(PIN-exempt)* → `{ status: "pending"|"paired"|"expired", serverUrl?, pin?, deviceName? }`
- `POST /api/pair/complete/:code` `{ serverUrl?, pin? }` → `{ ok: true, status: "paired" }`
- `GET /pair` *(PIN-exempt)* → Zero-CDN mobile handoff HTML page for entering/confirming the 6-char TV pairing code
- `GET /api/sync/snapshot` → `{ exportedAt, version: 1, resume, favorites, myList, playlists, sites }`
- `POST /api/sync/merge` → deterministic LWW/union merge returning `{ ok: true, merged, snapshot }` + WS `sync` broadcast
- `GET /stremio/manifest.json`, `/stremio/configure`, `/stremio/stream/:type/:id.json` → Stremio & Nuvio addon endpoints

### Native Shell JS Bridges (always feature-detect in UI)
- **Android (`window.EasyPlayNative`):** `isTv()`, `getProxyBaseUrl()`, `hasSiteEngine()`, `discoverServers()` (JSON array of `{ name, url, host, port }`), `setNowPlaying(title, subtitle, playing)`, `setKeepScreenOn`, `setImmersive`, `setOrientation`, `setPlaybackActive`, `setSystemBarColor`.
- **Desktop (`window.easyplayDesktop` & legacy `window.easyplay`):** `setPlaybackActive(boolean)`, `getLanInfo()`, `onDeepLink(cb)`.
- **Window / Document Events:** `easyplay:back` (TV/Android Back), `easyplay:pause` (headphone/BT unplug or audio-focus loss), `easyplay:remote` (seek/media HUD), `easyplay:lan-servers` (iOS Bonjour discoveries).

---

## 5. Verification Playbook (Run Sequentially)

Always run heavy checks (Playwright, `javac`, builds) **sequentially** — running `javac` concurrently with Playwright causes CPU starvation timeouts.

```bash
# 1. Build & typecheck all workspaces
npm run build
npm test
(cd packages/ui && npx tsc --noEmit)

# 2. Version, docs & dependency hygiene checks
npm run check:versions
npm run check:docs
npm run audit:deps

# 3. Smart TV packages (standard + Apps2Samsung BYO + webOS + strict verifier)
npm run tv
node scripts/build-tizen.mjs --byo
node scripts/verify-tv.mjs --strict

# 4. Mobile sync & Desktop/scripts syntax
(cd packages/mobile && npx cap sync android)
node --check packages/desktop/main.cjs packages/desktop/preload.cjs packages/desktop/site-preload.cjs packages/desktop/discord-rpc.cjs scripts/*.mjs

# 5. Full E2E smoke suite (use SMOKE_PORT if 8099 is busy), user journeys & benchmarks
SMOKE_PORT=8199 npm run smoke:site
npm run smoke:journeys
npm run bench
# Full Linux x86_64 verification (Rust + ffmpeg + Chromium + Android SDK 34 + 100k fuzz — 18 gates):
# python3 scripts/colab-full-test.py
```

> **Note for Linux/container environments:** Set `PLAYWRIGHT_BROWSERS_PATH=/root/.cache/ms-playwright` if Playwright browsers live in the shared cache, and keep `SMOKE_PORT=8199` when port `8099` is occupied.

### Versioning Rule
All platform manifests and numeric build codes must stay synced to root `package.json`'s `version`:
- `package.json`, `packages/*/package.json`
- `packages/core/src/const.ts` (`APP_VERSION`)
- `packages/ui/public/sw.js` (`SHELL` = `easyplay-shell-v<version>`)
- `packages/server/native/Cargo.toml` (`[package] version`)
- `packages/tizen/config.xml` (`version="..."`)
- `packages/webos/appinfo.json` (`"version"`)
- `packages/mobile/android/app/build.gradle` (`versionName` & `versionCode`)
- `packages/mobile/twa-manifest.json` (`appVersion`, `appVersionName`, `appVersionCode`)
- `packages/mobile/ios/App/App.xcodeproj/project.pbxproj` (`MARKETING_VERSION` & `CURRENT_PROJECT_VERSION` == Android `versionCode` == `appVersionCode`)

Always run `npm run check:versions` after any version bump.

---

## 6. Continuation & End-User Testing Standard

**easyPLAY is production-grade software.** Future engineering sessions and contributors must follow these standing rules:

1. **Test from the end-user perspective on real emulators:** Never treat install/boot/health checks as the finish line. Expand real OS emulator automation (Android 14 Phone & TV KVM, LG webOS 2.28.0 KVM, Tizen 10.0 KVM, Windows & macOS Electron, Xcode iOS Simulator, and Chromium/Playwright) to mimic real human UI workflows — onboarding, search, addon/Debrid/Nuvio/IPTV setup, stream picker, real media playback, subtitles, profiles/Kids mode, themes/RTL, D-Pad/touch ergonomics, and visual integrity.
2. **Continue from [docs/ROADMAP.md](docs/ROADMAP.md):** Read [docs/ROADMAP.md](docs/ROADMAP.md) before starting future work or cutting releases (`v3.10.0` dedicated Kids & Family hub + end-of-episode Up next card with thumbnail, countdown and `autoplayNextEpisode` setting atop `v3.9.10` unified cross-platform Watch Party, one-tap End/Leave + `party:end` clean teardown, `#/party` join screen, active `meta-req`/`meta-res` relay discovery, and zero-overlap mobile/player top bar atop `v3.9.8` fresh-surface/shutter first-frame playback reload fix across Android/iOS/Web/Desktop/TV, `v3.9.7` verified 4K-first racing, Slot #0 4K placement, manifest ordering, player 4K startup, instant cast/catalog/prewarm, and Android/iOS native hardening atop `v3.9.6` country-first IPTV hub, progressive 60-card visual channel grid, `countryCounts` API & standalone Android/iOS proxy probing atop `v3.9.5` TV/Desktop D-pad spatial escape & Tizen IME `65376`/`65385`, standalone Xtream `get.php` + Stalker/WARP feedback, WebKit Daylight/mobile rail/CORS polish, and completed Phase 2 13-surface autonomous end-user QA atop `v3.9.4` consistent cast portraits + fast filmography/catalog pre-warming + Watch Party SVG lounge UI & 6-shape pinchable overlay, `v3.9.3` Android fullscreen/`EasyPlayForegroundService`/WebView renderer hardening + cross-platform fullscreen sync + real-OS `connectedDebugAndroidTest` & R8 APK emulator testing, `v3.9.2` Android `NativeExoPlayer`/`LocalProxyServer`/stall-watchdog & cast filmography fixes, `v3.9.1` loopback/metadata resilience, `v3.9.0` 34-op Rust Hyper-Engine `matchDebridCloudBatchNative` + faster Op #29 `scoreRankStreamsNative`, Watch Party & Android/iOS hardening, instant profile/Kids sync, Smart TV `< 800 KB` cold-boot JS, and responsive/Daylight WCAG polish; plus `v3.8.x` overlay swipe-drawer Watch Party, trailer-free 4K racing, fast cast search, `v3.7.0` instant source racing, `v3.6.1` Picture & Sound Studio, and `v3.6.0` synced Watch Party on `main`).
3. **Production-Grade Software-Factory GitHub Sync:** Maintain `mjyoke1111/EasyPlay` as production-grade software at all times — after verifying edits locally, immediately rebase/commit/push `main` to GitHub, cut semver releases + sync `gh-pages` and `EasyPlay-Tizen` when shipping user-facing updates, and monitor GitHub Actions CI/Release runs until green.
4. **Automatic Multi-Store Publishing Rule (HARD):** Every `v*` tag push MUST automatically publish the release across every supported store and directory through `.github/workflows/release.yml` → `publish-stores` job → `.github/workflows/publish-stores.yml` + `scripts/publish-stores.mjs`. A release is never considered shipped when it is GitHub-only. Every push must run the full pipeline: GitHub Releases + GHCR Docker, strict-BYO Tizen mirror (`TIZEN_MIRROR_TOKEN`), Obtainium compatibility + one-click badge (and directory PR automatically once ≥100 stars & ≥8 months old), Komi Store topics + API refresh, Scoop bucket (`mjyoke1111/scoop-bucket`), Homebrew tap (`mjyoke1111/homebrew-easyplay`), WinGet (`microsoft/winget-pkgs` PR, after one-time CLA acceptance), AppImageHub PR, plus every credential-gated store that is configured (`DOCKERHUB_*` → Docker Hub mirror, `AUR_SSH_PRIVATE_KEY` → AUR `easyplay-bin`, `CHOCOLATEY_API_KEY` → Chocolatey, `GOOGLE_PLAY_SERVICE_ACCOUNT_JSON` → Google Play; never silently drop a configured target). Upstream `Homebrew/homebrew-cask` requires a human-reviewed template PR by Homebrew policy, so keep the automatic custom tap and never fake human attestations. Document the full store matrix and secret names in [docs/PACKAGING.md](docs/PACKAGING.md); never claim a store was published unless its status is OK/verified.

---

## 7. Key Docs Index

- [docs/ROADMAP.md](docs/ROADMAP.md) — Verified `v3.10.0` baseline & Phase 2 completion record
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — System & package architecture
- [docs/ADDONS-AND-DEBRID.md](docs/ADDONS-AND-DEBRID.md) — Multi-Debrid Cloud, Stremio addons, sandboxed Nuvio JS plugins, deep-links & IPTV
- [docs/API.md](docs/API.md) — Server REST API, WebSocket events & environment variables
- [docs/TESTING.md](docs/TESTING.md) — Unit/security tests, 7-platform Real OS Emulators & benchmark gates
- [docs/BUILD-TV.md](docs/BUILD-TV.md) — Samsung Tizen, Apps2Samsung BYO, LG webOS, Android TV / Fire TV builds
- [docs/TV-VERIFY.md](docs/TV-VERIFY.md) — Smart TV hardware verification checklist
- [docs/MOBILE.md](docs/MOBILE.md) — Android & iOS native architecture
- [docs/PACKAGING.md](docs/PACKAGING.md) — Desktop installers & release packaging
- [docs/SELF-HOSTING.md](docs/SELF-HOSTING.md) — Docker Compose, `PORT` config & Cloudflare tunnel
- [docs/STATUS.md](docs/STATUS.md) — Current release verification status & test coverage map
- [SUPPORT.md](SUPPORT.md) — Troubleshooting, Discussions & bug/security reporting
- [docs/PARITY.md](docs/PARITY.md) & [docs/UPSTREAM.md](docs/UPSTREAM.md) — Historical feature parity archive
