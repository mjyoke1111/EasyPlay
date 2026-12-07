# Status

Current verification status for **Easy Play** across all supported platforms.

_Last verified: **v3.0.0** — 19-Op Rust N-API Hyper-Engine (10,000/10,000 parity fuzzing, 40.9× less V8 heap on 500k XMLTV, 100% Colab-calibrated SubSync), Infuse-grade parallel byte-range read-ahead proxy (`295.2 MB/s`, `96%` ring hit), `0.81 ms` pre-compressed Brotli `/api/home`, Cinema Player v3 (Audio DSP, Video Enhancer, Dual Subtitles, Watch Party), Virtualized IPTV EPG Timeline Grid + 2×2 Multi-View, Local Media Library, `Ctrl+K` Command Palette, Android ExoPlayer Pro/SimpleCache/DynamicsProcessing, iOS `NativeAvPlayer` + `LocalIosProxy`, Desktop GPU/HEVC/Discord RPC, and Tizen/webOS native bridges._

## Verification Commands

Run heavy checks sequentially:

```bash
npm run build          # Build core + server + ui
npm run build:native   # Optional Rust N-API accelerator (19 ops: HLS/MPD/EPG/SRT/ASS/Streams/Blocklist/PNG-TS/3-biquad SubSync)
cargo test --manifest-path packages/server/native/Cargo.toml
npm test               # Core (53) + Server (139) + Desktop (7) tests — native Rust & JS parity
EASYPLAY_DISABLE_NATIVE=1 npm test -w @easyplay/server
npm run check:versions # Verify version sync across all platform manifests
npm run check:docs     # Verify all doc links and npm scripts resolve
npm run audit:deps     # Report unused dependencies across workspaces
npm run tv             # Build Tizen + webOS packages and run verify:tv
node scripts/build-tizen.mjs --byo
npm run smoke:site     # Real server + real UI in Chromium (132 checks)
npm run smoke:live     # Live internet checks: HLS ladder, DASH, MPEG-TS, download, adblock & M3U (13 checks)
```

## Architecture Summary

| Layer | Responsibility |
| :--- | :--- |
| `packages/core` | Types, M3U / HLS master / XMLTV / SRT / ASS parsers, catalog normalization, Stremio stream parser, ISO/IEC 18004 QR SVG generator, ad-block matching |
| `packages/server` | Express API, Playwright site engine + `StreamRacer` v3 (UCB1 + hover prefetch), HTTP/2 parallel range read-ahead HLS/DASH/PNG-TS proxy, pre-compressed Brotli/ETag Home & catalog cache, IPTV/EPG grid+search, Watch Party sync rooms, Local Media library, downloads, subtitles + Colab-calibrated 3-biquad Rust audio auto-sync, casting, trackers, WARP, `/stremio/*`, `/pair`, `/api/sync/*`, `/api/perf` |
| `packages/server/native` | Optional 19-op Rust N-API crate (`rewriteM3u8Native`, `rewriteMpdNative`, off-heap 500k EPG arena, `parseM3uNative`, `srtToVttNative`, `assToVttNative`, `parseStreamMetaNative`, `extractMediaUrlsNative`, off-heap 174k `Blocklist`, `unpackPngTs`, `estimateOffset`/`estimateOffsetAdvanced`) with 10,000/10,000 parity fuzzing & automatic pure-JS fallback |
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
| `packages/core/test/*.test.ts` | Ad-block, catalog/deeplink ranking, library normalization, M3U/HLS/XMLTV/SRT/ASS/Stremio + rich stream metadata tag parsers, O(N) large-file regression, QR SVG, ES2017 TV compatibility (53 tests) |
| `packages/server/native` | Rust `cargo test` unit tests for HLS/MPD rewriters, off-heap XMLTV/EPG arena + overlapping intervals, M3U, SRT/ASS, Stremio/HTML extractors, 174k adblock matcher, PNG-TS unfiltering, and 3-biquad DF2T SubSync (19 tests) |
| `packages/server/test/*.test.ts` | Full API surface, Playwright engine, `StreamRacer` v3, parallel byte-range ring cache, Brotli/ETag Home cache, Watch Party rooms, Local Media library, EPG grid/search/prewarm, `/api/perf`, AIOMetadata, MDBList, Simkl/Trakt, Watched + season batch, Profiles + Kids Mode, Episode Calendar, Stremio Catalog Addons, Unpng, subtitle ZIP/sync, OMDb, 19-op Rust vs JS parity (139 tests, native & `EASYPLAY_DISABLE_NATIVE=1`) |
| `packages/desktop/test/*.test.cjs` | Zero-dep Discord Rich Presence IPC framing/handshake/PING/PONG/SET_ACTIVITY & Electron preload bridge/drag-drop (7 tests) |
| `scripts/smoke-site.mjs` | End-to-end real Chromium UI + server engine suite including Stream Picker badges/filters/sort, Household Profiles + Kids Mode, Episode Calendar, Watched persistence, External Player, Android standalone downloads, Sleep Timer, Auto-Skip Intro, Quick Sub Sync, Watch Party, Local Media, `Ctrl+K` Command Palette, `/perf`, `/multiview`, IPTV v3 tabs, themes, casting, mobile & TV layouts (132 checks) |
| `scripts/smoke-live.mjs` | Real internet HLS ladder, DASH (`dashjs`), MPEG-TS (`mpegts.js`), live download, real `<video>` adblock + JPEG frame, and public M3U IPTV parsing (13 checks) |
