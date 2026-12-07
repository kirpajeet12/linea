# Security policy

## Reporting a vulnerability

Please **do not open a public issue** for security problems.
Report them privately through GitHub: **Security → Report a vulnerability** on this repository
(private vulnerability reporting). You'll get a reply within 7 days.

Useful things to include: the Linea version, your OS, steps or a file that reproduces it,
and what an attacker could do with it.

## What's in scope

- The Linea desktop app (macOS, Windows) and the web build
- `linea-bridge` (the local MCP server on 127.0.0.1:5179)
- Opening untrusted DXF and DWG files
- The licence service at linea.getcrewbrew.com
- Official installers on the GitHub Releases page

## How Linea protects you

- **Your drawings stay on your computer.** Opening, editing and DWG conversion run locally.
  The only network call the desktop app makes is the free-licence check.
- **Strict desktop sandbox.** The app's web view runs under a Content Security Policy that
  only allows Linea's own code, and exposes just three native commands (licence status,
  licence activation, open the website).
- **Local bridge is local-only.** It listens on 127.0.0.1, rejects requests from other
  websites (Origin check, custom header, Host check against DNS rebinding) and caps request size.
- **Untrusted files.** DWG files are parsed by LibreDWG compiled to WebAssembly, so a bad
  file can at worst crash the converter, not reach your system.
- **Verify downloads.** Every release lists SHA-256 checksums (`SHA256SUMS.txt`). On macOS:
  `shasum -a 256 Linea-mac-arm64.dmg`; on Windows: `Get-FileHash Linea-windows-setup.exe`.

## Supported versions

Only the latest release gets security fixes.
