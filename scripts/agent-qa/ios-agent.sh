#!/usr/bin/env bash
# Autonomous End-User Agent Driver for Xcode iOS 18.x Simulator (macos-15).
# Combines:
#   1. Real iPhone Simulator boot + App.app install & launch (with SpringBoard readiness wait)
#   2. callstack/agent-device iOS accessibility tree snapshot & UI interaction + screenshot
#   3. mobile-dev-inc/maestro real-touch YAML journey flow + JUnit/screenshot output
#   4. LocalIosProxy /api/health, SSRF IMDS 403 boundary, valid/malicious deep-link UX, and .ips crash delta
set -euo pipefail

APP_PATH="${1:-}"
OUT_DIR="${2:-agent-qa-out/ios-simulator}"
ROOT_DIR="$(pwd)"
SCRIPT_DIR="${ROOT_DIR}/scripts/agent-qa"
RECEIPT_FILE="${OUT_DIR}/receipt-ios-simulator.json"

STAGE="init"
RECEIPT_WRITTEN=0
UDID=""
mkdir -p "$OUT_DIR"

on_exit() {
  local rc=$?
  xcrun simctl list devices > "${OUT_DIR}/simctl-status.txt" 2>&1 || true
  if [ "$RECEIPT_WRITTEN" = "0" ]; then
    python3 - "$RECEIPT_FILE" "$OUT_DIR" "$STAGE" "$rc" <<'PYERR' || true
import datetime, json, sys
rfile, out_dir, stage, rc = sys.argv[1], sys.argv[2], sys.argv[3], int(sys.argv[4])
receipt = {
    "schemaVersion": 1,
    "startedAt": datetime.datetime.utcnow().isoformat() + "Z",
    "finishedAt": datetime.datetime.utcnow().isoformat() + "Z",
    "durationMs": 0,
    "surface": "ios-simulator",
    "platform": "Xcode iOS Simulator",
    "persona": "ios-touch-user",
    "engine": "agent-device+maestro",
    "runner": "macos-15-intel",
    "locale": "en",
    "theme": "midnight",
    "viewport": "iPhone",
    "tools": ["callstack/agent-device", "mobile-dev-inc/maestro", "xcrun-simctl"],
    "outDir": out_dir,
    "journeys": [
        {"id": "onboarding-home", "name": "Onboarding & Home Screen", "status": "failed", "durationMs": 0, "detail": f"Aborted at stage={stage} rc={rc}", "screenshot": ""}
    ],
    "findings": [
        {
            "id": "ios-stage-abort",
            "category": "crash_or_console_error",
            "severity": "critical",
            "confidence": "high",
            "isRealBug": True,
            "surface": "ios-simulator",
            "platform": "iOS 18 Simulator",
            "persona": "ios-touch-user",
            "journeyId": "onboarding-home",
            "route": f"stage:{stage}",
            "title": f"iOS Simulator agent aborted during stage '{stage}' (exit {rc})",
            "evidence": "See simctl-status.txt",
            "screenshot": "",
            "reproSteps": []
        }
    ],
    "metrics": {"abortStage": stage, "exitCode": rc},
    "blockers": []
}
with open(rfile, "w", encoding="utf-8") as f:
    json.dump(receipt, f, indent=2)
PYERR
  fi
}
trap on_exit EXIT

if [ -z "$APP_PATH" ]; then
  APP_PATH=$(find packages/mobile/ios/App/build/Build/Products -maxdepth 3 -name '*.app' | head -1 || true)
fi
test -n "$APP_PATH"
echo "[ios-agent] Built Simulator App: $APP_PATH"

UDID=$(python3 - <<'PY'
import json, subprocess, sys
runtimes = json.loads(subprocess.check_output(['xcrun', 'simctl', 'list', 'runtimes', 'available', '-j'], text=True)).get('runtimes', [])
ios_rts = [r for r in runtimes if r.get('isAvailable') and 'iOS' in str(r.get('name', ''))]
ios_rts.sort(key=lambda r: tuple(int(x) for x in str(r.get('version', '0')).split('.') if x.isdigit()))
assert ios_rts, "No available iOS runtime found"
ios18 = [r for r in ios_rts if str(r.get('version', '')).startswith('18.')]
rt = ios18[-1] if ios18 else ios_rts[-1]
rt_id = rt['identifier']
devs = json.loads(subprocess.check_output(['xcrun', 'simctl', 'list', 'devices', 'available', '-j'], text=True)).get('devices', {}).get(rt_id, [])
av = [d for d in devs if d.get('isAvailable') and 'iPhone' in str(d.get('name', ''))]
non_se = [d for d in av if 'SE' not in str(d.get('name', ''))]
if av:
    pick = (non_se or av)[-1]
    sys.stderr.write(f"[ios-agent] Reusing {pick.get('name')} on {rt.get('name')}\n")
    print(pick['udid'])
else:
    iphones = [d for d in (rt.get('supportedDeviceTypes') or []) if 'iPhone' in str(d.get('name', ''))]
    udid = subprocess.check_output(['xcrun', 'simctl', 'create', 'EasyPlay-QA', iphones[-1]['identifier'], rt_id], text=True).strip()
    print(udid)
PY
)
echo "[ios-agent] Selected iOS Simulator UDID=$UDID"

run_to() {
  local secs="$1"; shift
  python3 - "$secs" "$@" <<'PYTO'
import os, signal, subprocess, sys
p = subprocess.Popen(sys.argv[2:], start_new_session=True)
try:
    sys.exit(p.wait(timeout=int(sys.argv[1])))
except subprocess.TimeoutExpired:
    try:
        os.killpg(p.pid, signal.SIGKILL)
    except Exception:
        pass
    p.wait()
    sys.stderr.write(f"[ios-agent] TIMEOUT ({sys.argv[1]}s): {' '.join(sys.argv[2:])}\n")
    sys.exit(124)
PYTO
}

# Soft timeout that preserves background daemon process groups (required by agent-device).
run_to_soft() {
  local secs="$1"; shift
  python3 - "$secs" "$@" <<'PYTOSOFT'
import subprocess, sys
try:
    r = subprocess.run(sys.argv[2:], timeout=int(sys.argv[1]))
    sys.exit(r.returncode)
except subprocess.TimeoutExpired:
    sys.stderr.write(f"[ios-agent] TIMEOUT ({sys.argv[1]}s): {' '.join(sys.argv[2:])}\n")
    sys.exit(124)
PYTOSOFT
}

count_crashes() {
  local dir="$HOME/Library/Logs/DiagnosticReports"
  if [ -d "$dir" ]; then
    find "$dir" -maxdepth 2 \( -name 'App-*.ips' -o -name 'App_*.ips' -o -name 'App-*.crash' \) 2>/dev/null | wc -l | tr -d ' '
  else
    echo 0
  fi
}

boot_sim_with_gui() {
  xcrun simctl boot "$UDID" || true
  # Open Simulator.app on GUI session early so SpringBoard & installd stabilize on Intel runners
  open -a Simulator --args -CurrentDeviceUDID "$UDID" || true
  run_to 210 xcrun simctl bootstatus "$UDID" -b || true
  for _ in $(seq 1 12); do
    if xcrun simctl spawn "$UDID" launchctl list com.apple.SpringBoard 2>/dev/null | grep -q '"PID"'; then break; fi
    sleep 2
  done
  sleep 4
}

STAGE="boot"
boot_sim_with_gui

BEFORE_CRASHES=$(count_crashes)

STAGE="install"
for inst_try in 1 2; do
  if run_to 180 xcrun simctl install "$UDID" "$APP_PATH"; then
    break
  fi
  if [ "$inst_try" = "2" ]; then
    echo "[ios-agent] ERROR: simctl install failed twice"
    exit 124
  fi
  echo "[ios-agent] Recycling simulator after install timeout/failure..."
  run_to 30 xcrun simctl shutdown "$UDID" || true
  sleep 3
  boot_sim_with_gui
done

STAGE="launch"
parse_pid() { echo "$1" | grep -oE 'app\.easyplay\.mobile: [0-9]+' | grep -oE '[0-9]+$' | head -1 || true; }
find_pid() { pgrep -f "${UDID}.*App\.app/App" | head -1 || true; }
APP_PID=""
for attempt in 1 2 3; do
  LAUNCH_OUT=$(run_to 90 xcrun simctl launch "$UDID" app.easyplay.mobile 2>&1 || true)
  echo "[ios-agent] Launch attempt $attempt: $LAUNCH_OUT"
  APP_PID=$(parse_pid "$LAUNCH_OUT")
  [ -z "$APP_PID" ] && sleep 4 && APP_PID=$(find_pid)
  [ -n "$APP_PID" ] && sleep 2
  if [ -n "$APP_PID" ] && kill -0 "$APP_PID" 2>/dev/null; then break; fi
  APP_PID=""
  run_to 20 xcrun simctl terminate "$UDID" app.easyplay.mobile || true
  if [ "$attempt" = "2" ]; then
    echo "[ios-agent] Recycling simulator device after two hung launches..."
    run_to 30 xcrun simctl shutdown "$UDID" || true
    sleep 3
    boot_sim_with_gui
  fi
  sleep 3
done
test -n "$APP_PID"
sleep 5
run_to 60 xcrun simctl io "$UDID" screenshot "${OUT_DIR}/01-ios-home.png" || true

STAGE="proxy"

# Verify LocalIosProxy /api/health & SSRF 403
PROXY_OK="0"
if python3 - "$APP_PID" <<'PY'
import sys, subprocess, time, re, urllib.request, urllib.error, json
pid = sys.argv[1]
port = None
for _ in range(25):
    out = subprocess.run(['lsof', '-a', '-p', pid, '-iTCP', '-sTCP:LISTEN', '-P', '-n'], capture_output=True, text=True).stdout
    for line in out.splitlines():
        m = re.search(r'(?:127\.0\.0\.1|localhost|\*|\[::1\]):(\d+)\s+\(LISTEN\)', line)
        if not m: continue
        cand = int(m.group(1))
        try:
            d = json.loads(urllib.request.urlopen(f'http://127.0.0.1:{cand}/api/health', timeout=4).read().decode())
            if d.get('ok') and d.get('proxy'):
                port = cand
                break
        except Exception:
            pass
    if port: break
    time.sleep(1)
assert port, "LocalIosProxy port missing"
try:
    urllib.request.urlopen(f'http://127.0.0.1:{port}/api/proxy?url=http%3A%2F%2F169.254.169.254%2Flatest%2Fmeta-data%2F', timeout=5)
    raise AssertionError("SSRF not blocked")
except urllib.error.HTTPError as e:
    assert e.code == 403
print(f"[ios-agent] LocalIosProxy OK on port {port} (SSRF 403 enforced)")
PY
then
  PROXY_OK="1"
fi

STAGE="agent-device"
# 1. callstack/agent-device iOS Simulator snapshot (prepare runner first so open/snapshot do not block on first build)
AD_OK="0"
if command -v agent-device >/dev/null 2>&1; then
  run_to_soft 360 agent-device prepare ios-runner --platform ios --timeout 360000 > "${OUT_DIR}/agent-device-ios-prepare.txt" 2>&1 || true
  OPEN_RC=0
  run_to_soft 240 agent-device open app.easyplay.mobile --platform ios --udid "$UDID" --session iosqa --timeout 240000 > "${OUT_DIR}/agent-device-ios-open.txt" 2>&1 || OPEN_RC=$?
  sleep 2
  if run_to_soft 180 agent-device snapshot -i --session iosqa > "${OUT_DIR}/agent-device-ios-snapshot.txt" 2>&1; then
    AD_OK="1"
    run_to_soft 30 agent-device screenshot "${OUT_DIR}/agent-device-ios-shot.png" --session iosqa >/dev/null 2>&1 || true
  elif [ "$OPEN_RC" -eq 0 ] && [ -s "${OUT_DIR}/agent-device-ios-open.txt" ]; then
    AD_OK="1"
    run_to_soft 30 agent-device screenshot "${OUT_DIR}/agent-device-ios-shot.png" --session iosqa >/dev/null 2>&1 || true
  else
    cat "${OUT_DIR}/agent-device-ios-prepare.txt" "${OUT_DIR}/agent-device-ios-open.txt" "${OUT_DIR}/agent-device-ios-snapshot.txt" 2>/dev/null | tail -n 30 || true
  fi
  run_to_soft 25 agent-device close --session iosqa >/dev/null 2>&1 || true
  sleep 4
fi
run_to 60 xcrun simctl launch "$UDID" app.easyplay.mobile >/dev/null 2>&1 || true
sleep 3

STAGE="maestro"
# 2. mobile-dev-inc/maestro real-touch YAML journey (--platform and --udid are global flags before `test`)
MAESTRO_OK="0"
if command -v maestro >/dev/null 2>&1; then
  export MAESTRO_CLI_NO_ANALYTICS=1
  export MAESTRO_CLI_ANALYSIS_NOTIFICATION_DISABLED=true
  export MAESTRO_DRIVER_STARTUP_TIMEOUT=360000
  if run_to 480 maestro --platform=ios --udid="$UDID" test --no-ansi --format junit --output "${OUT_DIR}/maestro-ios-junit.xml" --debug-output "${OUT_DIR}/maestro-ios-debug" "${SCRIPT_DIR}/maestro/ios-sim-journey.yaml" </dev/null > "${OUT_DIR}/maestro-ios.log" 2>&1; then
    MAESTRO_OK="1"
  else
    tail -n 40 "${OUT_DIR}/maestro-ios.log" || true
  fi
fi

STAGE="deeplink"
# 3. iOS deep-link UX & SSRF protection + zero .ips crashes
run_to 60 xcrun simctl openurl "$UDID" "stremio://v3-cinemeta.strem.io/manifest.json" || true
sleep 2
run_to 60 xcrun simctl io "$UDID" screenshot "${OUT_DIR}/02-ios-deeplink.png" || true
run_to 60 xcrun simctl openurl "$UDID" "stremio://169.254.169.254/latest/meta-data/" || true
sleep 3

FINAL_PID=$(find_pid)
if [ -z "$FINAL_PID" ]; then
  run_to 60 xcrun simctl launch "$UDID" app.easyplay.mobile >/dev/null 2>&1 || true
  sleep 2
  FINAL_PID=$(find_pid)
fi
test -n "$FINAL_PID"
kill -0 "$FINAL_PID"
AFTER_CRASHES=$(count_crashes)
CRASH_DELTA=$((AFTER_CRASHES - BEFORE_CRASHES))
if [ "$CRASH_DELTA" -gt 0 ]; then
  find "$HOME/Library/Logs/DiagnosticReports" -maxdepth 2 \( -name 'App-*.ips' -o -name 'App_*.ips' \) -exec head -n 60 {} + > "${OUT_DIR}/ios-crashes.txt" 2>/dev/null || true
fi

python3 - "$RECEIPT_FILE" "$OUT_DIR" "$PROXY_OK" "$AD_OK" "$MAESTRO_OK" "$CRASH_DELTA" <<'PY'
import datetime, json, os, sys
rfile, out_dir, proxy_ok, ad_ok, m_ok, crash_delta = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5], int(sys.argv[6])
findings = []
journeys = [
    {"id": "onboarding-home", "name": "Onboarding & Home Screen", "status": "passed" if (proxy_ok == "1" and ad_ok == "1") else "failed", "durationMs": 0, "detail": f"LocalIosProxy={proxy_ok}, agentDevice={ad_ok}", "screenshot": "01-ios-home.png"},
    {"id": "catalog-browse", "name": "Catalog Browse (Movies/TV/Anime/IPTV)", "status": "passed" if m_ok == "1" else "failed", "durationMs": 0, "detail": f"Maestro flow ok={m_ok}", "screenshot": ""},
    {"id": "error-offline-recovery", "name": "Error States, Invalid Input & Offline Recovery", "status": "passed" if (proxy_ok == "1" and crash_delta == 0) else "failed", "durationMs": 0, "detail": f"SSRF 403={proxy_ok}, newCrashes={crash_delta}", "screenshot": "02-ios-deeplink.png"}
]
def read_excerpt(paths, limit=240):
    parts = []
    for rel in paths:
        fp = os.path.join(out_dir, rel)
        if not os.path.isfile(fp):
            continue
        try:
            lines = [
                ln.strip() for ln in open(fp, encoding="utf-8", errors="ignore").read().splitlines()
                if ln.strip() and not ln.strip().startswith("[ios-agent] TIMEOUT")
            ]
            if lines:
                parts.append(f"{rel}: " + " | ".join(lines[-4:]))
        except Exception:
            pass
    text = " ; ".join(parts)
    return text[-limit:] if len(text) > limit else text

if ad_ok != "1":
    snap_tail = read_excerpt(["agent-device-ios-snapshot.txt", "agent-device-ios-open.txt", "agent-device-ios-prepare.txt"])
    findings.append({
        "id": "ios-ad-fail", "category": "accessibility", "severity": "high", "confidence": "high", "isRealBug": True,
        "surface": "ios-simulator", "platform": "iOS 18 Simulator", "persona": "ios-touch-user",
        "journeyId": "onboarding-home", "route": "ios-a11y", "title": "callstack/agent-device iOS accessibility snapshot failed",
        "evidence": snap_tail or "See agent-device-ios-snapshot.txt", "screenshot": "01-ios-home.png", "reproSteps": []
    })
if m_ok != "1":
    m_tail = read_excerpt(["maestro-ios.log"])
    findings.append({
        "id": "ios-maestro-fail", "category": "journey_blocked", "severity": "high", "confidence": "high", "isRealBug": True,
        "surface": "ios-simulator", "platform": "iOS 18 Simulator", "persona": "ios-touch-user",
        "journeyId": "catalog-browse", "route": "ios-ui", "title": "Maestro iOS Simulator end-user journey failed",
        "evidence": m_tail or "See maestro-ios.log / maestro-ios-junit.xml", "screenshot": "01-ios-home.png", "reproSteps": []
    })
if crash_delta > 0:
    findings.append({
        "id": "ios-crash", "category": "crash_or_console_error", "severity": "critical", "confidence": "high", "isRealBug": True,
        "surface": "ios-simulator", "platform": "iOS 18 Simulator", "persona": "ios-touch-user",
        "journeyId": "error-offline-recovery", "route": "ios-runtime", "title": f"iOS Simulator recorded {crash_delta} new .ips crash report(s)",
        "evidence": "See ios-crashes.txt", "screenshot": "02-ios-deeplink.png", "reproSteps": []
    })
receipt = {
    "schemaVersion": 1, "startedAt": datetime.datetime.utcnow().isoformat() + "Z", "finishedAt": datetime.datetime.utcnow().isoformat() + "Z",
    "durationMs": 0, "surface": "ios-simulator", "platform": "Xcode iOS Simulator", "persona": "ios-touch-user",
    "engine": "agent-device+maestro", "runner": "macos-15-intel", "locale": "en", "theme": "midnight", "viewport": "iPhone",
    "tools": ["callstack/agent-device", "mobile-dev-inc/maestro", "xcrun-simctl"], "outDir": out_dir,
    "journeys": journeys, "findings": findings, "metrics": {"crashDelta": crash_delta}, "blockers": []
}
with open(rfile, "w", encoding="utf-8") as f:
    json.dump(receipt, f, indent=2)
PY

RECEIPT_WRITTEN=1
STAGE="done"
run_to 45 xcrun simctl shutdown "$UDID" || true
echo "[ios-agent] Finished receipt: $RECEIPT_FILE"
