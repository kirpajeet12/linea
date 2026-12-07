// Vector PDF plotting with no dependencies: model space at a scale or fitted, or a layout sheet at 1:1.
// Linetypes and lineweights plot at their real size on paper.
import { Drawing, Entity, Layout, Pt, P, bbox, dimGeom, polar, rad, norm360, aciColor, meshEdges, scaleLabel as kLabel, vportRing, flatten, useBlocks } from "./model";
import { patternSegments, isWipeout } from "./hatch";
import { fmtLen } from "./dxf";
import { PAPERS, UNIT_MM } from "./layout";
import { dashArray, isContinuous, standardLinetype, patternLength, DEFAULT_LW } from "./linetype";
export { PAPERS } from "./layout";

export type Box = { x0: number; y0: number; x1: number; y1: number };
/** What goes on the page: everything (extents), what is on screen now (display, the app fills `window`), or a picked window. */
export type PlotArea = "extents" | "display" | "window";
export interface PlotOptions { paper?: string; scale?: "fit" | number /* drawing units per paper unit, e.g. 100 for 1:100 */; orientation?: "portrait" | "landscape" | "auto"; title?: string; layout?: string; area?: PlotArea; window?: Box }

/** Parse `plot` command arguments: A3 1:100 landscape "Title" display|extents|window X0,Y0 X1,Y1, or layout NAME. */
export function parsePlotArgs(args: string[]): PlotOptions {
  const o: PlotOptions = { paper: "A3", scale: "fit", orientation: "auto" };
  for (let i = 0; i < args.length; i++) {
    const a = args[i], u = a.toUpperCase();
    if (/^layout$/i.test(a) && args[i + 1]) o.layout = args[++i];
    else if (/^(display|extents)$/i.test(a)) o.area = a.toLowerCase() as PlotArea;
    else if (/^window$/i.test(a)) {
      const c = [args[i + 1], args[i + 2]].map((s) => (s ?? "").split(",").map(Number));
      if (c.some((q) => q.length !== 2 || !q.every(isFinite))) throw new Error("plot window: give two corners, like window 0,0 100,50");
      o.area = "window"; o.window = { x0: Math.min(c[0][0], c[1][0]), y0: Math.min(c[0][1], c[1][1]), x1: Math.max(c[0][0], c[1][0]), y1: Math.max(c[0][1], c[1][1]) }; i += 2;
    }
    else if (PAPERS[u]) o.paper = u;
    else if (/^1:\d+(\.\d+)?$/.test(a)) o.scale = Number(a.split(":")[1]);
    else if (/^fit$/i.test(a)) o.scale = "fit";
    else if (/^(portrait|landscape|auto)$/i.test(a)) o.orientation = a.toLowerCase() as PlotOptions["orientation"];
    else o.title = a;
  }
  return o;
}

const rgb = (hex: string): [number, number, number] => {
  if (hex.startsWith("hsl")) { const m = hex.match(/hsl\(([\d.]+)/); const h = Number(m?.[1] ?? 0) / 60; const c = 0.6, x = c * (1 - Math.abs((h % 2) - 1)); const [r, g, b] = h < 1 ? [c, x, 0] : h < 2 ? [x, c, 0] : h < 3 ? [0, c, x] : h < 4 ? [0, x, c] : h < 5 ? [x, 0, c] : [c, 0, x]; return [r + 0.15, g + 0.15, b + 0.15]; }
  const n = parseInt(hex.slice(1), 16); return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
};
const pdfStr = (s: string) => "(" + s.replace(/[\\()]/g, (c) => "\\" + c).replace(/[^\x20-\x7e]/g, "?") + ")";
const PT = 72 / 25.4; // points per mm
const n = (v: number) => (Math.round(v * 1000) / 1000).toString();
const LIGHT = ["#e8ecf2", "#ffffff", "#dadfe6", "#c0c4cc", "#babfc6"];

/** Objects that go on paper: layer on and plottable (DEFPOINTS never plots). */
const plots = (dwg: Drawing, e: Entity) => { const L = dwg.layer(e.layer); return L.visible && L.plot !== false && !/^defpoints$/i.test(L.name); };

/** Where one set of objects lands on the page: drawing point -> paper mm, and paper mm per drawing unit. */
interface Map2 { X: (p: Pt) => number; Y: (p: Pt) => number; k: number; dashMm: number /* paper mm per linetype unit */ }

/** Append the PDF drawing operators for `ents` to `c`. */
function emitEntities(c: string[], dwg: Drawing, ents: Entity[], m: Map2) {
  const { X, Y, k } = m;
  useBlocks(dwg); ents = flatten(ents); // blocks plot as what they show
  const path = (pts: Pt[], close: boolean) => pts.map((p, i) => `${n(X(p))} ${n(Y(p))} ${i ? "l" : "m"}`).join(" ") + (close ? " h" : "");
  const arcPath = (cc: Pt, r: number, s: number, e: number, full: boolean) => {
    const sw = full ? 360 : norm360(e - s) || 360; const segs = Math.ceil(sw / 90); const step = sw / segs; const out: string[] = [];
    const p0 = polar(cc, r, s); out.push(`${n(X(p0))} ${n(Y(p0))} m`);
    for (let i = 0; i < segs; i++) {
      const a0 = rad(s + i * step), a1 = rad(s + (i + 1) * step), al = (4 / 3) * Math.tan((a1 - a0) / 4);
      const q1 = P(cc.x + r * (Math.cos(a0) - al * Math.sin(a0)), cc.y + r * (Math.sin(a0) + al * Math.cos(a0)));
      const q2 = P(cc.x + r * (Math.cos(a1) + al * Math.sin(a1)), cc.y + r * (Math.sin(a1) - al * Math.cos(a1)));
      const q3 = P(cc.x + r * Math.cos(a1), cc.y + r * Math.sin(a1));
      out.push(`${n(X(q1))} ${n(Y(q1))} ${n(X(q2))} ${n(Y(q2))} ${n(X(q3))} ${n(Y(q3))} c`);
    }
    return out.join(" ");
  };
  const text = (p: Pt, hh: number, s: string, rot: number, center = false) => {
    const size = hh * k * PT; if (size < 0.5) return;
    const cs = Math.cos(rad(rot)), sn = Math.sin(rad(rot)); const dx = center ? -s.length * size * 0.27 : 0;
    c.push(`BT /F1 ${n(size)} Tf ${n(cs)} ${n(sn)} ${n(-sn)} ${n(cs)} ${n(X(p) + dx * cs)} ${n(Y(p) + dx * sn)} Tm ${pdfStr(s)} Tj ET`);
  };
  for (const e of ents) {
    if (!plots(dwg, e) || e.type === "vport") continue;
    const L = dwg.layer(e.layer);
    let col = aciColor(e.color ?? L.color); if (LIGHT.includes(col)) col = "#000000";
    const [r, g, b] = rgb(col); const cs = `${n(r)} ${n(g)} ${n(b)}`;
    const lwMm = (() => { const v = e.lw ?? L.lw; return v === undefined || v < 0 ? DEFAULT_LW : v || 0.05; })();
    const ltName = e.lt ?? L.lt; const def = isContinuous(ltName) ? undefined : dwg.linetype(ltName) ?? standardLinetype(ltName!, dwg.units) ?? undefined;
    const dk = dwg.ltscale * (e.lts ?? 1) * m.dashMm * PT; // points per pattern unit
    const dash = def && patternLength(def.pat) * dk > 1 ? dashArray(def.pat, dk, 0) : null;
    c.push(`${cs} RG ${cs} rg ${n(lwMm * PT)} w ${dash ? `[${dash.a.map(n).join(" ")}] ${n(dash.off)} d` : "[] 0 d"}`);
    switch (e.type) {
      case "line": c.push(path([e.a, e.b], false) + " S"); break;
      case "poly": c.push(path(e.pts, e.closed) + " S"); break;
      case "circle": c.push(arcPath(e.c, e.r, 0, 360, true) + " S"); break;
      case "arc": c.push(arcPath(e.c, e.r, e.start, e.end, false) + " S"); break;
      case "point": c.push(path([P(e.p.x, e.p.y)], false) + ` ${n(X(e.p) + 0.5)} ${n(Y(e.p))} l S`); break;
      case "text": text(e.p, e.h, e.text, e.rot); break;
      case "dim": {
        const gd = dimGeom(e); const sg = Math.sign(e.off) || 1, ext = e.h * 0.6;
        c.push(path([e.a, P(gd.d1.x + gd.nx * ext * sg, gd.d1.y + gd.ny * ext * sg)], false) + " S", path([e.b, P(gd.d2.x + gd.nx * ext * sg, gd.d2.y + gd.ny * ext * sg)], false) + " S", path([gd.d1, gd.d2], false) + " S");
        for (const [p, dir] of [[gd.d1, 1], [gd.d2, -1]] as [Pt, number][]) { const a = gd.ang + (dir > 0 ? 0 : 180); c.push(path([p, polar(p, e.h * 1.2, a + 20), polar(p, e.h * 1.2, a - 20)], true) + " f"); }
        text(gd.textPos, e.h, fmtLen(gd.len), gd.textAng, true); break;
      }
      case "mesh": c.push(meshEdges(e).map(([a, b2]) => path([P(e.v[a][0], e.v[a][1]), P(e.v[b2][0], e.v[b2][1])], false)).join(" ") + " S"); break;
      case "hatch": {
        const outline = e.loops.map((l) => path(l, true)).join(" ");
        if (isWipeout(e)) c.push(`q 1 1 1 rg ${outline} f* Q`);
        else if (e.pattern.toUpperCase() === "SOLID") c.push(outline + " f*");
        else { c.push("q [] 0 d 0.25 w " + outline + " W* n"); for (const [a, bb] of patternSegments(e)) c.push(path([a, bb], false) + " S"); c.push("Q"); }
        break;
      }
    }
  }
  c.push("[] 0 d");
}

/** Assemble a one-page PDF (page size in mm) around a content stream. */
function pdfFile(pw: number, ph: number, content: string) {
  const objs = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${n(pw * PT)} ${n(ph * PT)}] /Resources << /Font << /F1 4 0 R /F2 5 0 R >> >> /Contents 6 0 R >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>",
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
  ];
  let pdf = "%PDF-1.4\n"; const offs: number[] = [];
  objs.forEach((o, i) => { offs.push(pdf.length); pdf += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = pdf.length;
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n` + offs.map((o) => String(o).padStart(10, "0") + " 00000 n \n").join("");
  pdf += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return pdf;
}

/** Plot model space on a sheet with Linea's simple title strip. */
export function plotPDF(dwg: Drawing, opts: PlotOptions = {}): { pdf: string; info: string } {
  if (opts.layout) { const L = dwg.layout(opts.layout); if (!L) throw new Error(`plot: no layout called ${opts.layout}`); return plotLayout(dwg, L); }
  useBlocks(dwg); // block extents need this drawing's blocks, before bbox below
  const all = dwg.modelEntities(), area = opts.area ?? "extents";
  let ents = all.filter((e) => plots(dwg, e));
  let b: Box | null;
  if (area === "extents") b = bbox(ents);
  else {
    if (!opts.window) throw new Error(area === "display" ? "plot display: only the Linea app knows what is on screen; use extents or window X0,Y0 X1,Y1" : "plot window: give two corners");
    b = opts.window; const W = b; // keep objects that reach into the window; the rest is clipped away on paper
    ents = ents.filter((e) => { const q = bbox([e]); return !!q && q.x1 >= W.x0 && q.x0 <= W.x1 && q.y1 >= W.y0 && q.y0 <= W.y1; });
  }
  if (!ents.length) { // an empty sheet helps no one: say why instead
    const hidden = all.filter((e) => !plots(dwg, e)).length;
    throw new Error(!all.length ? "plot: the drawing is empty" : area !== "extents" && hidden < all.length ? "plot: nothing in that area. Zoom to the drawing or plot extents" : `plot: nothing to print. ${hidden} objects are on layers that are off or set to No plot (Layers panel)`);
  }
  b = b ?? { x0: 0, y0: 0, x1: 100, y1: 100 };
  const w = b.x1 - b.x0 || 1, h = b.y1 - b.y0 || 1;
  let [pw, ph] = PAPERS[opts.paper ?? "A3"] ?? PAPERS.A3;
  const orient = opts.orientation ?? "auto";
  if (orient === "landscape" || (orient === "auto" && w > h)) [pw, ph] = [ph, pw];
  const margin = 10, tb = 14; // mm; title block strip at the bottom
  const areaW = pw - 2 * margin, areaH = ph - 2 * margin - tb;
  const mmPerUnit = UNIT_MM[dwg.units] ?? 1;
  let k: number; // paper mm per drawing unit
  let scaleLabel: string;
  if (opts.scale === undefined || opts.scale === "fit") { k = Math.min(areaW / w, areaH / h); scaleLabel = `${kLabel(k, dwg.units)} (fit)`; }
  else { k = mmPerUnit / opts.scale; scaleLabel = `1:${opts.scale}`; }
  const cx = (b.x0 + b.x1) / 2, cy = (b.y0 + b.y1) / 2;
  const ox = margin + areaW / 2, oy = margin + tb + areaH / 2;
  const c: string[] = ["1 J 1 j"];
  // Model space plots with LTSCALE as is: a pattern unit is a drawing unit.
  const X = (p: Pt) => ((p.x - cx) * k + ox) * PT, Y = (p: Pt) => ((p.y - cy) * k + oy) * PT;
  // Clip to the printable area, and to the window when there is one, so nothing spills over the frame or title strip.
  const clip = area === "extents" ? { x0: margin, y0: margin + tb, x1: pw - margin, y1: ph - margin } : { x0: Math.max(margin, (b.x0 - cx) * k + ox), y0: Math.max(margin + tb, (b.y0 - cy) * k + oy), x1: Math.min(pw - margin, (b.x1 - cx) * k + ox), y1: Math.min(ph - margin, (b.y1 - cy) * k + oy) };
  c.push(`q ${n(clip.x0 * PT)} ${n(clip.y0 * PT)} ${n((clip.x1 - clip.x0) * PT)} ${n((clip.y1 - clip.y0) * PT)} re W n`);
  emitEntities(c, dwg, ents, { X, Y, k, dashMm: k });
  c.push("Q");
  // Frame and title block
  const fr = (x: number, y: number) => `${n(x * PT)} ${n(y * PT)}`;
  c.push("0 0 0 RG 0 0 0 rg 0.6 w", `${fr(margin / 2, margin / 2)} ${n((pw - margin) * PT)} ${n((ph - margin) * PT)} re S`);
  c.push(`${fr(margin / 2, margin / 2 + tb)} m ${fr(pw - margin / 2, margin / 2 + tb)} l S`);
  const title = opts.title ?? "Untitled";
  c.push(`BT /F2 11 Tf ${fr(margin, margin / 2 + tb / 2 - 1)} Td ${pdfStr(title)} Tj ET`);
  c.push(`BT /F1 8 Tf ${fr(pw / 2, margin / 2 + tb / 2 - 1)} Td ${pdfStr(`Scale ${scaleLabel}   Units ${dwg.units}   ${opts.paper ?? "A3"}`)} Tj ET`);
  c.push(`BT /F1 7 Tf ${fr(pw - margin - 38, margin / 2 + tb / 2 - 1)} Td ${pdfStr("Drawn in Linea")} Tj ET`);
  return { pdf: pdfFile(pw, ph, c.join("\n")), info: `${area}, ${opts.paper ?? "A3"} ${pw > ph ? "landscape" : "portrait"}, scale ${scaleLabel}` };
}

/** Plot a layout at 1:1 on its own sheet: viewports show model space at their scales, clipped to their frames. */
export function plotLayout(dwg: Drawing, L: Layout): { pdf: string; info: string } {
  const pu = L.pu ?? 1, ox = L.ox ?? 0, oy = L.oy ?? 0;
  const pw = L.w * pu, ph = L.h * pu; // mm
  const PX = (p: Pt) => (p.x - ox) * pu * PT, PY = (p: Pt) => (p.y - oy) * pu * PT;
  const paperEnts = dwg.spaceEntities(L.name), model = dwg.modelEntities();
  const c: string[] = ["1 J 1 j"];
  const vps = paperEnts.filter((e) => e.type === "vport") as Extract<Entity, { type: "vport" }>[];
  for (const v of vps) {
    const r = vportRing(v);
    c.push(`q ${n(PX(r[0]))} ${n(PY(r[0]))} ${n(v.w * pu * PT)} ${n(v.h * pu * PT)} re W n`);
    // model point -> paper point: c + (m - view) * k. Linetypes scale with the paper (PSLTSCALE 1).
    const toPaper = (m: Pt) => P(v.c.x + (m.x - v.view.x) * v.k, v.c.y + (m.y - v.view.y) * v.k);
    emitEntities(c, dwg, model, { X: (m) => PX(toPaper(m)), Y: (m) => PY(toPaper(m)), k: v.k * pu, dashMm: pu });
    c.push("Q");
  }
  emitEntities(c, dwg, paperEnts, { X: PX, Y: PY, k: pu, dashMm: pu });
  for (const v of vps) { // frames last, unless their layer is off or set not to plot
    if (!plots(dwg, v)) continue;
    const col = aciColor(v.color ?? dwg.layer(v.layer).color), [r, g, b] = rgb(LIGHT.includes(col) ? "#000000" : col);
    const q = vportRing(v); c.push(`${n(r)} ${n(g)} ${n(b)} RG 0.5 w ${q.map((p, i) => `${n(PX(p))} ${n(PY(p))} ${i ? "l" : "m"}`).join(" ")} h S`);
  }
  const scales = [...new Set(vps.map((v) => kLabel(v.k * pu, dwg.units)))].join(", ");
  return { pdf: pdfFile(pw, ph, c.join("\n")), info: `layout ${L.name}, ${L.paper} ${pw > ph ? "landscape" : "portrait"} at 1:1${scales ? `, viewports ${scales}` : ""}` };
}
