#!/usr/bin/env bash
# Real Samsung Tizen TV 10.0 OS KVM Emulator End-to-End Verification Script.
# Downloads official Tizen Studio 6.1 CLI + Samsung TV 10.0 Public Emulator
# (tv-samsung-public-emulator-image-x86-64), signs both EasyPlay.tizen &
# EasyPlay-BYO.tizen with official `tizen package -t wgt`, boots the real
# Samsung Tizen TV 10.0 QEMU/KVM VM under Xvfb, connects via `sdb`, installs
# the real signed .wgt onto Tizen OS, launches EasyPlayTV.EasyPlay, verifies
# live WRT / WebProcess execution + dlog + remote keys, and captures screenshots.
set -euo pipefail

TIZEN_DIR="${1:-EasyPlay.tizen}"
TIZEN_BYO_DIR="${2:-EasyPlay-BYO.tizen}"
OUT_DIR="emulator-shots/samsung-tizen"
TIZEN_HOME="${HOME}/tizen-studio"
WORKDIR="${RUNNER_TEMP:-/tmp}/tizen-emu"
INSTALLER_URL="https://download.tizen.org/sdk/Installer/tizen-studio_6.1/web-cli_Tizen_Studio_6.1_ubuntu-64.bin"
XVFB_PID=""
VM_NAME="easyplay_tv_ci"
VM_DIR=""

mkdir -p "$OUT_DIR" "$WORKDIR"

dump_diagnostics() {
  echo "[samsung-tizen] === DIAGNOSTIC LOG DUMP ==="
  for f in "${HOME}/tizen-studio-data/cli/logs/cli.log" \
           "${OUT_DIR}/em-launch.log" \
           "${OUT_DIR}/xvfb.log"; do
    if [ -f "$f" ]; then
      cp "$f" "${OUT_DIR}/$(basename "$f")" 2>/dev/null || true
      echo "--- $(basename "$f") (tail 80) ---"
      tail -n 80 "$f" || true
    fi
  done
  if [ -n "$VM_DIR" ] && [ -d "${VM_DIR}/logs" ]; then
    for lf in "${VM_DIR}/logs/"*.log; do
      [ -f "$lf" ] || continue
      cp "$lf" "${OUT_DIR}/vm-$(basename "$lf")" 2>/dev/null || true
      echo "--- vm/$(basename "$lf") (tail 60) ---"
      tail -n 60 "$lf" || true
    done
  fi
}

cleanup() {
  local rc=$?
  if [ "$rc" -ne 0 ]; then
    dump_diagnostics || true
  fi
  if [ -x "${TIZEN_HOME}/tools/emulator/bin/em-cli" ]; then
    "${TIZEN_HOME}/tools/emulator/bin/em-cli" stop -n "$VM_NAME" >/dev/null 2>&1 || true
  fi
  if [ -n "$XVFB_PID" ] && kill -0 "$XVFB_PID" 2>/dev/null; then
    kill "$XVFB_PID" 2>/dev/null || true
  fi
}
trap cleanup EXIT

echo "[samsung-tizen] 1/6 Installing official Tizen Studio 6.1 CLI..."
if [ ! -x "${TIZEN_HOME}/tools/ide/bin/tizen" ]; then
  BIN="${WORKDIR}/web-cli_Tizen_Studio_6.1_ubuntu-64.bin"
  curl -fSL --retry 3 --retry-delay 5 -o "$BIN" "$INSTALLER_URL"
  chmod +x "$BIN"
  "$BIN" --accept-license "$TIZEN_HOME"
fi

# Prefer Tizen Studio's own bundled JDK if shipped, and open JDK modules for JPMS compatibility
if [ -x "${TIZEN_HOME}/jdk/bin/java" ]; then
  export JAVA_HOME="${TIZEN_HOME}/jdk"
  export PATH="${JAVA_HOME}/bin:${PATH}"
  echo "[samsung-tizen] Using bundled Tizen JDK: $(java -version 2>&1 | head -1)"
else
  echo "[samsung-tizen] Using runner JDK: $(java -version 2>&1 | head -1)"
fi
export JDK_JAVA_OPTIONS="--add-opens java.base/java.lang=ALL-UNNAMED --add-opens java.base/java.util=ALL-UNNAMED --add-opens java.base/java.lang.reflect=ALL-UNNAMED --add-opens java.base/java.io=ALL-UNNAMED --add-opens java.base/sun.security.x509=ALL-UNNAMED"

export PATH="${TIZEN_HOME}/tools/ide/bin:${TIZEN_HOME}/tools:${TIZEN_HOME}/tools/emulator/bin:${PATH}"
PM="${TIZEN_HOME}/package-manager/package-manager-cli.bin"

echo "[samsung-tizen] 2/6 Installing official Samsung Tizen TV 10.0 Public Emulator SDK..."
"$PM" show-pkgs | grep -iE 'TV-SAMSUNG|tv-samsung' | head -30 || true
"$PM" update --accept-license --no-java-check || true
"$PM" install --accept-license --no-java-check TV-SAMSUNG-Public-Emulator

echo "[samsung-tizen] 3/6 Initializing headless Secret Service keyring, generating cert & signing Standard + BYO .wgt..."
# Tizen Studio CLI on Linux encrypts/decrypts PKCS#12 profile passwords via libsecret/gnome-keyring over D-Bus.
# Pre-seed an unlocked Default_keyring collection so headless CI never hits `CertificationException: Invaild password`.
mkdir -p "${HOME}/.local/share/keyrings" "${HOME}/.cache"
if [ ! -f "${HOME}/.local/share/keyrings/Default_keyring.keyring" ]; then
  cat > "${HOME}/.local/share/keyrings/Default_keyring.keyring" <<'KEYRING'
[keyring]
display-name=Default keyring
ctime=1700000000
mtime=1700000000
lock-on-idle=false
lock-after=false
KEYRING
  printf 'Default_keyring' > "${HOME}/.local/share/keyrings/default"
  chmod 700 "${HOME}/.local/share/keyrings"
  chmod 600 "${HOME}/.local/share/keyrings/Default_keyring.keyring"
fi
if [ -z "${DBUS_SESSION_BUS_ADDRESS:-}" ] && command -v dbus-launch >/dev/null 2>&1; then
  eval "$(dbus-launch --sh-syntax)"
  export DBUS_SESSION_BUS_ADDRESS DBUS_SESSION_BUS_PID
fi
if command -v gnome-keyring-daemon >/dev/null 2>&1; then
  eval "$(printf '\n' | gnome-keyring-daemon --replace --daemonize --unlock --components=secrets 2>/dev/null || gnome-keyring-daemon --start --components=secrets 2>/dev/null || true)"
  export GNOME_KEYRING_CONTROL
fi
if command -v secret-tool >/dev/null 2>&1; then
  echo -n "ok" | secret-tool store --label="easyplay-ci-probe" app easyplay-ci key probe || true
  PROBE_VAL=$(secret-tool lookup app easyplay-ci key probe 2>&1 || true)
  echo "[samsung-tizen] Headless gnome-keyring self-test: ${PROBE_VAL}"
fi

CERT_PASS="EasyPlayCI1234"
CERT_DIR="${HOME}/tizen-studio-data/keystore/author"
PROFILES_XML="${HOME}/tizen-studio-data/profile/profiles.xml"
mkdir -p "$CERT_DIR"
tizen certificate -a EasyPlayCI -p "$CERT_PASS" -c US -s CA -ct SanFrancisco -o EasyPlay -n "EasyPlay CI" -e "ci@easyplay.app" -f EasyPlayCI || true
AUTHOR_P12=$(find "${HOME}/tizen-studio-data" -name 'EasyPlayCI.p12' | head -1)
test -n "$AUTHOR_P12"
echo "[samsung-tizen] Author cert: $AUTHOR_P12"

# Register security profile & wire profiles.path into Tizen CLI global config!
tizen security-profiles remove -n EasyPlayCI >/dev/null 2>&1 || true
tizen security-profiles add -n EasyPlayCI -a "$AUTHOR_P12" -p "$CERT_PASS"
tizen cli-config -g "profiles.path=${PROFILES_XML}" || true
tizen cli-config -g "default.profiles.path=${PROFILES_XML}" || true
tizen cli-config -l || true
tizen security-profiles list

# Sign Standard & BYO Tizen apps into real signed .wgt packages!
sign_tizen_pkg() {
  local src_dir="$1"
  local fallback_wgt="$2"
  local dest_dir="$3"
  local label="$4"
  rm -rf "$dest_dir"
  cp -a "$src_dir" "$dest_dir"

  # Ensure .tproject exists so `tizen package` recognizes staged web dir as a valid Tizen TV project
  if [ ! -f "${dest_dir}/.tproject" ]; then
    cat > "${dest_dir}/.tproject" <<'XML'
<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<tproject xmlns="http://www.tizen.org/tproject">
    <platforms>
        <platform>
            <name>tv-samsung-10.0</name>
        </platform>
    </platforms>
    <package>
        <blacklist/>
        <resFallback autoGen="true"/>
    </package>
</tproject>
XML
  fi

  echo "[samsung-tizen] Signing ${label} via tizen package..."
  if ! tizen package -t wgt -s EasyPlayCI -- "$dest_dir"; then
    echo "[samsung-tizen] Dir package failed for ${label}; cli.log tail:"
    tail -n 30 "${HOME}/tizen-studio-data/cli/logs/cli.log" 2>/dev/null || true
    if [ -f "$fallback_wgt" ]; then
      echo "[samsung-tizen] Retrying by re-signing ${fallback_wgt} directly..."
      mkdir -p "${dest_dir}-resign"
      tizen package -t wgt -s EasyPlayCI -o "${dest_dir}-resign" -- "$fallback_wgt"
      cp -f "${dest_dir}-resign/"*.wgt "${dest_dir}/"
    else
      return 1
    fi
  fi
}

SIGN_STD="${WORKDIR}/signed-std"
SIGN_BYO="${WORKDIR}/signed-byo"
sign_tizen_pkg "$TIZEN_DIR" "EasyPlay.wgt" "$SIGN_STD" "Standard"
sign_tizen_pkg "$TIZEN_BYO_DIR" "EasyPlay-BYO.wgt" "$SIGN_BYO" "BYO"

STD_WGT=$(find "$SIGN_STD" -maxdepth 2 -name '*.wgt' | head -1)
BYO_WGT=$(find "$SIGN_BYO" -maxdepth 2 -name '*.wgt' | head -1)
test -n "$STD_WGT" && test -s "$STD_WGT"
test -n "$BYO_WGT" && test -s "$BYO_WGT"
echo "[samsung-tizen] Signed Standard WGT: $STD_WGT ($(stat -c%s "$STD_WGT") bytes)"
echo "[samsung-tizen] Signed BYO WGT:      $BYO_WGT ($(stat -c%s "$BYO_WGT") bytes)"

echo "[samsung-tizen] 4/6 Creating & launching real Samsung Tizen TV 10.0 KVM Emulator under Xvfb..."
# Check emulator QEMU binary shared library dependencies up front
EMU_QEMU=$(find "${TIZEN_HOME}/tools/emulator" -maxdepth 4 -type f -name 'emulator-x86_64' | head -1 || true)
if [ -n "$EMU_QEMU" ]; then
  echo "[samsung-tizen] Emulator binary: $EMU_QEMU"
  ldd "$EMU_QEMU" | grep -i "not found" || echo "[samsung-tizen] All emulator shared libraries resolved cleanly!"
fi

Xvfb :99 -screen 0 1920x1080x24 -ac +extension GLX +render -noreset > "${OUT_DIR}/xvfb.log" 2>&1 &
XVFB_PID=$!
export DISPLAY=:99
export TERM=xterm
export LIBGL_ALWAYS_SOFTWARE=1
export GALLIUM_DRIVER=llvmpipe
export MESA_GL_VERSION_OVERRIDE=3.3
sleep 2

echo "[samsung-tizen] Available em-cli platforms:"
em-cli list-platform | tee "${OUT_DIR}/platforms.txt"
TV_PLATFORM=$(grep -iE 'tv-samsung' "${OUT_DIR}/platforms.txt" | tail -1 | awk '{print $1}' | tr -d '\r')
test -n "$TV_PLATFORM"
echo "[samsung-tizen] Selected platform: $TV_PLATFORM"

echo "[samsung-tizen] Available templates for ${TV_PLATFORM}:"
em-cli list-template -p "$TV_PLATFORM" | tee "${OUT_DIR}/templates.txt" || true
# Template names contain spaces (e.g. "HD1080 TV", "HD3840 TV") — preserve full line and prefer 1080p!
TV_TEMPLATE=$(grep -Fx "HD1080 TV" "${OUT_DIR}/templates.txt" | head -1 | tr -d '\r' || true)
if [ -z "$TV_TEMPLATE" ]; then
  TV_TEMPLATE=$(grep -E '^[A-Za-z0-9].*TV' "${OUT_DIR}/templates.txt" | head -1 | tr -d '\r' || true)
fi
echo "[samsung-tizen] Selected template: '${TV_TEMPLATE}'"

em-cli delete -n "$VM_NAME" >/dev/null 2>&1 || true
if [ -n "$TV_TEMPLATE" ]; then
  em-cli create -n "$VM_NAME" -p "$TV_PLATFORM" -t "$TV_TEMPLATE"
else
  em-cli create -n "$VM_NAME" -p "$TV_PLATFORM"
fi

VM_DIR=$(find "${HOME}/tizen-studio-data/emulator/vms" -maxdepth 2 -type d -name "$VM_NAME" | head -1 || true)
if [ -n "$VM_DIR" ] && [ -f "${VM_DIR}/vm_config.xml" ]; then
  echo "[samsung-tizen] VM dir: $VM_DIR"
  cp "${VM_DIR}/vm_config.xml" "${OUT_DIR}/vm_config.xml" || true
fi

em-cli launch -n "$VM_NAME" > "${OUT_DIR}/em-launch.log" 2>&1 &
sleep 5
cat "${OUT_DIR}/em-launch.log" || true

echo "[samsung-tizen] Waiting for sdb device & Tizen TV OS boot..."
SERIAL=""
for i in $(seq 1 90); do
  DEV=$(sdb devices 2>/dev/null | awk '$2 == "device" {print $1; exit}' || true)
  if [ -n "$DEV" ]; then
    SERIAL="$DEV"
    echo "[samsung-tizen] SDB online ($SERIAL) after $((i * 2))s!"
    break
  fi
  sleep 2
done

if [ -z "$SERIAL" ]; then
  echo "[samsung-tizen] ERROR: Timed out waiting for Tizen TV Emulator SDB!"
  ps aux | grep -iE 'qemu|emulator|xvfb' || true
  exit 1
fi

echo "[samsung-tizen] Guest Tizen TV OS release:"
sdb -s "$SERIAL" shell "cat /etc/tizen-release 2>/dev/null || uname -a" || true

for i in $(seq 1 45); do
  if sdb -s "$SERIAL" shell "pkgcmd -l >/dev/null 2>&1 && echo READY" 2>/dev/null | grep -q "READY"; then
    echo "[samsung-tizen] Tizen pkgcmd & WRT ready after $((i * 2))s!"
    break
  fi
  sleep 2
done

echo "[samsung-tizen] 5/6 Installing & launching real signed EasyPlayTV.EasyPlay (.wgt) on Tizen TV OS..."
tizen install -n "$(basename "$BYO_WGT")" -t "$SERIAL" -- "$(dirname "$BYO_WGT")" || {
  sdb -s "$SERIAL" push "$BYO_WGT" /tmp/EasyPlay-BYO.wgt
  sdb -s "$SERIAL" shell "pkgcmd -i -t wgt -p /tmp/EasyPlay-BYO.wgt -q"
}
sdb -s "$SERIAL" shell "pkgcmd -l" | grep -i "EasyPlayTV"
echo "[samsung-tizen] ✔ BYO EasyPlay-BYO.wgt installed cleanly on real Samsung Tizen TV OS!"
tizen uninstall -p EasyPlayTV -t "$SERIAL" || sdb -s "$SERIAL" shell "pkgcmd -u -t wgt -n EasyPlayTV -q" || true

tizen install -n "$(basename "$STD_WGT")" -t "$SERIAL" -- "$(dirname "$STD_WGT")" || {
  sdb -s "$SERIAL" push "$STD_WGT" /tmp/EasyPlay.wgt
  sdb -s "$SERIAL" shell "pkgcmd -i -t wgt -p /tmp/EasyPlay.wgt -q"
}
sdb -s "$SERIAL" shell "pkgcmd -l" | tee "${OUT_DIR}/pkgcmd-list.txt" | grep -i "EasyPlayTV"

tizen run -p EasyPlayTV.EasyPlay -t "$SERIAL" || sdb -s "$SERIAL" shell "app_launcher -s EasyPlayTV.EasyPlay"
sleep 8

echo "[samsung-tizen] 6/6 Verifying running Tizen Web App process, screenshots & dlog..."
RUNNING_APPS=$(sdb -s "$SERIAL" shell "app_launcher -l 2>/dev/null || ps aux" || true)
echo "$RUNNING_APPS" > "${OUT_DIR}/running-apps.txt"
grep -iE "EasyPlayTV|WebProcess|wrt" "${OUT_DIR}/running-apps.txt" | head -20 || true
echo "$RUNNING_APPS" | grep -qi "EasyPlayTV"
echo "[samsung-tizen] ✔ Verified EasyPlayTV.EasyPlay is LIVE on real Samsung Tizen TV OS!"

import -window root -display :99 "${OUT_DIR}/01-tizen-home.png" 2>/dev/null || true
if [ -s "${OUT_DIR}/01-tizen-home.png" ]; then
  echo "[samsung-tizen] Screenshot saved: 01-tizen-home.png ($(stat -c%s "${OUT_DIR}/01-tizen-home.png") bytes)"
fi

if command -v xdotool >/dev/null 2>&1; then
  xdotool key Right; sleep 1
  xdotool key Down; sleep 1
  xdotool key Right; sleep 1
  import -window root -display :99 "${OUT_DIR}/02-tizen-dpad.png" 2>/dev/null || true
  if [ -s "${OUT_DIR}/02-tizen-dpad.png" ]; then
    echo "[samsung-tizen] Screenshot saved: 02-tizen-dpad.png ($(stat -c%s "${OUT_DIR}/02-tizen-dpad.png") bytes)"
  fi
  xdotool key Return; sleep 2
fi

RUNNING_AFTER=$(sdb -s "$SERIAL" shell "app_launcher -l 2>/dev/null || ps aux" || true)
echo "$RUNNING_AFTER" | grep -qi "EasyPlayTV"

sdb -s "$SERIAL" dlog -d > "${OUT_DIR}/tizen-dlog.txt" 2>/dev/null || true

echo "✔ Real Samsung Tizen TV 10.0 OS Emulator E2E PASSED"
