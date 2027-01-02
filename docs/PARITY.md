# AnantPlay parity checklist

Reference: **AnantPlay 2.28.0** — <https://github.com/AnantPlay/android> (MIT).
A local read-only copy lives in `.ref/android-main/` (git-ignored) when you need to
check behaviour against the Java source.

**Historical parity record.** easyPLAY is now developed independently with its own
segregated [`EasyPlay-Feeds`](https://github.com/mjyoke1111/EasyPlay-Feeds) repository.
The items below record the completed feature checklist across all platforms.

Legend: `[x]` done · `[~]` partial or desktop-only · `[ ]` missing.

This file is the working contract for "EasyPlay works like AnantPlay, everywhere".
Tick an item only when it works on **desktop, web and a TV build** (or the row says
otherwise).

## P1 — One site engine for every screen

| | Item | Notes |
|---|---|---|
| `[x]` | `roles.js` element classifier | ported verbatim into `packages/server/assets/site/` |
| `[x]` | `frame.js` servers / quality / audio scan | *(2.27–2.28)* synced with AnantPlay 2.28.0: `<select>`, `<details>`, combobox, playerish menus, headed-list detection, `#fp-native` leaf guard, `isAudioLabel` validation, comma-separated track guard, `@late` hook delay, and fake-overlay removal |
| `[x]` | Episode + season auto-press | `pickEpisode()` in `frame.js` |
| `[x]` | Nag-popup / Discord / donate closing | `frame.js` nag sweep |
| `[x]` | Click-jack layer removal, pop-up blocking | `frame.js` taps + Electron `setWindowOpenHandler` |
| `[x]` | Autoplay suppression + "played in the app" hold | `frame.js` + *(2.28)* `back-from-player` holds auto-handoff on the same URL when exiting the player until the user navigates, picks a server/episode, or presses Play |
| `[x]` | Manifest byte-sniffing (no `.m3u8` in the URL) | `frame.js` XHR/fetch hooks + `Sniffer` |
| `[x]` | Sniffer state machine (stale / handed / related / master) | `packages/server/src/sniffer.ts` |
| `[x]` | Fetch extraction fallback | `POST /api/extract` |
| `[x]` | **Server-side engine + live view + input relay** | `packages/server/src/engine` — Playwright + the same injected scripts; any client drives it over `/api/site` |
| `[x]` | Site browser on a TV or phone | the Browse screen (`#/browse`) shows JPEG frames and sends keys/clicks |
| `[x]` | *(2.27)* A site that makes you prove you are human comes last | the engine spots Cloudflare's "verify you are human" (title, body text, `#challenge-form`), remembers the host in `siteRules[host].challenged`, and `/api/deeplinks` sorts those sites to the end of a title's list |
| `[x]` | *(2.27)* Rows load as you get to them | `Rail` observes itself and asks for its titles only within 800 px of the viewport, so a tab of 20 rows costs one request instead of 20 |
| `[x]` | Site browser on the device | by design: Electron hosts its own window on desktop, the server hosts it for TVs and phones |
| `[x]` | Cursor mode (pointer ↔ focus) | 15 looks, size cycling, remembered per device; arrows move it, OK taps |
| `[x]` | Address bar + reload + per-site "play in player" | the ▶ toggle stops a site handing its stream over by itself; *(2.28)* top address bar can be toggled in Settings → Site browser alongside cursor defaults |
| `[x]` | Per-site ad-block exemption + Smooth video | both toggles in the browser, the rules listed in Settings → Site browser, the exemption proven by a test |
| `[x]` | Site sign-in | on the page itself with typing mode — deliberately not a shared credential dialog, which would leak across sites in one browser context |
| `[x]` | Download a file straight from a page | the ⬇ button in the site browser queues the captured stream |
| `[x]` | Loading screen with steps | glassmorphic overlay with step progress, backdrop/poster artwork, and *(2.28)* Spinner vs AnantPlay Cats GIFs (with `prefers-reduced-motion` + spinner fallback) |

## P2 — AnantPlayer

| | Item | Notes |
|---|---|---|
| `[x]` | HLS · DASH · MP4 · MPEG-TS playback | hls.js / dashjs / mpegts.js |
| `[x]` | Quality picker | `1080p60 · 4500 kbps` in the list; Auto obeys the ceiling from Settings → Player |
| `[x]` | Audio track picker + remembered language | `easyplay.audioLang` + *(2.28)* Settings → Player audio language preference |
| `[x]` | SUB / DUB toggle | unified `.p-badge` corner buttons (`CC`, `Speed`, `HD`, Language); *(2.28)* `isAudioLabel` filters quality/mirror labels in `core`, engine, desktop & player |
| `[x]` | Episodes strip (pictures, current marked, seasons) | from the catalog, inside the player |
| `[x]` | Previous / Next episode | presses the episode on the site through the engine |
| `[x]` | Servers list inside the player | from the live site session, plus "Scan again" |
| `[x]` | Site subtitle tracks | *(2.27)* `AnantPlay.subtitle(url, label, page)` + wire sniffing capture `<track>` and player subtitle files via `/api/subtitles/proxy` into the player's Subtitles menu |
| `[x]` | Subtitle search | keyless Stremio `opensubtitles-v3.strem.io` + OpenSubtitles, TheSubtitleDB, SubDL, Subsource, and custom addons; *(2.28)* `mixSubtitleResults` keeps custom addon first, interleaves providers round-robin, sorts AI last, and dedupes normalized names |
| `[x]` | Subtitle settings: size, position, colour, background, timing | *(2.28)* own cue renderer + live Settings → Player `"Subtitles show here"` preview + 300-entry per-episode `easyplay.subTiming` LRU memory |
| `[x]` | Subtitle auto-sync to the audio | energy correlation over the first minutes of the stream (needs ffmpeg on the server), "Sync to audio" in the player |
| `[x]` | Skip intro / recap / credits | at the credits the button becomes Next episode |
| `[x]` | Next episode at the end | |
| `[x]` | Speed 0.5×–2× | |
| `[x]` | Volume boost | WebAudio gain up to 300 % |
| `[x]` | Dialog boost (voice EQ) | 120 Hz highpass + 2.5 kHz lift |
| `[x]` | Zoom: Fit / Crop / Stretch | remembered per device |
| `[x]` | Debug overlay | size, fps, bitrate, buffer, dropped frames, codec and the hls.js bandwidth estimate |
| `[x]` | From the start | |
| `[x]` | Resume position | |
| `[x]` | Picture-in-picture (web) | `requestPictureInPicture` |
| `[x]` | Touch gestures | double-click zones, hold for 2×, swipe for brightness / volume *(with Settings toggle, default volume boost % & dialog boost defaults in 2.28)* |
| `[x]` | TV rules | hold Back 1.5 s → Home, seek accumulates and jumps once on release, OK presses Skip intro / Next episode |
| `[x]` | Live streams hide seek | |
| `[x]` | Chromecast + DLNA | |
| `[x]` | Cast between screens + remote + "Cast from X?" approval | offer/Play/Always allow/Decline, then the sender becomes a remote (play/pause/±10 s/stop); a WS test proves the relay |
| `[x]` | *(2.27)* Live TV auto-reconnect & HTTP offline reason | stream drop mid-play retries with `RETRY_WAIT` backoff (`Reconnecting… 1 of 5`); initial failure shows server status (`Channel is offline (HTTP 451)`) |
| `[x]` | *(2.27)* Site-only player fallback | failed playback before start releases and plays in the site's own page and stores `siteRules[host].nativePlayer = false` |
| `[x]` | *(2.27)* Plain movie video capture | `wholeMovie()` Range probe + response `Content-Length` >= 100 MB captures plain `.mp4`/`.mkv`/`.webm` movies into the player |

## P3 — Library, sources, downloads

| | Item | Notes |
|---|---|---|
| `[x]` | Sources **index** model: add index, list its sources, add/remove each | `IndexService` + Settings → Sources |
| `[x]` | Typed sources: `sites` / `playlist` / `deeplinks` / `events`, 18+ gate | adults hidden until the setting is on; *(2.26)* `events` (Sports events) auto-adds from the AnantPlay index once |
| `[x]` | Live sports (`Live now`, Sports tab, Sports channels, Unpng proxy) | *(2.26)* `EventsService` scores live + next-12h events with team badges and 30-min refresh, Sports channels put watched then viewer's country first, and `/api/proxy` unpacks PNG-TS images (`iTXt` + pixels) + rewrites `.m3u8` segments |
| `[x]` | Background refresh every 12 h + "Refresh sources" | at boot and per index |
| `[x]` | Add an index by link | index.json and the older sources.txt (`label|url`, `@deeplinks|url`) |
| `[x]` | Favorites | sites, channels and streams from hold-OK menus; titles go to My list (AnantPlay's split) |
| `[x]` | **My list** (saved titles) | title page button and a Home row |
| `[x]` | Title-level Continue watching | *(2.27–2.28)* one visual poster card per title across sites & episodes (`titleKey`, `continueTitle`, `episodeLabel`); finished series stay marked `done` so Title offers **Next · SxEy** via `nextEpisodeAfter`, alongside **Resume on host** and **Restart** |
| `[x]` | Hold-OK / long-press context menus | posters (My list), channels & recently watched IPTV cards (play/star), Home Continue/Favorites/My list/sites, catalog site chips, sports event cards, and Sources — right-click opens the same menu on PC everywhere |
| `[x]` | IPTV playlists M3U / Xtream / Stalker | language + country read from the playlist; *(2.27)* canonical merged categories (`Kids`, `Entertainment`, `News`, `Documentary`, `Lifestyle`) across live channels & Continue watching plus 48-card grid batching |
| `[x]` | Channel health check: hide offline, "Show offline", restore all | `health.ts`, working 1 week / failing 2 days; *(2.28)* records working on play (`POST /api/iptv/working`), **Working · N** filter pill, Favorites channel row, and in-player IPTV zapping strip |
| `[x]` | IPTV pins (saved filter as its own row) | playlist + category + language |
| `[x]` | IPTV category + language chips + My streams | single stream links become their own one-channel playlist |
| `[x]` | 12-hour playlist refresh | M3U playlists refresh at boot and every 12 h; Xtream/Stalker by hand (account limits) |
| `[x]` | EPG now/next | extra vs AnantPlay |
| `[x]` | HLS / DASH / file → MP4, ffmpeg remux | |
| `[x]` | Download queue with pause / resume | state survives while the server runs |
| `[x]` | 1–8 parallel connections | parts fetched in batches, written in order |
| `[x]` | `Title.2024.1080p.EasyPlay.mp4` naming + folder | a subfolder of downloads/ set in Settings, with traversal stripped |
| `[x]` | `.ts` → seekable MP4 conversion button | validated remux, keeps the .ts when it fails |
| `[x]` | Refuse live / DRM / silent streams | live and DRM by inspection, silence by ffprobe on the finished file (tested with real fixtures) |
| `[x]` | Play a finished download | `/api/downloads/:id/file` with Range |

## P4 — Catalog and title pages

| | Item | Notes |
|---|---|---|
| `[x]` | *(2.27)* AIOMetadata catalog, logos, age ratings, cast portraits | `AioService` backs catalog/search/meta with custom URL in Settings → Connection (empty = public instance), clearlogos, country certifications under every poster (`2026 ★ 7.4 U/A 16+`), and photo cast strip linking to person filmography |
| `[x]` | Cinemeta / Kitsu / TMDB-addon catalogs | keyless fallback when AIOMetadata is unreachable |
| `[x]` | Genres, country/language rows | *(2.27)* Home shows what is new in your country (`local`) and Popular uses `tmdb.trending` Week (`rank`) |
| `[x]` | Country first + language chips | language rows per country, shown as chips |
| `[x]` | Per-language New / Popular split | a language chip opens "Hindi · New" and "Hindi" rails |
| `[x]` | Platforms (Netflix, Prime… ) | 11 services plus Kids and Studios from the scraper; paginated up to 1,000 items |
| `[x]` | Studios · Kids rows | brand collections, house style |
| `[x]` | Brands | brand chips, their titles, and franchise chips (the scraper labels titles with group ids) |
| `[x]` | IMDb rating, year, runtime, genres | |
| `[x]` | Rotten Tomatoes + age rating | RT and Metascore from an OMDb key (Settings → Player); country age rating comes from AIOMetadata (`app_extras.certifications`), TMDB addon, or OMDb |
| `[x]` | Cast · director · writer · country · awards | merged from AIOMetadata (`app_extras.cast` with photos) + Cinemeta + TMDB addon |
| `[x]` | Trailer button | opens the title trailer on YouTube |
| `[x]` | Episode list | 50 at a time with Load more, reset per season |
| `[x]` | More grid for a row | More › on every rail opens `/list`, endless scroll up to 1,000 items with first-poster D-pad focus |
| `[x]` | More like this | *(2.27)* `RecsService` combines AIOMetadata `aiom.similar`, genre/score matching, lead actor's films, and country New rows on the title page and inside the player |
| `[x]` | Watch-on site chips + deeplinks | *(2.28)* sorted by custom Move order (`siteOrder`) → favorites → play count (`sitePlays`) → stability/4K → challenged last, with long-press **Move** & **Reset custom order** |

## P5 — Trackers

| | Item | Notes |
|---|---|---|
| `[x]` | Trakt (device code, 80 % = watched) | client id/secret needed |
| `[x]` | AniList / MyAnimeList | AniList via `/auth/anilist` (token from the fragment), MAL via a PKCE redirect (`/auth/mal`); tokens can still be pasted |
| `[x]` | PunchPlay | |
| `[x]` | Simkl | PIN flow + /sync/history, needs your own Simkl client id |
| `[x]` | In-app sign-in & disconnect for each tracker | Trakt code, Simkl PIN, AniList fragment page, MAL PKCE redirect, and PunchPlay — *(2.28)* Disconnect buttons for all five in Settings → Tracking |
| `[x]` | Marked watched toasts | the player says so at 80 % |

## P6 — UI / UX and settings

| | Item | Notes |
|---|---|---|
| `[x]` | *(2.27)* A message when the connection is gone | an offline banner says the server is unreachable, with a retry, after 2.5 s of a dropped socket (so a reconnect does not flash it); translated in all seven languages |
| `[x]` | TV-first visual language | ring + glow focus readable at 3 m, cards lift, snapping rails, quieter scrollbars, hero contrast |
| `[x]` | Screen transitions | fade and a small lift on every screen |
| `[x]` | Settings reorganized into AnantPlay's rows | Sources, Language, Country, Connection, Player, IPTV, Tracking, Downloads, Your data, Updates, About |
| `[x]` | Search: catalog + channels + sites, recent searches, voice | one box, as you type |
| `[x]` | Region / highest quality / auto subtitles | *(2.27)* language rows, quality ceiling, and Auto subtitles language dropdown (`Off` or auto-selected track/site/provider language) in Settings → Player |
| `[x]` | Your data: clear favorites, history, IPTV history, My list, searches & site data | *(2.28)* server-side + **Clear website data** (`DELETE /api/data/web`) clearing the shared Chromium profile directory |
| `[x]` | WARP: browser, streams, per-site bypass, log, DNS | the browser can go through WARP (global); a per-site rule makes that host's **streams** skip it (the ⇄ button in the browser, listed in Settings); log + DNS in Connection |
| `[x]` | Update check + self-install | checks and links everywhere; the installed desktop app downloads and installs from GitHub releases (electron-updater, `latest.yml`); unsigned builds skip signature verification — documented |
| `[x]` | i18n: ar · de · es · hi · in · pt (+ en) | everything the UI itself writes: labels, menus, buttons, headings, descriptions, long copy, all 37 screen toasts and the form placeholders (format examples like a proxy URL stay as-is). Server error text arrives as it is sent |
| `[x]` | Empty states, error states, retry affordances | every screen has an empty message; Home and the catalog offer Retry when the server or catalog is unreachable |

## P7 — Platforms

| | Item | Notes |
|---|---|---|
| `[x]` | Desktop (Electron, Win/macOS/Linux) | *(2.28)* dynamic `SITE_PARTITION` WARP proxy sync, persisted multi-monitor window bounds, desktop shortcuts (`F11`/`Alt+Enter`/`Alt+←`/`Ctrl+F`/mouse back), clean server/WARP exit, NSIS+portable/AppImage+deb/arm64+x64 DMG targets |
| `[x]` | Browser / LAN web client | *(2.27)* web Browse keeps round Home button (`.browse-home`), no rotate button |
| `[x]` | Samsung Tizen `.wgt` | `npm run build:tizen` → `EasyPlay.wgt` (and `--byo` → `EasyPlay-BYO.wgt` / `EasyPlay-Tizen.wgt`). Package name is `EasyPlayTV` (exact 10 alphanumeric chars required by Samsung Tizen), `required_version="5.0"`, tv profile, public-only internet/network/volume/display/tv.inputdevice privileges, MSE + `prelaunch.support` metadata, `$WEBAPIS/webapis/webapis.js`, and classic `file://` ES2017 IIFE bundle. `npm run verify:tv` checks every rule before shipping |
| `[x]` | LG webOS package | `npm run build:webos` → `easyplay-webos/`. `appinfo.json` declares `disableBackHistoryAPI`, `handlesRelaunch`, the four network/media permissions, 1080p/720p landscape, and names a `splash.png` that the build actually copies (ares-package refuses a manifest pointing at a missing file). Back on webOS 6+ arrives as a `backbutton` event, not a keyCode — the UI now listens for both |
| `[x]` | TV packages are verified, not just built | `npm run verify:tv` (also the last step of `npm run dist:all` and of the release's TV job): Tizen id rules, referenced files present, webOS manifest files present, Android leanback entry + banner at some density, and every package carrying the bundle `packages/ui/dist/index.html` loads |
| `[x]` | Android phone + Android TV app | one Capacitor APK with **both** launcher entries: `LAUNCHER` for a phone and `LEANBACK_LAUNCHER` for a TV, plus `touchscreen required=false` and a 320×180 `tv_banner` at four densities — without those the APK is filtered out of a TV and never appears on the TV home screen. The release workflow now builds it on a runner and fails unless `aapt2 dump badging` shows the leanback entry (before this, no release ever produced an APK). Debug-signed, so a store build needs a keystore |
| `[~]` | iOS / iPadOS | PWA installs from Safari today; the Capacitor project is in `packages/mobile/ios` and a `macos-14` CI job compiles it unsigned for the simulator — a distributable .ipa needs an Apple signing identity, which this repo does not hold |
| `[x]` | PWA (installable, offline shell) | manifest + service worker + phone layout |
| `[x]` | Repackaged installers + release workflow | Windows NSIS installer built here (134 MB, packaged app boots with `SMOKE OK` and carries the current bundle); AppImage (Linux) and `arm64` + `x64` DMG (`macos-14`) build on CI runners; checksums + a version guard in the workflow |

## Beyond AnantPlay — easyPLAY multiplatform upgrades

| | Feature | Notes |
|---|---|---|
| `[x]` | One LAN brain for TVs, phones & desktops | `packages/server` runs the Playwright engine, AIOMetadata cache, IPTV, Unpng proxy, downloads & trackers for Tizen, webOS, PWA, Android and Electron alike |
| `[x]` | Cross-device live sync + casting with approval & phone remote | WebSocket live updates (`continue`, `mylist`), screen-to-screen casting (`Cast from X?`) and play/pause/seek remote bar |
| `[x]` | Unpng PNG-TS + HLS `.m3u8` rewriting proxy | `/api/proxy` unpacks PNG `iTXt` and 8-bit filtered pixel streams (`video/mp2t` + Range) and rewrites playlist segments transparently |
| `[x]` | Zero-dependency QR code pairing & opt-in LAN Access PIN | Settings → Connection & Home footer generate inline ISO/IEC 18004 SVGs (`packages/core/src/qr.ts`); optional LAN PIN (localhost exempt, constant-time compare, WebSocket `?pin=` check) |
| `[x]` | TV / phone playback Wake Lock & Tizen screenSaver off | `navigator.wakeLock` + `webapis.appcommon.setScreenSaver` keep the screen awake while video is playing |
| `[x]` | Independent engine & segregated feeds | Dedicated `window.EasyPlay` bridge + segregated `mjyoke1111/EasyPlay-Feeds` repo |
| `[x]` | Streaming speed & live hot-swap WARP | Header-only proxy streaming timeouts, pooled `MutableDispatcher`, `TCP_NODELAY` + backpressure, same-host cookie forwarding + segment caching, multi-endpoint WARP + `:40001` HTTP CONNECT proxy, live settings hot-swap without restart |
| `[x]` | AnantPlay dark UI & player overlay parity | Exact `#0E0C13`/`#1A1721`/`#FF3B5C` palette, filled Material icon set (keeping easyPLAY logo), 6-tab rail + WARP shield toggle, seekbar-above-actions overlay, `340px` right drawer, top-docked subtitle panel, vertical swipe pill HUD |

## P8 — v3.12.1 AnantPlay 2.37–2.38 checklist (evidence-based)

Reference: upstream **AnantPlay 2.38** notes and source inspected locally (not committed). Only rows with an actual implementation + check are ticked; partial rows name the limitation.

| | Item | Evidence / limit |
|---|---|---|
| `[x]` | Continuous catalog paging (rails, grids, lists, brand, platform, anime, search) | `screens/catalog-paging.ts` raw cursor + bounded per-pass budget + repeat stop; `screens/catalog-feed.ts` state machine (stall, explicit retry, late seed, reset/unmount cancel) and `test/catalog-feed.test.ts` (24-row seed resumes at 24, terminal batch kept, stale reset discarded); `test/catalog-paging.test.ts`; server and standalone backends slice New/rated/search consistently (`server/test/catalog-paging-gaps.test.ts`, `ui/test/standalone-catalog-paging.test.ts`); `useInfiniteSentinel` uses the rail's own scroll container + throttled fallback + focus |
| `[x]` | Kids hub layout + child-safe filtering | `screens/kids.tsx`, `screens/kids-rail.tsx`, `screens/kids-channels.ts`; `isKidSafeTitle` blocked genres win over a safe rating and numeric-plus ratings (18+/16+/MA15+/R18+) are blocked (`core/test/catalog.test.ts`); channel scan covers all enabled playlists by group/name/EPG and continues after one failed playlist (`test/kids-channels.test.ts`) |
| `[~]` | Kids channel completeness | scans all playlists end-to-end without an item cap; a failed playlist marks the Channels row `+` with Retry instead of claiming a final count. `collectKidsChannels` reports `+` when any chunk failed, even if later playlists returned matches |
| `[x]` | Title "Watch on" chips with real counts, 10 then More | `screens/source-kinds.ts`, `test/source-kinds.test.ts`, `screens/title.tsx`; selected outline tracks the tapped card; ten cards then More adds ten in place per chip; cards counted excluding the More tile |
| `[~]` | Manual provider tap starts that exact provider | `manualChainOrder` builds one selected-first list used by web and desktop (`title.tsx`); a search-only site opens a search on that site by definition (no deep link exists). Playback landing on that site is not proven end-to-end — the proof checks the request/chain handed to the browser |
| `[x]` | Quality-first cache and 4K potential | `packages/server/src/engine/racer.ts` (`peekWarm` shared by `warmRace` and desktop), `packages/ui/src/standalone/racer.ts`; `server/test/racer.test.ts`, `ui/test/standalone-racer.test.ts` cover fresh-host declared `maxHeight`, delayed HD/UHD, caps, hung sources, cached SD vs reachable UHD, manual quality caps |
| `[x]` | Ambient glow + Light timing offset | timestamped sample history, signed `now + shift` selection (`player-dsp.ts`, `player.tsx`); `test/player-dsp.test.ts` covers negative/positive shift and reset. Positive shift advances only as far as buffered samples exist — video has no future frames, stated in the UI |
| `[~]` | Regional WARP route selector | `WARP default` plus Europe/Americas/Asia through user-configured HTTP(S)/SOCKS5 proxies (`warpRegion`/`warpRoutes`), validated before save, masked, hot-swapped, fail-closed (`server/test/warp-routes.test.ts`). No Cloudflare regional endpoints are invented; an unconfigured region is disabled. Only applies to the server dispatcher, not the desktop site browser or per-site exceptions |
| `[~]` | Earlier-round controls untouched by this pass | audio/subtitle tracks & persistence, pinch/zoom, site player modes, preloading, Continue, anime/film rows and X controls were review-checked against the existing suites: `v310-fixes.test.ts` asserts wiring (source-level) for Continue grid, site modes, pinch bridge and X-reels; `streaming-cast-fixes.test.ts` covers player state; `server.test.ts` covers subtitle/media routes. Behavior on actual TV/native hardware is not re-proven in this pass — no code in those paths was changed |
| `[x]` | Imported screenshots' compact rows/cards | hover.dev / bencho.dev notes recorded in `DESIGN.md`; rendered frames reviewed by independent frame-only critics (proof root: `shots-final/`, `critic-crops/`, `candidate-critic.md`; final `v3.12.1` re-check in `rc3/critic.md` is CLEAN) |
| `[~]` | Native Android compile of the new settle reschedule | source changed in `NativeSiteEngine.java`; compile is offloaded to GitHub Actions for the pushed commit — see `rc3/github-checks.md` evidence; local VM does not run Gradle |

## P9 — AnantPlay v2.39.0–2.39.1 parity (shipped in easyPLAY v3.16.0)

| | Feature | Implementation |
|---|---|---|
| `[x]` | Manual provider tap starts immediately (`manualFirst: true`) | `title.tsx` (`playManualProvider`), server `racer.ts`, standalone `racer.ts`, desktop `site-browser.cjs`, Android `NativeSiteEngine.java` race chosen host immediately (0ms wait/settle on win, host-matched cache lookup, 1.8s hedge fallback); preserves last tapped/focused episode on series |
| `[x]` | Daily `working.json` best-provider ranking + moved-favorite dedupe | `core/src/catalog.ts` (`parseSourceIndex` `workingUrl`, `parseWorkingSites` 7-day staleness guard, `siteWorkingStatus`, `mergeFavoriteSites`), server & standalone index/catalog services, `ui/src/screens/title-helpers.ts` (`rankEntries` ranks `working` > stem favorites > 4K-first catalog order) |
| `[x]` | MDBList batch poster ratings & clickable IMDb/RT badges | `core/src/format.ts` (`parseMdbBatchResponse`, `rtUrl`/`imdbUrl`), server & standalone `POST /api/mdblist/batch` (7-day cache + 1h backoff), `ui/src/mdblist-batch.ts` (120ms/200-ID coalescing, zero calls when unconfigured), `PosterCard`, clickable IMDb & RT title links |
| `[x]` | Custom Menu Tabs & Start Tab | `core/src/debrid.ts` (`CANONICAL_NAV_TABS`, `normalizeNavTabs`, `normalizeStartTab`), server & standalone settings/home, `AppChrome.tsx`, `App.tsx` (start route + Back-to-start-tab), `settings.tsx` / `settings-sections.tsx` |
| `[x]` | M3U links work in Sources ("Add index") | server `routes/sources.ts` & standalone `catalog.ts` detect `.m3u`/`.m3u8` URLs or `#EXTM3U` content and auto-add as IPTV playlists (`{ kind: 'playlist', alreadyAdded, playlist }`) |
| `[x]` | Zero layout shift, focus retention, title meta retry, TV mouse cursor auto-hide, marquee & keyboard-safe rail | `rail.tsx` (reserved skeletons before `near`), `title.tsx` (single 1.2s meta retry + initial Play focus), `browse.tsx` (auto-hide virtual cursor on real mouse move, 800ms/2800ms episode schedule, calm native overlay panel, stem-deduped `Next source`), `styles/cards.css` / `layout.css` / `title.css` (legacy TV CSS safe) |
| `[x]` | Boot-time IPTV pre-index, early-season `animeNew` backfill & daily ARM retry | `server/src/main.ts` (`iptv.indexPlaylist` at boot), server & standalone `animeNew` `<20` Kitsu airing backfill, ARM `&again=<day>` retry |
| `[x]` | Faster 4K → 1080p → gradual playback startup | Server & standalone tighter settle windows (`1.8s / 1.6s`, `1.8s / 1.5s`), 4 healthy 4K/1440p opening slots, `>=8 GB` race concurrency `5`, desktop pool `4`, `hls.nextLoadLevel = bestIdx` (60 Mbps estimate, Auto ABR active), ExoPlayer `200ms/800ms` & `1.5s` ABR increase, AVPlayer `2.0s` initial forward buffer; ambient glow remains off by default |
| `[-]` | Bi-weekly Donate popup | **Intentionally omitted** from easyPLAY |
