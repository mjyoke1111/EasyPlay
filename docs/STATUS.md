# Status

Current verification status for **easyPLAY** across all supported platforms.

_Last verified: **v3.8.0** (+ 7-Platform Real OS Emulator E2E Suite) — `v3.8.0` live Chromium-benchmarked 147-host source ranking, top-SPA `StreamRacer` fix, Android proxied HLS/DASH sniffing, Watch Party camera fix across ExoPlayer/AVPlayer/Desktop (with runtime WebView permissions & synchronized native viewport insets) & Interactive Split-Theatre Watch Party Lounge redesign (desktop right-sidebar / mobile portrait top-video bottom-lounge, WebRTC Spotlight, per-peer local volume/mute, camera flip, speaking rings, screen share, Shared Video Queue w/ live media switching, Live Group Polls, Room Name & 4 Ambiance Themes `Cinema`/`Cozy`/`Drive-In`/`Neon`, Live Chat + Typing Indicators + Emoji Reactions, Lock/Kick, QR Invite & Quick Activities); **4/4 Core CI jobs + 7/7 Real OS Emulator jobs GREEN on `main`** (Real Android 14 Phone KVM, Real Android TV 14 Leanback KVM, Real Tizen 10.0 OS KVM, Real LG webOS 2.28.0 TV OS KVM with `webOSSystem`/`PalmSystem` bridge, Real Windows Desktop Electron + `win32-x64` Rust, Real macOS Desktop + Xcode iOS 18.6 Simulator, and Smart TV `file://` + 22-check 6 End-User Journeys + 154 Web/Mobile + 18 Live Media), backed by the 32-Op FastAnything Rust N-API Hyper-Engine (`118/118` Rust unit tests, `0` clippy warnings, `100,000+` parity fuzz cases), `80/80` core, `206/206` server + Ponytail red-team security & Watch Party Lounge tests, `33/33` desktop, `66/66` UI, and `13` Android JVM JUnit 4 suites (`62` tests). See [docs/TESTING.md](TESTING.md) for the full matrix, [docs/ROADMAP.md](ROADMAP.md) for the Phase 2 plan, and `v3.7.0` / `v3.6.x`._

## Verification Commands

Run heavy checks sequentially:

```bash
npm run build          # Build core + server + ui
npm run build:native   # Optional 32-op FastAnything Rust N-API engine (inverted IPTV/search/EPG/blocklist + HLS/MPD/VTT/SRT/ASS/SubSync)
cargo test --manifest-path packages/server/native/Cargo.toml
npm test               # Core + Server + Desktop + UI tests — native Rust & JS parity
EASYPLAY_DISABLE_NATIVE=1 npm test -w @easyplay/server
EASYPLAY_FUZZ_SCALE=100 node --test packages/server/dist/test/native.test.js
npm run bench          # Performance benchmark suite (32-op Rust vs pure-JS, 100k IPTV, 10k off-heap search, 500k EPG, 0-RTT prewarm)
npm run check:versions # Verify version & build-code sync across all platform manifests
npm run check:docs     # Verify all doc links, images, scripts, and npm scripts resolve
npm run audit:deps     # Report unused workspace deps & guard root package.json dependencies
npm run build:tizen && npm run build:webos && node scripts/build-tizen.mjs --byo && node scripts/verify-tv.mjs --strict
npm run smoke:site     # Real server + real UI in Chromium (154 checks)
npm run smoke:journeys # 6 end-user UX journeys (Debrid infoHash, Nuvio JS sandbox, RTL/themes, Profiles, IPTV, Standalone)
npm run smoke:desktop  # Real Electron Desktop GUI + security isolation + HLS capture (15 checks)
npm run smoke:live     # Live internet checks: HLS ladder, DASH, MPEG-TS, download, adblock & M3U (18 checks)
npm run smoke:tv       # Smart TV file:// bundle & living-room D-pad smoke test (25 checks)
```

## Architecture Summary

| Layer | Responsibility |
| :--- | :--- |
| `packages/core` | Types, M3U / HLS master / XMLTV / SRT / ASS parsers, catalog normalization, Stremio stream parser, ISO/IEC 18004 QR SVG generator, ad-block matching |
| `packages/server` | Express API, Playwright site engine + `StreamRacer` v3.8 (UCB1 + hover prefetch + 4K addon racing + live-benchmarked 147-host ranking + top-SPA priority queue), HTTP/2 parallel range read-ahead HLS/DASH/PNG-TS proxy, pre-compressed Brotli/ETag Home & catalog cache, IPTV/EPG grid+search, Interactive Watch Party Lounge rooms (shared queue w/ live media switch, live polls, room name & 4 ambiance themes, chat/typing, reactions, activities, lock/kick, `hostToken` auth), Local Media library, downloads, subtitles + Colab-calibrated 3-biquad Rust audio auto-sync, casting, trackers, WARP, `/stremio/*`, `/pair`, `/api/sync/*`, `/api/perf` |
| `packages/server/native` | Optional 32-op FastAnything Rust N-API crate (`lib.rs`, `util.rs`, `json.rs`, `url_util.rs`, `hls.rs`, `mpd.rs`, `iptv.rs`, `search.rs`, `streams.rs`, `subtitles.rs`, `subsync.rs`, `adblock.rs`, `unpng.rs`) — `rewriteM3u8Native`, `rewriteMpdNative`, inverted off-heap 100k IPTV w/ health bitmask, 10k Search Corpus & 500k EPG arenas, `parseM3uNative`, `srtToVttNative`, `assToVttNative`, `parseVttNative`, `fuzzyScoreBatchNative`, `parseStreamMetaNative`, `extractMediaUrlsNative`, off-heap 174k `Blocklist`, `unpackPngTs`, `estimateOffset`/`estimateOffsetAdvanced`, plus ops #28–#32: `parseStremioStreamsBatchNative`, `scoreRankStreamsNative`, `rewriteAndExtractM3u8Native`, `epgChannelIdsNative`, `estimateOffsetFromVttNative` with 100,000+ parity fuzz cases & automatic pure-JS fallback |
| `packages/ui` | Single React + Vite app for Desktop, Web/PWA, Android, iOS, Samsung Tizen & LG webOS (`dist/` code-split ESM; `dist-tv/` & `dist-tv-byo/` classic `file://` ES2017 IIFE w/ lazy `vendor/standalone.js` & `vendor/party-engine.js`) — Cinema Player v3.8 (Audio DSP, Video Enhancer, Dual Subs, Split-Theatre Watch Party Lounge w/ camera visibility fix & native insets, Spotlight, per-peer volume/mute, flip/screen share, queue, polls, 4 ambiance themes, typing indicators, activities & QR invite, Mini-EPG), Virtualized IPTV + EPG Grid + 2×2 Multi-View, Local Media, `Ctrl+K` Command Palette, IndexedDB SWR cache |
| `packages/desktop` | Electron shell with in-process server (`skipSiteWarmup`), GPU/HEVC/AV1 zero-copy video decode, zero-dep Discord Rich Presence IPC, local drag-and-drop, System Tray, `powerSaveBlocker`, `easyplay://` protocol |
| `packages/mobile` | Capacitor Android (Phone / Android TV / Fire TV: `NativeExoPlayer` w/ `ExoDolbyVisionGuard`, `ExoAudioDsp`, Frame-Rate Match & `SimpleCache`, `LocalProxyServer` w/ `ProxySsrfGuard`, `ManifestRewriter`, `PngTsUnpacker` & 24 MB VOD lookahead, lock-free `NativeAdBlocker`, `NativeDownloader`, `NativeSiteEngine`, `NativeCast`, `AppUpdater`, `StremioHost`, PiP actions) & iOS (`NativeAvPlayer` w/ `startsOnFirstEligibleVariant`, AirPlay 2/PiP/Now Playing, `LocalIosProxy` w/ `BoundedLruCache`, `AVAudioSession` voice-chat mode, `NWBrowser` Bonjour) |
| `packages/tizen` & `packages/webos` | Samsung Tizen 5.0–10.0 (`config.xml`, `$WEBAPIS`) & LG webOS 4–24 (`appinfo.json`, `webos-bridge.js` with `webOSSystem`/`PalmSystem` support, `splash.png`) manifests |

## Release Notes & Signing

- Desktop installers (`.exe`, `.dmg` `arm64`/`x64`, `.AppImage` & `.deb` `x64`/`arm64`), standalone Rust N-API `.node` prebuilds, `EasyPlay.apk` / `EasyPlay-debug.apk`, `EasyPlay-ios-simulator.zip`, `EasyPlay.wgt`, `EasyPlay-BYO.wgt`, `app.easyplay.tv_*.ipk`, `easyplay-webos.zip`, and multi-arch GHCR Docker images (`linux/amd64`, `linux/arm64`) are built on native GitHub Actions runners on every `v*` tag in [.github/workflows/release.yml](../.github/workflows/release.yml) with unified & per-platform SHA-256 checksums.
- Community builds are currently unsigned (`win.verifyUpdateCodeSignature: false` for desktop auto-updates); only install updates from the official [`mjyoke1111/EasyPlay` Releases](https://github.com/mjyoke1111/EasyPlay/releases).

## Test Coverage Map

| Suite | Coverage |
| :--- | :--- |
| `packages/core/test/*.test.ts` | Ad-block, catalog/deeplink speed ranking (`scoreHostSpeedPriority`), Multi-Debrid/AutoPlay/HomeRow/`PlayerBarPin` helpers, `cleanAioUrl`, library normalization, M3U/HLS/XMLTV/SRT/ASS/WebVTT/Stremio + `localMediaStreamType` & `convertSubtitleTextToVtt`, O(N) large-file regression, QR SVG, static ES2017 TV compatibility guard (**80 tests**) |
| `packages/server/native` | Rust `cargo test` unit tests for all 32 ops (`util.rs` + `json.rs` helpers): HLS/MPD rewriters & fused rewrite+extract, inverted 100k IPTV channel arena w/ health bitmask, off-heap Search Corpus arena & 500k XMLTV/EPG arena + `epgChannelIdsNative`, M3U, SRT/ASS/WebVTT, fuzzy batch search, Stremio batch parser & stream ranker, HTML extractors, FxHash `DomainArenaSet` 174k adblock matcher, PNG-TS unfiltering w/ multi-`iTXt` bomb cap, and fused VTT 3-biquad DF2T SubSync (**118 tests**, `0` clippy warnings) |
| `packages/server/test/*.test.ts` | Full API surface, Ponytail Red-Team security & chaos tests (SSRF/DNS-rebinding, `/api/proxy` XSS sandbox, `/ws` CSWSH, PIN rate limiting, MPEG-TS `0x47` local media guard, WARP SHA-256 pinning, secret masking, Watch Party Lounge membership/hostToken/queue/polls/themes/typing/activities/reactions/lock/kick), Multi-Debrid 4-provider concurrent cloud + `infoHash` resolution, sandboxed Nuvio JS `worker_threads` + VM engine, 0-RTT `prewarmStream` + DASH/HLS prewarm, Playwright engine, `StreamRacer` sub-3s prober + `POST /api/site/race/probe` + top-SPA priority scheduling, 4-conn range-coalescing proxy ring cache, Brotli/ETag Home cache, IPTV/EPG grid/search/prewarm, `/api/perf`, AIOMetadata, MDBList, Simkl/Trakt, Watched, Profiles + Kids Mode, Episode Calendar, Stremio Catalog/Subtitle Addons, Unpng, subtitle ZIP/sync, OMDb, 32-op Rust vs JS parity + **100,000-case fuzz suite** (**206 tests**, native & `EASYPLAY_DISABLE_NATIVE=1`) |
| `packages/desktop/test/*.test.cjs` | Loopback/IPv6/IMDS SSRF isolation, `isAllowedNav` exact origin guard, `sandbox: true` + `contextIsolation: true` `site-preload.cjs` static audit, `sanitizeDeepLink` (`easyplay://`/`stremio://`/`nuvio://`), local-path & external-player 4K hwdec command hardening, power-save refcounting, zero-dep Discord Rich Presence IPC buffer/backoff/framing, `electron-builder` v27 schema validation, and crash recovery (**33 tests**) |
| `packages/ui/test/*.test.ts` | Reactive `store.ts` `Object.is` shallow-equality & `useStoreSelector` stability, O(1) horizontal row spatial D-pad navigation, standalone sub-3s adaptive racer & prober, customizable `playerBarPins` + lazy overlays, Watch Party Lounge & camera/insets checks, deep-link sanitization, Frame-1 playback helpers, and URL/UX helpers (**66 tests**) |
| `packages/mobile/android` | Pure-JVM Android JUnit 4 suites (**13 classes / 62 tests**: `AppUpdaterTest`, `DeepLinkSanitizerTest`, `ExoPcmDspProcessorTest`, `ExoVideoFilterTest`, `LocalProxyServerTest`, `MainActivityPipTest`, `NativeAdBlockerTest`, `NativeCastTest`, `NativeDownloaderTest`, `NativeExoPlayerDvTest`, `NativeExoPlayerTracksTest`, `NativeSiteEngineTest`, `StremioHostTest`) via `./gradlew testDebugUnitTest` + SDK 34 `app-debug.apk` + `aapt2` Leanback verification |
| `.github/workflows/emulator-e2e.yml` | **7-Platform Real OS Emulator E2E Suite**: Real Android 14 Phone KVM (`scripts/e2e-android-emulator.sh`), Real Android TV 14 Leanback KVM, Real Tizen 10.0 OS KVM (`scripts/e2e-tizen-emulator.sh`), Real LG webOS 2.28.0 TV OS KVM (`scripts/e2e-webos-emulator.sh`), Real Windows Electron GUI + `win32-x64` Rust, Real macOS Electron + Xcode iOS 18.6 Simulator, and Smart TV `file://` + 6 End-User Journeys + Web/Mobile + Live Media |
| `scripts/smoke-user-journeys.mjs` | **6 End-User UX Journeys**: live OpenSubtitles v3 + search, 1-click `#/import` → P2P `infoHash` Debrid + sandboxed Nuvio JS → `<video>` + multi-subs, Obsidian/OLED/Daylight themes + Arabic RTL + TV D-Pad + 390px Mobile, Multi-Profile + Kids isolation, 1-click M3U/EPG IPTV, and zero-server Standalone bundle import |
| `scripts/smoke-tv.mjs` | Real Smart TV `file://` 10-foot E2E harness (Samsung Tizen BYO + LG webOS, `Origin: null` + PNA CORS, 26 remote keys, spatial D-pad, `0–9` numpad `.p-zap-osd`, `ChannelUp`/`ChannelDown`, `setScreenSaver`, 5% overscan, 0 console errors — **25 checks**) |
| `scripts/smoke-desktop.mjs` | Real Electron Desktop E2E (`--dev`, live `contextIsolation`, live SSRF IPC block, live `SITE_PARTITION` loopback block + HLS capture — **15 checks**) |
| `scripts/smoke-site.mjs` | End-to-end real Chromium UI + server engine suite + 12-route `390×844` mobile sweep (**154 checks**) |
| `scripts/smoke-live.mjs` | Real internet HLS ladder, DASH (`dashjs`), MPEG-TS (`mpegts.js`), live download, real `<video>` adblock + JPEG frame, WebVTT cue render + 206 seek, and public M3U IPTV parsing (**18 checks**) |
| `scripts/colab-full-test.py` | Reproducible **18-gate Linux x86_64 full-stack CI harness** covering Rust, unit/security/parity fuzz, Smart TV builds, Electron, Browser/Mobile, live media, Android JUnit + APK, and 16 benchmarks / 26 thresholds |
