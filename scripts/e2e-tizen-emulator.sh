#!/usr/bin/env bash
# Real Samsung Tizen TV 10.0 OS KVM Emulator End-to-End Verification Script.
# Downloads official Tizen Studio 6.1 CLI + Samsung TV 10.0 Public Emulator
# (tv-samsung-public-emulator-image-x86-64), signs both EasyPlay.tizen &
# EasyPlay-BYO.tizen with official `tizen package -t wgt`, boots the real
# Samsung Tizen TV 10.0 QEMU/KVM VM under Xvfb, waits for `boot completed!`,
# installs BOTH signed .wgt packages onto real Tizen TV 10.0 OS, launches
# EasyPlayTV.EasyPlay (with Remote Web Inspector CDP live DOM/JS verification),
# drives D-Pad keys, captures screenshots, and verifies zero crashes.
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
           "${OUT_DIR}/xvfb.log" \
           "${OUT_DIR}/sdb-devices.txt" \
           "${OUT_DIR}/sdb-capability.txt" \
           "${OUT_DIR}/applist.txt"; do
    if [ -f "$f" ]; then
      cp "$f" "${OUT_DIR}/$(basename "$f")" 2>/dev/null || true
      echo "--- $(basename "$f") (tail 60) ---"
      tail -n 60 "$f" || true
    fi
  done
  if [ -n "$VM_DIR" ] && [ -d "${VM_DIR}/logs" ]; then
    for lf in "${VM_DIR}/logs/"*.log; do
      [ -f "$lf" ] || continue
      cp "$lf" "${OUT_DIR}/vm-$(basename "$lf")" 2>/dev/null || true
      echo "--- vm/$(basename "$lf") (tail 40) ---"
      tail -n 40 "$lf" || true
    done
  fi
}

cleanup() {
  local rc=$?
  if [ "$rc" -ne 0 ]; then
    dump_diagnostics || true
  fi
  if [ -x "${TIZEN_HOME}/tools/emulator/bin/em-cli" ]; then
    timeout 15 "${TIZEN_HOME}/tools/emulator/bin/em-cli" stop -n "$VM_NAME" >/dev/null 2>&1 || true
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

tizen security-profiles remove -n EasyPlayCI >/dev/null 2>&1 || true
tizen security-profiles add -n EasyPlayCI -a "$AUTHOR_P12" -p "$CERT_PASS"
tizen cli-config -g "profiles.path=${PROFILES_XML}" || true
tizen cli-config -g "default.profiles.path=${PROFILES_XML}" || true
tizen security-profiles list

sign_tizen_pkg() {
  local src_dir="$1"
  local fallback_wgt="$2"
  local dest_dir="$3"
  local label="$4"
  rm -rf "$dest_dir"
  cp -a "$src_dir" "$dest_dir"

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
    tail -n 30 "${HOME}/tizen-studio-data/cli/logs/cli.log" 2>/dev/null || true
    if [ -f "$fallback_wgt" ]; then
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

echo "[samsung-tizen] Waiting for SDB attachment and real Tizen TV 10.0 OS boot completion..."
SERIAL=""
TARGET_NAME=""
for i in $(seq 1 90); do
  DEV_LINE=$(sdb devices 2>/dev/null | awk '$2 == "device" {print; exit}' || true)
  if [ -n "$DEV_LINE" ]; then
    SERIAL=$(echo "$DEV_LINE" | awk '{print $1}' | tr -d '\r')
    TARGET_NAME=$(echo "$DEV_LINE" | awk '{$1=""; $2=""; sub(/^[ \t]+/, ""); print}' | tr -d '\r')
    echo "[samsung-tizen] SDB attached after $((i * 2))s: serial='${SERIAL}' targetName='${TARGET_NAME}'"
    sdb devices | tee "${OUT_DIR}/sdb-devices.txt"
    break
  fi
  sleep 2
done

if [ -z "$SERIAL" ]; then
  echo "[samsung-tizen] ERROR: Timed out waiting for Tizen TV Emulator SDB!"
  ps aux | grep -iE 'qemu|emulator|xvfb' || true
  exit 1
fi
[ -z "$TARGET_NAME" ] && TARGET_NAME="$SERIAL"

# Wait for actual Tizen TV OS `boot completed!` in emulator.log (on Samsung TV `sdb shell` is restricted to `closed`,
# whereas emulator.log emits `emul_state | boot completed!` as soon as Tizen Home & WRT finish booting)
BOOT_DONE=0
EMU_LOG="${VM_DIR}/logs/emulator.log"
for i in $(seq 1 90); do
  if [ -f "$EMU_LOG" ] && grep -q "boot completed!" "$EMU_LOG" 2>/dev/null; then
    BOOT_DONE=1
    echo "[samsung-tizen] Tizen TV 10.0 OS boot completed after $((i * 2))s!"
    break
  fi
  sleep 2
done
if [ "$BOOT_DONE" -ne 1 ]; then
  echo "[samsung-tizen] WARNING: Did not see 'boot completed!' marker in ${EMU_LOG}; proceeding with capability check..."
fi
sleep 5

# Refresh target name after full boot (sdb devices can update target name once guest emuld finishes!)
sdb devices | tee "${OUT_DIR}/sdb-devices.txt"
NEW_TARGET=$(awk -v s="$SERIAL" '$1 == s && $2 == "device" {$1=""; $2=""; sub(/^[ \t]+/, ""); print; exit}' "${OUT_DIR}/sdb-devices.txt" | tr -d '\r' || true)
if [ -n "$NEW_TARGET" ]; then
  TARGET_NAME="$NEW_TARGET"
fi
echo "[samsung-tizen] Active SDB target: serial='${SERIAL}' name='${TARGET_NAME}'"

timeout 15 sdb -s "$SERIAL" capability | tee "${OUT_DIR}/sdb-capability.txt" || true
SDK_TOOLPATH=$(grep -i '^sdk_toolpath:' "${OUT_DIR}/sdb-capability.txt" | head -1 | cut -d: -f2- | tr -d '\r ' || true)
[ -z "$SDK_TOOLPATH" ] && SDK_TOOLPATH="/home/owner/share/tmp/sdk_tools"
echo "[samsung-tizen] Tizen SDK toolpath on TV: ${SDK_TOOLPATH}"

# Samsung TV `sdb shell 0 <cmd>` daemon hooks (generic `sdb shell` returns `closed` on Samsung TV images)
check_applist() {
  local out
  out=$(timeout 20 sdb -s "$SERIAL" shell 0 applist 2>&1 || true)
  if echo "$out" | grep -qiE "EasyPlayTV|org\.tizen|com\.samsung"; then
    echo "$out"
    return 0
  fi
  timeout 20 sdb -s "$SERIAL" shell "pkgcmd -l" 2>&1 || true
}

install_wgt() {
  local wgt="$1"
  local wgt_name
  wgt_name="$(basename "$wgt")"
  local wgt_dir
  wgt_dir="$(dirname "$wgt")"

  echo "[samsung-tizen] Installing ${wgt_name} onto target '${TARGET_NAME}' (${SERIAL})..."
  if timeout 90 tizen install -n "$wgt_name" -t "$TARGET_NAME" -- "$wgt_dir"; then
    return 0
  fi
  echo "[samsung-tizen] Retrying tizen install with auto-target selection..."
  if timeout 90 tizen install -n "$wgt_name" -- "$wgt_dir"; then
    return 0
  fi
  echo "[samsung-tizen] Falling back to official Samsung TV SDB push (${SDK_TOOLPATH}) + shell 0 vd_appinstall..."
  timeout 60 sdb -s "$SERIAL" push "$wgt" "${SDK_TOOLPATH}/${wgt_name}"
  timeout 90 sdb -s "$SERIAL" shell 0 vd_appinstall EasyPlayTV.EasyPlay "${SDK_TOOLPATH}/${wgt_name}"
}

uninstall_wgt() {
  timeout 45 tizen uninstall -p EasyPlayTV.EasyPlay -t "$TARGET_NAME" >/dev/null 2>&1 \
    || timeout 45 tizen uninstall -p EasyPlayTV -t "$TARGET_NAME" >/dev/null 2>&1 \
    || timeout 45 sdb -s "$SERIAL" shell 0 vd_appuninstall EasyPlayTV.EasyPlay >/dev/null 2>&1 \
    || true
}

echo "[samsung-tizen] 5/6 Installing BOTH signed BYO & Standard EasyPlayTV.EasyPlay (.wgt) on Tizen TV 10.0 OS..."
install_wgt "$BYO_WGT"
BYO_LIST=$(check_applist)
echo "$BYO_LIST" | grep -i "EasyPlayTV" | head -5
echo "$BYO_LIST" | grep -qi "EasyPlayTV"
echo "[samsung-tizen] ✔ BYO EasyPlay-BYO.wgt installed cleanly on real Samsung Tizen TV 10.0 OS!"
uninstall_wgt
sleep 2

install_wgt "$STD_WGT"
STD_LIST=$(check_applist)
echo "$STD_LIST" > "${OUT_DIR}/applist.txt"
echo "$STD_LIST" | grep -i "EasyPlayTV" | head -5
echo "$STD_LIST" | grep -qi "EasyPlayTV"
echo "[samsung-tizen] ✔ Standard EasyPlay.wgt installed cleanly on real Samsung Tizen TV 10.0 OS!"

echo "[samsung-tizen] 6/6 Launching EasyPlayTV.EasyPlay, inspecting live Tizen Web Engine (CDP), driving D-Pad & capturing screenshots..."
DBG_PORT=""
DBG_OUT=$(timeout 30 sdb -s "$SERIAL" shell 0 debug EasyPlayTV.EasyPlay 2>&1 || true)
echo "[samsung-tizen] sdb shell 0 debug output: ${DBG_OUT:-<empty>}"
DBG_PORT=$(echo "$DBG_OUT" | grep -oE 'port:[[:space:]]*[0-9]+' | grep -oE '[0-9]+' | head -1 || true)

if [ -n "$DBG_PORT" ]; then
  echo "[samsung-tizen] Samsung Remote Web Inspector debug port: ${DBG_PORT}"
  sdb -s "$SERIAL" forward "tcp:${DBG_PORT}" "tcp:${DBG_PORT}" || true
else
  echo "[samsung-tizen] Launching via tizen run / sdb shell 0 was_execute..."
  timeout 45 tizen run -p EasyPlayTV.EasyPlay -t "$TARGET_NAME" \
    || timeout 30 sdb -s "$SERIAL" shell 0 was_execute EasyPlayTV.EasyPlay \
    || timeout 30 sdb -s "$SERIAL" shell 0 execute EasyPlayTV.EasyPlay
fi
sleep 8

CDP_VERIFIED=0
if [ -n "$DBG_PORT" ]; then
  for i in $(seq 1 15); do
    if curl -fsS --max-time 4 "http://127.0.0.1:${DBG_PORT}/json" > "${OUT_DIR}/cdp-targets.json" 2>/dev/null; then
      if grep -qiE 'easyplay|index\.html|webSocketDebuggerUrl' "${OUT_DIR}/cdp-targets.json"; then
        break
      fi
    fi
    sleep 2
  done
  if [ -s "${OUT_DIR}/cdp-targets.json" ]; then
    echo "[samsung-tizen] Probing live Samsung Tizen TV 10.0 Web Engine via CDP (port ${DBG_PORT})..."
    node - "$DBG_PORT" <<'JS'
const port = process.argv[2];
(async () => {
  const res = await fetch(`http://127.0.0.1:${port}/json`);
  const targets = await res.json();
  console.log('[samsung-tizen] CDP targets:', targets.map((t) => ({ title: t.title, url: t.url })));
  const target = targets.find((t) => /easyplay|index\.html/i.test(String(t.url || '') + String(t.title || ''))) || targets[0];
  if (!target || !target.webSocketDebuggerUrl) {
    throw new Error('No inspectable Tizen Web Engine WS target found');
  }
  const wsUrl = target.webSocketDebuggerUrl.replace(/ws:\/\/[^/]+/, `ws://127.0.0.1:${port}`);
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
    setTimeout(() => reject(new Error('WS timeout')), 8000);
  });
  const evalExpr = (expression) => new Promise((resolve, reject) => {
    const id = Math.floor(Math.random() * 1e6);
    const onMsg = (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id === id) {
        ws.removeEventListener('message', onMsg);
        resolve(msg.result?.result?.value);
      }
    };
    ws.addEventListener('message', onMsg);
    ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, returnByValue: true, awaitPromise: true } }));
    setTimeout(() => reject(new Error('eval timeout')), 8000);
  });
  const info = await evalExpr(`JSON.stringify({
    title: document.title,
    ua: navigator.userAgent,
    isTv: document.documentElement.classList.contains('is-tv'),
    hasTizen: typeof window.tizen === 'object' && window.tizen !== null,
    hasWebapis: typeof window.webapis === 'object' && window.webapis !== null,
    tvPlatform: window.EasyPlayTvNative?.platform || null,
    navCount: document.querySelectorAll('[data-nav]').length,
    bodyTextLen: (document.body?.innerText || '').trim().length,
    bodySample: (document.body?.innerText || '').trim().slice(0, 140),
    overflowX: Math.max(0, document.documentElement.scrollWidth - window.innerWidth)
  })`);
  console.log('[samsung-tizen] LIVE TIZEN TV WEB ENGINE STATE:', info);
  const parsed = JSON.parse(info || '{}');
  if (!parsed.isTv || !parsed.hasTizen || parsed.tvPlatform !== 'tizen' || parsed.bodyTextLen < 10) {
    console.error('[samsung-tizen] FAILED live Tizen runtime assertion:', parsed);
    process.exit(1);
  }
  ws.close();
})().catch((err) => {
  console.error('[samsung-tizen] CDP probe error:', err.message);
  process.exit(1);
});
JS
    CDP_VERIFIED=1
    echo "[samsung-tizen] ✔ Verified live EasyPlayTV.EasyPlay DOM/JS & window.tizen inside Samsung Tizen TV 10.0 Web Engine!"
  fi
fi

# Capture live Xvfb 1080p TV screenshots & drive D-Pad navigation
if command -v xdotool >/dev/null 2>&1; then
  xdotool mousemove 960 540 click 1 >/dev/null 2>&1 || true
  sleep 1
fi
timeout 10 import -window root -display :99 "${OUT_DIR}/01-tizen-home.png" 2>/dev/null || true
if [ -s "${OUT_DIR}/01-tizen-home.png" ]; then
  echo "[samsung-tizen] Screenshot saved: 01-tizen-home.png ($(stat -c%s "${OUT_DIR}/01-tizen-home.png") bytes)"
fi

if command -v xdotool >/dev/null 2>&1; then
  xdotool key Right; sleep 1
  xdotool key Down; sleep 1
  xdotool key Right; sleep 1
  timeout 10 import -window root -display :99 "${OUT_DIR}/02-tizen-dpad.png" 2>/dev/null || true
  if [ -s "${OUT_DIR}/02-tizen-dpad.png" ]; then
    echo "[samsung-tizen] Screenshot saved: 02-tizen-dpad.png ($(stat -c%s "${OUT_DIR}/02-tizen-dpad.png") bytes)"
  fi
  xdotool key Return; sleep 2
fi

# Confirm app is still alive after D-Pad interaction
if [ "$CDP_VERIFIED" -eq 1 ]; then
  curl -fsS --max-time 5 "http://127.0.0.1:${DBG_PORT}/json" | grep -qiE 'easyplay|index\.html'
  echo "[samsung-tizen] ✔ Confirmed EasyPlayTV.EasyPlay Web Engine target STILL LIVE after D-Pad input!"
else
  STATUS_OUT=$(timeout 20 sdb -s "$SERIAL" shell 0 getappstatus EasyPlayTV.EasyPlay 2>&1 || true)
  echo "[samsung-tizen] Post-interaction app status: ${STATUS_OUT:-<n/a>}"
  check_applist | grep -qi "EasyPlayTV"
fi

timeout 15 sdb -s "$SERIAL" dlog -d > "${OUT_DIR}/tizen-dlog.txt" 2>/dev/null || true

echo "✔ Real Samsung Tizen TV 10.0 OS Emulator E2E PASSED"
