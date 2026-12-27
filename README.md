<p align="center">
  <img src="docs/assets/brand/banner.png" alt="easyPLAY — Universal Cinema Media Player" width="100%">
</p>

<p align="center">
  <img src="docs/assets/brand/logo.svg" alt="easyPLAY logo" width="68" height="68">
</p>

<p align="center">
  <a href="#quick-start-desktop"><img src="docs/assets/brand/btn-quickstart.svg" alt="Quickstart"></a>
  <a href="#multi-platform-architecture"><img src="docs/assets/brand/btn-architecture.svg" alt="Architecture"></a>
  <a href="https://github.com/mjyoke1111/EasyPlay/releases/latest"><img src="docs/assets/brand/btn-releases.svg" alt="Releases"></a>
  <a href="SECURITY.md"><img src="docs/assets/brand/btn-security.svg" alt="Security"></a>
</p>

<div align="center">

# ▶ easyPLAY

**One cinema-grade open-source media player for every screen — and a self-hosted Stremio / Nuvio addon engine.**

[![CI](https://img.shields.io/github/actions/workflow/status/mjyoke1111/EasyPlay/ci.yml?branch=main&style=for-the-badge&label=CI%204%2F4)](https://github.com/mjyoke1111/EasyPlay/actions/workflows/ci.yml)
[![Real OS Emulators](https://img.shields.io/github/actions/workflow/status/mjyoke1111/EasyPlay/emulator-e2e.yml?branch=main&style=for-the-badge&label=Real%20OS%20Emulators%207%2F7)](https://github.com/mjyoke1111/EasyPlay/actions/workflows/emulator-e2e.yml)
[![End-User QA](https://img.shields.io/github/actions/workflow/status/mjyoke1111/EasyPlay/end-user-agent-qa.yml?branch=main&style=for-the-badge&label=End-User%20QA%2013%20Surfaces)](https://github.com/mjyoke1111/EasyPlay/actions/workflows/end-user-agent-qa.yml)
[![Release v3.9.10](https://img.shields.io/badge/Release-v3.9.10-FF2E5B?style=for-the-badge)](https://github.com/mjyoke1111/EasyPlay/releases/latest)
[![Homepage & Demos](https://img.shields.io/badge/Homepage-%26%20Video%20Demos-8B5CF6?style=for-the-badge)](https://mjyoke1111.github.io/EasyPlay/#demos)
[![License: MIT](https://img.shields.io/badge/License-MIT-38BDF8?style=for-the-badge)](LICENSE)
[![Self-Host](https://img.shields.io/badge/Self--Host-Docker%20%C2%B7%20LAN-10B981?style=for-the-badge&logo=docker&logoColor=white)](docs/SELF-HOSTING.md)
[![Samsung TV](https://img.shields.io/badge/Samsung%20TV-Apps2Samsung%20BYO-1428A0?style=for-the-badge)](https://github.com/mjyoke1111/EasyPlay-Tizen)
[![Obtainium](https://img.shields.io/badge/Obtainium-Android%20Auto--Update-3DDC84?style=for-the-badge)](https://apps.obtainium.imranr.dev/redirect?r=obtainium://app/%7B%22id%22%3A%22app.easyplay.mobile%22%2C%22url%22%3A%22https%3A%2F%2Fgithub.com%2Fmjyoke1111%2FEasyPlay%22%2C%22author%22%3A%22mjyoke1111%22%2C%22name%22%3A%22easyPLAY%22%7D)
[![Komi Store](https://img.shields.io/badge/Komi%20Store-GitHub%20Release-3B82F6?style=for-the-badge)](https://github.com/mjyoke1111/EasyPlay)
[![WinGet](https://img.shields.io/badge/WinGet-mjyoke1111.easyPLAY-0078D4?style=for-the-badge&logo=windows11&logoColor=white)](https://github.com/mjyoke1111/EasyPlay)
[![Homebrew](https://img.shields.io/badge/Homebrew-mjyoke1111%2Feasyplay-FBB040?style=for-the-badge&logo=homebrew&logoColor=black)](https://github.com/mjyoke1111/homebrew-easyplay)
[![Scoop](https://img.shields.io/badge/Scoop-easyplay-4285F4?style=for-the-badge)](https://github.com/mjyoke1111/scoop-bucket)
[![Buy Me a Coffee](https://img.shields.io/badge/Buy%20Me%20a%20Coffee-Support-FFDD00?style=for-the-badge&logo=buymeacoffee&logoColor=071222&labelColor=0B192E)](https://buymeacoffee.com/mjyoke1111)

[![Downloads](https://img.shields.io/github/downloads/mjyoke1111/EasyPlay/total?style=for-the-badge&color=22c55e&label=Total%20Downloads)](https://github.com/mjyoke1111/EasyPlay/releases)
[![GitHub Stars](https://img.shields.io/github/stars/mjyoke1111/EasyPlay?style=for-the-badge&color=fbbf24&label=Stars)](https://github.com/mjyoke1111/EasyPlay/stargazers)
[![GitHub Forks](https://img.shields.io/github/forks/mjyoke1111/EasyPlay?style=for-the-badge&color=38bdf8&label=Forks)](https://github.com/mjyoke1111/EasyPlay/forks)
[![Contributors](https://img.shields.io/github/contributors/mjyoke1111/EasyPlay?style=for-the-badge&color=a78bfa&label=Contributors)](https://github.com/mjyoke1111/EasyPlay/graphs/contributors)
[![CI](https://img.shields.io/github/actions/workflow/status/mjyoke1111/EasyPlay/ci.yml?branch=main&style=for-the-badge&label=CI)](https://github.com/mjyoke1111/EasyPlay/actions/workflows/ci.yml)

**Windows · macOS (`arm64` + `x64`) · Linux (`x64` + `arm64`) · Samsung Tizen (`5.0–10.0`) · LG webOS (`4–24`) · Android / Android TV / Fire TV · iOS / iPadOS · Web / PWA · Stremio · Nuvio**

</div>

<p align="center">
  <a href="#stores">
    <img src="docs/assets/brand/stores-banner.svg" alt="Every easyPLAY release is automatically published to Obtainium, Komi Store, WinGet, Homebrew, Scoop, AppImageHub, AUR, Chocolatey, Docker Hub and Google Play" width="100%">
  </a>
</p>

<p align="center">
  <strong>Every tagged release is automatically published across stores &amp; package managers</strong> — <a href="#stores">see the live store matrix and install commands</a>
</p>

---

**easyPLAY** turns **your own** **Multi-Debrid Cloud accounts (Real-Debrid, TorBox, AllDebrid, Premiumize)**, **Stremio addons** (HTTP/Debrid + automatic Debrid resolution for raw P2P `infoHash` Torrentio/MediaFusion/Comet manifests, up to 24 stream / 16 catalog / 8 subtitle addons, `anime`/`tv`/`genre` catalogs + search fan-in, 1-click `stremio://` & `nuvio://` install), **sandboxed Nuvio JS scraper plugins** (`manifest.json` / `providers.json` / GitHub repos / `.js` scrapers isolated in `worker_threads` + VM with SSRF-guarded `fetch`/`axios`/`cheerio`/`crypto-js`), **AIOMetadata**, **MDBList**, **Local Media Folders**, **M3U / Xtream / Stalker IPTV** playlists, and web sources into a fast, ad-free living-room cinema experience across every device you own. Powered by the **34-Op FastAnything Rust N-API Hyper-Engine** (inverted 100k IPTV arena, off-heap 500k XMLTV EPG & 10k Search Corpus arenas, 174k adblock, zero-stall 0-RTT speculative stream pre-warming, zero-regex HLS/DASH/SRT/ASS/WebVTT parsers, batch Debrid cloud matcher, 3-biquad DF2T audio subtitle sync, and automatic pure-JS parity fallback), it combines **1-Click Hero Play & Continue Watching Resume**, **In-App Trailers**, **In-Player & Per-Episode Source Picker** (`RD+`/`TB+`/seeder/HDR badges), **Customizable Home Rows**, **Smart Auto-Play Filter Profiles** (resolution cap, **Dolby Vision → HDR10/SDR fallback**, max GB cap, cached preference), **Frame-1 Peak-Quality Cinema Player v3.9** (highest-first HLS + DASH prewarming, Auto-Recovery Watchdog, Progressive Hold-Seek, Speed-Adjusted `Ends at` Clock, Embedded ExoPlayer/AVPlayer Subtitles, Native Screen Brightness Gestures, Video Enhancer, Web Audio Pro DSP Rack, Dual Subtitles, **Split-Theatre Watch Party Lounge** with ExoPlayer/AVPlayer/Desktop camera tile visibility fix, **draggable floating Circle (`◯`) / Box (`▢`) camera bubbles** (`S/M/L`, `Float`/`Dock`, corner snap & self mic-only bubble), **dual-engine real-time voice-reactive halos & equalizer bars**, Electron screen sharing + macOS entitlements, Android `exoSetVoiceChat` AudioFocus coexistence + queued WebView permissions & synchronized native viewport insets, desktop/landscape right-sidebar / mobile portrait top-video bottom-lounge layout, WebRTC participant Spotlight, per-peer local volume/mute, front/back camera flip, Shared Video Queue with live in-room media switching, Live Group Polls, customizable Room Name & 4 Ambiance Themes `Cinema`/`Cozy`/`Drive-In`/`Neon`, live chat with typing indicators & emoji reactions, host lock/kick, invite link & QR code, and Quick Activities (`Roll Dice`, `Flip Coin`, `Random Queue Pick`), and **Timestamp-Preserving Screen-to-Screen Casting**), **TiviMate-grade Virtualized IPTV + 24h EPG Grid + 2×2 Multi-View**, **Household Multi-Profiles with Kids Mode**, **bidirectional Trakt & Simkl sync**, **Episode Release Calendar**, **Unified Search & `Ctrl+K` Command Palette** (Catalog + Debrid Cloud + Local Media), offline downloads, Chromecast/DLNA/AirPlay casting, and 6-digit QR/LAN sync.

> **Bring Your Own Sources (BYOS).** **easyPLAY** ships with **zero media content, zero bundled scrapers, zero accounts, and zero telemetry**. You configure your own addons, playlists, and media sources. Respect applicable laws and each source's terms of service.

### Documentation Hub

| Guide | What It Covers |
| :--- | :--- |
| **[Addons, Multi-Debrid & IPTV](docs/ADDONS-AND-DEBRID.md)** | Real-Debrid/TorBox/AllDebrid/Premiumize cloud & `infoHash` resolution, Stremio addons, sandboxed Nuvio JS plugins, 1-URL JSON bundles, deep-links & 100k IPTV |
| **[Self-Hosting & Docker](docs/SELF-HOSTING.md)** | One-command Docker Compose / GHCR multi-arch images, LAN PIN, `TRUST_PROXY=1`, Cloudflare tunnels & `/stremio/*` addon host |
| **[Smart TVs (Tizen & webOS)](docs/BUILD-TV.md)** | Samsung Tizen 5.0–10.0 (`Apps2Samsung` BYO + Tizen Studio), LG webOS 4–24 (`.ipk` / `ares-install`), remote keys & [TV checklist](docs/TV-VERIFY.md) |
| **[Mobile & TV (Android & iOS)](docs/MOBILE.md)** | Universal Android Phone/TV/Fire TV Media3 ExoPlayer APK, Dolby Vision fallback, iOS AVPlayer + AirPlay 2 & Safari PWA |
| **[Testing & 7 Real OS Emulators](docs/TESTING.md)** | 7-platform KVM/Xcode real OS emulator CI suite, 6 end-user journeys (22 checks), 124 Rust + 532 unit/security tests & 18-gate Colab harness |
| **[Roadmap & Continuation Plan](docs/ROADMAP.md)** | Verified `v3.9.10` baseline (7/7 real OS emulators + Phase 2 13-surface End-User QA complete) & engineering invariants |
| **[Server API & Env Reference](docs/API.md)** | Complete REST endpoints, WebSocket `/ws` events, PIN/CORS/SSRF security rules & all environment variables |
| **[Architecture & Packaging](docs/ARCHITECTURE.md)** | Monorepo package map, 34-op Rust N-API design, site engine, [release packaging](docs/PACKAGING.md) & [verification status](docs/STATUS.md) |
| **[Security, Support & Contributing](SUPPORT.md)** | Troubleshooting, [GitHub Discussions](https://github.com/mjyoke1111/EasyPlay/discussions), [SECURITY.md](SECURITY.md), [CONTRIBUTING.md](CONTRIBUTING.md), [AGENTS.md](AGENTS.md) & [llms.txt](llms.txt) |

---

## Voiced Multi-Platform Video Demos (1080p + Captions)

Watch **easyPLAY `v3.9.10`** live in action on every platform with studio voiceover and WebVTT captions in our **[Interactive Video Demo Theater](https://mjyoke1111.github.io/EasyPlay/#demos)**:

<p align="center">
  <a href="https://mjyoke1111.github.io/EasyPlay/#demos?platform=flagship">
    <img src="https://mjyoke1111.github.io/EasyPlay/assets/demos/easyplay-flagship-thumb.jpg" alt="Watch easyPLAY v3.9.5 Flagship Launch Film (All 7 Platforms)" width="760">
  </a>
  <br>
  <a href="https://mjyoke1111.github.io/EasyPlay/#demos?platform=flagship"><strong>▶ Watch Flagship Launch Film (All 7 Targets · 34-Op Rust · Multi-Debrid)</strong></a> ·
  <a href="https://mjyoke1111.github.io/EasyPlay/assets/demos/easyplay-flagship.mp4">Direct 1080p MP4</a>
</p>

| | |
| :---: | :---: |
| <a href="https://mjyoke1111.github.io/EasyPlay/#demos?platform=desktop"><img src="https://mjyoke1111.github.io/EasyPlay/assets/demos/demo-desktop-thumb.jpg" alt="Desktop Demo — Windows, macOS, Linux" width="380"></a><br>**Desktop (`Win · macOS arm64+x64 · Linux`)**<br>[Interactive Demo](https://mjyoke1111.github.io/EasyPlay/#demos?platform=desktop) · [Direct MP4](https://mjyoke1111.github.io/EasyPlay/assets/demos/demo-desktop.mp4) | <a href="https://mjyoke1111.github.io/EasyPlay/#demos?platform=smart-tv"><img src="https://mjyoke1111.github.io/EasyPlay/assets/demos/demo-smart-tv-thumb.jpg" alt="Smart TV Demo — Samsung Tizen & LG webOS" width="380"></a><br>**Smart TV (`Tizen 5.0–10.0 · webOS 4–24`)**<br>[Interactive Demo](https://mjyoke1111.github.io/EasyPlay/#demos?platform=smart-tv) · [Direct MP4](https://mjyoke1111.github.io/EasyPlay/assets/demos/demo-smart-tv.mp4) |
| <a href="https://mjyoke1111.github.io/EasyPlay/#demos?platform=android"><img src="https://mjyoke1111.github.io/EasyPlay/assets/demos/demo-android-firetv-thumb.jpg" alt="Android Phone, Android TV & Fire TV Demo" width="380"></a><br>**Android Phone · Android TV · Fire TV**<br>[Interactive Demo](https://mjyoke1111.github.io/EasyPlay/#demos?platform=android) · [Direct MP4](https://mjyoke1111.github.io/EasyPlay/assets/demos/demo-android-firetv.mp4) | <a href="https://mjyoke1111.github.io/EasyPlay/#demos?platform=ios"><img src="https://mjyoke1111.github.io/EasyPlay/assets/demos/demo-ios-thumb.jpg" alt="iOS & iPadOS Demo — AVPlayer & AirPlay 2" width="380"></a><br>**iOS & iPadOS (`iPhone · iPad · AirPlay 2`)**<br>[Interactive Demo](https://mjyoke1111.github.io/EasyPlay/#demos?platform=ios) · [Direct MP4](https://mjyoke1111.github.io/EasyPlay/assets/demos/demo-ios.mp4) |
| <a href="https://mjyoke1111.github.io/EasyPlay/#demos?platform=web-pwa"><img src="https://mjyoke1111.github.io/EasyPlay/assets/demos/demo-web-pwa-thumb.jpg" alt="Web App & Installable PWA Demo" width="380"></a><br>**Web App & Installable PWA**<br>[Interactive Demo](https://mjyoke1111.github.io/EasyPlay/#demos?platform=web-pwa) · [Direct MP4](https://mjyoke1111.github.io/EasyPlay/assets/demos/demo-web-pwa.mp4) | <a href="https://mjyoke1111.github.io/EasyPlay/#demos?platform=docker"><img src="https://mjyoke1111.github.io/EasyPlay/assets/demos/demo-docker-server-thumb.jpg" alt="Self-Hosted Docker & Stremio Host Demo" width="380"></a><br>**Self-Hosted Docker & Stremio Host**<br>[Interactive Demo](https://mjyoke1111.github.io/EasyPlay/#demos?platform=docker) · [Direct MP4](https://mjyoke1111.github.io/EasyPlay/assets/demos/demo-docker-server.mp4) |

---

## Interface Tour (Obsidian Cinema & Luminous Prism)

| Cinema Home & Surprise Me | Live Pre-Play Multi-Source Stream Picker |
| :---: | :---: |
| ![easyPLAY Cinema Home](docs/assets/screenshots/01-home-obsidian.jpg) | ![easyPLAY Live Stream Picker](docs/assets/screenshots/02-stream-picker.jpg) |
| **4K Cinema Player · Sleep Timer & Live Telemetry** | **Six Cinema Themes × Six Accents (+ OLED Black)** |
| ![easyPLAY Cinema Player](docs/assets/screenshots/03-player-cinema.jpg) | ![easyPLAY Themes & Appearance](docs/assets/screenshots/04-themes-appearance.jpg) |

---

## Direct Downloads (`v3.9.10`)

Every tagged release is compiled on native GitHub Actions runners with SHA-256 checksums published alongside every binary:

| Platform | Download | Notes |
| :--- | :--- | :--- |
| **Windows (x64)** | [Setup Installer (`easyPLAY-3.9.10-win-x64.exe`)](https://github.com/mjyoke1111/EasyPlay/releases/download/v3.9.10/easyPLAY-3.9.10-win-x64.exe) · [Portable (`.exe`)](https://github.com/mjyoke1111/EasyPlay/releases/download/v3.9.10/easyPLAY-3.9.10-win-x64-portable.exe) | Electron + bundled 34-op Rust N-API (`win32-x64`), System Tray & Site Browser |
| **macOS (Apple Silicon & Intel)** | [Apple Silicon (`arm64.dmg`)](https://github.com/mjyoke1111/EasyPlay/releases/download/v3.9.10/easyPLAY-3.9.10-mac-arm64.dmg) · [Intel (`x64.dmg`)](https://github.com/mjyoke1111/EasyPlay/releases/download/v3.9.10/easyPLAY-3.9.10-mac-x64.dmg) | Native `darwin-arm64` & `darwin-x64` Rust N-API accelerators |
| **Linux (`x64` & `arm64`)** | [`x86_64.AppImage`](https://github.com/mjyoke1111/EasyPlay/releases/download/v3.9.10/easyPLAY-3.9.10-linux-x86_64.AppImage) · [`amd64.deb`](https://github.com/mjyoke1111/EasyPlay/releases/download/v3.9.10/easyPLAY-3.9.10-linux-amd64.deb) · [`arm64.AppImage`](https://github.com/mjyoke1111/EasyPlay/releases/download/v3.9.10/easyPLAY-3.9.10-linux-arm64.AppImage) · [`arm64.deb`](https://github.com/mjyoke1111/EasyPlay/releases/download/v3.9.10/easyPLAY-3.9.10-linux-arm64.deb) | Electron + native Rust N-API (`linux-x64` & `linux-arm64`), headless-safe Tray |
| **Android Phone · TV · Fire TV** | [`EasyPlay.apk`](https://github.com/mjyoke1111/EasyPlay/releases/download/v3.9.10/EasyPlay.apk) *(or [Latest Releases](https://github.com/mjyoke1111/EasyPlay/releases/latest))* | Signed universal phone + Leanback TV APK with **automatic in-app update alerts**, **native Media3 ExoPlayer** (PCM DSP + GPU color filters + Chromecast mDNS + clean PiP), DV→HDR10 fallback, 174k+ HaGeZi adblock, on-device HLS/MP4 downloads, pooled `NativeSiteEngine` & LAN `StremioHost` |
| **Samsung TV (Tizen 5.0–10.0)** | [`EasyPlay-Tizen.wgt` (Apps2Samsung BYO)](https://github.com/mjyoke1111/EasyPlay-Tizen/releases/latest) · [`EasyPlay.wgt`](https://github.com/mjyoke1111/EasyPlay/releases/download/v3.9.10/EasyPlay.wgt) | Classic `file://` ES2017 IIFE (`686 KB` BYO), standalone HTTP addons, AIOMetadata, IPTV & QR pair |
| **LG TV (webOS 4–24)** | [`app.easyplay.tv_3.9.10_all.ipk`](https://github.com/mjyoke1111/EasyPlay/releases/download/v3.9.10/app.easyplay.tv_3.9.10_all.ipk) · [`easyplay-webos.zip`](https://github.com/mjyoke1111/EasyPlay/releases/download/v3.9.10/easyplay-webos.zip) | Classic `file://` ES2017 IIFE (`webOSSystem` + `PalmSystem`), ready for `ares-install` |
| **iOS & iPadOS** | [`EasyPlay-ios-simulator.zip`](https://github.com/mjyoke1111/EasyPlay/releases/download/v3.9.10/EasyPlay-ios-simulator.zip) · Safari PWA | Capacitor Xcode project (`NativeAvPlayer`, CoreImage/Metal filters, HLS Quality selector, AirPlay 2, `NWBrowser` Bonjour) or installable PWA |
| **Self-Hosted Server / Docker** | [`ghcr.io/mjyoke1111/easyplay`](https://github.com/mjyoke1111/EasyPlay/pkgs/container/easyplay) · [`docker-compose.yml`](docker-compose.yml) · [`Dockerfile`](Dockerfile) | Multi-arch (`linux/amd64`, `linux/arm64`) — Node + 34-op Rust N-API + Chromium + `tini` + `/stremio/*` |
| **Integrity Checksums** | [`SHA256SUMS.txt`](https://github.com/mjyoke1111/EasyPlay/releases/download/v3.9.10/SHA256SUMS.txt) | Unified SHA-256 checksums for all release assets + standalone Rust `.node` prebuilds |

<a id="stores"></a>

### Available on Every Store — Auto-Published on Every Tag Push

Every `v*` tag push runs `release.yml` → `publish-stores` automatically (full matrix in [docs/PACKAGING.md](docs/PACKAGING.md)):

| Store / Package Manager | Command / Link | Automation |
| :--- | :--- | :--- |
| **Obtainium** (Android) | [Get it on Obtainium](https://apps.obtainium.imranr.dev/redirect?r=obtainium://app/%7B%22id%22%3A%22app.easyplay.mobile%22%2C%22url%22%3A%22https%3A%2F%2Fgithub.com%2Fmjyoke1111%2FEasyPlay%22%2C%22author%22%3A%22mjyoke1111%22%2C%22name%22%3A%22easyPLAY%22%7D) | Auto-tracks every GitHub Release `EasyPlay.apk`; crowdsourced directory PR opens once ≥100 stars & ≥8 months |
| **Komi Store** (Android · Win · macOS · Linux) | Search **easyPLAY** or open `mjyoke1111/EasyPlay` in Komi Store | Topics + `POST /v1/repo/mjyoke1111/EasyPlay/refresh` on every release |
| **WinGet** (Windows) | `winget install --id mjyoke1111.easyPLAY -e` | Manifest PR to `microsoft/winget-pkgs` on every release (one-time CLA comment needed on first PR) |
| **Homebrew** (macOS) | `brew install --cask mjyoke1111/easyplay/easyplay` | Tap `Casks/easyplay.rb` updated on every release (upstream `homebrew-cask` needs one human-template PR) |
| **Scoop** (Windows) | `scoop bucket add mjyoke1111 https://github.com/mjyoke1111/scoop-bucket && scoop install easyplay` | Bucket `bucket/easyplay.json` updated on every release |
| **AUR** (Arch Linux) | `yay -S easyplay-bin` | Auto-pushed when `AUR_SSH_PRIVATE_KEY` is configured |
| **AppImageHub** (Linux) | [AppImage catalog PR](https://github.com/AppImage/appimage.github.io) | One-time automatic PR; catalog tracks release channel |
| **Docker Hub** (mirror) | `docker pull docker.io/mjyoke1111/easyplay:latest` | Mirrors GHCR multi-arch image when Docker Hub secrets are configured |
| **Chocolatey** (Windows) | `choco install easyplay` | Auto-packed & pushed when `CHOCOLATEY_API_KEY` is configured |
| **Google Play** (Android) | [Play Console](https://play.google.com/console) | Auto-uploads `EasyPlay.apk` to production when `GOOGLE_PLAY_SERVICE_ACCOUNT_JSON` is configured |

> **Morphe is not an app store** — it is a ReVanced-style APK patcher for YouTube/YouTube Music/Reddit (`morphe.software`), so easyPLAY is not published there.

---

## Why easyPLAY? (2026 Ultimate 8-App Comparison)

Most players lock you into a paid subscription, a single OS, fragile community scrapers, or zero IPTV/local media support. **easyPLAY** unites **Multi-Debrid Cloud**, **Stremio/Nuvio addons**, **TiviMate-grade IPTV + Multi-View**, **zero-transcode Local Media**, and a **34-op Rust Hyper-Engine** across **every screen** — 100% free and MIT open source:

| Capability | **easyPLAY v3.9** | **DebridStream** | **Nuvio** | **Stremio v5** | **CloudStream 3** | **AnantPlay** | **Syncler+** | **Omni** |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **Cost & License** | ✅ **100% Free · MIT** | ❌ Paid sub | ✅ Free (GPLv3) | ⚠️ Free / paywalled sync | ✅ Free (GPL) | ⚠️ Closed | ❌ Paid sub | ⚠️ Proprietary |
| **Desktop (`Win · macOS arm64+x64 · Linux x64+arm64`)** | ✅ Native Electron + **34-op Rust** | ❌ | ⚠️ Alpha | ✅ Native | ❌ Emulator | ⚠️ Runner | ❌ | ❌ |
| **Android Phone · Android TV · Fire TV** | ✅ **Media3 ExoPlayer** + **DV Fallback** + 174k adblock + DL | ✅ Native APK | ✅ Native APK | ✅ Official | ✅ Native APK | ✅ ExoPlayer | ✅ Android TV | ❌ |
| **Samsung Tizen (5.0–10.0) & LG webOS (4–24)** | ✅ **< 800 KB** (`680 KB` BYO) cold-boot JS standalone `file://` + BYO + pre-paint 60fps + Magic Remote | ❌ | ⚠️ Sideload | ✅ Store | ❌ | ❌ | ❌ | ❌ |
| **iOS / iPadOS & Web / Installable PWA** | ✅ `AVPlayer` + AirPlay 2 + Full PWA | ❌ | ⚠️ Sideload | ⚠️ Web / IPA | ❌ | ❌ | ❌ | ✅ Apple TV/iOS |
| **Native Multi-Debrid Cloud (`RD · TB · AD · PM`)** | ✅ **Built-in Free** (`#/debrid` + Tier-0 race + `3.06×` Rust matcher) | ✅ Paid | ⚠️ Partial | ❌ Addon only | ❌ | ❌ | ✅ Paid | ⚠️ Debridio |
| **Smart Auto-Play Profiles + Dolby Vision Fallback** | ✅ Res cap + **DV→HDR10/SDR** + max GB + audio | ✅ Built-in | ⚠️ Basic | ❌ | ⚠️ Basic | ❌ | ✅ Paid | ⚠️ Basic |
| **Customizable Home Rows + Multi-Profiles + Kids** | ✅ Reorder/toggle rows + 8 profiles + Kids Mode | ✅ Profiles | ✅ Free | ❌ Single profile | ⚠️ Local only | ❌ | ⚠️ Paid | ⚠️ Varies |
| **34-Op Rust N-API + 0-RTT Range-Coalescing Proxy** | ✅ **`195.8×` IPTV · `0.76 ms` Home · `6.64 ms` 0-RTT** | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ |
| **50k–100k IPTV + 24h EPG Grid + 2×2 Multi-View** | ✅ **Built-in** (M3U / Xtream / Stalker) | ❌ | ⚠️ Addon | ⚠️ Addon only | ⚠️ Basic | ✅ Built-in | ❌ | ⚠️ IPTV fork |
| **Watch Party + Cinema DSP + Local Media Library** | ✅ Watch Party Lounge (6 Pinchable Shapes, Contour-Wrapping Bars, Side-Edge Stash Tab, Voice Halo, Directional Handles, SVG Icons/Reactions, Queue, Polls, 4 Themes) + Web Audio DSP + Zero-transcode | ❌ | ❌ | ❌ | ⚠️ Party only | ❌ | ❌ | ❌ |
| **Stremio Addons + Nuvio JS Plugins + `/stremio/*` Host** | ✅ **1-Click Stremio (`infoHash`→Debrid) + Sandboxed Nuvio JS + Host** | ❌ | ✅ Client + JS | ✅ Ecosystem | ❌ | ❌ | ❌ | ⚠️ Partial |
| **Bidirectional Trakt/Simkl + MDBList + Calendar** | ✅ Full pull/push + 8-source ratings + Calendar | ✅ Trakt | ✅ Trakt/Simkl | ⚠️ Scrobble | ⚠️ Basic | ❌ | ✅ Trakt | ⚠️ Basic |
| **Zero Mandatory Account + Account-Free QR/LAN Sync** | ✅ `/api/sync` + 6-digit QR Quick-Pair | ❌ Account | ⚠️ Tracker sync | ❌ Account req. | ❌ No sync | ❌ No sync | ❌ Account | ❌ |
| **Built-In P2P BitTorrent Streaming** | ❌ *(HTTP / Debrid / Addons / Local only)* | ❌ | ❌ | ✅ Built-in P2P | ❌ | ❌ | ❌ | ❌ |

### Measured Performance (`v2.7.0` → `v3.9.10`)

Verified continuously across **4 Core CI jobs, 7 Real OS Emulator E2E jobs, and 13-Surface Autonomous End-User QA (`18` personas) on GitHub Actions** and **18 automated gates on Linux x86_64** (`8 vCPU`, Node `22`, Linux `6.6`, **all 30/30 threshold gates**) with the **34-Op FastAnything Rust N-API Hyper-Engine** (`lto = "fat"`, **`124/124`** Rust unit tests, `0` `cargo clippy --all-targets -- -D warnings`, **`50,000+`**-case scalable randomized Rust-vs-JS parity fuzz with `0` panics, **`83/83`** core, **`43/43`** desktop, **`100/100`** UI, **`234/234`** server + Ponytail red-team security & Watch Party Lounge tests in both native Rust and `EASYPLAY_DISABLE_NATIVE=1` pure-JS modes, **`14`** Android JVM JUnit 4 test classes / **`94`** tests + SDK 34 APK + `aapt2` Leanback verification, and **`7/7`** live security & concurrency stress suite):

| Metric | Baseline / Pure JS | **`v3.9.10` Verified (34-Op Rust N-API)** | Speedup / Delta |
| :--- | ---: | ---: | ---: |
| **IPTV EPG 1,000 channel zaps (`epgNowNextNative`, 500k progs)** | `44,737 ms` *(linear)* | **`5.45 ms`** (`5.45 µs/zap`, `1,000/1,000` hits) | **`8,209×` faster** |
| **`/api/home` pre-compressed Brotli p50 & ETag 304** | `1,221.4 ms` / `349.7 KB` *(v2.7)* | **`0.763 ms` (`0.681 ms` 304) / `5.48 KB` `br`** | **`1,601×` faster · `-98.4%` bytes** |
| **50 MB XMLTV Channel ID Scan (`epgChannelIdsNative`, Op #31)** | `89.45 ms` *(JS regex)* | **`0.111 ms`** (`500` channels, 100% parity) | **`808.4×` faster** |
| **100k IPTV Health-Masked Queries (`hideOffline` / `workingOnly`)** | `251.91` / `201.43 ms` *(JS)* | **`0.76 ms` / `0.71 ms`** *(Rust arena bitmask)* | **`331.2×` / `284.4×` faster** |
| **100,000-channel IPTV Inverted Arena (50 multi-facet queries)** | `148.23 ms` *(naive linear)* | **`0.76 ms`** (`15.2 µs/query`, 100% parity) | **`195.8×` faster** |
| **10,000-title Off-V8-Heap Search Corpus (40 fuzzy queries)** | `46.17 ms` JS / `127.68 ms` batch | **`1.639 ms`** (`3.46 ms` load, 100% parity) | **`28.2×` vs JS · `77.9×` vs batch** |
| **500k XMLTV EPG load (500 ch, off-heap Rust arena)** | `3,519.8 ms` / `+464.7 MB` V8 | **`347.5 ms` / `+0.01 MB` V8 heap** *(Rust)* | **`10.1×` faster · `~0 MB` V8 GC** |
| **Rust FxHash `DomainArenaSet` (174,792 HaGeZi domains, 100k)** | `822.7 ms` / `19.8 MB` V8 | **`37.6 ms` load / `0.00 MB` V8 · `517 ns/lookup`** | **`21.9×` load · `0 MB` V8 GC** |
| **128 MB Parallel 4-Conn Range Proxy (48×2 MB seeks + 8 conc.)** | `8` uncoalesced origin reqs | **`245.85 MB/s` · `98.2%` hit · `7.00 ms` seek · `0` target** | **Zero-rebuffer 4K REMUX streaming** |
| **0-RTT Speculative Stream Pre-Warm (`proxy.prewarmStream`, 2 MB)** | `17.36 ms` cold start p50 | **`6.64 ms` warm start (`0` origin reqs, `6/6` hits)** | **`2.61×` faster stream start** |
| **Fused HLS Rewrite+Extract (Op #30) · SRT · ASS (`5k` cues)** | `7.74` / `4.05` / `9.05 ms` *(JS)* | **`1.66 ms` HLS · `1.09 ms` SRT · `1.96 ms` ASS** | **`4.66×` · `3.73×` · `4.61×` faster** |
| **Batch Stremio (#28) · ScoreRank (#29) · Fused SubSync (#32)** | `2.52` / `0.96` / `64.24 ms` *(JS)* | **`1.20` / `0.79` / `28.77 ms`** (`10 ms` err) | **`2.11×` · `1.21×` · `2.23×` faster** |
| **Single-Pass HLS/DASH Probe (Op #33 · `120×`) · Debrid Match (Op #34 · `1,200×`)** | `4.35` / `1.96 ms` *(JS)* | **`1.05` / `0.64 ms`** (`100%` parity) | **`4.16×` · `3.06×` faster** |
| **Smart TV Cold-Boot JS Bundle (`EasyPlay-BYO.wgt`)** | `2.5–6 MB` typical TV apps | **`645 KB` BYO / `679 KB` std (`file://` ES2017 IIFE + lazy `vendor/*.js`)** | **Tizen 5.0–10.0 & webOS 4–24 verified (< 800 KB)** |

> Reproduce all 18 benchmarks & 30 regression thresholds locally with `npm run bench -- --check-thresholds` (or run all 18 gates end-to-end via `python3 scripts/colab-full-test.py`).

### Verified on 7 Real OS Emulators & End-User Journeys (`emulator-e2e.yml`)

Unlike apps tested only in mocks, every change to **easyPLAY** is verified end-to-end inside **real hardware-accelerated operating systems** on GitHub Actions ([`.github/workflows/emulator-e2e.yml`](.github/workflows/emulator-e2e.yml) · full breakdown in [docs/TESTING.md](docs/TESTING.md)):

| Platform | Real OS / Harness | What Is Verified Automatically |
| :--- | :--- | :--- |
| **Android 14 Phone** | KVM Android 14 (API 34) Emulator | APK install, `LocalProxyServer` `/api/health`, WebView `Sec-Fetch-Site: cross-site` `/api/fetch`, live IMDS SSRF `403`, `StremioHost`, valid & malicious `stremio://`/`nuvio://` intents, 0 crashes/ANRs |
| **Android TV 14 Leanback** | KVM Android TV Emulator | Leanback TV launcher, live proxy + SSRF `403`, hardware D-Pad navigation, 10-foot screenshots, 0 crashes/ANRs |
| **Samsung Tizen 10.0 OS** | Official Tizen Studio 6.1 + KVM `TIZEN-10.0-Emulator` | Signs & installs unmodified `EasyPlay.wgt` & `EasyPlay-BYO.wgt`, launches `EasyPlayTV.EasyPlay` in Chromium EFL WRT, D-Pad & 1080p screenshots |
| **LG webOS 2.28.0 TV OS** | Official LG webOS OSE `qemux86-64` KVM (`virtio-vga-gl`) | `ares-package` + `ares-install` `.ipk`, live `WebAppManager` CDP verification (`window.webOS`, `webOSSystem`, `PalmSystem`, `.is-tv`, `overflowX: 0`) & QMP D-Pad |
| **Windows Desktop** | Native `windows-latest` + `win32-x64` Rust N-API | Live Electron desktop GUI, `contextIsolation`, SSRF IPC block, `SITE_PARTITION` loopback block & live HLS capture (16 checks) |
| **macOS Desktop & iOS Simulator** | `macos-15-intel` (`x64`) + Xcode iOS 18.x Simulator | macOS Electron + `darwin-x64` Rust (16 checks; `release.yml` ships both `arm64` & `x64`); Release iOS `App.app`, live `LocalIosProxy` `/api/health` + SSRF `403`, deep-links, 0 `.ips` crashes |
| **Smart TV `file://`, Web, Mobile & Journeys** | Chromium + Playwright (`ubuntu-latest`) | **25** TV `file://` checks, **6** end-user UX journeys (OpenSubtitles v3, 1-click `#/import` → Debrid `infoHash` + sandboxed Nuvio JS, themes/RTL, Profiles/Kids, IPTV, Standalone), **158** Web/Mobile checks & **18** live media checks |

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
    tizenStd["Samsung TV Tizen 5.0-10.0 (EasyPlay.wgt · Direct Sideload)"]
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

<p align="center">
  <img src="docs/assets/brand/poster.png" alt="easyPLAY architecture overview" width="100%">
</p>

> **Contributors & AI agents:** Read [AGENTS.md](AGENTS.md) and [CONTRIBUTING.md](CONTRIBUTING.md) for the monorepo topology, multiplatform invariants, and sequential verification playbook.

---

## Use easyPLAY inside Stremio & Nuvio

### Option 1 — Self-Hosted Stremio & Nuvio Addon *(Runs on Your Own Device — Zero Shared API)*
Every user runs **easyPLAY** on their **own** PC (Desktop app / `npm run server`), Docker host, or personal VPS — nothing hits a shared maintainer server:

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
Samsung Tizen and LG webOS work **100% standalone** with any direct HTTP **Stremio / Nuvio stream addon** (`https://…/manifest.json`, `stremio://…`, or `nuvio://…`), up to 24 stream / 16 catalog / 8 parallel subtitle addons, **AIOMetadata** catalogs + `/platform/*` hubs, **IPTV** (M3U / Xtream / Stalker), and **1-URL universal bundle import** — no PC required. For sandboxed Nuvio JS scraper plugins, Debrid `infoHash` auto-resolution, browser-based web sources, WARP routing, or Rust-accelerated audio subtitle auto-sync, optionally pair the TV via 6-digit QR code with an easyPLAY PC/Docker server or Android phone on the same Wi-Fi.

---

## Feature Map

Everything below works across screens. Because a Smart TV cannot host a full Chromium browser, an optional paired easyPLAY server can host one for it and stream both picture and extracted video back to the living room.

| Feature | Desktop (Electron) | Web · Samsung · LG · Phone |
| :--- | :---: | :---: |
| **Live Pre-Play Multi-Source Picker** (`4K`/`1080p`/`720p` chips) + Smart Auto-Best parallel racing | ✅ Electron tabs + HTTP | ✅ Android native + server + HTTP |
| **Self-healing mid-stream mirror failover** & binge Up Next countdown | ✅ | ✅ |
| **Persistent Player Sleep Timer** (15/30/45/60/90m + end-of-episode + live HUD badge) | ✅ | ✅ |
| **Auto-Skip Intro / Recap toggle** + live stream telemetry badge (quality / protocol / host) | ✅ | ✅ |
| **Quick subtitle timing bar** (`-0.5s` / `0s` / `+0.5s`) + **2.23× fused VTT SubSync (`10 ms` err)** | ✅ Native Rust bundled | ✅ Via paired server |
| **Surprise Me** instant random discovery + 1-URL universal bundle importer | ✅ | ✅ |
| Site browser: real ad-blocked browser, pop-ups denied, loopback-isolated, engine-driven | ✅ Own window | ✅ Android WebView + server |
| TV cursor & focus mode, modal D-pad traps, hold-OK menus, Firestick / Tizen / webOS keys | ✅ | ✅ |
| Player engines: HLS · DASH · MP4 · MPEG-TS with live FPS & bitrate stats | ✅ | ✅ |
| Quality, audio language memory, SUB/DUB, speed, volume + dialog boost, zoom, PiP, AirPlay | ✅ | ✅ |
| Subtitles: site tracks, OpenSubtitles/SubDL/Subsource/TheSubtitleDB/addons, styling (`±15s`) | ✅ | ✅ |
| Resume per stream **and** per title, synced across devices without accounts | ✅ | ✅ |
| IPTV: M3U · Xtream · Stalker, XMLTV EPG now/next, health check, channel zapper, sports hub | ✅ | ✅ |
| Downloads: queue, pause/resume, 1–8 connections, `.ts` → MP4 | ✅ | ✅ Server-side |
| Casting: Chromecast + DLNA + AirPlay (Safari/iOS) + easyPLAY remote control | ✅ | ✅ Via server / AirPlay |
| Proxy & Security: HTTP/SOCKS5, Cloudflare WARP, 6-digit QR pairing & LAN Access PIN | ✅ | ✅ Server-side |
| Trackers: Trakt · Simkl · AniList · MyAnimeList · PunchPlay | ✅ | ✅ Server-side |
| Universal Stremio/Nuvio HTTP addons (24 stream / 16 catalog / 8 sub), Debrid `infoHash` auto-resolve & sandboxed Nuvio JS plugins | ✅ Full (`infoHash` + JS sandbox) | ✅ HTTP/Catalog/Subs standalone · JS via server |
| 6 cinema themes × 6 accents (incl. OLED Black & Daylight), density & 5% TV overscan | ✅ | ✅ |
| **34-Op FastAnything Rust N-API Hyper-Engine** (`8,209×` EPG zaps, `808.4×` XMLTV IDs, `195.8×` 100k IPTV, `4.16×` manifest probe, `3.06×` Debrid match, `245.85 MB/s` proxy, pure-JS fallback) | ✅ Bundled per OS/arch | ✅ Via paired server |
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
# easyPLAY server
#   On this PC:    http://localhost:8085
#   On TV/phone:   http://192.168.x.x:8085
```

Open that URL (or scan the QR code in Home / **Settings → Connection**) from any phone, tablet, or TV browser, or install one of the native TV/mobile packages below.

## TV Packages

```bash
npm run build:tizen   # → EasyPlay.wgt (sign with Tizen Studio, install via `tizen install`)
npm run build:webos   # → easyplay-webos/ (`ares-install`, or `ares-package` for the store)
```

- Addons, Multi-Debrid, Nuvio JS Plugins & IPTV: [docs/ADDONS-AND-DEBRID.md](docs/ADDONS-AND-DEBRID.md)
- Self-hosting (Docker, VPS, Home PC): [docs/SELF-HOSTING.md](docs/SELF-HOSTING.md)
- Smart TV packaging, certificates & BYO builds: [docs/BUILD-TV.md](docs/BUILD-TV.md) · [docs/TV-VERIFY.md](docs/TV-VERIFY.md)
- Android / Fire TV & iOS native architecture: [docs/MOBILE.md](docs/MOBILE.md)
- Testing, benchmarks & 7 real OS emulators: [docs/TESTING.md](docs/TESTING.md) · [docs/ROADMAP.md](docs/ROADMAP.md)
- Server REST/WS API & environment variables: [docs/API.md](docs/API.md)
- System architecture, packaging & verification status: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) · [docs/PACKAGING.md](docs/PACKAGING.md) · [docs/STATUS.md](docs/STATUS.md)
- Support & troubleshooting: [SUPPORT.md](SUPPORT.md) · Release history: [CHANGELOG.md](CHANGELOG.md)

---

## Commands

| Command | What it does |
| :--- | :--- |
| `npm run build` | Build all packages (`core`, `server`, `ui`) |
| `npm run build:native` | Build optional 34-op FastAnything Rust N-API engine (`packages/server/dist/native/easyplay-native.<os>-<arch>.node`) |
| `npm test` | Unit + integration tests (core + server + desktop + ui; native Rust & pure-JS parity) |
| `npm run typecheck` | TypeScript check across workspaces |
| `npm run bench` | Run the 34-op Rust vs pure-JS benchmark suite (`-- --check-thresholds` enforces 30 regression thresholds) |
| `npm run smoke:site` | End-to-end: fixture site → server engine → real UI in Chromium (158 Web & 12-route Mobile checks) |
| `npm run smoke:journeys` | End-user UX journeys: live OpenSubtitles v3, 1-click `#/import` → Debrid `infoHash` + Nuvio JS, themes/RTL, Profiles/Kids, IPTV, Standalone |
| `npm run smoke:desktop` | Live Electron Desktop GUI, security isolation & HLS capture suite (16 checks) |
| `npm run smoke:live` | Live internet checks: real HLS ladder, DASH, MPEG-TS, download, `<video>` adblock & M3U (18 checks) |
| `npm run smoke:tv` | Smart TV `file://` bundle & living-room D-pad smoke test (25 checks) |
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
packages/server/native  optional 34-op FastAnything Rust N-API crate (inverted IPTV/search/EPG/blocklist arenas, HLS/MPD/VTT/SRT/ASS, SubSync)
packages/ui             single React + Vite app for Web, PWA, Desktop, Android, iOS, Tizen & webOS (7 languages, D-pad)
packages/desktop        Electron shell: in-process server, native site window, system tray, deep links
packages/mobile         Capacitor Android (Phone/TV/Fire TV: NativeExoPlayer, LocalProxyServer, NativeSiteEngine, StremioHost, NativeCast, AppUpdater) & iOS
packages/tizen          Samsung TV config.xml manifest (Tizen 5.0–10.0)
packages/webos          LG TV appinfo.json manifest & splash (webOS 4–24)
scripts/                TV packaging, native Rust builder, verification, E2E smoke & version/doc guards
docs/                   architecture, TV/mobile/desktop packaging, self-hosting, brand kit & UI captures
```

## Contributing & Community

Contributions are welcome! Please read [CONTRIBUTING.md](CONTRIBUTING.md), [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md), and [AGENTS.md](AGENTS.md) before opening a pull request. Need help or troubleshooting? See [SUPPORT.md](SUPPORT.md) or [GitHub Discussions](https://github.com/mjyoke1111/EasyPlay/discussions). Report security issues responsibly via [SECURITY.md](SECURITY.md).


## Support

<p align="center">
  If <strong>easyPLAY</strong> saves you time, consider supporting ongoing development:
</p>
<p align="center">
  <a href="https://buymeacoffee.com/mjyoke1111" target="_blank" rel="noopener noreferrer">
    <img src="https://cdn.buymeacoffee.com/buttons/v2/default-yellow.png" alt="Buy Me a Coffee" height="48">
  </a>
</p>

## License & Attribution

**easyPLAY** is an independent **MIT-licensed** open-source multiplatform media player. See [LICENSE](LICENSE) and [NOTICE.md](NOTICE.md).

> **Trademark Notice:** Streaming service and studio logos displayed for catalog identification (Netflix, Prime Video, Disney+, HBO Max, Apple TV+, Paramount+, Crunchyroll, Hulu, Peacock, Hotstar+, ZEE5, and studio marks) are trademarks of their respective owners and are used solely for nominative identification with no affiliation or endorsement.
