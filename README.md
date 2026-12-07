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
  <a href="https://github.com/mjyoke1111/EasyPlay/releases/latest"><img src="docs/assets/brand/btn-releases.svg" alt="Releases"></a>
  <a href="SECURITY.md"><img src="docs/assets/brand/btn-security.svg" alt="Security"></a>
</p>
<!-- vet-brand-kit:end -->

<div align="center">

# ▶ Easy Play

**One cinema-grade open-source media player for every screen — and a self-hosted Stremio / Nuvio addon engine.**

[![CI](https://img.shields.io/github/actions/workflow/status/mjyoke1111/EasyPlay/ci.yml?branch=main&style=for-the-badge&label=CI)](https://github.com/mjyoke1111/EasyPlay/actions/workflows/ci.yml)
[![Release v3.1.0](https://img.shields.io/badge/Release-v3.1.0-FF2E5B?style=for-the-badge)](https://github.com/mjyoke1111/EasyPlay/releases/latest)
[![Homepage](https://img.shields.io/badge/Homepage-Live%20Site-8B5CF6?style=for-the-badge)](https://mjyoke1111.github.io/EasyPlay/)
[![License: MIT](https://img.shields.io/badge/License-MIT-38BDF8?style=for-the-badge)](LICENSE)
[![Self-Host](https://img.shields.io/badge/Self--Host-Docker%20%C2%B7%20LAN-10B981?style=for-the-badge&logo=docker&logoColor=white)](docs/SELF-HOSTING.md)
[![Samsung TV](https://img.shields.io/badge/Samsung%20TV-Apps2Samsung%20BYO-1428A0?style=for-the-badge)](https://github.com/mjyoke1111/EasyPlay-Tizen)

**Windows · macOS (`arm64` + `x64`) · Linux · Samsung Tizen (5–8) · LG webOS (4–24) · Android / Android TV / Fire TV · iOS / iPadOS · Web / PWA · Stremio · Nuvio**

</div>

---

Easy Play turns **your own** streaming web sources, **Stremio / Nuvio HTTP stream & catalog addons**, **AIOMetadata**, **MDBList**, **Local Media Folders**, and **M3U / Xtream / Stalker IPTV** playlists into a fast, ad-free living-room cinema experience across every device you own. Powered by a **24-op FastAnything Rust N-API Hyper-Engine** (off-heap 50k IPTV & 500k XMLTV arenas, 174k adblock, zero-regex HLS/DASH/SRT/ASS/WebVTT parsers, 3-biquad DF2T audio subtitle sync, and automatic pure-JS parity fallback), it combines a **live incremental Pre-Play Stream Picker** (`DV`, `HDR10+`, `HEVC`, `AV1`, `Atmos`, `TrueHD`, `REMUX`, `⚡ Cached`), **Cinema Player v3** (Video Enhancer, Web Audio Pro DSP Rack, Dual Subtitles, **Host-Authenticated Watch Party**), **TiviMate-grade Virtualized IPTV + EPG Grid + 2×2 Multi-View**, **Household Multi-Profiles with Kids Mode**, **bidirectional Trakt & Simkl sync**, **MDBList ratings**, **Episode Release Calendar**, **`Ctrl+K` Command Palette**, offline downloads, Chromecast/DLNA/AirPlay casting, and 6-digit QR/LAN sync.

> **Bring Your Own Sources (BYOS).** Easy Play ships with **zero media content, zero bundled scrapers, zero accounts, and zero telemetry**. You configure your own addons, playlists, and media sources. Respect applicable laws and each source's terms of service.

---

## Interface Tour (Obsidian Cinema & Luminous Prism)

| Cinema Home & Surprise Me | Live Pre-Play Multi-Source Stream Picker |
| :---: | :---: |
| ![Easy Play Cinema Home](docs/assets/screenshots/01-home-obsidian.jpg) | ![Easy Play Live Stream Picker](docs/assets/screenshots/02-stream-picker.jpg) |
| **4K Cinema Player · Sleep Timer & Live Telemetry** | **Six Cinema Themes × Six Accents (+ OLED Black)** |
| ![Easy Play Cinema Player](docs/assets/screenshots/03-player-cinema.jpg) | ![Easy Play Themes & Appearance](docs/assets/screenshots/04-themes-appearance.jpg) |

---

## Direct Downloads (`v3.1.0`)

Every tagged release is compiled on native GitHub Actions runners with SHA-256 checksums published alongside every binary:

| Platform | Download | Notes |
| :--- | :--- | :--- |
| **Windows (x64)** | [Setup Installer (`.exe`)](https://github.com/mjyoke1111/EasyPlay/releases/latest) · [Portable (`.exe`)](https://github.com/mjyoke1111/EasyPlay/releases/latest) | Electron + bundled native Rust N-API (`win32-x64`), System Tray & Site Browser |
| **macOS (Apple Silicon & Intel)** | [Apple Silicon (`arm64.dmg`)](https://github.com/mjyoke1111/EasyPlay/releases/latest) · [Intel (`x64.dmg`)](https://github.com/mjyoke1111/EasyPlay/releases/latest) | Native `darwin-arm64` & `darwin-x64` Rust N-API accelerators |
| **Linux (x64)** | [`.AppImage`](https://github.com/mjyoke1111/EasyPlay/releases/latest) · [`.deb`](https://github.com/mjyoke1111/EasyPlay/releases/latest) | Electron + native Rust N-API (`linux-x64`), headless-safe Tray |
| **Android Phone · TV · Fire TV** | [`EasyPlay.apk`](https://github.com/mjyoke1111/EasyPlay/releases/latest) | Universal phone + Leanback TV APK with **native Media3 ExoPlayer**, 174k+ HaGeZi adblock, on-device HLS/MP4 downloads, `NativeSiteEngine` & LAN `StremioHost` |
| **Samsung TV (Tizen 5.0–8.0+)** | [`EasyPlay-Tizen.wgt` (Apps2Samsung BYO)](https://github.com/mjyoke1111/EasyPlay-Tizen/releases/latest) · [`EasyPlay.wgt`](https://github.com/mjyoke1111/EasyPlay/releases/latest) | Classic `file://` ES2017 IIFE, standalone HTTP addons, AIOMetadata, IPTV & QR pair |
| **LG TV (webOS 4–24)** | [`easyplay-webos.zip`](https://github.com/mjyoke1111/EasyPlay/releases/latest) | Classic `file://` ES2017 IIFE, standalone HTTP addons, IPTV & QR pair |
| **iOS & iPadOS** | [`EasyPlay-ios-simulator.zip`](https://github.com/mjyoke1111/EasyPlay/releases/latest) · Safari PWA | Capacitor Xcode project (`NWBrowser` Bonjour + `AVAudioSession`) or installable PWA |
| **Self-Hosted Server / Docker** | [`docker-compose.yml`](docker-compose.yml) · [`Dockerfile`](Dockerfile) | `docker compose up -d` — Node + Playwright Chromium + Rust N-API + `/stremio/*` |

---

## Why Easy Play? (2026 Comparison)

Most media players force you to trade off platform reach, TV remote polish, live IPTV/EPG, or ad-blocked web extraction. Easy Play combines Nuvio's discovery & tracking depth, Stremio's stream/catalog addon protocol, and AnantPlay's site-to-player + IPTV strength in one open-source codebase across **every** screen:

| Capability | **Easy Play v3.1** | **AnantPlay** | **CloudStream 3** | **Nuvio** | **Stremio** |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **Android Phone & Android TV / Fire TV** | ✅ Native APK + **Media3 ExoPlayer** + 174k adblock + offline DL | ✅ Native ExoPlayer + WARP | ✅ Native APK | ✅ Native APK | ✅ Official app |
| **iOS & iPadOS** | ✅ Capacitor + PWA + AirPlay | ❌ | ❌ | ⚠️ Sideload / TestFlight | ⚠️ Store volatile / IPA |
| **Windows, macOS (`arm64`+`x64`) & Linux** | ✅ Native Electron + Rust N-API | ⚠️ Win/Mac Android runner only | ❌ Emulator / unofficial | ⚠️ Alpha desktop | ✅ Native desktop |
| **Samsung Tizen (5–8) & LG webOS (4–24)** | ✅ Classic `file://` standalone + LAN relay | ❌ | ❌ | ⚠️ Sideload only | ✅ Store (no local P2P) |
| **Web / Installable PWA** | ✅ Full player + PWA | ❌ | ❌ | ❌ Config portal only | ✅ Needs Service for P2P |
| **Rich Stream Picker (`DV`/`Atmos`/`REMUX`/`⚡ Cached` + Sort)** | ✅ Live incremental + HDR/Cached filters + Best/Fastest/Size sort | ⚠️ Single-site | ✅ Manual priority | ✅ Rich addon cards | ✅ Addon list |
| **Stremio Stream + Catalog Addon Manager** | ✅ Priority reorder (`↑`/`↓`) + Catalog rows + Host (`/stremio/*`) | ❌ | ❌ | ✅ Client | ✅ Native ecosystem |
| **Bidirectional Trakt & Simkl Sync + MDBList Ratings/Lists** | ✅ Pull + push watched & watchlist + 8-source MDBList ratings | ❌ | ⚠️ Basic | ✅ Trakt / Simkl / MDBList | ⚠️ Trakt scrobble only |
| **Household Multi-Profiles + Kids Mode** | ✅ Isolated libraries & watched + Kids 18+ filter (all platforms) | ❌ | ❌ | ✅ Profiles | ❌ Single profile |
| **Episode Release Calendar + Watched Checkmarks (`✓`)** | ✅ Account-free Calendar (`Today`/`Week`/`Upcoming`) + `✓` toggles | ❌ | ⚠️ Basic | ✅ Calendar + `✓` | ✅ Calendar (account req.) |
| **Self-Healing Mid-Stream Mirror Failover & Sleep Timer** | ✅ Auto mirror failover + 15–90m / end-of-episode HUD timer | ❌ | ❌ | ❌ | ❌ |
| **Auto-Skip Intro / Recap + Quick Sub Sync** | ✅ Auto-skip + `-0.5s/+0.5s` + 14× Rust audio auto-sync | ⚠️ Manual skip | ✅ IntroDB / AniSkip | ✅ IntroDB | ⚠️ Addon-dependent |
| **Ad-Blocked Site-to-Player Engine & First-Class IPTV/EPG** | ✅ Desktop, Android & LAN TV relay + M3U/Xtream/Stalker EPG | ✅ Built-in | ⚠️ Basic IPTV | ⚠️ Addon/fork | ⚠️ Addon-only |
| **Zero Mandatory Account + Account-Free LAN / QR Sync** | ✅ `/api/sync` (incl. watched) + 6-digit QR Quick-Pair | ❌ No sync | ❌ No cloud sync | ⚠️ Tracker sync | ❌ Mandatory account |
| **1-Click External Player Handoff** | ✅ `mpv` · VLC · IINA · Kodi · MX · Infuse · Outplayer | ❌ | ✅ External intents | ✅ External intents | ✅ External player |
| **Built-In P2P BitTorrent Streaming** | ❌ *(HTTP / Debrid / Stremio HTTP addons only)* | ❌ | ❌ | ❌ *(Debrid/HTTP)* | ✅ Built-in BitTorrent |

### Measured Performance (`v2.7.0` → `v3.0.0` → `v3.1.0`)

Verified on **Google Colab x86_64** (`2 vCPU`, `12.67 GB RAM`, Node `22.23`, Linux `6.6`) with the **24-op FastAnything Rust N-API Hyper-Engine** (`easyplay-native.linux-x64.node`, `991 KB`, **66/66** Rust unit tests, **20,000+** randomized Rust-vs-JS parity fuzz cases with 0 panics, **144/144** server tests in both native Rust and `EASYPLAY_DISABLE_NATIVE=1` pure-JS modes, **139/139** Chromium E2E checks, **13/13** live streaming checks, and Android SDK 34 Gradle Media3 compile):

| Metric | Baseline / Pure JS | **`v3.1.0` Verified (Google Colab x86_64)** | Delta |
| :--- | ---: | ---: | ---: |
| **`/api/home` pre-compressed Brotli p50 & ETag 304** | `1,221.4 ms` / `349.7 KB` *(v2.7)* | **`1.31 ms` (`1.07 ms` 304) / `11.0 KB` `br`** | **`935×` faster · `-96.9%` bytes** |
| **500k XMLTV EPG load (500 ch, off-heap Rust arena)** | `3,519.8 ms` / `+464.7 MB` V8 *(v2.9)* | **`531.7 ms` / `+0.01 MB` V8 heap** *(Rust)* | **`6.62×` faster · `~0 MB` V8 GC** |
| **IPTV EPG 1,000 channel zaps (`epgNowNextNative`)** | `44,737 ms` *(linear)* | **`7.52 ms`** (`7.5 µs/zap`, `1,000/1,000` hits) | **`5,949×` faster zaps** |
| **50,000-channel IPTV Arena load & 50 multi-facet queries** | `170.95 ms` warmup / `219.12 ms` naive | **`21.76 ms` load / `83.97 ms`** *(Rust arena)* · **`85.22 ms`** *(JS index)* | **`7.86×` faster load · `2.61×` faster queries** |
| **128 MB VOD Range Proxy (48×2 MB seeks + 8 concurrent)** | `8` uncoalesced origin reqs | **`117.0–124.9 MB/s` · `98.2%` hit rate · `12.56 ms` seek p50 · `8 → 3` coalesced reqs** | **Zero-rebuffer thundering-herd coalescing** |
| **Rust `rewriteM3u8Native` (2,000-seg HLS) & `rewriteMpdNative`** | `11.14 ms` HLS / `0.275 ms` MPD *(JS)* | **`2.83 ms` HLS / `0.076 ms` MPD** *(Rust, 100% parity)* | **`3.93×` HLS · `3.61×` MPD faster** |
| **Rust `srtToVttNative` · `assToVttNative` · `parseVttNative` (5k cues)** | `6.77 ms` / `11.71 ms` / `6.96 ms` *(JS)* | **`1.54 ms` / `2.29 ms` / `5.16 ms`** *(Rust, 100% parity)* | **`4.38×` SRT · `5.12×` ASS · `1.35×` VTT** |
| **Rust `Blocklist` (174,792 HaGeZi domains, 100k lookups)** | `822.7 ms` / `19.8 MB` V8 *(v2.8)* | **`130.9 ms` load / `0.00 MB` V8 · `1.33 µs/lookup`** | **`6.29×` faster · `0 MB` V8 GC** |
| **Cinema SubSync (`estimateOffsetAdvanced`, `-2.35s` shift)** | `88.68 ms` *(JS)* | **`34.06 ms` (`-2.34s`, `10 ms` error)** *(Rust 3-biquad DF2T)* | **`2.60×` faster · `10 ms` accuracy** |
| **Smart TV Cold-Boot JS Bundle (`EasyPlay-BYO.wgt`)** | `2.5–6 MB` typical TV apps | **`813 KB` classic `file://` ES2017 IIFE** *(lazy HLS/DASH/TS, `-50%` D-pad reflows)* | **Tizen 5–8 & webOS 4–24 verified** |

> Reproduce the full benchmark suite on your own machine with `npm run bench` (or run all 14 gates end-to-end on Google Colab via `scripts/colab-full-test.py`).

---

## Multi-Platform Architecture

One clean open-source MIT monorepo (**`mjyoke1111/EasyPlay`**) builds every desktop, mobile, server, and Smart TV artifact via [.github/workflows/release.yml](.github/workflows/release.yml) and `Dockerfile`. Public Samsung TV catalog distribution uses a strict **BYO** build (`VITE_BYO_SOURCES=1`) mirrored to **`mjyoke1111/EasyPlay-Tizen`** for **`Apps2Samsung/tizen-community-packages`**.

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

<!-- vet-poster:start -->
<p align="center">
  <img src="docs/assets/brand/poster.png" alt="Easy Play architecture overview" width="100%">
</p>
<!-- vet-poster:end -->

> **Contributors & AI agents:** Read [AGENTS.md](AGENTS.md) and [CONTRIBUTING.md](CONTRIBUTING.md) for the monorepo topology, multiplatform invariants, and sequential verification playbook.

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

## Feature Map

Everything below works across screens. Because a Smart TV cannot host a full Chromium browser, an optional paired Easy Play server can host one for it and stream both picture and extracted video back to the living room.

| Feature | Desktop (Electron) | Web · Samsung · LG · Phone |
| :--- | :---: | :---: |
| **Live Pre-Play Multi-Source Picker** (`4K`/`1080p`/`720p` chips) + Smart Auto-Best parallel racing | ✅ Electron tabs + HTTP | ✅ Android native + server + HTTP |
| **Self-healing mid-stream mirror failover** & binge Up Next countdown | ✅ | ✅ |
| **Persistent Player Sleep Timer** (15/30/45/60/90m + end-of-episode + live HUD badge) | ✅ | ✅ |
| **Auto-Skip Intro / Recap toggle** + live stream telemetry badge (quality / protocol / host) | ✅ | ✅ |
| **Quick subtitle timing bar** (`-0.5s` / `0s` / `+0.5s`) + **14× Rust audio auto-sync** | ✅ Native Rust bundled | ✅ Via paired server |
| **Surprise Me** instant random discovery + 1-URL universal bundle importer | ✅ | ✅ |
| Site browser: real ad-blocked browser, pop-ups denied, loopback-isolated, engine-driven | ✅ Own window | ✅ Android WebView + server |
| TV cursor & focus mode, modal D-pad traps, hold-OK menus, Firestick / Tizen / webOS keys | ✅ | ✅ |
| Player engines: HLS · DASH · MP4 · MPEG-TS with live FPS & bitrate stats | ✅ | ✅ |
| Quality, audio language memory, SUB/DUB, speed, volume + dialog boost, zoom, PiP, AirPlay | ✅ | ✅ |
| Subtitles: site tracks, OpenSubtitles/SubDL/Subsource/TheSubtitleDB/addons, styling (`±15s`) | ✅ | ✅ |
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
- System architecture & verification status: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) · [docs/STATUS.md](docs/STATUS.md)
- Release history: [CHANGELOG.md](CHANGELOG.md)

---

## Commands

| Command | What it does |
| :--- | :--- |
| `npm run build` | Build all packages (`core`, `server`, `ui`) |
| `npm run build:native` | Build optional 24-op FastAnything Rust N-API engine (`packages/server/dist/native/easyplay-native.<os>-<arch>.node`) |
| `npm test` | Unit + integration tests (core 58 + server 144 + desktop 19 + ui typecheck; native Rust & JS parity) |
| `npm run typecheck` | TypeScript check across workspaces |
| `npm run bench` | Run the v3.1 performance benchmark suite (native Rust vs pure-JS, 50k IPTV, 500k EPG, 128 MB range proxy, SubSync) |
| `npm run smoke:site` | End-to-end: fixture site → server engine → real UI in Chromium (139 checks) |
| `npm run smoke:live` | Live internet checks: real HLS ladder, DASH, MPEG-TS, download, `<video>` adblock & M3U (13 checks) |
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
| `npm run audit:deps` | Scan workspaces for unused dependencies |

---

## Data & Privacy

- All data stays on your device (`~/.easyplay`, Electron `userData`, or Docker `/data`): settings, sources, playlists, resume history, My List, favorites, IPTV pins, downloads, and persistent browser profile.
- **Zero accounts, zero analytics, zero telemetry.** Nothing leaves your machine except requests to the addons, subtitle providers, trackers, or sites *you* explicitly configure.
- Protect LAN deployments with an optional **LAN Access PIN** in **Settings → Connection** (localhost stays exempt).

## Repository Layout

```text
packages/core           shared types, M3U/HLS/XMLTV/SRT parsers, QR SVG, catalog, ad-block (dual CJS/ESM)
packages/server         Express API, Playwright site engine + StreamRacer, proxy, IPTV, downloads, cast, sync, /stremio/*
packages/server/native  optional 24-op FastAnything Rust N-API crate (off-heap IPTV/EPG/blocklist, HLS/MPD/VTT/SRT/ASS, SubSync, JS fallback)
packages/ui             single React + Vite app for Web, PWA, Desktop, Android, iOS, Tizen & webOS (7 languages, D-pad)
packages/desktop        Electron shell: in-process server, native site window, system tray, deep links
packages/mobile         Capacitor Android (Phone/TV/Fire TV: NativeSiteEngine, LocalProxyServer, StremioHost) & iOS
packages/tizen          Samsung TV config.xml manifest (Tizen 5.0–8.0)
packages/webos          LG TV appinfo.json manifest & splash (webOS 4–24)
scripts/                TV packaging, native Rust builder, verification, E2E smoke & version/doc guards
docs/                   architecture, TV/mobile/desktop packaging, self-hosting, brand kit & UI captures
```

## Contributing & Community

Contributions are welcome! Please read [CONTRIBUTING.md](CONTRIBUTING.md), [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md), and [AGENTS.md](AGENTS.md) before opening a pull request. Report security issues responsibly via [SECURITY.md](SECURITY.md).

## License & Attribution

Easy Play is an independent **MIT-licensed** open-source multiplatform media player. See [LICENSE](LICENSE) and [NOTICE.md](NOTICE.md).

> **Trademark Notice:** Streaming service and studio logos displayed for catalog identification (Netflix, Prime Video, Disney+, HBO Max, Apple TV+, Paramount+, Crunchyroll, Hulu, Peacock, Hotstar+, ZEE5, and studio marks) are trademarks of their respective owners and are used solely for nominative identification with no affiliation or endorsement.
