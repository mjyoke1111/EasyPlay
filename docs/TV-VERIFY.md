# Smart TV Hardware Verification Checklist

Use this checklist after installing **easyPLAY** on real Samsung Tizen, LG webOS, or Android TV / Fire TV hardware. For automated CI verification inside real **Tizen 10.0**, **LG webOS 2.28.0**, and **Android TV 14** KVM emulators, see [docs/TESTING.md](TESTING.md).

## 0. What you need

- **Standalone mode:** No PC required — bring any direct HTTP Stremio/Nuvio addon, AIOMetadata manifest, or M3U/Xtream/Stalker IPTV playlist (or a 1-URL JSON bundle).
- **Optional LAN companion server:** A PC or Docker host running easyPLAY (`npm run desktop`, `npm run server`, or `docker compose up -d`) on the same Wi-Fi for browser-based sites, sandboxed Nuvio JS plugins, Debrid `infoHash` resolution, downloads, and cross-device sync.
- **Samsung Tizen:** Apps2Samsung (recommended — no Tizen Studio required) or Tizen Studio + Certificate Manager (free Samsung account), TV in Developer Mode (`Apps → Settings → enter 12345`).
- **LG webOS:** webOS SDK CLI (`npm i -g @webos-tools/cli`), Developer Mode app enabled on the TV.

## 1. Install

| Platform | Package | Install command |
|---|---|---|
| Samsung (Tizen 5.0+) | `EasyPlay.wgt` | sign in Tizen Studio → `tizen install -n EasyPlay.wgt -t <device>` |
| Samsung BYO (Tizen 5.0+) | `EasyPlay-BYO.wgt` / `EasyPlay-Tizen.wgt` | sideload via Apps2Samsung or sign in Tizen Studio → `tizen install -n EasyPlay-BYO.wgt -t <device>` |
| LG (webOS 4+) | `easyplay-webos/` | `ares-package easyplay-webos`, then `ares-install app.easyplay.tv_*.ipk` and `ares-launch app.easyplay.tv` |

**Verify:** the app tile appears in the TV's app bar and opens to the Home rail.

## 2. Server pairing

1. Settings → Connection → enter `http://<pc-ip>:8085` → Connect (the IP is printed on the server banner / shown on the PC Home screen).
2. **Verify:** the status dot in the app rail turns green; Home fills with hero + rows.

## 3. Catalog (Netflix-style)

1. Home: hero carousel rotates; Movies / TV Shows / Anime rails fill with posters.
2. Movies tab: genre chips switch lists; scroll to the bottom — the grid keeps loading (endless scroll).
3. Streaming-services tiles (Netflix, Prime Video, Disney+…): each opens a brand-chip screen with posters.
4. **Verify:** posters render sharp; ratings show; no blank grid.

## 4. Playback & Multi-Source Switching

1. Movies / TV Shows → any title → **Play** (or pick a specific stream in the live Stream Picker).
2. Standalone addons play directly on the TV; when paired with a LAN easyPLAY server, parallel addon/Debrid/browser racing hands the best stream straight to the TV's player.
3. **Verify:** playback starts cleanly; the 10-foot cinema player displays transport controls, seek bar, quality/HDR badges, audio & subtitle menus, Sleep Timer, and smooth seeking.
4. Self-healing failover: if one mirror fails or stalls, easyPLAY switches automatically or lets you pick the next source chip.

## 5. D-pad (TV remote) checks

1. Arrows move the highlight in the app; OK activates; Back returns home.
2. Remote media keys: Play/Pause/FF/RW work inside the player.
3. **Verify:** every screen is reachable without the mouse.

## 6. IPTV

1. Live TV → add an M3U / Xtream playlist → groups sidebar + channels grid.
2. **Verify:** channels play (HLS via hls.js, MPEG-TS via mpegts.js); EPG now/next shows when the playlist has XMLTV.

## 7. Downloads, cast, subtitles, tracking

1. Downloads: player ⓘ → Download; progress in Downloads screen (HLS → MP4 when ffmpeg is on the PC).
2. Cast: player cast button → Chromecast/DLNA devices discovered on the LAN.
3. Subtitles: player CC → OpenSubtitles search (needs the API key in Settings).
4. Tracking: Settings → Tracking →
   - **PunchPlay**: Connect (a code at punchplay.tv/link — no keys); start/pause/stop sync automatically, 80 % = watched.
   - **Trakt**: paste your app's client id + secret, connect with the code at trakt.tv/activate; scrobbles at 80 %.
   - **AniList / MyAnimeList**: paste an access token (AniList implicit grant; MAL from your own registered app); anime episodes sync at 80 %.

## Known per-model caveats

- Older panels (webOS 3 / Tizen 3): the UI targets Chromium 53+ (webOS 4+) and Chromium 63+ (Tizen 5.0+); older engines may degrade some CSS.
- HEVC / Dolby Vision streams depend on the TV panel's hardware decoders — enable **Avoid Dolby Vision (HDR10 / SDR fallback)** in **Settings → Player** if a display shows color tinting.
- Browser-based web scraping and sandboxed Nuvio JS scrapers run on the paired LAN server (or on-device Android); Smart TVs stay fast and featherweight (`< 900 KB` cold-boot JS).
