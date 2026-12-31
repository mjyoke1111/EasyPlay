# easyPLAY

A free, open-source, multiplatform media player for Windows, macOS, Linux, Samsung Tizen, LG webOS, Android, Android TV, Fire TV, iOS, iPadOS, and the web.

easyPLAY works with sources you configure yourself: Stremio and Nuvio addons, Debrid accounts, IPTV playlists, and local media. No accounts, no telemetry, no bundled content.

## Direct Downloads (`v3.10.0`)

All installers, mobile and TV packages, self-hosted server images, and checksums are attached to the [v3.10.0 release](https://github.com/mjyoke1111/EasyPlay/releases/tag/v3.10.0). The [latest release](https://github.com/mjyoke1111/EasyPlay/releases/latest) is the canonical download page.

## Features

- **Playback:** HLS, DASH, MP4, and MPEG-TS playback with quality selection, subtitles, audio tracks, Dolby Vision fallback, PiP, Chromecast, DLNA, and AirPlay.
- **Sources:** Stremio and Nuvio addons, sandboxed Nuvio JS plugins, Real-Debrid, TorBox, AllDebrid, Premiumize, M3U, Xtream, Stalker IPTV, XMLTV EPG, and local folders.
- **Library and profiles:** 8 household profiles, Kids Mode, a dedicated Kids & Family hub with rating-based filtering, watchlists, resume history, and Trakt/Simkl sync.
- **TV and mobile:** Native Android and iOS playback, D-pad and remote navigation, Smart TV builds, and installable PWA support.
- **End-of-episode flow:** Up next card with episode details, manual play-next and not-now actions, and an optional autoplay-next setting.
- **Watch Party:** Shared queue, polls, chat, reactions, and invite flow across platforms.
- **Self-hosting:** Standalone server, Docker images, LAN pairing with a PIN, account-free QR/LAN sync, and a `/stremio/*` addon host.
- **Performance:** Optional Rust N-API acceleration for large IPTV/EPG catalogs, search, ad-blocking, parsing, and stream handling, with a pure-JavaScript fallback.

## Quick Start

Desktop:

```bash
npm install
npm run build
npm run desktop
```

Server:

```bash
npm run build && npm run server
```

Docker:

```bash
docker compose up -d
```

The server listens on `http://localhost:8085`. Open that URL on the same device, or on the LAN address shown by the app.

## Documentation

- [Self-hosting and Docker](docs/SELF-HOSTING.md)
- [Addons, Debrid, Nuvio plugins, and IPTV](docs/ADDONS-AND-DEBRID.md)
- [Smart TV builds](docs/BUILD-TV.md)
- [Android, iOS, and TV](docs/MOBILE.md)
- [Server API and environment variables](docs/API.md)
- [Architecture](docs/ARCHITECTURE.md)
- [Packaging and release builds](docs/PACKAGING.md)
- [Testing and verification](docs/TESTING.md)
- [Changelog](CHANGELOG.md)
- [Support](SUPPORT.md)

## Development

```bash
npm test
npm run typecheck
```

Read [CONTRIBUTING.md](CONTRIBUTING.md) and [AGENTS.md](AGENTS.md) before opening a pull request. Report security issues through [SECURITY.md](SECURITY.md).

## Privacy

Settings, sources, playlists, playback history, downloads, and the browser profile stay on your device or server. easyPLAY has no accounts, analytics, or telemetry. LAN deployments can be protected with a PIN in **Settings → Connection**.

## License

MIT. See [LICENSE](LICENSE) and [NOTICE.md](NOTICE.md).
