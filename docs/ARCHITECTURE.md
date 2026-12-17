# easyPLAY Architecture

> For agent onboarding, platform branch write scopes, hard compatibility invariants, and the full verification playbook, see [AGENTS.md](../AGENTS.md). For operational guides, see [ADDONS-AND-DEBRID.md](ADDONS-AND-DEBRID.md), [API.md](API.md), [SELF-HOSTING.md](SELF-HOSTING.md), and [TESTING.md](TESTING.md).

## Packages

| Package | Role |
|---|---|
| `@easyplay/core` | Platform-neutral: types, M3U (IPTV) / HLS master / XMLTV / SRT / ASS parsers, deep stream extractor (`extract.ts`), catalog normalization, Stremio stream parser, QR SVG generator, ad-block matching, and bundled offline feed fallbacks. Dual CJS + ESM output (ES2017 runtime compatible). |
| `@easyplay/server` | The "brain". Express API, WebSocket casting/sync/Interactive Watch Party Lounge rooms (shared video queue w/ live media switch, live group polls, custom room name & 4 ambiance themes `cinema`/`living`/`drivein`/`neon`, chat history, typing indicators, emoji reactions, quick activities, roster, lock/kick, strict `hostToken` auth, 15s heartbeat), Multi-Debrid Cloud Manager (`debrid.ts`: concurrent provider racing for Real-Debrid, TorBox, AllDebrid, Premiumize + automatic P2P `infoHash` resolution), hardened `worker_threads` + VM sandboxed Nuvio JS scraper engine (`nuvio-plugin-worker.ts`, `nuvio-plugins.ts`), Playwright Chromium site engine + `StreamRacer` v3.9 (streaming per-addon fan-in, 4K headroom, UCB1, hover prefetch, live-benchmarked 147-host ranking & top-SPA priority queue), DNS-pinned SSRF guard (`ssrf.ts`), HTTP/2 parallel range read-ahead HLS/DASH/PNG-TS proxy (highest-first variant/MPD sorting, 0-RTT `prewarmStream`, `rangeMetaCache` 0 ms `HEAD`, chunk coalescing, CSP sandbox), pre-compressed Brotli/ETag Home & catalog cache (with profile-aware `homeRev`), IPTV services (M3U/Xtream/Stalker + inverted 100k channel arena + 500k off-heap EPG grid/search), Local Media folder library (RFC 7233 Range + ETag + sidecar VTT), download manager (HLS/DASH/file→MP4), casting (Chromecast via castv2, DLNA via UPnP SOAP, timestamp-preserving screen-to-screen handoff), OpenSubtitles + parallel multi-addon subtitle pipeline + 3-biquad Rust audio auto-sync, **Stremio/Nuvio addon** (`/stremio/*`), zero-dep **mDNS advertiser** (`_easyplay._tcp.local`), rate-limited **TV Quick-Pair** (`/api/pair/*` + `/pair`), bounded **cross-device sync** (`/api/sync/*`), live `/api/perf` diagnostics, optional **34-op Rust N-API FastAnything crate** (`lib.rs`, `util.rs`, `json.rs`, + domain modules), and atomic JSON persistence. |
| `@easyplay/ui` | One React + Vite app for every screen: Home (customizable rows, 1-click Hero Play, in-app trailers) / Movies / TV / Sports / Anime / Debrid Cloud / IPTV (virtualized 100k list + 24h EPG Grid + 2-Up/2×2 Multi-View) / Local Media / Calendar / Downloads / Search / Performance / Settings + Frame-1 Peak-Quality Cinema Player v3.8 (Auto-Recovery Watchdog, Progressive Hold-Seek, Speed-Adjusted `Ends at` clock, Audio DSP Rack, Video Enhancer, Dual Subtitles, Split-Theatre Watch Party Lounge w/ ExoPlayer/AVPlayer/Desktop camera fix & synchronized native viewport insets, desktop right-sidebar & mobile portrait top-video/bottom-lounge layout, WebRTC mesh call w/ participant Spotlight, per-peer local volume/mute, front/back camera flip, speaking rings & screen share, Shared Video Queue w/ live media switch, Live Group Polls, customizable Room Name & 4 Ambiance Themes `Cinema`/`Cozy`/`Drive-In`/`Neon`, live chat w/ typing indicators & emoji reactions, Quick Activities, lock/kick & QR/link invite, MediaSession API, `0–9` IPTV channel zap, Gamepad/controller nav, cached-geometry D-pad spatial navigation, remote media keys, TV overscan safe-margin, IndexedDB SWR cache, PWA `protocol_handlers`, and iOS/iPadOS safe-area insets). Emits code-split ESM (`dist/`), classic single-file `file://` TV IIFE (`dist-tv/`), and Apps2Samsung BYO TV IIFE (`dist-tv-byo/`) with lazy `vendor/standalone.js` & `vendor/party-engine.js`. |
| `@easyplay/desktop` | Electron shell (Win/macOS/Linux). Runs the server in-process (`skipSiteWarmup`); adds the sandboxed loopback-isolated site browser (`persist:easysites` with `webRequest` ad/SSRF blocking, popup denial, stream sniffing, bundled `injectFrame`), zero-flash `ready-to-show` startup, GPU/HEVC/AV1 zero-copy video decode switches, Wayland auto-hint, zero-dep Discord Rich Presence IPC, local drag-and-drop & file picker, OS System Tray (headless-safe) with background-server mode, `powerSaveBlocker` during playback, and SSRF-hardened `easyplay://` + `stremio://` + `nuvio://` protocol handling. |
| `packages/mobile` | Capacitor native app for **Android Phone, Android TV, Fire TV, and iOS / iPadOS**. Android ships native Media3 `NativeExoPlayer` (`ExoDolbyVisionGuard`, `ExoAudioDsp`, `ExoPcmDspProcessor`, `ExoVideoFilter`, `setViewportInsets` / `exoSetViewportInsets` split-theatre resizing, viewport cap cleared for 4K, 60 Mbps initial estimate, frame-rate match, embedded `C.TRACK_TYPE_TEXT` subtitles, `DynamicsProcessing` DSP, background-init 96 MB `SimpleCache`), `LocalProxyServer` (`ProxySsrfGuard`, `ManifestRewriter`, `PngTsUnpacker`, 24 MB VOD cache + DASH/HLS prewarm), 174k `NativeAdBlocker`, resumable `NativeDownloader`, `NativeSiteEngine`, `NativeCast`, `AppUpdater` (single-pass APK verify), `StremioHost` (LAN Stremio/Nuvio addon), `DeepLinkSanitizer`, `NsdManager` LAN discovery, WebView `onPermissionRequest` camera/mic runtime grants for Watch Party calls, audio focus ducking + headphone-unplug auto-pause, interactive PiP actions, and native brightness gestures. iOS ships `NativeAvPlayer` (`startsOnFirstEligibleVariant`, `avPrewarm`, `avSetViewportInsets` split-theatre resizing, CoreImage/Metal GPU video filters, AirPlay 2, PiP, embedded `AVMediaSelectionGroup` audio/subs, Now Playing, haptics), loopback `LocalIosProxy` (`BoundedLruCache`, TCP `noDelay`, 86400s streaming timeout + 60s DNS SSRF cache), `AVAudioSession` playback + voice-chat recovery (`avSetVoiceChat`), `NWBrowser` Bonjour LAN discovery (`_easyplay._tcp`), and sanitized `easyplay://`/`stremio://`/`nuvio://` schemes. |
| `packages/tizen` · `packages/webos` | Smart TV manifests and native bridges. `scripts/build-tizen.mjs` packages the classic `file://` IIFE bundle into `EasyPlay.wgt` (personal full build) or `EasyPlay-BYO.wgt` (`--byo`, clean public BYO build distributed as `EasyPlay-Tizen.wgt` via `mjyoke1111/EasyPlay-Tizen` for Apps2Samsung). `scripts/build-webos.mjs` builds `easyplay-webos/` with `webos-bridge.js` supporting both modern LG `window.webOSSystem` / `window.webOSServiceBridge` (webOS 22–24 / OSE) and legacy `PalmSystem` / `PalmServiceBridge` (webOS 4–6). |

## The site engine (one engine, every screen)

`packages/server/assets/site/` holds the in-page engine: `roles.js` (what an element
is), `spatnav.js` (TV cursor), `frame.js` (servers/qualities/audio lists, episodes,
pop-ups, manifest byte-sniffing) and `autosearch.js`. Both hosts run the same files:

- **Electron** injects them into a visible site window (`packages/desktop/main.cjs`).
- **Server** (`packages/server/src/engine/`) drives a real Chromium through
  `playwright-core`: one persistent profile (logins survive), ad/tracker hosts
  blocked at request level, pop-ups denied, the `window.EasyPlay` bridge bound per
  context, and one `Sniffer` per session. Clients use `/api/site`:

```
POST /api/site {url,title,search}   → open a site (the auto-play flow starts)
GET  /api/site/:id                  → snapshot: step, streams, servers, blocked
GET  /api/site/:id/frame            → one JPEG frame (TV-friendly <img> polling)
POST /api/site/:id/input            → {key} | {pointer} | {text} | {scroll}
POST /api/site/:id/{scan,play,choose,episode,back,navigate}
```

That is what makes a Tizen or LG TV a first-class citizen: it cannot host a
browser, so the PC's browser browses for it and the TV shows the picture. When a
stream appears `step` becomes `ready` and every client opens its own player.

`npm run smoke:site` proves the whole chain against a fixture site: picture,
servers found, stream handed to the player, no console errors, no layout overflow.

## Discovery, TV Quick-Pair, Sync & Stremio/Nuvio

- **mDNS + Discovery (`mdns.ts`, `/api/discover`):** On LAN binds, the server advertises `_easyplay._tcp.local` and `easyplay.local` via UDP multicast pointing to the primary physical LAN IPv4 (`selectLanAddresses()`). Android (`NsdManager`) and iOS (`NWBrowser`) discover hosts natively; TVs probe `easyplay.local:8085` and saved hosts.
- **TV Quick-Pair (`pair.ts`, `/api/pair/*`, `/pair`):** Unpaired TVs request a 6-character pairing code + QR SVG from the server; a phone opens `/pair?code=XXXXXX` to send the host URL and optional PIN straight to the TV without typing on a remote.
- **Cross-Device Sync (`sync.ts`, `/api/sync/snapshot`, `/api/sync/merge`):** Deterministic last-write-wins / deduped union merge for Continue Watching, Favorites, My List, IPTV playlists, and Sites across devices, broadcasting WebSocket `sync` updates.
- **Stremio & Nuvio Addon (`/stremio/*`):** Exposes `/stremio/manifest.json`, `/stremio/configure` (with quality filters & QR code), and `/stremio/stream/:type/:id.json` on both the Node server and Android's on-device `StremioHost.java`.

## Request flows

**Site playback (desktop):** Sites screen → *Site browser* → Electron session blocks ad hosts (`core.isBlockedUrl`), denies pop-ups, sniffs media URLs (`isLikelyMediaUrl`) → captured list in UI → Player. The player proxies URLs that need a Referer/UA via `/api/proxy`.

**Site playback (fetch):** UI → `POST /api/extract {pageUrl}` → server fetches the page, unescapes embedded JSON (`\/`, `\u002F`), unpacks inline scripts, scans for `.m3u8/.mpd/.mp4/webm/ts`, filters ads, returns candidates → Player. Heavy-JS sites return `needsBrowser: true` → browser mode.

**TV playback:** TV loads the classic `file://` UI (`dist-tv/` or `dist-tv-byo/`), connects to the PC/Docker/Android LAN server (Settings → Connection or Quick-Pair). Every stream URL is requested through `/api/proxy?url=…&ua=…&ref=…`, which:
1. adds wildcard CORS + Private Network Access headers (`Origin: null` safe for `file://` TVs),
2. injects Referer/UA the stream requires,
3. passes Range headers through (seeking works) and unpacks PNG-disguised MPEG-TS segments.

**IPTV:** playlists of kind `m3u` (parse + optional UA/referrer opts), `xtream` (player_api: live/VOD URLs built from credentials, series + episodes endpoints), `stalker` (handshake → Bearer token → get_all_channels, lazy `create_link` resolution at play time). EPG: XMLTV parsed into a per-playlist program cache; `now/next` served per channel.

**Downloads:** HLS → best variant → segments concatenated → ffmpeg remux to MP4 when available (else `.ts` kept). DASH → MPD parsed (SegmentTemplate + SegmentTimeline, `$Number$`/`$Time$` templating) → init + segments concatenated (valid fMP4). Progress broadcast over WebSocket (`downloads` events).

**Resume & sync:** the player saves position every 5 s keyed by `site + stream path` into the server store and merges across standalone devices via `/api/sync/merge` — so the TV, desktop, and phone share Continue Watching.

**Intro skip:** per-series markers `{start,end}` (set from the player's ⓘ menu). While inside the window the Skip button shows; with `introAutoskip` enabled the player jumps automatically. Markers sync through the server, so marking once fixes it everywhere.

## Storage

`JsonStore` = one atomic JSON file per collection in the data dir (`settings`, `sources`, `iptv`, `iptv-state`, `resume`, `favorites`, `intros`) plus `downloads/`. Chosen over SQLite to avoid native builds on Windows; workloads are small.

## Proxying / WARP

`buildDispatcher()` picks: configured HTTP(S) proxy (`undici.ProxyAgent`), configured SOCKS5 or Cloudflare WARP (`socksDispatcher`, a self-contained SOCKS5 CONNECT implementation tunneling undici's `Agent` connector with IPv4-first DNS — WARP uses `socks5://127.0.0.1:40000`), or direct.
