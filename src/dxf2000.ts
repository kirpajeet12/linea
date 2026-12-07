// DXF 2000 (AC1015) writer: keeps layouts, viewports, lineweights and linetypes, which DXF R12 can't.
// The objects themselves come from the R12 writer (one place that knows how to write each kind of
// object); this file adds what DXF 2000 needs around them: handles, owners, subclass markers,
// block records, layouts and the OBJECTS section. Structure follows what AutoCAD writes.
import { Drawing, Entity, Layout, MODEL, bbox } from "./model";
import { writeDXF, usedLinetypes } from "./dxf";
import { isContinuous, metricUnits } from "./linetype";
import { paperFor } from "./layout";

type Pair = [number, string];

const UNITS: Record<string, number> = { in: 1, ft: 2, mm: 4, cm: 5, m: 6 };
const f6 = (n: number) => (Math.round(n * 1e6) / 1e6).toString();

/** Group codes of the R12 output, split into objects (each starts at a 0 code), for one section. */
function sectionEnts(dxf: string, name: string): Pair[][] {
  const lines = dxf.split("\n"); const ps: Pair[] = [];
  for (let i = 0; i + 1 < lines.length; i += 2) ps.push([parseInt(lines[i]), lines[i + 1]]);
  const s = ps.findIndex((p, i) => p[0] === 0 && p[1] === "SECTION" && ps[i + 1]?.[1] === name); if (s < 0) return [];
  const out: Pair[][] = [];
  for (let i = s + 2; i < ps.length && !(ps[i][0] === 0 && ps[i][1] === "ENDSEC"); i++) { if (ps[i][0] === 0) out.push([]); out[out.length - 1]?.push(ps[i]); }
  return out;
}

const COMMON = new Set([8, 6, 62, 370, 48, 67]);

export function writeDXF2000(dwg: Drawing): string {
  const o: string[] = [];
  const w = (c: number, v: string | number) => o.push(String(c).padStart(3, " "), String(v));
  let next = 0x30; const H = () => (next++).toString(16).toUpperCase();

  // ---- fixed objects and handles ----
  const T = { vport: "8", ltype: "5", layer: "2", style: "3", view: "6", ucs: "7", appid: "9", dimstyle: "A", brec: "1" };
  const D = { root: "C", group: "D", layout: "E", mline: "F", plotset: "10", plotstyle: "11", placeholder: "12", mlineStd: "13" };
  const layouts: (Layout & { ents: Entity[] })[] = dwg.layouts.length
    ? dwg.layouts.map((L) => ({ ...L, ents: dwg.spaceEntities(L.name) }))
    : [{ name: "Layout1", paper: "A3", w: 420, h: 297, ents: [] }];
  const model = { rec: H(), block: H(), end: H(), layout: H() };
  const sheets = layouts.map((L, i) => ({ L, name: i === 0 ? "*Paper_Space" : `*Paper_Space${i - 1}`, rec: H(), block: H(), end: H(), layout: H(), main: H() }));
  const lts = usedLinetypes(dwg);

  // ---- objects of each space, from the R12 writer ----
  const owned = (ents: Entity[]) => sectionEnts(writeDXF(dwg, { r2000: true, ents: ents.filter((e) => e.type !== "vport") }), "ENTITIES");
  const body: string[] = []; // entities written into `body` through bw
  const bw = (c: number, v: string | number) => body.push(String(c).padStart(3, " "), String(v));
  let poly = "";
  const convert = (raw: Pair[], owner: string, paper: boolean) => {
    const type = raw[0][1], codes = raw.slice(1); const get = (c: number) => codes.find((p) => p[0] === c)?.[1];
    const h = H(); if (type === "POLYLINE" || type === "INSERT") poly = h; // owner of the VERTEX/ATTRIB/SEQEND that follow
    bw(0, type); bw(5, h); bw(330, type === "VERTEX" || type === "SEQEND" || type === "ATTRIB" ? poly : owner); bw(100, "AcDbEntity");
    if (paper) bw(67, 1);
    for (const c of [8, 6, 62, 370, 48]) { const v = get(c); if (v !== undefined) bw(c, v); }
    const xi = codes.findIndex((p) => p[0] >= 1000); const own = (xi < 0 ? codes : codes.slice(0, xi)).filter((p) => !COMMON.has(p[0])), xdata = xi < 0 ? [] : codes.slice(xi);
    const fl = parseInt(get(70) ?? "0") || 0;
    const sub: Record<string, string[]> = {
      LINE: ["AcDbLine"], CIRCLE: ["AcDbCircle"], POINT: ["AcDbPoint"], SOLID: ["AcDbTrace"], TRACE: ["AcDbTrace"], "3DFACE": ["AcDbFace"],
      INSERT: ["AcDbBlockReference"], TEXT: ["AcDbText"],
      POLYLINE: [fl & 8 ? "AcDb3dPolyline" : fl & 16 ? "AcDbPolygonMesh" : fl & 64 ? "AcDbPolyFaceMesh" : "AcDb2dPolyline"],
      VERTEX: ["AcDbVertex", fl & 32 ? "AcDb3dPolylineVertex" : (fl & 192) === 192 ? "AcDbPolyFaceMeshVertex" : fl & 128 ? "AcDbFaceRecord" : fl & 64 ? "AcDbPolygonMeshVertex" : "AcDb2dVertex"],
    };
    if (type === "ARC") { // circle part, then arc angles
      bw(100, "AcDbCircle"); for (const p of own.filter((q) => q[0] !== 50 && q[0] !== 51)) bw(p[0], p[1]);
      bw(100, "AcDbArc"); for (const p of own.filter((q) => q[0] === 50 || q[0] === 51)) bw(p[0], p[1]);
    } else if (type === "ATTRIB" || type === "ATTDEF") { // text part, then the attribute part
      const att = type === "ATTRIB" ? [2, 70] : [3, 2, 70];
      bw(100, "AcDbText"); for (const p of own.filter((q) => !att.includes(q[0]) && q[0] !== 73 && q[0] !== 74)) bw(p[0], p[1]);
      bw(100, type === "ATTRIB" ? "AcDbAttribute" : "AcDbAttributeDefinition"); for (const c of att) for (const p of own.filter((q) => q[0] === c)) bw(p[0], p[1]);
    } else if (type === "TEXT") {
      bw(100, "AcDbText"); for (const p of own.filter((q) => q[0] !== 73)) bw(p[0], p[1]);
      bw(100, "AcDbText"); for (const p of own.filter((q) => q[0] === 73)) bw(p[0], p[1]);
    } else if (type === "VERTEX" && (fl & 192) === 128) { // face record: no location of its own
      for (const m of sub.VERTEX) bw(100, m); for (const p of own) bw(p[0], p[1]);
    } else {
      for (const m of sub[type] ?? []) bw(100, m); for (const p of own) bw(p[0], p[1]);
    }
    for (const p of xdata) bw(p[0], p[1]);
  };
  const vport = (v: Extract<Entity, { type: "vport" }>, owner: string, id: number) => {
    bw(0, "VIEWPORT"); bw(5, H()); bw(330, owner); bw(100, "AcDbEntity"); bw(67, 1); bw(8, v.layer);
    if (v.color) bw(62, v.color); if (v.lt) bw(6, v.lt); if (v.lw !== undefined) bw(370, v.lw < 0 ? -3 : Math.round(v.lw * 100));
    bw(100, "AcDbViewport"); bw(10, f6(v.c.x)); bw(20, f6(v.c.y)); bw(30, 0); bw(40, f6(v.w)); bw(41, f6(v.h)); bw(68, id); bw(69, id);
    vpTail(bw, v.view.x, v.view.y, v.h / v.k, v.locked ? 16384 : 0);
  };
  const mainVport = (s: typeof sheets[number]) => { // the sheet itself (id 1), as AutoCAD keeps it
    const L = s.L, cx = (L.ox ?? 0) + L.w / 2, cy = (L.oy ?? 0) + L.h / 2;
    bw(0, "VIEWPORT"); bw(5, s.main); bw(330, s.rec); bw(100, "AcDbEntity"); bw(67, 1); bw(8, "0");
    bw(100, "AcDbViewport"); bw(10, f6(cx)); bw(20, f6(cy)); bw(30, 0); bw(40, f6(L.w * 1.1)); bw(41, f6(L.h * 1.1)); bw(68, 1); bw(69, 1);
    vpTail(bw, cx, cy, L.h * 1.1, 557088);
  };
  const spaceBody = (ents: Entity[], owner: string, paper: boolean, s?: typeof sheets[number]) => {
    body.length = 0; if (s) mainVport(s);
    for (const raw of owned(ents)) convert(raw, owner, paper);
    let id = 2; for (const e of ents) if (e.type === "vport") vport(e, owner, id++);
    return body.join("\n");
  };
  const modelBody = spaceBody(dwg.modelEntities(), model.rec, false);
  // User blocks (BLOCK/INSERT): definitions come from the R12 writer's BLOCKS section, dependencies first.
  const userBlocks: { name: string; flags: string; base: [string, string]; rec: string; block: string; end: string; content: string }[] = [];
  { let cur: Pair[][] | null = null, head: Pair[] = [];
    for (const raw of sectionEnts(writeDXF(dwg, { r2000: true, ents: [] }), "BLOCKS")) {
      if (raw[0][1] === "BLOCK") { cur = []; head = raw; continue; }
      if (raw[0][1] === "ENDBLK") {
        const get = (c: number) => head.find((p) => p[0] === c)?.[1] ?? "0";
        const b = { name: get(2), flags: get(70), base: [get(10), get(20)] as [string, string], rec: H(), block: H(), end: H(), content: "" };
        body.length = 0; for (const r of cur ?? []) convert(r, b.rec, false); b.content = body.join("\n");
        userBlocks.push(b); cur = null; continue;
      }
      cur?.push(raw);
    }
  }
  const sheetBodies = sheets.map((s) => spaceBody(s.L.ents, s.rec, true, s));

  // ---- HEADER ----
  const ext = bbox(dwg.modelEntities()) ?? { x0: 0, y0: 0, x1: 100, y1: 100 };
  w(0, "SECTION"); w(2, "HEADER");
  w(9, "$ACADVER"); w(1, "AC1015");
  w(9, "$DWGCODEPAGE"); w(3, "ANSI_1252");
  w(9, "$INSBASE"); w(10, 0); w(20, 0); w(30, 0);
  w(9, "$EXTMIN"); w(10, f6(ext.x0)); w(20, f6(ext.y0)); w(30, 0);
  w(9, "$EXTMAX"); w(10, f6(ext.x1)); w(20, f6(ext.y1)); w(30, 0);
  w(9, "$LTSCALE"); w(40, f6(dwg.ltscale));
  w(9, "$PSLTSCALE"); w(70, 1);
  w(9, "$TILEMODE"); w(70, dwg.space === MODEL ? 1 : 0);
  w(9, "$CLAYER"); w(8, dwg.current);
  w(9, "$CELTYPE"); w(6, dwg.celtype && !isContinuous(dwg.celtype) ? dwg.celtype : "ByLayer");
  w(9, "$CELWEIGHT"); w(370, dwg.celweight === undefined ? -1 : dwg.celweight < 0 ? -3 : Math.round(dwg.celweight * 100));
  w(9, "$LWDISPLAY"); w(290, 1);
  w(9, "$INSUNITS"); w(70, UNITS[dwg.units] ?? 4);
  w(9, "$MEASUREMENT"); w(70, metricUnits(dwg.units) ? 1 : 0);
  const seedAt = o.length; w(9, "$HANDSEED"); w(5, "0"); // filled in at the end
  w(0, "ENDSEC");
  w(0, "SECTION"); w(2, "CLASSES"); w(0, "ENDSEC");

  // ---- TABLES ----
  w(0, "SECTION"); w(2, "TABLES");
  const table = (name: string, h: string, n: number, extra?: () => void) => { w(0, "TABLE"); w(2, name); w(5, h); w(330, 0); w(100, "AcDbSymbolTable"); w(70, n); extra?.(); };
  const rec = (type: string, owner: string, sub: string, handleCode = 5, h = H()) => { w(0, type); w(handleCode, h); w(330, owner); w(100, "AcDbSymbolTableRecord"); w(100, sub); };
  table("VPORT", T.vport, 1);
  rec("VPORT", T.vport, "AcDbViewportTableRecord"); w(2, "*Active"); w(70, 0);
  w(10, 0); w(20, 0); w(11, 1); w(21, 1); w(12, f6((ext.x0 + ext.x1) / 2)); w(22, f6((ext.y0 + ext.y1) / 2)); w(13, 0); w(23, 0); w(14, 10); w(24, 10); w(15, 10); w(25, 10);
  w(16, 0); w(26, 0); w(36, 1); w(17, 0); w(27, 0); w(37, 0); w(40, f6(Math.max(ext.y1 - ext.y0, 1) * 1.1)); w(41, 1.6); w(42, 50); w(43, 0); w(44, 0); w(50, 0); w(51, 0);
  w(71, 0); w(72, 100); w(73, 1); w(74, 3); w(75, 0); w(76, 0); w(77, 0); w(78, 0);
  w(0, "ENDTAB");
  table("LTYPE", T.ltype, lts.length + 3);
  for (const n of ["ByBlock", "ByLayer", "Continuous"]) { rec("LTYPE", T.ltype, "AcDbLinetypeTableRecord"); w(2, n); w(70, 0); w(3, n === "Continuous" ? "Solid line" : ""); w(72, 65); w(73, 0); w(40, 0); }
  for (const l of lts) {
    rec("LTYPE", T.ltype, "AcDbLinetypeTableRecord"); w(2, l.name); w(70, 0); w(3, l.desc); w(72, 65); w(73, l.pat.length);
    w(40, f6(l.pat.reduce((t, v) => t + Math.abs(v), 0))); for (const v of l.pat) { w(49, f6(v)); w(74, 0); }
  }
  w(0, "ENDTAB");
  const layers = dwg.layers;
  table("LAYER", T.layer, layers.length);
  for (const l of layers) {
    rec("LAYER", T.layer, "AcDbLayerTableRecord"); w(2, l.name); w(70, l.locked ? 4 : 0); w(62, l.visible ? l.color : -l.color);
    w(6, l.lt && !isContinuous(l.lt) ? l.lt : "Continuous"); if (l.plot === false) w(290, 0);
    w(370, l.lw === undefined ? -3 : l.lw < 0 ? -3 : Math.round(l.lw * 100)); w(390, D.placeholder);
  }
  w(0, "ENDTAB");
  table("STYLE", T.style, 1);
  rec("STYLE", T.style, "AcDbTextStyleTableRecord"); w(2, "Standard"); w(70, 0); w(40, 0); w(41, 1); w(50, 0); w(71, 0); w(42, 2.5); w(3, "txt"); w(4, "");
  w(0, "ENDTAB");
  table("VIEW", T.view, 0); w(0, "ENDTAB");
  table("UCS", T.ucs, 0); w(0, "ENDTAB");
  table("APPID", T.appid, 2);
  for (const n of ["ACAD", "LINEA"]) { rec("APPID", T.appid, "AcDbRegAppTableRecord"); w(2, n); w(70, 0); }
  w(0, "ENDTAB");
  table("DIMSTYLE", T.dimstyle, 1, () => w(100, "AcDbDimStyleTable"));
  rec("DIMSTYLE", T.dimstyle, "AcDbDimStyleTableRecord", 105); w(2, "Standard"); w(70, 0);
  const metric = metricUnits(dwg.units);
  for (const [c, v] of (metric ? [[41, 2.5], [42, 0.625], [43, 3.75], [44, 1.25], [140, 2.5], [141, 2.5], [147, 0.625], [77, 1], [78, 8], [271, 2], [272, 2]] : [[41, 0.18], [42, 0.0625], [43, 0.38], [44, 0.18], [140, 0.18], [141, 0.09], [147, 0.09]]) as [number, number][]) w(c, v);
  w(0, "ENDTAB");
  table("BLOCK_RECORD", T.brec, 1 + sheets.length + userBlocks.length);
  rec("BLOCK_RECORD", T.brec, "AcDbBlockTableRecord", 5, model.rec); w(2, "*Model_Space"); w(340, model.layout);
  for (const s of sheets) { rec("BLOCK_RECORD", T.brec, "AcDbBlockTableRecord", 5, s.rec); w(2, s.name); w(340, s.layout); }
  for (const b of userBlocks) { rec("BLOCK_RECORD", T.brec, "AcDbBlockTableRecord", 5, b.rec); w(2, b.name); w(340, 0); }
  w(0, "ENDTAB");
  w(0, "ENDSEC");

  // ---- BLOCKS ----
  w(0, "SECTION"); w(2, "BLOCKS");
  const block = (name: string, rh: string, bh: string, eh: string, paper: boolean, content = "", flags: string | number = 0, base: [string | number, string | number] = [0, 0]) => {
    w(0, "BLOCK"); w(5, bh); w(330, rh); w(100, "AcDbEntity"); if (paper) w(67, 1); w(8, "0"); w(100, "AcDbBlockBegin"); w(2, name); w(70, flags); w(10, base[0]); w(20, base[1]); w(30, 0); w(3, name); w(1, "");
    if (content) o.push(content);
    w(0, "ENDBLK"); w(5, eh); w(330, rh); w(100, "AcDbEntity"); if (paper) w(67, 1); w(8, "0"); w(100, "AcDbBlockEnd");
  };
  block("*Model_Space", model.rec, model.block, model.end, false);
  sheets.forEach((s, i) => block(s.name, s.rec, s.block, s.end, true, i === 0 ? "" : sheetBodies[i]));
  for (const b of userBlocks) block(b.name, b.rec, b.block, b.end, false, b.content, b.flags, b.base);
  w(0, "ENDSEC");

  // ---- ENTITIES: model space and the first layout ----
  w(0, "SECTION"); w(2, "ENTITIES");
  if (modelBody) o.push(modelBody);
  if (sheetBodies[0]) o.push(sheetBodies[0]);
  w(0, "ENDSEC");

  // ---- OBJECTS ----
  w(0, "SECTION"); w(2, "OBJECTS");
  const dict = (h: string, owner: string, entries: [string, string][], type = "DICTIONARY") => {
    w(0, type); w(5, h); w(330, owner); w(100, "AcDbDictionary"); w(281, 1); for (const [k, v] of entries) { w(3, k); w(350, v); }
  };
  dict(D.root, "0", [["ACAD_GROUP", D.group], ["ACAD_LAYOUT", D.layout], ["ACAD_MLINESTYLE", D.mline], ["ACAD_PLOTSETTINGS", D.plotset], ["ACAD_PLOTSTYLENAME", D.plotstyle]]);
  dict(D.group, D.root, []);
  dict(D.layout, D.root, [["Model", model.layout], ...sheets.map((s) => [s.L.name, s.layout] as [string, string])]);
  dict(D.mline, D.root, [["Standard", D.mlineStd]]);
  dict(D.plotset, D.root, []);
  dict(D.plotstyle, D.root, [["Normal", D.placeholder]], "ACDBDICTIONARYWDFLT"); w(100, "AcDbDictionaryWithDefault"); w(340, D.placeholder);
  w(0, "ACDBPLACEHOLDER"); w(5, D.placeholder); w(330, D.plotstyle);
  w(0, "MLINESTYLE"); w(5, D.mlineStd); w(330, D.mline); w(100, "AcDbMlineStyle"); w(2, "Standard"); w(70, 0); w(3, ""); w(62, 256); w(51, 90); w(52, 90); w(71, 2);
  w(49, 0.5); w(62, 256); w(6, "BYLAYER"); w(49, -0.5); w(62, 256); w(6, "BYLAYER");
  const layoutObj = (h: string, name: string, tab: number, recH: string, wmm: number, hmm: number, pu: number, lim: [number, number, number, number], flags: number, vp?: string) => {
    w(0, "LAYOUT"); w(5, h); w(330, D.layout); w(100, "AcDbPlotSettings"); w(1, ""); w(2, "none_device"); w(4, mediaName(wmm, hmm)); w(6, "");
    // No margins; the plot origin puts paper (0,0) where it sits on Linea's sheet.
    for (const c of [40, 41, 42, 43]) w(c, 0); w(44, f6(wmm)); w(45, f6(hmm)); w(46, f6(-lim[0] * pu)); w(47, f6(-lim[1] * pu)); for (const c of [48, 49, 140, 141]) w(c, 0);
    // The plot scale carries how many mm one paper-space unit is (1 for mm sheets, 25.4 for inch sheets, other for scaled sheets).
    const inch = Math.abs(pu / 25.4 - Math.round(pu / 25.4)) < 1e-9 && pu >= 25.4; w(142, f6(inch ? pu / 25.4 : pu)); w(143, 1);
    w(70, flags); w(72, inch ? 0 : 1); w(73, 0); w(74, 5); w(7, ""); w(75, 16); w(76, 0); w(77, 2); w(78, 300); w(147, 1); w(148, 0); w(149, 0);
    w(100, "AcDbLayout"); w(1, name); w(70, 1); w(71, tab); w(10, f6(lim[0])); w(20, f6(lim[1])); w(11, f6(lim[2])); w(21, f6(lim[3]));
    w(12, 0); w(22, 0); w(32, 0); w(14, 1e20); w(24, 1e20); w(34, 1e20); w(15, -1e20); w(25, -1e20); w(35, -1e20); w(146, 0);
    w(13, 0); w(23, 0); w(33, 0); w(16, 1); w(26, 0); w(36, 0); w(17, 0); w(27, 1); w(37, 0); w(76, 0); w(330, recH); if (vp) w(331, vp);
  };
  layoutObj(model.layout, "Model", 0, model.rec, 420, 297, 1, [0, 0, 420, 297], 1024);
  sheets.forEach((s, i) => {
    const L = s.L, pu = L.pu ?? 1, ox = L.ox ?? 0, oy = L.oy ?? 0;
    layoutObj(s.layout, L.name, i + 1, s.rec, L.w * pu, L.h * pu, pu, [ox, oy, ox + L.w, oy + L.h], 0, s.main);
  });
  w(0, "ENDSEC");
  w(0, "EOF");
  o[seedAt + 3] = (next + 1).toString(16).toUpperCase();
  return o.join("\n") + "\n";
}

/** The rest of a VIEWPORT after its size and id (view, snap and grid settings). */
function vpTail(bw: (c: number, v: string | number) => void, vx: number, vy: number, vh: number, flags: number) {
  bw(12, f6(vx)); bw(22, f6(vy)); bw(13, 0); bw(23, 0); bw(14, 10); bw(24, 10); bw(15, 10); bw(25, 10);
  bw(16, 0); bw(26, 0); bw(36, 1); bw(17, 0); bw(27, 0); bw(37, 0); bw(42, 50); bw(43, 0); bw(44, 0); bw(45, f6(vh)); bw(50, 0); bw(51, 0);
  bw(72, 100); bw(90, flags); bw(1, ""); bw(281, 0); bw(71, 0); bw(74, 0);
  bw(110, 0); bw(120, 0); bw(130, 0); bw(111, 1); bw(121, 0); bw(131, 0); bw(112, 0); bw(122, 1); bw(132, 0); bw(79, 0); bw(146, 0);
}

/** AutoCAD-style media name, e.g. ISO_A3_(420.00_x_297.00_MM). */
function mediaName(wmm: number, hmm: number) {
  const p = paperFor(wmm, hmm), d = `(${wmm.toFixed(2)}_x_${hmm.toFixed(2)}_MM)`;
  return /^A\d$/.test(p) ? `ISO_${p}_${d}` : p === "CUSTOM" ? `Linea_${d}` : `${p.replace("-", "_")}_${d}`;
}
