// Real-world round trip: DWG -> Linea (+ edits) -> DXF -> ODA File Converter -> DWG 2018 -> Linea.
// Usage: node test/real-roundtrip.mjs <ODAFileConverter binary> <work dir> file.dwg [...]
// Needs ODA File Converter (free from opendesign.com). Works on copies in <work dir>; inputs are only read.
import { build } from "esbuild";
import { readFileSync, writeFileSync, mkdirSync, rmSync, copyFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { basename, join } from "node:path";
const [oda, work, ...files] = process.argv.slice(2);
if (!oda || !work || !files.length) { console.log("usage: node test/real-roundtrip.mjs <ODAFileConverter> <work dir> file.dwg ..."); process.exit(2); }
const out = await build({ stdin: { contents: 'export * from "./src/model"; export * from "./src/dxf"; export * from "./src/commands"; export * from "./src/hatch";', resolveDir: ".", loader: "ts" }, bundle: true, format: "esm", write: false, platform: "node" });
const m = await import("data:text/javascript;base64," + Buffer.from(out.outputFiles[0].text).toString("base64"));
const base = new URL("../node_modules/@mlightcad/libredwg-web/wasm/", import.meta.url).pathname;
const lib = await import(base + "libredwg-web.js"); const W = await (lib.default ?? lib.createModule)({ locateFile: (f) => base + f, print: () => {}, printErr: () => {} });
const dwg2dxf = (bytes) => { W.FS.writeFile("/i.dwg", bytes); W.dwg_write_dxf("/i.dwg", "/o.dxf"); const t = new TextDecoder().decode(W.FS.readFile("/o.dxf")); W.FS.unlink("/o.dxf"); return t; };
const sig = (d) => { const c = {}; for (const e of d.entities) { const k = `${e.layer}|${e.type}`; c[k] = (c[k] ?? 0) + 1; } return c; };
let fails = 0; const ok = (c, msg) => { if (!c) fails++; console.log(c ? "ok  " : "FAIL", msg); };
for (const f of files) {
  const name = basename(f, ".dwg"), dir = join(work, name.replace(/\W+/g, "_")); rmSync(dir, { recursive: true, force: true }); mkdirSync(join(dir, "in"), { recursive: true }); mkdirSync(join(dir, "out"));
  const D = new m.Drawing(); const rep = m.readDXF(dwg2dxf(new Uint8Array(readFileSync(f))), D);
  ok(Object.keys(rep.skipped).length === 0, `${name}: opened ${rep.imported} objects, skipped ${JSON.stringify(rep.skipped)}`);
  const b = m.bbox(D.entities); const s = Math.max(b.x1 - b.x0, b.y1 - b.y0) / 20, x = b.x1 + s, y = b.y0;
  const C = { dwg: D, last: { x: 0, y: 0 }, selection: new Set() };
  const r = m.runScript(C, [ "layer RT-TEST 2", `rect ${x},${y} ${4 * s} ${2 * s}`, `line ${x},${y + s} ${x + 4 * s},${y + s}`, `line ${x + 2 * s},${y - s / 2} ${x + 2 * s},${y + 3 * s}`,
    `trim ${x + 2 * s},${y + 2.7 * s}`, `offset ${s / 5} ${x + s},${y + s} ${x + s},${y + 1.1 * s}`, `hatch ANSI31 ${s / 20} ${x + s / 2},${y + s / 2}`,
    `dim ${x},${y} ${x + 4 * s},${y} ${-s / 2} ${s / 8}`, `text ${x},${y + 2.5 * s} ${s / 6} "ROUND TRIP"` ].join("\n"));
  ok(r.ok, `${name}: edits ran (${r.results.filter((q) => !q.ok).map((q) => q.msg).join("; ") || "all ok"})`);
  const h = D.entities.find((e) => e.type === "hatch" && e.layer === "RT-TEST"); const hb = h && m.bbox([{ type: "poly", pts: h.loops[0], closed: true }]);
  ok(hb && Math.abs(hb.x1 - (x + 2 * s)) < s * 1e-6 && Math.abs(hb.y1 - (y + s)) < s * 1e-6, `${name}: hatch filled the clicked cell only`);
  const before = sig(D); writeFileSync(join(dir, "in", name + ".dxf"), m.writeDXF(D), "latin1");
  const back = new m.Drawing(); m.readDXF(readFileSync(join(dir, "in", name + ".dxf"), "latin1"), back);
  const diff = (a, z) => [...new Set([...Object.keys(a), ...Object.keys(z)])].filter((k) => a[k] !== z[k]).map((k) => `${k} ${a[k] ?? 0}->${z[k] ?? 0}`);
  const d1 = diff(before, sig(back)); ok(!d1.length, `${name}: Linea DXF reopens identical ${d1.slice(0, 6).join(", ")}`);
  execFileSync(oda, [join(dir, "in"), join(dir, "out"), "ACAD2018", "DWG", "0", "1", "*.DXF"], { stdio: "ignore", timeout: 300000 });
  let bytes; try { bytes = new Uint8Array(readFileSync(join(dir, "out", name + ".dwg"))); } catch { ok(false, `${name}: ODA produced no DWG`); continue; }
  const A = new m.Drawing(); m.readDXF(dwg2dxf(bytes), A);
  const d2 = diff(before, sig(A)); ok(!d2.length, `${name}: same after ODA -> DWG 2018 -> Linea ${d2.slice(0, 6).join(", ")}`);
  ok(A.units === D.units, `${name}: units kept (${A.units})`);
}
console.log(fails ? `${fails} failed` : "all passed"); process.exit(fails ? 1 : 0);
