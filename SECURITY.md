# Security Policy

## Supported Versions

Security fixes are backported to the current minor release line:

| Version | Supported |
| :--- | :---: |
| `3.3.x` | ✅ |
| `< 3.3.0` | ❌ |

## Reporting a Vulnerability

Please report security vulnerabilities **privately** via GitHub Security Advisories:

- https://github.com/mjyoke1111/EasyPlay/security/advisories/new

Do **not** open public GitHub issues for security bugs, SSRF/proxy bypasses, privilege escalations, or credential exposures. Include reproduction steps, affected platform/package, and potential impact. We aim to acknowledge reports within 72 hours.

## Deployment Hardening Notes

- **LAN Access PIN:** When you expose easyPLAY on your local network (`0.0.0.0:8085`) so Smart TVs and phones on your Wi-Fi can connect, enable a **LAN Access PIN** (`EASYPLAY_PIN` or **Settings → Connection**) before exposing the server on shared networks or through a reverse proxy / tunnel.
- **Docker:** `docker-compose.yml` binds `127.0.0.1:8085` by default with `no-new-privileges`, `cap_drop: ALL`, `pids_limit: 512`, `tini` PID 1 reaping, a read-only `/app` owned by `root:root`, and a non-root `easyplay` user writing only to `/data`. Switch to `0.0.0.0:8085` only alongside `EASYPLAY_PIN`.
- **Desktop Auto-Updates:** Community desktop installers are currently unsigned unless built with your own signing certificate; only install updates from the official [`mjyoke1111/EasyPlay` Releases](https://github.com/mjyoke1111/EasyPlay/releases).
