import type { CapacitorConfig } from '@capacitor/cli';

/**
 * The Android app is the same web app, bundled inside the APK so it opens without a
 * network. The server address is typed once in Settings → Connection and kept; that
 * is why one APK works on any household's PC, exactly like the TV packages.
 *
 * Cleartext HTTP is allowed on purpose: Easy Play is a LAN server without TLS, and a
 * TWA could not do this at all (it requires https).
 */
const config: CapacitorConfig = {
  appId: 'app.easyplay.mobile',
  appName: 'Easy Play',
  webDir: '../ui/dist',
  android: {
    allowMixedContent: true,
    captureInput: true,
    backgroundColor: '#0E0C13'
  },
  ios: {
    allowsLinkPreview: false,
    contentInset: 'never',
    backgroundColor: '#0E0C13',
    preferredContentMode: 'recommended'
  },
  server: {
    androidScheme: 'http',
    cleartext: true
  }
};

export default config;
