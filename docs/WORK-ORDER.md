# WORK ORDER — finish the AnantPlay port

**This file is the plan for a Ralph loop.** Each round is a *fresh agent with no memory of
previous rounds*. The workspace is the only memory: read this file, read the code, do the
next unfinished item, leave the tree green and this file updated.

Repo: `/root/work/EasyPlay` (git remote `origin` → `https://github.com/mjyoke1111/EasyPlay.git`)

---

## What the project is

Easy Play is a **multiplatform port of [AnantPlay](https://github.com/AnantPlay/android)**
(MIT, Java/Android). AnantPlay ships Android TV + phone only. This port keeps the interface
and behaviour identical and adds Samsung Tizen, LG webOS, desktop and the web.

**The rule that governs every decision:** this is a *port*, not a redesign. AnantPlay's
behaviour is the contract. Do not invent UI, do not restyle, do not rename things. If
upstream does it one way, do it that way. Multiplatform is the only licence to differ
(a TV has no browser, so the server browses for it — that is the established pattern).

---

## Status

- Historical parity work completed (`docs/PARITY.md`); Easy Play is now maintained independently with segregated feeds (`mjyoke1111/EasyPlay-Feeds`).
- **Done already** (all tiers complete): Tiers 1–6 verified (`build`, `test`, `check:versions`, `check:docs`, `tv`, `smoke:site`), plus QR pairing, LAN Access PIN, Wake Lock, Native Rust N-API accelerators, and multi-platform stream racing.

## How to verify (run before claiming anything)

```bash
cd /root/work/EasyPlay
npm run build                                  # core + server + ui
npm test                                       # 63 tests (17 core + 46 server)
npm run check:versions && npm run check:docs   # manifests agree, doc links resolve
npm run tv                                     # TV packages + verify:tv
EASYPLAY_BROWSER=/root/.cache/ms-playwright/chromium-1255/chrome-linux-arm64/chrome \
  npm run smoke:site                           # 55 browser checks
```

`npm test` alone is not enough — UI changes need the smoke suite, which is the only
thing that actually renders the app.

Chromium for smoke lives at the `EASYPLAY_BROWSER` path above (there is no
`/usr/bin/chromium`). `zip` is installed. Node 24, ffmpeg present.

## Rules for each round

1. Read this file and `docs/UPSTREAM.md`. Pick the **next item not marked `[x]`** below.
2. Implement it the way AnantPlay does. Check upstream source when behaviour is unclear:
   `curl -s -H "Authorization: Bearer $GITHUB_TOKEN" https://api.github.com/repos/AnantPlay/android/...`
   or the release notes for that version.
3. Add a test for it (core parser → `packages/core/test`, server → `packages/server/test`,
   UI → the smoke suite or a typecheck-visible assertion).
4. Run the verification block. **All of it must pass.**
5. Mark the item `[x]` here with a one-line note on where it lives, tick the matching
   `docs/PARITY.md` row, add a `CHANGELOG.md` line under "Unreleased".
6. Commit with a conventional message and `git push origin main`.
7. If an item turns out to be already correct in this port, mark it `[x] — already
   correct` with the evidence (file:line), do not write code for it.

**Never** leave the tree red. If an item cannot be finished, revert to the last green
commit, write why in the "Blocked" section, and move to the next item.

---

## The work, in order

Ordered by user-visible value and by dependency. Every one is an upstream bullet.

### Tier 1 — player and library correctness (small, high value)

- [x] **One card per title** (2.27.3) — `packages/core/src/library.ts:1-93`, `packages/server/src/library.ts:102-147`, `packages/ui/src/player.tsx:529-547`.
- [x] **Continue watching only shows what you watched** (2.27.3 / 2.27.0) — `packages/ui/src/player.tsx:515-520` (`hasPlayedRef`), `packages/server/src/library.ts:61-67`, `packages/server/src/catalog.ts:165-193`.
- [x] **A TV channel that stops no longer closes the player** (2.27.0) — `packages/ui/src/player.tsx:95,204-240` (`RETRY_WAIT` backoff & HTTP status message).
- [x] **A stream only its own site can play** (2.26.0) — `packages/ui/src/player.tsx:242-265`, `packages/server/src/engine/site.ts:297-325`, `packages/desktop/main.cjs:533-552`.
- [x] **Movies played as a plain video file go to the player** (2.27.3) — `packages/server/src/sniffer.ts:68-100,168-188`, `packages/server/src/engine/site.ts:190-207`, `packages/desktop/main.cjs:289-313`.

### Tier 2 — catalog (biggest visible gap)

- [x] **AIOMetadata catalog** (2.27.0) — `packages/server/src/aio.ts` (`AioService`, `cleanAioUrl`, `homeCatalogs`), `packages/server/src/catalog.ts`, `packages/ui/src/screens/settings.tsx` (`Settings → Connection → AIOMetadata`), `packages/ui/src/screens/home.tsx`.
- [x] **Age rating under every poster** (2.27.0) — `packages/server/src/aio.ts` (`extractAgeRating` by country), `packages/ui/src/screens/catalog.tsx` (`PosterCard` subline).
- [x] **Cast with photos, and pick one to see their films** (2.27.0) — `packages/server/src/aio.ts` (`parseAioTitle`, `personExtra`), `packages/ui/src/screens/title.tsx` (`.cast-strip` / `.cast-card`).
- [x] **More like this on the title page + inside player** (2.27.0 / 2.27.2) — `packages/server/src/recs.ts` (`RecsService`, `scoreCandidates`), `packages/server/src/api.ts` (`/api/catalog/:type/recs/:id`), `packages/ui/src/screens/title.tsx`, `packages/ui/src/player.tsx` (`More like this` panel).
- [x] **Lists that keep going** (2.27.0) — `packages/server/src/catalog.ts` (`brandPage`), `packages/ui/src/screens/list.tsx` (`ListGrid` `MAX_ITEMS = 1000`, `IntersectionObserver`, first-poster focus), `packages/ui/src/screens/brand.tsx` (`Load more`).
- [x] **Home shows what is new in your country** & **Popular = watched this week** (2.27.0) — `packages/server/src/catalog.ts` (`rank`, `local`), `packages/server/src/aio.ts` (`tmdb.trending` Week for `""`/`top`).
- [x] **Grids fit a wide screen** (2.25.1) — `packages/ui/src/styles.css` (`@media (max-width: 820px)` 132px and `@media (max-width: 520px)` 104px auto-fill), verified 5 columns on wide viewport in `scripts/smoke-site.mjs`.

### Tier 3 — live sports (new tab content)

- [x] **Live now row + Sports tab** (2.26.0) — `packages/server/src/events.ts` (`EventsService`, `parseEventsJson`, `scoreEvent`), `packages/server/src/main.ts` (`offerEvents()` auto-adding Sports events from AnantPlay index + 30-min refresh), `packages/server/src/api.ts` (`/api/sports/events`), `packages/ui/src/screens/home.tsx` (`Live now` rail), `packages/ui/src/screens/catalog.tsx` (`Sports`, `SportEventCard`, `SportLinkModal`).
- [x] **Sports channels row** — `packages/server/src/api.ts` (`/api/sports/channels` watched-first then viewer's country), `packages/ui/src/screens/home.tsx`, `packages/ui/src/screens/catalog.tsx`.
- [x] **Sports streams stored as pictures on an image host** (2.26.0) — `packages/server/src/unpng.ts` (`unpackPngTs` iTXt + 8-bit PNG pixels), `packages/server/src/proxy.ts` (`proxyHandler` `.m3u8` URI rewriting + PNG-TS `video/mp2t` unpacking with Range), `packages/ui/src/api.ts` (`IMAGE_STREAM_RE`), `packages/ui/src/player.tsx` (`mpegts.js` fallback).

### Tier 4 — engine robustness (needs real pages; verify with the fixture)

- [x] **Servers and languages from more sites** (2.27.2) — `packages/server/assets/site/frame.js:110-330` (`<details>` dropdowns, settings/playerish menus, badges/ping stripping via `badge` & `nameOf`, deduplicated labels).
- [x] **Finding servers no longer leaves the player** — `packages/server/assets/site/frame.js:133-143,310-325` (`playerish()` skips nav/aside links outside the video box).
- [x] **Picking an episode on a site's page** — `packages/server/assets/site/frame.js:476-590` (`settle()`, custom season menus, spoiler `Reveal episode` support).
- [x] **Play no longer starts another title** (2.27.2) — `packages/server/assets/site/frame.js:645-700` (scoping `play()` / auto-start near the video / main content rather than home hero cards).
- [x] **A site's page no longer goes blank** — `packages/server/assets/site/frame.js:775-815` (safe announcement dismissal & `overflow: auto` restore without removing `<body>`).
- [x] **Fake pop-up ad boxes** (2.27.1) — `packages/server/assets/site/frame.js:816-845` (MutationObserver hides fake browser-install / captcha overlays while sparing cookie banners & real dialogs).
- [x] **Site's own subtitles not yet loaded** (2.27.0) + **Auto subtitles is a list** (2.26.0) — `packages/server/assets/site/frame.js:760-780`, `packages/server/src/sniffer.ts:115-260`, `packages/server/src/api.ts:910-930`, `packages/ui/src/screens/settings.tsx:617-644`, `packages/ui/src/player.tsx:1010-1085,1850-1870`.

### Tier 5 — sources, IPTV, settings polish

- [x] **A link that is no index cannot be added** (2.27.0) — `packages/server/src/indexes.ts` (`add` validates JSON + sources before saving), `packages/server/src/api.ts` (`POST /api/indexes` returns 400), `packages/ui/src/screens/settings.tsx` (preserves bad `indexUrl` with inline `.index-error`), verified in `scripts/smoke-site.mjs`.
- [x] **A dead index link is tried once**, then waits; every added index says *Remove* (2.26.0) — `packages/server/src/indexes.ts` (`lastTriedAt` + 12h backoff in `refreshStale()`), `packages/ui/src/screens/settings.tsx` (`Remove` button).
- [x] **IPTV categories merged** (2.27.0) — `packages/core/src/parsers.ts` (`IPTV_CATEGORY_ORDER`, `mergeIptvCategory`, `mergeIptvCategories`, `sortIptvCategories`), `packages/server/src/iptv.ts`, `packages/server/src/api.ts` (`/api/iptv/channels` + `/api/iptv/history` normalize cached channels & Continue watching), `packages/ui/src/screens/iptv.tsx` (48-card `IntersectionObserver` batching + preserved chip focus).
- [x] **WARP helper on TVs/Fire TV** (2.27.0) — `packages/server/src/warp.ts` (`stdio: ['pipe', logFd, logFd]`, `diagHeader()` with version/OS/arch/binary size/exec bit, exit code logging & `onFailed`), `packages/server/src/main.ts` (`warp:failed` broadcast).
- [x] **Right click on a PC** opens a card's options, same as holding OK (2.27.0) — `packages/ui/src/menu.tsx` (`useLongPress`), wired on `PosterCard`, `ChannelCard`, `RecentChannelCard`, `HomeContinueCard`, `HomeFavoriteCard`, `HomeMyListCard`, `HomeSiteCard`, `SiteChipCard`, `SportEventCard`, and `SiteSourceCard`, plus `POST /api/site-rules/outcome` + `rankDeeplinks` (`packages/server/src/catalog.ts`).

### Tier 6 — platform

- [x] **Mac and Windows get the TV layout** (2.27.2) — Electron renders the TV-first `Home`/rows/title layout across desktop/TV (`packages/desktop/main.cjs`), while web Browse uses the round `.browse-home` button (`packages/ui/src/screens/browse.tsx`, `packages/ui/src/styles.css`) without a rotate button.
- [x] **Real full screen on Mac** (2.27.3) — `packages/desktop/main.cjs` (`fullscreenable: true`, `easyplay:toggle-fullscreen` / `easyplay:is-fullscreen`), `packages/desktop/preload.cjs`, `packages/ui/src/player.tsx` (`toggleFullscreen` uses OS full screen on desktop).
- [x] **Mac: picture stayed grey from the second video** (2.27.3) — `packages/desktop/main.cjs` hides `tab.win` + pauses site `<video>` tags on stream handoff (`pushCaptured`), focuses main `win`, prunes stale hidden `autoPlay` windows in `openSiteWindow`, and adds `easyplay:show-site`.
- [~] **AnantPlay for Mac** (2.25.1) — configured universal/multi-arch macOS `arm64` + `x64` DMG targets (`packages/desktop/package.json`) built on the Apple Silicon `macos-14` runner in `.github/workflows/release.yml` (cannot compile macOS `.dmg` locally on Linux).

---

## Blocked / decisions

- **Native macOS `.dmg` compilation offline on Linux**: macOS `.dmg` packaging requires macOS (`macos-14` CI runner in `.github/workflows/release.yml` builds both `arm64` and `x64` targets on release tags / manual workflow dispatch). Linux, Windows, Tizen `.wgt`, webOS, PWA, and unit/smoke verification all build and pass locally here.

---

## Notes for the next round

- The site engine's scripts live in `packages/server/assets/site/` (`roles.js`,
  `frame.js`, `spatnav.js`) and are injected into every frame by both the server host and
  the Electron window. A fix there lands on the PC and the TV at once — that is the
  architecture, use it.
- AnantPlay's `frame.js` equivalents are the authority for engine behaviour. When a bullet
  says "more sites", the fix is almost always a wider selector or a smarter classifier in
  `frame.js`, not a per-site special case.
- Tests that need Chrome or ffmpeg skip themselves when missing, so `npm test` stays green
  on a bare machine — do not "fix" that.
