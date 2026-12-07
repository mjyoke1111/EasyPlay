#!/usr/bin/env python3
"""
Easy Play v3.2.0 Full-Stack Google Colab Verification & Emulator Harness (18 Gates).

Designed to run inside a Google Colab Linux x86_64 VM (CPU High-RAM or GPU) via:
  colab upload -s <sess> /tmp/easyplay-src.tar.gz /content/easyplay-src.tar.gz
  colab exec -s <sess> -f scripts/colab-full-test.py

Verifies ALL 18 production gates sequentially on a real Linux x86_64 host:
   1. Rust `cargo fmt --check` + `cargo clippy --all-targets -- -D warnings`
   2. Rust `cargo test` (all 110+ Rust unit & chaos fuzz tests)
   3. Rust 32-op Release N-API Build (`npm run build:native`)
   4. Full Monorepo Build (`npm run build`) + `check:versions` + `check:docs` + `audit:deps` + syntax
   5. `@easyplay/core` tests
   6. `@easyplay/desktop` security & unit tests
   7. `@easyplay/ui` TypeCheck + UI unit tests
   8. `@easyplay/server` FULL tests (native 32-op + ffmpeg + Ponytail red-team security suite)
   9. `@easyplay/server` pure-JS parity tests (`EASYPLAY_DISABLE_NATIVE=1`)
  10. 100,000-case Rust/JS Parity & Chaos Fuzz (`EASYPLAY_FUZZ_SCALE=100`)
  11. Smart TV Builds (Tizen Standard + Tizen BYO + LG webOS) + `node scripts/verify-tv.mjs --strict`
  12. Real Smart TV 10-Foot `file://` E2E (`node scripts/smoke-tv.mjs --shots /content/tv-shots`)
  13. Real Electron Desktop E2E under `xvfb-run` (`smoke-desktop.mjs --dev --shots /content/desktop-shots`)
  14. Expanded Browser + 12-Route Mobile E2E (`node scripts/smoke-site.mjs`)
  15. Live Internet Media + Subtitle E2E (`node scripts/smoke-live.mjs`)
  16. Android JVM Unit Tests (`./gradlew testDebugUnitTest --no-daemon`)
  17. Android APK Build + `aapt2 dump badging` Leanback Verification (`./gradlew assembleDebug --no-daemon`)
  18. Full 16-Benchmark 32-Op FastAnything Suite (`scripts/bench.mjs --json /content/bench-v33-native.json --check-thresholds`)

Optional `EASYPLAY_COLAB_AVD=1` probes KVM availability honestly without blocking normal runs.
Writes clean summary JSON to `/content/colab-test-summary.json`.
"""
import json
import os
import platform
import selectors
import shutil
import subprocess
import sys
import time
from pathlib import Path

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(line_buffering=True)
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(line_buffering=True)

WORKDIR = Path("/content/EasyPlay")
TARBALL = Path("/content/easyplay-src.tar.gz")
SUMMARY_PATH = Path("/content/colab-test-summary.json")
LEGACY_REPORT_PATH = Path("/content/easyplay-colab-report.json")
BENCH_NATIVE_PATH = Path("/content/bench-v33-native.json")
TV_SHOTS_DIR = Path("/content/tv-shots")
DESKTOP_SHOTS_DIR = Path("/content/desktop-shots")


def run_cmd(cmd, cwd=None, env_extra=None, env_remove=None, timeout=900, shell=False, stream=False):
    env = os.environ.copy()
    cargo_bin = str(Path.home() / ".cargo" / "bin")
    node_bin = "/usr/local/bin"
    env["PATH"] = f"{cargo_bin}:{node_bin}:{env.get('PATH', '')}"
    if env_remove:
        for key in env_remove:
            env.pop(key, None)
    if env_extra:
        env.update(env_extra)

    t0 = time.monotonic()
    proc = subprocess.Popen(
        cmd,
        cwd=str(cwd) if cwd else None,
        env=env,
        shell=shell,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        bufsize=1,
    )
    chunks = []
    sel = selectors.DefaultSelector()
    assert proc.stdout is not None
    sel.register(proc.stdout, selectors.EVENT_READ)
    last_beat = time.monotonic()
    timed_out = False
    try:
        while True:
            if time.monotonic() - t0 > timeout:
                timed_out = True
                proc.kill()
                msg = f"\n[timeout after {timeout}s]\n"
                chunks.append(msg)
                if stream:
                    sys.stdout.write(msg)
                    sys.stdout.flush()
                break
            events = sel.select(timeout=5.0)
            if events:
                line = proc.stdout.readline()
                if not line:
                    if proc.poll() is not None:
                        break
                else:
                    chunks.append(line)
                    if stream:
                        sys.stdout.write(line)
                        sys.stdout.flush()
                        last_beat = time.monotonic()
            else:
                if proc.poll() is not None:
                    rest = proc.stdout.read()
                    if rest:
                        chunks.append(rest)
                        if stream:
                            sys.stdout.write(rest)
                            sys.stdout.flush()
                    break
            if time.monotonic() - last_beat >= 15.0:
                print(f"  ... still running ({int(time.monotonic() - t0)}s)", flush=True)
                last_beat = time.monotonic()
    finally:
        sel.close()
    rc = proc.wait()
    if timed_out and rc == 0:
        rc = 124
    elapsed = round(time.monotonic() - t0, 2)
    return rc, elapsed, "".join(chunks)


def log_section(title):
    print(f"\n{'=' * 74}\n  {title}\n{'=' * 74}", flush=True)


def probe_colab_avd():
    kvm_dev = Path("/dev/kvm")
    kvm_exists = kvm_dev.exists()
    kvm_rw = kvm_exists and os.access(str(kvm_dev), os.R_OK | os.W_OK)
    cpu_flags = ""
    try:
        cpu_flags = Path("/proc/cpuinfo").read_text(encoding="utf-8", errors="ignore")
    except OSError:
        cpu_flags = ""
    has_hw_virt = ("vmx" in cpu_flags) or ("svm" in cpu_flags)
    info = {
        "requested": os.environ.get("EASYPLAY_COLAB_AVD") == "1",
        "kvmDeviceExists": kvm_exists,
        "kvmReadWrite": kvm_rw,
        "cpuHwVirtFlag": has_hw_virt,
        "status": "available" if kvm_rw else "unavailable-no-kvm",
    }
    if info["requested"]:
        log_section("Optional Probe: EASYPLAY_COLAB_AVD=1 (KVM / Android Emulator Check)")
        if kvm_rw:
            print("[avd] /dev/kvm is present and accessible (hardware-accelerated AVD supported).", flush=True)
        else:
            print(
                f"[avd] /dev/kvm is NOT available on this Colab VM (exists={kvm_exists}, rw={kvm_rw}, hwVirt={has_hw_virt}). "
                "Skipping live AVD boot honestly without blocking the 18-gate suite; Gates 16 & 17 verify Android JVM tests, APK build & Leanback manifest.",
                flush=True,
            )
    return info


def ensure_toolchains():
    log_section("0. Bootstrapping Toolchains on Google Colab")
    # Extract uploaded repo tarball cleanly (only if fresh or not yet extracted)
    marker = WORKDIR / ".extracted_mtime"
    tar_mtime = str(TARBALL.stat().st_mtime_ns) if TARBALL.exists() else ""
    if TARBALL.exists() and (
        os.environ.get("EASYPLAY_COLAB_FRESH") == "1"
        or not marker.exists()
        or marker.read_text().strip() != tar_mtime
    ):
        if WORKDIR.exists():
            shutil.rmtree(WORKDIR)
        WORKDIR.mkdir(parents=True, exist_ok=True)
        rc, dt, out = run_cmd(["tar", "-xzf", str(TARBALL), "-C", str(WORKDIR)])
        print(f"[extract] rc={rc} ({dt}s)", flush=True)
        if rc != 0:
            print(out[-2000:], flush=True)
            sys.exit(1)
        nested = WORKDIR / "EasyPlay"
        if not (WORKDIR / "package.json").exists() and (nested / "package.json").exists():
            tmp_dir = WORKDIR.parent / "_ep_flatten"
            if tmp_dir.exists():
                shutil.rmtree(tmp_dir)
            shutil.move(str(nested), str(tmp_dir))
            shutil.rmtree(WORKDIR)
            shutil.move(str(tmp_dir), str(WORKDIR))
            print("[extract] Flattened nested EasyPlay/ tarball cleanly", flush=True)
        marker.write_text(tar_mtime)
    else:
        print("[extract] Reusing already-extracted /content/EasyPlay", flush=True)

    # Node 22+
    rc, _, node_v = run_cmd(["node", "-v"])
    major = int(node_v.strip().lstrip("v").split(".")[0]) if rc == 0 and node_v.strip().startswith("v") else 0
    if major < 20:
        print(f"[node] Current={node_v.strip() or 'none'} -> installing Node 22...", flush=True)
        rc, dt, out = run_cmd(
            "curl -fsSL https://deb.nodesource.com/setup_22.x | bash - && apt-get install -y -qq nodejs",
            shell=True,
        )
        print(f"[node] install rc={rc} ({dt}s)", flush=True)
        if rc != 0:
            print(out[-2000:], flush=True)
            sys.exit(1)
    _, _, nv = run_cmd(["node", "-v"])
    print(f"[node] Ready: {nv.strip()}", flush=True)

    # Rust toolchain + rustfmt + clippy components
    if not shutil.which("cargo") and not (Path.home() / ".cargo" / "bin" / "cargo").exists():
        print("[rust] Installing rustup stable...", flush=True)
        rc, dt, out = run_cmd(
            "curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal",
            shell=True,
        )
        print(f"[rust] install rc={rc} ({dt}s)", flush=True)
        if rc != 0:
            print(out[-2000:], flush=True)
            sys.exit(1)
    fmt_rc, _, _ = run_cmd(["cargo", "fmt", "--version"])
    clippy_rc, _, _ = run_cmd(["cargo", "clippy", "--version"])
    if fmt_rc != 0 or clippy_rc != 0:
        print("[rust] Installing rustfmt & clippy components...", flush=True)
        rc, dt, out = run_cmd(["rustup", "component", "add", "rustfmt", "clippy"], timeout=300)
        print(f"[rust] components rc={rc} ({dt}s)", flush=True)
        if rc != 0:
            print(out[-2000:], flush=True)
    _, _, rv = run_cmd(["rustc", "--version"])
    print(f"[rust] Ready: {rv.strip()}", flush=True)

    # System tools: ffmpeg, zip, unzip, xvfb, openjdk-17
    need_apt = []
    if not shutil.which("ffmpeg"):
        need_apt.append("ffmpeg")
    if not shutil.which("zip"):
        need_apt.append("zip")
    if not shutil.which("unzip"):
        need_apt.append("unzip")
    if not shutil.which("xvfb-run"):
        need_apt.append("xvfb")
    if not Path("/usr/lib/jvm/java-17-openjdk-amd64/bin/javac").exists():
        need_apt.append("openjdk-17-jdk-headless")
    # Ensure GTK3 shared library is installed for Electron under xvfb-run
    gtk_rc, _, _ = run_cmd("ldconfig -p | grep -q libgtk-3.so.0", shell=True)
    if gtk_rc != 0:
        need_apt.append("libgtk-3-0t64")
    if need_apt:
        print(f"[apt] Installing: {' '.join(need_apt)}...", flush=True)
        rc, dt, out = run_cmd(
            f"apt-get update -qq && (apt-get install -y -qq {' '.join(need_apt)} || apt-get install -y -qq {' '.join(p.replace('libgtk-3-0t64', 'libgtk-3-0') for p in need_apt)})",
            shell=True,
        )
        print(f"[apt] rc={rc} ({dt}s)", flush=True)
        if rc != 0:
            print(out[-2000:], flush=True)

    # npm ci (Electron binary download enabled for real xvfb Electron gate!)
    if not (WORKDIR / "node_modules" / ".package-lock.json").exists():
        print("[npm] Installing workspace dependencies (with Electron binary)...", flush=True)
        rc, dt, out = run_cmd(
            ["npm", "ci", "--no-audit", "--no-fund"],
            cwd=WORKDIR,
            env_remove=["ELECTRON_SKIP_BINARY_DOWNLOAD"],
            timeout=360,
        )
        print(f"[npm] ci rc={rc} ({dt}s)", flush=True)
        if rc != 0:
            print(out[-3000:], flush=True)
            sys.exit(1)
    else:
        print("[npm] node_modules already installed", flush=True)

    # Ensure Electron binary is present (covers reused node_modules installed with skip flag)
    electron_bin = WORKDIR / "node_modules" / "electron" / "dist" / "electron"
    electron_installer = WORKDIR / "node_modules" / "electron" / "install.js"
    if not electron_bin.exists() and electron_installer.exists():
        print("[electron] Downloading missing Electron binary via node_modules/electron/install.js...", flush=True)
        rc, dt, out = run_cmd(
            ["node", str(electron_installer)],
            cwd=WORKDIR,
            env_remove=["ELECTRON_SKIP_BINARY_DOWNLOAD"],
            timeout=300,
        )
        print(f"[electron] install rc={rc} ({dt}s)", flush=True)
        if rc != 0:
            print(out[-2000:], flush=True)
    if electron_bin.exists():
        print(f"[electron] Ready: {electron_bin}", flush=True)
    else:
        print("[electron] WARNING: Electron binary not found; Gate 13 may fail", flush=True)

    # Playwright Chromium + system deps for real browser, Smart TV & Electron Xvfb E2E
    pw_cache = Path.home() / ".cache" / "ms-playwright"
    has_chrome = pw_cache.exists() and any(pw_cache.glob("chromium-*/chrome-linux*/chrome"))
    if not has_chrome:
        print("[playwright] Installing Chromium browser + OS deps for real-browser/TV/Electron E2E...", flush=True)
        rc, dt, out = run_cmd(
            "npx playwright-core install chromium && npx playwright-core install-deps chromium",
            cwd=WORKDIR,
            shell=True,
            timeout=360,
        )
        print(f"[playwright] setup rc={rc} ({dt}s)", flush=True)
        if rc != 0:
            print(out[-1500:], flush=True)
    else:
        print("[playwright] Chromium already cached", flush=True)

    # Android SDK 34 cmdline-tools (for Gradle JVM tests, Media3 APK build & aapt2 leanback check)
    sdk_root = Path("/content/android-sdk")
    if not (sdk_root / "platforms" / "android-34" / "android.jar").exists():
        print("[android] Bootstrapping Android SDK 34 cmdline-tools...", flush=True)
        setup_android = f"""
set -e
mkdir -p {sdk_root}/cmdline-tools
cd /tmp
curl -fsSL https://dl.google.com/android/repository/commandlinetools-linux-11076708_latest.zip -o cmdtools.zip
unzip -qo cmdtools.zip -d {sdk_root}/cmdline-tools
rm -rf {sdk_root}/cmdline-tools/latest
mv {sdk_root}/cmdline-tools/cmdline-tools {sdk_root}/cmdline-tools/latest
rm -f cmdtools.zip
yes | {sdk_root}/cmdline-tools/latest/bin/sdkmanager --sdk_root={sdk_root} --licenses >/dev/null 2>&1 || true
{sdk_root}/cmdline-tools/latest/bin/sdkmanager --sdk_root={sdk_root} "platforms;android-34" "build-tools;34.0.0" >/dev/null
"""
        rc, dt, out = run_cmd(setup_android, shell=True, timeout=420)
        print(f"[android] SDK 34 setup rc={rc} ({dt}s)", flush=True)
        if rc != 0:
            print(out[-2000:], flush=True)


def main():
    ensure_toolchains()
    avd_probe = probe_colab_avd()

    TV_SHOTS_DIR.mkdir(parents=True, exist_ok=True)
    DESKTOP_SHOTS_DIR.mkdir(parents=True, exist_ok=True)

    gates = []
    android_env = {
        "ANDROID_HOME": "/content/android-sdk",
        "ANDROID_SDK_ROOT": "/content/android-sdk",
        "JAVA_HOME": "/usr/lib/jvm/java-17-openjdk-amd64",
        "JAVA_TOOL_OPTIONS": "-Xlog:os+container=off",
    }

    def run_gate(name, cmd, cwd=WORKDIR, env_extra=None, env_remove=None, shell=False, timeout=600, required=True):
        log_section(name)
        rc, dt, out = run_cmd(
            cmd,
            cwd=cwd,
            env_extra=env_extra,
            env_remove=env_remove,
            shell=shell,
            timeout=timeout,
            stream=False,
        )
        tail = "\n".join(out.splitlines()[-40:])
        print(tail, flush=True)
        status = "PASS" if rc == 0 else ("FAIL" if required else "WARN")
        print(f"\n--> [{status}] {name} (exit={rc}, {dt}s)", flush=True)
        gates.append({
            "name": name,
            "status": status,
            "exitCode": rc,
            "seconds": dt,
            "required": required,
            "tail": tail,
        })
        return rc == 0

    # Gate 1: Rust fmt + clippy -D warnings
    run_gate(
        "1. Rust cargo fmt --check + cargo clippy --all-targets -- -D warnings",
        "cargo fmt --manifest-path packages/server/native/Cargo.toml --check && "
        "cargo clippy --manifest-path packages/server/native/Cargo.toml --all-targets -- -D warnings",
        shell=True,
        timeout=600,
    )

    # Gate 2: Rust unit & chaos fuzz tests (110+ tests)
    run_gate(
        "2. Rust cargo test (110+ Rust unit & chaos fuzz tests)",
        ["cargo", "test", "--manifest-path", "packages/server/native/Cargo.toml"],
        timeout=600,
    )

    # Gate 3: Rust 32-op Release N-API Build
    run_gate(
        "3. Rust 32-op Release N-API Build (npm run build:native)",
        ["npm", "run", "build:native"],
        timeout=600,
    )

    # Gate 4: Full Monorepo Build + check:versions + check:docs + audit:deps + script syntax
    run_gate(
        "4. Full Monorepo Build + check:versions + check:docs + audit:deps",
        "npm run build && npm run check:versions && npm run check:docs && npm run audit:deps && "
        "node --check packages/desktop/main.cjs packages/desktop/preload.cjs packages/desktop/site-preload.cjs packages/desktop/discord-rpc.cjs scripts/*.mjs",
        shell=True,
        timeout=600,
    )

    # Gate 5: @easyplay/core tests
    run_gate(
        "5. @easyplay/core tests",
        ["npm", "test", "-w", "@easyplay/core"],
        timeout=300,
    )

    # Gate 6: @easyplay/desktop security & unit tests
    run_gate(
        "6. @easyplay/desktop security & unit tests",
        ["npm", "test", "-w", "@easyplay/desktop"],
        timeout=300,
    )

    # Gate 7: @easyplay/ui TypeCheck + UI unit tests
    run_gate(
        "7. @easyplay/ui TypeCheck + UI unit tests",
        "npx tsc -p packages/ui/tsconfig.json --noEmit && npm test -w @easyplay/ui",
        shell=True,
        timeout=300,
    )

    # Gate 8: @easyplay/server FULL tests (native 32-op + ffmpeg + Ponytail red-team security suite)
    run_gate(
        "8. @easyplay/server FULL tests (native 32-op + ffmpeg + Ponytail security suite)",
        ["npm", "test", "-w", "@easyplay/server"],
        timeout=600,
    )

    # Gate 9: @easyplay/server pure-JS parity tests (EASYPLAY_DISABLE_NATIVE=1)
    run_gate(
        "9. @easyplay/server pure-JS parity tests (EASYPLAY_DISABLE_NATIVE=1)",
        ["npm", "test", "-w", "@easyplay/server"],
        env_extra={"EASYPLAY_DISABLE_NATIVE": "1"},
        timeout=600,
    )

    # Gate 10: 100,000-case Rust/JS Parity & Chaos Fuzz
    run_gate(
        "10. 100,000-case Rust/JS Parity & Chaos Fuzz (EASYPLAY_FUZZ_SCALE=100)",
        ["node", "--test", "packages/server/dist/test/native.test.js"],
        env_extra={"EASYPLAY_FUZZ_SCALE": "100"},
        timeout=600,
    )

    # Gate 11: Smart TV Builds (Tizen Standard + Tizen BYO + LG webOS) + verify-tv --strict
    run_gate(
        "11. Smart TV Builds (Tizen Standard + Tizen BYO + LG webOS) + verify-tv --strict",
        "npm run build:tizen && node scripts/build-tizen.mjs --byo && npm run build:webos && "
        "node scripts/verify-tv.mjs --strict && test -s EasyPlay.wgt && test -s EasyPlay-BYO.wgt",
        shell=True,
        timeout=420,
    )

    # Gate 12: Real Smart TV 10-Foot file:// E2E
    run_gate(
        "12. Real Smart TV 10-Foot file:// E2E (smoke-tv.mjs)",
        ["node", "scripts/smoke-tv.mjs", "--shots", str(TV_SHOTS_DIR)],
        timeout=300,
    )

    # Gate 13: Real Electron Desktop E2E under xvfb-run
    run_gate(
        "13. Real Electron Desktop E2E under xvfb-run (smoke-desktop.mjs --dev)",
        [
            "xvfb-run", "-a", "-s", "-screen 0 1440x900x24",
            "node", "scripts/smoke-desktop.mjs", "--dev", "--shots", str(DESKTOP_SHOTS_DIR),
        ],
        env_extra={"EASYPLAY_HEADLESS": "1", "EASYPLAY_DISABLE_TRAY": "1"},
        env_remove=["ELECTRON_RUN_AS_NODE"],
        timeout=300,
    )

    # Gate 14: Expanded Browser + 12-Route Mobile E2E
    run_gate(
        "14. Expanded Browser + 12-Route Mobile E2E (smoke-site.mjs)",
        ["node", "scripts/smoke-site.mjs"],
        env_extra={"SMOKE_PORT": "8199"},
        timeout=420,
    )

    # Gate 15: Live Internet Media + Subtitle E2E
    run_gate(
        "15. Live Internet Media + Subtitle E2E (smoke-live.mjs)",
        ["node", "scripts/smoke-live.mjs"],
        timeout=300,
        required=False,  # external internet CDN uptime may vary
    )

    # Gate 16: Android JVM Unit Tests
    android_test_cmd = """
set -e
cd packages/mobile && npx cap sync android
cd android && chmod +x gradlew
./gradlew testDebugUnitTest --no-daemon
"""
    run_gate(
        "16. Android JVM Unit Tests (./gradlew testDebugUnitTest --no-daemon)",
        android_test_cmd,
        shell=True,
        env_extra=android_env,
        timeout=600,
    )

    # Gate 17: Android APK Build + aapt2 dump badging Leanback Verification
    android_apk_cmd = """
set -e
cd packages/mobile/android && chmod +x gradlew
./gradlew assembleDebug --no-daemon
APK=$(find "${TMPDIR:-/tmp}/easyplay-android-build" /tmp/easyplay-android-build app/build -name 'app-debug.apk' 2>/dev/null | head -1)
test -n "$APK" && test -s "$APK" || { echo "ERROR: app-debug.apk not produced"; exit 1; }
echo "[android] Built APK: $APK ($(stat -c%s "$APK") bytes)"
AAPT=$(find "$ANDROID_HOME/build-tools" -name aapt2 2>/dev/null | sort -r | head -1)
test -n "$AAPT" || { echo "ERROR: aapt2 not found under $ANDROID_HOME/build-tools"; exit 1; }
BADGING=$("$AAPT" dump badging "$APK" 2>&1 || true)
echo "$BADGING" | grep -i "leanback" || { echo "ERROR: app-debug.apk missing Android TV leanback declaration"; echo "$BADGING" | head -40; exit 1; }
echo "[android] Verified Android TV leanback declaration in app-debug.apk via aapt2 dump badging"
"""
    run_gate(
        "17. Android APK Build + aapt2 dump badging Leanback Verification",
        android_apk_cmd,
        shell=True,
        env_extra=android_env,
        timeout=600,
    )

    # Gate 18: Full 16-Benchmark 32-Op FastAnything Suite with threshold gating
    run_gate(
        "18. Full 16-Benchmark 32-Op FastAnything Suite (bench.mjs --check-thresholds)",
        [
            "node", "--expose-gc", "scripts/bench.mjs",
            "--json", str(BENCH_NATIVE_PATH),
            "--check-thresholds",
        ],
        timeout=360,
    )

    bench_native = json.loads(BENCH_NATIVE_PATH.read_text()) if BENCH_NATIVE_PATH.exists() else None
    failed_req = [g for g in gates if g["required"] and g["status"] != "PASS"]

    summary = {
        "hostname": platform.node(),
        "platform": platform.platform(),
        "machine": platform.machine(),
        "cpus": os.cpu_count(),
        "totalGates": len(gates),
        "passedGates": sum(1 for g in gates if g["status"] == "PASS"),
        "warnGates": sum(1 for g in gates if g["status"] == "WARN"),
        "failedRequired": len(failed_req),
        "avdProbe": avd_probe,
        "artifacts": {
            "summaryJson": str(SUMMARY_PATH),
            "benchNativeJson": str(BENCH_NATIVE_PATH),
            "tvShotsDir": str(TV_SHOTS_DIR),
            "desktopShotsDir": str(DESKTOP_SHOTS_DIR),
        },
        "gates": gates,
        "benchNative": bench_native,
    }
    serialized = json.dumps(summary, indent=2) + "\n"
    SUMMARY_PATH.write_text(serialized, encoding="utf-8")
    LEGACY_REPORT_PATH.write_text(serialized, encoding="utf-8")

    log_section("COLAB 18-GATE FULL-STACK VERIFICATION SUMMARY")
    for g in gates:
        print(f"  [{g['status']:4s}] {g['name']} ({g['seconds']}s)", flush=True)
    print(
        f"\nPassed: {summary['passedGates']}/{summary['totalGates']} | "
        f"Required failures: {len(failed_req)} | Summary: {SUMMARY_PATH}",
        flush=True,
    )
    if failed_req:
        sys.exit(1)


if __name__ == "__main__":
    main()
