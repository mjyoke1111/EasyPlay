# Status

Current verification status for **Easy Play** across all supported platforms.

_Last verified: **v3.2.0** — 27-Op FastAnything Rust N-API Hyper-Engine v2 (`85` Rust unit tests, `50,000+` parity fuzz cases, `157×` faster 100k IPTV at `0.67 ms`, `26.8×` faster 10k off-heap Search Corpus at `1.39 ms`, `+0.01 MB` V8 heap on 500k XMLTV, `5.89 ms` for 1k EPG zaps = `7,595×`), Native Multi-Debrid Cloud Manager (Real-Debrid / TorBox / AllDebrid / Premiumize), Smart Auto-Play Profiles + Android Media3 Dolby Vision→HDR10 Fallback, Customizable Home Rows, 0-RTT Speculative Stream Pre-Warming (`5.71 ms` warm start, `4.7×`), 4-Conn Range-Coalescing Proxy (`166.5 MB/s`, `98.2%` hit rate), `0.667 ms` pre-compressed Brotli `/api/home` (`11.28 KB br`), Cinema Player v3.2 Auto-Recovery Watchdog + Progressive Hold-Seek + Subtitle Safe-Lift, Android SDK 34 `app-debug.apk` (`10.57 MB`) + `aapt2` leanback verified, Smart TV BYO `860 KB` cold-boot JS, and 6 voiced multi-platform demo videos — verified 100% across all 14 Google Colab gates._

## Verification Commands

Run heavy checks sequentially:

```bash
npm run build          # Build core + server + ui
npm run build:native   # Optional 27-op FastAnything Rust N-API engine (inverted IPTV/search/EPG/blocklist + HLS/MPD/VTT/SRT/ASS/SubSync)
cargo test --manifest-path packages/server/native/Cargo.toml
npm test               # Core (70) + Server (154) + Desktop (20) + UI typecheck — native Rust & JS parity
EASYPLAY_DISABLE_NATIVE=1 npm test -w @easyplay/server
EASYPLAY_FUZZ_SCALE=50 node --test packages/server/dist/test/native.test.js
npm run bench          # Performance benchmark suite (27-op Rust vs pure-JS, 100k IPTV, 10k off-heap search, 500k EPG, 0-RTT prewarm)
npm run check:versions # Verify version sync across all platform manifests
npm run check:docs     # Verify all doc links and npm scripts resolve
npm run audit:deps     # Report unused dependencies across workspaces
npm run build:tizen && npm run build:webos && node scripts/build-tizen.mjs --byo && npm run verify:tv
npm run smoke:site     # Real server + real UI in Chromium (146 checks)
npm run smoke:live     # Live internet checks: HLS ladder, DASH, MPEG-TS, download, adblock & M3U (13 checks)
```

## Architecture Summary

| Layer | Responsibility |
| :--- | :--- |
| `packages/core` | Types, M3U / HLS master / XMLTV / SRT / ASS parsers, catalog normalization, Stremio stream parser, ISO/IEC 18004 QR SVG generator, ad-block matching |
| `packages/server` | Express API, Playwright site engine + `StreamRacer` v3 (UCB1 + hover prefetch), HTTP/2 parallel range read-ahead HLS/DASH/PNG-TS proxy, pre-compressed Brotli/ETag Home & catalog cache, IPTV/EPG grid+search, Watch Party sync rooms, Local Media library, downloads, subtitles + Colab-calibrated 3-biquad Rust audio auto-sync, casting, trackers, WARP, `/stremio/*`, `/pair`, `/api/sync/*`, `/api/perf` |
| `packages/server/native` | Optional 27-op FastAnything Rust N-API crate (`rewriteM3u8Native`, `rewriteMpdNative`, inverted off-heap 100k IPTV, 10k Search Corpus & 500k EPG arenas, `parseM3uNative`, `srtToVttNative`, `assToVttNative`, `parseVttNative`, `fuzzyScoreBatchNative`, `parseStreamMetaNative`, `extractMediaUrlsNative`, off-heap 174k `Blocklist`, `unpackPngTs`, `estimateOffset`/`estimateOffsetAdvanced`) with 50,000+ parity fuzz cases & automatic pure-JS fallback |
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
| `packages/core/test/*.test.ts` | Ad-block, catalog/deeplink ranking, Multi-Debrid/AutoPlay/HomeRow helpers, library normalization, M3U/HLS/XMLTV/SRT/ASS/WebVTT/Stremio + `localMediaStreamType` & `convertSubtitleTextToVtt`, O(N) large-file regression, QR SVG, static ES2017 TV compatibility guard (70 tests) |
| `packages/server/native` | Rust `cargo test` unit tests for HLS/MPD rewriters, inverted 100k IPTV channel arena, off-heap Search Corpus arena & 500k XMLTV/EPG arena, M3U, SRT/ASS/WebVTT, fuzzy batch search, Stremio/HTML extractors, 174k adblock matcher, PNG-TS unfiltering, and 3-biquad DF2T SubSync (85 tests) |
| `packages/server/test/*.test.ts` | Full API surface, Multi-Debrid 4-provider cloud engine & key masking, 0-RTT `prewarmStream`, SSRF & Watch Party `hostToken` auth, Local Media `.ts`/ETag/system-dir guards, Playwright engine, `StreamRacer` v3.2 (Tier-0 Debrid + AutoPlay profile), 4-conn range-coalescing proxy ring cache, Brotli/ETag Home cache, IPTV/EPG grid/search/prewarm, `/api/perf`, AIOMetadata, MDBList, Simkl/Trakt, Watched + season batch, Profiles + Kids Mode, Episode Calendar, Stremio Catalog Addons, Unpng, subtitle ZIP/sync, OMDb, 27-op Rust vs JS parity + 50,000+ fuzz suite (154 tests, native & `EASYPLAY_DISABLE_NATIVE=1`) |
| `packages/desktop/test/*.test.cjs` | Loopback/IPv6/IMDS SSRF isolation, local-path & external-player 4K hwdec command hardening, power-save refcounting, zero-dep Discord Rich Presence IPC buffer/backoff/framing, and Electron preload bridge (20 tests) |
| `scripts/smoke-site.mjs` | End-to-end real Chromium UI + server engine suite including Multi-Debrid Cloud Manager (`#/debrid` 4 providers + 0-overflow TV/390px mobile), `autoPlayProfile` & `homeRows` persistence, 27-op `/api/perf` + `prewarmHits`, Local Media `.ts` + sidecar WebVTT, Watch Party `403` auth, IMDS SSRF `403`, Stream Picker, Household Profiles + Kids Mode, Episode Calendar, Watched persistence, External Player, Android standalone downloads, Sleep Timer, Auto-Skip Intro, Quick Sub Sync, `Ctrl+K` Command Palette, `/multiview`, IPTV v3 tabs, themes & casting (146 checks) |
| `scripts/smoke-live.mjs` | Real internet HLS ladder, DASH (`dashjs`), MPEG-TS (`mpegts.js`), live download, real `<video>` adblock + JPEG frame, and public M3U IPTV parsing (13 checks) |
| `scripts/colab-full-test.py` | Reproducible 14-gate Google Colab full-stack CI harness (85 Rust unit + 27-op release build, TS builds, 154 native & pure-JS tests, 50,000-case parity fuzz, TV verify, 146 Playwright Chromium E2E, 13 live smoke, Android SDK 34 Gradle Media3 compile + full `app-debug.apk` + `aapt2` leanback verify, and native vs JS benchmarks) |
