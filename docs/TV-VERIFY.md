# TV install verification checklist

Use this after flashing/installing on real hardware. It walks through every
Easy Play feature the way AnantPlay behaves, so nothing is assumed.

## 0. What you need

- The PC running Easy Play (`npm run desktop` or `npm run server`) — same Wi-Fi as the TV.
- Samsung: Tizen Studio + Certificate Manager (free Samsung account), TV in Developer Mode (`Apps → Settings → enter 12345`).
- LG: webOS SDK CLI (`npm i -g @webos-tools/cli`), Developer Mode app enabled on the TV.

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

## 4. Playback (AnantPlay flow)

1. Movies → any title → **Watch on <site>**.
2. The site browser opens on the PC; the engine starts the page's player, picks a server, and the stream hands itself to the TV's player.
3. **Verify:** playback starts by itself on the TV; the player shows the AnantPlay layout (round transport, red seek, HD badge); quality/CC menus work; seeking works.
4. Alternative sites: if one site fails (down/geo-blocked), the next chip plays.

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

- Older panels (webOS 3 / Tizen 3): the UI targets modern Chromium; some CSS may degrade.
- HEVC-only streams won't play in TV browsers (same as AnantPlay's web fallbacks) — use download or cast.
- Site extraction always runs on the PC; TVs never scrape directly (identical to AnantPlay's architecture).
