# Status

Current verification status for **Easy Play** across all supported platforms.

_Last verified: **v2.9.0** — End-to-End Hyper-Speed & Reliability Overhaul: Rust N-API `rewriteM3u8Native` (`6.3×`) & off-heap 174k `Blocklist` (`5.5×` load, `0 MB` V8 heap), zero-copy `undici.request()` proxy (`140.4 MB/s`), `4,091×` faster indexed IPTV EPG, 2-request single-round-trip Home boot (`-85%` API calls, `-62%` DOM nodes, `-69%` `<img>`), Mark Season Watched, Kids Mode & OAuth mutex hardening, Android `NativeExoPlayer` decoder leak fix + resumable HLS downloads, Tizen `webapis.js` & webOS Magic Remote._

## Verification Commands

Run heavy checks sequentially:

```bash
npm run build          # Build core + server + ui
npm run build:native   # Optional Rust N-API accelerator (rewriteM3u8 6.3x, Blocklist 0MB V8, unpackPngTs 3.2x, estimateOffset 14x)
cargo test --manifest-path packages/server/native/Cargo.toml
npm test               # Core (49) + Server (125) tests — native Rust & JS parity
EASYPLAY_DISABLE_NATIVE=1 npm test -w @easyplay/server
npm run check:versions # Verify version sync across all platform manifests
npm run check:docs     # Verify all doc links and npm scripts resolve
npm run audit:deps     # Report unused dependencies across workspaces
npm run tv             # Build Tizen + webOS packages and run verify:tv
node scripts/build-tizen.mjs --byo
npm run smoke:site     # Real server + real UI in Chromium (122 checks)
npm run smoke:live     # Live internet checks: HLS ladder, DASH, MPEG-TS, download, adblock & M3U (13 checks)
```

## Architecture Summary

| Layer | Responsibility |
| :--- | :--- |
| `packages/core` | Types, M3U / HLS master / XMLTV / SRT / ASS parsers, catalog normalization, Stremio stream parser, ISO/IEC 18004 QR SVG generator, ad-block matching |
| `packages/server` | Express API, Playwright site engine + `StreamRacer`, HLS/DASH/PNG-TS proxy, IPTV, downloads, subtitles + 14× Rust audio auto-sync, casting (Chromecast/DLNA/remote), trackers, WARP, `/stremio/*`, `/pair`, `/api/sync/*` |
| `packages/server/native` | Optional Rust N-API crate (`rewriteM3u8Native` 6.3×, off-heap 174k `Blocklist`, `unpackPngTs` 3.2×, `estimateOffset` 14×) with automatic pure-JS fallback |
| `packages/ui` | Single React + Vite app for Desktop, Web/PWA, Android, iOS, Samsung Tizen & LG webOS (`dist/` code-split ESM; `dist-tv/` & `dist-tv-byo/` classic `file://` ES2017 IIFE) |
| `packages/desktop` | Electron shell with in-process server, loopback-isolated site browser, System Tray, `powerSaveBlocker`, `easyplay://` protocol |
| `packages/mobile` | Capacitor Android (Phone / Android TV / Fire TV: `NativeSiteEngine`, `LocalProxyServer`, `StremioHost`, `NsdManager`) & iOS (`AVAudioSession`, `NWBrowser` Bonjour) |
| `packages/tizen` & `packages/webos` | Samsung Tizen 5.0–8.0 (`config.xml`) & LG webOS 4–24 (`appinfo.json`, `splash.png`) manifests |

## Release Notes & Signing

- Desktop installers (`.exe`, `.dmg` `arm64`/`x64`, `.AppImage`, `.deb`), `EasyPlay.apk`, `EasyPlay-ios-simulator.zip`, `EasyPlay.wgt`, `EasyPlay-BYO.wgt`, and `easyplay-webos.zip` are built on native GitHub Actions runners on every `v*` tag in [.github/workflows/release.yml](../.github/workflows/release.yml) with SHA-256 checksums.
- Community builds are currently unsigned (`win.verifyUpdateCodeSignature: false` for desktop auto-updates); only install updates from the official [`mjyoke1111/EasyPlay` Releases](https://github.com/mjyoke1111/EasyPlay/releases).

## Test Coverage Map

| Suite | Coverage |
| :--- | :--- |
| `packages/core/test/*.test.ts` | Ad-block, catalog/deeplink ranking, library normalization, M3U/HLS/XMLTV/SRT/ASS/Stremio + rich stream metadata tag parsers, QR SVG, ES2017 TV compatibility (49 tests) |
| `packages/server/native` | Rust `cargo test` unit tests for HLS M3U8 rewriter, 174k adblock matcher, PNG-TS scanline unfiltering, and PCM RMS cross-correlation (7 tests) |
| `packages/server/test/*.test.ts` | API surface, Playwright engine, `StreamRacer` (enumerate, 9s browser timeout regression, addon-only, telemetry, warm pre-race, proxy, DASH `.mpd`), AIOMetadata, MDBList, Simkl/Trakt bidirectional sync, WatchedManager + season batch, ProfileManager + Kids Mode lock, Settings allowlist, Episode Calendar, Stremio Catalog Addons, `/api/home` SWR cache, indexed IPTV EPG, sports events, Unpng, subtitle ZIP/sync, OMDb, native Rust vs JS parity (125 tests) |
| `scripts/smoke-site.mjs` | End-to-end real Chromium UI + server engine suite including rich Stream Picker badges/filters/sort, Household Profiles + Kids Mode, Episode Calendar, Watched toggle persistence, External Player handoff, Android standalone native downloads, Sleep Timer, Auto-Skip Intro, Quick Sub Sync, Surprise Me, themes, casting, mobile & TV layouts (122 checks) |
| `scripts/smoke-live.mjs` | Real internet HLS ladder, DASH (`dashjs`), MPEG-TS (`mpegts.js`), live download, real `<video>` adblock + JPEG frame, and public M3U IPTV parsing (13 checks) |
