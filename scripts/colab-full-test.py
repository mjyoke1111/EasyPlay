#!/usr/bin/env python3
"""
Easy Play v3.2.0 Full-Stack Google Colab Verification & Benchmark Runner.

Designed to run inside a Google Colab Linux x86_64 VM (CPU High-RAM or GPU) via:
  colab upload -s <sess> /tmp/easyplay-src.tar.gz /content/easyplay-src.tar.gz
  colab exec -s <sess> -f scripts/colab-full-test.py

Verifies EVERY production gate sequentially on a real Linux x86_64 host:
  1. Environment bootstrap (Node 22, Rust/cargo, ffmpeg, Playwright Chromium, JDK 17 + Android SDK)
  2. Rust N-API crate `cargo test` (native unit tests)
  3. Monorepo build (`npm run build`) + native Rust N-API build (`npm run build:native`)
  4. Strict TypeScript typechecks (`tsc --noEmit` on core, server, ui)
  5. Unit + integration tests WITH Rust N-API & ffmpeg enabled (`npm test` -> 0 skipped!)
  6. Pure-JS fallback parity tests (`EASYPLAY_DISABLE_NATIVE=1 npm test -w @easyplay/server`)
  7. Randomized 50,000-case Rust-vs-JS parity fuzzing (`EASYPLAY_FUZZ_SCALE=50`)
  8. Version sync, docs validation, deps audit & Desktop/scripts syntax checks
  9. Smart TV packages (Standard Tizen + Apps2Samsung BYO `.wgt` + LG webOS) + `verify:tv`
  10. Real-browser Chromium end-user E2E (`SMOKE_PORT=8199 npm run smoke:site`)
  11. Live internet stream E2E (`npm run smoke:live` — HLS, DASH, MPEG-TS, download, adblock, M3U)
  12. Android Gradle Java compilation + APK build (`./gradlew compileDebugJavaWithJavac` & `./gradlew assembleDebug` w/ Media3 + SDK 34) + `aapt2 dump badging` leanback check
  13. Reproducible Benchmark Suite (`scripts/bench-v31.mjs` — BOTH native Rust & pure-JS comparison)

Writes structured results to `/content/easyplay-colab-report.json`.
"""
import json
import os
import platform
import shutil
import subprocess
import sys
import time
from pathlib import Path

WORKDIR = Path("/content/EasyPlay")
TARBALL = Path("/content/easyplay-src.tar.gz")
REPORT_PATH = Path("/content/easyplay-colab-report.json")
BENCH_NATIVE_PATH = Path("/content/bench-v31-native.json")
BENCH_JS_PATH = Path("/content/bench-v31-js.json")


def run_cmd(cmd, cwd=None, env_extra=None, timeout=900, shell=False):
    env = os.environ.copy()
    cargo_bin = str(Path.home() / ".cargo" / "bin")
    node_bin = "/usr/local/bin"
    env["PATH"] = f"{cargo_bin}:{node_bin}:{env.get('PATH', '')}"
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
    )
    chunks = []
    import selectors
    sel = selectors.DefaultSelector()
    assert proc.stdout is not None
    sel.register(proc.stdout, selectors.EVENT_READ)
    last_beat = time.monotonic()
    try:
        while True:
            if time.monotonic() - t0 > timeout:
                proc.kill()
                chunks.append(f"\n[timeout after {timeout}s]\n")
                break
            events = sel.select(timeout=5.0)
            if events:
                line = proc.stdout.readline()
                if not line:
                    if proc.poll() is not None:
                        break
                else:
                    chunks.append(line)
            else:
                if proc.poll() is not None:
                    rest = proc.stdout.read()
                    if rest:
                        chunks.append(rest)
                    break
            if time.monotonic() - last_beat >= 15.0:
                print(f"  ... still running ({int(time.monotonic() - t0)}s)", flush=True)
                last_beat = time.monotonic()
    finally:
        sel.close()
    rc = proc.wait()
    elapsed = round(time.monotonic() - t0, 2)
    return rc, elapsed, "".join(chunks)


def log_section(title):
    print(f"\n{'=' * 72}\n  {title}\n{'=' * 72}", flush=True)


def ensure_toolchains():
    log_section("0. Bootstrapping Toolchains on Google Colab")
    # Extract uploaded repo tarball cleanly (only if fresh or not yet extracted)
    marker = WORKDIR / ".extracted_mtime"
    tar_mtime = str(TARBALL.stat().st_mtime_ns) if TARBALL.exists() else ""
    if TARBALL.exists() and (os.environ.get("EASYPLAY_COLAB_FRESH") == "1" or not marker.exists() or marker.read_text().strip() != tar_mtime):
        if WORKDIR.exists():
            shutil.rmtree(WORKDIR)
        WORKDIR.mkdir(parents=True, exist_ok=True)
        rc, dt, out = run_cmd(["tar", "-xzf", str(TARBALL), "-C", str(WORKDIR)])
        print(f"[extract] rc={rc} ({dt}s)", flush=True)
        if rc != 0:
            print(out[-2000:])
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
            print(out[-2000:])
            sys.exit(1)
    _, _, nv = run_cmd(["node", "-v"])
    print(f"[node] Ready: {nv.strip()}", flush=True)

    # Rust toolchain
    if not shutil.which("cargo") and not (Path.home() / ".cargo" / "bin" / "cargo").exists():
        print("[rust] Installing rustup stable...", flush=True)
        rc, dt, out = run_cmd(
            "curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal",
            shell=True,
        )
        print(f"[rust] install rc={rc} ({dt}s)", flush=True)
        if rc != 0:
            print(out[-2000:])
            sys.exit(1)
    _, _, rv = run_cmd(["rustc", "--version"])
    print(f"[rust] Ready: {rv.strip()}", flush=True)

    # System tools: ffmpeg, zip, unzip, openjdk-17
    need_apt = []
    if not shutil.which("ffmpeg"):
        need_apt.append("ffmpeg")
    if not shutil.which("zip"):
        need_apt.append("zip")
    if not shutil.which("unzip"):
        need_apt.append("unzip")
    if not Path("/usr/lib/jvm/java-17-openjdk-amd64/bin/javac").exists():
        need_apt.append("openjdk-17-jdk-headless")
    if need_apt:
        print(f"[apt] Installing: {' '.join(need_apt)}...", flush=True)
        rc, dt, out = run_cmd(
            f"apt-get update -qq && apt-get install -y -qq {' '.join(need_apt)}",
            shell=True,
        )
        print(f"[apt] rc={rc} ({dt}s)", flush=True)
        if rc != 0:
            print(out[-2000:])

    # npm ci (skip if node_modules already present)
    if not (WORKDIR / "node_modules" / ".package-lock.json").exists():
        print("[npm] Installing workspace dependencies (ELECTRON_SKIP_BINARY_DOWNLOAD=1)...", flush=True)
        rc, dt, out = run_cmd(
            ["npm", "ci", "--no-audit", "--no-fund"],
            cwd=WORKDIR,
            env_extra={"ELECTRON_SKIP_BINARY_DOWNLOAD": "1"},
            timeout=300,
        )
        print(f"[npm] ci rc={rc} ({dt}s)", flush=True)
        if rc != 0:
            print(out[-3000:])
            sys.exit(1)
    else:
        print("[npm] node_modules already installed", flush=True)

    # Playwright Chromium + system deps for real browser E2E
    pw_cache = Path.home() / ".cache" / "ms-playwright"
    has_chrome = pw_cache.exists() and any(pw_cache.glob("chromium-*/chrome-linux*/chrome"))
    if not has_chrome:
        print("[playwright] Installing Chromium browser for real-browser E2E...", flush=True)
        rc, dt, out = run_cmd(
            "npx playwright-core install chromium && npx playwright-core install-deps chromium",
            cwd=WORKDIR,
            shell=True,
            timeout=360,
        )
        print(f"[playwright] setup rc={rc} ({dt}s)", flush=True)
        if rc != 0:
            print(out[-1500:])
    else:
        print("[playwright] Chromium already cached", flush=True)

    # Android SDK 34 cmdline-tools (for real Gradle + Media3 Java compile verification)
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
            print(out[-2000:])


def main():
    ensure_toolchains()

    gates = []
    android_env = {
        "ANDROID_HOME": "/content/android-sdk",
        "ANDROID_SDK_ROOT": "/content/android-sdk",
        "JAVA_HOME": "/usr/lib/jvm/java-17-openjdk-amd64",
        "JAVA_TOOL_OPTIONS": "-Xlog:os+container=off",
    }

    def run_gate(name, cmd, cwd=WORKDIR, env_extra=None, shell=False, timeout=600, required=True):
        log_section(name)
        rc, dt, out = run_cmd(cmd, cwd=cwd, env_extra=env_extra, shell=shell, timeout=timeout)
        tail = "\n".join(out.splitlines()[-35:])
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

    run_gate("1. Rust N-API unit tests (cargo test)", ["cargo", "test", "--manifest-path", "packages/server/native/Cargo.toml"])
    run_gate("2. Monorepo build (core + server + ui)", ["npm", "run", "build"])
    run_gate("3. Build native Rust N-API release binary", ["npm", "run", "build:native"])
    run_gate(
        "4. Strict TypeScript check (core, server, ui)",
        "npx tsc -p packages/core/tsconfig.json --noEmit && npx tsc -p packages/server/tsconfig.json --noEmit && npx tsc -p packages/ui/tsconfig.json --noEmit",
        shell=True,
    )
    run_gate("5. Full test suite (Rust N-API + ffmpeg enabled)", ["npm", "test"])
    run_gate(
        "6. Server tests in pure-JS fallback (EASYPLAY_DISABLE_NATIVE=1)",
        ["npm", "test", "-w", "@easyplay/server"],
        env_extra={"EASYPLAY_DISABLE_NATIVE": "1"},
    )
    run_gate(
        "7. Randomized 50,000-case Rust-vs-JS parity fuzz suite",
        ["node", "--test", "packages/server/dist/test/native.test.js"],
        env_extra={"EASYPLAY_FUZZ_SCALE": "50"},
    )
    run_gate(
        "8. Versions, docs, dependency audit & script syntax",
        "npm run check:versions && npm run check:docs && npm run audit:deps && node --check packages/desktop/main.cjs packages/desktop/preload.cjs packages/desktop/site-preload.cjs packages/desktop/discord-rpc.cjs scripts/*.mjs",
        shell=True,
    )
    run_gate(
        "9. Smart TV packages (Tizen Standard + Apps2Samsung BYO + LG webOS + verify:tv)",
        "npm run tv && node scripts/build-tizen.mjs --byo && npm run verify:tv && test -s EasyPlay.wgt && test -s EasyPlay-BYO.wgt",
        shell=True,
    )
    run_gate(
        "10. Real-browser Chromium End-User E2E (smoke:site)",
        ["npm", "run", "smoke:site"],
        env_extra={"SMOKE_PORT": "8199"},
        timeout=300,
    )
    run_gate(
        "11. Live internet streaming E2E (smoke:live)",
        ["npm", "run", "smoke:live"],
        timeout=240,
        required=False,  # external internet CDN uptime may vary
    )
    android_gate_cmd = """
set -e
cd packages/mobile && npx cap sync android
cd android && chmod +x gradlew
./gradlew compileDebugJavaWithJavac --no-daemon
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
        "12. Capacitor Android sync + Gradle Media3 compile & APK build + aapt2 leanback verify (SDK 34)",
        android_gate_cmd,
        shell=True,
        env_extra=android_env,
        timeout=600,
    )
    run_gate(
        "13. Benchmark Suite (Native Rust N-API enabled)",
        ["node", "--expose-gc", "scripts/bench-v31.mjs", "--json", str(BENCH_NATIVE_PATH)],
        timeout=300,
    )
    run_gate(
        "14. Benchmark Suite (Pure-JS fallback comparison)",
        ["node", "--expose-gc", "scripts/bench-v31.mjs", "--json", str(BENCH_JS_PATH)],
        env_extra={"EASYPLAY_DISABLE_NATIVE": "1"},
        timeout=300,
    )

    bench_native = json.loads(BENCH_NATIVE_PATH.read_text()) if BENCH_NATIVE_PATH.exists() else None
    bench_js = json.loads(BENCH_JS_PATH.read_text()) if BENCH_JS_PATH.exists() else None

    failed_req = [g for g in gates if g["required"] and g["status"] != "PASS"]
    report = {
        "hostname": platform.node(),
        "platform": platform.platform(),
        "machine": platform.machine(),
        "cpus": os.cpu_count(),
        "totalGates": len(gates),
        "passedGates": sum(1 for g in gates if g["status"] == "PASS"),
        "failedRequired": len(failed_req),
        "gates": gates,
        "benchNative": bench_native,
        "benchJs": bench_js,
    }
    REPORT_PATH.write_text(json.dumps(report, indent=2) + "\n")

    log_section("COLAB FULL-STACK VERIFICATION SUMMARY")
    for g in gates:
        print(f"  [{g['status']:4s}] {g['name']} ({g['seconds']}s)")
    print(f"\nReport saved to {REPORT_PATH} | Required failures: {len(failed_req)}", flush=True)
    if failed_req:
        sys.exit(1)


if __name__ == "__main__":
    main()
