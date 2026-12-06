# Notices and attribution

Easy Play is an original implementation of a "browser + player" media app. Its
architecture is inspired by [AnantPlay](https://github.com/AnantPlay/android)
(MIT), which demonstrated the source catalog model, IPTV support and the
"ships with no sources" philosophy. Easy Play shares no code with AnantPlay.

Easy Play ships with **no content, no sources and no accounts**. Users bring
their own sites and playlists. Respect the law and the terms of the sites you
open.

## Third-party libraries

| Library | License | Used for |
|---|---|---|
| hls.js | Apache-2.0 | HLS playback (MSE transmuxing) |
| dashjs | BSD-3-Clause | DASH playback |
| mpegts.js | Apache-2.0 | MPEG-TS (IPTV) playback via MSE |
| React / React DOM | MIT | UI |
| Vite | MIT | Build tooling |
| Express | MIT | Server API |
| ws | MIT | WebSocket events |
| undici | MIT | HTTP client + proxy dispatchers |
| pino | MIT | Logging |
| castv2-client | MIT | Chromecast casting |
| Electron | MIT | Desktop shell |

Subtitle search uses the OpenSubtitles REST API when the user configures
their own free API key.
