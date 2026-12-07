// Round-trip tests: run with `node test/dxf.test.mjs [file.dxf ...]`
import { build } from "esbuild";
import { readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os"; import { join } from "node:path";
const require_writeFile = (t, f) => writeFileSync(f, t, "latin1");
const out = await build({ stdin: { contents: 'export * from "./src/model"; export * from "./src/dxf"; export * from "./src/commands"; export * from "./src/edit"; export * from "./src/hatch"; export * from "./src/pdf"; export { SAMPLE } from "./src/sample"; export { tidyKey, graceLeft } from "./src/license-ui";', resolveDir: ".", loader: "ts" }, bundle: true, format: "esm", write: false, platform: "node" });
const m = await import("data:text/javascript;base64," + Buffer.from(out.outputFiles[0].text).toString("base64"));
let fails = 0; const ok = (c, msg) => { if (!c) { fails++; console.log("FAIL", msg); } else console.log("ok  ", msg); };

// 1. Commands build the sample
const d = new m.Drawing(); const ctx = { dwg: d, last: { x: 0, y: 0 }, selection: new Set() };
const r = m.runScript(ctx, m.SAMPLE); ok(r.ok, `sample script runs (${d.entities.length} objects)`);
// 2. Write -> read round trip keeps geometry
const txt = m.writeDXF(d); const d2 = new m.Drawing(); const rep = m.readDXF(txt, d2);
ok(d2.layers.length === d.layers.length, `layers survive round trip (${d2.layers.length})`);
const nonDim = d.entities.filter((e) => e.type !== "dim").length;
ok(d2.entities.length >= nonDim, `entities survive (${d2.entities.length} read vs ${nonDim} non-dim written)`);
const b1 = m.bbox(d.entities.filter((e) => e.layer !== "DIMS")), b2 = m.bbox(d2.entities.filter((e) => e.layer !== "DIMS"));
ok(Math.abs(b1.x0 - b2.x0) < 1e-6 && Math.abs(b1.x1 - b2.x1) < 1e-6, "extents match");
// 3. Relative / polar points
const d3 = new m.Drawing(); const c3 = { dwg: d3, last: { x: 0, y: 0 }, selection: new Set() };
m.runScript(c3, "line 0,0 @100,0 @100<90"); const l2 = d3.entities[1];
ok(Math.abs(l2.b.x - 100) < 1e-9 && Math.abs(l2.b.y - 100) < 1e-9, "relative + polar points");
// 4. arc3 orientation
const a = m.arc3({ x: 10, y: 0 }, { x: 0, y: 10 }, { x: -10, y: 0 }); ok(Math.abs(a.start - 0) < 1e-6 && Math.abs(a.end - 180) < 1e-6, "arc3 CCW upper half");
const a2 = m.arc3({ x: 10, y: 0 }, { x: 0, y: -10 }, { x: -10, y: 0 }); ok(Math.abs(a2.start - 180) < 1e-6 && Math.abs(a2.end - 360 % 360) < 1e-6, "arc3 lower half");
// 5. Bulge: a closed LWPOLYLINE with a semicircle
const bul = `0\nSECTION\n2\nENTITIES\n0\nLWPOLYLINE\n8\nX\n90\n2\n70\n1\n10\n0\n20\n0\n42\n1\n10\n10\n20\n0\n0\nENDSEC\n0\nEOF\n`;
const d4 = new m.Drawing(); m.readDXF(bul, d4); const pb = m.bbox(d4.entities);
ok(Math.abs(pb.y0 + 5) < 0.01 && Math.abs(pb.y1) < 0.01, `bulge=1 is a CCW semicircle below the chord (${pb.y0.toFixed(2)}..${pb.y1.toFixed(2)})`);
// 6. Undo
d3.checkpoint(); d3.add({ type: "point", p: { x: 1, y: 1 } }); d3.undo(); ok(d3.entities.length === 2, "undo");
// 8. Editing tools
const near = (p, x, y) => Math.abs(p.x - x) < 1e-6 && Math.abs(p.y - y) < 1e-6;
{ const D = new m.Drawing(); const C = { dwg: D, last: { x: 0, y: 0 }, selection: new Set() };
  m.runScript(C, "line 0,0 100,0\nline 50,-10 50,10\ntrim 80,0");
  const L = D.entities.find((e) => e.type === "line" && e.a.y === 0 && e.b.y === 0); ok(L && near(L.b, 50, 0) && near(L.a, 0, 0), "trim cuts line at crossing");
  m.runScript(C, "line 0,20 30,20\nline 60,0 60,40\nextend 29,20"); const E = D.entities.find((e) => e.type === "line" && e.a.y === 20);
  ok(E && near(E.b, 60, 20), "extend reaches boundary");
  m.runScript(C, "circle 200,0 20\nline 170,0 230,0\ntrim 200,19.9"); const A = D.entities.find((e) => e.type === "arc");
  ok(A && Math.abs(A.start - 180) < 1e-6 && Math.abs(A.end - 0) < 1e-6, `trim circle -> lower arc (${A?.start}..${A?.end})`);
}
{ const D = new m.Drawing(); const C = { dwg: D, last: { x: 0, y: 0 }, selection: new Set() };
  m.runScript(C, "line 0,0 100,0\noffset 10 50,0 50,5"); ok(D.entities.length === 2 && near(D.entities[1].a, 0, 10), "offset line to side");
  m.runScript(C, "rect 0,100 100 50\noffset 5 50,100 50,120"); const o = D.entities[D.entities.length - 1];
  ok(o.type === "poly" && near(o.pts[0], 5, 105) && near(o.pts[2], 95, 145), "offset closed polyline inward");
}
{ const D = new m.Drawing(); const C = { dwg: D, last: { x: 0, y: 0 }, selection: new Set() };
  m.runScript(C, "line 0,0 100,0\nline 0,0 0,100\nfillet 10 50,0 0,50"); const arc = D.entities.find((e) => e.type === "arc");
  ok(arc && near(arc.c, 10, 10) && Math.abs(arc.r - 10) < 1e-9 && Math.abs(arc.start - 180) < 1e-6 && Math.abs(arc.end - 270) < 1e-6, `fillet arc (${arc && JSON.stringify(arc.c)} ${arc?.start}..${arc?.end})`);
  ok(near(D.entities[0].a, 10, 0) && near(D.entities[1].a, 0, 10), "fillet trims both lines to tangents");
}
// 9. Hatch: boundary with hole, DXF round trip, solid fill as SOLIDs
{ const D = new m.Drawing(); const C = { dwg: D, last: { x: 0, y: 0 }, selection: new Set() };
  const r = m.runScript(C, "rect 0,0 100 100\ncircle 50,50 20\nhatch ANSI31 2 0 10,10\nrect 200,0 50 50\nhatch SOLID 250,25 225,50 200,25");
  ok(r.ok, "hatch commands run " + JSON.stringify(r.results.filter((x) => !x.ok)));
  const h = D.entities.find((e) => e.type === "hatch"); ok(h && h.loops.length === 2, "hatch found outer + hole");
  ok(m.patternSegments(h).length > 10, "pattern lines generated");
  const txt = m.writeDXF(D); const D2 = new m.Drawing(); m.readDXF(txt, D2);
  const hs = D2.entities.filter((e) => e.type === "hatch"); ok(hs.length === 2 && hs[0].loops.length === 2 && hs[0].pattern === "ANSI31", `hatches round-trip through R12 (${hs.length})`);
  ok(D2.entities.length === D.entities.length, `no fill debris after reload (${D2.entities.length} vs ${D.entities.length})`);
  ok(/\nSOLID\n/.test(txt), "solid hatch written as SOLID fill");
  const area = m.solidTrapezoids([[{x:0,y:0},{x:10,y:0},{x:10,y:10},{x:0,y:10}],[{x:2,y:2},{x:8,y:2},{x:8,y:8},{x:2,y:8}]]).reduce((s, t) => s + ((t[1].x - t[0].x) + (t[2].x - t[3].x)) / 2 * (t[3].y - t[0].y), 0);
  ok(Math.abs(area - 64) < 1e-9, `solid trapezoids respect holes (area ${area})`);
  require_writeFile(txt, join(tmpdir(), "linea-hatch.dxf"));
  const pdf = m.plotPDF(D, { paper: "A3", scale: "fit", title: "Test" }); ok(pdf.pdf.startsWith("%PDF-1.4") && pdf.pdf.includes("%%EOF"), "PDF written: " + pdf.info);
  require_writeFile(pdf.pdf, join(tmpdir(), "linea-test.pdf"));
  const p100 = m.plotPDF(D, m.parsePlotArgs(["A4", "1:2", "landscape"])); ok(p100.info.includes("1:2") && p100.info.includes("landscape"), "PDF true scale: " + p100.info);
}
// 10. Hatch inside an area made of loose lines (no closed shape)
{ const D = new m.Drawing(); const C = { dwg: D, last: { x: 0, y: 0 }, selection: new Set() };
  m.runScript(C, "line -10,0 110,0\nline 100,-10 100,60\nline 110,50 -10,50\nline 0,60 0,-10\nline 50,0 50,20\nhatch SOLID 75,25");
  const h = D.entities.find((e) => e.type === "hatch"); const b = h && m.bbox([h]);
  ok(b && Math.abs(b.x0) < 1e-6 && Math.abs(b.x1 - 100) < 1e-6 && Math.abs(b.y1 - 50) < 1e-6, `hatch finds region bounded by crossing lines ${b && JSON.stringify(b)}`);
}
// 11. DXF Drafter output (generated by test/fixtures/make_dxf_drafter_fixtures.py)
{ const D = new m.Drawing(); const rp = m.readDXF(readFileSync("test/fixtures/dd-floor-plan.dxf", "utf8"), D);
  const c = {}; m.flatten(D.entities).forEach((e) => c[e.type] = (c[e.type] || 0) + 1);
  ok(rp.imported === 38 && rp.inserts === 4 && c.hatch === 2 && c.arc === 5 && !Object.keys(rp.skipped).length, `DXF Drafter floor plan (doors stay blocks): ${rp.imported} objects, ${rp.inserts} inserts, shown ${JSON.stringify(c)}`);
  const b = m.bbox(D.entities.filter((e) => e.layer === "WALLS")); ok(b && Math.abs(b.x1 - b.x0 - 10000) < 1e-6, `floor plan walls 10000 wide (${b && (b.x1 - b.x0)})`);
  const S = new m.Drawing(); const r3 = m.readDXF(readFileSync("test/fixtures/dd-3d-shapes.dxf", "utf8"), S);
  const meshes = S.entities.filter((e) => e.type === "mesh");
  ok(meshes.length === 11 && JSON.stringify(r3.skipped) === '{"3DSOLID":1}', `DXF Drafter 3D shapes: ${meshes.length} meshes, skipped ${JSON.stringify(r3.skipped)}`);
  const zmax = Math.max(...meshes.flatMap((e) => e.v.map((v) => v[2]))); ok(Math.abs(zmax - 80) < 1e-6, `3D heights kept (max z ${zmax})`);
  const back = new m.Drawing(); m.readDXF(m.writeDXF(S), back); const bm = back.entities.filter((e) => e.type === "mesh");
  const faces = (l) => l.reduce((t, e) => t + e.v.length, 0);
  ok(bm.length === meshes.length && faces(bm) === faces(meshes), `meshes survive R12 save (${bm.length} meshes, ${faces(bm)} vertices)`);
}
// 12. Licence key tidying and the 14-day grace period
{ const real = "LINEA-NFQ0D-33BF6-Y5W8N-W8YSR";
  for (const k of [real, " linea-nfq0d-33bf6-y5w8n-w8ysr ", "NFQ0D33BF6Y5W8NW8YSR", "linea nfq0d 33bf6 y5w8n w8ysr\n", "LINEA-NFQOD-33BF6-Y5W8N-W8YSR"]) ok(m.tidyKey(k) === real, `key tidied: ${JSON.stringify(k)}`);
  ok(m.tidyKey("") === "" && m.tidyKey("abc") === "abc", "short input left for the server to reject");
  const st = new Map(); const S = { getItem: (k) => st.get(k) ?? null, setItem: (k, v) => st.set(k, v) }; const day = 86400000, t0 = 1.8e12;
  ok(m.graceLeft(t0, S) === 14 && m.graceLeft(t0 + 3 * day, S) === 11 && m.graceLeft(t0 + 20 * day, S) === 0, "grace period counts down from first run");
}
// 13. Real-world DWG content: wipeouts, images, leaders, paper space
{ const dx = (ents, hdr = "") => `0\nSECTION\n2\nENTITIES\n${ents}0\nENDSEC\n0\nEOF\n`;
  const wipe = "0\nLINE\n8\nA\n10\n0\n20\n0\n11\n10\n21\n10\n0\nWIPEOUT\n8\nA\n100\nAcDbWipeout\n10\n2\n20\n3\n11\n4\n21\n0\n12\n0\n22\n2\n13\n1\n23\n1\n71\n2\n91\n4\n14\n-0.5\n24\n-0.5\n14\n0.5\n24\n-0.5\n14\n0.5\n24\n0.5\n14\n-0.5\n24\n0.5\n";
  const image = "0\nIMAGE\n8\nPIC\n10\n100\n20\n50\n11\n0.5\n21\n0\n12\n0\n22\n0.5\n13\n200\n23\n100\n71\n1\n91\n2\n14\n-0.5\n24\n-0.5\n14\n199.5\n24\n99.5\n";
  const leader = "0\nLEADER\n8\nNOTE\n10\n0\n20\n0\n10\n5\n20\n5\n10\n9\n20\n5\n";
  const paper = "0\nLINE\n67\n1\n8\nTB\n10\n0\n20\n0\n11\n999\n21\n999\n0\nVIEWPORT\n67\n1\n8\n0\n";
  const D = new m.Drawing(); const R = m.readDXF(dx(wipe + image + leader + paper), D);
  const w = D.entities.find((e) => e.type === "hatch" && m.isWipeout(e)); const wb = w && m.bbox([w]);
  ok(w && Math.abs(wb.x0 - 2) < 1e-9 && Math.abs(wb.x1 - 6) < 1e-9 && Math.abs(wb.y0 - 3) < 1e-9 && Math.abs(wb.y1 - 5) < 1e-9, `wipeout placed from insert + U/V (${wb && JSON.stringify(wb)})`);
  ok(D.entities.indexOf(w) === 1, "wipeout keeps its draw order (after the line it covers)");
  const im = D.entities.find((e) => e.layer === "PIC"); const ib = im && m.bbox([im]);
  ok(im?.type === "poly" && im.closed && Math.abs(ib.x0 - 100) < 1e-9 && Math.abs(ib.x1 - 200) < 1e-9 && Math.abs(ib.y1 - 100) < 1e-9 && R.imageFrames === 1, "image shown as its frame");
  ok(D.entities.some((e) => e.layer === "NOTE" && e.type === "poly" && e.pts.length === 3), "leader imported as a 3-point line");
  ok(!D.entities.some((e) => e.layer === "TB") && R.paperSpace === 1 && !R.skipped.VIEWPORT, `paper space left out, viewports not reported (${R.paperSpace}, ${JSON.stringify(R.skipped)})`);
  ok(Object.keys(R.skipped).length === 0, `nothing skipped (${JSON.stringify(R.skipped)})`);
  const B = new m.Drawing(); m.readDXF(m.writeDXF(D), B); const bw = B.entities.filter((e) => e.type === "hatch" && m.isWipeout(e));
  ok(bw.length === 1 && B.entities.indexOf(bw[0]) === D.entities.indexOf(w), "wipeout survives R12 save in place");
  const P2 = new m.Drawing(); m.readDXF(dx(paper.replace("0\nVIEWPORT\n67\n1\n8\n0\n", "")), P2);
  ok(P2.layouts.length === 1 && P2.allEntities().some((e) => e.layer === "TB"), "paper-space-only drawing opens on a layout");
  ok(m.plotPDF(D, { paper: "A4" }).pdf.includes("1 1 1 rg"), "PDF masks wipeouts in white");
}
// 14. Hatch pick point in a big drawing finds the small region, not the whole outline
{ const D = new m.Drawing(); const C = { dwg: D, last: { x: 0, y: 0 }, selection: new Set() };
  const far = []; for (let i = 0; i < 7000; i++) far.push(`line ${-5000 - i},0 ${-5000 - i},50`);
  m.runScript(C, far.join("\n") + "\nrect 850,-5300 200 120\nline 850,-5240 1050,-5240\nline 950,-5320 950,-5160\nhatch ANSI31 2 870,-5290");
  const h = D.entities.find((e) => e.type === "hatch"); const hb = h && m.bbox([{ ...h, type: "poly", pts: h.loops[0], closed: true }]);
  ok(hb && Math.abs(hb.x0 - 850) < 1e-6 && Math.abs(hb.x1 - 950) < 1e-6 && Math.abs(hb.y0 + 5300) < 1e-6 && Math.abs(hb.y1 + 5240) < 1e-6, `hatch finds the clicked cell among 7000 other lines (${hb && JSON.stringify(hb)})`);
}
// 15. Dimensions drawn in Linea come back as editable dimensions after save
{ const D = new m.Drawing(); const C = { dwg: D, last: { x: 0, y: 0 }, selection: new Set() };
  m.runScript(C, "layer DIMS 3\ndim 0,0 200,0 -15 4\ndim 200,0 200,120 15 4");
  const B = new m.Drawing(); m.readDXF(m.writeDXF(D), B); const bd = B.entities.filter((e) => e.type === "dim");
  ok(B.entities.length === 2 && bd.length === 2 && bd[1].b.y === 120 && bd[0].off === -15 && bd[0].layer === "DIMS", `dims survive save as dims (${B.entities.length} objects, ${bd.length} dims)`);
  const txt = m.writeDXF(D); ok((txt.match(/\nLINE\n/g) || []).length === 14 && (txt.match(/\nTEXT\n/g) || []).length === 2, "other CAD programs still get plain lines and text");
}
// 16. Hatches still rebuild after AutoCAD/ODA re-saves Linea's outlines as LWPOLYLINE
{ const lw = "0\nSECTION\n2\nENTITIES\n0\nLWPOLYLINE\n8\nH\n90\n4\n70\n1\n10\n0\n20\n0\n10\n10\n20\n0\n10\n10\n20\n10\n10\n0\n20\n10\n1001\nLINEA\n1000\nHATCH\n1000\nH1\n1000\nANSI31\n1040\n1.0\n1040\n0.0\n0\nLINE\n8\nH\n10\n0\n20\n0\n11\n10\n21\n10\n1001\nLINEA\n1000\nFILL\n0\nENDSEC\n0\nEOF\n";
  const D = new m.Drawing(); m.readDXF(lw, D);
  ok(D.entities.length === 1 && D.entities[0].type === "hatch" && D.entities[0].loops[0].length === 4, `hatch rebuilt from re-saved LWPOLYLINE (${D.entities.map((e) => e.type)})`);
}
// 17. Rotated multi-line MTEXT stacks its lines across the text direction
{ const mt = "0\nSECTION\n2\nENTITIES\n0\nMTEXT\n8\nN\n10\n100\n20\n100\n40\n10\n50\n90\n1\n2 BED\\P856 Sqft\n0\nENDSEC\n0\nEOF\n";
  const D = new m.Drawing(); m.readDXF(mt, D); const [a, b] = D.entities;
  ok(D.entities.length === 2 && Math.abs(a.p.y - b.p.y) < 1e-9 && b.p.x - a.p.x > 10, `rotated MTEXT lines sit side by side (${a?.p.x},${a?.p.y} / ${b?.p.x},${b?.p.y})`);
}
// 18. Blocks: open keeps them as blocks (attributes, nesting, mirroring, MINSERT), save keeps them too
{ const src = readFileSync(new URL("./fixtures/blocks-2018.dxf", import.meta.url), "utf8");
  const D = new m.Drawing(); const rep = m.readDXF(src, D);
  const ins = D.entities.filter((e) => e.type === "insert");
  ok(ins.length === 9 && rep.inserts === 9, `inserts stay inserts (${ins.length}: ${ins.map((e) => e.name).join(",")})`);
  ok(D.entities.length === 10, `nothing exploded into loose lines (${D.entities.length} objects)`);
  ok(["DOOR-900", "CHAIR", "TABLE-SET"].every((n) => D.blocks[n]), `block table read (${Object.keys(D.blocks).join(",")})`);
  const d1 = ins.find((e) => e.attribs.some((a) => a.value === "D01")), d2 = ins.find((e) => e.attribs.some((a) => a.value === "D02"));
  ok(d1 && d2 && d1.layer === "DOORS" && d1.attribs[0].tag === "MARK", "attribute values read");
  ok(d2 && near(d2.attribs[0].p, 4900, -100) && Math.abs(d2.attribs[0].rot - 270) < 1e-6, `mirrored attribute (stored flipped) lands in world coords (${d2 && JSON.stringify(d2.attribs[0].p)})`);
  ok(D.blocks["DOOR-900"].ents.some((e) => e.type === "text" && e.att?.tag === "MARK"), "attribute definition kept in the block");
  // Door pieces on layer 0 take the insert's layer; BYBLOCK colour takes the insert's.
  const fl = m.flatInsert(d1); ok(fl.length >= 3 && fl.filter((e) => e.type !== "text").every((e) => e.layer === "DOORS" && e.color === undefined), `layer 0 / BYBLOCK inherit (${fl.map((e) => e.type + "@" + e.layer).join(" ")})`);
  const arc = fl.find((e) => e.type === "arc"); ok(arc && near(arc.c, 1000, 0) && Math.abs(arc.start) < 1e-6 && Math.abs(arc.end - 90) < 1e-6, "door swing placed in world");
  // Mirrored + rotated door: x scale -1, rot 90 -> line from (5000,0) to (5000,-900)
  const fl2 = m.flatInsert(d2); const ln2 = fl2.find((e) => e.type === "line");
  ok(ln2 && near(ln2.a, 5000, 0) && near(ln2.b, 5000, -900), `mirrored door (${ln2 && JSON.stringify(ln2.b)})`);
  // Nested: table (scaled 2) with two chairs inside
  const tset = ins.find((e) => e.name === "TABLE-SET"); const tb = m.bbox([tset]);
  ok(tb && Math.abs(tb.x0 - 3000) < 1e-6 && Math.abs(tb.y0 - (3000 - 2 * 550)) < 1e-6 && Math.abs(tb.y1 - (3000 + 2 * 1350)) < 1e-6, `nested blocks expand at scale (${tb && JSON.stringify(tb)})`);
  ok(D.blocks["TABLE-SET"].ents.filter((e) => e.type === "insert").length === 2, "nested inserts kept inside the block");
  // MINSERT 3x2 -> six chairs
  ok(ins.filter((e) => e.name === "CHAIR").length === 6, "MINSERT becomes one insert per cell");
  // Save -> reopen
  const txt = m.writeDXF(D); const R = new m.Drawing(); const rep2 = m.readDXF(txt, R);
  ok(/\nBLOCKS\n/.test(txt) && (txt.match(/\nINSERT\n/g) || []).length === 11 && (txt.match(/\nATTRIB\n/g) || []).length === 2 && (txt.match(/\nATTDEF\n/g) || []).length === 1, "R12 output has BLOCKS, INSERTs, ATTRIBs and the ATTDEF");
  const rins = R.entities.filter((e) => e.type === "insert");
  ok(rins.length === 9 && R.entities.length === 10 && rep2.blocks >= 3, `blocks survive save and reopen (${rins.length} inserts, ${rep2.blocks} blocks)`);
  ok(R.entities.filter((e) => e.type === "insert").some((e) => e.attribs.some((a) => a.value === "D02")), "attribute values survive save");
  const bA = m.bbox(D.entities), bB = m.bbox(R.entities);
  ok(["x0", "y0", "x1", "y1"].every((k) => Math.abs(bA[k] - bB[k]) < 1e-6), "extents identical after save");
}
// 18b. Other objects stored mirrored (extrusion 0,0,-1) come out in world coordinates
{ const fx = "0\nSECTION\n2\nENTITIES\n0\nARC\n8\nA\n10\n100\n20\n0\n40\n10\n50\n0\n51\n90\n210\n0\n220\n0\n230\n-1\n0\nCIRCLE\n8\nA\n10\n50\n20\n5\n40\n2\n230\n-1.0\n0\nENDSEC\n0\nEOF\n";
  const D = new m.Drawing(); m.readDXF(fx, D); const [a, c] = D.entities;
  ok(a.type === "arc" && near(a.c, -100, 0) && Math.abs(a.start - 90) < 1e-6 && Math.abs(a.end - 180) < 1e-6 && near(c.c, -50, 5), `flipped arc/circle (${JSON.stringify(a)})`);
}
// 19. BLOCK / INSERT / ATTDEF / ATTEDIT / EXPLODE / PURGE commands
{ const D = new m.Drawing(); const C = { dwg: D, last: { x: 0, y: 0 }, selection: new Set() };
  let r = m.runScript(C, "layer 0\nrect 0,0 100 50\ncircle 50,25 10\nattdef ROOM 10,60 5 \"Room name\" \"OFFICE\"\nselect all\nblock BOX 0,0");
  ok(r.ok && D.entities.length === 1 && D.entities[0].type === "insert" && D.blocks.BOX.ents.length === 3, `block from selection (${r.results.filter((x) => !x.ok).map((x) => x.msg)})`);
  ok(D.entities[0].attribs[0]?.value === "OFFICE", "block command fills default attribute");
  r = m.runScript(C, "layer FURN 5\ninsert BOX 200,0 2 90 ROOM=KITCHEN\ninsert box 400,0 1,-1");
  const [, a, b] = D.entities; ok(r.ok && a.layer === "FURN" && a.sx === 2 && a.rot === 90 && a.attribs[0].value === "KITCHEN" && b.sy === -1, "insert with scale, rotation, attribute value, any-case name");
  const ab = m.bbox([a]); ok(ab && ab.x0 < 100 && Math.abs(ab.x1 - 200) < 1e-6 && Math.abs(ab.y1 - 200) < 1e-6, `rotated+scaled extents (${JSON.stringify(ab)})`);
  ok(m.hitDist(a, { x: 150, y: 0 }) < 1e-6, "click on a block's line hits the insert");
  r = m.runScript(C, "select block BOX\nattedit ROOM \"BED 2\""); ok(r.ok && D.entities.every((e) => e.attribs[0].value === "BED 2"), "attedit on selection");
  m.runScript(C, "select none"); C.selection.add(a.id); r = m.runScript(C, "move 10,0"); const moved = D.entities.find((e) => e.name === "BOX" && e.sx === 2);
  ok(moved && near(moved.p, 210, 0) && near(moved.attribs[0].p, 210 - 60 * 2, 10 * 2), `move carries attributes (${moved && JSON.stringify(moved.attribs[0].p)})`);
  // redefine BOX: every insert updates
  m.runScript(C, "select none\nline 0,0 10,10\nselect last\nblock BOX 0,0"); ok(D.blocks.BOX.ents.length === 1 && D.entities.filter((e) => e.type === "insert").length === 4, "redefining a block updates every insert");
  m.runScript(C, "undo"); ok(D.blocks.BOX.ents.length === 3, "undo restores the old block definition");
  // explode
  C.selection.clear(); C.selection.add(D.entities[0].id); r = m.runScript(C, "explode");
  ok(r.ok && D.entities.some((e) => e.type === "poly") && D.entities.some((e) => e.type === "text" && e.text === "BED 2"), `explode gives pieces + attribute text (${r.results[0].msg})`);
  // self reference refused, purge
  r = m.runScript(C, "select block BOX\nblock BOX 0,0"); ok(!r.ok, "a block can't contain itself");
  m.runScript(C, "select none\nline 0,0 5,5\nselect last\nblock SPARE 0,0 keep\npurge"); ok(!D.blocks.SPARE && D.blocks.BOX, "purge drops only unused blocks");
  // Linea round trip of its own blocks, including a hatch inside a block
  const E = new m.Drawing(); const CE = { dwg: E, last: { x: 0, y: 0 }, selection: new Set() };
  m.runScript(CE, "rect 0,0 10 10\nhatch SOLID 5,5\ndim 0,0 10,0 -3 1\nselect all\nblock TILE 0,0\ninsert TILE 20,0\ninsert TILE 40,0 1 45");
  const E2 = new m.Drawing(); m.readDXF(m.writeDXF(E), E2);
  ok(E2.entities.length === 3 && E2.entities.every((e) => e.type === "insert") && E2.blocks.TILE.ents.some((e) => e.type === "hatch") && E2.blocks.TILE.ents.some((e) => e.type === "dim"), `hatch and dim inside a block survive save (${E2.blocks.TILE?.ents.map((e) => e.type)})`);
  // mirror an insert
  E.selection = new Set(); CE.selection.clear(); CE.selection.add(E.entities[1].id); m.runScript(CE, "mirror 30,0 30,10");
  const mi = E.entities.find((e) => e.type === "insert" && e.sy === -1); const mb = mi && m.bbox([mi]);
  ok(mb && Math.abs(mb.x0 - 30) < 1e-6 && Math.abs(mb.x1 - 40) < 1e-6, `mirror flips an insert (${mb && JSON.stringify(mb)})`);
  // PDF plot draws block contents
  const pdf = m.plotPDF(E, {}).pdf; ok(pdf.length > 1000, "PDF plot includes block geometry");
}
// 7. Real files passed on the command line
for (const f of process.argv.slice(2)) {
  const dd = new m.Drawing(); const rp = m.readDXF(readFileSync(f, "utf8"), dd);
  ok(rp.imported > 0, `${f}: ${rp.imported} objects, ${dd.layers.length} layers, ${rp.version}, skipped ${JSON.stringify(rp.skipped)}`);
  const back = new m.Drawing(); m.readDXF(m.writeDXF(dd), back); ok(back.entities.length === dd.entities.length - dd.entities.filter(e=>e.type==="dim").length + 0 || back.entities.length >= dd.entities.length, `${f}: re-save keeps ${back.entities.length} objects`);
}
console.log(fails ? `${fails} failed` : "all passed"); process.exit(fails ? 1 : 0);
