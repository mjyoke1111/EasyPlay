# Notices and Attribution

**easyPLAY** is an independent, original implementation of a multiplatform cinema media player and self-hosted addon server. Its early source-catalog model and "ships with no sources" philosophy were inspired by [AnantPlay](https://github.com/AnantPlay/android) (MIT). **easyPLAY** shares no code with AnantPlay.

**easyPLAY** ships with **no media content, no bundled scrapers, no hardcoded API keys, and no accounts**. Users bring their own addons, playlists, Debrid accounts, and sites. Respect applicable laws and each source's terms of service.

## Third-Party Libraries

| Library | License | Used for |
| :--- | :--- | :--- |
| hls.js | Apache-2.0 | HLS playback (MSE transmuxing) |
| dashjs | BSD-3-Clause | DASH playback |
| mpegts.js | Apache-2.0 | MPEG-TS (IPTV) playback via MSE |
| React / React DOM | MIT | UI |
| Vite | MIT | Build tooling |
| Express | MIT | Server API |
| ws | MIT | WebSocket events |
| undici | MIT | HTTP/2 client + proxy dispatchers |
| pino | MIT | Structured logging |
| castv2-client | MIT | Chromecast casting |
| Electron | MIT | Desktop shell |
| Capacitor | MIT | Android & iOS native bridges |
| AndroidX Media3 | Apache-2.0 | Native Android ExoPlayer backend |
| napi-rs / flate2 | MIT / Apache-2.0 | Optional 32-op Rust N-API Hyper-Engine |

Subtitle search uses the OpenSubtitles REST API when the user configures their own free API key.

## Showcase Demo Film Attribution (CC-BY 3.0)

Showcase clips appearing in **easyPLAY**'s voiced multiplatform demo videos use open movies generously published by the **Blender Foundation** under the [Creative Commons Attribution 3.0 Unported (CC-BY 3.0)](https://creativecommons.org/licenses/by/3.0/) license:

- ***Tears of Steel*** — (CC) Blender Foundation | [mango.blender.org](https://mango.blender.org)
- ***Sintel*** — © copyright Blender Foundation | [durian.blender.org](https://durian.blender.org)
- ***Big Buck Bunny*** — © 2008, Blender Foundation / [www.bigbuckbunny.org](https://www.bigbuckbunny.org)
- ***Elephants Dream*** — © 2006, Blender Foundation / Netherlands Media Art Institute / [www.elephantsdream.org](https://www.elephantsdream.org)
