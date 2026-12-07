// PDF plot areas (display / extents / window) and blank-page guards: run with `node test/plot.test.mjs`
import { build } from "esbuild";
const out = await build({ stdin: { contents: 'export * from "./src/model"; export * from "./src/dxf"; export * from "./src/dxf2000"; export * from "./src/commands"; export * from "./src/pdf";', resolveDir: ".", loader: "ts" }, bundle: true, format: "esm", write: false, platform: "node" });
const m = await import("data:text/javascript;base64," + Buffer.from(out.outputFiles[0].text).toString("base64"));
let fails = 0; const ok = (c, msg) => { if (!c) { fails++; console.log("FAIL", msg); } else console.log("ok  ", msg); };
const throws = (f, re) => { try { f(); return false; } catch (e) { return re.test(e.message); } };
const fresh = () => { const d = new m.Drawing(); return { d, c: { dwg: d, last: { x: 0, y: 0 }, selection: new Set() } }; };
const run = (c, s) => { const r = m.runScript(c, s); if (!r.ok) console.log("   ", JSON.stringify(r.results.filter((x) => !x.ok))); return r; };
const strokes = (pdf) => (pdf.match(/ S$/gm) ?? []).length;

// 1. Arguments
{ const o = m.parsePlotArgs(["window", "10,20", "0,5", "A4", "1:50"]);
  ok(o.area === "window" && o.window.x0 === 0 && o.window.y0 === 5 && o.window.x1 === 10 && o.window.y1 === 20 && o.paper === "A4" && o.scale === 50, "plot window X,Y X,Y (corners in any order) with paper and scale");
  ok(m.parsePlotArgs(["display"]).area === "display" && m.parsePlotArgs(["EXTENTS", "Title"]).area === "extents" && m.parsePlotArgs(["EXTENTS", "Title"]).title === "Title", "plot display / extents");
  ok(throws(() => m.parsePlotArgs(["window", "1,2"]), /two corners/), "plot window needs two corners");
}
// 2. A survey point far away no longer shrinks the drawing to a dot: plot the window you want
{ const { d, c } = fresh();
  run(c, "rect 0,0 100 60\ncircle 50,30 20\nline 5000,9000 5001,9001"); // the house, and a far-off control point
  const ext = m.plotPDF(d, { paper: "A3" }), win = m.plotPDF(d, { paper: "A3", area: "window", window: { x0: -5, y0: -5, x1: 105, y1: 65 } });
  ok(ext.info.startsWith("extents"), "default area is extents: " + ext.info);
  const k = (info) => { const [, a, b] = info.match(/([\d.]+):([\d.]+)/); return b / a; }; // drawing units per paper unit
  ok(k(win.info) * 20 < k(ext.info), `window plots far larger than extents (${win.info} vs ${ext.info})`);
  ok(strokes(win.pdf) === strokes(ext.pdf) - 1, "objects outside the window are left out");
  ok(/re W n/.test(win.pdf), "window is clipped so nothing spills past it");
  ok(throws(() => m.plotPDF(d, { area: "display" }), /only the Linea app/), "display without a screen says to use extents or window");
  ok(throws(() => m.plotPDF(d, { area: "window", window: { x0: 2000, y0: 2000, x1: 2100, y1: 2100 } }), /nothing in that area/), "an empty window is an error, not a blank page");
  ok(m.runLine(c, "plot window 0,0 100,60").ok === false, "plot command without the app reports it instead of crashing");
}
// 3. Blank-page guards
{ const { d, c } = fresh(); ok(throws(() => m.plotPDF(d, {}), /drawing is empty/), "empty drawing: says so");
  run(c, "layer HIDE 1 noplot\nline 0,0 10,10"); ok(throws(() => m.plotPDF(d, {}), /1 objects are on layers that are off or set to No plot/), "everything on no-plot layers: says which setting");
}
// 4. LibreDWG sometimes marks every layer "no plot" (R2000 DWGs): those drawings must still print
{ const { d, c } = fresh(); run(c, "layer WALLS 1\nrect 0,0 100 60\nlayer DOORS 3\ncircle 10,10 5");
  const noPlot = (t, only) => t.replace(/(AcDbLayerTableRecord\n *2\n)([^\n]+)\n/g, (all, a, name) => (!only || name === only ? `${a}${name}\n290\n0\n` : all));
  const all0 = noPlot(m.writeDXF2000(d)); ok((all0.match(/\n290\n0\n/g) ?? []).length >= 3, "test file marks every layer no plot, like LibreDWG output");
  const b = new m.Drawing(); m.readDXF(all0, b); ok(b.layer("WALLS").plot !== false && b.layer("DOORS").plot !== false, "all-no-plot layer table is ignored on read");
  ok(strokes(m.plotPDF(b, {}).pdf) >= 2 + 2, "and the PDF has the drawing on it");
  const one = noPlot(m.writeDXF2000(d), "DOORS"); const e = new m.Drawing(); m.readDXF(one, e);
  ok(e.layer("DOORS").plot === false && e.layer("WALLS").plot !== false, "a single no-plot layer is still respected");
}
// 5. Layout sheets whose plot is scaled or plots a window (seen on a real survey DWG): the sheet must sit over its contents
{ const { d, c } = fresh(); run(c, "layout new Sheet A3\nrect -500,-160 100 70\nmodel");
  const L = d.layout("Sheet"); L.pu = 4; L.w = 105; L.h = 74.25; L.ox = -502; L.oy = -162; // 1 paper unit = 4 mm
  const t = m.writeDXF2000(d), b = new m.Drawing(); m.readDXF(t, b); const B = b.layout("Sheet");
  ok(Math.abs(B.pu - 4) < 1e-9 && Math.abs(B.w - 105) < 1e-6 && Math.abs(B.ox + 502) < 1e-6, `scaled sheet survives a save (pu ${B.pu}, w ${B.w}, ox ${B.ox})`);
  // Same sheet as AutoCAD writes it: plot type Window (74=4), centred (flag 4), 1 mm = 0.25 units, origin offsets that don't apply
  const win = t.replace(/(\n *2\nnone_device\n[\s\S]*?\n 46\n)[^\n]+\n 47\n[^\n]+\n 48\n0\n 49\n0\n140\n0\n141\n0\n142\n[^\n]+\n143\n1\n 70\n0\n( 72\n1\n 73\n0\n) 74\n5\n(?![\s\S]*none_device)/,
    "$1-3\n 47\n-3\n 48\n-502\n 49\n-87.75\n140\n-397\n141\n-162\n142\n1\n143\n0.25\n 70\n4\n$2 74\n4\n");
  ok(win !== t, "test file rewritten as a centred window plot");
  const e = new m.Drawing(); m.readDXF(win, e); const E = e.layout("Sheet");
  ok(Math.abs(E.pu - 4) < 1e-9 && Math.abs(E.ox + 502) < 1e-6 && Math.abs(E.oy + 162) < 1e-6, `window plot puts the sheet over the window (pu ${E.pu}, origin ${E.ox},${E.oy})`);
  const pdf = m.plotLayout(e, E).pdf; ok(/\n0 0 0 RG|RG/.test(pdf) && / S$/m.test(pdf), "and the sheet PDF has the drawing on it");
}
console.log(fails ? `${fails} failed` : "all passed"); process.exit(fails ? 1 : 0);
