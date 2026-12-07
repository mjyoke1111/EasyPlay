# Status

Current verification status for **easyPLAY** across all supported platforms.

_Last verified: **v3.2.0** — 32-Op FastAnything Rust N-API Hyper-Engine (`115/115` Rust unit tests, `0` clippy warnings, `100,000+` parity fuzz cases, `773.5×` faster 50 MB XMLTV channel scan, `276.4×` faster health-masked 100k IPTV at `0.60 ms`, `150.4×` faster 100k IPTV at `0.62 ms`, `25.4×` faster 10k off-heap Search Corpus at `1.32 ms`, `+0.01 MB` V8 heap on 500k XMLTV, `4.24 ms` for 1k EPG zaps = `10,551×`, `440 ns` FxHash 174k adblock), Ponytail red-team security hardening (DNS-rebinding-proof SSRF guard, `/api/proxy` XSS sandbox, pinned `wireproxy v1.0.9` + SHA-256, `/ws` CSWSH + PIN rate limiter, MPEG-TS `0x47` local media guard, Electron `sandbox: true` + `contextIsolation: true`), Native Multi-Debrid Cloud Manager (Real-Debrid / TorBox / AllDebrid / Premiumize), Smart Auto-Play Profiles + Android Media3 Dolby Vision→HDR10 Fallback, Customizable Home Rows, 0-RTT Speculative Stream Pre-Warming (`4.04 ms` warm start, `4.13×`), 4-Conn Range-Coalescing Proxy (`302.85 MB/s`, `98.2%` hit rate), `0.645 ms` pre-compressed Brotli `/api/home` (`5.45 KB br`), Cinema Player v3.2 Auto-Recovery Watchdog + Progressive Hold-Seek + Subtitle Safe-Lift, Android JVM JUnit 4 + SDK 34 `app-debug.apk` (`10.6 MB`) + `aapt2` leanback verified, Smart TV `file://` 25/25 E2E + real Electron Xvfb 15/15 E2E + 153/153 Browser & Mobile E2E, and 7 voiced 1080p multi-platform demo videos — verified 100% across all **18 Google Colab gates**._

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
npm run smoke:site     # Real server + real UI in Chromium (153 checks)
npm run smoke:live     # Live internet checks: HLS ladder, DASH, MPEG-TS, download, adblock & M3U (13 checks)
npm run smoke:tv       # Smart TV bundle & living-room D-pad smoke test
```

## Architecture Summary

| Layer | Responsibility |
| :--- | :--- |
| `packages/core` | Types, M3U / HLS master / XMLTV / SRT / ASS parsers, catalog normalization, Stremio stream parser, ISO/IEC 18004 QR SVG generator, ad-block matching |
| `packages/server` | Express API, Playwright site engine + `StreamRacer` v3 (UCB1 + hover prefetch), HTTP/2 parallel range read-ahead HLS/DASH/PNG-TS proxy, pre-compressed Brotli/ETag Home & catalog cache, IPTV/EPG grid+search, Watch Party sync rooms, Local Media library, downloads, subtitles + Colab-calibrated 3-biquad Rust audio auto-sync, casting, trackers, WARP, `/stremio/*`, `/pair`, `/api/sync/*`, `/api/perf` |
| `packages/server/native` | Optional 32-op FastAnything Rust N-API crate (`rewriteM3u8Native`, `rewriteMpdNative`, inverted off-heap 100k IPTV w/ health bitmask, 10k Search Corpus & 500k EPG arenas, `parseM3uNative`, `srtToVttNative`, `assToVttNative`, `parseVttNative`, `fuzzyScoreBatchNative`, `parseStreamMetaNative`, `extractMediaUrlsNative`, off-heap 174k `Blocklist`, `unpackPngTs`, `estimateOffset`/`estimateOffsetAdvanced`, plus ops #28–#32: `parseStremioStreamsBatchNative`, `scoreRankStreamsNative`, `rewriteAndExtractM3u8Native`, `epgChannelIdsNative`, `estimateOffsetFromVttNative`) with 100,000+ parity fuzz cases & automatic pure-JS fallback |
| `packages/ui` | Single React + Vite app for Desktop, Web/PWA, Android, iOS, Samsung Tizen & LG webOS (`dist/` code-split ESM; `dist-tv/` & `dist-tv-byo/` classic `file://` ES2017 IIFE) — Cinema Player v3 (Audio DSP, Video Enhancer, Dual Subs, Watch Party, Mini-EPG), Virtualized IPTV + EPG Grid + 2×2 Multi-View, Local Media, `Ctrl+K` Command Palette, IndexedDB SWR cache |
| `packages/desktop` | Electron shell with in-process server, GPU/HEVC/AV1 zero-copy video decode, zero-dep Discord Rich Presence IPC, local drag-and-drop, System Tray, `powerSaveBlocker`, `easyplay://` protocol |
| `packages/mobile` | Capacitor Android (Phone / Android TV / Fire TV: `NativeExoPlayer` w/ Frame-Rate Match + `DynamicsProcessing` DSP + `SimpleCache`, `LocalProxyServer` w/ 24 MB VOD lookahead, lock-free `NativeAdBlocker`, `NativeDownloader`, `NativeSiteEngine`, `StremioHost`, PiP actions) & iOS (`NativeAvPlayer` AirPlay 2/PiP/Now Playing, `LocalIosProxy`, `AVAudioSession`, `NWBrowser` Bonjour) |
| `packages/tizen` & `packages/webos` | Samsung Tizen 5.0–8.0 (`config.xml`, `$WEBAPIS`) & LG webOS 4–24 (`appinfo.json`, `webos-bridge.js`, `splash.png`) manifests |

## Release Notes & Signing

- Desktop installers (`.exe`, `.dmg` `arm64`/`x64`, `.AppImage` & `.deb` `x64`/`arm64`), standalone Rust N-API `.node` prebuilds, `EasyPlay.apk` / `EasyPlay-debug.apk`, `EasyPlay-ios-simulator.zip`, `EasyPlay.wgt`, `EasyPlay-BYO.wgt`, `app.easyplay.tv_*.ipk`, `easyplay-webos.zip`, and multi-arch GHCR Docker images (`linux/amd64`, `linux/arm64`) are built on native GitHub Actions runners on every `v*` tag in [.github/workflows/release.yml](../.github/workflows/release.yml) with unified & per-platform SHA-256 checksums.
- Community builds are currently unsigned (`win.verifyUpdateCodeSignature: false` for desktop auto-updates); only install updates from the official [`mjyoke1111/EasyPlay` Releases](https://github.com/mjyoke1111/EasyPlay/releases).

## Test Coverage Map

| Suite | Coverage |
| :--- | :--- |
| `packages/core/test/*.test.ts` | Ad-block, catalog/deeplink ranking, Multi-Debrid/AutoPlay/HomeRow helpers, `cleanAioUrl`, library normalization, M3U/HLS/XMLTV/SRT/ASS/WebVTT/Stremio + `localMediaStreamType` & `convertSubtitleTextToVtt`, O(N) large-file regression, QR SVG, static ES2017 TV compatibility guard (**73 tests**) |
| `packages/server/native` | Rust `cargo test` unit tests for all 32 ops: HLS/MPD rewriters & fused rewrite+extract, inverted 100k IPTV channel arena w/ health bitmask, off-heap Search Corpus arena & 500k XMLTV/EPG arena + `epgChannelIdsNative`, M3U, SRT/ASS/WebVTT, fuzzy batch search, Stremio batch parser & stream ranker, HTML extractors, FxHash `DomainArenaSet` 174k adblock matcher, PNG-TS unfiltering w/ multi-`iTXt` bomb cap, and fused VTT 3-biquad DF2T SubSync (**115 tests**, `0` clippy warnings) |
| `packages/server/test/*.test.ts` | Full API surface, **17 Ponytail Red-Team security & chaos tests** (SSRF/DNS-rebinding, `/api/proxy` XSS sandbox, `/ws` CSWSH, PIN rate limiting, MPEG-TS `0x47` local media guard, WARP SHA-256 pinning, secret masking, Watch Party membership/hostToken), Multi-Debrid 4-provider cloud engine, 0-RTT `prewarmStream`, Playwright engine, `StreamRacer` v3.2, 4-conn range-coalescing proxy ring cache, Brotli/ETag Home cache, IPTV/EPG grid/search/prewarm, `/api/perf`, AIOMetadata, MDBList, Simkl/Trakt, Watched, Profiles + Kids Mode, Episode Calendar, Stremio Catalog Addons, Unpng, subtitle ZIP/sync, OMDb, 32-op Rust vs JS parity + **100,000-case fuzz suite** (**175 tests**, native & `EASYPLAY_DISABLE_NATIVE=1`) |
| `packages/desktop/test/*.test.cjs` | Loopback/IPv6/IMDS SSRF isolation, `isAllowedNav` exact origin guard, `sandbox: true` + `contextIsolation: true` `site-preload.cjs` static audit, local-path & external-player 4K hwdec command hardening, power-save refcounting, zero-dep Discord Rich Presence IPC buffer/backoff/framing, and Electron preload bridge (**29 tests**) |
| `packages/ui/test/*.test.ts` | Reactive `store.ts` `Object.is` shallow-equality & `useStoreSelector` stability, O(1) horizontal row spatial D-pad navigation, and safe external URL validation (**23 tests**) |
| `packages/mobile/android` | Pure-JVM Android JUnit 4 suites (`NativeAdBlockerTest`, `LocalProxyServerTest`, `StremioHostTest`, `NativeExoPlayerDvTest`) via `./gradlew testDebugUnitTest` + SDK 34 `app-debug.apk` (`10.6 MB`) + `aapt2` Leanback verification |
| `scripts/smoke-tv.mjs` | Real Smart TV `file://` 10-foot E2E harness (Samsung Tizen BYO + LG webOS, `Origin: null` + PNA CORS, 26 remote keys, spatial D-pad, `0–9` numpad `.p-zap-osd`, `ChannelUp`/`ChannelDown`, `setScreenSaver`, 5% overscan, 0 console errors — **25 checks**) |
| `scripts/smoke-desktop.mjs` | Real Electron Desktop E2E under `xvfb-run` (`--dev`, live `contextIsolation`, live SSRF IPC block, live `SITE_PARTITION` loopback block + HLS capture — **15 checks**) |
| `scripts/smoke-site.mjs` | End-to-end real Chromium UI + server engine suite + 12-route `390×844` mobile sweep including Multi-Debrid Cloud Manager, `autoPlayProfile` & `homeRows`, 32-op `/api/perf`, Local Media `.ts` + sidecar WebVTT, Watch Party 2-context UI chat & `403` auth, IMDS SSRF `403`, Stream Picker + DV fallback, Household Profiles + Kids Mode, Episode Calendar, Watched, External Player, `Ctrl+K` Command Palette, `/multiview`, IPTV v3 tabs & 24h EPG, themes & casting (**153 checks**) |
| `scripts/smoke-live.mjs` | Real internet HLS ladder, DASH (`dashjs`), MPEG-TS (`mpegts.js`), live download, real `<video>` adblock + JPEG frame, WebVTT cue render + 206 seek, and public M3U IPTV parsing (**13 checks**) |
| `scripts/colab-full-test.py` | Reproducible **18-gate Google Colab full-stack CI harness** (cargo fmt + clippy `-D warnings`, 115 Rust tests, 32-op release build, monorepo + check:versions/docs/audit:deps, core/desktop/UI unit tests, 175 native & 175 pure-JS server+security tests, 100,000-case parity fuzz, Smart TV builds + strict verify, 25 Smart TV `file://` E2E, 15 Electron Desktop Xvfb E2E, 153 Browser+Mobile E2E, 13 live media E2E, Android JVM JUnit 4 + APK + `aapt2`, and 16-benchmark / 26-threshold regression suite) |
