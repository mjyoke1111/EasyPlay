# Status

Where Easy Play is, what has been verified, and what is left. The feature-by-feature
contract is [PARITY.md](PARITY.md); this page is the summary.

_Last verified: **v2.6.0** Flagship Player Upgrades, Modern Obsidian Cinema Rebrand & Open-Source Multiplatform Launch (Pre-play Multi-Source Picker, Sleep Timer, Auto-Skip Intro/Recap, Quick Sub Sync, Live Quality Telemetry, Surprise Me, Obsidian Prism brand kit across all OSes, empty hardcoded fallback domain table, full multi-OS public CI/releases + native Rust `estimateOffset` 14× & `unpackPngTs` 3.2× + standalone TV Stremio/Nuvio HTTP addons & AIOMetadata)._

## Verify it yourself

```bash
npm run build          # core + server + ui
npm run build:native   # optional Rust N-API accelerator (unpackPngTs 3.2x, estimateOffset 14x)
npm test               # 47 core + 112 server tests (native Rust & JS parity)
npm run smoke:site     # real server + real UI in Chrome: 104 checks, screenshots in .ref/shots
npm run check:versions # one version across every package, const.ts and the release tag
npm run audit:deps     # fails nothing, but prints any dependency nothing imports
npm run check:docs     # every `npm run …` and file link in the docs must resolve
npm run smoke:live     # needs internet: 13 checks on real input - HLS/DASH/MPEG-TS playback, the engine on real pages, a real M3U
npm run dist:all       # rebuild .wgt, webOS, installer and APK, and check each bundle
npm run smoke:desktop  # 9 checks on the packaged app: its window, its bridge, and a real site window
npm run desktop        # Electron (see the note below)
npm run server         # standalone server on :8085 for TVs and phones
```

Electron note: in a DSH Desktop shell `ELECTRON_RUN_AS_NODE=1` is inherited, so
`npx electron .` silently runs plain Node. Launch it with the variable cleared:

```bat
set ELECTRON_RUN_AS_NODE=&& "node_modules\electron\dist\electron.exe" .
```

Windows installer (this route was verified on the machine below):

```bat
cd packages\desktop
set CSC_IDENTITY_AUTO_DISCOVERY=false
"C:\Program Files\nodejs\node.exe" ..\..\node_modules\electron-builder\cli.js --win nsis --publish never
:: → dist\Easy Play Setup 1.0.0.exe  (unsigned; AppImage/DMG need CI or their own OS)
```

Two environment facts make the shortcuts fail: `node` on PATH is the DSH Desktop
shim, so the CLI receives its own path as an argument, and the packaged `dist` script inherits
the same problem. The packaged app was booted from `dist\win-unpacked\easyplay.exe`
with `EASYPLAY_SMOKE=1` and printed `SMOKE OK`, then `resources\ui` and
`resources\server` were checked to carry the current build.

## What is built

| Layer | What |
|---|---|
| `packages/core` | types, M3U / HLS master / XMLTV / SRT parsers, catalog normalisation, ad-block matching |
| `packages/server` | API, **site engine** (persistent Chromium driving roles.js / spatnav.js / frame.js), sources and indexes, catalog (Cinemeta + TMDB addon + OMDb), IPTV (M3U / Xtream / Stalker, EPG, health check, pins), downloads (queue, pause/resume, connections, remux, silence check), subtitles (OpenSubtitles + TheSubtitleDB + SubDL + Subsource + Stremio addons, .zip + ASS→WebVTT + encoding-aware, + **sync to audio**), casting (Chromecast, DLNA, and between Easy Play screens with an approval prompt + remote), trackers (Trakt, Simkl, AniList, MAL, PunchPlay), WARP, stream proxy |
| `packages/ui` | one React app for desktop, browser, Tizen, webOS and phones as a PWA: player, catalog, title pages, IPTV, downloads, settings, one search, hold-OK menus, cursor mode, seven languages, TV focus system |
| `packages/desktop` | Electron shell: server in-process, its own site window (same engine files as the server host) |
| `packages/mobile` | the same web app in a Capacitor shell (Android `EasyPlay.apk` built; iOS scaffolded) + notes ([README](../packages/mobile/README.md)) |

All ported AnantPlay 2.28.0 checklist items are done; CI-only/signing exceptions are macOS `.dmg` builds (`macos-14` runner builds `arm64`/`x64`) and iOS `.ipa` signing (covered by PWA today). The engine is shared: the backtick-heavy
site scripts in `packages/server/assets/site/` are injected by both hosts, so a fix
to a site behaviour lands on the PC and the TV at once.

## Updates, and the one trade-off you must know

The installed desktop app updates itself: `electron-updater` is bundled, the build
writes `latest.yml` and `resources/app-update.yml` (provider: this GitHub repo), and
Settings → Updates has **Download & install** next to the check. Browsers and TVs only
link to the release.

**The builds are unsigned**, so electron-builder needs
`win.verifyUpdateCodeSignature: false` to emit update metadata at all — an unsigned
installer has no publisher to verify against. That means an update is installed
without checking who signed it, so **only ever let it update from this repo's own
releases**. Buy a code-signing certificate (or sign on CI) before distributing builds
publicly, set `win.sign.publisherName`, drop `verifyUpdateCodeSignature`, and bump
`electronUpdaterCompatibility` to `>=7` when electron-updater 7 leaves alpha (the
current stable, 6.8.11, is what the config declares).

Two build-environment notes that cost an hour each: electron-builder's CLI must be
started with the real `node.exe` (the DSH shim passes its own path as an argument),
and a build into an existing `dist/` can fail with `EBUSY` because sync clients hold
the freshly written `easyplay.exe` — package into a fresh
`--config.directories.output=dist-build2` when that happens.

## What is not done, and why

| Item | Why it is open |
|---|---|

| WARP bypass per site | Chromium's proxy is per browser context, and the engine shares one context so logins survive. A per-site bypass needs one context per site (memory cost) or a proxy the browser can switch per request. |
| Self-install updates on desktop | the check and the release link are in place; installing needs signed artifacts published from a tagged CI run. |
| Long-form copy in seven languages | the shell, player menus, site browser and search are translated; descriptions and long paragraphs are still English. |
| Desktop installers | the workflow builds NSIS/DMG/AppImage on native runners, but only on a `v*` tag — that needs a real release. |
| Android phone / Android TV app | done — see [packages/mobile/README.md](../packages/mobile/README.md): the SDK and JDK 17 are installed and `EasyPlay.apk` was built and inspected. A store build needs a signing keystore. |
| iOS / iPadOS | the PWA installs from Safari today. The Capacitor project is scaffolded and a macos-14 CI job compiles it unsigned for the simulator; producing a distributable .ipa needs your Apple signing identity. |

## Judgement calls (deliberately not “fixed”)

- **Site sign-in** is done on the page's own form with the browser's typing mode. A
  shared credential dialog would put every site's password in one browser context.
- **One Chromium context for all sites** — logins and cookies survive restarts, like
  AnantPlay's WebView, at the cost of the per-site proxy above.
- **Server-side site browser** instead of a per-device one: a TV cannot host a browser,
  so the PC does the browsing and the TV shows JPEG frames + a key/pointer relay.
  The desktop keeps its own window because it is faster there.
- **`siteRules` are per host**, not per URL: streaming sites put players on many paths.

## Where the tests are

| File | Covers |
|---|---|
| `packages/server/test/server.test.ts` | API surface: settings, sources, indexes, catalog rows, IPTV (channels, health, pins, history, stream playlists), downloads (naming, folder, live/DRM, playback), library, data clearing, subtitles (addon), sync endpoint, trackers, update check, WS cast/remote, legacy sources.txt |
| `engine.test.ts` | real Chromium: opens a fixture site, captures its manifest, serves frames, per-site ad-block exemption |
| `subsync.test.ts` | synthetic WAVs: aligned, 12 s early, silence, junk |
| `zip.test.ts` | ZIP reader: stored, deflated, .vtt over .srt, junk |
| `omdb.test.ts` | ratings parsing: RT row, N/A, miss, junk |
| `sound.test.ts` | ffprobe fixtures: with audio, silent, missing file |
| `packages/server/test/aio.test.ts` | AIOMetadata manifest parsing, age ratings, cast portraits, `tmdb.trending` Week, `RecsService` scoring |
| `packages/server/test/events.test.ts` | Live sports events filtering/country-favorites ranking, auto-source offering, sports IPTV channel ordering |
| `packages/server/test/unpng.test.ts` | Unpng PNG-to-TS decompression (`iTXt` + filtered 8-bit pixels) and `/api/proxy` `.m3u8` + Range handling |
| `packages/server/test/native.test.ts` | Native Rust N-API loader (`easyplay-native.<os>-<arch>.node`), `EASYPLAY_DISABLE_NATIVE=1` / `FAST_ANYTHING_DISABLE=1` fallback, and bit-for-bit Rust vs JS parity for `unpackPngTs` & `estimateOffset` |
| `packages/server/native` | `cargo test` Rust unit tests for scanline unfiltering and PCM RMS cross-correlation |
| `packages/core/test/qr.test.ts` | Zero-dep ISO/IEC 18004 QR matrix validation and inline SVG rendering |
| `packages/server/test/racer.test.ts` | v2/v2.3 Smart Auto-Best Source (`scoreRaceCandidate`, `probeStreamQuality`, `extractFromPage` static-CDN filter, `StreamRacer` Tier-1 HTTP & Tier-2 Chromium racing/cleanup/cache/sticky source, adaptive & persistent `race-stats.json` telemetry/cooldowns/ranking/reset, `warmRace` coalescing/HTTP progress/`cancelWarm`, `proxyHandler` master/VOD cache + 2-hop PNG-TS lookahead/Range 206 + transient 502 retry + DASH `.mpd` rewriting, `/api/health` platform/siteEngine, Service Worker route safety regression, and `CatalogService` SWR + in-flight coalescing) |
| `scripts/smoke-site.mjs` | the whole chain in a real browser, 98 checks |

Tests that need a tool (Chrome, ffmpeg) skip themselves when it is missing instead of
failing, so `npm test` stays green on a bare machine.
