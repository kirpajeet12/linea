# AGENTS.md: working on Linea with an AI coding agent

Instructions for AI coding agents (Claude Code, GitHub Copilot, Cursor, Codex, Gemini and others)
and for the humans running them. Read this before changing code. `CLAUDE.md` and
`.github/copilot-instructions.md` point here.

Linea is a free, GPL-3.0-or-later 2D CAD program for the browser and desktop (Tauri 2).
It opens DXF and DWG, saves DXF, plots PDF, runs AutoLISP, and Claude can draw in it
through a local MCP bridge. It is an original program: do not copy Autodesk code, icons,
UI artwork or documentation text.

## Build and test

Node 22. No other services are needed: no database, no API keys, no network at test time.

```bash
npm ci               # installs dependencies
npm run typecheck    # tsc, strict
npm test             # DXF/DWG round trips, commands, AutoLISP, layouts and blocks (plain Node, ~seconds)
npm run build        # writes dist/ (dist/ IS committed: rebuild and commit it with your change)
```

Open `dist/index.html` in a browser to try it (no server needed).

Desktop shell (optional, only for `src-tauri/` changes): install Rust, and on Linux
`libwebkit2gtk-4.1-dev libappindicator3-dev librsvg2-dev patchelf`; then
`npm run build && (cd src-tauri && cargo test --locked)`, or `npm run tauri dev` to run it.
Builds from source never ask for a licence key (see "Licence key" below).

CI (`.github/workflows/ci.yml`) runs exactly these steps on every PR, forks included,
plus a check that `dist/` matches a fresh `npm run build`.

## Code map

| Path | What it is |
|---|---|
| `src/model.ts` | Drawing model: entity types (`Line`, `Circle`, `Arc`, `Poly`, `Text`, `Dim`, `Hatch`, `Insert`...), layers, blocks, layouts, undo checkpoints, bbox, hit testing, snaps. Start here. |
| `src/commands.ts` | The Linea command language (`runLine`, `runScript`, `HELP`). One `case` per command. Shared by the command bar, the Claude panel and the MCP bridge. |
| `src/edit.ts` | Geometry ops: intersections, trim, extend, offset, fillet, explode, hatch boundary detection. |
| `src/dxf.ts` | DXF reader (R12 to 2018) and R12 writer. `src/dxf2000.ts`: DXF 2000 (AC1015) writer, the default save. |
| `src/dwg.ts` | DWG via LibreDWG WebAssembly (`@mlightcad/libredwg-web`), converted to DXF then read by `dxf.ts`. |
| `src/layout.ts`, `src/linetype.ts` | Paper space layouts, viewports, title blocks; linetypes and lineweights. |
| `src/hatch.ts`, `src/pdf.ts` | Hatch patterns and fills; vector PDF plotting. |
| `src/lisp.ts`, `src/lisp-cad.ts`, `src/lisp-examples.ts` | Sandboxed AutoLISP interpreter and its CAD functions (`command`, `entmake`, `ssget`, `get*`). |
| `src/app.ts` | Canvas renderer, interactive tools, panels, keyboard, bridge client. The only file that touches the DOM heavily. |
| `src/bridge.ts` | Zero-dependency MCP stdio server + local web server on 127.0.0.1:5179 (`dist/linea-bridge.mjs`). Security-sensitive. |
| `src/license-ui.ts` | Licence card (desktop official builds only). |
| `app/` | `index.html` and `styles.css` source, copied into `dist/` by `build.mjs`. |
| `src-tauri/` | Desktop shell (Rust). `src/lib.rs` window + file open, `src/license.rs` offline Ed25519 licence check. Security-sensitive. |
| `test/*.test.mjs` | Tests. Each bundles `src/` with esbuild and runs in Node. `test/fixtures/` holds real DXF files and the Python (ezdxf) scripts that made them. |

## How to add things

- **A new command**: add a `case` in `runLine` in `src/commands.ts`, add a line to `HELP`,
  wrap changes in `dwg.checkpoint()` so Undo works, and add a test in `test/dxf.test.mjs`
  that runs the command with `m.runScript(ctx, "...")` and checks the entities.
  If it should be interactive (mouse picks), wire a tool in `src/app.ts` too.
- **A new entity type**: add it to the `Entity` union in `src/model.ts`, then reading
  (`dxf.ts`), writing (`dxf.ts` R12 and `dxf2000.ts`), drawing (`app.ts`), bbox/hit test
  (`model.ts`), transform, PDF (`pdf.ts`) and a round-trip test. TypeScript's exhaustive
  switches will point at most places.
- **DXF/DWG reading or writing**: always add a round-trip test. Put a small real file in
  `test/fixtures/` when you can (no confidential drawings; generated with ezdxf is ideal,
  commit the generator script next to it).
- **AutoLISP functions**: `src/lisp-cad.ts`, tests in `test/lisp.test.mjs`.

## Rules (CI and review enforce these)

1. Small, focused PRs: one feature or fix each. Link the issue (`Closes #123`).
2. `npm run typecheck`, `npm test` pass; `dist/` rebuilt and committed.
3. No new runtime dependencies, network calls, Tauri commands, or file system access
   without saying why in the PR. Never loosen the CSP in `src-tauri/tauri.conf.json`.
4. Never commit secrets, keys, tokens, `.env` files or personal data. Never edit the
   licence public key or licence server URL in `src-tauri/src/license.rs`.
5. Don't touch `.github/workflows/` unless the issue is about CI.
6. Keep the code style: TypeScript strict, compact functions, comments that say *why*.
   User-facing text is plain, friendly English.
7. Units are drawing units; angles in the model are degrees, counter-clockwise, like DXF.
8. Don't reformat files you aren't changing.

## AI-generated contributions

AI-written PRs are welcome on the same terms as any other PR:

- A human opens the PR and is responsible for it. Say which agent helped in the PR template.
- Read the whole diff before opening it. Don't open PRs you can't explain.
- Prove it works: the commands you ran, and for drawing features a screenshot or sample DXF.
- The human author signs the [CLA](CLA.md) once (the CLA Assistant bot asks on the first PR).
- No drive-by mass PRs (bulk renames, reformatting, "fix typos" across many files).

## Licence key

The official installers on GitHub Releases ask for a free registration key from the Linea
website; the build sets `LINEA_OFFICIAL_BUILD=1` (see `.github/workflows/desktop.yml`).
Builds from source, forks and `tauri dev` skip the card entirely. The key server is not in
this repository and contributors never need it. Linea is GPL, so this is user counting
for the official downloads, not copy protection: don't add DRM, and don't remove the check
from the official build path either.

## Where to start

Issues labelled [`good first issue`](https://github.com/kirpajeet12/linea/labels/good%20first%20issue)
are scoped for a single PR and list the files to touch.
