#!/usr/bin/env bash
# Autonomous End-User Agent Driver for Android 14 Phone & Android TV 14 Leanback KVM Emulators.
# Combines:
#   1. callstack/agent-device accessibility snapshot + native inspection
#   2. mobile-dev-inc/maestro declarative human-signal YAML flow (Phone mode) + adb screenrecord
#   3. Live Android WebView CDP UX/Daylight/Arabic-RTL/overflow audit (`app-debug.apk`)
#   4. OS-level font_scale=1.35 large-text & portrait/landscape rotation stress + deep-links
#   5. Zero-crash PID / logcat verification and structured receipt JSON output
set -euo pipefail

MODE="${1:-phone}"
APK_PATH="${2:-packages/mobile/android/app/build/outputs/apk/debug/app-debug.apk}"
OUT_DIR="${3:-agent-qa-out/android-${MODE}}"
ROOT_DIR="$(pwd)"
SCRIPT_DIR="${ROOT_DIR}/scripts/agent-qa"
RECEIPT_FILE="${OUT_DIR}/receipt-android-${MODE}.json"

mkdir -p "$OUT_DIR"

echo "[android-agent:${MODE}] Waiting for emulator..."
adb wait-for-device
for _ in $(seq 1 60); do
  if [ "$(adb shell getprop sys.boot_completed 2>/dev/null | tr -d '\r\n' || true)" = "1" ]; then
    break
  fi
  sleep 2
done
timeout 30 adb shell am wait-for-broadcast-idle >/dev/null 2>&1 || true

echo "[android-agent:${MODE}] Installing debug APK: $APK_PATH"
test -s "$APK_PATH"
adb install -r -t "$APK_PATH"
timeout 30 adb shell am wait-for-broadcast-idle >/dev/null 2>&1 || true
adb logcat -c

if [ "$MODE" = "tv" ]; then
  adb shell am start -W -c android.intent.category.LEANBACK_LAUNCHER -n app.easyplay.mobile/.MainActivity
else
  adb shell am start -W -n app.easyplay.mobile/.MainActivity
fi

PID=""
for _ in $(seq 1 20); do
  PID=$(adb shell pidof app.easyplay.mobile 2>/dev/null | tr -d '\r\n' || true)
  [ -n "$PID" ] && break
  sleep 1
done
test -n "$PID"
echo "[android-agent:${MODE}] MainActivity PID=$PID"
sleep 5

# Initialize base receipt JSON so every step appends findings cleanly
python3 - "$RECEIPT_FILE" "$MODE" "$OUT_DIR" <<'PY'
import datetime, json, sys
rfile, mode, out_dir = sys.argv[1], sys.argv[2], sys.argv[3]
receipt = {
    "schemaVersion": 1,
    "startedAt": datetime.datetime.utcnow().isoformat() + "Z",
    "finishedAt": "",
    "durationMs": 0,
    "surface": f"android-{mode}",
    "platform": "Android 14 TV KVM" if mode == "tv" else "Android 14 Phone KVM",
    "persona": f"android-{mode}-enduser",
    "engine": "agent-device+maestro+webview-cdp",
    "runner": "ubuntu-kvm",
    "locale": "en",
    "theme": "midnight",
    "viewport": "1920x1080" if mode == "tv" else "pixel_4",
    "tools": ["callstack/agent-device", "mobile-dev-inc/maestro", "webview-cdp"] if mode == "phone" else ["callstack/agent-device", "adb-dpad", "webview-cdp"],
    "outDir": out_dir,
    "journeys": [],
    "findings": [],
    "metrics": {},
    "blockers": []
}
with open(rfile, "w", encoding="utf-8") as f:
    json.dump(receipt, f, indent=2)
PY

# Background screen recording (max 60s, pulled after flow)
REC_PID=""
timeout 65 adb shell screenrecord --time-limit 60 /sdcard/agent-qa.mp4 >/dev/null 2>&1 &
REC_PID=$!

take_shot() {
  local dest="$1"
  timeout 12 adb emu screenrecord screenshot "$dest" 2>/dev/null || true
  if [ ! -s "$dest" ]; then
    timeout 12 adb exec-out screencap -p > "$dest" 2>/dev/null || rm -f "$dest"
  fi
}

take_shot "${OUT_DIR}/01-launch.png"

# 1. callstack/agent-device accessibility snapshot
echo "[android-agent:${MODE}] Running callstack/agent-device snapshot..."
AD_STATUS="passed"
AD_DETAIL=""
if command -v agent-device >/dev/null 2>&1; then
  timeout 45 agent-device open app.easyplay.mobile --platform android > "${OUT_DIR}/agent-device-open.txt" 2>&1 || true
  if timeout 45 agent-device snapshot > "${OUT_DIR}/agent-device-snapshot.txt" 2>&1; then
    SNAP_LINES=$(wc -l < "${OUT_DIR}/agent-device-snapshot.txt" | tr -d ' ')
    AD_DETAIL="snapshot_lines=${SNAP_LINES}"
    echo "[android-agent:${MODE}] agent-device captured ${SNAP_LINES} accessibility nodes"
    timeout 30 agent-device screenshot "${OUT_DIR}/agent-device-shot.png" >/dev/null 2>&1 || true
  else
    AD_STATUS="failed"
    AD_DETAIL="agent-device snapshot failed (see agent-device-snapshot.txt)"
  fi
  timeout 15 agent-device close >/dev/null 2>&1 || true
else
  AD_STATUS="failed"
  AD_DETAIL="agent-device CLI missing"
fi

# agent-device close sends force-stop; capture phase-1 logcat and re-launch MainActivity cleanly
adb logcat -d > "${OUT_DIR}/logcat-phase1.txt" || true
if [ "$MODE" = "tv" ]; then
  adb shell am start -W -c android.intent.category.LEANBACK_LAUNCHER -n app.easyplay.mobile/.MainActivity >/dev/null 2>&1 || true
else
  adb shell am start -W -n app.easyplay.mobile/.MainActivity >/dev/null 2>&1 || true
fi
sleep 3

# 2. mobile-dev-inc/maestro real-touch user flow (Phone mode)
MAESTRO_STATUS="passed"
MAESTRO_DETAIL=""
if [ "$MODE" = "phone" ]; then
  if command -v maestro >/dev/null 2>&1; then
    echo "[android-agent:${MODE}] Running mobile-dev-inc/maestro YAML user journey..."
    export MAESTRO_CLI_NO_ANALYTICS=1
    export MAESTRO_CLI_ANALYSIS_NOTIFICATION_DISABLED=true
    if timeout 240 maestro test --no-ansi --format junit --output "${OUT_DIR}/maestro-junit.xml" --debug-output "${OUT_DIR}/maestro-debug" "${SCRIPT_DIR}/maestro/android-phone-journey.yaml" > "${OUT_DIR}/maestro.log" 2>&1; then
      MAESTRO_DETAIL="Maestro YAML journey completed cleanly"
    else
      MAESTRO_STATUS="failed"
      MAESTRO_DETAIL="Maestro failed: $(tail -c 220 "${OUT_DIR}/maestro.log" 2>/dev/null | tr '\n' ' ')"
      tail -n 40 "${OUT_DIR}/maestro.log" || true
    fi
  else
    MAESTRO_STATUS="failed"
    MAESTRO_DETAIL="maestro CLI missing"
  fi
else
  # Android TV 14 Leanback: drive real hardware D-Pad remote keys across 10ft interface
  for key in KEYCODE_DPAD_RIGHT KEYCODE_DPAD_RIGHT KEYCODE_DPAD_DOWN KEYCODE_DPAD_RIGHT KEYCODE_DPAD_LEFT KEYCODE_DPAD_UP; do
    adb shell input keyevent "$key"
    sleep 1
  done
  take_shot "${OUT_DIR}/02-tv-dpad.png"
  MAESTRO_DETAIL="Leanback D-Pad keys executed"
fi

# 3. Live Android WebView CDP UX / Daylight Contrast / Arabic RTL audit
echo "[android-agent:${MODE}] Ensuring MainActivity foreground & forwarding WebView DevTools socket..."
adb logcat -d >> "${OUT_DIR}/logcat-phase1.txt" 2>/dev/null || true
CUR_PID=$(adb shell pidof app.easyplay.mobile 2>/dev/null | tr -d '\r\n' || true)
if [ -z "$CUR_PID" ]; then
  if [ "$MODE" = "tv" ]; then
    adb shell am start -W -c android.intent.category.LEANBACK_LAUNCHER -n app.easyplay.mobile/.MainActivity >/dev/null 2>&1 || true
  else
    adb shell am start -W -n app.easyplay.mobile/.MainActivity >/dev/null 2>&1 || true
  fi
  for _ in $(seq 1 15); do
    CUR_PID=$(adb shell pidof app.easyplay.mobile 2>/dev/null | tr -d '\r\n' || true)
    [ -n "$CUR_PID" ] && break
    sleep 1
  done
  sleep 3
fi
adb logcat -c || true
PID_BASELINE="$CUR_PID"
SOCK_NAME="webview_devtools_remote_${CUR_PID}"
if [ -n "$CUR_PID" ]; then
  for _ in $(seq 1 10); do
    adb shell cat /proc/net/unix 2>/dev/null | grep -q "$SOCK_NAME" && break
    sleep 1
  done
fi
if [ -n "$CUR_PID" ] && adb shell cat /proc/net/unix 2>/dev/null | grep -q "$SOCK_NAME"; then
  adb forward tcp:19222 "localabstract:${SOCK_NAME}"
  node "${SCRIPT_DIR}/android-webview-cdp-audit.mjs" --port 19222 --mode "$MODE" --out "$OUT_DIR" --receipt "$RECEIPT_FILE"
  adb forward --remove tcp:19222 || true
else
  echo "[android-agent:${MODE}] WARNING: ${SOCK_NAME} socket not exposed; recording blocker"
  python3 - "$RECEIPT_FILE" "$MODE" <<'PY'
import json, sys
rfile, mode = sys.argv[1], sys.argv[2]
d = json.load(open(rfile))
d["blockers"].append(f"Android {mode} WebView DevTools socket not found in /proc/net/unix")
json.dump(d, open(rfile, "w"), indent=2)
PY
fi

# 4. OS accessibility font_scale=1.35 + rotation + deep-link + back/forward stress
if [ "$MODE" = "phone" ]; then
  adb shell settings put system font_scale 1.35 || true
  sleep 2
  take_shot "${OUT_DIR}/03-large-font.png"
  adb shell settings put system font_scale 1.0 || true

  adb shell settings put system accelerometer_rotation 0 || true
  adb shell settings put system user_rotation 1 || true
  sleep 2
  take_shot "${OUT_DIR}/04-landscape.png"
  adb shell settings put system user_rotation 0 || true
  sleep 1

  adb shell am start -a android.intent.action.VIEW -d "stremio://v3-cinemeta.strem.io/manifest.json" app.easyplay.mobile
  sleep 2
  take_shot "${OUT_DIR}/05-deeplink.png"
fi

# Stop screen recording and pull MP4 artifact
if [ -n "$REC_PID" ]; then
  adb shell pkill -SIGINT screenrecord 2>/dev/null || true
  wait "$REC_PID" 2>/dev/null || true
fi
adb pull /sdcard/agent-qa.mp4 "${OUT_DIR}/android-${MODE}-recording.mp4" 2>/dev/null || true

PID_AFTER=$(adb shell pidof app.easyplay.mobile 2>/dev/null | tr -d '\r\n' || true)
adb logcat -d > "${OUT_DIR}/logcat.txt" || true
FATAL_CRASH=0
if [ -z "$PID_AFTER" ] || [ -n "$PID_BASELINE" -a "$PID_AFTER" != "$PID_BASELINE" ]; then
  FATAL_CRASH=1
fi
touch "${OUT_DIR}/logcat-phase1.txt"
if grep -qE "FATAL EXCEPTION.*app\.easyplay\.mobile|ForegroundServiceDidNotStartInTimeException|Fatal signal|ANR in app\.easyplay\.mobile" "${OUT_DIR}/logcat-phase1.txt" "${OUT_DIR}/logcat.txt"; then
  FATAL_CRASH=1
fi

python3 - "$RECEIPT_FILE" "$MODE" "$AD_STATUS" "$AD_DETAIL" "$MAESTRO_STATUS" "$MAESTRO_DETAIL" "$FATAL_CRASH" "$PID_BASELINE" "$PID_AFTER" <<'PY'
import datetime, json, sys
rfile, mode, ad_st, ad_det, m_st, m_det, crash, pid_a, pid_b = sys.argv[1:]
d = json.load(open(rfile))

def add_j(jid, name, st, det):
    if not any(j["id"] == jid for j in d["journeys"]):
        d["journeys"].append({"id": jid, "name": name, "status": st, "durationMs": 0, "detail": det, "screenshot": ""})

if ad_st != "passed":
    d["findings"].append({
        "id": f"android-{mode}-ad", "category": "accessibility", "severity": "high", "confidence": "high", "isRealBug": True,
        "surface": f"android-{mode}", "platform": d["platform"], "persona": d["persona"],
        "journeyId": "onboarding-home", "route": "native-a11y", "title": "callstack/agent-device accessibility snapshot failed",
        "evidence": ad_det, "screenshot": "01-launch.png", "reproSteps": ["Launch app", "Run agent-device snapshot"]
    })

if mode == "phone":
    if m_st != "passed":
        d["findings"].append({
            "id": "android-phone-maestro", "category": "journey_blocked", "severity": "high", "confidence": "high", "isRealBug": True,
            "surface": "android-phone", "platform": d["platform"], "persona": d["persona"],
            "journeyId": "navigation-back-recovery", "route": "native-ui", "title": "Maestro end-user mobile flow failed",
            "evidence": m_det, "screenshot": "01-launch.png", "reproSteps": ["Run maestro android-phone-journey.yaml"]
        })
    add_j("navigation-back-recovery", "Back / Forward History & Escape Recovery", m_st, m_det)

if crash == "1":
    d["findings"].append({
        "id": f"android-{mode}-crash", "category": "crash_or_console_error", "severity": "critical", "confidence": "high", "isRealBug": True,
        "surface": f"android-{mode}", "platform": d["platform"], "persona": d["persona"],
        "journeyId": "error-offline-recovery", "route": "android-os", "title": f"Android {mode} process crashed/restarted ({pid_a} -> {pid_b})",
        "evidence": "See logcat.txt for FATAL EXCEPTION / ANR / signal", "screenshot": "04-landscape.png", "reproSteps": []
    })

d["metrics"]["agentDevice"] = ad_det
d["metrics"]["pidBefore"] = pid_a
d["metrics"]["pidAfter"] = pid_b
d["finishedAt"] = datetime.datetime.utcnow().isoformat() + "Z"
json.dump(d, open(rfile, "w"), indent=2)
PY

echo "[android-agent:${MODE}] Finished receipt: $RECEIPT_FILE"
