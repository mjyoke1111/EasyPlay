<p align="center">
  <img src="docs/assets/brand/banner.png" alt="Easy Play — Universal Cinema Media Player" width="100%">
</p>

<!-- vet-brand-kit:start -->
<p align="center">
  <img src="docs/assets/brand/logo.svg" alt="Easy Play logo" width="68" height="68">
</p>

<p align="center">
  <a href="#quick-start-desktop"><img src="docs/assets/brand/btn-quickstart.svg" alt="Quickstart"></a>
  <a href="#multi-platform-architecture"><img src="docs/assets/brand/btn-architecture.svg" alt="Architecture"></a>
  <a href="https://github.com/mjyoke1111/EasyPlay/releases"><img src="docs/assets/brand/btn-releases.svg" alt="Releases"></a>
  <a href="SECURITY.md"><img src="docs/assets/brand/btn-security.svg" alt="Security"></a>
</p>
<!-- vet-brand-kit:end -->

# ▶ Easy Play

**One cinema-grade open-source media player for every screen — and a self-hosted Stremio / Nuvio addon engine.** Runs natively across **Windows, macOS (`arm64` + `x64`), Linux, Samsung TV (Tizen 5–8), LG TV (webOS 4–24), Android Phone / Android TV / Fire TV, iOS / iPadOS, Web / PWA, Stremio, and Nuvio**.

<p>
  <a href="https://github.com/mjyoke1111/EasyPlay/releases/latest">
    <img src="https://img.shields.io/badge/Release-v2.6.0-FF2E5B?style=for-the-badge" alt="Release v2.6.0" />
  </a>
  <a href="LICENSE">
    <img src="https://img.shields.io/badge/License-MIT-8B5CF6?style=for-the-badge" alt="MIT License" />
  </a>
  <a href="http://127.0.0.1:8085/stremio/configure">
    <img src="https://img.shields.io/badge/Addon-Stremio%20%26%20Nuvio-38BDF8?style=for-the-badge&logo=stremio&logoColor=white" alt="Stremio & Nuvio Addon" />
  </a>
  <a href="docs/SELF-HOSTING.md">
    <img src="https://img.shields.io/badge/Self--Host-Docker%20%C2%B7%20VPS%20%C2%B7%20LAN-10B981?style=for-the-badge&logo=docker&logoColor=white" alt="Self-host" />
  </a>
  <a href="https://github.com/mjyoke1111/EasyPlay-Tizen">
    <img src="https://img.shields.io/badge/Samsung%20TV-Apps2Samsung%20BYO-1428A0?style=for-the-badge" alt="EasyPlay Tizen" />
  </a>
</p>

Easy Play turns **your own** streaming web sources, **Stremio / Nuvio HTTP addons**, **AIOMetadata** catalogs, and **M3U / Xtream / Stalker IPTV** playlists into a fast, ad-free cinema experience across every device you own. It features parallel smart source racing with a **pre-play Multi-Source Picker**, self-healing mirror failover, **built-in Sleep Timer**, **Auto-Skip Intro/Recap**, **instant subtitle timing sync** backed by **14× faster native Rust audio auto-sync** and **3.2× faster PNG-TS unpacking**, **6 cinema themes × 6 accents**, live sports & EPG hubs, offline downloads, Chromecast/DLNA/AirPlay casting, and account-free QR/LAN cross-device sync.

> **Bring Your Own Sources (BYOS).** Easy Play ships with **zero media content, zero bundled scrapers, zero accounts, and zero telemetry**. You configure your own addons, playlists, and media sources. Respect applicable laws and each source's terms of service.

---

## Why Easy Play? (2026 Comparison)

Most media players force you to choose between platform reach, TV remote polish, live IPTV/EPG, or ad-blocked web extraction. Easy Play unifies all of them into one open-source codebase:

| Capability | **Easy Play v2.6** | **AnantPlay** | **CloudStream 3** | **Nuvio** | **Stremio** |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **Android Phone & Android TV / Fire TV** | ✅ Native APK + WebView engine | ✅ Native APK | ✅ Native APK | ✅ Native APK | ✅ Official app |
| **iOS & iPadOS** | ✅ Capacitor + PWA + AirPlay | ❌ | ❌ | ⚠️ Sideload / TestFlight | ⚠️ Store volatile / IPA |
| **Windows, macOS (`arm64`+`x64`) & Linux** | ✅ Native Electron + Rust N-API | ⚠️ Win/Mac Android runner only | ❌ Emulator / unofficial | ⚠️ Alpha desktop | ✅ Native desktop |
| **Samsung Tizen (5–8) & LG webOS (4–24)** | ✅ Classic `file://` standalone + LAN relay | ❌ | ❌ | ⚠️ Sideload only | ✅ Store (no local P2P) |
| **Web / Installable PWA** | ✅ Full player + PWA | ❌ | ❌ | ❌ Config portal only | ✅ Needs Service for P2P |
| **Pre-Play Multi-Source Picker + Auto-Race** | ✅ Parallel race + quality filters + sticky source | ⚠️ Single-site | ✅ Manual priority | ✅ Addon cards | ✅ Addon list |
| **Self-Healing Mid-Stream Mirror Failover** | ✅ Automatic timestamp-preserving failover | ❌ | ❌ | ❌ | ❌ |
| **Built-In Player Sleep Timer** | ✅ 15/30/45/60/90m + end-of-episode + HUD | ❌ | ❌ *(open request)* | ❌ | ❌ |
| **Auto-Skip Intro / Recap + Quick Sub Sync** | ✅ Auto-skip toggle + `-0.5s/+0.5s` + 14× Rust audio sync | ⚠️ Manual skip | ✅ IntroDB / AniSkip | ✅ IntroDB | ⚠️ Addon-dependent |
| **Ad-Blocked Site-to-Player Engine** | ✅ Desktop, Android & LAN Server relay for TVs | ✅ ExoPlayer | ❌ | ❌ | ❌ |
| **First-Class IPTV (M3U/Xtream/Stalker) + EPG** | ✅ Built-in EPG, health check, zapper, sports hub | ✅ Built-in | ⚠️ Basic | ⚠️ Addon/fork | ⚠️ Addon-only |
| **Stremio & Nuvio Addon Support** | ✅ Both **Client** (standalone TV/mobile) & **Host** (`/stremio/*`) | ❌ | ❌ | ✅ Client | ✅ Native ecosystem |
| **Zero Mandatory Account + LAN / QR Sync** | ✅ Account-free `/api/sync` + 6-digit QR Quick-Pair | ❌ No sync | ❌ No cloud sync | ✅ Trakt / Simkl | ❌ Mandatory account |

---

## Multi-Platform Architecture

One clean open-source MIT monorepo (**`mjyoke1111/EasyPlay`**) builds every desktop, mobile, server, and Smart TV artifact via [.github/workflows/release.yml](.github/workflows/release.yml) and `Dockerfile`. Public Samsung TV store distribution uses a strict **BYO** build (`VITE_BYO_SOURCES=1`) mirrored to **`mjyoke1111/EasyPlay-Tizen`** for **`Apps2Samsung/tizen-community-packages`**.

```mermaid
flowchart TB
  repo["mjyoke1111/EasyPlay (Public MIT App Monorepo)"]
  userSources["User-Configured Sources (Stremio/Nuvio Addons · AIOMetadata · IPTV M3U/Xtream/Stalker · Web Sources)"]

  subgraph pipelines ["Build & Release Pipelines"]
    ghRel["GitHub Actions release.yml (v* tags · Win / macOS arm64+x64 / Linux / Android / iOS / TV)"]
    dockerBuild["Dockerfile & docker-compose.yml (Self-Host)"]
  end

  subgraph hosts ["Desktop & Self-Hosted Server Hosts"]
    deskWin["Windows Desktop (.exe NSIS + Portable · Rust N-API · Tray · Site Browser)"]
    deskMac["macOS Desktop (.dmg arm64 + x64 · Rust N-API · Tray · Site Browser)"]
    deskLinux["Linux Desktop (.AppImage + .deb · Rust N-API · Tray · Site Browser)"]
    srvHost["Self-Hosted Server / Docker (mDNS · 6-digit /pair · /api/sync · /stremio/* · tunnel)"]
  end

  subgraph clients ["Mobile, Living-Room TVs & Addon Clients"]
    android["Android Phone, Android TV & Fire TV (EasyPlay.apk · NativeSiteEngine + StremioHost)"]
    ios["iOS & iPadOS (Capacitor Xcode · NWBrowser Bonjour + AVAudioSession)"]
    webos["LG TV webOS 4-24 (easyplay-webos / .ipk · Classic file:// ES2017 IIFE)"]
    tizenStd["Samsung TV Tizen 5.0-8.0 (EasyPlay.wgt · Direct Sideload)"]
    tizenByo["Samsung TV Clean BYO (EasyPlay-BYO.wgt · Strict BYO Build)"]
    webClients["Web / PWA + External Stremio & Nuvio Clients"]
  end

  subgraph pubCatalog ["Public Samsung TV Catalog (Apps2Samsung)"]
    pubRepo["mjyoke1111/EasyPlay-Tizen (EasyPlay-Tizen.wgt)"]
    a2s["Apps2Samsung/tizen-community-packages"]
  end

  repo --> ghRel
  repo --> dockerBuild

  ghRel --> deskWin
  ghRel --> deskMac
  ghRel --> deskLinux
  ghRel --> android
  ghRel --> ios
  ghRel --> webos
  ghRel --> tizenStd
  ghRel --> tizenByo

  dockerBuild --> srvHost

  tizenByo -->|"Mirror as EasyPlay-Tizen.wgt"| pubRepo
  pubRepo -->|"Catalog manifest"| a2s

  userSources -.->|"Direct HTTP / M3U / Addon API"| srvHost
  userSources -.->|"Standalone direct HTTP"| android
  userSources -.->|"Standalone direct HTTP"| webos
  userSources -.->|"Standalone direct HTTP"| tizenByo
  srvHost -.->|"LAN HTTP/WS + /pair + /stremio/*"| webClients
  srvHost -.->|"Optional LAN site engine + /pair"| webos
  srvHost -.->|"Optional LAN site engine + /pair"| tizenStd
  android -.->|"On-device LAN StremioHost"| webClients
```

### Platform Release Matrix

| Platform | Artifact / Package | Runtime Mode | Install / Connect |
| :--- | :--- | :--- | :--- |
| **Windows** | `.exe` (NSIS installer & Portable) | Electron shell (in-process server + native Rust N-API `win32-x64` accelerator, System Tray, site browser) | [Releases](https://github.com/mjyoke1111/EasyPlay/releases) · [docs/PACKAGING.md](docs/PACKAGING.md) |
| **macOS** | `.dmg` (`arm64` Apple Silicon + `x64` Intel) | Electron shell (in-process server + native Rust N-API `darwin-arm64`/`x64` accelerators, System Tray, site browser) | [Releases](https://github.com/mjyoke1111/EasyPlay/releases) · [docs/PACKAGING.md](docs/PACKAGING.md) |
| **Linux** | `.AppImage` & `.deb` | Electron shell (in-process server + native Rust N-API `linux-x64` accelerator, System Tray, site browser) | [Releases](https://github.com/mjyoke1111/EasyPlay/releases) · [docs/PACKAGING.md](docs/PACKAGING.md) |
| **Self-Hosted Server / Docker** | `Dockerfile` & `docker-compose.yml` | Node + Playwright Chromium, optional Rust N-API accelerator (`npm run build:native`), mDNS, 6-digit `/pair`, `/api/sync/*`, `/stremio/*` | `docker compose up -d` or `npm run server` + `npm run tunnel` · [docs/SELF-HOSTING.md](docs/SELF-HOSTING.md) |
| **Android Phone, TV & Fire TV** | `EasyPlay.apk` *(universal Leanback + phone)* | Capacitor app with standalone Stremio/Nuvio/AIOMetadata + on-device `NativeSiteEngine`, `LocalProxyServer`, `NsdManager` & LAN `StremioHost` | Sideload APK · [docs/MOBILE.md](docs/MOBILE.md) |
| **iOS & iPadOS** | `EasyPlay-ios-simulator.zip` / Xcode build | Capacitor app with standalone mode, `NWBrowser` Bonjour LAN discovery & `AVAudioSession` playback | Build/sign in Xcode · [docs/MOBILE.md](docs/MOBILE.md) |
| **LG TV (webOS 4–24)** | `easyplay-webos.zip` / `.ipk` | Classic `file://` ES2017 IIFE (lazy-loaded engines); standalone Stremio/Nuvio HTTP addons, AIOMetadata, IPTV & 6-digit `/pair` | `npm run build:webos` → `ares-install easyplay-webos` · [docs/BUILD-TV.md](docs/BUILD-TV.md) |
| **Samsung TV (Tizen 5.0–8.0)** | `EasyPlay.wgt` | Classic `file://` ES2017 IIFE; standalone Stremio/Nuvio HTTP addons, AIOMetadata, IPTV & optional LAN server pairing | `npm run build:tizen` → sign & sideload · [docs/BUILD-TV.md](docs/BUILD-TV.md) |
| **Samsung TV (Apps2Samsung BYO)** | `EasyPlay-BYO.wgt` → **`EasyPlay-Tizen.wgt`** on [`mjyoke1111/EasyPlay-Tizen`](https://github.com/mjyoke1111/EasyPlay-Tizen) | Strict BYO `file://` IIFE (`VITE_BYO_SOURCES=1`, zero preset sources) for [`Apps2Samsung/tizen-community-packages`](https://github.com/Apps2Samsung/tizen-community-packages) | `node scripts/build-tizen.mjs --byo` · [docs/BUILD-TV.md](docs/BUILD-TV.md) |
| **Web / PWA / Stremio & Nuvio** | `packages/ui/dist` + `/stremio/manifest.json` | Browser PWA or external Stremio & Nuvio addon client (LAN or HTTPS tunnel) | Open `http://<host>:8085` or `/stremio/configure` · [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) |

> **Contributors & AI agents:** Read [AGENTS.md](AGENTS.md) and [CONTRIBUTING.md](CONTRIBUTING.md) for the monorepo topology, multiplatform invariants, and verification playbook.

---

## Use Easy Play inside Stremio & Nuvio

### Option 1 — Self-Hosted Stremio & Nuvio Addon *(Runs on Your Own Device — Zero Shared API)*
Every user runs Easy Play on their **own** PC (Desktop app / `npm run server`), Docker host, or personal VPS — nothing hits a shared maintainer server:

- **Configure & 1-click install page:** `http://127.0.0.1:8085/stremio/configure` *(or your own host URL)*
- **Direct manifest URL (Stremio & Nuvio):** `http://127.0.0.1:8085/stremio/manifest.json`
- **Self-host with Docker (one command):**
  ```bash
  docker compose up -d
  # then open http://localhost:8085/stremio/configure
  ```
  For a public HTTPS URL — needed for one-tap remote installs — run `npm run tunnel` (free, no account). Full guide: [docs/SELF-HOSTING.md](docs/SELF-HOSTING.md).

### Option 2 — From an Android Phone or Fire TV (No PC)
The APK contains an on-device WebView engine and serves the addon directly on your Wi-Fi:

1. Install `EasyPlay.apk` and open it once.
2. Go to **Settings → Connection**. Copy either **This device** (same phone) or **For a Smart TV on the same Wi-Fi**.
3. Paste the URL into **Nuvio → Addons → Add Addon** or **Stremio → Addons**.

### Smart TVs (Samsung Tizen, LG webOS)
Samsung Tizen and LG webOS work **100% standalone** with any direct HTTP **Stremio / Nuvio stream addon** (`https://…/manifest.json` or `stremio://…`), **AIOMetadata** catalogs + `/platform/*` hubs, **IPTV** (M3U / Xtream / Stalker), and **1-URL universal bundle import** — no PC required. For browser-based web sources, WARP routing, or Rust-accelerated audio subtitle auto-sync, optionally pair the TV via 6-digit QR code with an Easy Play PC/Docker server or Android phone on the same Wi-Fi.

---

<!-- vet-poster:start -->
<p align="center">
  <img src="docs/assets/brand/poster.png" alt="Easy Play architecture overview" width="100%">
</p>
<!-- vet-poster:end -->

## Feature Map

Everything below works across screens. Because a Smart TV cannot host a full Chromium browser, an optional paired Easy Play server can host one for it and stream both picture and extracted video back to the living room.

| Feature | Desktop (Electron) | Web · Samsung · LG · Phone |
| :--- | :---: | :---: |
| **Pre-Play Multi-Source Picker** (`4K`/`1080p`/`720p` chips) + Smart Auto-Best parallel racing | ✅ Electron tabs + HTTP | ✅ Android native + server + HTTP |
| **Self-healing mid-stream mirror failover** & binge Up Next countdown | ✅ | ✅ |
| **Built-in Player Sleep Timer** (15/30/45/60/90m + end-of-episode + live HUD badge) | ✅ | ✅ |
| **Auto-Skip Intro / Recap toggle** + live stream telemetry badge (quality / FPS / codec) | ✅ | ✅ |
| **Quick subtitle timing bar** (`-0.5s` / `0s` / `+0.5s`) + **14× Rust audio auto-sync** | ✅ Native Rust bundled | ✅ Via paired server |
| **Surprise Me** instant random discovery + 1-URL universal bundle importer | ✅ | ✅ |
| Site browser: real ad-blocked browser, pop-ups denied, engine-driven | ✅ Own window | ✅ Android WebView + server |
| TV cursor & focus mode, hold-OK menus, D-pad / Firestick / Tizen / webOS keys | ✅ | ✅ |
| Player engines: HLS · DASH · MP4 · MPEG-TS with live FPS & bitrate stats | ✅ | ✅ |
| Quality, audio language memory, SUB/DUB, speed, volume + dialog boost, zoom, PiP, AirPlay | ✅ | ✅ |
| Subtitles: site tracks, OpenSubtitles/SubDL/Subsource/TheSubtitleDB/addons, styling | ✅ | ✅ |
| Resume per stream **and** per title, synced across devices without accounts | ✅ | ✅ |
| IPTV: M3U · Xtream · Stalker, XMLTV EPG now/next, health check, channel zapper, sports hub | ✅ | ✅ |
| Downloads: queue, pause/resume, 1–8 connections, `.ts` → MP4 | ✅ | ✅ Server-side |
| Casting: Chromecast + DLNA + AirPlay (Safari/iOS) + Easy Play remote control | ✅ | ✅ Via server / AirPlay |
| Proxy & Security: HTTP/SOCKS5, Cloudflare WARP, 6-digit QR pairing & LAN Access PIN | ✅ | ✅ Server-side |
| Trackers: Trakt · Simkl · AniList · MyAnimeList · PunchPlay | ✅ | ✅ Server-side |
| Standalone Stremio/Nuvio HTTP addons & AIOMetadata `/platform/*` streaming hubs | ✅ | ✅ Standalone on TV & mobile |
| 6 cinema themes × 6 accents (incl. OLED Black & Daylight), density & 5% TV overscan | ✅ | ✅ |
| Native Rust N-API accelerators (`14×` subtitle sync, `3.2×` PNG-TS, auto pure-JS fallback) | ✅ Bundled per OS/arch | ✅ Via paired server |
| 7 languages (`en · ar · de · es · hi · id · pt`) with RTL layout support | ✅ | ✅ |

---

## Quick Start (Desktop)

```bash
npm install          # in repo root (npm workspaces)
npm run build        # core + server + ui
npm run desktop      # launch Electron desktop app (server included)
```

## Quick Start (Server / Smart TV / Phone)

```bash
npm run build && npm run server
# Easy Play server
#   On this PC:    http://localhost:8085
#   On TV/phone:   http://192.168.x.x:8085
```

Open that URL (or scan the QR code in Home / **Settings → Connection**) from any phone, tablet, or TV browser, or install one of the native TV/mobile packages below.

## TV Packages

```bash
npm run build:tizen   # → EasyPlay.wgt (sign with Tizen Studio, install via `tizen install`)
npm run build:webos   # → easyplay-webos/ (`ares-install`, or `ares-package` for the store)
```

- Self-hosting (Docker, VPS, Home PC): [docs/SELF-HOSTING.md](docs/SELF-HOSTING.md)
- Smart TV packaging, certificates & BYO builds: [docs/BUILD-TV.md](docs/BUILD-TV.md)
- Android / Fire TV & iOS native architecture: [docs/MOBILE.md](docs/MOBILE.md)
- System architecture & status: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) · [docs/STATUS.md](docs/STATUS.md)
- Release history: [CHANGELOG.md](CHANGELOG.md)

---

## Commands

| Command | What it does |
| :--- | :--- |
| `npm run build` | Build all packages (`core`, `server`, `ui`) |
| `npm run build:native` | Build optional Rust N-API accelerator (`packages/server/dist/native/easyplay-native.<os>-<arch>.node`) |
| `npm test` | Unit + integration tests (core + server incl. native Rust & pure-JS parity) |
| `npm run typecheck` | TypeScript check across workspaces |
| `npm run smoke:site` | End-to-end: fixture site → server engine → real UI in Chromium (104 checks) |
| `npm run server` | Standalone server on port `8085` |
| `npm run tunnel` | Public HTTPS URL for your local server (free Cloudflare tunnel) |
| `npm run docker:build` / `docker:run` | Container image build and run command |
| `docker compose up -d` | Full self-hosted stack with persistent `/data` volume |
| `npm run desktop` | Electron desktop app |
| `npm run web` | UI dev server (proxies `/api` to the server) |
| `npm run build:tizen` / `build:webos` | Samsung Tizen `.wgt` & LG webOS packages |
| `npm run tv` | Build both TV packages and verify them (`verify:tv`) |
| `npm run verify:tv` | Validate TV manifests, ES2017 runtime, legacy CSS & icon integrity |
| `npm run dist:desktop` | Electron installers (NSIS / DMG / AppImage / DEB) |
| `npm run check:versions` | Verify version sync across every platform manifest |
| `npm run check:docs` | Verify every doc link and `npm run` command resolves |

---

## Data & Privacy

- All data stays on your device (`~/.easyplay`, Electron `userData`, or Docker `/data`): settings, sources, playlists, resume history, My List, favorites, IPTV pins, downloads, and persistent browser profile.
- **Zero accounts, zero analytics, zero telemetry.** Nothing leaves your machine except requests to the addons, subtitle providers, trackers, or sites *you* explicitly configure.
- Protect LAN deployments with an optional **LAN Access PIN** in **Settings → Connection** (localhost stays exempt).

## Repository Layout

```text
packages/core           shared types, M3U/HLS/XMLTV/SRT parsers, QR SVG, catalog, ad-block (dual CJS/ESM)
packages/server         Express API, Playwright site engine + StreamRacer, proxy, IPTV, downloads, cast, sync, /stremio/*
packages/server/native  optional Rust N-API crate (`unpackPngTs` 3.2×, `estimateOffset` 14×, automatic JS fallback)
packages/ui             single React + Vite app for Web, PWA, Desktop, Android, iOS, Tizen & webOS (7 languages, D-pad)
packages/desktop        Electron shell: in-process server, native site window, system tray, deep links
packages/mobile         Capacitor Android (Phone/TV/Fire TV: NativeSiteEngine, LocalProxyServer, StremioHost) & iOS
packages/tizen          Samsung TV config.xml manifest (Tizen 5.0–8.0)
packages/webos          LG TV appinfo.json manifest & splash (webOS 4–24)
scripts/                TV packaging, native Rust builder, verification, E2E smoke & version/doc guards
docs/                   architecture, TV/mobile/desktop packaging, self-hosting & verification guides
```

## Contributing & Community

Contributions are welcome! Please read [CONTRIBUTING.md](CONTRIBUTING.md), [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md), and [AGENTS.md](AGENTS.md) before opening a pull request. Report security issues responsibly via [SECURITY.md](SECURITY.md).

## License & Attribution

Easy Play is an independent **MIT-licensed** open-source multiplatform media player. See [LICENSE](LICENSE) and [NOTICE.md](NOTICE.md).
