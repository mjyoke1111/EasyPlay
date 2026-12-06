# Security Policy

## Supported Versions

Security fixes are backported to the current minor release line:

| Version | Supported |
| :--- | :---: |
| `2.6.x` | ✅ |
| `< 2.6.0` | ❌ |

## Reporting a Vulnerability

Please report security vulnerabilities **privately** via GitHub Security Advisories:

- https://github.com/mjyoke1111/EasyPlay/security/advisories/new

Do **not** open public GitHub issues for security bugs, SSRF/proxy bypasses, privilege escalations, or credential exposures. Include reproduction steps, affected platform/package, and potential impact. We aim to acknowledge reports within 72 hours.

## Deployment Hardening Notes

- **LAN Access PIN:** Easy Play's server binds `0.0.0.0:8085` so Smart TVs and phones on your Wi-Fi can connect. Enable a **LAN Access PIN** in **Settings → Connection** before exposing the server on shared networks or through a reverse proxy / tunnel.
- **Docker:** Use the provided non-root `Dockerfile` and mount persistent state on `/data`.
- **Desktop Auto-Updates:** Community desktop installers are currently unsigned unless built with your own signing certificate; only install updates from the official [`mjyoke1111/EasyPlay` Releases](https://github.com/mjyoke1111/EasyPlay/releases).
