# easyPLAY Mobile & TV (Android, Android TV, Fire TV & iOS)

`@easyplay/mobile` packages **easyPLAY v3.9.10** into native mobile and living-room apps powered by Capacitor 6 plus first-party native media, proxy, ad-blocking, download, and discovery engines.

Unlike thin web wrappers, easyPLAY runs **standalone on-device** with no PC required, while also supporting automatic LAN discovery (`_easyplay._tcp` mDNS/Bonjour) to pair with a household easyPLAY desktop or Docker server whenever you want shared library sync or casting.

## Architecture

### Android (Phone, Tablet, Android TV & Fire TV)
One universal APK (`app.easyplay.mobile`, `minSdk 22`, `targetSdk 34`, `versionCode 46`) adapts automatically between touch devices and 10-foot TV UIs (`LEANBACK_LAUNCHER`, `@drawable/tv_banner`, D-pad & media remote keys, Picture-in-Picture controls, and low-RAM Fire TV tuning):

- **`NativeExoPlayer`**: Hardware-accelerated AndroidX Media3 ExoPlayer rendered onto a `TextureView` behind the transparent UI HUD, with live `DefaultBandwidthMeter` ABR telemetry, API 30+ seamless 23.976fps refresh-rate matching, API 22–36 `ExoPcmDspProcessor` PCM DSP + API 28+ `DynamicsProcessing` DSP (400% soft-clip boost, Dialogue Boost, Night Mode, Mono, 5-band Cinema EQ, ±5s delay), `ExoVideoFilter` GPU 4×5 color-matrix filter (`RenderEffect` on API 31+ / layer `Paint` on API 22–30), 96 MB LRU `SimpleCache`, and automatic Dolby Vision fallback without blocking Dolby Atmos audio.
- **`LocalProxyServer`**: On-device HTTP proxy bound to **`127.0.0.1` by default** (with explicit opt-in LAN `0.0.0.0` binding when Stremio LAN Host / Casting is enabled), paired with `ProxySsrfGuard`, `ManifestRewriter`, and `PngTsUnpacker` for strict IPv4/IPv6 SSRF protection (loopback, link-local `fe80::/10`, IMDS `169.254/16` & `fd00:ec2::254`, NAT64 `64:ff9b::/96`, self-port loops), Frame-1 highest-quality HLS `.m3u8` / DASH `.mpd` rewriting & prewarming, Range streaming, and bounded PNG-TS unpacking.
- **`NativeSiteEngine`**: Hardened on-device stream sniffer, parallel site racer, and interactive ad-blocked site browser overlay (`setAllowFileAccess(false)`, `setAllowContentAccess(false)`, compatibility mixed-content mode, internal-host/scheme blocking, and linear O(n) Dean Edwards unpacking).
- **`NativeAdBlocker`**: Lock-free reverse-domain HaGeZi Pro mini + pop-up-ads filter for sub-microsecond request blocking.
- **`NativeDownloader`**: Pure-Java offline direct & HLS VOD downloader (with AES-128 decryption and Range resume) served over loopback.
- **`NativeCast` & `AppUpdater`**: Chromecast / DLNA / DIAL discovery and playback with SSRF validation, plus single-pass GitHub Release APK verification (package name + `versionCode` anti-downgrade guard).
- **`StremioHost`**: On-device Stremio & Nuvio stream addon backed by `NativeSiteEngine` and `LocalProxyServer`.

### iOS & iPadOS
Native Swift 5 project (`ios/App`, deployment target iOS 13.0+, `CURRENT_PROJECT_VERSION = 46`, `easyplay://` + `stremio://` + `nuvio://` URL schemes, Apple `PrivacyInfo.xcprivacy`):

- **`NativeAvPlayer`**: Hardware-accelerated `AVPlayerLayer` behind the transparent `WKWebView` HUD with `CoreImage` + `Metal` `AVPlayerItemVideoOutput` GPU video filter pipeline, `avSetVolume`/`avSetAudioDsp`/`avSetVideoFilter` bridge, AirPlay 2 (`AVRoutePickerView`), Picture-in-Picture, Control Center / Lock Screen Now Playing (`MPRemoteCommandCenter`), cached haptic generators, main-frame-guarded `WKScriptMessageHandler`, and fast ±10s skip tolerances.
- **`LocalIosProxy`**: Loopback-only (`127.0.0.1`) `NWListener` HTTP/HLS proxy with TCP `noDelay`, `NWConnection` 2 MB / 512 KB backpressure, 64-connection cap + header read timeout, `getaddrinfo`/`inet_pton` SSRF protection, restricted `/api/fetch` CORS (Capacitor/loopback origins only), and bounded `BoundedLruCache` RAM manifest/segment caching checked before synchronous DNS lookups.
- **`AppDelegate`**: Bounded Bonjour `_easyplay._tcp` LAN discovery (capped at 64 servers/resolvers with stale pruning) and `AVAudioSession` interruption/voice-chat handling.

## Build & Test — Android

Prerequisites: **JDK 17** and **Android SDK** (`platforms;android-34`, `build-tools;34.0.0`, `platform-tools`).

```bash
# 1. Build the web UI and sync assets into Android
npm run build -w @easyplay/ui
npm run sync:android -w @easyplay/mobile

# 2. Run the pure-JVM JUnit 4 test suite (no emulator required)
cd packages/mobile/android
./gradlew testDebugUnitTest

# 3. Assemble Debug APK
./gradlew assembleDebug

# 4. Assemble R8-minified Release APK (unsigned unless keystore env vars are set)
./gradlew assembleRelease
```

### Release Signing (Optional Environment Variables)
`android/app/build.gradle` enables R8 code shrinking (`minifyEnabled true`) and resource shrinking (`shrinkResources true`) for `release` builds and automatically attaches `signingConfigs.release` when `ANDROID_KEYSTORE_PATH` is set:

- `ANDROID_KEYSTORE_PATH` — path to `.jks` / `.keystore` file
- `ANDROID_KEYSTORE_PASSWORD` — keystore password
- `ANDROID_KEY_ALIAS` — signing key alias
- `ANDROID_KEY_PASSWORD` — key password

When `ANDROID_KEYSTORE_PATH` is unset, local and CI builds cleanly produce an unsigned APK without failing configuration.

> Note: `android/build.gradle` routes Gradle build outputs into `${java.io.tmpdir}/easyplay-android-build` so cloud-sync tools never interfere with Android resource merging.

## Build — iOS

Requires macOS with Xcode and CocoaPods:

```bash
npm run build -w @easyplay/ui
npm run sync:ios -w @easyplay/mobile
cd packages/mobile/ios/App && pod install
open App.xcworkspace
```

CI builds an unsigned iOS Simulator bundle on `macos-latest` via `.github/workflows/release.yml` (`xcodebuild -workspace App.xcworkspace -scheme App -configuration Release -sdk iphonesimulator -derivedDataPath build CODE_SIGNING_ALLOWED=NO`). Distributable `.ipa` builds require your Apple Developer signing identity and provisioning profile.

## Deep Links & TWA

- Custom URL schemes: `easyplay://`, `stremio://`, and `nuvio://` (registered in both `AndroidManifest.xml` and `ios/App/App/Info.plist`, hardened against SSRF loopback/IMDS hosts, embedded credentials, and path traversal).
- `twa-manifest.json` (`appVersionCode: 51`, `3.9.10`) is included for deployments serving easyPLAY behind HTTPS with Digital Asset Links.
