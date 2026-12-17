# Server HTTP API, WebSocket & Environment Reference

This reference documents the self-hosted `@easyplay/server` HTTP REST API, WebSocket protocol (`/ws`), Stremio/Nuvio addon endpoints (`/stremio/*`), security boundaries, and environment variables.

Default listen address: **`http://0.0.0.0:8085`** (in `docker-compose.yml`, port binding defaults safely to **`127.0.0.1:8085`**).

---

## 1. Authentication, CORS & Security Headers

- **PIN Protection (`EASYPLAY_PIN` or Settings → Connection):** When set, all non-localhost HTTP requests require `X-EasyPlay-Pin: <pin>` (or `?pin=<pin>` query parameter), and WebSocket connections require `?pin=<pin>`. Direct loopback (`127.0.0.1` / `::1`) remains exempt for local desktop/container ergonomics.
- **PIN-Exempt Discovery & Pairing Routes:** `GET /api/health`, `GET /api/discover`, `POST /api/auth/verify`, `POST /api/pair/start`, `GET /api/pair/status/:code`, and `GET /pair` (pairing PIN attempts are rate-limited and lock out after 5 wrong guesses).
- **Smart TV CORS + Private Network Access:** Every route emits `Access-Control-Allow-Origin: *` and `Access-Control-Allow-Private-Network: true` so `file://` Smart TVs (`Origin: null`) connect seamlessly; `OPTIONS` preflight requests return `204` before PIN checks.
- **SSRF & Sandbox Hardening:** `/api/proxy` and outbound fetchers enforce DNS-pinned SSRF checks blocking cloud IMDS (`169.254.*`, `metadata.google.internal`, `fd00:ec2::254`), `0.0.0.0`, and remote-client loopback access (unless `EASYPLAY_ALLOW_LOOPBACK_PROXY=1`); proxied payloads emit `Content-Security-Policy: sandbox` and strip `Cookie`/`Authorization` across host redirects.

---

## 2. REST API Endpoints

### Health, Discovery, Telemetry & Pairing

| Method & Path | Purpose |
| :--- | :--- |
| `GET /api/health` | Server health, version, `siteEngine` availability, native Rust accelerator status |
| `GET /api/discover` | LAN discovery metadata (`urls`, `stremioUrl`, `pinRequired`, `capabilities`) |
| `GET /api/perf` | Live 34-op Rust N-API telemetry, proxy hit rate/coalescing, IPTV/EPG/search arena stats |
| `GET /api/update` | Check latest GitHub release tag (`?force=1` to bypass cache) |
| `POST /api/auth/verify` | Verify a LAN Access PIN |
| `POST /api/pair/start` | Start a 6-character TV Quick-Pair session (returns `code`, `expiresAt`, `pairUrl`, `qrSvg`) |
| `GET /api/pair/status/:code` | Poll pairing status (`pending` \| `paired` \| `expired`) |
| `POST /api/pair/complete/:code` | Complete pairing from phone/browser (pushes `serverUrl` + optional `pin`) |
| `GET /pair` | Zero-CDN mobile handoff HTML page for QR TV pairing |

### Home, Catalog, Search, Metadata & Sports

| Method & Path | Purpose |
| :--- | :--- |
| `GET /api/home` | Pre-compressed Brotli + ETag `304` Home screen payload (hero, rails, hubs, Continue Watching) |
| `GET /api/catalog/:type/rows` | Category rows for `movie`, `series`, `anime`, etc. |
| `GET /api/catalog/:type/list` | Paginated catalog grid (`?genre=&skip=&limit=`) |
| `GET /api/catalog/:type/meta/:id` | Full title metadata (cast, clearlogo, age certification, episodes) |
| `GET /api/catalog/:type/similar/:id` · `recs/:id` | Similar titles and combined recommendations |
| `GET /api/catalog/search` | Unified parallel search across catalog, Stremio catalog addons, Debrid Cloud, and Local Media |
| `GET /api/catalog/platforms` · `platform/:id/list` · `brands/:platform` | Streaming service & studio hubs |
| `GET /api/catalog/aio/rows` · `POST /api/catalog/aio/validate` | AIOMetadata custom rows and manifest validation |
| `GET /api/mdblist/status` · `ratings/:type/:id` · `lists` · `lists/:id` | 8-source MDBList ratings and custom lists |
| `GET /api/calendar` | Account-free upcoming/airing episode calendar |
| `GET /api/sports/events` · `channels` | Live & upcoming sports events and regional sports channels |

### Sources, Multi-Debrid, Addons, Extraction & Stream Proxy

| Method & Path | Purpose |
| :--- | :--- |
| `GET / POST /api/settings` | Read/update settings (allowlisted; secrets masked on read, preserved when redacted on write) |
| `GET / POST /api/sources` · `DELETE /api/sources/:id` | Manage configured sources |
| `POST /api/sources/import-bundle` | 1-click universal import (Stremio multi-resource, Nuvio JS repo, AIOMetadata, M3U, JSON bundle) |
| `POST /api/stream-addons/probe` | Probe a Stremio/Nuvio addon manifest and measure latency |
| `POST /api/addons/nuvio/probe` · `refresh` | Probe or refresh Nuvio JS scraper plugin repositories |
| `POST /api/addons/catalog/probe` · `GET /api/addons/catalogs` · `items` | Manage and fetch Stremio catalog addon rows |
| `GET /api/debrid/status` · `POST /api/debrid/test` | Multi-Debrid status (masked keys) and credential check |
| `GET /api/debrid/cloud` · `match` · `POST /api/debrid/unrestrict` | List personal Debrid cloud library, match titles/episodes, and unrestrict direct HTTPS links |
| `POST /api/site/race` · `POST /api/prefetch/title` | Race configured addons/plugins/sites in parallel or speculatively pre-warm a title |
| `POST /api/extract` · `/api/extract/resolve` | Tier-0/1 HTTP extraction and stream resolution |
| `GET /api/proxy` | HTTP/2 parallel range-coalescing HLS/DASH/MP4/PNG-TS stream proxy (`?url=&ref=&ua=`) |

### IPTV, EPG, Local Media, Downloads & Subtitles

| Method & Path | Purpose |
| :--- | :--- |
| `GET / POST /api/iptv/playlists` · `DELETE /api/iptv/playlists/:id` | Add, list, and remove M3U / Xtream / Stalker playlists |
| `POST /api/iptv/refresh-all` · `playlists/:id/refresh` | Refresh playlist channel indexes |
| `GET /api/iptv/channels` · `POST /api/iptv/channels/query` | Query up to 100k channels via inverted Rust arena (group, language, country, health mask, fuzzy search) |
| `GET /api/iptv/epg` · `:id/epg/grid` · `:id/epg/search` | Now/Next EPG, 24-hour horizontal timeline grid, and full-text programme search |
| `POST /api/iptv/check` · `working` · `restore` · `GET /api/iptv/offline` | Live channel health checks and working/offline state |
| `GET / POST / DELETE /api/local/folders` · `GET /api/local/items` | Local Media library root management and recursive scanning |
| `GET /api/local/stream/:id` · `sub/:id/:idx` | Zero-transcode RFC 7233 byte-range streaming (`HEAD` + `ETag` `304`) and sidecar WebVTT conversion |
| `GET / POST /api/downloads` · `pause` · `resume` · `convert` | Resumable HLS/DASH/MP4 download queue and `.ts` → MP4 remux |
| `GET /api/subtitles/search` · `proxy` · `:fileId` | Parallel multi-provider subtitle search (OpenSubtitles v3, SubDL, Subsource, TheSubtitleDB, custom addons) |

### Profiles, Library, Sync, Watch Party, Casting & Trackers

| Method & Path | Purpose |
| :--- | :--- |
| `GET / POST / PUT / DELETE /api/profiles` · `POST /api/profiles/activate` | Up to 8 isolated household profiles with Kids Mode (`showAdult` locked off) |
| `GET / POST / DELETE /api/mylist` · `continue` · `resume` · `favorites` · `intros` | Per-profile library, resume positions, favorites, and intro-skip markers |
| `GET /api/watched` · `POST /api/watched/toggle` · `batch` | Watched episode/movie state and Mark Season Watched |
| `GET /api/sync/snapshot` · `POST /api/sync/merge` | Account-free deterministic cross-device library merge |
| `POST /api/party/create` · `GET /api/party/:code` · `POST /api/party/:code/state` | Split-Theatre Watch Party Lounge rooms (custom `roomName`, 4 ambiance themes `cinema`/`living`/`drivein`/`neon`, shared video `queue`, live `poll`, chat history, roster, and strict `hostToken` enforcement unless `allowGuestControl: true`; room `party:lock`/`party:kick`/`party:customize`/`party:queue-*`/`party:poll-*`/`party:typing`/`party:activity` run over `/ws`) |
| `GET /api/clients` · `POST /api/cast-to` · `GET /api/cast/devices` · `POST /api/cast` | Timestamp-preserving screen-to-screen handoff and Chromecast/DLNA casting |
| `GET /api/tracking/status` · `POST /api/tracking/sync` · `mark` | Bidirectional Trakt & Simkl sync + AniList, MyAnimeList, and PunchPlay scrobbling |

### Self-Hosted Stremio & Nuvio Addon (`/stremio/*`)

| Method & Path | Purpose |
| :--- | :--- |
| `GET /stremio/configure` · `/stremio/:config/configure` | Interactive addon configuration & 1-click install page |
| `GET /stremio/manifest.json` · `/stremio/:config/manifest.json` | Stremio & Nuvio addon manifest |
| `GET /stremio/stream/:type/:id` · `/stremio/:config/stream/:type/:id` | Live stream resolution endpoint for external Stremio/Nuvio clients |
| `GET /stremio/qr.svg` | Inline QR SVG for mobile addon installation |

---

## 3. WebSocket Protocol (`/ws`)

Connect to `ws://<host>:8085/ws` (append `?pin=<pin>` when a LAN PIN is active).

- **Server → Client events:** `hello`, `clients` (connected screens), `cast:offer` / `cast:control`, `sync` (cross-device library updates), `downloads` (live progress), and Watch Party Lounge events (`party:sync`, `party:welcome`, `party:history`, `party:chat`, `party:typing`, `party:reaction`, `party:members`, `party:peer-join`, `party:peer-leave`, `party:peer-media`, `party:signal`, `party:settings`, `party:queue`, `party:media-change`, `party:poll`, `party:activity`, `party:kicked`, `party:error`).
- **Client → Server Watch Party Lounge frames:** `party:join`, `party:state`, `party:chat`, `party:typing`, `party:reaction`, `party:signal`, `party:media`, `party:customize` (host `roomName` & `ambiance`), `party:queue-add` / `party:queue-remove` / `party:queue-play`, `party:poll-create` / `party:poll-vote` / `party:poll-close`, `party:activity` (`dice` / `coin` / `pick`), `party:lock`, `party:kick`, `party:leave`.
- **Keepalive:** 15-second ping/pong heartbeat with instant reconnect on network restoration or tab visibility return.
- **Security:** CSWSH origin checks and bounded `maxPayload` + per-socket rate limiting.

---

## 4. Environment Variables

| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `PORT` / `EASYPLAY_PORT` | `8085` | HTTP/WebSocket listening port (`PORT` takes precedence for PaaS hosts) |
| `EASYPLAY_HOST` | `0.0.0.0` | Bind interface (`127.0.0.1` for strictly local operation) |
| `EASYPLAY_PIN` | *(unset)* | Optional LAN Access PIN required for non-localhost clients |
| `EASYPLAY_DATA_DIR` | `~/.easyplay` (`/data` in Docker) | Persistent JSON stores, downloads, and Chromium profile directory |
| `EASYPLAY_LAN_IP` | *(auto-detected)* | Explicit LAN IPv4 advertised to TVs when behind Docker bridge NAT |
| `TRUST_PROXY` | `0` | Set to `1` behind trusted TLS reverse proxies or `cloudflared` tunnels (`X-Forwarded-*`) |
| `EASYPLAY_DISABLE_NATIVE` | `0` | Set to `1` to disable the 34-op Rust N-API accelerator and run pure-JS parity fallback |
| `EASYPLAY_LOCAL_ROOTS` | *(unset)* | Optional comma/path-delimited allowlist restricting Local Media root folders |
| `EASYPLAY_LOG_LEVEL` | `info` | Pino structured log verbosity (`debug`, `info`, `warn`, `error`) |
| `EASYPLAY_BROWSER` | *(auto-detected)* | Explicit Chromium/Chrome executable path for Playwright site engine |
| `PLAYWRIGHT_BROWSERS_PATH` | *(Playwright default)* | Custom Playwright browser cache directory |
| `EASYPLAY_LOW_PROC` | `0` | Set to `1` on constrained hosts to reduce Chromium renderer processes |
| `EASYPLAY_NO_MDNS` | `0` | Set to `1` to disable `_easyplay._tcp.local` mDNS LAN broadcasting |
| `EASYPLAY_NO_WARMUP` | `0` | Set to `1` to skip background startup catalog pre-warming |
| `EASYPLAY_ALLOW_LOOPBACK_PROXY` | `0` | Set to `1` only in isolated test harnesses where remote clients proxy `127.0.0.1` (IMDS stays blocked) |
| `EASYPLAY_ALLOW_PRIVATE_PROXY` | `0` | Set to `1` if `/api/proxy` must fetch private RFC 1918 streams for remote clients |
| `EASYPLAY_INSECURE_TLS` | `0` | Set to `1` only when testing self-signed certificates in isolated lab environments |
| `EASYPLAY_MP4_MIN_BYTES` | `15000000` | Minimum `Content-Length` threshold (bytes) for direct MP4/MKV movie sniffing |
