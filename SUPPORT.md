# Support & Troubleshooting

Thank you for using **easyPLAY**! Use the guide below to find answers fast or get help from the community.

---

## Quick Self-Help & Documentation

Before opening a new thread, check our dedicated guides:

| Topic | Guide |
| :--- | :--- |
| **Multi-Debrid, Stremio Addons, Nuvio JS Plugins & IPTV** | [docs/ADDONS-AND-DEBRID.md](docs/ADDONS-AND-DEBRID.md) |
| **Self-Hosting, Docker Compose, LAN PIN & HTTPS Tunnels** | [docs/SELF-HOSTING.md](docs/SELF-HOSTING.md) |
| **Samsung Tizen (Apps2Samsung / Tizen Studio) & LG webOS** | [docs/BUILD-TV.md](docs/BUILD-TV.md) · [docs/TV-VERIFY.md](docs/TV-VERIFY.md) |
| **Android Phone, Android TV, Fire TV & iOS / iPadOS** | [docs/MOBILE.md](docs/MOBILE.md) |
| **HTTP / WebSocket API & Environment Variables** | [docs/API.md](docs/API.md) |
| **Architecture & Platform Capabilities** | [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) |
| **Testing, Benchmarks & 7 Real OS Emulators** | [docs/TESTING.md](docs/TESTING.md) |
| **Release Notes & Version History** | [CHANGELOG.md](CHANGELOG.md) |

---

## Common Troubleshooting

- **Smart TV cannot reach your PC / Docker server:**
  - Confirm both devices are on the same Wi-Fi/subnet.
  - On Docker, `docker-compose.yml` binds `127.0.0.1:8085` by default for safety — change the port mapping to `0.0.0.0:8085:8085` **and** set `EASYPLAY_PIN`.
  - On Windows/macOS/Linux, allow inbound TCP port `8085` through the local firewall.
- **1-click `stremio://` or `nuvio://` install link copies instead of opening:**
  - Stremio and Nuvio require HTTPS for one-tap remote installs. Run `npm run tunnel` or put easyPLAY behind a TLS reverse proxy with `TRUST_PROXY=1`.
- **Dolby Vision playback shows green/purple tint on Android / Fire TV or older displays:**
  - Enable **Avoid Dolby Vision (HDR10 / SDR fallback)** under **Settings → Player → Smart Auto-Play Profile**.
- **Samsung TV `tizen install` fails with certificate/DUID error:**
  - Re-register your TV's DUID in Tizen Studio Certificate Manager using a standard public Samsung distributor certificate, or install via **Apps2Samsung** from [`mjyoke1111/EasyPlay-Tizen`](https://github.com/mjyoke1111/EasyPlay-Tizen).
- **Docker server reports "no stream found" on browser-based sources:**
  - Ensure the container has at least **1–2 GB RAM** and `--shm-size=1g` (`shm_size: 1gb` in `docker-compose.yml`), and verify `/api/health` reports `"siteEngine": true`.

---

## Where to Ask or Report

- **Questions, setup help, and showcase:** [GitHub Discussions](https://github.com/mjyoke1111/EasyPlay/discussions)
- **Reproducible bugs:** [Open a Bug Report](https://github.com/mjyoke1111/EasyPlay/issues/new?template=bug_report.yml) *(redact any private URLs, Debrid keys, playlist tokens, or LAN PINs before posting)*
- **Feature requests:** [Open a Feature Request](https://github.com/mjyoke1111/EasyPlay/issues/new?template=feature_request.yml)
- **Security vulnerabilities:** **Never** open a public issue. Report privately via [GitHub Security Advisories](https://github.com/mjyoke1111/EasyPlay/security/advisories/new) — see [SECURITY.md](SECURITY.md).

> **Bring Your Own Sources (BYOS):** easyPLAY does not host, bundle, or provide third-party media streams, IPTV playlists, or Debrid accounts. Support covers the easyPLAY software itself, not third-party content providers.
