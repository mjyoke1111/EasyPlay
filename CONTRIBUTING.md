# Contributing to easyPLAY

Thank you for contributing to **easyPLAY** — a multiplatform media, IPTV, and Stremio/Nuvio player built from a single TypeScript + Rust N-API monorepo.

Before opening a pull request, read [AGENTS.md](AGENTS.md) for the complete architecture topology, cross-platform contracts, and engineering invariants.

---

## Core Principles

- **Zero bundled content & 100% keyless:** easyPLAY ships with no media content, no hardcoded API keys, and no mandatory hosted backend. Users bring their own sites, playlists, and Stremio/Nuvio addons.
- **One UI for every screen:** Desktop, Web/PWA, Android/Fire TV, iOS, Samsung Tizen, and LG webOS all share `@easyplay/ui`. Any UI or core change must remain safe across both modern browsers and legacy Smart TV engines.
- **Clean BYO separation:** Public Smart TV BYO builds (`node scripts/build-tizen.mjs --byo`) must remain free of preset streaming URLs and GPL/LGPL/AGPL runtime dependencies.

---

## Workspace Layout

| Workspace / Path | Package | Responsibility |
| :--- | :--- | :--- |
| `packages/core` | `@easyplay/core` | Platform-neutral parsers (M3U, HLS, XMLTV, SRT/ASS), Stremio stream parser, QR SVG generator, dual CJS + ESM output |
| `packages/server` | `@easyplay/server` | Node/Express backend, StreamRacer, HLS/DASH/PNG-TS proxy, IPTV, downloads, `/stremio/*`, mDNS, `/pair`, `/api/sync/*` |
| `packages/ui` | `@easyplay/ui` | Shared React + Vite UI emitting ESM (`dist/`) and classic `file://` ES2017 IIFE TV bundles (`dist-tv/`, `dist-tv-byo/`) |
| `packages/desktop` | `@easyplay/desktop` | Electron shell for Windows, macOS, and Linux (in-process server, System Tray, powerSaveBlocker, `easyplay://` protocol) |
| `packages/mobile` | Capacitor | Android Phone, Android TV, Fire TV (`MainActivity`, `LocalProxyServer`, `NativeSiteEngine`, `NativeExoPlayer`, `NativeCast`, `AppUpdater`, `StremioHost`) & iOS (`AppDelegate.swift`, `NativeAvPlayer.swift`, `LocalIosProxy.swift`) |
| `packages/tizen` | Samsung TV | Tizen 5.0–10.0 `config.xml` manifest and icons |
| `packages/webos` | LG TV | webOS 4–24 `appinfo.json` manifest and splash assets |
| `scripts/` | Tooling | Smart TV packagers, native Rust N-API builder, verification suites, and version/docs checks |

For deeper technical guides, see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), [docs/ADDONS-AND-DEBRID.md](docs/ADDONS-AND-DEBRID.md), [docs/API.md](docs/API.md), [docs/TESTING.md](docs/TESTING.md), [docs/ROADMAP.md](docs/ROADMAP.md), [docs/BUILD-TV.md](docs/BUILD-TV.md), [docs/MOBILE.md](docs/MOBILE.md), [docs/PACKAGING.md](docs/PACKAGING.md), and [docs/SELF-HOSTING.md](docs/SELF-HOSTING.md).

---

## Local Development Setup

### Prerequisites

- **Node.js `>= 18`** and **npm** (workspaces enabled)
- Optional: **Rust toolchain** (`cargo`) for building native N-API accelerators (`npm run build:native`)
- Optional: **JDK 17+ / Android SDK** for Android builds, **Xcode** for iOS builds

### Common Commands

```bash
# Install dependencies across all workspaces
npm install

# Build all packages (core -> server -> ui)
npm run build

# Run unit tests & typechecks
npm test
npm run typecheck

# Start local backend server (http://127.0.0.1:8085)
npm run server

# Start UI dev server with HMR
npm run web

# Launch Electron desktop app
npm run desktop
```

---

## Hard Smart TV, ES2017 & CSS Invariants

Every PR touching `packages/core`, `packages/ui`, `packages/tizen`, or `packages/webos` **must** obey these rules (enforced automatically by `npm run verify:tv`):

1. **ES2017 runtime only (`packages/core/src/`, `packages/ui/src/`):**
   Smart TVs on Tizen 5.0 / webOS 4 run Chromium 53–63. Vite transpiles syntax, **not** standard library methods. Never use `.matchAll()`, `.flatMap()`, `.flat()`, `.replaceAll()`, `.at()`, `Object.fromEntries`, `Object.hasOwn`, `Promise.allSettled`, `structuredClone`, `trimStart()`, bare `globalThis`, or ES2018 `\p{...}` Unicode property regex escapes.
2. **Legacy TV CSS safety (`packages/ui/src/styles.css`):**
   - **Never** use the CSS `inset:` shorthand — always write `top`, `right`, `bottom`, `left` explicitly.
   - **Never** use 8-digit `#rrggbbaa` hex colors — always use `rgba(...)`.
   - **Never** combine `[data-nav]:focus` and `:focus-visible` in the same selector list (older Chromium drops the entire rule, hiding TV D-pad focus rings).
   - Provide static fallbacks before `clamp()`, `min()`, `max()`, `env()`, and `100dvh`, and add `.no-flex-gap` / `.no-aspect-ratio` rules for new layouts.
   - Preserve the default Midnight theme `body` background color (`#0E0C13`).
3. **Classic `file://` TV bundles:**
   Tizen and webOS packages boot from `file://` (`Origin: null`) and must load single-file ES2017 IIFE bundles (`dist-tv/` or `dist-tv-byo/`) with no `type="module"`, no `crossorigin`, and no `modulepreload`.
4. **Native & Backend hygiene:**
   - Keep `applyCorsHeaders()` (including Private Network Access headers) on every server route, with `OPTIONS` returning `204` before PIN checks.
   - Android Java sources must compile cleanly with `javac -Xlint:all -Werror`.
   - Keep version numbers synchronized across all platform manifests (`npm run check:versions`).

---

## Pull Request Verification Checklist

Run heavy checks **sequentially** (see [AGENTS.md](AGENTS.md#5-verification-playbook-run-sequentially) for details):

```bash
# 1. Build, tests, and UI typecheck
npm run build
npm test
(cd packages/ui && npx tsc --noEmit)

# 2. Version, documentation, and dependency hygiene
npm run check:versions
npm run check:docs
npm run audit:deps

# 3. Smart TV packages (standard + BYO + webOS) and strict verifier
npm run tv
node scripts/build-tizen.mjs --byo
node scripts/verify-tv.mjs --strict

# 4. Syntax verification for desktop and scripts
node --check packages/desktop/main.cjs packages/desktop/preload.cjs packages/desktop/site-preload.cjs packages/desktop/discord-rpc.cjs scripts/*.mjs

# 5. End-to-end smoke & user journey suites
SMOKE_PORT=8199 npm run smoke:site
npm run smoke:journeys
```

---

## Security & Community

- **Support & questions:** See [SUPPORT.md](SUPPORT.md) or [GitHub Discussions](https://github.com/mjyoke1111/EasyPlay/discussions).
- **Security vulnerabilities:** Do **not** open public issues. Follow [SECURITY.md](SECURITY.md) to report privately via GitHub Security Advisories.
- **Code of Conduct:** All contributors and participants are expected to uphold our [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).
- **License:** Contributions are licensed under the project's [MIT License](LICENSE).
