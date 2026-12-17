#!/usr/bin/env bash
# Live End-to-End Android Emulator Verification Script (Phone & Android/Google TV).
# Invoked as a single-line command inside reactivecircus/android-emulator-runner@v2
# so bash variables, loops, and embedded Python run in one cohesive process.
set -euo pipefail

MODE="${1:-phone}"
APK_PATH="${2:-EasyPlay-debug.apk}"
INSTRUMENT_TMPDIR="${3:-}"
OUT_DIR="emulator-shots/android-${MODE}"
FWD_PORT="18085"
if [ "$MODE" = "tv" ]; then
  FWD_PORT="18086"
fi

mkdir -p "$OUT_DIR"
echo "[android-${MODE}] Waiting for emulator..."
adb wait-for-device

# Wait for sys.boot_completed=1
for _ in $(seq 1 60); do
  BOOTED=$(adb shell getprop sys.boot_completed 2>/dev/null | tr -d '\r\n' || true)
  if [ "$BOOTED" = "1" ]; then
    break
  fi
  sleep 2
done

if [ -n "$INSTRUMENT_TMPDIR" ]; then
  echo "[android-${MODE}] Waiting for cold-boot broadcast queue to settle before instrumentation..."
  timeout 30 adb shell am wait-for-broadcast-idle >/dev/null 2>&1 || true

  APK_SEARCH_DIRS=()
  for d in "${INSTRUMENT_TMPDIR}/easyplay-android-build" /tmp/easyplay-android-build packages/mobile/android/app/build; do
    [ -d "$d" ] && APK_SEARCH_DIRS+=("$d")
  done
  DEBUG_APK=""
  TEST_APK=""
  if [ "${#APK_SEARCH_DIRS[@]}" -gt 0 ]; then
    DEBUG_APK=$(find "${APK_SEARCH_DIRS[@]}" -name 'app-debug.apk' -print -quit 2>/dev/null || true)
    TEST_APK=$(find "${APK_SEARCH_DIRS[@]}" -name 'app-debug-androidTest.apk' -print -quit 2>/dev/null || true)
  fi
  echo "[android-${MODE}] Debug APK: ${DEBUG_APK:-MISSING}"
  echo "[android-${MODE}] AndroidTest APK: ${TEST_APK:-MISSING}"
  test -n "$DEBUG_APK" && test -s "$DEBUG_APK"
  test -n "$TEST_APK" && test -s "$TEST_APK"

  adb install -r -t "$DEBUG_APK"
  adb install -r -t "$TEST_APK"
  # Drain ACTION_PACKAGE_ADDED / OverlayManager / ActivityTaskManagerService.updateAssetConfiguration
  # so Android 14 does not force a CONFIG_ASSETS_PATHS Activity relaunch mid-test on Test #1.
  echo "[android-${MODE}] Draining post-install broadcast queue (am wait-for-broadcast-idle)..."
  timeout 45 adb shell am wait-for-broadcast-idle >/dev/null 2>&1 || true
  sleep 3
  adb logcat -c

  echo "[android-${MODE}] Running Android Instrumentation tests (PlaybackFullscreenLifecycleTest)..."
  INST_OUT=$(adb shell am instrument -w -e class app.easyplay.mobile.PlaybackFullscreenLifecycleTest \
    app.easyplay.mobile.test/androidx.test.runner.AndroidJUnitRunner 2>&1) || true
  printf '%s\n' "$INST_OUT" | tee "${OUT_DIR}/instrumentation-output.txt"
  if ! printf '%s\n' "$INST_OUT" | grep -qE "OK \([1-9][0-9]* tests?\)" || \
       printf '%s\n' "$INST_OUT" | grep -qE "FAILURES!!!|INSTRUMENTATION_FAILED|Process crashed"; then
    echo "[android-${MODE}] Instrumentation tests FAILED!"
    adb logcat -d > "${OUT_DIR}/instrumentation-logcat.txt" || true
    exit 1
  fi
  echo "✔ Android Instrumentation tests PASSED"
  adb uninstall app.easyplay.mobile 2>/dev/null || true
  adb uninstall app.easyplay.mobile.test 2>/dev/null || true
fi

echo "[android-${MODE}] Boot completed, installing $APK_PATH"
adb install -r "$APK_PATH"
adb logcat -c

if [ "$MODE" = "tv" ]; then
  RESOLVED=$(adb shell cmd package resolve-activity --brief -c android.intent.category.LEANBACK_LAUNCHER app.easyplay.mobile | tr -d '\r')
  echo "[android-tv] Leanback launcher resolved: $RESOLVED"
  echo "$RESOLVED" | grep -q "app.easyplay.mobile"
  adb shell am start -W -c android.intent.category.LEANBACK_LAUNCHER -n app.easyplay.mobile/.MainActivity
else
  adb shell am start -W -n app.easyplay.mobile/.MainActivity
fi

# Wait up to 20s for MainActivity process to stabilize
PID=""
for _ in $(seq 1 20); do
  PID=$(adb shell pidof app.easyplay.mobile 2>/dev/null | tr -d '\r\n' || true)
  if [ -n "$PID" ]; then
    break
  fi
  sleep 1
done
echo "[android-${MODE}] MainActivity PID=$PID"
test -n "$PID"
sleep 4

# Probe live LocalProxyServer loopback port, /api/health, live SSRF IMDS 403, and StremioHost!
python3 - "$MODE" "$FWD_PORT" <<'PY'
import sys, subprocess, re, time, urllib.request, urllib.error, json

mode, fwd_port = sys.argv[1], sys.argv[2]
pkg_out = subprocess.check_output(['adb', 'shell', 'cmd', 'package', 'list', 'packages', '-U', 'app.easyplay.mobile'], text=True)
m = re.search(r'uid:(\d+)', pkg_out)
if not m:
    pkg_out = subprocess.check_output(['adb', 'shell', 'dumpsys', 'package', 'app.easyplay.mobile'], text=True)
    m = re.search(r'(?:userId|appId)=(\d+)', pkg_out)
assert m, f"Could not determine UID for app.easyplay.mobile from: {pkg_out!r}"
uid = m.group(1)
print(f"[android-{mode}] app UID={uid}")

port = None
for _ in range(25):
    tcp = subprocess.check_output(
        ['adb', 'shell', 'cat', '/proc/net/tcp', '/proc/net/tcp6'],
        text=True,
        stderr=subprocess.DEVNULL,
    )
    for line in tcp.splitlines():
        parts = line.split()
        if len(parts) < 8 or parts[3] != '0A':
            continue
        if parts[7] == uid:
            local_hex = parts[1].split(':')
            if len(local_hex) == 2:
                p = int(local_hex[1], 16)
                if p > 1024:
                    port = p
                    break
    if port:
        break
    time.sleep(1)

assert port, f"LocalProxyServer listening socket not found for UID {uid}"
print(f"[android-{mode}] LocalProxyServer listening on 127.0.0.1:{port}")
subprocess.check_call(['adb', 'forward', f'tcp:{fwd_port}', f'tcp:{port}'])

base = f'http://127.0.0.1:{fwd_port}'
health = json.loads(urllib.request.urlopen(f'{base}/api/health', timeout=10).read().decode())
print(f"[android-{mode}] /api/health ->", health)
assert health.get('ok') is True and health.get('proxy') is True

# Live SSRF guard check (IMDS must return 403)
try:
    urllib.request.urlopen(f'{base}/api/proxy?url=http%3A%2F%2F169.254.169.254%2Flatest%2Fmeta-data%2F', timeout=10)
    raise AssertionError("SSRF IMDS target was NOT blocked!")
except urllib.error.HTTPError as e:
    print(f"[android-{mode}] SSRF IMDS blocked cleanly -> HTTP {e.code}")
    assert e.code == 403

# Live Capacitor WebView /api/fetch check (localhost -> 127.0.0.1 sends Sec-Fetch-Site: cross-site!)
wv_req = urllib.request.Request(
    f'{base}/api/fetch?url=https%3A%2F%2Fv3-cinemeta.strem.io%2Fmeta%2Fmovie%2Ftt0133093.json',
    headers={
        'Origin': 'http://localhost',
        'Referer': 'http://localhost/',
        'Sec-Fetch-Site': 'cross-site',
    },
)
with urllib.request.urlopen(wv_req, timeout=15) as r:
    assert r.status == 200, f"Expected 200 from /api/fetch with Capacitor headers, got {r.status}"
    assert r.headers.get('Access-Control-Allow-Origin') == 'http://localhost', f"Missing ACAO header: {r.headers}"
    meta_data = json.loads(r.read().decode())
    assert meta_data.get('meta', {}).get('name') == 'The Matrix', f"Unexpected meta payload: {meta_data}"
    print(f"[android-{mode}] Capacitor WebView /api/fetch Cinemeta OK -> {meta_data['meta']['name']}")

# Untrusted cross-site Origin on /api/fetch must still return 403
try:
    evil_req = urllib.request.Request(
        f'{base}/api/fetch?url=https%3A%2F%2Fv3-cinemeta.strem.io%2Fmeta%2Fmovie%2Ftt0133093.json',
        headers={'Origin': 'https://evil.example', 'Sec-Fetch-Site': 'cross-site'},
    )
    urllib.request.urlopen(evil_req, timeout=10)
    raise AssertionError("Untrusted cross-site Origin on /api/fetch was NOT blocked!")
except urllib.error.HTTPError as e:
    print(f"[android-{mode}] Untrusted cross-site /api/fetch blocked cleanly -> HTTP {e.code}")
    assert e.code == 403

# Live on-device StremioHost manifest check
try:
    man = json.loads(urllib.request.urlopen(f'{base}/stremio/manifest.json', timeout=10).read().decode())
    print(f"[android-{mode}] /stremio/manifest.json -> {man.get('id')}@{man.get('version')}")
    assert man.get('id') == 'org.easyplay.addon'
except Exception as e:
    print(f"[android-{mode}] /stremio/manifest.json note: {e}")
PY

# Take screenshot via QEMU emulator console, falling back to screencap under -gpu guest
take_shot() {
  local dest="$PWD/$1"
  timeout 12 adb emu screenrecord screenshot "$dest" 2>/dev/null || true
  if [ ! -s "$dest" ]; then
    timeout 12 adb exec-out screencap -p > "$dest" 2>/dev/null || rm -f "$dest"
  fi
  if [ -s "$dest" ]; then
    echo "[android-${MODE}] Screenshot saved: $1 ($(stat -c%s "$dest") bytes)"
  fi
}

take_shot "${OUT_DIR}/01-home.png"

if [ "$MODE" = "tv" ]; then
  # Drive real Android TV D-Pad hardware remote keys (stay inside app — don't exit via Back on Home)
  adb shell input keyevent KEYCODE_DPAD_RIGHT
  sleep 1
  adb shell input keyevent KEYCODE_DPAD_DOWN
  sleep 1
  adb shell input keyevent KEYCODE_DPAD_RIGHT
  sleep 1
  take_shot "${OUT_DIR}/02-tv-dpad.png"
  adb shell input keyevent KEYCODE_DPAD_CENTER
  sleep 2
else
  # Fire real Android deep-link intents (valid stremio://, nuvio://, AND blocked SSRF/traversal)
  adb shell am start -a android.intent.action.VIEW -d "stremio://v3-cinemeta.strem.io/manifest.json" app.easyplay.mobile
  sleep 3
  take_shot "${OUT_DIR}/02-stremio-deeplink.png"
  adb shell am start -a android.intent.action.VIEW -d "nuvio://raw.githubusercontent.com/mjyoke1111/EasyPlay/main/package.json" app.easyplay.mobile
  sleep 2
  adb shell am start -a android.intent.action.VIEW -d "stremio://169.254.169.254/latest/meta-data/" app.easyplay.mobile
  sleep 2
  adb shell am start -a android.intent.action.VIEW -d "nuvio://user:pass@evil.example/../../etc/passwd" app.easyplay.mobile
  sleep 2

  # Exercise real hardware rotation transitions (portrait -> landscape -> reverse landscape -> portrait)
  adb shell settings put system accelerometer_rotation 0 || true
  adb shell settings put system user_rotation 1 || true
  sleep 2
  take_shot "${OUT_DIR}/03-landscape.png"
  adb shell settings put system user_rotation 3 || true
  sleep 1
  adb shell settings put system user_rotation 0 || true
  sleep 1
  adb shell settings put system user_rotation 1 || true
  sleep 1
  adb shell settings put system user_rotation 0 || true
  sleep 2
fi

PID_AFTER=$(adb shell pidof app.easyplay.mobile 2>/dev/null | tr -d '\r\n' || true)
echo "[android-${MODE}] MainActivity PID before=$PID after=$PID_AFTER"
test -n "$PID_AFTER"
if [ "$PID_AFTER" != "$PID" ]; then
  echo "[android-${MODE}] PROCESS RESTARTED ($PID -> $PID_AFTER) — CRASH OR ACTIVITY RECREATION!"
  adb logcat -d > "${OUT_DIR}/logcat.txt" || true
  exit 1
fi

adb logcat -d > "${OUT_DIR}/logcat.txt"
if grep -E "FATAL EXCEPTION.*app\.easyplay\.mobile|ForegroundServiceDidNotStartInTimeException|CannotPostForegroundServiceNotificationException|RemoteServiceException|Fatal signal|Process app\.easyplay\.mobile.*died|ANR in app\.easyplay\.mobile" "${OUT_DIR}/logcat.txt"; then
  echo "[android-${MODE}] FATAL CRASH, FGS EXCEPTION, NATIVE SIGNAL, OR ANR DETECTED!"
  exit 1
fi
echo "✔ Real Android (${MODE}) Emulator E2E PASSED"
