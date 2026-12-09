# Addons, Multi-Debrid Cloud, Nuvio Plugins & IPTV Guide

**easyPLAY** follows a strict **Bring Your Own Sources (BYOS)** design: it ships with zero media content, zero bundled scrapers, zero mandatory accounts, and zero telemetry. This guide covers how to configure every supported media source cleanly across Desktop, Server/Docker, Android/Fire TV, iOS/iPadOS, Samsung Tizen, LG webOS, and Web/PWA.

---

## 1. Universal 1-Click Import (`Settings → Sources` or Deep-Links)

Paste **any** of the following into **Settings → Sources → Universal Import** (or trigger a 1-click install link from your browser/phone):

| Input Type | Examples | Where It Works |
| :--- | :--- | :--- |
| **Stremio HTTP / Debrid Addon** | `https://addon.example/manifest.json` · `stremio://addon.example/manifest.json` | All 7 platforms (Standalone & Server) |
| **Stremio P2P `infoHash` Addon** | Raw Torrentio / MediaFusion / Comet manifests (no Debrid key inside addon URL) | Auto-resolved via your configured Debrid account on Desktop / Server |
| **Nuvio JS Scraper Plugin Repo** | `https://repo.example/manifest.json` · `providers.json` · `https://github.com/owner/repo` · standalone `.js` · `nuvio://...` | Sandboxed `worker_threads` + VM on Desktop / Server |
| **AIOMetadata Manifest** | `https://aiometadata.example/.../manifest.json` | All 7 platforms (Home rows, clearlogos, cast, `/platform/*` hubs) |
| **Stremio Catalog & Subtitle Addons** | Multi-resource manifests (`stream` + `catalog` + `subtitles` + `meta`) | All 7 platforms (auto-split into every advertised resource) |
| **IPTV Playlist** | `.m3u` / `.m3u8` URL, Xtream Codes credentials, or Stalker Portal | All 7 platforms (100k virtualized list, 24h EPG, 2×2 Multi-View) |
| **1-URL easyPLAY JSON Bundle** | Single hosted JSON configuring all addons, AIOMetadata & playlists at once | All 7 platforms (zero repetitive remote typing on TVs) |

### Supported Capacity Limits

- **Stream addons:** up to **24** (with `↑` / `↓` priority ordering and per-addon health/latency testing)
- **Catalog addons:** up to **16** (`movie`, `series`, `anime`, `tv`, `channel` types + genre default extras + parallel `/api/catalog/search` fan-in)
- **Subtitle addons:** up to **8** parallel Stremio subtitle addons (merged round-robin with OpenSubtitles v3, SubDL, Subsource, and TheSubtitleDB)
- **Nuvio JS plugin repositories:** up to **12** (with per-provider enable/disable toggles and on-demand refresh)

> **Multi-resource protection:** Importing a Stremio addon that advertises both `stream` and `meta` resources will never overwrite an existing custom **AIOMetadata** URL.

---

## 2. Native Multi-Debrid Cloud Manager (`#/debrid`)

Configure your own API token(s) in **Settings → Sources → Multi-Debrid** (keys are stored locally and always masked in API responses):

| Provider | Cloud Library (`#/debrid`) | Instant HTTPS Unrestrict | Tier-0 Cloud Racing | P2P `infoHash` Auto-Resolve |
| :--- | :---: | :---: | :---: | :---: |
| **Real-Debrid** | ✅ | ✅ | ✅ | ✅ |
| **TorBox** | ✅ | ✅ | ✅ | ✅ |
| **AllDebrid** | ✅ | ✅ | ✅ | ✅ |
| **Premiumize** | ✅ | ✅ | ✅ | ✅ |

### How Automatic `infoHash` Resolution Works

1. Add any standard P2P Stremio addon (such as a raw Torrentio, MediaFusion, or Comet manifest) **without** embedding your Debrid API key into third-party hosted URLs.
2. When you open a title, `StreamRacer` parses `infoHash` (40-char hex or 32-char base32), `magnet:` URIs, `fileIdx`, `behaviorHints.filename`, and tracker `sources`.
3. **easyPLAY** resolves the exact video or `SxxExx` episode file directly against your configured Debrid provider(s) using `DebridService.resolveInfoHash()` with a 10-minute bounded TTL cache, inflight coalescing, and automatic temporary-torrent cleanup when uncached.
4. Personal Debrid cloud matches also race at **Tier-0** and appear in **Unified Search (`Ctrl+K`)** and **`#/debrid`**.

---

## 3. Sandboxed Nuvio JavaScript Scraper Plugins

**easyPLAY** natively runs community Nuvio JavaScript scraper repositories (`manifest.json` with `scrapers[]`/`providers[]`, `providers.json`, `github.com/owner/repo` shorthand, `/blob/` links, or standalone `.js` files exporting `getStreams(tmdbId, mediaType, season, episode)` in Hermes global, CommonJS, or ESM formats).

### Isolation & Security Model (`packages/server/src/nuvio-plugin-worker.ts`)

Every plugin execution runs inside a hardened two-layer sandbox:

1. **Dedicated `worker_threads` worker:** Spawned with empty environment (`env: {}`), a **64 MB V8 heap ceiling**, and a hard wall-clock termination timeout so a hung or infinite-loop plugin is terminated cleanly without affecting the server.
2. **Null-prototype `node:vm` context:** Runs with `codeGeneration: { strings: false, wasm: false }`, blocking `fs`, `child_process`, `process.env`, `require()` of Node built-ins, and `constructor.constructor` prototype-chain escapes.
3. **SSRF-guarded networking:** All plugin `fetch()` and `axios` calls route through `assertSafeUrl()` on the host (blocking cloud IMDS `169.254.*`, `fd00:ec2::254`, `localhost`, and private ranges), capped at **12 subrequests** and **2 MB** per response.
4. **Built-in shims:** Provides zero-dependency VM-realm `cheerio` (HTML DOM querying) and `crypto-js` (MD5, SHA-1/256/512, HMAC, PBKDF2, OpenSSL `Salted__` AES) shims automatically.

Enabled Nuvio scrapers race in parallel at `t = 0 ms` alongside your Stremio HTTP addons.

---

## 4. Smart Auto-Play Profiles & Dolby Vision Fallback

Configure **Settings → Player → Smart Auto-Play Profile** to control how **easyPLAY** picks the winning stream automatically:

- **Resolution ceiling:** `4K (2160p)`, `1080p`, `720p`, or `Auto`
- **Avoid Dolby Vision (HDR10 / SDR fallback):** Automatically demotes Dolby Vision streams on displays or devices that show green/purple tint; on **Android / Fire TV**, `NativeExoPlayer` also filters Dolby Vision `MediaCodec` decoders while preserving Dolby Atmos audio passthrough
- **Prefer HDR / Prefer Cached Debrid (`⚡ Cached`):** Ranks cached Debrid streams (`RD+` / `TB+` / `AD+` / `PM+`) ahead of uncached mirrors
- **Max File Size (GB):** Cap remux sizes for slower Wi-Fi or living-room TVs
- **Preferred Audio Language:** Remembers your chosen audio language and `SUB`/`DUB` preference across episodes

---

## 5. 1-URL Universal JSON Bundle Format

Avoid typing multiple URLs on a Smart TV remote by hosting a single JSON file (on a personal gist, private web server, or LAN HTTP share) and pasting its URL into **Settings → Sources**:

```json
{
  "streamAddons": [
    "https://your-stream-addon.example/manifest.json"
  ],
  "catalogAddons": [
    "https://your-catalog-addon.example/manifest.json"
  ],
  "subtitleAddons": [
    "https://your-subtitle-addon.example/manifest.json"
  ],
  "nuvioPlugins": [
    "https://github.com/your-org/your-nuvio-plugins"
  ],
  "aioUrl": "https://your-aiometadata.example/manifest.json",
  "playlists": [
    {
      "name": "My Live TV",
      "url": "https://your-iptv.example/playlist.m3u",
      "epgUrl": "https://your-iptv.example/epg.xml.gz"
    }
  ]
}
```

Every key is optional — include only what you want to import.

---

## 6. Deep-Link Protocol Handlers (`stremio://`, `nuvio://`, `easyplay://`)

All 7 platforms support 1-click protocol links:

- **Desktop (Windows / macOS / Linux):** Registered natively via Electron (`stremio://`, `nuvio://`, `easyplay://`).
- **Android / Android TV / Fire TV:** Registered in `AndroidManifest.xml` and sanitized by `DeepLinkSanitizer.java`.
- **iOS / iPadOS:** Registered in `Info.plist` (`CFBundleURLTypes`) and sanitized in `AppDelegate.swift`.
- **Web / PWA:** Registered via `protocol_handlers` (`web+stremio`, `web+nuvio`) in `manifest.webmanifest` and `#/import?url=...`.

### Security Hardening on Every Deep-Link

All platforms run identical validation rules before accepting an external URL:
- Rejects loopback (`127.0.0.1`, `::1`, `localhost`), cloud IMDS (`169.254.169.254`, `metadata.google.internal`, `fd00:ec2::254`), and link-local hosts.
- Rejects embedded credentials (`user:pass@host`), path traversal (`..`, `%2e%2e`), control characters, and unsafe schemes (`javascript:`, `data:`, `file:`).

---

## 7. Self-Hosted Stremio & Nuvio Addon Endpoint (`/stremio/*`)

Your own **easyPLAY** Desktop app, Docker container, or Android APK can also **act as** a private Stremio & Nuvio stream addon for other apps on your Wi-Fi or over a personal HTTPS tunnel:

- **Configure page (with QR code & quality filters):** `http://<your-host>:8085/stremio/configure`
- **Direct manifest URL:** `http://<your-host>:8085/stremio/manifest.json`
- **HTTPS remote 1-tap installs:** Run `npm run tunnel` (or set `TRUST_PROXY=1` behind Caddy/Nginx/Cloudflare Tunnel) — see [docs/SELF-HOSTING.md](SELF-HOSTING.md).

---

## 8. Live IPTV, 24h EPG Grid & 2×2 Multi-View

1. Open **IPTV** (or **Settings → Sources**) to add **M3U / M3U8**, **Xtream Codes**, or **Stalker Portal** playlists.
2. Attach an optional **XMLTV** URL (`.xml` or `.xml.gz`) for instant Now/Next and the **24-hour horizontal EPG Timeline Grid** — accelerated off-V8-heap by the 32-op Rust N-API engine (`500k` programmes, `1,000` channel zaps in `4.24 ms`).
3. Use **Health Check** to hide offline channels (`hideOffline` / `workingOnly` Rust arena bitmask in `0.60 ms` across 100k channels).
4. Open **`#/multiview`** to watch **2-Up** or **2×2 Split-Screen** live channels simultaneously.
5. On Smart TVs and Android TV, press **`0–9`** on the remote inside the player for direct channel-number zapping or **`Ch+` / `Ch-`** to flip channels.

---

## Related Guides

- [Self-Hosting, Docker & HTTPS Tunnels](SELF-HOSTING.md)
- [Smart TV Installation (Samsung Tizen & LG webOS)](BUILD-TV.md)
- [Android, Fire TV & iOS Guide](MOBILE.md)
- [HTTP / WebSocket API & Environment Reference](API.md)
