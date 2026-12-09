## Summary

<!-- Briefly describe what this PR changes and why. Link related issues (e.g. Fixes #123). -->

## Affected Workspaces & Platforms

- [ ] `@easyplay/core` (`packages/core`)
- [ ] `@easyplay/server` (`packages/server`)
- [ ] `@easyplay/ui` (`packages/ui`)
- [ ] `@easyplay/desktop` (Windows / macOS / Linux Electron)
- [ ] `@easyplay/mobile` (Android / Android TV / Fire TV / iOS)
- [ ] Smart TV (`packages/tizen`, `packages/webos`, BYO `.wgt`)
- [ ] Native Rust N-API accelerators
- [ ] Documentation / Brand / CI

## Multiplatform & TV Compatibility Checklist

- [ ] No ES2018+ runtime methods (`.matchAll`, `.flatMap`, `.flat`, `.replaceAll`, `.at`, `Object.fromEntries`, `Object.hasOwn`, `\p{...}`) in `packages/core/src/` or `packages/ui/src/`
- [ ] No CSS `inset:` shorthand or 8-digit `#rrggbbaa` hex colors in `packages/ui/src/styles.css`
- [ ] `[data-nav]:focus` is never combined with `:focus-visible` in the same selector list
- [ ] Default Midnight theme background remains `#0E0C13`
- [ ] Zero bundled media content, hardcoded credentials, or third-party leaks in `--byo` builds

## Verification Run (Sequential — see `AGENTS.md`)

- [ ] `npm run build`
- [ ] `npm test`
- [ ] `(cd packages/ui && npx tsc --noEmit)`
- [ ] `npm run check:versions`, `npm run check:docs` & `npm run audit:deps`
- [ ] `npm run tv` + `node scripts/build-tizen.mjs --byo` + `node scripts/verify-tv.mjs --strict`
- [ ] `node --check packages/desktop/main.cjs packages/desktop/preload.cjs packages/desktop/site-preload.cjs packages/desktop/discord-rpc.cjs scripts/*.mjs`
- [ ] `SMOKE_PORT=8199 npm run smoke:site` & `npm run smoke:journeys`

## Screenshots / Notes

<!-- Attach before/after screenshots or screen recordings for UI changes, or notes on TV/mobile testing. -->
