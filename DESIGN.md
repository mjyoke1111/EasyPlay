---
version: alpha
name: Obsidian Cinema
description: |
  easyPLAY's brand and documentation visual system. Built on matte obsidian
  slate with translucent-white 1px architectural hairlines, crisp off-white
  display typography, tabular monospace metadata, and Cinema Crimson (#FF2E5B)
  as the single functional accent (<= 10% area). The crimson-violet-cyan prism
  gradient is strictly reserved for the canonical faceted play emblem and
  thin 2-3px structural accent rules.
---

# easyPLAY — DESIGN.md (Obsidian Cinema)

Design inspiration adapted from **Resend** (`resend-DESIGN.md`):
1. True dark matte canvas carrying full-read off-white ink with zero drop-shadow clutter.
2. Depth conveyed through 1px translucent-white architectural hairlines and stepped matte surface luminance instead of glossy fills.
3. Restrained typographic confidence pairing tightly tracked geometric display headlines with crisp tabular monospace proof metrics.

## Overview

**easyPLAY** is an open-source (MIT) multiplatform cinema media player and self-hosted Stremio / Nuvio addon engine running natively across Windows, macOS (`arm64` + `x64`), Linux (`x64` + `arm64`), Samsung Tizen (`5.0–10.0`), LG webOS (`4–24`), Android Phone / Android TV / Fire TV, iOS / iPadOS, Web / PWA, and Docker.

Its visual personality is **quiet cinema hardware**: matte obsidian slate, razor-sharp 1px hairlines, real interface screenshots, and hard measured proof numbers (34-op Rust N-API accelerator, 7 real OS emulators, 13-surface autonomous QA). It rejects decorative neon glow blobs, plastic specular card sheens, rainbow gradient-filled headlines, and marketing fluff.

## Colors

Three matte dark surface tiers carry hierarchy, paired with crisp neutral inks and one primary functional accent (`primary-accent`, Cinema Crimson `#FF2E5B`, kept `<= 10%` of viewport area). Semantic dots appear only as tiny `6–8px` status indicators. The prism gradient (`#FF2E5B → #8B5CF6 → #38BDF8`) is strictly confined to the canonical faceted play icon and `2–3px` structural rule lines.

- **Canvas (`#09090D`):** Primary matte obsidian backdrop across banners, architecture posters, social previews, and dark surfaces.
- **Surface Card (`#111118`):** Stepped matte card container separated solely by a `1px` hairline border.
- **Surface Elevated (`#171722`):** Secondary inset cell, button surface, or featured core module.
- **Ink Primary (`#F8FAFC`):** Display titles, wordmark `easy`, and headline proof metrics.
- **Ink Secondary (`#CBD5E1`):** Supporting descriptions and table labels.
- **Ink Muted (`#8A92A6`):** Monospace eyebrows, metadata, footnotes, and platform annotations.
- **Primary Accent (`#FF2E5B`):** Cinema Crimson — reserved for the `PLAY` wordmark half, primary CTA border/dot, and featured emphasis rules (`<= 10%`).
- **Semantic Status Dots:** Live `#22C55E`, Info `#38BDF8`, Pending/Review `#FBBF24`.
- **Light Lockup Mode (`light` group):** Crisp dark slate ink (`#0F172A`), crimson accent (`#E11D48`), and cool slate metadata (`#475569`) for adaptive GitHub light-theme `<picture>` wordmarks.

```yaml
colors:
  primary: "#FF2E5B"
  on-primary: "#FFFFFF"
  canvas: "#09090D"
  surface-card: "#111118"
  surface-elevated: "#171722"
  hairline: "rgba(255,255,255,0.08)"
  hairline-strong: "rgba(255,255,255,0.16)"
  ink: "#F8FAFC"
  ink-secondary: "#CBD5E1"
  ink-muted: "#8A92A6"
  status-live: "#22C55E"
  status-info: "#38BDF8"
  status-pending: "#FBBF24"
  light:
    ink: "#0F172A"
    primary: "#E11D48"
    ink-muted: "#475569"
```

## Typography

Two lanes carry clear hierarchy: **Inter / Noto Sans / DejaVu Sans** for display titles and readable UI copy, and **DejaVu Sans Mono / JetBrains Mono** for version tags, architectural numbering, install commands, and tabular benchmark proof.

```yaml
typography:
  display-hero:
    fontFamily: "DejaVu Sans, Noto Sans, Inter, sans-serif"
    fontSize: 64px
    fontWeight: 700
    lineHeight: 1.05
    letterSpacing: -0.03em
  display-poster:
    fontFamily: "DejaVu Sans, Noto Sans, Inter, sans-serif"
    fontSize: 34px
    fontWeight: 700
    lineHeight: 1.15
    letterSpacing: -0.02em
  headline-section:
    fontFamily: "DejaVu Sans, Noto Sans, Inter, sans-serif"
    fontSize: 22px
    fontWeight: 700
    lineHeight: 1.25
    letterSpacing: -0.015em
  body-md:
    fontFamily: "DejaVu Sans, Noto Sans, Inter, sans-serif"
    fontSize: 16px
    fontWeight: 400
    lineHeight: 1.5
  body-sm:
    fontFamily: "DejaVu Sans, Noto Sans, Inter, sans-serif"
    fontSize: 13px
    fontWeight: 400
    lineHeight: 1.45
  mono-eyebrow:
    fontFamily: "DejaVu Sans Mono, JetBrains Mono, monospace"
    fontSize: 12px
    fontWeight: 700
    lineHeight: 1.2
    letterSpacing: 0.14em
  mono-metric:
    fontFamily: "DejaVu Sans Mono, JetBrains Mono, monospace"
    fontSize: 13px
    fontWeight: 700
    lineHeight: 1.3
  mono-meta:
    fontFamily: "DejaVu Sans Mono, JetBrains Mono, monospace"
    fontSize: 11px
    fontWeight: 400
    lineHeight: 1.35
```

## Layout

Brand visuals use asymmetric editorial composition rather than centered cookie-cutter grids:
- **Hero Banner (`1600×540`):** `60 / 40` asymmetric split — editorial typography and 4-cell hairline proof strip on the left, framed real `01-home-obsidian.jpg` cinema UI on the right. Safe outer padding `56px`.
- **System Architecture Poster (`1920×980`):** Three architectural columns (`01 Sources` → `02 Core & 34-Op Rust` → `03 Screens & Stores`) linked by crisp `1px` routing paths with a clean header and footer rule bar.
- **Social Preview (`1280×640`):** Exact GitHub Open Graph ratio with `>= 64px` safe margin, asymmetric copy + framed UI proof.
- **Store Matrix Banner (`1200×320`):** Structured 2-row status grid (`5×2` tiles) with color-coded `8px` status dots distinguishing Live, Submitted, and CI-Wired channels honestly.
- **Background Grid:** Subtle `32px` architectural grid at `~3.5%` white opacity keeps dark surfaces tactile without competing with foreground content.

```yaml
spacing:
  xs: 4px
  sm: 8px
  md: 16px
  lg: 24px
  xl: 32px
  safe-banner: 56px
  safe-social: 64px
  grid-cell: 32px
```

## Elevation & Depth

Matte obsidian depth uses **luminance stepping + `1px` hairline borders**, never drop shadows, outer neon halos, or glossy white top-half sheens:
- **Level 0 (Canvas):** `#09090D` + `3.5%` architectural grid.
- **Level 1 (Card / Frame):** `#111118` + `1px` `rgba(255,255,255,0.08)` border.
- **Level 2 (Featured / Inset / Button):** `#171722` + `1px` `rgba(255,255,255,0.16)` border (or `#FF2E5B` hairline accent for primary action buttons).
- **Accent Rule:** Single `2–3px` prism gradient stroke pinned exclusively to the top edge of hero/store/poster headers.

## Shapes

Consistent architectural radii across all generated assets:
- Outer banner/poster frame: `20px` (social preview `0px` full-bleed for GitHub card clipping).
- Monitor bezels and primary module cards: `14px`.
- Inner proof cells, store tiles, and sub-modules: `10px`.
- Action buttons (`btn-*.svg`): `8px`.
- Status dots: `9999px` (circular `6–8px`).

```yaml
rounded:
  none: 0px
  btn: 8px
  tile: 10px
  card: 14px
  frame: 20px
  full: 9999px
```

## Motion & Micro-interaction

Static SVG/PNG brand assets are deliberately still. On interactive web surfaces (`gh-pages` and `@easyplay/ui`), motion honors `prefers-reduced-motion: reduce`, eases every spatial move (`ease-out` enter, `ease-in` exit), staggers sibling cards by `40–80 ms`, and holds landmark states for at least `0.5–1.0 s`.

```yaml
motion:
  state-change:
    duration: 140ms
    delay: 0ms
    timingFunction: ease-out
  surface-enter:
    duration: 280ms
    delay: 0ms
    timingFunction: cubic-bezier(0.2, 0, 0, 1)
  stagger-step:
    duration: 60ms
    delay: 0ms
    timingFunction: ease-out
```

## Voice & Content Strategy

- **Tone:** Direct, technical, and honest. Name exact versions (`v3.10.0`), exact measurements (`8,209×`, `195.8×`, `245.85 MB/s`), and exact store statuses (`Live`, `PR #523513 · Passed`, `Secret-gated CI`).
- **Wordmark:** Always `easyPLAY` — lowercase `easy`, uppercase `PLAY`.
- **No false claims:** Never label an open review PR or unconfigured secret job as "Live". Never cite obsolete metrics (`27-Op`, `v3.2`, `v3.9.5`).
- **Capitalization:** Uppercase mono strictly for short section eyebrows (`SYSTEM ARCHITECTURE · v3.10.0`); sentence case everywhere else.

## Components

- **Logo Lockup (`logo-lockup-dark.svg` / `logo-lockup-light.svg`):** `420×76` transparent SVG pairing the canonical `56×56` faceted prism mark with crisp `easyPLAY` typography and monospace version subtitle. Served via GitHub `<picture>` `prefers-color-scheme` switching.
- **Hero Action Buttons (`btn-*.svg`):** `38px` tall matte dark buttons (`#111118` secondary, `#1C1016` with `#FF2E5B` hairline for primary Quickstart), `8px` radius, crisp `1.5px` stroke icons, zero glossy plastic highlights.
- **Store Status Tiles (`stores-banner.svg`):** `#111118` rounded `10px` tiles with `1px` border, `8px` semantic status dot, bold store name, and crisp muted subtitle.
- **Proof Bar Cells (`banner.png`):** 4 equal-height matte hairline cells summarizing concrete verified engineering proof directly under the hero headline.

```yaml
components:
  button-primary:
    backgroundColor: "#1F1118"
    textColor: "{colors.ink}"
    rounded: "{rounded.btn}"
    height: 38px
  button-secondary:
    backgroundColor: "{colors.surface-card}"
    textColor: "{colors.ink}"
    rounded: "{rounded.btn}"
    height: 38px
  store-tile:
    backgroundColor: "{colors.surface-card}"
    textColor: "{colors.ink}"
    rounded: "{rounded.tile}"
  module-card:
    backgroundColor: "{colors.surface-card}"
    textColor: "{colors.ink}"
    rounded: "{rounded.card}"
```

## Do's and Don'ts

- **Do** use real captured product UI (`01-home-obsidian.jpg`) inside clean matte frames on the hero banner and social preview.
- **Do** keep the canonical faceted prism play icon geometry identical to `assets/logo.svg` across all surfaces.
- **Do** keep Cinema Crimson (`#FF2E5B`) `<= 10%` of total canvas area and reserve the 3-stop prism gradient strictly for the play emblem and `2–3px` edge rules.
- **Do** report exact current release numbers (`v3.10.0`, `34-Op Rust`, `7 Real OS Emulators`, `13 Surfaces`) and truthful store states.
- **Don't** add large purple/blue/pink radial glow blobs behind logos or cards.
- **Don't** apply rainbow gradient fills (`bg-clip-text` / gradient `<text>`) to `easyPLAY` or section headlines.
- **Don't** add white glossy top-half reflection rectangles to buttons or cards.
- **Don't** ship duplicate, broken, or filename-mangled SVG badges.

## Interaction Notes — Carousel, Swipe Rows & Filter Chips

Adapted patterns (layout and behaviour only, no copied code) from the live references reviewed for the 3.12.1 catalog work:

- **hover.dev (cards & image reveals):** the useful idea is that the card frame stays still and only the *content layer* responds. Applied here as a 1px hairline + 2px crimson focus ring on the whole source card, never a lift/scale of the card itself, so poster grids on TV and phone keep a stable hit target.
- **bencho.dev (pill / segmented controls):** one-row horizontal filter chips with the active chip filled in ink-on-canvas and every other chip neutral hairline; counts live inside the chip label (`Best (12)`, `All-in-one (3)`) instead of a second badge row. Chips scroll horizontally instead of wrapping to a second line, which keeps the "Watch on" header aligned at any width.
- **Carousel / rail behaviour (both references):** rows never page by replacing items — they append. A rail shows a fixed number of poster cards, an end sentinel or an explicit **More** triggers the next slice in place, and skeleton placeholders occupy only the incoming slots. The first card is preloaded; later cards load lazily.

Rules for these components:

- **Rail cards:** poster, title, year · rating, and age badge are always visible on the card (no badges hidden behind hover, because TV has no hover).
- **Source cards:** favicon + one-line host + single-line address, heart and mirror asterisk only when applicable; the selected card uses the crimson outline. Ten cards render first; **More (N)** appends ten more without resetting scroll position.
- **Motion:** the only ambient motion in playback is the picture-derived glow, and it follows the existing `prefers-reduced-motion` rule. Samples are timestamped (~250 ms apart, bounded history) and **Light timing** (−3 s … +2 s, 50 ms steps) selects the sample at `now + shift`: a negative value holds the light back by that many milliseconds, while a positive value can only advance as far as buffered samples exist (with no future samples, including live streams, it behaves like 0).
