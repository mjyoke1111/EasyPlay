# Easy Play on Android (and iOS)

Easy Play is a thin client: the server does the browsing, extraction, downloads and
casting, and the phone shows the UI. On Android the app is that UI **bundled in the
APK** inside a Capacitor WebView, so it opens instantly and then talks to whichever
server you type into Settings → Connection. One APK, any household.

## Build it (verified on this machine)

```bat
cd packages\mobile
npm install
npm run sync                      :: copies ../ui/dist into the android project
set JAVA_HOME=%USERPROFILE%\.bubblewrap\jdk17\jdk-17.0.21.1+2
set ANDROID_HOME=%LOCALAPPDATA%\Android\Sdk
cd android && gradlew.bat assembleDebug
:: → %TEMP%\easyplay-android-build\_app\outputs\apk\debug\app-debug.apk
:: adb install -r app-debug.apk
```

What was needed, and why:

- **Android SDK**: `cmdline-tools` + `platform-tools` + `platforms;android-34` +
  `build-tools;34.0.0` in `%LOCALAPPDATA%\Android\Sdk` (Android Studio was installed
  but its SDK was not).
- **JDK 17**: Capacitor's Gradle plugin needs exactly 17. Get Temurin from
  `https://api.adoptium.net/v3/binary/latest/17/ga/windows/x64/jdk/hotspot/normal/eclipse`
  — it downloaded at ~12 MB/s, while Google's own JDK mirror managed 80 KB/s.
- **Gradle build dirs moved out of the repo** (`android/build.gradle`): TeraBox and
  OneDrive drop `.terabox.uploading.cfg` files next to anything they upload, and
  Android's resource parser rejects those names — it failed the first build. Every
  module now builds into `%TEMP%\easyplay-android-build`.

The result is a debug-signed APK (`app.easyplay.mobile`, minSdk 22, targetSdk 34,
8.3 MB) that carries the current UI bundle. Verify with:

```bat
aapt2 dump badging app-debug.apk
```

## Android TV

The same APK installs on Android TV and Fire TV with Leanback launcher support (`LEANBACK_LAUNCHER`), TV banners (`@drawable/tv_banner`), D-pad / remote media key handling, hold-OK menus, and a 10-foot layout. Tizen and webOS packages remain available for Samsung and LG TVs.

## Why Capacitor and not a TWA

A Trusted Web Activity requires an **https** origin (and Digital Asset Links). Easy
Play is a LAN server on plain HTTP, so a TWA cannot point at it — Bubblewrap rejects
`http://` outright, which is how this was found. Capacitor bundles the UI and allows
cleartext HTTP, which is the honest fit for a local server.

`twa-manifest.json` is kept for anyone who puts the server behind real TLS and wants
the thinner shell instead.


## iOS project (scaffolded, built on a Mac)

`ios/` is a real Capacitor project generated from this repo — the same web bundle, the
same Settings-typed server address. It cannot be built on Windows:

```bash
cd packages/mobile
npm install
npm run sync:ios
cd ios/App && pod install
open App.xcworkspace          # Xcode: pick a signing team, then Run
```

What is missing here is only the toolchain: CocoaPods and Xcode are macOS-only, so
`cap add ios` scaffolded the project but could not fetch pods. Nothing in the repo
blocks the build.
## iOS (PWA today)

No per-platform code is needed: open `http://<pc-ip>:8085` in Safari and add it to the
home screen ([../../docs/MOBILE.md](../../docs/MOBILE.md)). A native iOS build would wrap
the same origin with Capacitor's iOS platform and needs a macOS toolchain plus signing
— nothing in this repo blocks it, the machine does.

## iOS on CI (no Mac needed)

`.github/workflows/release.yml` has an `ios` job on `macos-14`: it builds the web app,
runs `cap sync ios`, `pod install`, then

```
xcodebuild -workspace App.xcworkspace -scheme App -configuration Debug \
  -sdk iphonesimulator -derivedDataPath build CODE_SIGNING_ALLOWED=NO
```

and uploads `EasyPlay-ios-simulator.zip` as an artifact (and to the release on a tag).
That compiles the project the way a Mac would, unsigned — it is the verification this
Windows machine cannot give. A **distributable .ipa** additionally needs a signing
identity and provisioning profile (`CODE_SIGNING_ALLOWED=YES`, `DEVELOPMENT_TEAM=...`),
which belong to your Apple developer account, not to this repo.

Run it by hand: Actions → release → Run workflow. Nothing has been pushed yet, so it
has not run.