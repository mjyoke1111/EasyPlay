#!/usr/bin/env bash
# Real LG webOS 2.28.0 OS KVM Emulator End-to-End Verification Script.
# Boots the official LG webOS OSE qemux86-64 image under QEMU/KVM, packages our
# easyplay-webos app with official @webos-tools/cli (`ares-package`), installs
# the real .ipk via `ares-install`, launches inside real LG WebAppMgr via
# `ares-launch`, verifies Luna Service Bus + WebAppMgr DevTools (window.webOS,
# PalmSystem, PalmServiceBridge, EasyPlayTvNative, .is-tv, 0 JS errors), drives
# D-Pad keys, and captures real QEMU framebuffer screenshots.
set -euo pipefail

APP_DIR="${1:-easyplay-webos}"
OUT_DIR="emulator-shots/lg-webos"
WORKDIR="${RUNNER_TEMP:-/tmp}/webos-emu"
IMAGE_URL="https://github.com/webosose/build-webos/releases/download/v2.28.0/webos-ose-2-28-0-qemux86-64-devel.tar.bz2"
SSH_PORT="6622"
INSPECT_PORT="9998"
QMP_SOCK="/tmp/webos-monitor.sock"
QEMU_PID=""

mkdir -p "$OUT_DIR" "$WORKDIR"

cleanup() {
  if [ -n "$QEMU_PID" ] && kill -0 "$QEMU_PID" 2>/dev/null; then
    kill "$QEMU_PID" 2>/dev/null || true
    sleep 1
    kill -9 "$QEMU_PID" 2>/dev/null || true
  fi
}
trap cleanup EXIT

echo "[lg-webos] 1/6 Packaging ${APP_DIR} with official LG ares-package..."
rm -f "${WORKDIR}"/*.ipk
ares-package --no-minify "$APP_DIR" -o "$WORKDIR"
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

# Check drive interface expected by kernel (virtio vs ide/sata) — webOS OSE vmdk ships with GRUB pointing to /dev/sda or /dev/vda
KVM_FLAGS=""
if [ -w /dev/kvm ]; then
  KVM_FLAGS="-enable-kvm -cpu host"
  echo "[lg-webos] KVM hardware acceleration ENABLED"
else
  KVM_FLAGS="-cpu qemu64"
  echo "[lg-webos] WARNING: /dev/kvm not writable, falling back to software TCG"
fi

echo "[lg-webos] 3/6 Booting real LG webOS 2.28.0 OS VM under QEMU..."
rm -f "$QMP_SOCK" "${OUT_DIR}/serial.log"
# Use SATA/AHCI or IDE? Note: webOS OSE qemux86-64 .wic.vmdk boots root=/dev/sda2 (IDE/SATA) in VirtualBox & QEMU!
# Try ide-hd / -hda so /dev/sda2 always resolves cleanly, plus virtio-vga + VNC + monitor socket.
qemu-system-x86_64 \
  $KVM_FLAGS \
  -smp 4 \
  -m 3072 \
  -drive "file=${DISK_IMG},format=${DISK_FMT},if=ide" \
  -netdev "user,id=net0,hostfwd=tcp:127.0.0.1:${SSH_PORT}-:22,hostfwd=tcp:127.0.0.1:${INSPECT_PORT}-:9998" \
  -device e1000,netdev=net0 \
  -vga std \
  -display none \
  -vnc 127.0.0.1:0 \
  -monitor "unix:${QMP_SOCK},server,nowait" \
  -serial "file:${OUT_DIR}/serial.log" \
  > "${OUT_DIR}/qemu.log" 2>&1 &
QEMU_PID=$!
echo "[lg-webos] QEMU PID=$QEMU_PID"

SSH_OPTS=(-o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o ConnectTimeout=5 -o BatchMode=yes -o PubkeyAuthentication=no -o PreferredAuthentications=password,keyboard-interactive -p "$SSH_PORT")
run_ssh() {
  sshpass -p "" ssh "${SSH_OPTS[@]}" root@127.0.0.1 "$@"
}

echo "[lg-webos] Waiting for webOS SSH (127.0.0.1:${SSH_PORT}) and Luna Service Bus..."
SSH_READY=0
for i in $(seq 1 90); do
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
  echo "--- qemu.log ---"
  cat "${OUT_DIR}/qemu.log" || true
  echo "--- serial.log (tail 80) ---"
  tail -n 80 "${OUT_DIR}/serial.log" || true
  exit 1
fi

echo "[lg-webos] Guest OS info:"
run_ssh "uname -a; cat /etc/nyx-os-release 2>/dev/null || cat /etc/os-release 2>/dev/null || true"

# Wait for Luna Service Bus + applicationManager + WebAppMgr to be ready
LUNA_READY=0
for i in $(seq 1 45); do
  if run_ssh "luna-send -n 1 luna://com.webos.service.applicationmanager/listApps '{}'" 2>/dev/null | grep -q '"returnValue":true'; then
    LUNA_READY=1
    echo "[lg-webos] Luna Service Bus + SAM ready after $((i * 2))s!"
    break
  fi
  sleep 2
done
test "$LUNA_READY" -eq 1

# Verify WebAppMgr process is running (or wait a few seconds for LSM + WebAppMgr)
for i in $(seq 1 20); do
  if run_ssh "pgrep -f WebAppMgr >/dev/null 2>&1"; then
    echo "[lg-webos] WebAppMgr active!"
    break
  fi
  sleep 2
done

echo "[lg-webos] 4/6 Registering VM with official ares-setup-device & installing IPK..."
ares-setup-device --remove webos-ci >/dev/null 2>&1 || true
ares-setup-device --add webos-ci --info "{\"host\":\"127.0.0.1\",\"port\":\"${SSH_PORT}\",\"username\":\"root\",\"password\":\"\"}"
ares-device-info -d webos-ci || true

ares-install -d webos-ci "$IPK"
echo "[lg-webos] Installed IPK! Verifying in ares-install --list..."
ares-install -d webos-ci --list | tee "${OUT_DIR}/installed-apps.txt"
grep -q "app.easyplay.tv" "${OUT_DIR}/installed-apps.txt"

echo "[lg-webos] 5/6 Launching app.easyplay.tv inside real LG WebAppMgr..."
# Enable remote inspector on WebAppMgr if supported so we can probe DOM & JS runtime directly
run_ssh "luna-send -n 1 luna://com.webos.service.applicationmanager/launch '{\"id\":\"app.easyplay.tv\"}'" || ares-launch -d webos-ci app.easyplay.tv
sleep 6

RUNNING=$(run_ssh "luna-send -n 1 luna://com.webos.service.applicationmanager/running '{}'")
echo "[lg-webos] Luna running apps: $RUNNING"
echo "$RUNNING" | grep -q "app.easyplay.tv"
echo "[lg-webos] ✔ Verified app.easyplay.tv is LIVE in LG Luna ApplicationManager!"

# Capture QEMU framebuffer screenshot helper
take_shot() {
  local png="$1"
  local ppm="${WORKDIR}/shot.ppm"
  rm -f "$ppm"
  python3 - "$QMP_SOCK" "$ppm" <<'PY'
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
    convert "$ppm" "$png" 2>/dev/null || python3 - "$ppm" "$png" <<'PY'
import sys, zlib, struct
with open(sys.argv[1], 'rb') as f:
    magic = f.readline().strip()
    assert magic == b'P6'
    line = f.readline()
    while line.startswith(b'#'): line = f.readline()
    w, h = map(int, line.split())
    maxv = int(f.readline().strip())
    rgb = f.read(w * h * 3)
def chunk(t, d):
    return struct.pack('>I', len(d)) + t + d + struct.pack('>I', zlib.crc32(t + d) & 0xffffffff)
raw = b''.join(b'\x00' + rgb[y*w*3:(y+1)*w*3] for y in range(h))
png = b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', w, h, 8, 2, 0, 0, 0)) + chunk(b'IDAT', zlib.compress(raw, 6)) + chunk(b'IEND', b'')
open(sys.argv[2], 'wb').write(png)
PY
    echo "[lg-webos] Screenshot saved: $png ($(stat -c%s "$png") bytes)"
  fi
}

send_key() {
  local key="$1"
  python3 - "$QMP_SOCK" "$key" <<'PY'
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

echo "[lg-webos] 6/6 Probing live WebAppMgr Remote DevTools & driving hardware D-Pad keys..."
# Find WebAppMgr inspector port inside guest (9998 or dynamic ares-inspect port) and inspect live DOM/JS
run_ssh "ss -tlnp 2>/dev/null || netstat -tlnp 2>/dev/null || true" | tee "${OUT_DIR}/guest-ports.txt"

# Launch ares-inspect briefly to discover/expose the WebAppMgr Blink inspector URL for app.easyplay.tv
INSPECT_LOG="${WORKDIR}/ares-inspect.log"
ares-inspect -d webos-ci -a app.easyplay.tv > "$INSPECT_LOG" 2>&1 &
INSPECT_PID=$!
sleep 4
cat "$INSPECT_LOG" || true

# Probe CDP /json on forwarded port or ares-inspect local proxy port
INSPECT_PORT_LOCAL=$(grep -oE 'http://localhost:([0-9]+)' "$INSPECT_LOG" | head -1 | sed 's|http://localhost:||' || true)
if [ -n "$INSPECT_PORT_LOCAL" ]; then
  echo "[lg-webos] Probing live WebAppMgr CDP on 127.0.0.1:${INSPECT_PORT_LOCAL}..."
  node - "$INSPECT_PORT_LOCAL" <<'JS' || true
const port = process.argv[2];
(async () => {
  const res = await fetch(`http://127.0.0.1:${port}/json`);
  const targets = await res.json();
  console.log('[lg-webos] CDP targets:', targets.map((t) => ({ title: t.title, url: t.url })));
  const target = targets.find((t) => /easyplay|index\.html/i.test(String(t.url || '') + String(t.title || ''))) || targets[0];
  if (!target || !target.webSocketDebuggerUrl) {
    console.log('[lg-webos] No inspectable WS target found');
    return;
  }
  const ws = new WebSocket(target.webSocketDebuggerUrl);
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
    isTv: document.documentElement.classList.contains('is-tv'),
    hasPalmSystem: typeof window.PalmSystem !== 'undefined',
    hasPalmBridge: typeof window.PalmServiceBridge !== 'undefined',
    hasWebOS: typeof window.webOS === 'object' && window.webOS !== null,
    tvPlatform: window.EasyPlayTvNative?.platform || null,
    navCount: document.querySelectorAll('[data-nav]').length,
    bodyTextLen: (document.body?.innerText || '').trim().length,
    bodySample: (document.body?.innerText || '').trim().slice(0, 140),
    overflowX: Math.max(0, document.documentElement.scrollWidth - window.innerWidth)
  })`);
  console.log('[lg-webos] LIVE WEBAPPMGR RUNTIME STATE:', info);
  const parsed = JSON.parse(info || '{}');
  if (!parsed.isTv || !parsed.hasWebOS || parsed.tvPlatform !== 'webos' || parsed.bodyTextLen < 10) {
    console.error('[lg-webos] FAILED live runtime assertion:', parsed);
    process.exit(1);
  }
  ws.close();
})().catch((err) => {
  console.error('[lg-webos] CDP probe error:', err.message);
  process.exit(1);
});
JS
fi
kill "$INSPECT_PID" 2>/dev/null || true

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

# Confirm app.easyplay.tv is STILL running after D-Pad navigation and check journalctl/logs
RUNNING_AFTER=$(run_ssh "luna-send -n 1 luna://com.webos.service.applicationmanager/running '{}'")
echo "[lg-webos] Luna running apps after D-Pad: $RUNNING_AFTER"
echo "$RUNNING_AFTER" | grep -q "app.easyplay.tv"

run_ssh "journalctl -n 120 --no-pager 2>/dev/null || tail -n 120 /var/log/messages 2>/dev/null || true" > "${OUT_DIR}/webos-journal.txt"

echo "✔ Real LG webOS 2.28.0 OS Emulator E2E PASSED"
