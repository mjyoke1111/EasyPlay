# Building easyPLAY for Smart TVs & Android TV

The Smart TV app is the same React UI as desktop, packaged per platform. It runs **100% standalone** with direct HTTP Stremio/Nuvio addons, AIOMetadata, and IPTV, or pairs via 6-digit QR code to an optional easyPLAY server on your PC/Docker host (`npm run desktop` or `npm run server`).

Everything below produces a verified installable artifact for **Samsung Tizen (5.0–10.0)**, **LG webOS (4–24)**, and **Android TV / Fire TV**. For automated real-OS KVM verification across Tizen 10.0, LG webOS 2.28.0, and Android TV 14, see [docs/TESTING.md](TESTING.md).

## 1. Build everything for TVs

```bash
npm run build      # core + server + ui
npm run tv         # Tizen .wgt + webOS folder, then verify both
```

`npm run tv` automatically builds the classic single-file TV bundle
(`packages/ui/dist-tv`, via `EASYPLAY_TV_BUNDLE=1`) and ends with
`npm run verify:tv`, which is the check that matters.

Why a dedicated TV bundle? Samsung Tizen (`.wgt`) and LG webOS (`.ipk`) boot from
`file://` (opaque origin `null`), where `<script type="module" crossorigin>` and
`<link rel="modulepreload" crossorigin>` trigger CORS errors and a blank screen on
Tizen WRT and older Chromium WebViews. The TV build emits a single-file ES2017 IIFE
bundle loaded via classic `<script defer src="./assets/index-tv-….js">`, while the
normal web/desktop/mobile build (`packages/ui/dist`) remains code-split ESM.

`npm run verify:tv` fails when a package would fail at install or boot time — a
Samsung package name that is not exactly 10 alphanumeric characters, missing
`<tizen:content-security-policy>` (with `ws:`) or `subdomains="true"` or
`hwkey-event="enable"`, a missing icon, splash, or `.wgt` archive, `type="module"` /
`crossorigin` / `modulepreload` in TV `index.html`, ES2019+ `.matchAll(` / `.flatMap(`
or ES2018 `\p{` regex escapes in the TV JS bundle, or CSS `inset:` / `#rrggbbaa` hex.
None of that is visible until someone installs on a TV, which is exactly where you do
not want to find it.

## 2. Samsung TV (Tizen)

### Build the package

```bash
npm run build:tizen                     # → EasyPlay.wgt (unsigned) + EasyPlay.tizen/ folder
node scripts/build-tizen.mjs --byo      # → EasyPlay-BYO.wgt + EasyPlay-BYO.tizen/ (Apps2Samsung BYO catalog build)
```

### Apps2Samsung Official Catalog (BYO Mode)

For submission to the community catalog (`Apps2Samsung/tizen-community-packages`), build the **Bring-Your-Own-Sources (BYO)** package so the `.wgt` ships with zero bundled streaming-site, sports, or third-party preset URLs:

```bash
node scripts/build-tizen.mjs --byo      # or EASYPLAY_TV_BYO=1 node scripts/build-tizen.mjs
node scripts/verify-tv.mjs --strict     # verifies EasyPlay.wgt, EasyPlay-BYO.wgt (zero preset URLs) & webOS
```

What BYO mode changes:

- Compiles into an isolated `packages/ui/dist-tv-byo/` bundle with `VITE_BYO_SOURCES="1"` so standard `EasyPlay.wgt` and `EasyPlay.tizen/` are untouched.
- Lazy-loads `vendor/{hls.min.js,dash.all.min.js,mpegts.js,standalone.js,party-engine.js}` on demand so cold-boot TV JS stays under `900 KB` (`~815 KB` standard / `~810 KB` BYO, Chrome 53 / ES2017 verified) and strips unused desktop/webOS icons.
- Hides preset catalog buttons on first run and presents clean BYO onboarding options: **Add Stremio / Nuvio HTTP addon** (`https://.../manifest.json`, `stremio://...`, or `nuvio://...`), **Set up AIOMetadata** (unlocking custom Home rails, rich title metadata, and individual streaming platform pages `/platform/*` directly on standalone TV), **Add IPTV playlist**, **1-URL Universal Bundle Import**, or **Connect to your easyPLAY server** (Wi-Fi auto-discovery or 6-digit Quick-Pair QR).
- Tree-shakes bundled streaming-site/sports/deeplink fallback feeds out of the TV JS bundle (`npm run verify:tv` asserts zero AnantPlay/FMHY/bundled-feed/private-repo URLs in `EasyPlay-BYO.tizen/`).

Submitting to `Apps2Samsung/tizen-community-packages`:

1. Build and verify locally: `npm run build && npm run tv && node scripts/build-tizen.mjs --byo && npm run verify:tv`.
2. Publish a versioned semver GitHub Release on the public release-only repository `mjyoke1111/EasyPlay-Tizen` carrying the clean BYO package renamed to `EasyPlay-Tizen.wgt` (and its SHA-256 checksum). Keep `mjyoke1111/EasyPlay-Tizen` strictly BYO and separate from `mjyoke1111/EasyPlay` (MIT app monorepo) and `mjyoke1111/EasyPlay-Feeds` (optional external feeds).
3. Update `packages/mjyoke1111__EasyPlay-Tizen.json` in `Apps2Samsung/tizen-community-packages` (pointing to `mjyoke1111/EasyPlay-Tizen`, with `"flags": ["closed-source"]` for the prebuilt release-only `.wgt`, icon, and Tizen `5.0+` compatibility notes).
4. Open/update the pull request. Because `EasyPlay-BYO.tizen/config.xml` uses an exact 10-char package ID (`EasyPlayTV`), valid `<tizen:content-security-policy>`, **public-level Tizen privileges only** (`internet`, `network.get`, `volume.set`, `display`, `tv.inputdevice`), and zero pre-bundled media sources or private-repo references, it passes Apps2Samsung's automated scanner cleanly.

### Install via Apps2Samsung (sideloading without Tizen Studio)

`EasyPlay.wgt` is ready for sideloading on **Tizen 5.0–10.0** TVs using community
resign/install tools such as **Apps2Samsung** (or Tizen Studio Device Manager):

1. On the TV: open **Apps** → press `1` `2` `3` `4` `5` on the remote → turn **Developer Mode ON**, enter your PC/host IP, and reboot the TV.
2. Load `EasyPlay.wgt` into **Apps2Samsung** (or sign it with your Samsung distributor certificate). Because `config.xml` uses **public-level Tizen privileges only** (`internet`, `network.get`, `volume.set`, `display`, `tv.inputdevice`), Apps2Samsung can re-sign and install it with a standard public Samsung account — no partner certificate is needed.
3. Launch **easyPLAY** from the TV Apps row. It boots directly from `file://` in standalone mode (IPTV / direct streams / Stremio addons), or you can pair it to a PC host in **Settings → Server connection**.

### Install with Tizen Studio (developer mode)

1. On the TV: Apps → Settings → enter `12345` → **Development mode ON**.
2. Install [Tizen Studio](https://developer.samsung.com/smart-tv/develop/) + **Certificate Manager** — create a *Samsung* distributor certificate (free account) and register the TV's DUID.
3. Sign: `tizen certificate` / via IDE, then:

```bash
tizen install -n EasyPlay.wgt -t <tv-device-name>   # device added via `tizen device`/sdb
```

Or: open the package in Tizen Studio → Device Manager → Install.

### What the package declares

| Field | Value | Why |
|---|---|---|
| package | `EasyPlayTV` (exact 10 chars) | Samsung Tizen requires an exact **10-character** alphanumeric package ID (`^[0-9a-zA-Z]{10}$`) |
| app id | `EasyPlayTV.EasyPlay` | must be `package.` + an application name |
| `required_version` | `5.0` | the oldest profile with a Chromium that runs this UI (ES2017 + MSE) on sets still updated |
| profile | `tv` | without it the app is treated as a mobile app |
| `<tizen:setting>` | `hwkey-event="enable"`, `screen-orientation="landscape"` | delivers Samsung remote hardware keys (Back `10009`, media keys, channel keys) reliably across Tizen 5.0–10.0 |
| `<access>` | `origin="*" subdomains="true"` | allows LAN server discovery and external stream/subtitle hosts |
| `<tizen:content-security-policy>` | `default-src * ...; connect-src * ws: wss:` | valid W3C/Tizen CSP tag allowing LAN HTTP/WebSocket connections and MSE blob/data media |
| privileges | `internet`, `network.get`, `volume.set`, `display`, `tv.inputdevice` | public-only privileges (Apps2Samsung & Seller Office safe) for player, LAN server, and remote media keys |
| MSE metadata | `use.mse`, `use.mse.encrypted` | HLS/DASH decode through MSE on the set |

### Tizen 5.0–10.0 & webOS 4–24 compatibility optimizations

- **Classic `file://` IIFE bundle (`packages/ui/dist-tv`)**: zero `type="module"`, zero `crossorigin`, zero `modulepreload`, and ServiceWorker is bypassed on `file://`.
- **ES2017-safe runtime**: zero ES2019+ runtime APIs (`.matchAll`, `.flatMap`, `trimStart`, bare `globalThis`) so Tizen 5.0 (Chromium 63) and Tizen 5.5 (Chromium 69) never crash on boot or stream extraction.
- **Older Chromium CSS fallbacks**: runtime probes add `.no-flex-gap` (Chromium < 84) and `.no-aspect-ratio` (Chromium < 88) classes with margin and ratio fallbacks; static values precede every `clamp()`, `min()`, `max()`, `env()`, `100dvh`, and CSS Grid `gap` (`grid-gap`); `:focus` rules are separated from `:focus-visible` so TV D-pad focus rings render on Chromium 53–85.
- **TV remote & memory tuning**: `tvinputdevice.registerKeyBatch` with per-key `registerKey` fallback, Back (`10009`) / Exit handling, low-memory HLS buffer caps (`isLowMemoryTv()`), and main-thread transmuxing on `file://` to avoid Blob Worker restrictions.

### Notes
- Tizen 5.0–10.0 (2019+ sets). Tizen 4.0 sets may run it but are not claimed.
- The app works standalone out of the box or connects to a PC host via **Settings → Server connection → `http://<pc-ip>:8085`**.
- Store distribution: register a seller account at seller.samsung.com; the `.wgt` you ship must carry Samsung-issued distribution certificates.

## 3. LG TV (webOS)

### Build the package

```bash
npm run build:webos    # → easyplay-webos/ app folder
```

### Install on your TV (dev mode — free)

1. Install the [webOS SDK CLI](https://webostv.developer.lg.com/): `npm install -g @webos-tools/cli`.
2. TV: Settings → General → **LG Connect Apps** / Developer mode app (from LG Content Store) → enable Dev Mode (needs a free LG developer account).
3. From the PC:

```bash
ares-setup-device                         # add your TV (IP + passphrase from the dev mode app)
ares-package easyplay-webos               # → builds app.easyplay.tv_<version>_all.ipk
ares-install app.easyplay.tv_*.ipk        # install the .ipk onto the TV
ares-launch app.easyplay.tv
```

### What the package declares

- `disableBackHistoryAPI: true` and `handlesRelaunch: true` — the app pops its own
  route on Back instead of the platform closing it.
- **Modern & legacy LG bridges (`packages/webos/webos-bridge.js`):** supports both modern `window.webOSSystem` / `window.webOSServiceBridge` (webOS 22–24 & webOS OSE 2.28) and legacy `PalmSystem` / `PalmServiceBridge` (webOS 4–6), plus LG Magic Remote `cursorStateChange`.
- **Back on webOS 6+ (2021 and later) is a `backbutton` event on `document`, not a
  keyCode.** Older sets send keyCode 461/462. The UI listens for both; listening only
  for the keyCode is why Back did nothing on a current LG TV.
- Network + media permissions, 1920×1080 / 1280×720 landscape.

### Notes
- webOS 4.0–24+ supported (verified live on real LG webOS OSE `2.28.0` KVM in CI via `scripts/e2e-webos-emulator.sh`).
- The webOS app can live in your TV's app bar like any other app.

## 4. Android TV / Fire TV

The same APK as the phone, with a second launcher entry. That is the whole trick:
Android only shows an app on the TV home screen if its activity declares
`LEANBACK_LAUNCHER`, and the store (and `adb install`) filter out any app that
requires a touchscreen.

| What | Where | Why it matters |
|---|---|---|
| `LEANBACK_LAUNCHER` intent filter | `AndroidManifest.xml` | without it the app installs but never appears on the TV home screen |
| `android.hardware.touchscreen` `required="false"` | `AndroidManifest.xml` | a TV has no touchscreen; the default (`required`) filters the APK out entirely |
| `android.software.leanback` `required="false"` | `AndroidManifest.xml` | declares TV support without excluding phones |
| `android:banner="@drawable/tv_banner"` | `<application>` | the 320×180 tile on the TV home screen; Google Play rejects a TV listing without one |

`npm run verify:tv` asserts all four. The release workflow builds the APK on a
runner and fails unless `aapt2 dump badging` reports the leanback entry — before
this, no release had ever produced an APK at all.

Build it locally: see [packages/mobile/README.md](../packages/mobile/README.md).

## 5. First run on the TV

1. Start the server on the PC (`npm run desktop` or `npm run server`).
2. Open the app on the TV → **Settings → Connection** → select **Find servers on Wi-Fi** (1-click mDNS/LAN discovery), scan the **Quick-Pair TV code** from your phone, or use the **Quick LAN presets** (`192.168.1.`, `192.168.0.`, `10.0.0.`) to enter `http://<pc-ip>:8085` → Connect.
   - The PC's LAN IP is printed when the server starts, and shown on the Home screen.
   - Use **Cross-Device Sync Now** in **Settings → Connection** to merge resume history, favorites, My list, and IPTV playlists between devices.
   - If older TV edges clip menus or HUD buttons, enable **TV Overscan Safe Margin (5%)** in **Settings → Connection**.
3. Add IPTV playlists (work standalone) or sites (extraction runs on the PC — TVs only play).
4. Use the remote or a Bluetooth/USB gamepad: arrows / D-pad / left stick move focus, OK / A activates, Back / B returns, LB / RB seek ±10s, media keys control playback, and number keys (`0–9`) jump directly to an IPTV channel number.

## Platform capability matrix

| Capability | Desktop | Samsung (Tizen) | LG (webOS) | Android TV | Phone |
|---|---|---|---|---|---|
| Direct HLS/DASH/MP4 | ✅ | ✅ (MSE) | ✅ (MSE) | ✅ (MSE) | ✅ |
| MPEG-TS IPTV (mpegts.js) | ✅ | ✅ | ✅ | ✅ | ✅ |
| Site extraction | fetch + browser | via server | via server | **on-device `NativeSiteEngine`** (+ optional server) | **on-device `NativeSiteEngine`** (+ optional server) |
| Ad blocking | request-level (174k HaGeZi) | extraction-level | extraction-level | **on-device `NativeAdBlocker` (174k HaGeZi)** | **on-device `NativeAdBlocker` (174k HaGeZi)** |
| Casting | ✅ | ✅ (server does it) | ✅ | ✅ (server does it) | ✅ |
| WARP/proxy | ✅ | server-side | server-side | server-side | server-side |
| Back key handled in the UI | n/a | keyCode 10009 | keyCode 461 **and** `backbutton` (webOS 6+) | keyCode 4 | gesture |
| HEVC | model-dependent | model-dependent | model-dependent | model-dependent | model-dependent |

## Troubleshooting

- **"Site needs a real browser"** — that site builds its player in JavaScript; use the desktop site browser ( TVs cannot run JS site engines; the server's fetch extractor covers the rest).
- **Channel won't play on TV but plays on PC** — likely a codec the TV browser lacks (e.g. raw TS with H.265). Cast it or download it instead.
- **Server unreachable from TV** — same Wi-Fi? Windows Firewall: allow inbound TCP 8085 for Node/Electron (first run usually prompts).
- **Sign/install errors (Samsung)** — 90% are certificate/DUID mismatches: re-register the TV DUID in Certificate Manager.
