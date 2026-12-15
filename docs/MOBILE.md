# easyPLAY on a Phone & TV

**easyPLAY** runs on phones, tablets, Android TV, and Fire TV either as a **native Capacitor app** (`packages/mobile`) or as an **installable web app (PWA)**:

- **Native Android / Android TV / Fire TV APK**: bundles the UI plus native Media3 **ExoPlayer Pro** (`NativeExoPlayer` with `ExoDolbyVisionGuard`, `ExoAudioDsp`, viewport cap cleared for 4K, API 30+ frame-rate matching, API 28+ hardware `DynamicsProcessing` DSP, and background-initialized 96 MB LRU `SimpleCache`), on-device proxy (`LocalProxyServer` with `ProxySsrfGuard`, `ManifestRewriter`, `PngTsUnpacker`, 24 MB VOD lookahead cache & SSRF guard), 174k+ lock-free `NativeAdBlocker`, resumable `NativeDownloader`, WebView stream sniffer (`NativeSiteEngine`), `NativeCast`, `AppUpdater`, Stremio/Nuvio LAN addon host (`StremioHost`), interactive PiP controls, and deferred `NsdManager` LAN server discovery — works standalone without a PC or paired with a LAN server.
- **Native iOS / iPadOS Capacitor app**: bundles the UI with native `NativeAvPlayer` (`AVPlayerLayer` behind transparent `WKWebView`, `startsOnFirstEligibleVariant`, `avPrewarm`, AirPlay 2 route picker, Picture-in-Picture, Lock Screen `MPNowPlayingInfoCenter`, haptics), loopback `LocalIosProxy` (`NWListener` custom-header HLS/DASH/Range proxy with `BoundedLruCache`, TCP `noDelay`, and SSRF guard), `AVAudioSession` background/voice-chat (`avSetVoiceChat`) recovery, and automatic Bonjour (`_easyplay._tcp`) LAN server discovery.
- **Browser / PWA**: open your LAN server directly in Chrome, Safari, or Silk as a thin client with no install step.

## 1. Run the server

```bash
npm run build && npm run server        # http://<pc-ip>:8085 is printed
```

The server binds `0.0.0.0`, so the phone must be on the same network.

## 2. Open it on the phone

`http://<pc-ip>:8085` in the phone's browser.

- **Android / Chrome**: menu → **Add to Home screen** (or *Install app*). It opens
  full screen, keeps its own icon, and the UI works offline (the shell is cached;
  the API obviously is not).
- **iOS / Safari**: Share → **Add to Home Screen**. Safari installs PWAs from the
  share sheet only.
- **Fire TV / Silk**: same as Android; a TV browser also works without installing.

The layout switches at 820 px: the side rail becomes a bottom bar, the hero and
the poster grids shrink, and the site browser's toolbar wraps. Hold-OK menus work
as long-press menus.

## 3. What a phone can do on its own

- Browse, search, My list, Continue watching, sources and settings.
- Play anything the player supports (HLS, DASH, MP4, MPEG-TS) — the server proxies
  streams that need a Referer or a User-Agent, and adds CORS.
- **Browse sites**: the phone shows the server's browser as a JPEG stream and sends
  taps and keys. A 16:9 picture at 1280×720, ~11 fps while something changes.
- Download, cast, track (Trakt/Simkl/AniList/MAL/PunchPlay).

## 4. Optional: a real APK (Trusted Web Activity)

If you want an APK for a store or a Fire TV, wrap the URL with
[Bubblewrap](https://github.com/GoogleChromeLabs/bubblewrap):

```bash
npm i -g @bubblewrap/cli
bubblewrap init --manifest https://<pc-ip>:8085/manifest.webmanifest
bubblewrap build           # app-release-signed.apk
```

Point `start_url` at the server, not at a file. The TWA needs the origin to be
reachable and, for a plain `http://` LAN address, `--skipPwaValidation` plus
`android:usesCleartextTraffic` — HTTPS on a reverse proxy is cleaner.

## 5. Casting from the phone

The phone is a remote: the player's **Cast to device** lists Chromecast and DLNA
receivers on the LAN (the server does the discovery and the SOAP/CASTv2 work).
A second easyPLAY client can also just be opened on the TV and pick up the same
Continue watching row, since all state lives on the server.

## Notes

- Use the phone's own browser, not an in-app browser: autoplay and full screen are
  restricted in embedded webviews.
- iOS Safari caps concurrent media and ignores some MSE codecs; MP4/HLS are fine,
  raw MPEG-TS needs `mpegts.js`, which Safari supports only partly.
- Nothing is uploaded anywhere: the phone talks to your server, the server talks to
  the sites you chose.
