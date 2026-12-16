# Changelog

All notable changes to **easyPLAY** are documented in this file. See [docs/STATUS.md](docs/STATUS.md) and [docs/TESTING.md](docs/TESTING.md) for current platform verification matrices, and [docs/PARITY.md](docs/PARITY.md) for historical feature parity records.

## v3.8.0

**Intelligent Live-Benchmarked Source Ranking, Fixed Top-SPA Racing, Android Proxied Stream Sniffing, and Interactive Split-Theatre Watch Party Lounge (Camera Fix + Native Insets across all platforms):**

- **Live Chromium-Benchmarked Feed Ranking (`EasyPlay-Feeds` + `EasyPlay`) ([`EasyPlay-Feeds` `deeplinks.mjs`](https://github.com/mjyoke1111/EasyPlay-Feeds/blob/main/scripts/feeds/deeplinks.mjs), [catalog.ts](packages/core/src/catalog.ts), [server/src/catalog.ts](packages/server/src/catalog.ts), [standalone/catalog.ts](packages/ui/src/standalone/catalog.ts)):**
  - Added 2-stage live source benchmarker across all 147 hosts in `EasyPlay-Feeds` (`--playwright` headless Chromium stream extraction + `#EXTM3U` / `<MPD` / `video/*` validation + latency/resolution measurement across recent movies, classic movies, TV `S1E1`, and anime `S1E1`). Identified and demoted 22 dead/parked domains and 24 Cloudflare-blocked hosts while ranking **38 verified direct-extraction hosts** (`score 0..1000`, `directExtract`, `avgMs`, `maxHeight`, `catalogCoverage`) first.
  - Propagated feed benchmark telemetry end-to-end across `@easyplay/core` (`scoreHostSpeedPriority` & `rankDeeplinks`), server/standalone catalogs, `title.tsx` (`rankedMore` & `buildRaceSites`), and `standalone/racer.ts`, while keeping local device runtime speed dominant once measured.
- **Top-Ranked SPA Race Priority & Android Sniffer Upgrades ([engine/racer.ts](packages/server/src/engine/racer.ts), [engine/racer-stats.ts](packages/server/src/engine/racer-stats.ts), [NativeSiteEngine.java](packages/mobile/android/app/src/main/java/app/easyplay/mobile/NativeSiteEngine.java)):**
  - Fixed a starvation bug in `StreamRacer` where top-ranked `#1..#8` HTTP targets returning empty SPA HTML were skipped by Playwright behind lower-ranked `#9..#20` sites (`browserQueue` now launches unresolved top-priority targets immediately after the 80–120 ms HTTP fast-lane check).
  - Expanded Android `NativeSiteEngine.isMediaCandidate` and `AUTO_PLAY_JS` `mediaRe` to detect proxied/obfuscated streams (`m3u8-proxy`, `hls-proxy`, `/hls/`, `%2em3u8`, `%2empd`, `/playlist.txt`, `/index.txt`, `format=m3u8`, `type=hls`, `.m4v`), and added `interactive` mode on `buildAutoPlayJs` so fallback `openSite` playback never mutes video.
- **Watch Party Camera Fix & Interactive Split-Theatre Lounge Redesign ([player.css](packages/ui/src/styles/player.css), [mobile.css](packages/ui/src/styles/mobile.css), [tv.css](packages/ui/src/styles/tv.css), [party-call.ts](packages/ui/src/party-call.ts), [PartyCall.tsx](packages/ui/src/components/PartyCall.tsx), [PlayerOverlays.tsx](packages/ui/src/components/PlayerOverlays.tsx), [player.tsx](packages/ui/src/player.tsx), [watchparty.ts](packages/server/src/watchparty.ts), [routes/media.ts](packages/server/src/routes/media.ts), [party-relay.ts](packages/ui/src/party-relay.ts), [api-types.ts](packages/ui/src/api-types.ts), [api.ts](packages/ui/src/api.ts), [standalone.ts](packages/ui/src/standalone.ts), [App.tsx](packages/ui/src/App.tsx), [MainActivity.java](packages/mobile/android/app/src/main/java/app/easyplay/mobile/MainActivity.java), [NativeExoPlayer.java](packages/mobile/android/app/src/main/java/app/easyplay/mobile/NativeExoPlayer.java), [NativeAvPlayer.swift](packages/mobile/ios/App/App/NativeAvPlayer.swift)):**
  - **Camera Tile Visibility, Floating Circle/Box Bubbles, Voice-Reactive Halo & Native Coexistence ([player.css](packages/ui/src/styles/player.css), [mobile.css](packages/ui/src/styles/mobile.css), [tv.css](packages/ui/src/styles/tv.css), [party-call.ts](packages/ui/src/party-call.ts), [PartyCall.tsx](packages/ui/src/components/PartyCall.tsx), [security.cjs](packages/desktop/lib/security.cjs), [window-tray.cjs](packages/desktop/lib/window-tray.cjs), [entitlements.mac.plist](packages/desktop/build/entitlements.mac.plist), [MainActivity.java](packages/mobile/android/app/src/main/java/app/easyplay/mobile/MainActivity.java), [NativeExoPlayer.java](packages/mobile/android/app/src/main/java/app/easyplay/mobile/NativeExoPlayer.java), [NativeAvPlayer.swift](packages/mobile/ios/App/App/NativeAvPlayer.swift)):** Fixed black Watch Party camera tiles across Android ExoPlayer, iOS AVPlayer, and Desktop by scoping `.player.is-exo > video` solely to the main HTML5 video element, rebinding fresh `MediaStream` + `streamVersion` on track/media transitions with `await syncSenders()` before offer/answer, adding **draggable Floating Camera Bubbles (`◯ Circle` & `▢ Box`, `S/M/L` sizes, `Float`/`Dock` placement, `✥` corner snap, compact single-row quick pill, and self mic-only bubble)** that stay live even while Watch Party is open or minimized, building a **dual-engine real-time voice-reactive surrounding halo** (`AudioContext` RMS + `RTCPeerConnection.getStats()` `audioLevel` fallback driving 60fps `--ep-voice-level` glowing rings, ripple pulse & 3-bar equalizer), adding Desktop `setDisplayMediaRequestHandler` screen sharing + macOS camera/mic entitlements & `NSCameraUsageDescription`/`NSMicrophoneUsageDescription`, adding Android `exoSetVoiceChat` AudioFocus coexistence + thread-safe queued WebView `onPermissionRequest` grants, and synchronizing `exoSetViewportInsets` / `avSetViewportInsets` native surface resizing.
  - **Split-Theatre Docked Lounge & WebRTC Participant Controls:** Docked **Split-Theatre Watch Party Lounge** (`356px` right sidebar on Desktop, `288px` compact sidebar on Phone Landscape, `42vh` top video stage / `58vh` bottom lounge on Phone Portrait), optional docked `PartyCallGrid` with live participant **Spotlight** (click/enlarge full-width tile), **per-peer local audio mute & volume slider (`0–100%`)**, `↺ Flip` front/back camera switching, screen share, and pinned `PartyCallDock` with Bubble Shape/Mode/Size controls; also fixed `.p-spec-pill` single-line ellipsis truncation on narrow screens.
  - **Full Virtual Hangout Lounge (Server WS + Serverless MQTT Relay Parity):** Added 4 segmented lounge tabs (**Chat**, **Queue**, **Polls**, **Room**) featuring a **Shared Video Queue** with live in-room media switching (`party:queue-*` + `party:media-change`), **Live Group Polls** (`party:poll-*`), customizable **Room Name** & **4 Ambiance Themes** (`Cinema`, `Cozy`, `Drive-In`, `Neon` via `party:customize`), **Live Chat** with **Typing Indicators** (`party:typing`), unread counter & floating **Emoji Reactions**, host **Room Lock/Kick**, **Invite Link & QR Code**, and **Quick Activities** (**Roll Dice**, **Flip Coin**, **Random Queue Pick** via `party:activity`).
- **Verified Multi-Platform Coverage (`573` Unit/Security Tests Across 6 Suites):**
  - Verified **`118/118`** Rust (`0` clippy warnings), **`80/80`** Core, **`206/206`** Server (native & pure-JS) + **`15/15`** `100,000`-case fuzz, **`34/34`** Desktop, **`69/69`** UI, **`66/66`** Android JVM JUnit 4 (**`14`** classes incl. `WatchPartyAudioFocusTest`) + APK + `aapt2` Leanback, Smart TV **`885 KB`** std / **`880 KB`** BYO cold-boot JS (< 900 KB, `verify-tv --strict`), **`25/25`** `smoke:tv`, **`15/15`** `smoke:desktop`, **`154/154`** `smoke:site`, **`18/18`** `smoke:live`, **`22/22`** `smoke:journeys`, **`11/11`** real fake-camera/mic Floating Camera & Voice Halo E2E across Desktop / Phone Landscape / Phone Portrait / TV, LG webOS `2.28.0` QEMU (`WebAppMgr` CDP & D-Pad), and **`26/26`** 32-op benchmarks.

## v3.7.0

**Instant Non-Alphabetical Source Auto-Fetch, TV S1E1 Direct Episode Playback, Customizable Player Bar & PiP Close=Pause (all platforms):**

- **Instant Source Race & Non-Alphabetical Mirror Ranking ([catalog.ts](packages/core/src/catalog.ts), [standalone/catalog.ts](packages/ui/src/standalone/catalog.ts), [server/src/catalog.ts](packages/server/src/catalog.ts), [standalone/racer.ts](packages/ui/src/standalone/racer.ts), [engine/racer.ts](packages/server/src/engine/racer.ts)):**
  - **Fixed TV S1E1 Show Overview Bug:** Series Episode 1 (`S1E1` / `S2E1`, etc.) now resolves `tpl.episode ?? tpl.tv` across both standalone UI and server catalog builders instead of dropping `tpl.episode` on `episode <= 1`.
  - **Eliminated Alphabetical Host Bias & Fast-SPA False Positives:** Removed alphabetical `hostKey` tie-breaking in `rankDeeplinks` (`origIdx` order preserved on equal score), capped untried HTML-200 probe boosts (`<= 45`) below verified HTTP/Direct-Play hosts (`+260` `directPlay`), and penalized first-attempt failures immediately.
  - **Instant Zero-Stall Race:** Immediate warm-racing on title/episode selection, `0ms` settle on instant verified `>= 1080p` streams, concurrent HTTP + browser launching, and skipped eager `hls.js` preloading when playing via native mobile engines (`ExoPlayer` / `AVPlayer`).

- **Android & iOS Native Extraction, Quality, Chromecast mDNS & PiP Close=Pause ([NativeSiteEngine.java](packages/mobile/android/app/src/main/java/app/easyplay/mobile/NativeSiteEngine.java), [MainActivity.java](packages/mobile/android/app/src/main/java/app/easyplay/mobile/MainActivity.java), [NativeExoPlayer.java](packages/mobile/android/app/src/main/java/app/easyplay/mobile/NativeExoPlayer.java), [NativeCast.java](packages/mobile/android/app/src/main/java/app/easyplay/mobile/NativeCast.java), [NativeAvPlayer.swift](packages/mobile/ios/App/App/NativeAvPlayer.swift)):**
  - **Pooled Pre-Warmed Android `NativeSiteEngine`:** Added recycled warm `WebView`, idempotent early `fetch` / `XMLHttpRequest` / `HTMLMediaElement.src` manifest capture hooks (`#EXTM3U` / `<MPD` / `atob` hints), automatic modal/onboarding dismissal (`Skip` / `Close` / `Got it`), bounded Play button clicking, `season`/`episode` selection, `2s` probe budget, and a `"Next"` skip-server bar button.
  - **PiP Dismiss = Pause Across All Platforms:** Closing/swiping away Picture-in-Picture now pauses playback and abandons audio focus on Android (`MainActivity` + `ExoPlayer` + WebView `<video>`), iOS (`NativeAvPlayer` `pipRestoringUi`), and Web/Desktop (`player.tsx`), while PiP Expand/Restore continues playback seamlessly.
  - **Native Quality & Chromecast mDNS:** Added iOS `avSetQuality` / `epAv` `setQuality` with HLS master variant levels (`preferredPeakBitRate`), immediate `emitTracks()` on Android `NativeExoPlayer.setQuality`, and `_googlecast._tcp.` `NsdManager` mDNS + SSDP device merging in Android `NativeCast`.

- **All Basics Visible, Working Multi-Platform Controls, Customizable Player Bar Pins & Bundle Slimming ([player.tsx](packages/ui/src/player.tsx), [controls.tsx](packages/ui/src/player/controls.tsx), [menus.tsx](packages/ui/src/player/menus.tsx), [engines.ts](packages/ui/src/player/engines.ts), [helpers.ts](packages/ui/src/player/helpers.ts), [settings-sections.tsx](packages/ui/src/screens/settings-sections.tsx), [vite.config.ts](packages/ui/vite.config.ts)):**
  - Bottom player bar exposes **Subtitles, Audio, Video Quality, Cast, PiP, Fullscreen** + anchored **Settings** cleanly on every screen size (no phone-hidden Quality button; Audio always accessible), with full `dashjs` quality/audio track switching and fallback direct-stream resolution labels.
  - Extra tools (`Episodes`, `Servers`, `Picture & Sound`, `Speed`, `Zoom`, `Tools`, `Sleep`, `Watch Party`) live cleanly in **Settings** (`Stream` / `Playback` / `More`), with 1-tap **Pin/Unpin**, **Move Left/Right**, and **Reset to Defaults** persisted across Settings & Standalone (`playerBarPins`).
  - Enabled universal `esbuild` comment/debugger stripping in Vite, lazy-loaded `WatchPartyOverlay`, `MiniEpgDrawer`, and `PlayerShortcutsOverlay`, and replaced repeated player control/menu JSX with shared descriptor metadata tables (shrinking `player` chunk from `175 KB` to `161.8 KB` with `PlayerOverlays` split into a lazy `22.8 KB` chunk).
- **Verified Multi-Platform Coverage (`553` Unit/Security Tests Across 6 Suites):**
  - Verified **`118/118`** Rust (`0` clippy warnings), **`79/79`** Core, **`204/204`** Server (native & pure-JS) + **`15/15`** `100,000`-case fuzz, **`33/33`** Desktop, **`58/58`** UI, **`61/61`** Android JVM JUnit 4 (**`13`** classes including `MainActivityPipTest`, `NativeCastTest`, `NativeExoPlayerTracksTest`) + APK + `aapt2`, **18/18** Colab multi-platform gates, **22/22** Playwright user journeys, **26/26** Desktop/Mobile player bar & pin persistence checks, and live LG webOS `2.28.0.g` QEMU (`WebAppMgr` CDP & D-Pad).

## v3.6.1

**Sub-3s adaptive source selection & background host prober, Multi-platform Picture & Sound Studio, Android PCM DSP / GPU filters, iOS CoreImage/Metal filters, and hot-path optimizations (all platforms):**

- **Sub-3s Adaptive Source Selection & Background Host Prober ([catalog.ts](packages/core/src/catalog.ts), [NativeSiteEngine.java](packages/mobile/android/app/src/main/java/app/easyplay/mobile/NativeSiteEngine.java), [standalone/racer.ts](packages/ui/src/standalone/racer.ts), [engine/racer.ts](packages/server/src/engine/racer.ts)):**
  - Eliminated cold-start alphabetical mirror sorting and sequential source-loading stalls across Android, iOS, Standalone/TV, Desktop, and Server: added `scoreHostSpeedPriority(...)` and `HostSpeedTelemetry` in `@easyplay/core` (`rankDeeplinks` respects live EWMA latency, `httpWins`, and probe RTT while honoring manual `siteOrder` and cooling down dead/challenged mirrors).
  - **Android `NativeSiteEngine`:** Expanded `httpPool` (12/16) and `probePool` (10/14) threads so concurrent extractions are never queued at 4 workers; added native CORS-free `probeHosts` (`__epHostProbeDone`) bridge, fast-fail HTTP error / WAF / `2.6s` uncommitted navigation guards, `450ms` `AUTO_PLAY_JS` polling, `5s`/`7s` per-site budgets, `3s` `probeStreamQuality`, and full `hostOutcomes` reporting back to standalone stats.
  - **Standalone & Server Racers:** Removed the `550ms` sequential addon stall in `standalone/racer.ts` (addons and sites now race in parallel with automatic cancellation on first instant winner, CORS-safe background host probing on `/api/deeplinks`, and `POST /api/site/race/probe`); upgraded Server `StreamRacer` + `HostStatsTracker` with SSRF-guarded `probeHosts()`, EWMA speed/HTTP weighting, faster sticky hedging (`450ms`), tightened `5.5s` default site budgets (`8s` enumerate), and non-blocking `1.5s` 4K settle caps.
  - Verified **`76/76`** Core, **`202/202`** Server, **`33/33`** Desktop, **`46/46`** UI, **`118/118`** Rust, and **`52/52`** Android JVM JUnit tests (**`10`** classes via `NativeSiteEngineTest`), plus all **18/18** Colab multi-platform gates and **22/22** Playwright user journeys.

- **Multi-Platform Picture & Sound Studio ([player.tsx](packages/ui/src/player.tsx), [controls.tsx](packages/ui/src/player/controls.tsx), [menus.tsx](packages/ui/src/player/menus.tsx), [player-dsp.ts](packages/ui/src/player-dsp.ts), [settings-sections.tsx](packages/ui/src/screens/settings-sections.tsx)):**
  - Promoted to a 1-tap `.p-corner` **Picture & Sound** button (with live active badge), top of Player Settings, and quick Boost / Dialog / Night / Mono controls inside `Audio & Language`, plus **`E`** (open Studio), **`B`** (cycle boost), and **`V`** (cycle picture preset) keyboard shortcuts.
  - **Sound tab:** `100%–400%` (`+12.0 dB`) volume boost with brickwall `DynamicsCompressorNode` soft-limiter, Dialog Boost, Night Mode compressor, Mono downmix, 5-band Cinema EQ (`60 Hz`, `230 Hz`, `910 Hz`, `3.6 kHz`, `14 kHz`) with presets + automatic `Custom` switching, `-5s..+5s` audio sync delay stepper, and `Reset Sound`.
  - **Picture tab:** 6 presets (`Off`, `Cinema`, `Vivid`, `Anime Crisp`, `Night OLED`, `HDR Pop`), 7 fine-tune sliders (`Brightness`, `Contrast`, `Saturation`, `Gamma` SVG filter `#ep-cinema-gamma`, `Warmth`, `Hue`, `Sharpen`), Ambient Cinema Glow, 6 aspect/zoom modes (`Fit`, `Fill`, `16:9`, `21:9`, `4:3`, `Stretch`), hold-to-bypass **`Compare A/B`**, and `Reset Picture`.
  - Unified local + `/api/settings` persistence (`defaultVolumeBoost`, `defaultDialogBoost`, `defaultNightMode`, `defaultMonoAudio`, `defaultEqPreset`, `defaultVideoPreset` alongside `easyplay.audioDsp.v3` and `easyplay.videoEngine.v3`), eliminating the legacy `easyplay.enhance` settings-key split.
- **Android Media3 ExoPlayer Native Engines ([ExoPcmDspProcessor.java](packages/mobile/android/app/src/main/java/app/easyplay/mobile/ExoPcmDspProcessor.java), [ExoVideoFilter.java](packages/mobile/android/app/src/main/java/app/easyplay/mobile/ExoVideoFilter.java), [NativeExoPlayer.java](packages/mobile/android/app/src/main/java/app/easyplay/mobile/NativeExoPlayer.java), [MainActivity.java](packages/mobile/android/app/src/main/java/app/easyplay/mobile/MainActivity.java)):**
  - Added custom Media3 `BaseAudioProcessor` (`ExoPcmDspProcessor`) across API 22–36 for `PCM_16BIT` / `PCM_FLOAT` with 0% CPU flat bypass, 5-band RBJ biquad EQ, Dialogue Clarity, Night Mode envelope compressor, Mono downmix, `400%` boost + `tanh` soft-clip limiter, and `±5s` circular delay buffer while leaving compressed AC3/EAC3/Atmos passthrough untouched.
  - Added `ExoVideoFilter` GPU 4×5 `ColorMatrixColorFilter` on `TextureView` (`RenderEffect` on API 31+, layer `Paint` on API 22–30; zero-cost identity bypass), full 6-mode zoom/aspect support, and the `exoSetVideoFilter` bridge.
- **iOS / iPadOS AVPlayer Native Engine ([NativeAvPlayer.swift](packages/mobile/ios/App/App/NativeAvPlayer.swift), [tv-native.ts](packages/ui/src/tv-native.ts), [native.ts](packages/ui/src/player/native.ts)):**
  - Added `CoreImage` + `Metal` `AVPlayerItemVideoOutput` GPU video filter pipeline (auto-paused at identity/PiP) with explicit `CoreVideo` import, 6 aspect/zoom modes, `avSetVolume` / `avSetAudioDsp` / `avSetVideoFilter` JS bridges, and automatic Web Audio DSP handoff for MSE/MP4 streams.
- **Hot-Path Optimizations & Verification (527/527 Tests Across 6 Suites):**
  - Fixed `ensureAudioChain()` checking `urlRef.current` instead of `video.currentSrc` (preventing spurious proxy reloads on `blob:` MSE streams and preserving seek position on MP4 proxy handoffs); memoized Player Controls/Menus; replaced sort-for-top-1 paths in `racer.ts`, `catalog.ts`, and `debrid-providers.ts` with linear scans; compacted CSS/API helpers.
  - Expanded Android JUnit 4 coverage (`ExoPcmDspProcessorTest`, `ExoVideoFilterTest`, `NativeSiteEngineTest`) to **10 classes / 52 tests** (`118` Rust + `76` Core + `202` Server + `33` Desktop + `46` UI + `52` Android = **527 unit/security tests**).

## v3.6.0

**Interactive synced voice/video Watch Party, repo-wide audit fixes and performance pass (all platforms):**

- **easyPLAY Watch Party (synced voice/video & chat):**
  - **Chat history** for late joiners (server ring buffer + retained relay topic) and **interactive roster with host badge**, mic/cam/screen indicators, and full responsive/TV-safe styling.
  - **Emoji reactions** (animated floating reactions visible over the video even when the Watch Party panel is closed, allow-listed, member-only, rate-limited) and **screen sharing** (`getDisplayMedia`, with proper turn-off state relay) in the WebRTC mesh call.
  - **Host lock room / kick guest** (host-token protected), WS membership enforcement on `party:state` even under `allowGuestControl`, host identity persisted across refresh via `sessionStorage` and forwarded on call re-joins, room switch resets stale state, duplicate host state sync removed.
  - **iOS Voice Chat audio session:** `AppDelegate.swift` and `NativeAvPlayer.swift` preserve `.playAndRecord` and expose `avSetVoiceChat` so foreground/route/AVPlayer transitions never kill Watch Party microphone capture.
  - Relay (serverless standalone mode) gains history/reactions/screen/lock/kick/roster with retained history topic.
- **Instant Startup & Peak-Quality-First Playback (All Platforms):**
  - **Highest quality on Frame 1 (HLS + DASH):** Server proxy (`proxy.ts`), Android `LocalProxyServer`, and iOS `LocalIosProxy` reorder HLS master variants AND DASH `<Representation>` blocks highest resolution/bandwidth first, proactively prewarming peak video (height-first, fixing HEVC 4K vs H.264 1080p) + matching `AUDIO` group renditions, AES-128 `#EXT-X-KEY` URIs, live-edge tail segments, DASH init + first segments, non-faststart MP4 EOF `moov` tail chunks, and 0 ms `HEAD` responses from `rangeMetaCache`.
  - **Zero throwaway low-res probes:** `hls.js` starts with `testBandwidth: false`, 35 Mbps initial estimate (uncapped on 4K Smart TVs; only capped when `deviceMemory <= 1`), `autoStartLoad: false`, worker-aware `capLevelOnFPSDrop`, and pins `startLevel`/`nextLoadLevel` to peak allowed quality on `MANIFEST_PARSED`; `dash.js` initializes at 35 Mbps with `initialRepresentationRatio: { video: 1 }`, `fastSwitchEnabled: true`, VOD `#t=` start fragment, and fatal error recovery; Multi-View tiles start at peak quality too.
  - **Android ExoPlayer, Site Engine & Proxy:** Cleared ExoPlayer viewport size caps (`clearViewportSizeConstraints()`) so 1080p phones/TV UIs can play 4K on Frame 1, raised initial bandwidth estimate to 60 Mbps (`setResetOnNetworkTypeChange(false)`), 450 ms fast-start / 12 s back-buffer, skipped double-caching loopback URLs and moved `SimpleCache` init off the UI thread; fixed `probeStreamQuality()` HTTP 206 / 16 KB manifest truncation so `seedManifest()` fires reliably for both HLS and DASH; sorted Tier-1 regex matches by resolution before probing, enabled WebView HTTP caching during racing, prewarmed top backup alongside winner, and deferred 250k-domain adblock disk parsing & NSD discovery past first paint.
  - **iOS AVPlayer, Proxy & Launch:** Enabled `startsOnFirstEligibleVariant = true` (iOS 14+), exposed `avPrewarm` on `EasyPlayIosNative`, fixed resume double-fetch (seeks on `.readyToPlay` before starting playback), added TCP `noDelay = true` on `LocalIosProxy` (`NWListener`), checked RAM manifest/segment caches before synchronous DNS SSRF checks, prefetched `#EXT-X-KEY` URIs, guarded `prewarm` against binary MP4s, and offloaded `AVAudioSession` IPC + deferred Bonjour discovery off the launch main thread.
  - **Server Engine, Racer, Debrid, Addons & Electron Desktop:** Added 120 s LRU cache + coalescing to `queryStreamAddon`, raced enabled Debrid providers concurrently via `Promise.any` (aborting losers), kept 4K contenders alive instead of aborting on 1080p sticky/HTTP hits, moved Playwright adblock/lightweight checks before async DNS lookups and bundled 6 `addInitScript` calls into 1 CDP call, added Chromium background-throttling flags, parallelized keyless OpenSubtitles + cached subtitle searches 10 min, added 450 ms hedged catalog mirror racing + bounded `isAnime`, routed platform/brand catalog endpoints through precompressed Brotli cache, and stopped Electron Desktop from launching a duplicate headless Playwright browser (`skipSiteWarmup`), opening the window immediately and bundling `injectFrame`.
  - **UI Cache, Render Hot Path & Service Worker:** Replaced global cache wipes on playback/library mutations with prefix-targeted `invalidateApiCache()` + `idbDeleteByPrefix()`, fixed Home rail query-param cache misses, wired `watched`/`profiles`/`favorites`/`mylist`/`continueWatching` into `home.bootstrap` SWR cache, split player boot calls so settings/resume apply in ~5 ms without waiting on `skipTimes`, throttled native Exo/AV tick re-renders, memoized Watch Party overlays, eliminated $O(N^2)$ list dedupe, and optimized `sw.js` (memoized caches, parallel lookups, stale-while-revalidate icons).
  - **Smart TV Cold Boot & Standalone Mode:** Split `standalone.ts` into lazy `vendor/standalone.js` (Chrome 53 safe + BYO-clean, **~815 KB** cold-boot JS / **~810 KB** BYO vs 900 KB strict cap), parallelized standalone deeplinks/sports/IPTV refresh, cached standalone stream-addon queries with 550 ms head-start, enabled `/api/site/race/warm` across iOS/Tizen/webOS/PWA, and wired iOS `avPrewarm`.
- **Architecture & Modularization (508/508 Tests Across 6 Suites):**
  - Decomposed oversized hotspots across Core, Server, Desktop, UI, Rust N-API (`util.rs`, `json.rs`), Android Java (`ProxySsrfGuard`, `ManifestRewriter`, `PngTsUnpacker`, `ExoDolbyVisionGuard`, `ExoAudioDsp`, `AppUpdater`, `NativeCast`), and iOS Swift (`BoundedLruCache`, unified URL/header/player helpers), expanding Android JUnit coverage to **8 classes / 40 tests** and total verified suite count to **508** (`118` Rust + `75` Core + `199` Server + `33` Desktop + `43` UI + `40` Android).
- **Performance:**
  - Parallel TMDB language+genre page pool and curated language buckets; precompressed response cache for catalog meta/similar/recs (`refresh=1` bypasses).
  - Server catalog search now uses a 90 s bounded cache + in-flight coalescing + parallel budgeted AIO/Cinemeta race (no 15–30 s stalls on slow AIO); stream-addon fan-out bounded to 8 concurrent with a 2 MB response cap.
  - `ChannelHealth.buildMask` cached O(1) by channel array & mutation version (invalidated on `markWorking`/`restore`/flush) with an empty-store fast path; `MiniEpgDrawer` and `PlayerShortcutsOverlay` memoized so player ticks skip overlay re-renders.
  - Search loads sources/site index/continue list once per mount (4→2 API calls per keystroke), catalog search cached 60 s client-side, no duplicate static scan per keystroke.
  - Home custom rows load in parallel; health offline counts cached 1 s; poster cards use `content-visibility: auto`.
  - Search voice button gated for TV (compile-time), `Array.prototype.flat` removed from TV bundle paths, grouped `:focus-visible` rules split for Chrome 53 compatibility.
- **Audit fixes:**
  - Infinite-scroll sentinel re-observes when items change (no stalled grids); list screen resets filter/sort on route change.
  - IPTV `refresh`/`refreshEpg` now track a per-playlist generation counter so an in-flight refresh can never resurrect a deleted playlist.
  - Android: AppUpdater verifies APK package name + versionCode (rejects downgrades/foreign APKs), DeepLinkSanitizer decodes percent-encoded query/fragment before scheme check, NativeCast sends live `streamType` and correct content types for ts/mkv/hls/dash.
  - Server: `warmRace` now resolves and passes Debrid streams; release workflow gates tag versions against `package.json`; TV classic cast routes return `[]`/`{ok:false}`; low-memory TV gets text cast pills.
  - Fixed Player remount key including `partyCode`.

## v3.5.0

**Repo audit, Buy Me a Coffee support link, main-screen Cast button, and cross-platform performance pass:**

- **Buy Me a Coffee:** `https://buymeacoffee.com/mjyoke1111` added to the GitHub README badge and support line, `.github/FUNDING.yml` (Sponsor button on the repo page), the gh-pages homepage footer, and in-app **Settings → About → Buy Me a Coffee** (all platforms).
- **Cast button on the main player control bar:** one tap opens the Cast & Screens panel directly (other easyPLAY screens, AirPlay, Chromecast/DLNA with network scan) — no longer buried in Settings. On TV builds the panel still opens; the standalone cast route now returns `[]`/`{ok:false}` on classic TV instead of falling through to `{}`.
- **Performance:**
  - Language + genre catalog pool: all 10 TMDB pages fetched in parallel (was up to 10 sequential round trips); curated Top-rated/Classics language buckets fetched in parallel.
  - `/api/catalog/:type/meta/:id`, `/similar/:id`, `/recs/:id` now served from the pre-serialized brotli/ETag response cache (immutable until 60 s TTL, `refresh=1` bypasses).
  - Search screen loads sources, site index and continue-watching once per mount instead of on every keystroke (from 4 API calls per query to 2); catalog search cached client-side for 60 s.
  - Home custom rows (MDBList + catalog addons) fetched in parallel instead of sequentially after settings load.
  - Poster grid cards use `content-visibility: auto` + `contain-intrinsic-size` so offscreen cards skip layout/paint on large lists (web.dev technique).
- **Audit fixes:** TV classic standalone `/api/cast/devices` and `/api/cast` route shapes; gh-pages Android download link pointed at non-existent `EasyPlay-debug.apk` → `EasyPlay.apk`; cast menu "Back" only returns to Settings when opened from Settings.

## v3.4.9

**Cast pages now sort correctly on every tab (Default, Top Rated, Newest, A–Z) on all platforms:**

- **Ratings and posters:** cast filmographies now enrich each title from Cinemeta (IMDb rating, poster, blurb, released date) — on the server catalog and in standalone mode (Android/iOS/TV). Previously every entry had an empty rating, so "Top Rated" left the default order untouched.
- **Newest sort:** now compares the full `released` date rather than only the year, so same-year titles order by actual release date.
- **Rating sort:** sorts with a deterministic name tie-breaker; missing ratings go last.
- **Global ordering:** cast pages return up to 200 titles in one batch so client-side sorting covers the whole filmography instead of only the first 50.
- TV classic bundle is `919,115` bytes (< 900 KB budget); native cast routes are compile-time dropped on TV.

## v3.4.8

**Cast filmography now loads on Android/iOS, casting works from desktop/web, multiplatform audit fixes:**

- **Standalone cast pages (Android/iOS/TV):** Wikimedia blocks generic browser User-Agents with HTTP 429, which made the local `/api/fetch` proxy get nothing. `fetchExternalText` now accepts a `ua` option and person lookups send `easyPLAY (https://github.com/mjyoke1111/EasyPlay)` through the native proxy (both Android and iOS proxies honor the `ua` query param). Verified through a proxy simulation: 50 movies for Tim Robbins, 7 series for Bryan Cranston.
- **Desktop/web/server casting:** the server now rewrites loopback cast URLs (`127.0.0.1` → LAN IP) so a TV/Chromecast can fetch `/api/proxy`; the UI keeps host/controlUrl and passes the complete device; non-Google DIAL devices are reclassified as DLNA.
- **Android casting:** Chromecast vs DLNA classification refined (DIAL on 8008 without AVTransport or Google branding), so smart TVs expose their DLNA entry instead of a bogus Chromecast one.
- **TV bundle:** stays under 900 KB.

## v3.4.7

**Cast/actor pages work in standalone Android, and casting finds LAN devices again:**

- **Cast filmography on Android standalone:** the standalone shim had no `person=` handler (it fell through to a title-name search), and the server-side Wikidata lookup added in v3.4.6 only helped connected/server builds. `catalogList` now resolves Wikidata cast credits (with `origin=*` for browser CORS) plus TVMaze fallback in standalone mode, with movie/series classification and Cinemeta name fallback.
- **Casting on Android:**
  - Native `NativeCast` (no Play Services): SSDP discovery for DLNA MediaRenderers + Chromecast (DIAL/Google Cast), DLNA AVTransport SOAP control, and a minimal Cast v2 TLS/protobuf client for Chromecast. Wi-Fi multicast lock + permissions added.
  - `LocalProxyServer` now opens a LAN-bound listener on a second socket (same handler), so the TV can fetch `/api/proxy` over Wi-Fi without restarting the loopback proxy or breaking current playback.
  - Standalone `/api/cast/devices` and `/api/cast` bridge to the native shell; loopback proxy URLs are rewritten to the LAN proxy base before handing them to the TV/Chromecast.
  - The Cast menu in the player now keeps the full device record (host/controlUrl) instead of dropping it, shows "Scanning Wi-Fi network…", and reports when no devices are found.
- TV builds drop PiP, external-player menu, AirPlay section and the fullscreen button (not applicable on classic TV); TV bundle stays under 900 KB.

## v3.4.6

**Android fullscreen fixed for real, quality-first source racing, and actor filmography pages:**

- **Android fullscreen no longer uses the WebView custom-view surface** (`showCustomView` sat above the native ExoPlayer `TextureView`, so fullscreen was black with audio). On Android the player now toggles a native immersive + landscape fullscreen (`pseudoFs`) with the same button/double-tap and Back exits fullscreen first.
- **Highest quality, then fastest, everywhere:**
  - Server `scoreRaceCandidate` gives each quality tier a 700–1800 point lead over the next (profile preferences weighted 4× so Avoid-DV / resolution caps still override), then TTFB/elapsed/bandwidth decide inside a tier.
  - Race settlement waits for 4K-tagged contenders (`hdSettleMs` 900 ms) before locking a 1080p winner.
  - Android `NativeSiteEngine` uses the same tier-first scoring and waits for a 4K contender; Stream Picker "Best" sorts by capped quality tier → profile score → TTFB.
- **Actor / cast names open real filmographies:** tapping a cast card (or cast pill) now resolves the person via Wikidata cast credits (keyless, with TVMaze fallback for series) and lists their movies/series on the List screen — instead of a Cinemeta title search that returned nothing.

## v3.4.5

**Fullscreen no longer starts black on Android/iOS (audio-only until a tap):**

- **Root cause:** the UA `::backdrop` paints opaque black when an element enters fullscreen — and on mobile the video is a native texture *behind* the WebView, so the backdrop hid the picture until some repaint (a tap) cleared it. Secondary cause: the transparent cutout depended on a React class that can be dropped during the fullscreen/orientation re-layout.
- **CSS:** `::backdrop`, `:fullscreen::backdrop` and `:-webkit-full-screen::backdrop` are now transparent, and the fullscreen element itself too.
- **Shell-owned cutout:** the Android shell adds/removes `html.ep-native-exo` itself (at Exo start/stop) instead of relying on React state, so a re-render can't leave an opaque WebView over the video.
- **Repaint on window change:** entering fullscreen or rotating now requests layout + invalidates the decor, the WebView and the native texture, and nudges the page with a `resize` event in the next animation frame — so the first fullscreen frame is the video, not black.

## v3.4.4

**In-app update check actually works on Android/iOS (bug fix):**

- **Root cause:** on Android the Settings → Updates button called `/api/update`, and the standalone shim answered `{ available: false }` unconditionally — so the screen always said "is the latest" and never asked the native updater. The native `AppUpdater` only ran the launch check (12 s after start, 6 h throttle) and swallowed every error.
- **Native bridge:** `MainActivity` now exposes `EasyPlayNative.checkForUpdate()`, `getUpdateStatus()` and `installUpdate()`; one `AppUpdater` instance is shared by the launch check and the Settings button.
- **Settings → Updates:** on Android it forces a real GitHub check, polls the status until it settles, shows the reason for failures (rate limit, no internet, timeout, missing APK, skipped version) and offers **Install update** once the APK is downloaded and signature-verified.
- **Standalone shim:** `/api/update` asks the shell for its real status instead of hardcoding "no update".
- **AppUpdater:** records `latest`/`available`/`error`/`downloaded`, maps failures to readable messages, and keeps a ready APK so a forced check can be followed by an immediate install.

## v3.4.3

**AnantPlay 2.31/2.32 parity & catalog/site discovery upgrades:**

- **Top rated & Classics catalogs** — Movies/TV/Anime rows gain **Top rated** (highest rating first) and **Classics** (released ≤2000, highest rated first); anime uses Kitsu highest-rated + trending + popular pages (≤2005). Language chips show **New**, **Top rated**, **Classics** and full rails.
- **Language + genre together** — Movies/TV language views add a genre chip row; picking one combines it with the language into **New · Top rated · Classics · All** rails (`lang:XX&genre=YY&sort=…`), backed by memoized 200-title TMDB language pools with genre matching and Classics (≤2000) filtering.
- **Watch on, by kind** — Movies/TV/Anime and title pages group sites into **Best, Aggregators, Multi-server, Dedicated-server, Free w/ ads, Archives, Other** with counts and 10-at-a-time **More**.
- **Full addresses on site cards** — cards show the site's own address (`host/path`) with a trailing `*` when mirrors exist, so renamed/mirrored domains tell apart.
- **Lighter on low-memory TVs** — static Home hero (no carousel timers/preload/dots), no Studios image row, Services capped to 12 brand cards; title pages drop the big backdrop, poster image, cast pills and Cast rail. Classic TV bundle stays under 900 KB.
- **Only released titles** — `CatalogService.isReleased()` hides announced-but-unreleased movies/series/anime from every catalog list and Kitsu anime page.
- **WARP connects faster** — `WarpService.start()` TCP-probes every Cloudflare WARP endpoint in parallel (~1.5s cap) and tries the fastest reachable ones first.
- **Numbered language labels** — player language badge, Audio & Language row and dub menu strip leading list numbers (`1. Hindi` → `Hindi`, badge `HIN`).
- **Buffering speed twice a second** — download speed readout under the spinner refreshes every 500 ms.
- **Smoke fixture fix** — `smoke-site.mjs` serves a real playable HLS media playlist + ffmpeg-generated MPEG-TS segment, fixing 18 failing checks.
- **CI** — iOS Simulator launch hardening: strict PID parse, device recycle after two hung launches, and Simulator.app + SpringBoard wait before launching.

## v3.4.2

- **IPTV channels, Countries browser, disguised-stream fix, auto-updates & synced Watch Party voice/video.**
  - Standalone IPTV channel lists moved from `localStorage` (silently over quota for 11k-channel playlists) to IndexedDB with self-healing re-download; Live TV auto-opens the first playlist; new 🌍 **Countries** tab + country filter (ISO code derived from iptv-org `tvg-id` suffixes in `parseM3U`); server channel page cap raised to 20,000.
  - Android/desktop/server proxies now trim JPEG/GIF/junk prefixes before the first MPEG-TS sync (fixes hls.js `fragParsingError`); the player retries through the unpacking proxy before showing a clear, non-Dolby-Vision error.
  - Android `AppUpdater` checks GitHub Releases, downloads the signed APK, verifies the signing certificate and opens the system installer; release APKs are now signed with a stable key (`ANDROID_KEYSTORE_*` secrets). Desktop downloads updates in the background and prompts to restart.
  - Watch Party gains WebRTC mic/camera mesh calls with floating participant tiles (`party:welcome`/`party:signal`/`party:media` relay on the server WS). Standalone phones/TVs host and join parties through an AES-GCM-encrypted serverless relay over a public MQTT-over-WSS broker. The engine loads lazily (`vendor/party-engine.js` on TVs) so classic TV cold-boot JS stays under 900 KB.
  - CI: hardened iOS Simulator launch PID parsing with bounded retries.

Multi-Platform Native Video Cutout Fix (`TextureView` + Transparent WebView Shell), Accurate Proxy `Accept-Ranges` & `FFmpegDemuxer` Seek Failover, 7-Platform Real OS KVM Emulator CI Suite, Modern LG `webOSSystem` Bridge Upgrade & Production Documentation Overhaul:

- **Native Android & iOS Video Visibility + Mobile Player HUD Fix ([styles.css](packages/ui/src/styles.css), [App.tsx](packages/ui/src/App.tsx), [player.tsx](packages/ui/src/player.tsx), [NativeExoPlayer.java](packages/mobile/android/app/src/main/java/app/easyplay/mobile/NativeExoPlayer.java), [NativeAvPlayer.swift](packages/mobile/ios/App/App/NativeAvPlayer.swift)).** Fixed the root cause of audio-only playback with overlapping UI on Android & iOS: `html.native-video-active` now hides `.app > main`, `.app > .rail`, and background banners inside the transparent WebView so the underlying Title screen and bottom nav bar never cover the hardware video surface; switched Android `NativeExoPlayer` from `SurfaceView` to `TextureView` (`setVideoTextureView`) with explicit WebView invalidation to eliminate OEM `CoordinatorLayout`/`windowBackground` hole-punch occlusion; synced iOS `NativeAvPlayer` backdrop z-ordering & bounds on every play; wrapped `.p-title-row` cleanly on mobile portrait so movie titles are never crushed next to the telemetry pill; and centered `.p-error` with mobile padding.
- **Cross-Platform Proxy `Accept-Ranges` Accuracy & `FFmpegDemuxer` Seek Recovery ([LocalProxyServer.java](packages/mobile/android/app/src/main/java/app/easyplay/mobile/LocalProxyServer.java), [LocalIosProxy.swift](packages/mobile/ios/App/App/LocalIosProxy.swift), [proxy.ts](packages/server/src/proxy.ts), [ux-helpers.ts](packages/ui/src/ux-helpers.ts), [player.tsx](packages/ui/src/player.tsx)).** Stopped all three stream proxies (Android, iOS, and Server/Desktop) from advertising `Accept-Ranges: bytes` when an upstream ignores `Range` (`200 OK`) or omits `Content-Length`, forced `Accept-Encoding: identity` on non-manifest Android proxy media requests, prevented binary MP4/MKV streams with `.m3u8` in query strings from being buffered as HLS playlists, classified Chromium `PIPELINE_ERROR_READ` / `FFmpegDemuxer: demuxer seek failed` as read/seek errors (with automatic restart-from-start + multi-source failover across `pageServers`, `backups`, `re-race`, and `browseChain`), and translated raw C++ pipeline enums into user-friendly playback error messages.

- **7-Platform Real OS Emulator & End-User Journey CI Pipeline ([emulator-e2e.yml](.github/workflows/emulator-e2e.yml), [e2e-android-emulator.sh](scripts/e2e-android-emulator.sh), [e2e-tizen-emulator.sh](scripts/e2e-tizen-emulator.sh), [e2e-webos-emulator.sh](scripts/e2e-webos-emulator.sh), [smoke-user-journeys.mjs](scripts/smoke-user-journeys.mjs)).** Added hardware-accelerated KVM & native OS emulator verification across all 7 platforms on GitHub Actions: Real Android 14 Phone KVM, Real Android TV 14 Leanback KVM, Real Tizen 10.0 OS KVM (signing & running unmodified `EasyPlay.wgt` & `EasyPlay-BYO.wgt`), Real LG webOS 2.28.0 TV OS KVM (`virtio-vga-gl`, `ares-install`, live `WebAppManager` CDP & QMP D-Pad), Real Windows Desktop Electron + `win32-x64` Rust, Real macOS Desktop + Xcode iOS 18.6 Simulator, and 6 end-to-end UX journeys (`npm run smoke:journeys`) + Smart TV `file://` + 153 Web/Mobile + 13 Live Media checks.
- **Modern LG webOS `webOSSystem` / `webOSServiceBridge` Support ([webos-bridge.js](packages/webos/webos-bridge.js)).** Extended the MIT ES5 LG webOS bridge to detect and dispatch modern `window.webOSSystem` / `window.webOSServiceBridge` (webOS 22–24 & webOS OSE 2.28) alongside legacy `PalmSystem` / `PalmServiceBridge` — verified live inside LG webOS 2.28.0 `WebAppManager`.
- **Production-Grade Documentation, Continuation Roadmap, Support & Homepage Upgrade ([README.md](README.md), [SUPPORT.md](SUPPORT.md), [ADDONS-AND-DEBRID.md](docs/ADDONS-AND-DEBRID.md), [TESTING.md](docs/TESTING.md), [ROADMAP.md](docs/ROADMAP.md), [API.md](docs/API.md), [config.yml](.github/ISSUE_TEMPLATE/config.yml)).** Added dedicated guides for Multi-Debrid/Addons/Nuvio/IPTV, 7-Platform Real OS Testing, the Phase 2 End-User Emulator UI Roadmap & `v3.4.2` Continuation Checklist, and the Server REST/WS API + environment variables; added `SUPPORT.md` and GitHub issue chooser config; standardized `Tizen 5.0–10.0` documentation & exact test counts across all repository docs; and upgraded the GitHub Pages homepage with fixed Windows Setup/Portable & Linux ARM64/LG `.ipk` release links, live 7-emulator verification showcase, documentation hub, and SEO structured data.

## 3.4.1

7-Platform Standalone Parity, Cross-Platform Deep-Link Security Hardening & Release Hygiene (Verified Across All 18 Google Colab Gates):

- **Standalone Mobile & Smart TV Parity ([standalone.ts](packages/ui/src/standalone.ts), [api.ts](packages/server/src/api.ts)).** Wired parallel multi-subtitle addon queries (`subtitleAddons[]`, up to 8 deduplicated addons) and parallel Stremio catalog-addon search fan-in into standalone Android, iOS, Samsung Tizen, and LG webOS mode; upgraded standalone easyPLAY JSON bundle imports to support `subtitleAddons[]`, `catalogAddons[]`, and `nuvio://` URLs; prevented multi-resource `stream`+`meta` addon imports from clobbering an already-configured `AIOMetadata` URL on both server and standalone clients; and returned explicit guidance for `/api/addons/nuvio/*` requests when unpaired.
- **Unified `stremio://` / `nuvio://` Deep-Link Security Hardening Across All 7 Platforms ([DeepLinkSanitizer.java](packages/mobile/android/app/src/main/java/app/easyplay/mobile/DeepLinkSanitizer.java), [DeepLinkSanitizerTest.java](packages/mobile/android/app/src/test/java/app/easyplay/mobile/DeepLinkSanitizerTest.java), [MainActivity.java](packages/mobile/android/app/src/main/java/app/easyplay/mobile/MainActivity.java), [AppDelegate.swift](packages/mobile/ios/App/App/AppDelegate.swift), [ux-helpers.ts](packages/ui/src/ux-helpers.ts), [ux-helpers.test.ts](packages/ui/test/ux-helpers.test.ts)).** Brought Android, iOS/iPadOS, and Web/PWA deep-link parsers into exact security parity with Desktop Electron (`sanitizeDeepLink`), rejecting SSRF loopback/IMDS/link-local hosts, embedded credentials, path traversal (`..` / `%2e%2e`), control characters, and dangerous `javascript:`/`data:`/`file:` payloads, backed by pure-JVM Android JUnit 4 and UI unit tests.
- **Version-Sync Guard & Docs/Site Polish ([check-versions.mjs](scripts/check-versions.mjs), [README.md](README.md), [packages/mobile/README.md](packages/mobile/README.md), [colab-full-test.py](scripts/colab-full-test.py)).** Extended `npm run check:versions` to verify `README.md` and `packages/mobile/README.md` version/build-code parity so documentation never drifts behind releases; synced all `README`, `docs/`, `EasyPlay-Tizen`, and `gh-pages` homepage copy to `v3.4.1`.

## 3.4.0

Universal 1-Click Stremio + Nuvio Addon & Plugin Engine (Automatic Multi-Debrid `infoHash` Resolution, Sandboxed Nuvio JS Scraper Worker, Multi-Subtitle Addons, Rich `anime`/`tv`/`genre` Catalogs & `nuvio://` Deep-Links Across Every Platform):

- **Automatic Debrid Resolution for Raw P2P `infoHash` Stremio Addons ([extract.ts](packages/core/src/extract.ts), [streamaddon.ts](packages/server/src/streamaddon.ts), [debrid.ts](packages/server/src/debrid.ts), [racer.ts](packages/server/src/engine/racer.ts)).** Extended `parseStremioStreamList` with opt-in `includeInfoHash: true` (parsing 40-char hex / 32-char base32 `infoHash`, `magnet:` URIs, `fileIdx`, `behaviorHints.filename`, and tracker `sources` while preserving HTTP-only defaults); added `DebridService.resolveInfoHash()` across **Real-Debrid**, **TorBox**, **AllDebrid**, and **Premiumize** with smart video/episode file picking, 10-minute bounded TTL caching + inflight coalescing, and automatic uncached temp-torrent cleanup; wired directly into `StreamRacer.tryStreamAddons` so plain P2P Torrentio / MediaFusion / Comet manifests play instantly through EasyPlay's configured Debrid account without putting Debrid API keys into third-party addons.
- **Hardened Worker-Thread Nuvio JavaScript Plugin Engine ([nuvio-plugin-worker.ts](packages/server/src/nuvio-plugin-worker.ts), [nuvio-plugins.ts](packages/server/src/nuvio-plugins.ts), [main.ts](packages/server/src/main.ts), [api.ts](packages/server/src/api.ts)).** Added native support for community Nuvio local JavaScript scraper repos (`manifest.json` `scrapers[]` / `providers[]`, `providers.json`, `github.com/owner/repo` / `/blob/` shorthand URLs, and standalone `.js` scrapers exposing `getStreams(tmdbId, mediaType, season, episode)` in Hermes global, CommonJS, or ESM formats); executes every scraper inside a dedicated isolated `worker_threads` worker (`env: {}`, `64 MB` heap limit, hard wall-clock kill timeout) with a null-prototype `node:vm` context (`codeGeneration: { strings: false, wasm: false }`) blocking `fs`, `child_process`, `process.env`, and `constructor.constructor` escapes, routing all `fetch` / `axios` requests through host SSRF validation (`assertSafeUrl`, max 12 subrequests, 2 MB cap) alongside zero-dependency VM-realm `cheerio` and `crypto-js` (MD5/SHA/HMAC/PBKDF2/AES OpenSSL `Salted__`) shims; races enabled scrapers in parallel at `t = 0ms` alongside Stremio addons.
- **True 1-Click Multi-Resource Import, Multiple Subtitle Addons, Rich Catalogs & `nuvio://` Deep-Links ([api.ts](packages/server/src/api.ts), [nuvio-features.ts](packages/server/src/nuvio-features.ts), [standalone.ts](packages/ui/src/standalone.ts), [settings.tsx](packages/ui/src/screens/settings.tsx), [home.tsx](packages/ui/src/screens/home.tsx), [App.tsx](packages/ui/src/App.tsx), [ux-helpers.ts](packages/ui/src/ux-helpers.ts), [main.cjs](packages/desktop/main.cjs), [MainActivity.java](packages/mobile/android/app/src/main/java/app/easyplay/mobile/MainActivity.java), [AndroidManifest.xml](packages/mobile/android/app/src/main/AndroidManifest.xml), [AppDelegate.swift](packages/mobile/ios/App/App/AppDelegate.swift), [Info.plist](packages/mobile/ios/App/App/Info.plist), [manifest.webmanifest](packages/ui/public/manifest.webmanifest)).** Upgraded `/api/sources/import-bundle` to import **every** resource advertised by a Stremio manifest (`stream` + `catalog` + `subtitles` + `meta`) or Nuvio JS plugin repo/script in one click without clobbering existing AIOMetadata or subtitle addons; added `subtitleAddons[]` (up to 8 parallel Stremio subtitle addons); raised caps to **24** stream addons, **16** catalog addons, **8** subtitle addons, and **12** Nuvio plugin repos; expanded Stremio catalogs to `movie`, `series`, `anime`, `tv`, and `channel` types with required-`genre` default extras + parallel `/api/catalog/search` fan-in; registered `nuvio://` (`web+nuvio`) alongside `stremio://` across Desktop, Android, iOS, and PWA; and added compact Nuvio plugin toggles/refresh + multi-subtitle management in Settings while keeping the classic Smart TV bundle under `900 KB`.

## 3.3.0

End-to-End Multiplatform Speed, Seamless Continuity, Stremio/Nuvio UX Leap & Native Shell Polish Across All 7 Platforms:

- **Zero-Stall Streaming TTFF, Streaming Addon Fan-In & Multi-Device Continuity ([proxy.ts](packages/server/src/proxy.ts), [streamaddon.ts](packages/server/src/streamaddon.ts), [racer.ts](packages/server/src/engine/racer.ts), [debrid.ts](packages/server/src/debrid.ts), [api.ts](packages/server/src/api.ts), [clients.ts](packages/server/src/clients.ts), [main.ts](packages/server/src/main.ts)).** Decoupled `manifestCache` readiness from recursive HLS variant/segment prewarming (`prewarmManifestReady`, eliminating up-to-6s cold manifest stalls); upgraded Stremio addon querying to streaming per-addon fan-in with per-addon batch settlement so a single slow/dead addon never stalls fast addons while preserving winner + backup prewarming; added a 10-minute bounded `unrestrictUrl` TTL cache with inflight coalescing, 0-RTT race cache bypass ahead of Debrid lookup (`hasFreshCache`), and Debrid warming inside `warmRace`; extended screen-to-screen casting (`CastStream`) to carry `startSec`, IMDb/TMDB IDs, season/episode, artwork, `live`, and subtitles seamlessly across screens; and tightened WebSocket heartbeats from `30s` → `15s` with instant client `online`/`visibilitychange` reconnect.
- **Native Desktop, Android/Fire TV & iOS/iPadOS Shell Upgrades ([main.cjs](packages/desktop/main.cjs), [preload.cjs](packages/desktop/preload.cjs), [package.json](packages/desktop/package.json), [NativeExoPlayer.java](packages/mobile/android/app/src/main/java/app/easyplay/mobile/NativeExoPlayer.java), [MainActivity.java](packages/mobile/android/app/src/main/java/app/easyplay/mobile/MainActivity.java), [AndroidManifest.xml](packages/mobile/android/app/src/main/AndroidManifest.xml), [LocalIosProxy.swift](packages/mobile/ios/App/App/LocalIosProxy.swift), [NativeAvPlayer.swift](packages/mobile/ios/App/App/NativeAvPlayer.swift), [AppDelegate.swift](packages/mobile/ios/App/App/AppDelegate.swift), [Info.plist](packages/mobile/ios/App/App/Info.plist)).**
  - **Desktop Electron:** Added 1-click native `stremio://` protocol handling (SSRF/traversal/credential-hardened), zero-flash `show: false` → `ready-to-show` startup, fullscreen normal-bounds preservation, Linux Wayland `--ozone-platform-hint=auto`, macOS Retina template tray + standard Dock `window-all-closed` lifecycle, and auto-updater progress/downloaded IPC events.
  - **Android / Android TV / Fire TV:** Added embedded Media3 `C.TRACK_TYPE_TEXT` subtitle track switching (`exoSetSubtitleTrack` + `onCues` forwarding to the HUD), native `setScreenBrightness` for left-edge drag gestures, API 28+ `LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES` edge-to-edge cinema display, real ExoPlayer dimensions for PiP `Rational`, `AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK` 20% ducking + restore, and `stremio://` intent filter.
  - **iOS / iPadOS:** Raised `LocalIosProxy` `timeoutIntervalForResource` from `120s` → `86400s` (fixing 2-minute stream aborts on movies/MKVs), added a 60s TTL DNS SSRF cache around `getaddrinfo()` and non-blocking listener startup; added `isIdleTimerDisabled` + auto-hiding home indicator during playback, embedded `AVMediaSelectionGroup` (`.audible` / `.legible`) audio & subtitle track switching, AirPlay loopback guard, `avSetBrightness`, `avStopPiP`, and `stremio://` URL scheme support.
- **Stremio/Nuvio UX Leap, Smart TV 60fps & PWA Resilience ([player.tsx](packages/ui/src/player.tsx), [home.tsx](packages/ui/src/screens/home.tsx), [title.tsx](packages/ui/src/screens/title.tsx), [search.tsx](packages/ui/src/screens/search.tsx), [settings.tsx](packages/ui/src/screens/settings.tsx), [CommandPalette.tsx](packages/ui/src/components/CommandPalette.tsx), [rail.tsx](packages/ui/src/screens/rail.tsx), [ScrollRow.tsx](packages/ui/src/components/ScrollRow.tsx), [nav.ts](packages/ui/src/nav.ts), [tv-native.ts](packages/ui/src/tv-native.ts), [index.html](packages/ui/index.html), [styles.css](packages/ui/src/styles.css), [sw.js](packages/ui/public/sw.js), [manifest.webmanifest](packages/ui/public/manifest.webmanifest), [ux-helpers.ts](packages/ui/src/ux-helpers.ts)).** Fixed addon/Debrid binge-watching & auto-failover across next episodes; added in-player full source browser, true 1-click Hero Play & Continue Watching Resume/Up Next + time left, in-app `youtube-nocookie.com` trailer modal, per-episode Sources button + air dates + progress bars, Stream Picker provider filters + `RD+`/`TB+`/seeder badges, Left/Center/Right video double-click, speed-adjusted `Ends at` clock, `?` shortcuts overlay, addon URL API-key redaction + 1-click health/latency test + native `stremio://` install button, and unified Debrid Cloud + Local Media search; gated IPTV adjacent prewarm to HLS `.m3u8` only (protecting 1-connection IPTV accounts); fixed Home rail `&compact=1` cache hits, bounded `apiCache`/`prefetchedTitles` LRU caches, added `.epg-slots-track` to O(1) D-pad nav, skipped idle `ScrollRow` observers on TVs, applied pre-paint `.is-tv` + LG Magic Remote `cursorStateChange` + TV auto-pause on `document.hidden`, trimmed non-TV bridges out of classic TV builds (`891 KB` < `900 KB`), and added `sw.js` 2.5s navigation timeout fallback + PWA `protocol_handlers`.

## 3.2.0

32-Op FastAnything Rust Hyper-Engine (`10,551×` EPG Zaps · `1,894×` Brotli Home · `773.5×` 50 MB XMLTV Scan · `276.4×` Health-Masked 100k IPTV · `302.85 MB/s` Proxy), Ponytail Red-Team Security Hardening, Native Multi-Debrid Cloud Manager, Smart Auto-Play & Dolby Vision Fallback, Customizable Home Rows, 0-RTT Stream Pre-Warming, Multi-Platform Native Fixes, **`easyPLAY`** Brand Identity, 7 Voiced Multi-Platform Demo Videos & 18-Gate Google Colab + Emulator Verification:

- **32-Op FastAnything Rust N-API Hyper-Engine ([iptv.rs](packages/server/native/src/iptv.rs), [search.rs](packages/server/native/src/search.rs), [hls.rs](packages/server/native/src/hls.rs), [streams.rs](packages/server/native/src/streams.rs), [subsync.rs](packages/server/native/src/subsync.rs), [lib.rs](packages/server/native/src/lib.rs), [native.ts](packages/server/src/native.ts), [catalog.ts](packages/server/src/catalog.ts)).** Expanded the zero-extra-dependency Rust crate to **32 native ops** (`lto = "fat"`, **`115/115`** Rust unit tests, `0` `cargo clippy --all-targets -- -D warnings`, **`100,000+`** randomized Rust-vs-JS parity fuzz cases with 0 panics):
  - Inverted facet posting lists (`by_group`, `by_lang`, `by_country`) + health bitmask inside `ChannelArena`: 50 multi-facet queries over **100,000 IPTV channels** in **`0.62 ms` (`150.4×`)**, health-masked `hideOffline` / `workingOnly` in **`0.60 ms` / `0.53 ms` (`276.4×` / `235.8×`)**, 500k XMLTV EPG load in **`255.2 ms`** (`+0.01 MB` V8) with 1,000 channel zaps in **`4.24 ms` (`10,551×`)**, and FxHash 174,792-domain adblock in **`35.0 ms`** load / **`440 ns/lookup`** (`0.00 MB` V8).
  - Persistent off-V8-heap **Search Corpus Arena** (ops #25–#27: `loadSearchCorpusNative` / `querySearchCorpusNative` / `clearSearchCorpusNative`) scoring 40 fuzzy queries over 10k titles in **`1.32 ms` (`25.4×` vs JS · `69.0×` vs per-call N-API batching)** with 100% parity.
  - **Ops #28–#32:** `parseStremioStreamsBatchNative` (**`0.59 ms`**, `2.78×`), `scoreRankStreamsNative` (**`0.85 ms`**, `1.68×`, DV→HDR10 demotion), fused single-pass `rewriteAndExtractM3u8Native` (**`1.27 ms`**, `5.33×` on 2,000 segments), 50 MB XMLTV `epgChannelIdsNative` (**`0.082 ms`**, `773.5×`), and single-call fused VTT + 3-biquad DF2T `estimateOffsetFromVttNative` (**`2.67 ms`**, `2.63×` vs JS, `10 ms` error).
- **Ponytail Red-Team Security Hardening ([ssrf.ts](packages/server/src/ssrf.ts), [proxy.ts](packages/server/src/proxy.ts), [api.ts](packages/server/src/api.ts), [warp.ts](packages/server/src/warp.ts), [localmedia.ts](packages/server/src/localmedia.ts), [watchparty.ts](packages/server/src/watchparty.ts), [main.cjs](packages/desktop/main.cjs), [site-preload.cjs](packages/desktop/site-preload.cjs)).** Added DNS-rebinding-proof SSRF pinning (`TRUST_PROXY=1` opt-in for reverse proxies & `cloudflared` tunnels, cloud IMDS blocking, hop-by-hop redirect validation), `/api/proxy` XSS sandboxing (`Content-Security-Policy: sandbox`), pinned `wireproxy v1.0.9` binary downloads with SHA-256 verification, `/ws` CSWSH origin validation + sliding-window PIN rate limiter, MPEG-TS `0x47` sync-byte local media validation, Electron `sandbox: true` + `contextIsolation: true` on the isolated site browser preload, and strict server-side Debrid API key masking (verified by 17 Ponytail red-team security tests).
- **Native Multi-Debrid Cloud Manager, Smart Auto-Play & Customizable Home Rows ([debrid.ts](packages/core/src/debrid.ts), [types.ts](packages/core/src/types.ts), [debrid.ts](packages/server/src/debrid.ts), [debrid.tsx](packages/ui/src/screens/debrid.tsx), [home.tsx](packages/ui/src/screens/home.tsx), [settings.tsx](packages/ui/src/screens/settings.tsx), [title.tsx](packages/ui/src/screens/title.tsx), [racer.ts](packages/server/src/engine/racer.ts)).** Added built-in BYO support for **Real-Debrid**, **TorBox**, **AllDebrid**, and **Premiumize** (`/api/debrid/*` + `#/debrid` + `Ctrl+K`) with 60s parallel cloud caching, instant HTTPS unrestricting, and automatic Tier-0 personal Debrid cloud racing; added `AutoPlayProfile` (resolution cap, **Avoid Dolby Vision / HDR10 Fallback**, prefer HDR, prefer cached Debrid, max GB cap, preferred audio language) and TV-friendly `↑`/`↓` **Home Screen Row Customizer** (`homeRows`).
- **0-RTT Speculative Stream Pre-Warming, Cinema Player v3.2 & Multi-Platform Native Fixes ([proxy.ts](packages/server/src/proxy.ts), [player.tsx](packages/ui/src/player.tsx), [PlayerOverlays.tsx](packages/ui/src/components/PlayerOverlays.tsx), [styles.css](packages/ui/src/styles.css), [NativeExoPlayer.java](packages/mobile/android/app/src/main/java/app/easyplay/mobile/NativeExoPlayer.java), [LocalProxyServer.java](packages/mobile/android/app/src/main/java/app/easyplay/mobile/LocalProxyServer.java), [Info.plist](packages/mobile/ios/App/App/Info.plist), [LocalIosProxy.swift](packages/mobile/ios/App/App/LocalIosProxy.swift), [NativeAvPlayer.swift](packages/mobile/ios/App/App/NativeAvPlayer.swift), [config.xml](packages/tizen/config.xml), [appinfo.json](packages/webos/appinfo.json), [Dockerfile](Dockerfile), [package.json](packages/desktop/package.json)).** Added `proxy.prewarmStream()` (**`4.04 ms`** warm start vs `16.68 ms` cold = **`4.13×`**, `0` origin requests), 4-connection parallel range-coalescing proxy (**`302.85 MB/s`**, `98.2%` hit rate, `5.39 ms` seek), pre-compressed Brotli `/api/home` (**`0.645 ms`** p50 / `0.600 ms` 304 / `5.45 KB br` = **`1,894×`** faster, `-98.4%` bytes), Cinema Player v3.2 Auto-Recovery Watchdog + Progressive Hold-Seek (`10s→15s→30s→60s`) + Subtitle Safe-Lift; fixed **iOS** ATS, backpressure-hardened `LocalIosProxy`, Xcode scheme, and `NativeAvPlayer` resume & gestures; fixed **Android/Fire TV** Media3 `NativeExoPlayer` resume, gestures, `MediaCodecSelector` Dolby Vision → HDR10 fallback, and 0-RTT `LocalProxyServer` prefetch; fixed **LG webOS 4 / Chrome 53** compat and **Samsung Tizen** 4K panel detection (`productinfo`, `~863 KB` cold-boot JS / `~982 KB` `.wgt`); upgraded **`Dockerfile`** to Rust `1.88` and Desktop packaging to **`electron-builder` v27**.
- **`easyPLAY` Launch, 7 Voiced Multi-Platform Demo Videos & 18-Gate Google Colab Verification ([generate-release-notes.mjs](scripts/generate-release-notes.mjs), [release.yml](.github/workflows/release.yml), [bench.mjs](scripts/bench.mjs), [smoke-site.mjs](scripts/smoke-site.mjs), [smoke-tv.mjs](scripts/smoke-tv.mjs), [smoke-desktop.mjs](scripts/smoke-desktop.mjs), [colab-full-test.py](scripts/colab-full-test.py)).** Rebranded user-facing identity to **`easyPLAY`** across every target; produced **7 voiced 1080p multi-platform demo videos** with WebVTT captions and upgraded `gh-pages` with an interactive 7-platform Demo Theater & 8-app 2026 Competitor Comparison; verified 100% across all **18 Google Colab + emulator gates**: **`115/115`** Rust tests, **`100,000+`** parity fuzz cases, **`73/73`** core, **`29/29`** desktop, **`23/23`** UI, **`175/175`** server tests (native & pure-JS), **`153/153`** Browser & 12-route Mobile E2E, **`25/25`** Smart TV `file://` E2E, **`15/15`** real Electron Desktop Xvfb E2E, **`13/13`** live media checks, **`4`** Android JVM JUnit 4 suites + SDK 34 `app-debug.apk` + `aapt2` leanback check, and **`26/26`** benchmark regression thresholds.

## 3.1.0

24-Op FastAnything Rust N-API Hyper-Engine, Full-Stack SSRF & Watch Party Security Hardening, Local Media & Subtitle Routing Fixes, Zero-Leak Multi-View / DSP / Android / iOS Engines & 14-Gate Google Colab Verification:

- **24-Op FastAnything Rust N-API Hyper-Engine & Panic Hardening ([lib.rs](packages/server/native/src/lib.rs), [iptv.rs](packages/server/native/src/iptv.rs), [subtitles.rs](packages/server/native/src/subtitles.rs), [search.rs](packages/server/native/src/search.rs), [streams.rs](packages/server/native/src/streams.rs), [mpd.rs](packages/server/native/src/mpd.rs), [url_util.rs](packages/server/native/src/url_util.rs), [adblock.rs](packages/server/native/src/adblock.rs), [unpng.rs](packages/server/native/src/unpng.rs), [native.ts](packages/server/src/native.ts)).** Expanded the zero-extra-dependency Rust N-API crate from 19 to **24 native ops** (**66/66** Rust unit tests, **20,000+** randomized Rust-vs-JS parity fuzz cases with 0 panics): added zero-regex `parseVttNative` (**`1.35×` faster** on 5k cues), off-V8-heap **IPTV Channel Arena** (`loadIptvChannelsNative` / `clearIptvChannelsNative` / `queryIptvChannelsNative` with hand-rolled RFC 8259 streaming JSON scanner — **`7.86×` faster** 50k-channel load at `21.76 ms` and **`2.61×` faster** multi-facet queries vs naive scan), and `fuzzyScoreBatchNative`; fixed 7 native edge-case bugs (multi-byte UTF-8 slice boundaries in `streams.rs`, integer overflow in `mpd.rs`, non-ASCII host mojibake in `url_util.rs`, `0.0.0.0` hosts prefix parsing in `adblock.rs`, non-finite EPG timestamps in `iptv.rs`, multi-`iTXt` memory amplification in `unpng.rs`, and allocation caps across parsers).
- **Security Hardening Across Server, Desktop, Android & iOS ([proxy.ts](packages/server/src/proxy.ts), [watchparty.ts](packages/server/src/watchparty.ts), [localmedia.ts](packages/server/src/localmedia.ts), [pair.ts](packages/server/src/pair.ts), [sync.ts](packages/server/src/sync.ts), [api.ts](packages/server/src/api.ts), [main.cjs](packages/desktop/main.cjs), [preload.cjs](packages/desktop/preload.cjs), [discord-rpc.cjs](packages/desktop/discord-rpc.cjs), [LocalProxyServer.java](packages/mobile/android/app/src/main/java/app/easyplay/mobile/LocalProxyServer.java), [LocalIosProxy.swift](packages/mobile/ios/App/App/LocalIosProxy.swift)).** Closed the Watch Party `hostToken` auth bypass (enforced `403` + WS `party:error`, opt-in `allowGuestControl`, fixed empty-room eviction priority); added SSRF & cloud IMDS guards (`169.254.*`, `metadata.google.internal`, `fd00:ec2::254`, IPv4-mapped/NAT64 IPv6, `0.0.0.0`, remote-client loopback blocking while preserving LAN IPTV) plus hop-by-hop redirect validation and cross-host `Cookie`/`Authorization` stripping across Server, Desktop `SITE_PARTITION` (before `siteTabs` lookup), Android `LocalProxyServer`, and iOS `LocalIosProxy`; blocked sensitive OS system directories pre- and post-`realpathSync` in Local Media; added per-IP sliding-window rate limits + 5-attempt PIN lockout in `pair.ts`; bounded `sync.ts` payloads and `discord-rpc.cjs` IPC buffers (`256 KiB` cap, exponential backoff); and hardened Desktop external-player command building (`--` arg separation & header sanitization).
- **Speed, Range-Request Coalescing, Local Media & Core Fixes ([parsers.ts](packages/core/src/parsers.ts), [extract.ts](packages/core/src/extract.ts), [proxy.ts](packages/server/src/proxy.ts), [compress.ts](packages/server/src/compress.ts), [iptv.ts](packages/server/src/iptv.ts), [subtitles.ts](packages/server/src/subtitles.ts), [subsync.ts](packages/server/src/subsync.ts), [racer.ts](packages/server/src/engine/racer.ts), [catalog.ts](packages/server/src/catalog.ts), [local.tsx](packages/ui/src/screens/local.tsx), [App.tsx](packages/ui/src/App.tsx), [api.ts](packages/ui/src/api.ts)).** Added canonical ES2017-safe `localMediaStreamType` and `convertSubtitleTextToVtt` in `@easyplay/core` (fixing `.ts`/`.m2ts`/`.webm` local playback, Desktop "Open local file…" 1-RTT auto-play via `matchedItem`, and direct `blob:` + `/api/local/sub/` WebVTT loading without proxy bounce); removed the sole `globalThis` reference from `extract.ts`; added 2 MB byte-range inflight request coalescing (`rangeCoalesced`, coalescing 8 concurrent seeks into 3 origin fetches with `98.2%` cache hit rate) and zero-copy `subarray()` slices in `proxy.ts`; added strict LRU + `Vary: Accept-Encoding` in `compress.ts`, 128-entry VTT cache + coalescing in `subtitles.ts`, `parseVttNative` + 32 MB ffmpeg cap in `subsync.ts`, and `HEAD` + strong `ETag` `304` on `/api/local/stream/:id`.
- **Multiplatform Reliability, Smart TV 60fps & Expanded Testing ([player.tsx](packages/ui/src/player.tsx), [player-dsp.ts](packages/ui/src/player-dsp.ts), [PlayerOverlays.tsx](packages/ui/src/components/PlayerOverlays.tsx), [multiview.tsx](packages/ui/src/screens/multiview.tsx), [iptv.tsx](packages/ui/src/screens/iptv.tsx), [nav.ts](packages/ui/src/nav.ts), [styles.css](packages/ui/src/styles.css), [NativeExoPlayer.java](packages/mobile/android/app/src/main/java/app/easyplay/mobile/NativeExoPlayer.java), [NativeAvPlayer.swift](packages/mobile/ios/App/App/NativeAvPlayer.swift), [build-tizen.mjs](scripts/build-tizen.mjs), [verify-tv.mjs](scripts/verify-tv.mjs), [bench.mjs](scripts/bench.mjs), [colab-full-test.py](scripts/colab-full-test.py)).** Eliminated duplicate `getNavCandidates()` layout reflows on every Smart TV D-pad press (`-50%` geometry reads) and added `.mv-picker`/`.p-dsp`/`.p-modal` focus traps; fixed Android `AudioEffect` & API 30+ `Surface.setFrameRate` reset leaks and `LocalProxyServer` bounded `ArrayBlockingQueue` pool + Media3 ProGuard rules; fixed iOS `NativeAvPlayer` KVO token separation & Now Playing cleanup; added `python3 zipfile` fallback in `build-tizen.mjs` and `Promise.allSettled` ES2017 checks in `verify-tv.mjs`; expanded test coverage across Core (**58**), Rust (**66**), Server (**144** native & pure-JS + **20,000+** fuzz), Desktop (**19**), Chromium E2E (**139**), Live streaming (**13**), and Android SDK 34 Gradle compile — verified end-to-end on Google Colab.

## 3.0.0

19-Op Rust N-API Hyper-Engine, Infuse-Grade Parallel Read-Ahead Proxy, `<1 ms` Brotli Home Cache, Cinema Player v3 (Audio DSP, Video Enhancer, Dual Subtitles, Watch Party), TiviMate-Grade EPG Grid & Multi-View, Local Media Library & Native Pro Upgrades Across Every Platform:

- **19-Op Rust N-API Engine & Colab-Calibrated Cinema SubSync ([lib.rs](packages/server/native/src/lib.rs), [mpd.rs](packages/server/native/src/mpd.rs), [iptv.rs](packages/server/native/src/iptv.rs), [subtitles.rs](packages/server/native/src/subtitles.rs), [streams.rs](packages/server/native/src/streams.rs), [subsync.rs](packages/server/native/src/subsync.rs), [parsers.ts](packages/core/src/parsers.ts)).** Expanded the optional Rust N-API accelerator from 6 to **19 native ops** (verified with **10,000/10,000** randomized parity fuzzing cases, 0 panics, and full `EASYPLAY_DISABLE_NATIVE=1` JS parity): single-pass DASH `rewriteMpdNative` (**`3.69×` faster**), contiguous off-V8-heap XMLTV EPG arena (`loadEpgXmltvNative` / `epgNowNextNative` / `epgWindowNative` / `epgSearchNative` — **500k programmes in `750.8 ms` with `40.9×` less V8 heap [-97.6%]** and monotonic overlapping-interval binary search), `srtToVttNative` & `assToVttNative` (**`3.2×–7.5×` faster**), `parseStreamMetaNative`, `extractMediaUrlsNative`, and Colab-calibrated 3-biquad DF2T + PAL/NTSC drift `estimateOffsetAdvanced` lifting noisy cinema subtitle sync accuracy from **`18.3%` → `100.0%` `<=100 ms`** (`13.9 ms` median error).
- **Infuse-Grade Parallel Multi-Connection Proxy, `<1 ms` Pre-Compressed Home & New Server Engines ([proxy.ts](packages/server/src/proxy.ts), [compress.ts](packages/server/src/compress.ts), [util.ts](packages/server/src/util.ts), [racer.ts](packages/server/src/engine/racer.ts), [watchparty.ts](packages/server/src/watchparty.ts), [localmedia.ts](packages/server/src/localmedia.ts), [catalog.ts](packages/server/src/catalog.ts), [api.ts](packages/server/src/api.ts)).** Added HTTP/2 `undici.Agent` (`allowH2: true`, 64 connections, 60s IPv4 DNS cache), a **64 MB parallel 2 MB byte-range read-ahead ring cache** (`96.0%` hit rate, `-42.9%` origin requests, `295.2 MB/s` throughput, `1.77 ms` p50 warm MP4 seeks), adaptive HLS/DASH segment lookahead (2→5 segments), pre-serialized Brotli/Gzip + ETag `304` cache for `/api/home` (**`0.81 ms` p50**, `11.3 KB br`, `0.585 ms` 304) and catalogs, StreamRacer v3 UCB1 adaptive host ranking + `POST /api/prefetch/title`, IPTV EPG Grid/Search/Adjacent-Channel Pre-Warm APIs, **Watch Party Sync Rooms** (`/api/party/*` + WS `party:*` clock-drift sync), **Local Media Library** (`/api/local/*` with RFC 7233 Range streaming + sidecar `.srt/.ass/.vtt`), non-blocking async catalog disk cache, and live `GET /api/perf` diagnostics.
- **Cinema Player v3, TiviMate-Grade IPTV + Multi-View, Command Palette & IndexedDB Cache ([player.tsx](packages/ui/src/player.tsx), [player-dsp.ts](packages/ui/src/player-dsp.ts), [PlayerOverlays.tsx](packages/ui/src/components/PlayerOverlays.tsx), [iptv.tsx](packages/ui/src/screens/iptv.tsx), [multiview.tsx](packages/ui/src/screens/multiview.tsx), [local.tsx](packages/ui/src/screens/local.tsx), [perf.tsx](packages/ui/src/screens/perf.tsx), [CommandPalette.tsx](packages/ui/src/components/CommandPalette.tsx), [idb-cache.ts](packages/ui/src/idb-cache.ts), [tv-native.ts](packages/ui/src/tv-native.ts)).** Added Real-Time Video Enhancer presets (`Cinema`, `Vivid`, `Anime Crisp`, `Night OLED`, `Custom`), lazy Web Audio Pro DSP Rack (Voice Clarity / Dialogue Boost, Night Mode `DynamicsCompressorNode`, 5-band Cinema EQ, `-5s..+5s` Bluetooth Audio Sync Offset), Dual Subtitles, color-coded seekbar Intro/Recap/Credits/Chapter markers, A-B Loop, Frame-by-Frame step, Aspect/Zoom, Ambient Cinema Glow, 4s seamless mirror auto-failover preserving timestamp, Watch Party sync & chat overlay, In-Player Mini-EPG, Virtualized 50k-channel IPTV list + 24h horizontal EPG Timeline Grid + **2-Up / 2×2 Multi-View Split Screen**, `Ctrl+K` Global Command Palette, Local Media screen, Performance Diagnostics (`/perf`), IndexedDB persistent SWR cache, and 250 ms hover/focus speculative prefetching — keeping 100% ES2017 & legacy TV CSS compliance (`784 KB` TV bundle).
- **Android ExoPlayer Pro, Lock-Free Adblock & Native iOS AVPlayer + Local Proxy ([NativeExoPlayer.java](packages/mobile/android/app/src/main/java/app/easyplay/mobile/NativeExoPlayer.java), [LocalProxyServer.java](packages/mobile/android/app/src/main/java/app/easyplay/mobile/LocalProxyServer.java), [NativeAdBlocker.java](packages/mobile/android/app/src/main/java/app/easyplay/mobile/NativeAdBlocker.java), [MainActivity.java](packages/mobile/android/app/src/main/java/app/easyplay/mobile/MainActivity.java), [NativeAvPlayer.swift](packages/mobile/ios/App/App/NativeAvPlayer.swift), [LocalIosProxy.swift](packages/mobile/ios/App/App/LocalIosProxy.swift), [AppDelegate.swift](packages/mobile/ios/App/App/AppDelegate.swift)).** Upgraded Android Media3 ExoPlayer with API 30+ `Surface.setFrameRate` cinema frame-rate matching, surround/spatial audio + decoder fallback, API 28+ hardware `DynamicsProcessing` Dialogue Boost / Night Mode / 6-preset EQ, and a 96 MB LRU `SimpleCache`; upgraded `LocalProxyServer` with a 24 MB VOD segment lookahead cache + pooled 64 KB buffers; optimized `NativeAdBlocker` to `195 ns/lookup`; added interactive Android PiP Rewind/Play-Pause/Forward `RemoteAction` controls & HDR display capability probing (verified via full Android SDK 34 Gradle APK build); and added native iOS `NativeAvPlayer.swift` (AVPlayer + AirPlay 2 + PiP + Lock Screen `MPNowPlayingInfoCenter` + haptics) and loopback `LocalIosProxy.swift` (`NWListener` custom-header HLS proxy).
- **Desktop GPU/HEVC/AV1/Discord RPC & Smart TV Tizen/webOS Native Bridges ([main.cjs](packages/desktop/main.cjs), [preload.cjs](packages/desktop/preload.cjs), [discord-rpc.cjs](packages/desktop/discord-rpc.cjs), [webos-bridge.js](packages/webos/webos-bridge.js), [build-tizen.mjs](scripts/build-tizen.mjs), [build-webos.mjs](scripts/build-webos.mjs), [verify-tv.mjs](scripts/verify-tv.mjs)).** Added Desktop zero-copy hardware video decode switches (HEVC/AV1/VAAPI/D3D11/VideoToolbox), zero-dependency native Discord Rich Presence IPC (`discord-rpc.cjs`), local media file picker & Electron drag-and-drop, hardware capability probing, and tuned `mpv`/`IINA`/`VLC` handoff flags; added MIT ES5 `webos-bridge.js` Luna/PalmSystem bridge, Tizen `prelaunch.support` + strict BYO/public-privilege verification, and expanded `verify-tv.mjs` ES2017+ / CSS guards.

## 2.9.0

End-to-End Hyper-Speed Overhaul, Rust N-API HLS/Adblock Accelerators, Zero-Copy Streaming Proxy, 4,000× Faster Indexed IPTV EPG & Cross-Platform Reliability Audit:

- **Rust N-API HLS Rewriter & Off-Heap 174k Adblock Engine ([hls.rs](packages/server/native/src/hls.rs), [adblock.rs](packages/server/native/src/adblock.rs), [proxy.ts](packages/server/src/proxy.ts), [hagezi.ts](packages/server/src/hagezi.ts)).** Added single-pass zero-regex `rewriteM3u8Native` (**`6.3×` faster** on 2,000-segment playlists with 100% byte-for-byte JS parity) and native off-V8-heap `loadBlocklistNative` / `isHostBlockedNative` storing all 174,791 HaGeZi domains outside V8 (**`5.5×` faster load**, **`19.8 MB → 0.0 MB` V8 heap delta**).
- **Zero-Copy Streaming Proxy & Non-Blocking Server I/O ([util.ts](packages/server/src/util.ts), [proxy.ts](packages/server/src/proxy.ts), [storage.ts](packages/server/src/storage.ts), [downloads.ts](packages/server/src/downloads.ts), [iptv.ts](packages/server/src/iptv.ts), [racer.ts](packages/server/src/engine/racer.ts)).** Replaced WHATWG `ReadableStream` piping in `/api/proxy` with native Node `undici.request()` + `body.pipe(res)` (**`140.4 MB/s` / `1.12 Gbps`** idle loopback, `74%` of raw ceiling), fixed VOD lookahead eviction on long playlists, coalesced `prewarmInflight`, seeded `proxy.seedManifest()` directly from `probeStreamQuality()` (0-RTT start), converted `JsonStore` writes to debounced async atomic I/O with clean shutdown flush, replaced blocking `execFileSync('ffprobe')` on download completion with async `execFile`, and indexed IPTV EPG `nowNext()` with binary search (**`4,091×` faster**: `44.7 s → 10.9 ms` for 1,000 zaps across 50k programmes) plus automatic `.xml.gz` gunzip and Stalker Bearer auth.
- **2-Request Single-Round-Trip Home Boot & 60fps TV/Player Rendering ([home.tsx](packages/ui/src/screens/home.tsx), [rail.tsx](packages/ui/src/screens/rail.tsx), [App.tsx](packages/ui/src/App.tsx), [player.tsx](packages/ui/src/player.tsx), [nav.ts](packages/ui/src/nav.ts), [styles.css](packages/ui/src/styles.css), [ScrollRow.tsx](packages/ui/src/components/ScrollRow.tsx)).** Eliminated the Home rail request storm (`13` API calls → **`2`**, `7,130 ms → 2,819 ms` full hydration, `2,686 → 1,032` DOM nodes `-62%`, `250 → 78` `<img>` tags `-69%`, only `1` eager hero image), cached `getBoundingClientRect()` per D-pad move (`-60%` layout reflows), disabled costly `backdrop-filter` blur on Smart TVs, stopped `requestVideoFrameCallback` once FPS settles, binary-searched subtitle cues, throttled hidden-HUD `timeupdate` React re-renders (~75% fewer fullscreen re-renders), enabled instant zero-EPG-block IPTV channel zapping, and extended Next-Episode pre-warming to addon-only streams.
- **Mark Season Watched, Tracker Concurrency & Security Hardening ([api.ts](packages/server/src/api.ts), [tracking.ts](packages/server/src/tracking.ts), [simkl.ts](packages/server/src/simkl.ts), [nuvio-features.ts](packages/server/src/nuvio-features.ts), [mdblist.ts](packages/server/src/mdblist.ts), [title.tsx](packages/ui/src/screens/title.tsx), [standalone.ts](packages/ui/src/standalone.ts)).** Added **Mark Season Watched** (`POST /api/watched/batch`) across Server & Standalone, single-flight OAuth refresh mutexes for Trakt & PunchPlay, whole-show accidental wipe guards on Trakt/Simkl, explicit `POST /api/settings` allowlist + locked `showAdult: false` enforcement in Kids Mode, WebSocket `maxPayload` cap, prototype-pollution guards, and fixed standalone MDBList percentage rating scaling & My List key parity.
- **Android Media3, Offline Downloader, Tizen, webOS, iOS & Desktop Fixes ([NativeExoPlayer.java](packages/mobile/android/app/src/main/java/app/easyplay/mobile/NativeExoPlayer.java), [NativeDownloader.java](packages/mobile/android/app/src/main/java/app/easyplay/mobile/NativeDownloader.java), [LocalProxyServer.java](packages/mobile/android/app/src/main/java/app/easyplay/mobile/LocalProxyServer.java), [AndroidManifest.xml](packages/mobile/android/app/src/main/AndroidManifest.xml), [build-tizen.mjs](scripts/build-tizen.mjs), [appinfo.json](packages/webos/appinfo.json), [AppDelegate.swift](packages/mobile/ios/App/App/AppDelegate.swift), [main.cjs](packages/desktop/main.cjs)).** Fixed `NativeExoPlayer.destroy()` hardware `MediaCodec` decoder leak + low-RAM `DefaultLoadControl` + `LoudnessEnhancer` session rebinding, added true resumable HLS downloads + atomic job locks + OOM cap in `NativeDownloader`, fixed RFC 7233 suffix ranges in `LocalProxyServer`, added Android `easyplay://` intent filter, injected `$WEBAPIS/webapis/webapis.js` for Samsung Tizen screensaver prevention, enabled LG webOS Magic Remote `supportJoystick` + `webOSRelaunch`, paused playback on iOS audio interruptions, and cached Desktop external player discovery with IINA header flags.

## 2.8.0

Full Nuvio & Stremio feature parity, Household Multi-Profiles with Kids Mode, Bidirectional Trakt/Simkl + MDBList, Episode Calendar, Rich Stream Badges & Major Performance Overhaul:

- **163× faster `/api/home` & UI rendering overhaul ([api.ts](packages/server/src/api.ts), [proxy.ts](packages/server/src/proxy.ts), [rail.tsx](packages/ui/src/screens/rail.tsx), [styles.css](packages/ui/src/styles.css)).** Added stale-while-revalidate `/api/home` caching with background cold-fill upgrade and lean 24-item cards (`1,221 ms` → `7.5 ms` warm p50, `349.7 KB` → `48.4 KB` `-86.2%`), removed per-chunk Promise allocations in `/api/proxy` (`52 MB/s` → `63.1 MB/s` / `505 Mbps`), and added `Rail` 20-item progressive paging + `content-visibility: auto` (FCP `360 ms` → `212 ms`, main-thread Long Tasks max `209 ms` → `90 ms`, DOM nodes `-35%`).
- **Rich Nuvio/Stremio Stream Metadata Badges, Filters & Sorting ([extract.ts](packages/core/src/extract.ts), [racer.ts](packages/server/src/engine/racer.ts), [title.tsx](packages/ui/src/screens/title.tsx)).** Added `parseStreamMetaTags()` extracting `DV` / `HDR10+` / `HDR`, `HEVC` / `AV1` / `AVC`, `Atmos` / `TrueHD` / `DTS-HD` / `5.1` / `7.1`, `REMUX` / `BluRay` / `WEB-DL`, file size (`64.5 GB`), Debrid `⚡ Cached`, and audio languages into color-coded Stream Picker badges with `HDR / DV` & `⚡ Cached` filter chips and `Best` / `Fastest` / `Size ↓` / `Size ↑` sorting.
- **Household Multi-Profiles & Kids Mode ([nuvio-features.ts](packages/server/src/nuvio-features.ts), [App.tsx](packages/ui/src/App.tsx), [standalone.ts](packages/ui/src/standalone.ts), [nav.ts](packages/ui/src/nav.ts)).** Added up to 8 isolated household profiles (each with its own My List, Continue Watching, Favorites, Resume, and Watched state) across Desktop, Server, Web/PWA, Android, iOS, Tizen & webOS, with Kids Mode automatically hiding 18+ sources, D-pad modal focus trapping, and Escape dismissal.
- **Bidirectional Trakt & Simkl Sync + MDBList Multi-Source Ratings & Lists ([simkl.ts](packages/server/src/simkl.ts), [tracking.ts](packages/server/src/tracking.ts), [mdblist.ts](packages/server/src/mdblist.ts), [settings.tsx](packages/ui/src/screens/settings.tsx), [home.tsx](packages/ui/src/screens/home.tsx)).** Added one-click **Sync Now** pulling watched history & watchlists from Trakt and Simkl into Easy Play, pushing manual watched/unwatched toggles back to both services, and rendering 8-source MDBList ratings (IMDb, RT, Popcorn, Metacritic, Trakt, Letterboxd, TMDB, MAL) plus pinned MDBList custom Home rows.
- **Account-Free Episode Release Calendar & Watched Checkmarks ([calendar.tsx](packages/ui/src/screens/calendar.tsx), [title.tsx](packages/ui/src/screens/title.tsx), [sync.ts](packages/server/src/sync.ts)).** Added `#/calendar` grouping airing episodes from My List & Continue Watching into **Airing Today**, **This Week**, **Upcoming (30 Days)**, and **Recently Aired** with `✓` watched toggles on both Title/Episode cards and Calendar cards, synced account-free via `/api/sync`.
- **Stremio Stream Priority & Catalog Addon Manager ([nuvio-features.ts](packages/server/src/nuvio-features.ts), [settings.tsx](packages/ui/src/screens/settings.tsx), [home.tsx](packages/ui/src/screens/home.tsx), [standalone.ts](packages/ui/src/standalone.ts)).** Added `↑` / `↓` stream addon priority controls and a Stremio Catalog Addon manager that probes `manifest.json`, toggles addons, and renders addon catalog rows directly on Home across server & standalone TV/mobile.

## 2.7.0

Native Android Media3 ExoPlayer, 174k on-device adblock & offline downloader, universal External Player handoff & live Stream Picker timeout fix:

- **Native AndroidX Media3 (ExoPlayer) hardware backend ([NativeExoPlayer.java](packages/mobile/android/app/src/main/java/app/easyplay/mobile/NativeExoPlayer.java), [MainActivity.java](packages/mobile/android/app/src/main/java/app/easyplay/mobile/MainActivity.java), [player.tsx](packages/ui/src/player.tsx)).** Hardware-accelerated HLS, DASH, MP4, MKV, HEVC, and multi-track audio playback on a native `SurfaceView` behind the transparent Easy Play cinema HUD — keeping Sleep Timer, Auto-Skip Intro, Subtitles, Stream Picker, Mirror Failover, `LoudnessEnhancer` 300% boost, Quality/Audio switching, and D-pad controls unified with instant WebView fallback/toggle.
- **Full standalone Android 174k+ adblock & on-device HLS/MP4 offline downloader ([NativeAdBlocker.java](packages/mobile/android/app/src/main/java/app/easyplay/mobile/NativeAdBlocker.java), [NativeDownloader.java](packages/mobile/android/app/src/main/java/app/easyplay/mobile/NativeDownloader.java), [LocalProxyServer.java](packages/mobile/android/app/src/main/java/app/easyplay/mobile/LocalProxyServer.java), [standalone.ts](packages/ui/src/standalone.ts)).** Syncs and disk-caches the full HaGeZi Pro mini + pop-up-ads wildcard blocklist directly on Android, and downloads direct MP4/MKV or VOD HLS (`.m3u8` + AES-128 + PNG-TS) streams on-device without a PC server with HTTP Range offline playback.
- **Universal 1-click External Player handoff ([main.cjs](packages/desktop/main.cjs), [preload.cjs](packages/desktop/preload.cjs), [MainActivity.java](packages/mobile/android/app/src/main/java/app/easyplay/mobile/MainActivity.java), [player.tsx](packages/ui/src/player.tsx)).** Hand off 4K HDR / MKV / Atmos / DTS streams straight from Player Settings to `mpv`, VLC, IINA, Kodi, or PotPlayer on Desktop, Android `ACTION_VIEW` players (VLC, Just Player, MX Player, Nova, Kodi), or VLC / Infuse / Outplayer / clipboard URL on iOS & Web.
- **Live Stream Picker timeout fix ([racer.ts](packages/server/src/engine/racer.ts), [main.cjs](packages/desktop/main.cjs), [title.tsx](packages/ui/src/screens/title.tsx), [standalone.ts](packages/ui/src/standalone.ts), [NativeSiteEngine.java](packages/mobile/android/app/src/main/java/app/easyplay/mobile/NativeSiteEngine.java)).** Raised `enumerate` per-site timeout from `5.5s` → `9s` and default budget from `10s` → `16s` across all 5 engines (plus TDD regression test), fixing premature cutoffs on real `6–8s` browser embeds.
- **Expanded Stremio / Debrid stream capacity & Gradle Android CI ([extract.ts](packages/core/src/extract.ts), [streamaddon.ts](packages/server/src/streamaddon.ts), [.github/workflows/ci.yml](.github/workflows/ci.yml)).** Raised Stremio addon stream cap to 24, added `countStremioTorrentOnlyStreams`, and upgraded GitHub Actions CI to compile all Android Java + Media3 sources via `./gradlew compileDebugJavaWithJavac`.

## 2.6.4

Official vector brand logos (hybrid local bundle + live CDN fallback) for Streaming Services & Studios:

- **Official Wikimedia Commons SVG brand kit ([brand-logos.tsx](packages/ui/src/brand-logos.tsx), `packages/ui/public/brands/*.svg`, [styles.css](packages/ui/src/styles.css)).** Upgraded all 28 external streaming services and studios (Netflix, Prime Video, Disney+, HBO Max, Apple TV+, Paramount+, Crunchyroll, Hulu, Peacock, Disney+ Hotstar, ZEE5, Walt Disney Pictures, Pixar, Marvel, Star Wars, National Geographic, DreamWorks, Illumination, Paramount Pictures, Universal, Warner Bros., Sony Pictures, 20th Century Studios, Lionsgate, A24, Studio Ghibli, Nickelodeon, Cartoon Network) to genuine official vector SVGs with dedicated dark-mode text contrast variants, instant local bundling (zero network latency & offline `file://` Smart TV safe), live verified Wikimedia CDN fallback, and graceful inline fallback.
- **Documentation & verification ([README.md](README.md), [smoke-site.mjs](scripts/smoke-site.mjs)).** Added nominative trademark notice in `README.md`, refreshed showcase captures, and verified zero broken brand `<img>` loads in Chromium E2E smoke tests.

## 2.6.3

Bespoke Cinema Hub brand icons for Streaming Services & Studios:

- **Custom vector brand tiles ([brand-logos.tsx](packages/ui/src/brand-logos.tsx), [home.tsx](packages/ui/src/screens/home.tsx), [styles.css](packages/ui/src/styles.css)).** Replaced generic single-letter boxes and repetitive filler subtitles on Home with 30 self-contained, offline/Tizen/webOS-safe inline SVG logos & brand-glow obsidian glass hub tiles covering all 13 streaming services (Netflix, Prime Video, Disney+, HBO Max, Apple TV+, Paramount+, Crunchyroll, Hulu, Peacock, Hotstar+, Zee5, Kids, Studios) and all 17 studios/collections (Disney, Pixar, Marvel, Star Wars, National Geographic, DreamWorks, Illumination, Paramount, Universal, Warner Bros., Sony Pictures, 20th Century, Lionsgate, A24, Studio Ghibli, Nickelodeon, Cartoon Network) with automatic Daylight theme ink/contrast adaptation.
- **Branded Platform & Studio headers ([shared.tsx](packages/ui/src/screens/shared.tsx), [catalog.tsx](packages/ui/src/screens/catalog.tsx), [brand.tsx](packages/ui/src/screens/brand.tsx)).** Added matching brand logo pills to `/platform/:id` and `/brand/:platform/:id` screens, refreshed showcase captures, and added an E2E guard in [smoke-site.mjs](scripts/smoke-site.mjs).

## 2.6.2

Adversarial Doubt-Driven hardening, Ponytail repo cleanup & flagship documentation/homepage launch:

- **Security & BYO hardening ([main.cjs](packages/desktop/main.cjs), [vite.config.ts](packages/ui/vite.config.ts)).** Blocked untrusted Electron `SITE_PARTITION` site windows from accessing Easy Play's local loopback API (`127.0.0.1` / `localhost` / `::1`), honored direct `VITE_BYO_SOURCES=1` builds in Vite, and stripped `raw.githubusercontent.com` prefetch hints on non-TV BYO builds.
- **TV D-pad modal focus & session/timer lifecycle hardening ([nav.ts](packages/ui/src/nav.ts), [racer.ts](packages/server/src/engine/racer.ts), [routes.ts](packages/server/src/engine/routes.ts), [title.tsx](packages/ui/src/screens/title.tsx), [standalone.ts](packages/ui/src/standalone.ts), [NativeSiteEngine.java](packages/mobile/android/app/src/main/java/app/easyplay/mobile/NativeSiteEngine.java)).** Added `.stream-picker` to TV modal focus traps, preserved `chosen.siteSession` when picking a live stream mid-scan (`DELETE /api/site/race/:id?keep=`), isolated `enumerate` races from `inflight`/cache/Desktop hidden window adoption/sticky source overwrites, added non-destructive **Stop scan**, fixed standalone HTTP race cancellation and Android `siteTimers` cancellation race, and applied Tizen 5.0 `.no-flex-gap` classes to Stream Picker headers/loading states.
- **Player & Home polish ([player.tsx](packages/ui/src/player.tsx), [home.tsx](packages/ui/src/screens/home.tsx)).** Persisted active Sleep Timer across episode Up Next and mirror failover transitions, synced Player `Auto-skip intro` toggles back to `/api/settings`, fixed quick-subtitle timing tooltips and immediate paused cue refresh, and added an unmount guard to Home's async Surprise Me fallback.
- **Ponytail repo cleanup & GitHub homepage polish ([README.md](README.md), [styles.css](packages/ui/src/styles.css)).** Deleted obsolete internal scratchpads and boilerplate Android test stubs, trimmed `115` lines of unused CSS alias selectors, added real 1080p Obsidian Prism UI captures, and deployed the interactive GitHub Pages homepage (`https://mjyoke1111.github.io/EasyPlay/`).

## 2.6.1

Multiplatform Stream Picker parity, addon-only Desktop fix, Player polish & full E2E verification:

- **Desktop Electron addon-only playback & full `enumerate` Stream Picker parity ([main.cjs](packages/desktop/main.cjs)).** Fixed a blocker where Desktop users with only Stremio/Nuvio HTTP addons (and zero web sites) hit `"No candidate sites"` before Tier-0 addon lookup ran, and wired `enumerate`, `maxResults`, and `enumerateBudgetMs` (`14s`, early-finish at 8 streams) without polluting cache or coalescing onto warm single-winner races.
- **Standalone Smart TV / iOS / Android Stream Picker parity ([standalone.ts](packages/ui/src/standalone.ts), [NativeSiteEngine.java](packages/mobile/android/app/src/main/java/app/easyplay/mobile/NativeSiteEngine.java), [racer.ts](packages/server/src/engine/racer.ts)).** Wired `enumerate`, `maxResults`, and addon+site stream merging across Android native WebView racing, standalone TV/iOS HTTP extraction, and server fast early-settlement.
- **Player & TV focus polish ([title.tsx](packages/ui/src/screens/title.tsx), [player.tsx](packages/ui/src/player.tsx), [api.ts](packages/ui/src/api.ts)).** Prevented `playPickedStream` from restoring focus back to Title behind `<Player>`, unified Player `Auto-skip intro` state with `Settings → Player`, and expanded `Subtitle settings` Timing clamp to `[-15s, +15s]` to match the Quick Sub Sync bar.
- **Live & E2E verification guardrails ([smoke-live.mjs](scripts/smoke-live.mjs), [smoke-site.mjs](scripts/smoke-site.mjs), [racer.test.ts](packages/server/test/racer.test.ts)).** Fixed `smoke:live` quality-ladder selector (`13/13` passing), added unit regression tests for addon-only `enumerate` racing, and added real-browser `smoke:site` checks covering `.p-spec-pill`, Sleep Timer HUD, Auto-skip intro persistence, Quick Sub Sync, Home Surprise Me, and Title Stream Picker + 4K filter chips.

## 2.6.0

Flagship player upgrades, modern Obsidian Cinema & Luminous Prism rebrand, and clean open-source public launch across all platforms:

- **Pre-play Multi-Source Picker & "Surprise Me" discovery ([title.tsx](packages/ui/src/screens/title.tsx), [home.tsx](packages/ui/src/screens/home.tsx)).** Added a pre-play **Sources** button and interactive **Stream Picker** modal (`enumerate: true`) with `All` / `4K` / `1080p` / `720p` quality filter chips, host latency/resolution badges, and 1-click playback — plus a **Surprise Me** quick-jump pill on Home for instant random picks from the loaded catalog.
- **Built-in Player Sleep Timer, Auto-Skip Intro/Recap, Quick Sub Sync & Live Quality Telemetry ([player.tsx](packages/ui/src/player.tsx)).** Added a native player **Sleep Timer** (`15m`, `30m`, `45m`, `60m`, `90m`, or **End of episode**) with live HUD countdown pill and automatic pause/toast; persisted **Auto-Skip Intro / Recap** toggle (`easyplay.autoSkipIntro`); instant **`-0.5s` / `0s` / `+0.5s`** subtitle timing adjustment buttons in the Subtitles drawer; and a live stream telemetry badge (resolution, FPS, HLS/DASH/MP4 protocol) in the player header.
- **Advanced Modern Obsidian Cinema & Luminous Prism Rebrand ([icons.tsx](packages/ui/src/icons.tsx), [styles.css](packages/ui/src/styles.css)).** Redesigned the Easy Play emblem, multi-platform app icons (Desktop, Web/PWA, Android adaptive/round/TV banners, iOS `AppIcon` & splashes, Samsung Tizen, LG webOS splash), SVG brand kit (`docs/assets/brand/*`), and Obsidian Cinema UI surface accents while preserving strict Tizen/webOS legacy CSS & ES2017 invariants.
- **Clean Open-Source MIT Public Launch & Full Multi-OS Releases.** Cleared hardcoded streaming-site domain fallbacks from [fallback-feeds.ts](packages/core/src/fallback-feeds.ts), renamed internal Desktop site-browser IPC channels to `ep:*` ([main.cjs](packages/desktop/main.cjs), [site-preload.cjs](packages/desktop/site-preload.cjs)), enabled macOS (`arm64` + `x64`) & iOS builds by default in [release.yml](.github/workflows/release.yml), aligned [smoke-live.mjs](scripts/smoke-live.mjs) Chromium launch with `browser.ts`, added [CONTRIBUTING.md](CONTRIBUTING.md), [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md), and GitHub issue/PR templates, and updated `mjyoke1111/EasyPlay-Tizen` (`EasyPlay-Tizen.wgt`) to `v2.6.0`.

## 2.5.4

Independent Easy Play branding, segregated `EasyPlay-Feeds` repo & multi-platform playback/racing overhaul:

- **Segregated feeds & scraper repository (`mjyoke1111/EasyPlay-Feeds`).** Moved `feeds/`, `scripts/feeds/`, and `feeds-refresh.yml` into the dedicated `mjyoke1111/EasyPlay-Feeds` repo so `mjyoke1111/EasyPlay` stays a clean app monorepo with zero scrapers, and fixed HTTP 404 feed fetches against the private repo.
- **100% independent Easy Play branding across all platforms.** Purged all user-facing and runtime `AnantPlay` index labels, buttons, bridge globals (`window.AnantPlay` → `window.EasyPlay`), and mirror fallbacks across `@easyplay/core`, `@easyplay/server`, `@easyplay/ui`, Desktop Electron, Android, iOS, Samsung Tizen (`EasyPlay.wgt` & `EasyPlay-Tizen.wgt`), and LG webOS.
- **Multi-platform stream-racing & playback startup fix.** Fixed Chromium launch in [browser.ts](packages/server/src/engine/browser.ts) to prefer full Chromium instead of `chrome-headless-shell` + 1-renderer/256 MB cap (which broke MSE embeds), preserved `stable: true` and `cloudflare: true` host ranking in [catalog.ts](packages/server/src/catalog.ts), [standalone.ts](packages/ui/src/standalone.ts), [catalog.ts](packages/core/src/catalog.ts), and [StremioHost.java](packages/mobile/android/app/src/main/java/app/easyplay/mobile/StremioHost.java), fixed immediate failed-tab cleanup, warm-to-foreground worker promotion, `websocket`/`manifest` lightweight route allowance, and bounded Play race budgets across Server ([racer.ts](packages/server/src/engine/racer.ts), [manager.ts](packages/server/src/engine/manager.ts), [site.ts](packages/server/src/engine/site.ts), [routes.ts](packages/server/src/engine/routes.ts)), Desktop ([main.cjs](packages/desktop/main.cjs)), and Android ([NativeSiteEngine.java](packages/mobile/android/app/src/main/java/app/easyplay/mobile/NativeSiteEngine.java)).

## 2.5.3

Native Rust N-API acceleration for `@easyplay/server` across desktop releases:

- **Unified optional Rust N-API crate (`packages/server/native`, [native.ts](packages/server/src/native.ts)).** Wired verified Rust ports of `estimateOffset` (**14×** faster audio subtitle auto-sync) and `unpackPngTs` (**3.2×** faster PNG-TS stream unpacking with pure-Rust `zlib-rs`) directly into [subsync.ts](packages/server/src/subsync.ts) and [unpng.ts](packages/server/src/unpng.ts) (**1.5–1.6×** end-to-end server CPU speedup) with zero-config pure-JS fallback (`EASYPLAY_DISABLE_NATIVE=1` / `FAST_ANYTHING_DISABLE=1`).
- **Multi-OS desktop release CI ([build-native.mjs](scripts/build-native.mjs), [release.yml](.github/workflows/release.yml), [ci.yml](.github/workflows/ci.yml)).** Compiles architecture-tagged `.node` binaries for Windows `x64`, Linux `x64`, and macOS `arm64` + `x64`, staging them into `extraResources` (`resources/server/native/`) outside `app.asar` while excluding Rust `target/` from Electron packaging.
- **Native/JS parity & fallback test coverage ([native.test.ts](packages/server/test/native.test.ts)).** Verifies bit-for-bit parity between native Rust and pure JS implementations plus isolated subprocess verification of disable flags alongside Rust unit tests (`cargo test`).

## 2.5.2

Standalone Smart TV addons, AIOMetadata & 1-URL bundle importer:

- **Standalone Stremio & Nuvio HTTP stream addons + AIOMetadata + `/platform/*` pages.** Samsung Tizen, LG webOS, Android, and iOS clients support direct HTTP stream addons, standalone AIOMetadata catalogs/logos/ratings/cast, dedicated streaming platform pages, and universal 1-URL addon/bundle import (`POST /api/sources/import-bundle` & `/import?url=`).

## 2.5.0

Flagship theming, site UX polish & end-to-end speed upgrades:

- **Multi-theme & accent design system (`theme.ts`, `styles.css`, `index.html`, `MainActivity.java`).** Added 6 full themes (`Midnight`, `OLED Black`, `Obsidian`, `Aurora`, `Ember`, `Daylight`), 6 accent colors (`Rose`, `Violet`, `Cyan`, `Emerald`, `Amber`, `Cobalt`), **Compact / Comfortable** density, **Reduced Motion** TV performance toggle, zero-FOUC synchronous `<head>` theme init, theme-adaptive `Logo`, Android status/navigation bar tinting (`setSystemBarColor`), quick left-rail palette popover, and **Settings → Appearance & Theme**.
- **Single-request Home bootstrap & 2-tier SWR caching (`api.ts`, `standalone.ts`, `sw.js`).** Added `GET /api/home` returning health, user library, platforms, brands, hero, catalogs, sports, and sites in a single parallel batch; added persistent `localStorage` Stale-While-Revalidate (`peekCache` / `hydrateCache`) for instant repeat renders and `0ms` Title opening; added bounded Service Worker image caching (`easyplay-img-v1` for Metahub/TMDB posters) and `<link rel="preconnect">` hints.
- **Server, proxy, racer & Android native speedups.** Added immutable ETag response compression caching in [compress.ts](packages/server/src/compress.ts), static DASH `.mpd` manifest caching + 3-segment HLS lookahead prefetch in [proxy.ts](packages/server/src/proxy.ts), expanded startup catalog warmup in [main.ts](packages/server/src/main.ts), telemetry/chat blocking on lightweight race tabs in [manager.ts](packages/server/src/engine/manager.ts), on-device manifest cache + 2-segment VOD prefetch + `TCP_NODELAY` + 64 KB pipe buffers in [LocalProxyServer.java](packages/mobile/android/app/src/main/java/app/easyplay/mobile/LocalProxyServer.java), and image/font/chunk skipping in hidden race tabs in [NativeSiteEngine.java](packages/mobile/android/app/src/main/java/app/easyplay/mobile/NativeSiteEngine.java).
- **Site UX & React render polish.** Upgraded Home's hero carousel (prev/next arrows, hover pause, next-slide preload, Watch Now + My List CTAs), added Quick Jump shortcut pills and frosted desktop scroll arrows (`ScrollRow.tsx`), added instant Catalog/List sorting (`Top Rated`, `Newest`, `A–Z`) + filtering + floating `↑ Top` button, upgraded Search (`180ms` debounce, stale-request guard, category tabs, popular chips), and extracted `React.memo` cards + `<ToastHost />` + `IntersectionObserver` ref stability.

## 2.4.1

Multiplatform player gesture & Picture-in-Picture polish:

- **Left Brightness / Right Volume gesture HUD (all platforms).** Fixed `.p-gesture` positioning in [player.tsx](packages/ui/src/player.tsx) and [styles.css](packages/ui/src/styles.css) so left-side brightness swipes anchor on the left edge (`p-gesture-left`) and right-side volume swipes/wheel adjustments anchor on the right edge (`p-gesture-right`), respecting safe-area insets on notched phones while keeping center screen clear.
- **Picture-in-Picture available by default (all platforms).** Added a dedicated `IconPip` control button directly on the default player action bar (`p-pip-btn`) across Web/PWA, Electron Desktop, Android APK, iOS/Safari, and TV, added keyboard shortcut `P`, wired browser MediaSession `enterpictureinpicture` auto-PiP, and added a Settings toggle (**Picture-in-Picture automatically when leaving the app**, on by default).
- **Android native PiP & auto-PiP (`MainActivity.java`).** Updated `enterPictureInPicture` to lock to the active video's `Rational` aspect ratio (`16:9` default clamped to Android bounds), enabled auto-enter PiP on Home/App-switch while playing (`setAutoEnterEnabled` on Android 12+ / `onUserLeaveHint` on Android 8–11), and dispatched `easyplay:pip` events (`is-native-pip`) so the mini PiP window displays pure edge-to-edge video with no overlaid controls.

## 2.4.0

Standalone multiplatform mode — Android APK, iOS, TV packages & Web work standalone out of the box without needing a separate PC host server:

- **Android on-device loopback proxy (`LocalProxyServer.java`).** Built-in `127.0.0.1` HTTP proxy inside the APK providing CORS-free upstream fetching (`/api/fetch`), HLS `.m3u8` and DASH `.mpd` playlist rewriting, `Referer`/`Origin`/`User-Agent`/`Cookie` injection, `Range` passthrough, and transient retry so streams and metadata load reliably on Android phones, tablets, Android TV, and Fire TV.
- **Android on-device site engine & parallel racer (`NativeSiteEngine.java`).** Ad/tracker-blocking Android `WebView` network sniffer supporting Smart Auto-Best Source parallel racing (`raceSites`), HLS quality probing, interactive ad-blocked site browsing overlay (`openSite`), and direct handoff to Easy Player.
- **Universal lazy-loaded standalone mode (`standalone.ts`).** When running inside Capacitor Android, iOS, Tizen, or webOS with no external host configured, API requests route through the on-device standalone engine (auto-bootstrapping the AnantPlay source index, Cinemeta/Kitsu/TMDB metadata, deeplinks, TheIntroDB/AniSkip skip times, OpenSubtitles, IPTV M3U playlists, Continue Watching, My List, Favorites, and telemetry in `localStorage`) — eliminating false `"No connection"` popups and `Unexpected token '<'` HTML-fallback errors, while preserving 1-tap optional PC host pairing in **Settings → Connection**.

## 2.3.0

Self-healing playback, seamless binge-watching, DASH proxy parity & faster bundle splitting:

- **Self-healing mid-stream playback & automatic mirror failover.** Added bounded HLS mid-stream network retry (`600ms`/`1.5s`/`3s`), `swapAudioCodec()` recovery on codec errors, secondary `22s` stall watchdog, and seamless mid-playback backup mirror switching in [player.tsx](packages/ui/src/player.tsx) that preserves exact playback timestamp (`saveLocalResume`).
- **Seamless in-player binge engine.** Replacing site-browser jumps, series episodes now race and switch directly inside `<Player>` (`playSeriesEpisode`, using pre-warmed caches and sticky hosts) from the Next/Previous buttons, Episodes drawer, credits/last-30s button, and a new **Up Next** `6s` auto-play countdown card on episode end.
- **Resilient proxy & DASH `.mpd` rewriting.** Added automatic single retry (`150ms` delay) on transient `502`/`503`/`504`/network errors and `rewriteMpd` DASH manifest rewriting (resolving `<BaseURL>` and proxying `SegmentTemplate` attributes with XML escaping while preserving `$RepresentationID$` / `$Number$` templates) in [proxy.ts](packages/server/src/proxy.ts).
- **Persistent host telemetry (`race-stats.json`).** `StreamRacer` now hydrates and debounced-persists host win/fail/latency/quality telemetry across server restarts (`race-stats.json`), pruning expired cooldowns on boot.
- **Desktop native menus, bundle hygiene & effortless pairing.** Added standard macOS/Windows/Linux Application & Edit context menus in Electron (`main.cjs`), split `catalog-cards.tsx` out of `catalog.tsx` to eliminate Vite mixed-import warnings and shrink initial bundle size, added `?server=` URL auto-pairing + Recent servers chips, and surfaced browser PWA `beforeinstallprompt` install inside **Settings → Updates**.

## 2.2.0

Complete multiplatform parity across Desktop (Windows / macOS / Linux), TV (Samsung Tizen / LG webOS / Android TV / Fire TV), Mobile (Android / iOS / PWA), and Web:

- **Desktop Electron v2.1/v2.2 parity & power management.** Refactored `packages/desktop` parallel site racing into a coalesced `startDesktopRace` flow with background warm pre-racing (`easyplay:race-warm`, `easyplay:race-warm-cancel`), shared adaptive host telemetry/cooldown ranking from `StreamRacer`, 300ms non-blocking HTTP extraction head start, Electron session cookie attachment, Cloudflare challenge detection, racing network diet + faster lightweight play kicks, process resilience guards, and `powerSaveBlocker` during playback.
- **Native Android, Fire TV & iOS upgrades.** Added `EasyPlayNative` JavaScript bridge in `MainActivity.java` (immersive fullscreen bars, orientation lock, Android PiP, TV `UiModeManager` detection, keep-screen-on), Firestick/Android TV `MENU`/`MEDIA_NEXT`/`MEDIA_PREVIOUS`/`CAPTIONS`/`INFO` remote keys, Android PiP manifest attributes, iOS `AVAudioSession` playback routing, `NSAppTransportSecurity` + local network + background audio `Info.plist` permissions, synced Xcode `MARKETING_VERSION`, and fixed CI `release.yml` parallel tag uploads and iOS `@easyplay/core` pre-build.
- **TV, Safari & Mobile UI polish.** Fixed TV D-pad menu navigation inside player drawers (`Arrow` keys no longer seek/change volume while overlays or error modals are open), added remote `c`/`i`/`ContextMenu`/`MediaTrackNext`/`MediaTrackPrevious` shortcuts, lower-RAM HLS buffer ceilings on 10-foot TVs, Safari/iOS AirPlay speaker picker & `webkitfullscreenchange`/`webkitbeginfullscreen` sync, notched phone safe-area padding, Connection settings shortcut on offline banners, interactive **Test** server button & client/server diagnostics, and **Reset host stats** telemetry controls in Settings.
- **Cross-OS Chromium discovery & health telemetry.** Expanded `BrowserHost` discovery for Chrome/Edge/Brave/Vivaldi/Arc/Flatpak and Playwright caches across Windows, macOS, and Linux, added `DELETE /api/site/race/stats`, and exposed `platform` + `siteEngine` on `/api/health`.

## 2.1.0

- **Predictive background warm pre-racing & coalescing.** Title pages and near-end series episodes pre-warm the best stream in the background (`POST /api/site/race/warm`), coalescing seamlessly onto active Play taps, with HTTP polling fallback (`GET /api/site/race/progress`).
- **Lookahead HLS proxy & adaptive host telemetry.** Added 60s master/VOD playlist caching, 2-segment lookahead prefetch + PNG-TS pre-unpacking (`24 MB` bounded LRU), `GET /api/site/race/stats` cooldown backoff/ranking, racing chunk diet, parallel player boot, and in-player `⚡ Re-race for faster / HD source`.

## 2.0.0

- **Smart Auto-Best Source parallel racing & speed optimizations.** Concurrent HTTP + Chromium `StreamRacer` picking highest quality and fastest TTFB, sticky source memory (`/api/title-sources`), up to 4 instant backup mirrors, `CatalogService` 24h SWR + in-flight coalescing, route chunk splitting, and Service Worker safety fixes.

## Unreleased — following AnantPlay upstream

Easy Play is a multiplatform port, so AnantPlay's behaviour is the contract. This
release adds the machinery to keep up with it, ports the first batch of upstream
changes, and fixes four bugs found while porting.

### Upstream tracking (new)

- Historical `upstream` script read upstream releases after the version in
  `docs/PARITY.md` and wrote [docs/UPSTREAM.md](docs/UPSTREAM.md) (retired in v2.5.4 as Easy Play moved to fully independent development and segregated `EasyPlay-Feeds`).
- Historical `upstream:check` workflow checked for upstream drift before Easy Play became standalone.
- First run found the port 6 releases behind (2.25.0 → 2.27.3, 43 bullets).

### Visual Parity, Streaming Speed & Multiplatform Upgrade

- **AnantPlay visual parity (with Easy Play branding).** Adopted AnantPlay's exact `#0E0C13`/`#1A1721`/`#FF3B5C` palette, filled Material icons, 6-tab left rail + mobile top bar with live WARP shield toggle, seamless full-bleed hero, clean horizontal poster rails, gold IMDb title pills, and rebuilt player HUD (seekbar above actions, `340px` right-docked drawer, top-docked subtitle panel, vertical brightness/volume gesture pill).
- **Silky playback, WARP hot-swap & instant start.** Switched upstream streaming to header-only timeouts with `MutableDispatcher`, `TCP_NODELAY`, backpressure `drain`, same-host `ck` cookie forwarding, segment `Cache-Control`, local `startPosition` HLS resume, `requestVideoFrameCallback` FPS readout, WebSocket-first site snapshots, multi-endpoint WARP fallback + local `:40001` HTTP CONNECT relay, and live dispatcher hot-swapping.
- **Multiplatform polish.** Added dynamic Electron `SITE_PARTITION` WARP syncing, persisted multi-display window state, `F11`/`Alt+Enter`/`Alt+←`/mouse-back shortcuts, Windows portable + Linux `.deb` release targets, and matching Android/webOS/PWA dark chrome.

### Ported from 2.28.0

- **Move mode, site play counts, Resume/Restart & Next episode.** Title pages now remember per-site play counts (`/api/sites/played`), custom drag/D-pad order (`/api/sites/order`, long-press **↔ Move** / **↺ Reset custom order** on `SiteCard`), finished series episodes marked `done: true` to surface **▶ Next · SxEy** (`nextEpisodeAfter`), and **▶ Resume** / **↺ Restart** (`fromStart`, `siteUrl`, `pageUrl`).
- **Keyless subtitle addon, fair mix & timing memory.** Added keyless `opensubtitles-v3.strem.io` search alongside OpenSubtitles/SubDL/Subsource/TheSubtitleDB, `mixSubtitleResults` (custom addon first, round-robin provider interleave, AI last, deduped releases), 300-entry `easyplay.subTiming` LRU memory, top `Syncing subtitles…` pill, and live `"Subtitles show here"` preview in Settings → Player.
- **Player, IPTV, Search, Home, Downloads, Browse & Settings parity.** Unified corner badges (`CC`, `Speed`, `HD`, Language) and phone skip controls; live transfer speed readout under loading curtain and buffer ring; IPTV Favorites row, **Working · N** filter, and in-player channel zapper strip; Search across the full `sites.json` directory, You watched, Movies/Series split, Languages, and direct IPTV playback; Home visual Continue cards, clickable hero dots, direct favorite opening, and **`+ Add a site`** modal; Browse **Cats** loading GIFs (respecting `prefers-reduced-motion`), toggleable address bar, cursor defaults, and `back-from-player` auto-handoff hold; **Clear website data** (`DELETE /api/data/web`); Settings player defaults (`audioLanguage`, `defaultVolumeBoost`, `defaultDialogBoost`, `swipeControls`); tracker **Disconnect** buttons; and 1-hour negative catalog fetch cache.

### Ported from 2.25.1–2.27.3

- **Sub / Dub only lists languages.** A player's quality list (1080p, 720p, Auto) or a
  row of mirror names was offered as audio languages on movies. Filtered twice: in the
  page scan (`frame.js`, `notAudio`) and again in the player, so a page that reports a
  bad list still cannot show it.
- **A site that makes you prove you are human comes last.** The engine detects
  Cloudflare's check by page title, body text and `#challenge-form`, remembers the host
  in `siteRules[host].challenged`, and `/api/deeplinks` sorts those sites to the end of
  a title's list — learned from one visit, kept across restarts.
- **Rows load as you get to them.** A `Rail` now observes itself and asks for titles
  only within 800 px of the viewport, so a tab of 20 rows costs one request instead of
  20. Verified by the smoke suite (Home still renders every row it should).
- **A message when the connection is gone.** An offline banner names the problem and
  offers a retry, appearing only after 2.5 s of a dropped socket so a reconnect does
  not flash it. Translated in all seven languages.
- **One card per title in Continue watching.** `continueTitle`, `titleKey`, and
  `LibraryService.putContinue` fold copies of a title across sites and episodes
  (including `"S1:E2"` titles) into one card, keeping playback position for the same
  episode and resetting for a new episode.
- **Continue watching only keeps what actually played.** Entries are saved only once
  playback begins (`playing` event), excluding `"Webpage not available"`, live streams,
  and live sports/TV-only hosts.
- **Live TV auto-reconnect.** Mid-stream drops on live channels retry automatically with
  backoff (`Reconnecting… 1 of 5`), while initial refusals show the HTTP error (`Channel
  is offline (HTTP 451)`).
- **Site-only stream fallback.** When a site's stream fails to play before starting,
  control returns to the site's own player (`release` + `play`) and `nativePlayer: false`
  is remembered for that host.
- **Plain video movie sniffing.** `Sniffer.wholeMovie` and `noteMovieSize` capture
  `.mp4`/`.mkv`/`.webm` movies over 100 MB (ignoring tiny promos) and hand them straight
  to the player.
- **Engine robustness (2.27.3) & site subtitles.** Synced `frame.js` with AnantPlay
  2.27.3 (`<details>` dropdowns, `playerish()` navigation guard, season settle waits,
  safe announcement closing, fake-overlay MutationObserver, `@late` hook injection),
  added `AnantPlay.subtitle` + `/api/subtitles/proxy` for site-discovered `.vtt`/`.srt`
  tracks, and replaced the Auto subtitles toggle with a full language picker (`autoSubsLang`).
- **AIOMetadata catalog, clearlogos, country age ratings, cast portraits, recs, endless lists & wide grids (2.25.1–2.27.2).** Added `AioService` (`Settings → Connection → AIOMetadata` with public default fallback) and `RecsService` (`aiom.similar`, genre/year scoring, lead-actor films, country New rows) across Home, Catalog, Studios/Brands (`1,000`-item pagination + `Load more`), Title pages (clearlogos, country certifications, clickable photo cast strip, More like this rails), in-player recommendations, and responsive wide-viewport poster grids.
- **Live sports & Unpng PNG-to-TS unpacking (2.26.0).** Added `EventsService` (scoring live and next-12h events by popularity, country, and regional favorites with 30-min refresh and one-time auto-source from AnantPlay index), watched-first/country-ordered Sports IPTV channels row, `Live now` Home rail + Sports tab with team badges and link picker, and `unpackPngTs` (`iTXt` + filtered 8-bit PNG pixels) integrated into `/api/proxy` with `.m3u8` segment rewriting and Range support.
- **Site ranking, index validation, IPTV category merge, WARP diagnostics & PC right-click (2.26.0–2.27.0).** Validated index URLs before persisting (400 error, input kept with inline error, `Remove` button, 12h dead-link backoff via `lastTriedAt`), added AnantPlay `rankDeeplinks` (`stable` + template `support` + `4k` + challenged + `POST /api/site-rules/outcome` win/fail scoring), merged IPTV category names (`mergeIptvCategories` / `sortIptvCategories`) across channels & Continue watching with 48-card grid batching, kept WARP stdin open with diagnostic device/exit headers in `warp.log`, and added right-click / hold-OK menus across all cards.
- **Platform polish (2.25.1–2.27.3).** Added round `.browse-home` button in Browse (no rotate button), wired Electron `fullscreenable: true` + `easyplay:toggle-fullscreen` IPC for real macOS full screen, hid/paused site windows and pruned stale hidden `autoPlay` windows on stream handoff to prevent second-video grey overlays, and configured `arm64` + `x64` macOS DMG builds on CI `macos-14`.
- **Multiplatform enhancements & full sync to AnantPlay 2.27.3.** Added zero-dependency ISO/IEC 18004 inline SVG QR pairing (`packages/core/src/qr.ts`, Settings → Connection, Home footer), opt-in LAN Access PIN (localhost exempt, constant-time compare, WebSocket `?pin=` check, TV/phone unlock modal), playback Wake Lock + Tizen `setScreenSaver` off (`player.tsx`), `--diff-engine` option in `scripts/upstream.mjs`, and synced `docs/PARITY.md` + `docs/UPSTREAM.md` to **AnantPlay 2.27.3**.
- **Performance, 1-click source activation & multiplatform UX.** Added Brotli/gzip response compression (`compress.ts`), HTTP cache headers + immutable static asset caching, startup catalog pre-warm, 1-click `enableDefaults` source activation syncing `playlist` feeds straight into IPTV, fail-fast unreachable host recovery (`site.ts`) with `Origin` proxy forwarding, lazy route code splitting with skeleton loaders, client-side GET cache/dedupe, responsive mobile header Settings + 720p rail sizing, browsable `sites.json` directory in Sources, and non-desktop browser auto-failover (`Browse`).
- **AnantPlay-organized site listings, cinema loading curtain & faster playback startup.** Reorganized `Sources`, `Home`, `Catalog`, `Sports`, and `Title` site listings (`SiteCard.tsx`, `LanguageCard`, `AllSitesCard`) with AnantPlay category tabs, `Picks`-first group ordering, lazy favicons, mirror/favorite context menus, and `Other languages` cards; replaced the plain browse overlay with a full-screen glassmorphic launch curtain and seamless `<Player>` handoff curtain (`browse.tsx`, `player.tsx`, `App.tsx`); and sped up startup via Chromium warmup (`SiteManager.warmup()`), WebSocket `'easyplay:site'` push events, `player` chunk preloading, paused background JPEG polling during curtain/playback, faster `domcontentloaded` play kicks (`site.ts`), and adaptive HLS ABR start.

### Fixed

- **A download was deleted for having "no sound".** `hasAudio` treated *unreadable* as
  *silent*: a run of 0x09 bytes sniffs as a `cdg` container with no audio track, so a
  stream whose segments could not be demuxed yet was thrown away. Now three answers
  (`yes` / `no` / `unknown`), and only a readable container that provably has no audio
  is refused. Two existing download tests were failing on this and now pass.
- **XMLTV programmes were dropped by attribute order.** The parser only matched
  `start, stop, channel` in that exact order, so a guide that emitted `channel` first
  (or `clumpidx` in between) produced an empty EPG. Attributes are read individually
  now, and a programme with no `stop` gets a one-hour span instead of `undefined`.
- **An M3U channel with a comma in a quoted attribute lost its name.** `tvg-name="BBC,
  World"` made the whole attribute list part of the channel name and dropped its group
  and logo. The title split is now the first comma *outside* quotes.
- **Subtitles lost dialogue that was only a number.** `srtToVtt` stripped every bare
  integer line, eating cues like "42" or a year. A sequence number is now only dropped
  when a timing line follows it.

## 1.0.0

First complete build: parity with AnantPlay 2.25 across desktop, browser, Samsung
Tizen, LG webOS and phone, in seven languages.

### Engine (P1)

- One site engine on the server drives a persistent Chromium: roles.js, spatnav.js,
  frame.js and the Sniffer are injected into every frame, so a behaviour fixed once
  lands on the PC and the TV together.
- Live view as JPEG frames plus a key/pointer relay — a TV has no browser, so the PC
  browses and the TV shows pictures.
- The desktop app hosts its own site window with the same files and an IPC bridge
  (11 methods), verified by opening a real page and finding its `<video>`.
- Ad blocking with per-site exemptions; "Smooth video" hides the site's layers over a
  big playing video (the TV's efficient video path); a real page had 5 requests
  blocked during verification.

### Player (P2)

- Episodes strip with seasons, previous/next, credits → next episode.
- Quality from the manifest with fps and bitrate (`1080p60 · 4500 kbps`) and an Auto
  ceiling from Settings; audio language memory; SUB/DUB toggle; servers from the page.
- Subtitles: OpenSubtitles, keyless TheSubtitleDB, SubDL, Subsource and Stremio addons
  (SubDL/Subsource keys in Settings); .zip and SubStation Alpha (.ass/.ssa) files
  unpacked, re-encoded (UTF-8/UTF-16/CP1252) and converted to WebVTT on the server;
  timing and position, styling,
  **sync to the audio** by correlating the dialogue's energy with the subtitle cues.
- Downloads with pause/resume, connection count, `Title.2024.1080p.mp4` naming, a
  folder setting, and a stream with no sound refused after an ffprobe check.
- More: speed, volume boost (WebAudio), picture and sound tuning, zoom, PiP, play from
  start, debug overlay (size, fps, bitrate, buffer, dropped frames, codec, bandwidth).
- Skip intro, recap and credits (TheIntroDB / AnkiSkip), auto-skip, and marking them.
- Touch: hold a side for 2×, swipe for volume and brightness. TV: hold Back for Home.

### Sources, library, IPTV, downloads (P3)

- Sources manager with index add/remove, 12-hour refresh, the 18+ gate, and import of
  both `index.json` and the older `sources.txt`.
- My list, title-level continue watching (season + episode) across devices.
- IPTV: M3U, Xtream Codes and Stalker; EPG; health checks with offline hiding and
  restore; pins; category and language chips; single-stream "My streams"; 12-hour
  playlist refresh.
- Download queue with a real progress bar, pause/resume, and remux validation.

### Catalog (P4)

- Cinemeta + the TMDB addon: IMDb rating, Rotten Tomatoes and Metascore (own OMDb key),
  age rating, cast with portraits, director, country, awards, trailer.
- Studios and Kids, brands with their franchise groups, per-language New/Popular rows,
  a "More" grid with endless scroll, and "More like this".

### Trackers (P5)

- Trakt (device code), Simkl (PIN), AniList (`/auth/anilist`, token from the fragment)
  and MyAnimeList (PKCE redirect, no client secret) — each in-app with your own app
  registration; PunchPlay; tokens can still be pasted.

### Matching AnantPlay's screens (read from its source, not screenshots)

- **Home** follows `Home.java` order: hero (20 s), Continue watching, Favorites, My list,
  the region's rows, services, New/Popular per kind, anime, Studios and Kids brands, the
  Kids family rails, More sites, Other languages.
- **Settings** follows `Home.java`'s `settingsTab`: Sources, Region, Connection, Your data,
  IPTV, Player with the trackers inside it, Downloads, Updates, Sites, About. "Country"
  is called Region, as AnantPlay calls it.
- A **brand screen** (`#/brand/<platform>/<id>`) opens one studio's titles, which is what
  the Studios and Kids cards now point at.

### UI/UX (P6)

- TV-first: focus ring and glow readable at 3 m, snapping rails, hold-OK and right-click
  menus, a loading-steps screen, cursor mode with 15 looks, address bar, per-site
  toggles, voice search where the platform has it.
- Seven languages (en, ar, de, es, hi, id, pt) with RTL: every label, menu, button,
  description, all screen toasts and the form placeholders. Text the server sends
  arrives as it is sent. Untranslated lines fall back to English instead of breaking.
- Cast between screens with AnantPlay's *"Cast from …?"* prompt, Always allow, and the
  phone as the remote afterwards.

### Delivery (P7)

- Desktop: Electron with an in-process server, `Easy Play Setup 1.0.0.exe` (NSIS), and
  self-install updates from GitHub releases (`latest.yml`, `app-update.yml`).
- TV: `EasyPlay.wgt` (Tizen) and an `easyplay-webos/` project.
- Phone: installable PWA; `EasyPlay.apk` (Capacitor, `app.easyplay.mobile`, 4.1 MB).
- iOS: PWA today; the Capacitor project is scaffolded and a `macos-14` CI job compiles
  it unsigned for the simulator. A distributable `.ipa` needs an Apple signing identity.
- `npm run dist:all` rebuilds every artifact and fails if one carries a different bundle.

### Fixed along the way

Bugs the tests caught, each one invisible until something measured it:

- **The stream proxy ignored WARP entirely** — every proxied stream went out directly
  even with WARP on.
- **Smooth video never ran**: `spatnav.js` asked `AnantPlay.cleanVideo()` and the bridge
  answered `false` unconditionally.
- **The packaged app looked for the server in the wrong place** — electron-builder puts
  `dist/src` at `resources/server/src`, and the fallback only knew the other layout.
- **Subtitle sync picked the wrong offset** (+54.5 s instead of +12 s) because it
  scored by the frames it could see, so a shift that pushed half the file off the
  timeline looked perfect.
- **A downloads subfolder could keep dots** (`../../evil` became `....evil`).
- **A build could not survive a file lock**: TeraBox and OneDrive hold freshly written
  files, which killed builds, tests and screenshots; `tsc` now retries and Vite no
  longer empties `dist`.
- **DASH and raw MPEG-TS never played.** The asset prune kept only what `index.html`
  referenced, so the lazily imported dashjs and mpegts chunks were deleted from every
  packaged build; and the DASH branch called `dashjs.create()`, which dashjs 4 removed
  in favour of `MediaPlayer().create()`.
- **A stale remembered server left the app stuck.** `serverBase()` preferred a saved
  `easyplay.server` even when nothing answered there; a dead server kept the app on a
  "server is not there" screen. On a network failure to the remembered server it is
  cleared and the request retried against the server the page was served by (injected
  `EASYPLAY_API` → `location.origin` → `localhost:8085`).
- **MPEG-TS playback leaked a dashjs instance.** The player effect never destroyed
  dashjs, so a raw MPEG-TS page kept reading `SourceBuffer`s after teardown
  ("SourceBuffer has been removed from the parent media source"); the dashjs player
  is now retained and `destroy()`ed on unmount. The MPEG-TS check in
  `npm run smoke:live` no longer needs `LIVE_TS=1`.
- **`dist:all` could not start Gradle on Windows.** It spawned `.\gradlew.bat` without
  a shell; the shell test didn't match the `.\` prefix. `npm run dist:all` now produces
  desktop NSIS, `.wgt`, webOS, `EasyPlay.apk` and `EasyPlay-Setup.exe`.
- **SubDL subtitles were never found.** The keyed search read a `link` field where
  SubDL returns `url`, sent `imdb_id` without `tt`, and did not filter language or
  another episode; it now matches AnantPlay's request and filtering.
- **Home's rails scrolled by themselves.** A `scroll-snap-type: x proximity` I added for
  "TV feel" made Chrome chase the moving snap points as cards streamed in: one rail
  travelled 173,000 px in 16 seconds. Removed, with a check that fails if any rail moves.
- **Two full Electron builds were committed** (`.git` reached 1 GB); removed and the
  local history rewritten to 1 MB with identical content.

### Verified

- 60 tests (`node --test`: core parsers, API, engine against a real Chromium, ZIP,
  subtitle sync, OMDb, ffprobe silence, per-site WARP; + UI typecheck).
- 55 fixture smoke checks in a real browser, with screenshots.
- 13 live-network checks: real HLS, DASH and raw MPEG-TS streams play (635 s, 5
  quality rungs with real bitrates, no teardown console errors), the engine finds
  video on real pages, a real public M3U parses to 80 channels.
- 9 checks on the packaged desktop app: window, preload bridge, and its own site window
  loading a real page.
- `npm run smoke:live` and `npm run smoke:desktop` are the two that need a network or a
  packaged build; both are documented in STATUS.
