<p align="center"><img src="logo.png" width="128" alt="Linea logo"></p>

# Linea

Free 2D CAD that Claude can draw in. Runs in any browser and on Mac and Windows, opens DXF and DWG, saves DXF, PDF and SVG, runs AutoLISP.

**Website:** https://linea.getcrewbrew.com · **Download:** [latest release](https://github.com/kirpajeet12/linea/releases/latest) (Mac Apple chip `*_aarch64.dmg`, Mac Intel `*_x64.dmg`, Windows `*_x64-setup.exe` or `.msi`) · **Contribute:** [CONTRIBUTING.md](CONTRIBUTING.md), [AGENTS.md](AGENTS.md), [good first issues](https://github.com/kirpajeet12/linea/labels/good%20first%20issue)

**First launch.** Mac: right-click Linea in Applications, choose **Open**, then **Open** again (if macOS says it "is damaged", run `xattr -cr /Applications/Linea.app`). Windows: on "Windows protected your PC" click **More info**, then **Run anyway**.

## Run it

```bash
npm install
npm run build        # builds dist/ (app + linea-bridge.mjs + single-file linea-standalone.html)
npm test             # DXF round-trip and command tests (add .dxf paths to test real files)
```

Open `dist/index.html` (or `dist/linea-standalone.html`) in a browser, no server needed.

## Let Claude (or a local AI model) draw live

Step-by-step guide for every app: **[linea.getcrewbrew.com/connect.html](https://linea.getcrewbrew.com/connect.html)**.

- **Claude Desktop:** download [Linea.mcpb](https://linea.getcrewbrew.com/downloads/Linea.mcpb), double-click it and click Install. It runs on Claude Desktop's own Node.js, so nothing else is needed.
- **Claude Code** (from a clone, after `npm run build`):

  ```bash
  claude mcp add --scope user linea -- node /absolute/path/to/linea/dist/linea-bridge.mjs
  ```

- **Cursor, LM Studio, Ollama (through [ollmcp](https://github.com/jonigl/mcp-client-for-ollama)) and other MCP apps:** add this to the app's `mcp.json`. Local models need tool calling (Qwen 2.5/3 7B+, Llama 3.1 8B).

  ```json
  { "mcpServers": { "linea": { "command": "node", "args": ["/absolute/path/to/linea/dist/linea-bridge.mjs"] } } }
  ```

Then ask: "Draw a 200 x 120 mm mounting plate with four 12 mm holes 20 mm in from each corner, and dimension it." The bridge opens Linea at http://127.0.0.1:5179 and the drawing appears as the AI works. The installed desktop app doesn't include the bridge; the connector carries the browser build of Linea.

`npm run build && npm run build:connector` packs `connector/out/Linea.mcpb` and `connector/out/linea-claude-connector.zip` from `dist/` and `connector/` (manifest, icon, README).

Tools Claude gets: `linea_draw`, `linea_get_drawing`, `linea_open_dxf`, `linea_open_dwg`, `linea_save_dxf`, `linea_save_pdf`, `linea_save_svg`, `linea_clear`, `linea_run_lisp`, `linea_command_reference`.

The bridge only listens on 127.0.0.1, refuses requests from other websites, and needs a custom header on its API.

## Works with DXF Drafter

DXF files from the DXF Drafter plugin (ezdxf, R2018) open directly, including blocks, dimensions, MTEXT, hatches, LWPOLYLINE arcs (bulges), ellipses and splines. Its 3D shapes (MESH, polyface and polygon meshes, 3D lines and faces) show in a shaded view: use TOP, FRONT, RIGHT and 3D in the status bar. ACIS 3D solids (`as: "solid"`) are not shown yet. Blocks stay blocks: inserts, nested blocks, mirrored and arrayed (MINSERT) inserts and attributes are kept on open and written back on save, so a DWG or DXF round-trips through Linea without its doors and symbols turning into loose lines. Linea saves R12 ASCII DXF, which AutoCAD, BricsCAD, DraftSight, LibreCAD and ezdxf all read; meshes are saved as R12 polyface meshes.

DXF Drafter's `open_in_linea` tool sends its drawing straight to Linea: to the open Linea tab through the bridge (`POST /api/open` on 127.0.0.1:5179, header `x-linea: 1`, body `{"name", "dxf"}` or `{"name", "dwg_b64"}`), or else it launches the desktop app with the file. `test/fixtures/` holds real DXF Drafter output (a floor plan and every 3D shape) that `npm test` checks.

## DWG files

Open a `.dwg` (R14 to 2018+) with Open… or drag and drop. Linea converts it to DXF inside your browser with [LibreDWG](https://www.gnu.org/software/libredwg/) compiled to WebAssembly (`@mlightcad/libredwg-web`, GPL-3.0). The ~8 MB reader loads from jsDelivr the first time. Nothing is uploaded. Saving writes DXF.

## Printing

Print PDF makes a vector PDF on A4 to A0, Letter, Tabloid, ANSI C or D, at a true scale (1:50, 1:100…) or fit to paper, with a title block. White lines print black. Command: `plot A3 1:100 landscape "Ground floor"`.

### Layouts (paper space)

![A layout tab with a viewport at 1:50, centre and dashed linetypes, lineweights and a title block](docs/images/layouts.png)

Click **+** next to the **Model** tab under the drawing to make a sheet: an A3 page with a border, a title block and a viewport showing the model at the largest standard scale that fits (1:50, 1:100…). Each layout is its own tab; double-click to rename, × to delete (Undo brings it back). On a layout you draw the sheet itself at paper size in mm: notes, a logo, extra borders. **Print PDF** on a layout plots that sheet at 1:1, every viewport clipped to its frame at its own scale.

```
layout new "A-101 Plan" A1             new sheet (A4…A0, Letter, Tabloid, ANSI-C/D, ARCH-D/E1; add portrait)
mview 20,40 200,160 1:20 center 3000,2000   another viewport: two corners on the sheet, scale, model point in the middle
vpscale 1:100     vplock on     vpcenter 6000,4000   change the selected (or only) viewport
titleblock "Smith House" "Ground floor" A-101 "KG"  fill in the title block (scale and date fill themselves)
layout paper A2 portrait     layout rename A-101 A-102     layout delete Details     model
```

Viewport frames go on a VIEWPORTS layer that shows on screen but does not print. Layers can be set not to print (`layer NAME noplot`, or the Plot button in the Layers tab; DEFPOINTS never prints).

### Linetypes and lineweights

Dashed, hidden, centre, phantom, dot, dash-dot, border and divide lines (each also in half and double size), and AutoCAD's lineweights from 0.05 to 2.11 mm. Set them per layer in the Layers tab, per object in Properties, or for new objects at the top of the Layers tab. LWT in the status bar shows or hides line thickness on screen.

```
layer CENTRE 1 lt=CENTER lw=0.18     layer with a linetype and lineweight
linetype HIDDEN     lineweight 0.5     current settings for what you draw next (bylayer to go back)
select all          chprop linetype DASHED     chprop lineweight 0.35     chprop color bylayer
ltscale 50          global linetype scale (LTSCALE)
```

Linetypes follow AutoCAD: metric drawings use the acadiso sizes (dashes of 12.7 mm × LTSCALE), imperial ones the acad sizes. In model space LTSCALE works in drawing units, so a 1:50 drawing in mm wants `ltscale 50`; inside layout viewports the dashes keep their paper size whatever the viewport scale (AutoCAD's PSLTSCALE 1). When dashes would be too small to see, the line draws solid, as in AutoCAD.

**Saving.** Save DXF writes DXF 2000 (AC1015): model space, every layout and viewport, linetypes, lineweights and LTSCALE survive and open in AutoCAD, BricsCAD, DraftSight, LibreCAD and ezdxf. Type `save r12` for very old programs (model space and linetypes only). Opening a DXF or DWG brings its layouts in as tabs, with sheet sizes, viewports and scales (`src/layout.ts`, `src/linetype.ts`, `src/dxf2000.ts`).

## Desktop app (Mac and Windows)

The desktop app wraps the same build with [Tauri 2](https://tauri.app) (`src-tauri/`). It bundles the DWG reader so DWG opening works offline, and opens .dxf and .dwg files from a double-click, Open With, or `open -a Linea file.dxf`.

- Build installers on GitHub: Actions tab → "Desktop app" → Run workflow. The .dmg (Apple Silicon and Intel) and .msi/.exe appear as run artifacts. Pushing a tag like `v0.2.0` also attaches them to a draft release.
- Build locally: install Rust, then `npm install && npm run tauri build`.
- Free licence (official installers only; builds from source skip it): Linea opens straight away; a small card asks for a free key from the Linea website (`/api/license/activate`), and a key is required only after 14 days. The signed token is then checked offline (Ed25519; `src-tauri/src/license.rs`). Release builds can set `LINEA_LICENSE_PUBKEY` and `LINEA_LICENSE_URL`. Linea is GPL, so this is registration and user counting, not copy protection. The web version has no check.
- The installers are unsigned for now, so macOS asks you to right-click → Open the first time, and Windows SmartScreen asks you to confirm. Code signing needs an Apple Developer account ($99/yr) and a Windows code-signing certificate.

## Using Linea

| Key | Tool |
|---|---|
| L / P / R / C / A / T / D | Line, Polyline, Rectangle, Circle, Arc (3 pt), Text, Dimension |
| M, Shift+C, Shift+M | Move, Copy, Measure |
| TR, EX, O, F, H (typed) | Trim, Extend, Offset (type the distance), Fillet (type the radius), Hatch (type a pattern or scale) |
| X | Explode the selection (polylines to lines, hatches to outlines, blocks to their pieces) |
| B, I (typed) | Blocks tab: make a block from the selection (click its base point), insert a block, block library |
| Esc / Enter / right-click | Cancel / finish |
| F3 / F7 / F8, hold Shift | Snap / Grid / Ortho, temporary ortho |
| Wheel, middle-drag, Space+drag, Home | Zoom, pan, zoom to fit |
| Ctrl+Z / Ctrl+Y / Ctrl+S / Ctrl+O | Undo / Redo / Save DXF / Open |

While a tool is active, type a point into the command bar: `100,50` absolute, `@100,0` relative, `@250<45` polar, or just `500` for a distance along the cursor direction. Type `help` for every command.

## AutoLISP

Linea runs AutoLISP. Load your `.lsp` files from the **LISP** tab (or type `appload`), then type a command's name, just like in AutoCAD. You can also type `(expressions)` at the command line, `!name` to see a variable, or paste code into the LISP tab and press Run. Loaded files are remembered and loaded again next time.

![LISP tab with example commands](docs/images/lisp-console.png)

What works: `defun`/`c:` commands, `setq`, `lambda`, `mapcar`, `foreach`, `while`, `repeat`, `cond`, lists and dotted pairs, `assoc`/`subst`, integer vs real math, strings (`strcat`, `substr`, `rtos`, `angtos`, `wcmatch`, `vl-string-*`), `vl-sort`, `vl-catch-all-apply`, `*error*` handlers; `(command ...)` for LINE, PLINE, CIRCLE, ARC, RECTANG, TEXT, MTEXT, POLYGON, -LAYER, ERASE, MOVE, COPY, ROTATE, SCALE, MIRROR, OFFSET, FILLET, TRIM, EXTEND, -HATCH, DIMLINEAR, ZOOM, UNDO (plus every Linea command); `entmake`, `entget`, `entmod`, `entdel`, `entlast`, `entnext`, `entsel`; `ssget` with `"X"`, window, crossing, fence and filter lists (including `-4` logic); `getpoint`, `getcorner`, `getdist`, `getangle`, `getint`, `getreal`, `getstring`, `getkword` with `initget`; `getvar`/`setvar`, `tblsearch`/`tblnext`; `polar`, `distance`, `angle`, `inters`, `osnap`. A whole program is one Undo step.

Not yet: ActiveX (`vla-`/`vlax-`), DCL dialogs, blocks/attributes, `grread`.

**Sandboxed.** The interpreter is written from scratch in TypeScript (`src/lisp.ts`, `src/lisp-cad.ts`). Programs can't reach the disk, the network or the app: `load` and `open` only see files you loaded (or files the program wrote, kept in memory). Endless loops and runaway recursion stop with an error, and Esc cancels a running program.

Claude can run LISP too, through the bridge's `linea_run_lisp` tool.

## Layout

- `src/model.ts`: drawing model, geometry, hit testing, snaps
- `src/dxf.ts`: DXF reader (R12 to 2018) and R12 writer
- `src/edit.ts`: intersections, trim, extend, offset, fillet, explode, hatch area detection
- `src/hatch.ts`, `src/pdf.ts`, `src/dwg.ts`: hatch patterns and fills, PDF plotting, DWG via LibreDWG
- `src/commands.ts`: the Linea command language (shared by the command bar, the Claude panel and the bridge)
- `src/lisp.ts`, `src/lisp-cad.ts`: sandboxed AutoLISP interpreter and its drawing functions
- `src/app.ts`: canvas renderer, tools, panels, bridge client
- `src/bridge.ts`: zero-dependency MCP stdio server plus local web server

## Contributing

Pull requests are welcome, from people and from AI coding agents. Start with
[CONTRIBUTING.md](CONTRIBUTING.md) and [AGENTS.md](AGENTS.md) (build, test, code map and
rules), then pick a [`good first issue`](https://github.com/kirpajeet12/linea/labels/good%20first%20issue).
CI runs on every pull request, forks included, and needs no secrets.

## License

Linea is free software under the GNU General Public License v3.0 or later (see `LICENSE`). Copyright © 2026 Kirpajeet Singh Gill. GPL keeps Linea compatible with LibreDWG for DWG support. Contributors sign a short [CLA](CLA.md) so Linea can also be offered under other licences later; every version stays available under the GPL.
