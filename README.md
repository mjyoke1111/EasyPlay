![easyPLAY — One cinema-grade player for every screen](docs/assets/brand/banner.png?v=3.12.1-2)

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/brand/logo-lockup-dark.svg?v=3.12.1-2">
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/brand/logo-lockup-light.svg?v=3.12.1-2">
    <img src="docs/assets/brand/logo-lockup-dark.svg?v=3.12.1-2" alt="easyPLAY" width="260" height="47">
  </picture>
</p>

<p align="center">
  <a href="#quick-start"><img src="docs/assets/brand/btn-quickstart.svg" alt="Quickstart"></a>
  <a href="https://mjyoke1111.github.io/EasyPlay/#demos"><img src="docs/assets/brand/btn-demos.svg" alt="Video Demos"></a>
  <a href="docs/ARCHITECTURE.md"><img src="docs/assets/brand/btn-architecture.svg" alt="Architecture"></a>
  <a href="https://github.com/mjyoke1111/EasyPlay/releases/latest"><img src="docs/assets/brand/btn-releases.svg" alt="Releases"></a>
  <a href="SECURITY.md"><img src="docs/assets/brand/btn-security.svg" alt="Security"></a>
</p>

<p align="center">
  <strong>One cinema-grade open-source media player for every screen.</strong><br>
  Bring your own addons, Debrid cloud, IPTV playlists, and local media.
</p>

<p align="center">
  <a href="https://github.com/mjyoke1111/EasyPlay/releases/latest"><img src="docs/badge-release.svg" alt="Release v3.12.1"></a>
  <a href="LICENSE"><img src="docs/badge-license.svg" alt="License: MIT"></a>
</p>

<p align="center">
  <a href="https://github.com/mjyoke1111/EasyPlay/releases"><img src="https://badge-service.mjyoke1111.workers.dev/mjyoke1111/EasyPlay.svg" alt="Total downloads"></a>
  <a href="https://github.com/mjyoke1111/EasyPlay/stargazers"><img src="https://badge-service.mjyoke1111.workers.dev/mjyoke1111/EasyPlay.svg?metric=stars&label=STARS&accent=%23FBBF24" alt="GitHub stars"></a>
  <a href="https://github.com/mjyoke1111/EasyPlay/forks"><img src="docs/badge-forks.svg" alt="GitHub forks"></a>
  <a href="https://github.com/mjyoke1111/EasyPlay/graphs/contributors"><img src="docs/badge-contributors.svg" alt="Contributors"></a>
</p>

<p align="center">
  <strong>Windows · macOS (arm64 + x64) · Linux (x64 + arm64) · Samsung Tizen · LG webOS · Android · Android TV · Fire TV · iOS · iPadOS · Web / PWA</strong>
</p>

## Overview

easyPLAY is a free, MIT-licensed media player for desktop, mobile, Smart TV, and the web. It works with sources you configure yourself: Stremio and Nuvio addons, Debrid accounts, IPTV playlists, and local folders. No accounts, no telemetry, no bundled content.

- **Playback:** Watch movies, shows, and live TV with subtitles, audio options, quality controls, casting, picture-in-picture, and a sleep timer.
- **Sources:** Stremio and Nuvio addons, Debrid accounts, IPTV playlists, and local media folders.
- **Profiles and library:** 8 household profiles, Kids Mode, a rating-filtered Kids & Family hub, watchlists, resume history, and Trakt/Simkl sync.
- **Every screen:** Native apps for Windows, macOS, Linux, Android, Android TV, Fire TV, iOS, iPadOS, Samsung Tizen, LG webOS, and the web.
- **Next episode:** An Up next card with episode details, Play next episode / Not now actions, and optional automatic playback.
- **Watch Party:** Shared queue, polls, chat, reactions, and invite flow across platforms.
- **Self-hosting:** Standalone server, Docker images, LAN pairing with a PIN, account-free QR/LAN sync, and an optional Stremio/Nuvio addon host.

## Architecture

<p align="center">
  <a href="docs/ARCHITECTURE.md"><img src="docs/assets/brand/poster.png?v=3.12.1-2" alt="easyPLAY v3.12.1 architecture overview" width="100%"></a>
</p>

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the monorepo layout, platform packages, and native modules.

## Direct Downloads (`v3.12.1`)

Installers, mobile and TV packages, self-hosted server images, and checksums are attached to every release. The [latest release](https://github.com/mjyoke1111/EasyPlay/releases/latest) is the canonical download page; this source tree is at `v3.12.1`, whose release assets appear there once published.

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
