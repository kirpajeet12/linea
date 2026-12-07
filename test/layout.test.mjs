// Linetypes, lineweights, layouts and viewports: run with `node test/layout.test.mjs`
import { build } from "esbuild";
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os"; import { join } from "node:path";
import { spawnSync } from "node:child_process";
const out = await build({ stdin: { contents: 'export * from "./src/model"; export * from "./src/dxf"; export * from "./src/dxf2000"; export * from "./src/commands"; export * from "./src/layout"; export * from "./src/linetype"; export * from "./src/pdf"; export { SAMPLE } from "./src/sample";', resolveDir: ".", loader: "ts" }, bundle: true, format: "esm", write: false, platform: "node" });
const m = await import("data:text/javascript;base64," + Buffer.from(out.outputFiles[0].text).toString("base64"));
let fails = 0; const ok = (c, msg) => { if (!c) { fails++; console.log("FAIL", msg); } else console.log("ok  ", msg); };
const near = (a, b, t = 1e-6) => Math.abs(a - b) < t;
const fresh = () => { const d = new m.Drawing(); return { d, c: { dwg: d, last: { x: 0, y: 0 }, selection: new Set() } }; };
const run = (c, s) => { const r = m.runScript(c, s); if (!r.ok) console.log("   ", JSON.stringify(r.results.filter((x) => !x.ok))); return r; };

// 1. Dash patterns
{ const da = m.dashArray([12.7, -6.35], 1); ok(da.a.join() === "12.7,6.35" && da.off === 0, "DASHED -> dash, gap");
  const c = m.dashArray([31.75, -6.35, 6.35, -6.35], 2); ok(c.a.join() === "63.5,12.7,12.7,12.7", "CENTER scaled x2");
  const g = m.dashArray([-2, 5], 1); ok(g.a.join() === "5,2" && g.off === 5, `starts with a gap: offset into the dash (${g.a} @${g.off})`);
  const dot = m.dashArray([0, -6.35], 1, 0); ok(dot.a.join() === "0,6.35", "DOT is a zero dash (round caps draw it)");
  const odd = m.dashArray([10, -2, 3], 1); ok(odd.a.join() === "13,2" && odd.off === 3, `pattern ending on a dash folds into the first (${odd.a} @${odd.off})`);
  ok(m.dashArray([5], 1) === null && m.dashArray(undefined, 1) === null, "no gaps = solid");
  ok(m.standardLinetype("hidden", "mm").pat.join() === "6.35,-3.175" && m.standardLinetype("HIDDEN", "in").pat.join() === "0.25,-0.125", "metric drawings get acadiso sizes, imperial get acad");
}
// 2. Commands: current linetype/lineweight, chprop, layer settings, LTSCALE
{ const { d, c } = fresh();
  run(c, "linetype DASHED\nlineweight 0.5\nline 0,0 100,0\nlinetype bylayer\nlineweight bylayer\ncircle 0,0 10");
  ok(d.entities[0].lt === "DASHED" && d.entities[0].lw === 0.5, "new objects take the current linetype and lineweight");
  ok(d.entities[1].lt === undefined && d.entities[1].lw === undefined, "ByLayer again after linetype/lineweight bylayer");
  ok(d.linetypes.some((l) => l.name === "DASHED"), "standard linetype loaded on first use");
  run(c, "select all\ncopy 0,50"); ok(d.entities.filter((e) => e.lt === "DASHED").length === 2 && d.entities.filter((e) => e.lt === undefined).length === 2, "copies keep their own linetype (not the current one)");
  run(c, "select all\nchprop lineweight 0.33\nchprop linetype CENTER\nchprop color 3");
  ok(d.entities.every((e) => e.lw === 0.35 && e.lt === "CENTER" && e.color === 3), "chprop sets lineweight (snapped to 0.35), linetype, colour");
  run(c, "chprop linetype bylayer\nchprop color bylayer"); ok(d.entities.every((e) => e.lt === undefined && e.color === undefined), "chprop back to ByLayer");
  run(c, "layer HIDDEN 5 lt=HIDDEN lw=0.7 noplot\nltscale 10");
  const L = d.layer("HIDDEN"); ok(L.lt === "HIDDEN" && L.lw === 0.7 && L.plot === false && d.current === "HIDDEN", "layer lt= lw= noplot");
  ok(d.ltscale === 10, "ltscale");
  ok(!m.runLine(c, "linetype ZIGZAG_NOPE").ok, "unknown linetype is an error");
  run(c, "line 0,0 100,0\nline 50,-10 50,10\nchprop linetype DASHED"); // selection is still all
}
// 3. Trimmed pieces keep linetype and lineweight
{ const { d, c } = fresh();
  run(c, "linetype HIDDEN\nlineweight 0.7\nline 0,0 100,0\nlinetype bylayer\nlineweight bylayer\nline 50,-10 50,10\ntrim 80,0");
  const piece = d.entities.find((e) => e.type === "line" && e.a.y === 0 && e.b.y === 0);
  ok(piece && piece.lt === "HIDDEN" && piece.lw === 0.7 && near(piece.b.x, 50), "trim keeps linetype and lineweight");
}
// 4. DXF R12 keeps linetypes (LTYPE table, entity and layer linetypes, LTSCALE)
{ const { d, c } = fresh();
  run(c, "layer AXES 1 lt=CENTER\nline 0,0 100,0\nlayer 0\nlinetype PHANTOM\ncircle 0,0 20\nltscale 4");
  const t = m.writeDXF(d); ok(/\nLTYPE\n\s*2\nCENTER\n/.test(t) && /\nLTYPE\n\s*2\nPHANTOM\n/.test(t), "R12 LTYPE table lists the linetypes used");
  ok(!/\n370\n/.test(t), "R12 has no lineweight codes");
  const b = new m.Drawing(); m.readDXF(t, b);
  ok(b.layer("AXES").lt === "CENTER" && b.entities.find((e) => e.type === "circle").lt === "PHANTOM" && b.ltscale === 4, "R12 round trip: layer + object linetype, LTSCALE");
  ok(b.linetype("CENTER").pat.join() === m.standardLinetype("CENTER", "mm").pat.join(), "pattern read back from the LTYPE table");
}
// 5. Layouts: new layout, viewport at a standard scale, title block, separate spaces, undo
{ const { d, c } = fresh(); run(c, m.SAMPLE); const modelCount = d.entities.length;
  const r = run(c, 'layout new "A-101 Plan" A3'); ok(r.ok && d.space === "A-101 Plan", "layout new switches to the sheet");
  const vp = d.entities.find((e) => e.type === "vport");
  ok(vp && m.scaleLabel(vp.k, d.units) === "1:50", `viewport fitted at a standard scale (${vp && m.scaleLabel(vp.k, d.units)})`);
  ok(d.entities.some((e) => e.layer === "TITLE" && e.type === "text" && e.text === "1:50"), "title block shows the viewport scale");
  ok(d.modelEntities().length === modelCount && !d.modelEntities().some((e) => e.type === "vport"), "model space untouched by the layout");
  run(c, "line 10,10 100,10"); ok(d.entities.length > d.modelEntities().length - 100 && d.modelEntities().length === modelCount, "drawing in a layout goes on the sheet");
  run(c, "select none\nvpscale 1:100"); ok(m.scaleLabel(d.entities.find((e) => e.type === "vport").k, d.units) === "1:100", "vpscale with one viewport on the sheet");
  ok(d.entities.some((e) => e.layer === "TITLE" && e.text === "1:100"), "title block follows the new scale");
  run(c, "vplock on"); ok(!m.runLine(c, "vpscale 1:20").ok, "locked viewport refuses a new scale");
  run(c, "mview 20,40 120,140 1:20 center 3000,2000"); const v2 = d.entities.filter((e) => e.type === "vport")[1];
  ok(v2 && near(v2.w, 100) && near(v2.k, 0.05) && v2.view.x === 3000, "mview with corners, scale and centre");
  run(c, 'titleblock "Smith House" "Ground floor" A-101 KG');
  ok(d.entities.some((e) => e.text === "Smith House") && d.entities.some((e) => e.text === "Ground floor") && d.entities.some((e) => e.text === "Drawn by KG"), "titleblock fields");
  run(c, "model"); ok(d.space === "Model" && d.entities.length === modelCount, "back to model");
  run(c, "layout new Details A4 portrait"); ok(d.layouts.length === 2 && d.layout().h > d.layout().w, "second layout, portrait");
  run(c, "layout rename Details D-201"); ok(d.layouts[1].name === "D-201", "rename");
  ok(!m.runLine(c, "layout rename D-201 Model").ok, "can't call a layout Model");
  d.undo(); ok(d.layouts[1].name === "Details", "undo brings the old name back");
  run(c, "layout delete Details"); ok(d.layouts.length === 1 && d.space === "Model", "delete layout");
  d.undo(); ok(d.layouts.length === 2, "undo brings the layout back");
}
// 6. DXF 2000 round trip keeps everything
{ const { d, c } = fresh(); run(c, m.SAMPLE);
  run(c, "select all\nchprop lineweight 0.5\nlayer WALLS lt=HIDDEN lw=0.7\nltscale 2\nrect 0,0 100 100\nhatch ANSI31 2 0 50,50");
  run(c, "layout new Plan A3\nhatch SOLID 20,20 40,20 40,40\ndim 20,60 120,60 10 3\nlayout new Notes A4 portrait\nlayer TB 2 lt=DASHED\nline 10,10 100,100\nmodel");
  const before = { model: d.modelEntities().length, plan: d.spaceEntities("Plan").length, notes: d.spaceEntities("Notes").length };
  const t = m.writeDXF2000(d); const b = new m.Drawing(); const rep = m.readDXF(t, b);
  ok(rep.version === "AC1015" && rep.layouts === 2, `DXF 2000 with ${rep.layouts} layouts`);
  ok(b.modelEntities().length === before.model, `model objects kept (${b.modelEntities().length}/${before.model})`);
  ok(b.spaceEntities("Plan").length === before.plan && b.spaceEntities("Notes").length === before.notes, `layout objects kept (${b.spaceEntities("Plan").length}/${before.plan}, ${b.spaceEntities("Notes").length}/${before.notes})`);
  ok(b.spaceEntities("Plan").some((e) => e.type === "hatch" && e.pattern === "SOLID") && b.spaceEntities("Plan").some((e) => e.type === "dim"), "hatches and dims rebuilt in paper space too");
  ok(b.modelEntities().filter((e) => e.type === "hatch").length === 1, "model hatch not mixed up with the layout one");
  const v0 = d.spaceEntities("Plan").find((e) => e.type === "vport"), v1 = b.spaceEntities("Plan").find((e) => e.type === "vport");
  ok(v1 && near(v1.k, v0.k) && near(v1.w, v0.w) && near(v1.view.x, v0.view.x) && near(v1.c.y, v0.c.y), "viewport size, centre, view and scale kept");
  ok(b.layout("Notes").paper === "A4" && b.layout("Notes").h === 297, "sheet size kept");
  ok(b.layer("WALLS").lt === "HIDDEN" && b.layer("WALLS").lw === 0.7 && b.ltscale === 2, "layer linetype, lineweight, LTSCALE kept");
  ok(b.modelEntities().filter((e) => e.lw === 0.5).length >= before.model - 3, "object lineweights kept");
  ok(b.layer("TB").lt === "DASHED", "layer made inside a layout kept");
  const dir = mkdtempSync(join(tmpdir(), "linea-")); writeFileSync(join(dir, "o.dxf"), t);
  const py = spawnSync("python3", ["-c", `import ezdxf,sys\nd=ezdxf.readfile(sys.argv[1]);a=d.audit();print(len(a.errors),len(a.fixes),",".join(d.layout_names_in_taborder()))`, join(dir, "o.dxf")], { encoding: "utf8" });
  if (py.status === 0) ok(py.stdout.trim() === "0 0 Model,Plan,Notes", `ezdxf reads it strictly and audits clean (${py.stdout.trim()})`);
  else console.log("skip ezdxf audit (pip install ezdxf to run it)");
}
// 7. Reading another program's DXF 2000 layouts (ezdxf fixture)
{ const b = new m.Drawing(); const rep = m.readDXF(readFileSync("test/fixtures/ezdxf-layouts.dxf", "utf8"), b);
  ok(rep.layouts === 2 && b.layouts.map((l) => l.name).join() === "A-101 Plan,Details", `layouts in tab order, empty Layout1 skipped (${b.layouts.map((l) => l.name)})`);
  const A = b.layout("A-101 Plan"), D = b.layout("Details");
  ok(A.paper === "A3" && A.w === 420 && near(A.ox, -10) && near(A.oy, -10), `A3 sheet, origin at the printable corner (${A.ox},${A.oy})`);
  ok(D.paper === "A4" && D.w === 210 && D.h === 297, "A4 portrait sheet");
  const vs = b.spaceEntities("Details").filter((e) => e.type === "vport").map((v) => m.scaleLabel(v.k, b.units)).sort();
  ok(vs.join() === "1:100,1:20", `viewport scales (${vs})`);
  ok(b.ltscale === 2 && b.layer("WALLS").lt === "DASHED" && b.layer("WALLS").lw === 0.5 && b.layer("NOPLOT").plot === false, "LTSCALE, layer linetype/lineweight/no-plot");
  const ln = b.modelEntities().find((e) => e.type === "line"); ok(ln.lt === "CENTER" && ln.lw === 0.18, "object linetype and lineweight");
  ok(b.spaceEntities("A-101 Plan").some((e) => e.type === "line" && e.lw === 0.7) && b.spaceEntities("A-101 Plan").some((e) => e.type === "text"), "paper-space objects");
}
// 8. PDF: a layout plots its sheet 1:1, viewports clipped, dashes and lineweights in points
{ const { d, c } = fresh(); run(c, m.SAMPLE + "\nselect all\nchprop linetype DASHED\nchprop lineweight 0.5\nltscale 0.5\nlayout new Plan A3");
  const { pdf, info } = m.plotLayout(d, d.layout("Plan"));
  ok(pdf.startsWith("%PDF") && /MediaBox \[0 0 1190\.55\d* 841\.89\d*\]/.test(pdf), `A3 landscape page (${info})`);
  ok(/ re W n/.test(pdf), "viewport clipped");
  ok(/\[18 9\] 0 d/.test(pdf), "DASHED at paper size x LTSCALE 0.5 (6.35 mm dash = 18 pt)");
  ok(/ 1\.417 w /.test(pdf), "0.5 mm lineweight = 1.417 pt");
  ok(!/\[[\d. ]+\] 0 d/.test(m.plotPDF(d, { paper: "A3", scale: 100 }).pdf), "model plot at 1:100 with LTSCALE 0.5: dashes too fine, plotted solid (as AutoCAD does)");
  d.ltscale = 50; ok(/\[18 9\] 0 d/.test(m.plotPDF(d, { paper: "A3", scale: 100 }).pdf), "model plot at 1:100 with LTSCALE 50: same 6.35 mm dashes on paper");
  run(c, "layer HIDDEN 3 noplot\nline 0,0 50,50"); const p2 = m.plotLayout(d, d.layout("Plan")).pdf; ok(!p2.includes("0.235 0.863 0.388 RG"), "no-plot layer left off the PDF");
}
// 9. Undo snapshots carry the layouts
{ const { d, c } = fresh(); run(c, "line 0,0 10,0\nlayout new S1\nline 0,0 5,5"); const snap = d.snapshot();
  const e = new m.Drawing(); e.restore(snap);
  ok(e.space === "S1" && e.layouts.length === 1 && e.entities.length === d.entities.length && e.modelEntities().length === 1, "snapshot/restore keeps spaces");
  e.setSpace("Model"); ok(e.entities.length === 1 && e.spaceEntities("S1").length === d.entities.length, "switching after restore");
  const old = new m.Drawing(); old.restore(JSON.stringify({ e: [], l: [{ name: "0", color: 7, visible: true, locked: false }], c: "0", n: 1 }));
  ok(old.space === "Model" && old.layouts.length === 0 && old.ltscale === 1, "autosaves from older versions still load");
}
// 8. Blocks survive the DXF 2000 save (model space and a layout), attributes included
{ const { d, c } = fresh();
  run(c, "layer 0\nrect 0,0 100 50\ncircle 50,25 10\nattdef ROOM 10,60 5 \"Room name\" \"OFFICE\"\nselect all\nblock BOX 0,0");
  run(c, "select none\nlayer FURN 5\ninsert BOX 200,0 2 90 ROOM=KITCHEN\nline 0,0 10,10\nselect last\nblock TICK 0,0\nselect none\nlayer 0\ninsert TICK 500,500");
  run(c, "layout new Sheet A3\ninsert BOX 20,20 0.1 0 ROOM=TITLE\nmodel");
  const t = m.writeDXF2000(d); const b = new m.Drawing(); const rep = m.readDXF(t, b);
  const mi = b.modelEntities().filter((e) => e.type === "insert"), pi = b.spaceEntities("Sheet").filter((e) => e.type === "insert");
  ok(b.blocks.BOX && b.blocks.TICK && b.blocks.BOX.ents.some((e) => e.type === "text" && e.att?.tag === "ROOM"), `block definitions kept (${Object.keys(b.blocks).join(",")})`);
  ok(mi.length === 4 && pi.length === 1, `inserts kept in model (${mi.length}) and layout (${pi.length})`);
  ok(mi.some((e) => e.attribs[0]?.value === "KITCHEN" && e.sx === 2 && e.rot === 90) && pi[0]?.attribs[0]?.value === "TITLE", "attribute values, scale, rotation kept");
  const dir = mkdtempSync(join(tmpdir(), "linea-")); writeFileSync(join(dir, "b.dxf"), t);
  const py = spawnSync("python3", ["-c", `import ezdxf,sys\nd=ezdxf.readfile(sys.argv[1]);a=d.audit();ins=d.modelspace().query("INSERT");print(len(a.errors),len(a.fixes),len(ins),sum(len(i.attribs) for i in ins))`, join(dir, "b.dxf")], { encoding: "utf8" });
  if (py.status === 0) ok(py.stdout.trim() === "0 0 4 2", `ezdxf audits blocks clean (${py.stdout.trim()})`);
  else console.log("skip ezdxf audit (pip install ezdxf to run it)");
}
console.log(fails ? `${fails} failed` : "all passed"); process.exit(fails ? 1 : 0);
