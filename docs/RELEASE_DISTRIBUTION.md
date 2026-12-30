# Release and distribution

This runbook is specific to `mjyoke1111/EasyPlay`. Use only the publishing accounts and repository secrets authorized for this repository.

## Publish all

1. Use the normal release process to cut a stable `vX.Y.Z` tag matching the project version. [Release](../.github/workflows/release.yml) runs the requested platform builds, verifies their outputs and publishes the GitHub release. Its `publish-stores` job calls [publish-stores](../.github/workflows/publish-stores.yml) after the GitHub release job completes.
2. Check the GitHub release, asset checksums, container platforms if built, and each store job's summary. A successful build, `skipped` store job, open upstream PR or storefront review queue is not a new storefront listing.
3. For an existing release, run Actions > **publish-stores** with its exact stable `tag` and keep **Preview only, with no store writes** selected (`dry_run=true`). This doesn't create a tag or submit a package. Turning preview off is an explicit live backfill on `main`; use that only for authorized, verified channels. Check the vendor queue/catalog before retrying.

## Channel status

| Channel | Status and result |
| --- | --- |
| GitHub Releases and GHCR | Live first-party distribution. Follow the release workflow for the binaries and container. |
| Homebrew and Scoop | The [project tap](https://github.com/mjyoke1111/homebrew-easyplay) (`livecheck` + `zap` + `homebrew-tap` topic) and [project Scoop bucket](https://github.com/mjyoke1111/scoop-bucket) (`shortcuts` + `checkver` + `autoupdate` + `scoop-bucket` topic) are live; this does not mean inclusion in upstream Homebrew or Scoop catalogs. |
| Samsung Tizen | [EasyPlay-Tizen](https://github.com/mjyoke1111/EasyPlay-Tizen) provides the bring-your-own-sources release for the existing catalog integration (`Apps2Samsung/tizen-community-packages`). Do not attach other binaries to its single-asset release. |
| Obtainium | Live direct GitHub APK source (`EasyPlay.apk`); crowdsourced directory auto-PR deferred until ≥100 stars and ≥8 months old. |
| Komi Store | Live and indexed (`v3.9.10`, Android/Windows/macOS/Linux installers detected via `/refresh`). |
| AppImageHub | Live at [appimage.github.io/easyplay](https://appimage.github.io/easyplay/) ([PR #14569](https://github.com/AppImage/appimage.github.io/pull/14569) merged). |
| WinGet | [Initial request #518452](https://github.com/microsoft/winget-pkgs/pull/518452) open: CLA signed, `Azure-Pipeline-Passed`, `Validation-Completed`; awaiting moderator merge. |
| AM / AppMan and FlatPark | [AM PR #3263](https://github.com/ivan-hc/AM/pull/3263) (`x86_64` + `aarch64` AppImage scripts) and [FlatPark #2559](https://github.com/flatpark/flatpark/issues/2559) are under review, not live listings yet. |
| Snap and webOS | Not submitted. Verify exact Snap artifacts and confinement; webOS requires a successful check on eligible hardware. |
| Docker Hub | Adapter exists; no new publication verified. GHCR remains the verified container route. |
| AUR, Chocolatey, Google Play, and Apple App Store | Not enabled by this runbook. Do not start paid registration or use a signup route the service disallows. |

## Secrets and failure handling

Under this repository's **Settings > Secrets and variables > Actions**, use `STORE_SYNC_TOKEN` or `TIZEN_MIRROR_TOKEN` only for the known matching destinations, if needed. The workflow also recognizes `DOCKERHUB_USERNAME`, `DOCKERHUB_TOKEN`, `AUR_SSH_PRIVATE_KEY`, `CHOCOLATEY_API_KEY`, and `GOOGLE_PLAY_SERVICE_ACCOUNT_JSON`; their presence in YAML is not permission to install a credential or publish. Leave an unverified or disallowed lane unconfigured. Use least privilege and a credential issued for this repository's workflow, never reuse one from another project. Never put values in Git, logs, or workflow inputs. Stop on a checksum or identity mismatch. For a missing gate, leave the lane off and use the already published GitHub release.
