# Status

Current verification status for **Easy Play** across all supported platforms.

_Last verified: **v3.1.0** — 24-Op FastAnything Rust N-API Hyper-Engine (`66` Rust unit tests, `20,000+` parity fuzz cases, `7.86×` faster 50k IPTV arena load, `+0.01 MB` V8 heap on 500k XMLTV, `7.5 µs/zap`), Range-Coalescing Parallel Proxy (`117–125 MB/s`, `98.2%` hit rate, `8 → 3` thundering-herd coalescing), `1.31 ms` pre-compressed Brotli `/api/home` (`11.0 KB br`), full-stack SSRF & Watch Party `hostToken` hardening, Local Media `.ts`/`.m2ts`/`.webm` & sidecar subtitle fixes, Cinema Player v3 (Audio DSP, Video Enhancer, Dual Subtitles, Watch Party), Virtualized IPTV + EPG Grid + 2×2 Multi-View, `Ctrl+K` Command Palette, Android ExoPlayer Pro (SDK 34 Gradle verified), iOS `NativeAvPlayer` + `LocalIosProxy`, Desktop loopback-isolated Electron, Smart TV `-50%` D-pad reflows & Tizen/webOS native bridges — verified across all 14 Google Colab gates._

## Verification Commands

Run heavy checks sequentially:

```bash
npm run build          # Build core + server + ui
npm run build:native   # Optional 24-op FastAnything Rust N-API engine (HLS/MPD/IPTV/EPG/SRT/ASS/VTT/Search/Blocklist/PNG-TS/SubSync)
cargo test --manifest-path packages/server/native/Cargo.toml
npm test               # Core (58) + Server (144) + Desktop (19) + UI typecheck — native Rust & JS parity
EASYPLAY_DISABLE_NATIVE=1 npm test -w @easyplay/server
EASYPLAY_FUZZ_SCALE=20 node --test packages/server/dist/test/native.test.js
npm run bench          # Performance benchmark suite (24-op Rust vs pure-JS, 50k IPTV, 500k EPG, 128 MB range proxy)
npm run check:versions # Verify version sync across all platform manifests
npm run check:docs     # Verify all doc links and npm scripts resolve
npm run audit:deps     # Report unused dependencies across workspaces
npm run tv             # Build Tizen + webOS packages and run verify:tv
node scripts/build-tizen.mjs --byo
npm run smoke:site     # Real server + real UI in Chromium (139 checks)
npm run smoke:live     # Live internet checks: HLS ladder, DASH, MPEG-TS, download, adblock & M3U (13 checks)
```

## Architecture Summary

| Layer | Responsibility |
| :--- | :--- |
| `packages/core` | Types, M3U / HLS master / XMLTV / SRT / ASS parsers, catalog normalization, Stremio stream parser, ISO/IEC 18004 QR SVG generator, ad-block matching |
| `packages/server` | Express API, Playwright site engine + `StreamRacer` v3 (UCB1 + hover prefetch), HTTP/2 parallel range read-ahead HLS/DASH/PNG-TS proxy, pre-compressed Brotli/ETag Home & catalog cache, IPTV/EPG grid+search, Watch Party sync rooms, Local Media library, downloads, subtitles + Colab-calibrated 3-biquad Rust audio auto-sync, casting, trackers, WARP, `/stremio/*`, `/pair`, `/api/sync/*`, `/api/perf` |
| `packages/server/native` | Optional 24-op FastAnything Rust N-API crate (`rewriteM3u8Native`, `rewriteMpdNative`, off-heap 50k IPTV & 500k EPG arenas, `parseM3uNative`, `srtToVttNative`, `assToVttNative`, `parseVttNative`, `fuzzyScoreBatchNative`, `parseStreamMetaNative`, `extractMediaUrlsNative`, off-heap 174k `Blocklist`, `unpackPngTs`, `estimateOffset`/`estimateOffsetAdvanced`) with 20,000+ parity fuzz cases & automatic pure-JS fallback |
| `packages/ui` | Single React + Vite app for Desktop, Web/PWA, Android, iOS, Samsung Tizen & LG webOS (`dist/` code-split ESM; `dist-tv/` & `dist-tv-byo/` classic `file://` ES2017 IIFE) — Cinema Player v3 (Audio DSP, Video Enhancer, Dual Subs, Watch Party, Mini-EPG), Virtualized IPTV + EPG Grid + 2×2 Multi-View, Local Media, `Ctrl+K` Command Palette, IndexedDB SWR cache |
| `packages/desktop` | Electron shell with in-process server, GPU/HEVC/AV1 zero-copy video decode, zero-dep Discord Rich Presence IPC, local drag-and-drop, System Tray, `powerSaveBlocker`, `easyplay://` protocol |
| `packages/mobile` | Capacitor Android (Phone / Android TV / Fire TV: `NativeExoPlayer` w/ Frame-Rate Match + `DynamicsProcessing` DSP + `SimpleCache`, `LocalProxyServer` w/ 24 MB VOD lookahead, lock-free `NativeAdBlocker`, `NativeDownloader`, `NativeSiteEngine`, `StremioHost`, PiP actions) & iOS (`NativeAvPlayer` AirPlay 2/PiP/Now Playing, `LocalIosProxy`, `AVAudioSession`, `NWBrowser` Bonjour) |
| `packages/tizen` & `packages/webos` | Samsung Tizen 5.0–8.0 (`config.xml`, `$WEBAPIS`) & LG webOS 4–24 (`appinfo.json`, `webos-bridge.js`, `splash.png`) manifests |

## Release Notes & Signing

- Desktop installers (`.exe`, `.dmg` `arm64`/`x64`, `.AppImage`, `.deb`), `EasyPlay.apk`, `EasyPlay-ios-simulator.zip`, `EasyPlay.wgt`, `EasyPlay-BYO.wgt`, and `easyplay-webos.zip` are built on native GitHub Actions runners on every `v*` tag in [.github/workflows/release.yml](../.github/workflows/release.yml) with SHA-256 checksums.
- Community builds are currently unsigned (`win.verifyUpdateCodeSignature: false` for desktop auto-updates); only install updates from the official [`mjyoke1111/EasyPlay` Releases](https://github.com/mjyoke1111/EasyPlay/releases).

## Test Coverage Map

| Suite | Coverage |
| :--- | :--- |
| `packages/core/test/*.test.ts` | Ad-block, catalog/deeplink ranking, library normalization, M3U/HLS/XMLTV/SRT/ASS/WebVTT/Stremio + `localMediaStreamType` & `convertSubtitleTextToVtt`, O(N) large-file regression, QR SVG, static ES2017 TV compatibility guard (58 tests) |
| `packages/server/native` | Rust `cargo test` unit tests for HLS/MPD rewriters, off-heap 50k IPTV channel arena & 500k XMLTV/EPG arena, M3U, SRT/ASS/WebVTT, fuzzy batch search, Stremio/HTML extractors, 174k adblock matcher, PNG-TS unfiltering, and 3-biquad DF2T SubSync (66 tests) |
| `packages/server/test/*.test.ts` | Full API surface, SSRF & Watch Party `hostToken` auth, Local Media `.ts`/ETag/system-dir guards, Playwright engine, `StreamRacer` v3, range-coalescing proxy ring cache, Brotli/ETag Home cache, IPTV/EPG grid/search/prewarm, `/api/perf`, AIOMetadata, MDBList, Simkl/Trakt, Watched + season batch, Profiles + Kids Mode, Episode Calendar, Stremio Catalog Addons, Unpng, subtitle ZIP/sync, OMDb, 24-op Rust vs JS parity + 20,000+ fuzz suite (144 tests, native & `EASYPLAY_DISABLE_NATIVE=1`) |
| `packages/desktop/test/*.test.cjs` | Loopback/IPv6/IMDS SSRF isolation, local-path & external-player command hardening, power-save refcounting, zero-dep Discord Rich Presence IPC buffer/backoff/framing, and Electron preload bridge (19 tests) |
| `scripts/smoke-site.mjs` | End-to-end real Chromium UI + server engine suite including Local Media `.ts` + sidecar WebVTT, Watch Party `403` auth, IMDS SSRF `403`, 1080p TV & 390px mobile zero-overflow checks, Stream Picker, Household Profiles + Kids Mode, Episode Calendar, Watched persistence, External Player, Android standalone downloads, Sleep Timer, Auto-Skip Intro, Quick Sub Sync, `Ctrl+K` Command Palette, `/perf`, `/multiview`, IPTV v3 tabs, themes & casting (139 checks) |
| `scripts/smoke-live.mjs` | Real internet HLS ladder, DASH (`dashjs`), MPEG-TS (`mpegts.js`), live download, real `<video>` adblock + JPEG frame, and public M3U IPTV parsing (13 checks) |
| `scripts/colab-full-test.py` | Reproducible 14-gate Google Colab full-stack CI harness (Rust unit + release build, TS builds, Node native & pure-JS tests, 20k parity fuzz, TV verify, Playwright Chromium E2E, live smoke, Android SDK 34 Gradle Media3 compile, and native vs JS benchmarks) |
