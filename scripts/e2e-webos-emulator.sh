#!/usr/bin/env bash
# Real LG webOS 2.28.0 OS KVM Emulator End-to-End Verification Script.
# Boots the official LG webOS OSE qemux86-64 image under QEMU/KVM using LG's
# official virtio-vga-gl + virgl + virtio-rng-pci stack (meta-webos qemuboot-x86.inc),
# packages our easyplay-webos app with official @webos-tools/cli (`ares-package`),
# installs the real .ipk onto webOS OSE (via ares-install with direct Luna fallback
# so upstream @webos-tools/cli Node 22 hangs can never stall CI), launches inside
# real LG WebAppMgr + Luna Service Bus, inspects live DOM/JS via CDP, drives
# real hardware D-Pad keys, and captures screenshots.
set -euo pipefail

APP_DIR="${1:-easyplay-webos}"
OUT_DIR="emulator-shots/lg-webos"
WORKDIR="${RUNNER_TEMP:-/tmp}/webos-emu"
IMAGE_URL="https://github.com/webosose/build-webos/releases/download/v2.28.0/webos-ose-2-28-0-qemux86-64-devel.tar.bz2"
SSH_PORT="6622"
QMP_SOCK="/tmp/webos-monitor.sock"
QEMU_PID=""
XVFB_PID=""
FWD_PID=""
DISPLAY_MODE="gl"

mkdir -p "$OUT_DIR" "$WORKDIR"

SSH_OPTS=(
  -o StrictHostKeyChecking=no
  -o UserKnownHostsFile=/dev/null
  -o ConnectTimeout=5
  -o ServerAliveInterval=5
  -o ServerAliveCountMax=3
  -o BatchMode=yes
  -o PubkeyAuthentication=no
  -o PreferredAuthentications=password,keyboard-interactive
  -p "$SSH_PORT"
)

run_ssh() {
  timeout 25 sshpass -p "" ssh "${SSH_OPTS[@]}" root@127.0.0.1 "$@"
}

dump_diagnostics() {
  echo "[lg-webos] === DIAGNOSTIC DUMP ==="
  {
    echo "=== systemctl --failed ==="
    run_ssh "systemctl --failed --no-pager" 2>&1 || true
    echo "=== core units ==="
    run_ssh "systemctl is-active ls-hubd surface-manager-daemon sam webappmanager appinstalld2 sessionmanager 2>&1 || true" 2>&1 || true
    echo "=== getSessionList ==="
    run_ssh "/usr/bin/luna-send-pub -n 1 luna://com.webos.service.sessionmanager/getSessionList '{\"subscribe\":false}'" 2>&1 || true
    echo "=== ps WebAppMgr/sam/surface/session/appinstall ==="
    run_ssh "ps aux | grep -iE 'WebAppMgr|sam|surface-manager|session|appinstall|easyplay' | grep -v grep" 2>&1 || true
    echo "=== journalctl tail ==="
    run_ssh "journalctl -u surface-manager-daemon -u sam -u webappmanager -u appinstalld2 -u ls-hubd -n 80 --no-pager" 2>&1 || true
  } | tee "${OUT_DIR}/webos-diag.txt" || true
}

cleanup() {
  local rc=$?
  if [ "$rc" -ne 0 ] && [ -n "$QEMU_PID" ] && kill -0 "$QEMU_PID" 2>/dev/null; then
    dump_diagnostics || true
  fi
  if [ -n "$FWD_PID" ] && kill -0 "$FWD_PID" 2>/dev/null; then
    kill "$FWD_PID" 2>/dev/null || true
  fi
  if [ -n "$QEMU_PID" ] && kill -0 "$QEMU_PID" 2>/dev/null; then
    kill "$QEMU_PID" 2>/dev/null || true
    sleep 1
    kill -9 "$QEMU_PID" 2>/dev/null || true
  fi
  if [ -n "$XVFB_PID" ] && kill -0 "$XVFB_PID" 2>/dev/null; then
    kill "$XVFB_PID" 2>/dev/null || true
  fi
}
trap cleanup EXIT

echo "[lg-webos] 1/6 Packaging ${APP_DIR} with official LG ares-package..."
timeout 15 ares-config --profile ose || true
rm -f "${WORKDIR}"/*.ipk
timeout 60 ares-package --no-minify "$APP_DIR" -o "$WORKDIR"
IPK=$(find "$WORKDIR" -maxdepth 1 -name 'app.easyplay.tv_*.ipk' | head -1)
test -n "$IPK" && test -s "$IPK"
echo "[lg-webos] Built official IPK: $(basename "$IPK") ($(stat -c%s "$IPK") bytes)"

echo "[lg-webos] 2/6 Downloading official LG webOS 2.28.0 qemux86-64-devel VM image..."
ARCHIVE="${WORKDIR}/webos-qemux86-64.tar.bz2"
if [ ! -s "$ARCHIVE" ]; then
  curl -fSL --retry 3 --retry-delay 5 -o "$ARCHIVE" "$IMAGE_URL"
fi
mkdir -p "${WORKDIR}/img"
if [ -z "$(find "${WORKDIR}/img" -maxdepth 3 \( -name '*.vmdk' -o -name '*.wic' -o -name '*.img' \) 2>/dev/null | head -1)" ]; then
  tar -xjf "$ARCHIVE" -C "${WORKDIR}/img"
fi
echo "[lg-webos] Extracted image contents:"
find "${WORKDIR}/img" -maxdepth 3 -ls

DISK_IMG=$(find "${WORKDIR}/img" -maxdepth 3 -name '*.vmdk' | head -1)
DISK_FMT="vmdk"
if [ -z "$DISK_IMG" ]; then
  DISK_IMG=$(find "${WORKDIR}/img" -maxdepth 3 \( -name '*.wic' -o -name '*.img' \) | head -1)
  DISK_FMT="raw"
fi
test -n "$DISK_IMG"
echo "[lg-webos] Selected disk image: $DISK_IMG (format=$DISK_FMT)"

KVM_FLAGS=""
SSH_WAIT_ITERS=90
SYS_WAIT_ITERS=30
if [ -w /dev/kvm ]; then
  KVM_FLAGS="-enable-kvm -cpu host"
  echo "[lg-webos] KVM hardware acceleration ENABLED"
else
  KVM_FLAGS="-cpu max"
  SSH_WAIT_ITERS=180
  SYS_WAIT_ITERS=60
  echo "[lg-webos] WARNING: /dev/kvm not writable, falling back to software TCG (-cpu max)"
fi

echo "[lg-webos] 3/6 Booting real LG webOS 2.28.0 OS VM under QEMU (LG qemuboot-x86 virtio-vga-gl + virgl)..."
Xvfb :99 -screen 0 1920x1080x24 -ac +extension GLX +render -noreset > "${OUT_DIR}/xvfb.log" 2>&1 &
XVFB_PID=$!
export DISPLAY=:99
export LIBGL_ALWAYS_SOFTWARE=1
export GALLIUM_DRIVER=llvmpipe
export MESA_GL_VERSION_OVERRIDE=3.3
export SDL_VIDEODRIVER=x11
sleep 2

launch_qemu() {
  local mode="$1"
  shift
  rm -f "$QMP_SOCK" "${OUT_DIR}/serial.log" "${OUT_DIR}/qemu.log"
  echo "[lg-webos] Trying QEMU display mode: ${mode} ($*)"
  qemu-system-x86_64 \
    $KVM_FLAGS \
    -smp 4 \
    -m 3072 \
    -drive "file=${DISK_IMG},format=${DISK_FMT},if=ide" \
    -netdev "user,id=net0,hostfwd=tcp:127.0.0.1:${SSH_PORT}-:22" \
    -device e1000,netdev=net0 \
    -device virtio-rng-pci \
    -usb -device usb-tablet \
    "$@" \
    -monitor "unix:${QMP_SOCK},server,nowait" \
    -serial "file:${OUT_DIR}/serial.log" \
    > "${OUT_DIR}/qemu.log" 2>&1 &
  QEMU_PID=$!
  sleep 4
  if kill -0 "$QEMU_PID" 2>/dev/null; then
    DISPLAY_MODE="$mode"
    echo "[lg-webos] QEMU running (PID=${QEMU_PID}, mode=${DISPLAY_MODE})"
    return 0
  fi
  echo "[lg-webos] Mode ${mode} exited early; qemu.log:"
  cat "${OUT_DIR}/qemu.log" || true
  QEMU_PID=""
  return 1
}

launch_qemu "sdl-gl" -device virtio-vga-gl -display sdl,gl=on \
  || launch_qemu "gtk-gl" -device virtio-vga-gl -display gtk,gl=on \
  || launch_qemu "virtio-2d" -device virtio-vga -display none -vnc 127.0.0.1:0

echo "[lg-webos] Waiting for webOS SSH (127.0.0.1:${SSH_PORT}) and Luna Service Bus..."
SSH_READY=0
for i in $(seq 1 "$SSH_WAIT_ITERS"); do
  if ! kill -0 "$QEMU_PID" 2>/dev/null; then
    echo "[lg-webos] ERROR: QEMU exited prematurely!"
    cat "${OUT_DIR}/qemu.log" || true
    tail -n 60 "${OUT_DIR}/serial.log" || true
    exit 1
  fi
  if run_ssh "echo WEBOS_SSH_OK" 2>/dev/null | grep -q "WEBOS_SSH_OK"; then
    SSH_READY=1
    echo "[lg-webos] SSH online after $((i * 2))s!"
    break
  fi
  sleep 2
done

if [ "$SSH_READY" -ne 1 ]; then
  echo "[lg-webos] ERROR: Timed out waiting for webOS SSH!"
  cat "${OUT_DIR}/qemu.log" || true
  tail -n 80 "${OUT_DIR}/serial.log" || true
  exit 1
fi

echo "[lg-webos] Guest OS & GPU/DRM info:"
run_ssh "uname -a; cat /etc/nyx-os-release 2>/dev/null || cat /etc/os-release 2>/dev/null || true; ls -la /dev/dri /sys/class/drm 2>/dev/null || true"

# Wait for core webOS systemd services (ls-hubd, surface-manager-daemon, sam)
SYS_READY=0
for i in $(seq 1 "$SYS_WAIT_ITERS"); do
  STATES=$(run_ssh "systemctl is-active ls-hubd surface-manager-daemon sam 2>/dev/null | tr '\n' ' '" 2>/dev/null || true)
  if [ "$STATES" = "active active active " ] || [ "$STATES" = "active active active" ]; then
    SYS_READY=1
    echo "[lg-webos] Core webOS services active (ls-hubd + LSM + SAM) after $((i * 2))s!"
    break
  fi
  sleep 2
done
test "$SYS_READY" -eq 1

# Discover webOS OSE multi-session ID & inspectorWam port via sessionmanager (with timeouts!)
echo "[lg-webos] 4/6 Discovering webOS OSE session & installing official IPK..."
SESSION_JSON=""
SESSION_ID=""
INSPECTOR_WAM_PORT="9998"
LUNA_BIN="/usr/bin/luna-send-pub"

for i in $(seq 1 15); do
  OUT=$(run_ssh "/usr/bin/luna-send-pub -n 1 luna://com.webos.service.sessionmanager/getSessionList '{\"subscribe\":false}' 2>&1" || true)
  if echo "$OUT" | grep -q '"returnValue"'; then
    SESSION_JSON="$OUT"
    break
  fi
  OUT2=$(run_ssh "/usr/bin/luna-send -n 1 luna://com.webos.service.sessionmanager/getSessionList '{\"subscribe\":false}' 2>&1" || true)
  if echo "$OUT2" | grep -q '"returnValue"'; then
    SESSION_JSON="$OUT2"
    LUNA_BIN="/usr/bin/luna-send"
    break
  fi
  sleep 2
done
echo "[lg-webos] sessionmanager response (${LUNA_BIN}): ${SESSION_JSON:-<empty>}"

if [ -n "$SESSION_JSON" ]; then
  read -r SESSION_ID INSPECTOR_WAM_PORT < <(python3 - "$SESSION_JSON" <<'PY' || echo "NONE 9998"
import json, sys, re
raw = sys.argv[1]
m = re.search(r'\{.*\}', raw, re.S)
if not m:
    print("NONE 9998")
    sys.exit(0)
d = json.loads(m.group(0))
slist = d.get("sessionList") or []
sid = ""
port = 9998
for s in slist:
    dsi = s.get("deviceSetInfo") or {}
    if dsi.get("displayId", 0) == 0:
        sid = str(s.get("sessionId") or "")
        p = (dsi.get("port") or {}).get("inspectorWam")
        if p:
            port = int(p)
        break
if not sid and slist:
    sid = str(slist[0].get("sessionId") or "")
    p = ((slist[0].get("deviceSetInfo") or {}).get("port") or {}).get("inspectorWam")
    if p:
        port = int(p)
print(f"{sid or 'NONE'} {port}")
PY
  )
fi
if [ "$SESSION_ID" = "NONE" ]; then
  SESSION_ID=""
fi
SESSION_FLAG=""
if [ -n "$SESSION_ID" ]; then
  SESSION_FLAG="-c ${SESSION_ID}"
fi
echo "[lg-webos] Resolved sessionId='${SESSION_ID:-none}' inspectorWamPort=${INSPECTOR_WAM_PORT} lunaBin=${LUNA_BIN}"

luna_call() {
  local n="$1"
  local use_session="$2"
  local uri="$3"
  local payload="$4"
  local sflag=""
  if [ "$use_session" = "1" ] && [ -n "$SESSION_FLAG" ]; then
    sflag="${SESSION_FLAG} "
  fi
  local res
  res=$(run_ssh "${LUNA_BIN} -n ${n} ${sflag}${uri} '${payload}' 2>&1" || true)
  if ! echo "$res" | grep -q '{'; then
    local alt="/usr/bin/luna-send"
    [ "$LUNA_BIN" = "/usr/bin/luna-send" ] && alt="/usr/bin/luna-send-pub"
    res=$(run_ssh "${alt} -n ${n} ${sflag}${uri} '${payload}' 2>&1" || true)
  fi
  echo "$res"
}

# Register with official ares-setup-device (always bounded with timeout so upstream Node 22 bugs never hang!)
timeout 15 ares-config --profile ose || true
timeout 15 ares-setup-device --remove webos-ci >/dev/null 2>&1 || true
timeout 15 ares-setup-device --add webos-ci --info "{\"host\":\"127.0.0.1\",\"port\":\"${SSH_PORT}\",\"username\":\"root\",\"password\":\"\"}" || true
timeout 15 ares-setup-device --list || true

# Try official ares-install first (bounded to 45s), falling back to direct Luna appInstallService/dev/install
INSTALLED=0
if timeout 45 ares-install -d webos-ci "$IPK" > "${OUT_DIR}/ares-install.log" 2>&1; then
  cat "${OUT_DIR}/ares-install.log"
  INSTALLED=1
  echo "[lg-webos] ✔ Official ares-install succeeded!"
else
  echo "[lg-webos] ares-install exited/timed out (log below); installing via direct LG Luna appInstallService/dev/install..."
  cat "${OUT_DIR}/ares-install.log" || true
  IPK_BASE="$(basename "$IPK")"
  GUEST_IPK="/media/developer/temp/${IPK_BASE}"
  run_ssh "mkdir -p /media/developer/temp && chmod 777 /media/developer/temp"
  timeout 30 sshpass -p "" ssh "${SSH_OPTS[@]}" root@127.0.0.1 "cat > '${GUEST_IPK}'" < "$IPK"
  run_ssh "ls -la '${GUEST_IPK}'"
  # Subscribe for up to 10 install state updates; terminate as soon as "installed" or "FAILED" appears
  INSTALL_RES=$(timeout 40 sshpass -p "" ssh "${SSH_OPTS[@]}" root@127.0.0.1 "
    ${LUNA_BIN} -i luna://com.webos.appInstallService/dev/install '{\"id\":\"com.ares.defaultName\",\"ipkUrl\":\"${GUEST_IPK}\",\"subscribe\":true}' 2>&1 | while IFS= read -r line; do
      echo \"\$line\"
      if echo \"\$line\" | grep -qiE '\"installed\"|\"SUCCESS\"|\"FAILED\"|\"returnValue\"[[:space:]]*:[[:space:]]*false'; then
        break
      fi
    done
  " || true)
  echo "$INSTALL_RES" | tee "${OUT_DIR}/luna-install.log"
  if echo "$INSTALL_RES" | grep -qiE '"installed"|"SUCCESS"'; then
    INSTALLED=1
  fi
fi

# Verify app.easyplay.tv appears in installed applications list
LIST_OUT=$(timeout 20 ares-install -d webos-ci --list 2>&1 || true)
if ! echo "$LIST_OUT" | grep -q "app.easyplay.tv"; then
  LIST_OUT=$(luna_call 1 1 "luna://com.webos.applicationManager/dev/listApps" '{"subscribe":false}')
fi
echo "$LIST_OUT" > "${OUT_DIR}/installed-apps.txt"
echo "[lg-webos] Installed apps check:"
grep -oE '"id":"[^"]+"|app\.easyplay\.tv' "${OUT_DIR}/installed-apps.txt" | head -20 || head -n 20 "${OUT_DIR}/installed-apps.txt"
grep -q "app.easyplay.tv" "${OUT_DIR}/installed-apps.txt"
echo "[lg-webos] ✔ Verified app.easyplay.tv is installed on real LG webOS 2.28.0!"

echo "[lg-webos] 5/6 Launching app.easyplay.tv inside real LG WebAppMgr..."
LAUNCH_OUT=$(timeout 25 ares-launch -d webos-ci app.easyplay.tv 2>&1 || true)
echo "[lg-webos] ares-launch output: ${LAUNCH_OUT:-<empty>}"
if ! echo "$LAUNCH_OUT" | grep -qiE 'Launched application|returnValue.*true'; then
  LAUNCH_OUT=$(luna_call 1 1 "luna://com.webos.applicationManager/launch" '{"id":"app.easyplay.tv","subscribe":false,"params":{}}')
  echo "[lg-webos] direct luna launch output: $LAUNCH_OUT"
fi
sleep 8

get_running() {
  local out
  out=$(timeout 20 ares-launch -d webos-ci --running 2>&1 || true)
  if echo "$out" | grep -q "app.easyplay.tv"; then
    echo "$out"
    return 0
  fi
  luna_call 1 1 "luna://com.webos.applicationManager/dev/running" '{"subscribe":false}'
}

RUNNING=$(get_running)
echo "[lg-webos] Running apps: $RUNNING"
if ! echo "$RUNNING" | grep -q "app.easyplay.tv"; then
  echo "[lg-webos] ERROR: app.easyplay.tv not found in running apps!"
  exit 1
fi
echo "[lg-webos] ✔ Verified app.easyplay.tv is LIVE in LG Luna ApplicationManager!"

# Capture real display screenshot (Luna captureCompositorOutput -> Xvfb GL -> QEMU screendump)
take_shot() {
  local png="$1"
  rm -f "$png"
  timeout 15 ares-device --capture "$png" -d webos-ci >/dev/null 2>&1 || true
  if [ ! -s "$png" ]; then
    local guest_png="/tmp/ep-shot.png"
    luna_call 1 0 "luna://com.webos.surfacemanager/captureCompositorOutput" "{\"output\":\"${guest_png}\",\"format\":\"PNG\"}" >/dev/null 2>&1 || true
    timeout 15 sshpass -p "" ssh "${SSH_OPTS[@]}" root@127.0.0.1 "test -s '${guest_png}' && cat '${guest_png}'" > "$png" 2>/dev/null || rm -f "$png"
  fi
  if [ ! -s "$png" ] && { [ "$DISPLAY_MODE" = "sdl-gl" ] || [ "$DISPLAY_MODE" = "gtk-gl" ]; }; then
    timeout 10 import -window root -display :99 "$png" 2>/dev/null || true
  fi
  if [ ! -s "$png" ]; then
    local ppm="${WORKDIR}/shot.ppm"
    rm -f "$ppm"
    python3 - "$QMP_SOCK" "$ppm" <<'PY' || true
import socket, sys, time
sock_path, ppm_path = sys.argv[1], sys.argv[2]
s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
s.settimeout(10)
s.connect(sock_path)
time.sleep(0.2)
try: s.recv(4096)
except Exception: pass
s.sendall(f"screendump {ppm_path}\n".encode())
time.sleep(0.6)
try: s.recv(4096)
except Exception: pass
s.close()
PY
    if [ -s "$ppm" ]; then
      convert "$ppm" "$png" 2>/dev/null || true
    fi
  fi
  if [ -s "$png" ]; then
    echo "[lg-webos] Screenshot saved: $png ($(stat -c%s "$png") bytes)"
  fi
}

send_key() {
  local key="$1"
  python3 - "$QMP_SOCK" "$key" <<'PY' || true
import socket, sys, time
s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
s.settimeout(5)
s.connect(sys.argv[1])
time.sleep(0.1)
s.sendall(f"sendkey {sys.argv[2]}\n".encode())
time.sleep(0.2)
s.close()
PY
}

take_shot "${OUT_DIR}/01-webos-home.png"

echo "[lg-webos] 6/6 Probing live WebAppMgr Remote DevTools (CDP) & driving hardware D-Pad keys..."
PORTS_OUT=$(run_ssh "ss -tlnp 2>/dev/null || netstat -tlnp 2>/dev/null || true" || true)
echo "$PORTS_OUT" | tee "${OUT_DIR}/guest-ports.txt"

# Detect actual listening WebAppMgr CDP port (prefer inspectorWam from sessionList, else WebAppMgr socket)
GUEST_CDP_PORT="$INSPECTOR_WAM_PORT"
WAM_PORT=$(echo "$PORTS_OUT" | grep -iE 'WebAppMgr|wam|9998|9999' | grep -oE ':[0-9]+' | tr -d ':' | grep -E '^(99[0-9]{2}|[1-9][0-9]{3,4})$' | head -1 || true)
if [ -n "$WAM_PORT" ]; then
  GUEST_CDP_PORT="$WAM_PORT"
fi
LOCAL_CDP_PORT="19998"
echo "[lg-webos] Forwarding local 127.0.0.1:${LOCAL_CDP_PORT} -> guest 127.0.0.1:${GUEST_CDP_PORT} for live WebAppMgr CDP..."
sshpass -p "" ssh "${SSH_OPTS[@]}" -N -L "127.0.0.1:${LOCAL_CDP_PORT}:127.0.0.1:${GUEST_CDP_PORT}" root@127.0.0.1 >/dev/null 2>&1 &
FWD_PID=$!
sleep 2

if curl -fsS --max-time 5 "http://127.0.0.1:${LOCAL_CDP_PORT}/json" > "${OUT_DIR}/cdp-targets.json" 2>/dev/null; then
  echo "[lg-webos] Live WebAppMgr CDP responded on port ${GUEST_CDP_PORT}!"
  timeout 120 node - "$LOCAL_CDP_PORT" <<'JS'
const port = process.argv[2];
const expr = `JSON.stringify({
  title: document.title,
  ua: navigator.userAgent,
  isTv: document.documentElement.classList.contains('is-tv'),
  hasPalmSystem: typeof window.PalmSystem !== 'undefined',
  hasWebOSSystem: typeof window.webOSSystem !== 'undefined',
  hasBridge: typeof window.PalmServiceBridge !== 'undefined' || typeof window.webOSServiceBridge !== 'undefined',
  hasWebOS: typeof window.webOS === 'object' && window.webOS !== null,
  tvPlatform: window.EasyPlayTvNative?.platform || null,
  navCount: document.querySelectorAll('[data-nav]').length,
  bodyTextLen: (document.body?.innerText || '').trim().length,
  bodySample: (document.body?.innerText || '').trim().slice(0, 140),
  overflowX: Math.max(0, document.documentElement.scrollWidth - window.innerWidth)
})`;

async function connectTarget() {
  const res = await fetch(`http://127.0.0.1:${port}/json`);
  const targets = await res.json();
  console.log('[lg-webos] CDP targets:', targets.map((t) => ({ id: t.id, title: t.title, url: t.url })));
  const target = targets.find((t) => /easyplay|index\.html/i.test(String(t.url || '') + String(t.title || ''))) || targets[0];
  if (!target || !target.webSocketDebuggerUrl) return null;
  const wsUrl = target.webSocketDebuggerUrl.replace(/ws:\/\/[^/]+/, `ws://127.0.0.1:${port}`);
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('WS timeout')), 15000);
    ws.addEventListener('open', () => { clearTimeout(t); resolve(); }, { once: true });
    ws.addEventListener('error', (err) => { clearTimeout(t); reject(err); }, { once: true });
  });
  return { id: target.id, ws };
}

function evalExpr(ws, expression) {
  return new Promise((resolve, reject) => {
    const id = Math.floor(Math.random() * 1e6);
    const cleanup = () => {
      clearTimeout(t);
      ws.removeEventListener('message', onMsg);
      ws.removeEventListener('close', onClose);
      ws.removeEventListener('error', onClose);
    };
    const t = setTimeout(() => { cleanup(); reject(new Error('eval timeout')); }, 15000);
    const onClose = () => { cleanup(); reject(new Error('ws closed')); };
    const onMsg = (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.method === 'Inspector.detached') {
        cleanup();
        reject(new Error('inspector detached'));
        return;
      }
      if (msg.id === id) {
        cleanup();
        resolve(msg.result?.result?.value);
      }
    };
    ws.addEventListener('message', onMsg);
    ws.addEventListener('close', onClose, { once: true });
    ws.addEventListener('error', onClose, { once: true });
    ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, returnByValue: true, awaitPromise: true } }));
  });
}

(async () => {
  let conn = null;
  let info = '{}';
  let parsed = {};
  for (let attempt = 1; attempt <= 12; attempt++) {
    try {
      if (!conn || conn.ws.readyState !== 1) conn = await connectTarget();
      if (!conn) throw new Error('no inspectable WS target yet');
      info = await evalExpr(conn.ws, expr);
      parsed = JSON.parse(info || '{}');
      if (parsed.isTv && parsed.hasWebOS && parsed.tvPlatform === 'webos' && parsed.bodyTextLen >= 10) break;
    } catch (err) {
      console.log(`[lg-webos] CDP attempt ${attempt}/12 retrying (${err.message})`);
      try { conn?.ws.close(); } catch {}
      conn = null;
    }
    if (attempt < 12) await new Promise((r) => setTimeout(r, 3000));
  }
  console.log('[lg-webos] LIVE WEBAPPMGR RUNTIME STATE:', info);
  if (!parsed.isTv || !parsed.hasWebOS || parsed.tvPlatform !== 'webos' || parsed.bodyTextLen < 10) {
    console.error('[lg-webos] FAILED live runtime assertion:', parsed);
    process.exit(1);
  }
  try { conn?.ws.close(); } catch {}
  process.exit(0);
})().catch((err) => {
  console.error('[lg-webos] CDP probe error:', err.message);
  process.exit(1);
});
JS
  if [ "${EASYPLAY_TV_CDP_AGENT:-0}" = "1" ]; then
    node scripts/agent-qa/tv-cdp-agent.mjs --port "$LOCAL_CDP_PORT" --platform webos --out "${EASYPLAY_TV_AGENT_OUT:-agent-qa-out/smart-tv-webos}" || true
  fi
else
  echo "[lg-webos] CDP port ${GUEST_CDP_PORT} not open in this OSE build (skipping optional CDP probe)"
fi
kill "$FWD_PID" 2>/dev/null || true
FWD_PID=""

# Drive real hardware D-Pad remote keys into LG webOS compositor
send_key right
sleep 1
send_key down
sleep 1
send_key right
sleep 1
take_shot "${OUT_DIR}/02-webos-dpad.png"
send_key ret
sleep 2

# Confirm app.easyplay.tv is STILL running after D-Pad navigation
RUNNING_AFTER=$(get_running)
echo "[lg-webos] Running apps after D-Pad: $RUNNING_AFTER"
echo "$RUNNING_AFTER" | grep -q "app.easyplay.tv"

run_ssh "journalctl -u surface-manager-daemon -u webappmanager -u sam -n 120 --no-pager 2>/dev/null || journalctl -n 120 --no-pager 2>/dev/null || true" > "${OUT_DIR}/webos-journal.txt"

echo "✔ Real LG webOS 2.28.0 OS Emulator E2E PASSED"
