# Self-hosting easyPLAY

**easyPLAY** is a **server plus a browser**. The server owns the catalog, the 32-op Rust N-API Hyper-Engine, the site engine (headless Chromium that scrapes the sites you add), the stream proxy, and the `/stremio` addon endpoint. Everything runs on one machine — there is no shared maintainer server and no API key.

## What it needs

| Resource | Minimum | Comfortable |
|---|---|---|
| RAM | **1 GB** | **2–4 GB** |
| CPU | 1 core | 2 cores |
| Disk | 1 GB | 4 GB (Chromium + ffmpeg) |

Chromium is the reason for the RAM floor: roughly 150 MB for the browser process
plus 120–280 MB per open tab. With less than ~1 GB it gets OOM-killed mid-scrape
and every site looks "dead".

> **Do not** try to run this on a 256 MB or 512 MB free tier. It will start, and
> then fail exactly when it matters.

## Option 1 — Docker (recommended)

Pull the official multi-arch (`linux/amd64` + `linux/arm64`) image from GitHub Container Registry or build locally with Compose:

```bash
docker compose up -d
```

Then open <http://localhost:8085/stremio/configure>.

The image includes the **32-op FastAnything Rust N-API Hyper-Engine**, `ffmpeg`, Chromium, and `tini` (PID 1 zombie reaping). The compose file already sets `shm_size: 1gb` (without it Chromium crashes on Docker's 64 MB default `/dev/shm`), `no-new-privileges`, `cap_drop: ALL`, `pids_limit: 512`, and log rotation, and binds **`127.0.0.1:8085` by default**. To expose the server to Smart TVs and phones on your LAN, switch the port binding in `docker-compose.yml` to `0.0.0.0:8085:8085` **and** set `EASYPLAY_PIN`.

Or run the published GHCR image directly:

```bash
docker run -d --init --name easyplay \
  -p 127.0.0.1:8085:8085 \
  -v easyplay-data:/data \
  --shm-size=1g \
  ghcr.io/mjyoke1111/easyplay:latest
```

Data lives in the `easyplay-data` volume, so settings, sources and the browser
profile survive restarts.

```bash
docker compose logs -f                 # watch it work
docker compose down                    # stop
git pull && docker compose up -d --build   # rebuild & update
```

### Environment variables (`docker-compose.yml` / Node)

| Variable | Default | Purpose |
|---|---|---|
| `PORT` / `EASYPLAY_PORT` | `8085` | Listening HTTP/WS port (`PORT` takes precedence, e.g. Render/Railway/Cloud Run) |
| `EASYPLAY_PIN` | *(unset)* | Optional LAN Access PIN required for non-localhost clients (TVs, phones, tunnels) |
| `EASYPLAY_LAN_IP` | *(auto)* | Optional host LAN IPv4 override advertised to Smart TVs when running behind Docker bridge networking |
| `TRUST_PROXY` | `0` | Set to `1` when running behind a trusted HTTPS reverse proxy (Nginx, Caddy, Traefik) or `cloudflared` tunnel so `X-Forwarded-Proto`, `X-Forwarded-Host`, and `X-Forwarded-For` are honored for HTTPS `/stremio/*` install links, QR pairing URLs, and client IP rate limiting |
| `EASYPLAY_DATA_DIR` | `/data` (Docker) / `~/.easyplay` (Node) | Persistent settings, sources, downloads, and Chromium profile directory |
| `EASYPLAY_DISABLE_NATIVE` | `0` | Set to `1` to force pure-JS fallback instead of the 32-op Rust N-API accelerator |
| `EASYPLAY_ALLOW_LOOPBACK_PROXY` | `0` | Set to `1` only in isolated test setups where remote clients need `/api/proxy` to reach `127.0.0.1` (cloud IMDS `169.254.*` is always blocked) |

## Option 2 — Node directly

```bash
npm install
npm run build
npm run server
```

Data goes to `~/.easyplay` unless `EASYPLAY_DATA_DIR` says otherwise.

## Option 3 — Desktop app

`npm run desktop` runs the same server inside the Electron window and uses that
window as the site browser. Nothing else to install.

## Getting a public HTTPS URL

This matters more than it sounds. Stremio and Nuvio rewrite `stremio://` and `nuvio://` deep
links to `https://` before fetching them, so **one-tap install only works over
HTTPS**. On plain `http://` the install page falls back to copy-and-paste.

### Free, no account: Cloudflare quick tunnel

```bash
npm run tunnel
# → https://random-words.trycloudflare.com
#   open <url>/stremio/configure
```

The URL changes on every restart and only lives while the tunnel runs.

With Docker, uncomment the `tunnel` service in `docker-compose.yml`, set `TRUST_PROXY=1` on the `easyplay` service (required so `/stremio/configure` and `/stremio/manifest.json` emit `https://` URLs behind `cloudflared` or any TLS-terminating reverse proxy), run `docker compose up -d`, and then `docker compose logs -f tunnel` to read the URL.

### Stable URL: named Cloudflare tunnel

Needs a free Cloudflare account and a domain you own. Gives a fixed hostname and
survives restarts — the setup most public addons use.

### Hosted platforms

| Platform | RAM | Notes |
|---|---|---|
| **Hugging Face Spaces** | 16 GB free | Docker Space; sleeps when idle |
| **Oracle Cloud Always Free** | 24 GB (ARM) | Always on; card required at signup, not charged |
| **Render free** | 512 MB | **Too small** — Chromium dies; also sleeps after 15 min |
| **Fly.io** | paid | ~$3.69/mo for 512 MB |
| **$4 VPS** (Hetzner, Contabo) | 2–4 GB | What most public addons actually use |

Deploying to Render, Railway, Cloud Run or Heroku works with the included
`Dockerfile`: the server honours the `$PORT` those platforms inject.

## Adding it to Stremio and Nuvio

1. Open `https://<your-host>/stremio/configure`
2. Choose the qualities you want listed and how many sites to search
3. Tap **Install in Stremio** or **Install in Nuvio**

Or paste the manifest URL directly:

```
https://<your-host>/stremio/manifest.json
```

If you set a PIN, the configure page bakes it into the install link.

## Pointing it at your own feeds

Feed scrapers and generated JSON indexes live in the segregated
[`mjyoke1111/EasyPlay-Feeds`](https://github.com/mjyoke1111/EasyPlay-Feeds) repository so
the player app stays cleanly separated from curated site/event feeds. To run your own:

1. Fork or clone `EasyPlay-Feeds` and run its scheduled refresh workflow (`feeds-refresh.yml`) or local scripts (`scripts/feeds/sites.mjs`, `scripts/feeds/events.mjs`).
2. Add your hosted `feeds/index.json` URL under **Settings → Sources** in easyPLAY.

## Troubleshooting

**Every site reports "no stream found".**
Check free memory first — `free -m`. Chromium being OOM-killed looks identical to
dead sites. Give the container more RAM or lower **Sites to search**.

**Addon returns nothing but easyPLAY's own player works.**
The addon needs the browser tier. Confirm `/api/health` reports `"siteEngine":true`.

**Install button copies instead of installing.**
You are on `http://`, or running behind a reverse proxy / `cloudflared` tunnel without `TRUST_PROXY=1`. Use the tunnel (above) for HTTPS and ensure `TRUST_PROXY=1` is set so easyPLAY trusts `X-Forwarded-Proto: https` when generating `/stremio/*` URLs.

**Sites time out but work in a browser.**
If the host has no working IPv6 route, happy-eyeballs stalls on it. easyPLAY
already forces IPv4-first (`dns.setDefaultResultOrder('ipv4first')` + `autoSelectFamily: false`); keep both settings if you patch
the networking layer.
