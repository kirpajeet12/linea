// Linea app shell: canvas renderer, interactive tools, panels, Claude bridge client.
import { Drawing, Entity, Pt, P, dist, mid, deg, rad, polar, arc3, bbox, hitDist, snapPoints, transform, dimGeom, aciColor, norm360 } from "./model";
import { readDXF, writeDXF, fmtLen } from "./dxf";
import { runLine, runScript, parsePoint, HELP, CmdContext } from "./commands";
import { SAMPLE } from "./sample";
import { CLAUDE_PROMPT } from "./prompt";
import { trimAt, extendAt, offsetAt, filletAt, explode, boundaryAt, pickEntity } from "./edit";
import { patternSegments, normPattern, patternNames, PATTERNS, isWipeout } from "./hatch";
import { plotPDF, parsePlotArgs, PAPERS, PlotOptions } from "./pdf";
import { openDWG } from "./dwg";
import { licenseGate } from "./license-ui";
import { LineaLisp, InputRequest, InputAnswer } from "./lisp-cad";
import { LispError } from "./lisp";
import { EXAMPLES_LSP } from "./lisp-examples";
import type { Hatch, Mesh, Insert, BlockDef } from "./model";
import { meshEdges, arcPts, flatten, flatInsert, attribsFor, useBlocks, blocksChanged } from "./model";
import { MODEL, vportRing, scaleLabel, parseScale, Layout, Vport } from "./model";
import { isContinuous, standardLinetype, dashArray, patternLength, DEFAULT_LW, LINEWEIGHTS, STANDARD_LINETYPES } from "./linetype";
import { newLayout } from "./layout";
import { plotLayout } from "./pdf";
import { writeDXF2000 } from "./dxf2000";
import { useLinetype, lwName } from "./commands";
import { LineaAssistant, MODELS, Effort } from "./assistant";

const $ = <T extends HTMLElement = HTMLElement>(s: string) => document.querySelector(s) as T;
const cv = $<HTMLCanvasElement>("#cv"); const g = cv.getContext("2d")!;
const dwg = new Drawing();
const sel = new Set<number>();
const ctx: CmdContext = { dwg, last: P(0, 0), selection: sel, zoomExtents: () => zoomExtents() };

// ---------- view ----------
const view = { x: 0, y: 0, s: 1 }; // world center + pixels per unit
type V3 = [number, number, number];
type ViewName = "top" | "front" | "right" | "se" | "sw";
let view3d: ViewName = "top";
const norm3 = (v: V3): V3 => { const l = Math.hypot(...v) || 1; return [v[0] / l, v[1] / l, v[2] / l]; };
function basis(v: ViewName): { x: V3; y: V3; d: V3 } {
  const d: V3 = norm3(({ top: [0, 0, 1], front: [0, -1, 0], right: [1, 0, 0], se: [1, -1, 1], sw: [-1, -1, 1] } as Record<ViewName, V3>)[v]);
  if (v === "top") return { x: [1, 0, 0], y: [0, 1, 0], d };
  const x = norm3([-d[1], d[0], 0]); const y: V3 = [d[1] * x[2] - d[2] * x[1], d[2] * x[0] - d[0] * x[2], d[0] * x[1] - d[1] * x[0]];
  return { x, y, d };
}
let B = basis("top");
const dot3 = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const proj = (q: V3) => P(dot3(q, B.x), dot3(q, B.y));
let W = 0, H = 0, dpr = 1;
const toS = (p: Pt) => P((p.x - view.x) * view.s + W / 2, H / 2 - (p.y - view.y) * view.s);
const toW = (sx: number, sy: number) => P((sx - W / 2) / view.s + view.x, (H / 2 - sy) / view.s + view.y);

function resize() {
  const r = cv.getBoundingClientRect(); dpr = window.devicePixelRatio || 1; W = r.width; H = r.height;
  cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); draw();
}
function projectedBBox() {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  const add = (q: V3) => { const p = proj(q); x0 = Math.min(x0, p.x); y0 = Math.min(y0, p.y); x1 = Math.max(x1, p.x); y1 = Math.max(y1, p.y); };
  for (const e of flatten(dwg.entities.filter((x) => layerShown(x.layer)))) { if (!layerShown(e.layer)) continue; if (e.type === "mesh") e.v.forEach(add); else for (const l of polylinesOf(e)) l.forEach((p) => add([p.x, p.y, 0])); }
  return isFinite(x0) ? { x0, y0, x1, y1 } : null;
}
function zoomExtents() {
  const L = dwg.layout();
  const b = L ? { x0: L.ox ?? 0, y0: L.oy ?? 0, x1: (L.ox ?? 0) + L.w, y1: (L.oy ?? 0) + L.h } : view3d === "top" ? bbox(dwg.entities.filter((e) => dwg.layer(e.layer).visible)) : projectedBBox();
  if (!b) { view.x = 0; view.y = 0; view.s = Math.min(W, H) / 1000 || 1; draw(); return; }
  const w = Math.max(b.x1 - b.x0, 1e-6), h = Math.max(b.y1 - b.y0, 1e-6);
  view.s = Math.min((W * 0.88) / w, (H * 0.88) / h); view.x = (b.x0 + b.x1) / 2; view.y = (b.y0 + b.y1) / 2; draw();
}

// ---------- state ----------
type Tool = "select" | "line" | "pline" | "rect" | "circle" | "arc" | "text" | "dim" | "move" | "copy" | "measure" | "pan" | "trim" | "extend" | "offset" | "fillet" | "hatch" | "insert" | "blockbase";
let insertName = "", newBlockName = "";
let offsetDist = 10, filletR = 5, hatchPat = "ANSI31", hatchScale = 0; // 0 = automatic scale
let firstPick: Pt | null = null;
let tool: Tool = "select";
let pts: Pt[] = [];           // clicked points for the active tool
let cursor = P(0, 0);         // world cursor after snap/ortho
let rawCursor = P(0, 0);
let snapHit: { p: Pt; kind: string } | null = null;
let hover: number | null = null;
let boxStart: { x: number; y: number } | null = null; let boxEnd = { x: 0, y: 0 };
let panning: { x: number; y: number; vx: number; vy: number } | null = null;
let spaceDown = false;
const toggles = { snap: true, grid: true, ortho: false, lwt: true };
let awaitingText: Pt | null = null;
let fileName = "Untitled.dxf";

// ---------- rendering ----------
const LIGHT = new Set(["#e8ecf2", "#ffffff", "#dadfe6", "#c0c4cc", "#babfc6"]);
function colorOf(e: Entity) { const c = aciColor(e.color ?? dwg.layer(e.layer).color); return dwg.space !== MODEL && LIGHT.has(c) ? "#16191d" : c; }

// ---------- linetypes and lineweights on screen ----------
let dashPx = 1;            // screen pixels per linetype pattern unit (paper units in layouts: PSLTSCALE)
let lwPxPerMm = 96 / 25.4; // screen pixels per mm of lineweight (real paper size in layouts)
function lineStyle(e: Entity) {
  const L = dwg.layer(e.layer);
  const mm = e.lw ?? L.lw; const lw = toggles.lwt ? Math.max(1, (mm === undefined || mm < 0 ? DEFAULT_LW : mm) * lwPxPerMm) : 1;
  const name = e.lt ?? L.lt; if (isContinuous(name)) return { lw, dash: null };
  const def = dwg.linetype(name) ?? standardLinetype(name!, dwg.units); if (!def) return { lw, dash: null };
  const k = dwg.ltscale * (e.lts ?? 1) * dashPx;
  if (patternLength(def.pat) * k < 4) return { lw, dash: null }; // too fine to see: solid, like AutoCAD
  return { lw, dash: dashArray(def.pat, k, 0), dots: def.pat.includes(0) };
}
/** Draw with the object's own linetype and lineweight. */
function drawStyled(e: Entity, color: string, hover = false) {
  const st = lineStyle(e);
  if (st.dash) { g.setLineDash(st.dash.a); g.lineDashOffset = st.dash.off; if (st.dots) g.lineCap = "round"; }
  drawEntity(e, color, st.lw + (hover ? 1.2 : 0));
  if (st.dash) { g.setLineDash([]); g.lineDashOffset = 0; g.lineCap = "butt"; }
}
/** Draw the visible objects with their linetypes and lineweights; returns the selected ones to highlight on top. */
function drawStyledAll(): Entity[] {
  const picked: Entity[] = [];
  for (const e of dwg.entities) {
    if (!dwg.layer(e.layer).visible) continue;
    if (sel.has(e.id)) { picked.push(e); continue; }
    drawStyled(e, colorOf(e), hover === e.id);
  }
  return picked;
}
const bgNow = () => (dwg.space === MODEL ? BG : "#ffffff");

function gridStep() {
  const target = 40 / view.s; const p = Math.pow(10, Math.floor(Math.log10(target)));
  for (const m of [1, 2, 5, 10]) if (p * m >= target) return p * m; return p * 10;
}

const layerShown = (name: string) => dwg.layers.find((l) => l.name === name)?.visible ?? true;
/** byObj: draw a block's pieces in their own colours (otherwise all in `color`, e.g. selected). */
function drawEntity(e: Entity, color: string, width = 1, byObj = false) {
  g.strokeStyle = color; g.fillStyle = color; g.lineWidth = width;
  switch (e.type) {
    case "insert": {
      for (const x of flatInsert(e)) if (layerShown(x.layer)) drawEntity(x, byObj ? colorOf(x) : color, width);
      if (width > 1 || !byObj) { const s = toS(e.p); g.strokeStyle = color; g.lineWidth = 1; g.strokeRect(s.x - 3, s.y - 3, 6, 6); }
      break;
    }
    case "line": { const a = toS(e.a), b = toS(e.b); g.beginPath(); g.moveTo(a.x, a.y); g.lineTo(b.x, b.y); g.stroke(); break; }
    case "circle": { const c = toS(e.c); g.beginPath(); g.arc(c.x, c.y, Math.max(e.r * view.s, 0.5), 0, Math.PI * 2); g.stroke(); break; }
    case "arc": { const c = toS(e.c); g.beginPath(); g.arc(c.x, c.y, Math.max(e.r * view.s, 0.5), -rad(e.start), -rad(e.end), true); g.stroke(); break; }
    case "poly": {
      if (!e.pts.length) break; g.beginPath(); const s0 = toS(e.pts[0]); g.moveTo(s0.x, s0.y);
      for (const p of e.pts.slice(1)) { const s = toS(p); g.lineTo(s.x, s.y); } if (e.closed) g.closePath(); g.stroke(); break;
    }
    case "vport": { const r = vportRing(e).map(toS); g.beginPath(); r.forEach((q, i) => (i ? g.lineTo(q.x, q.y) : g.moveTo(q.x, q.y))); g.closePath(); g.stroke(); break; }
    case "point": { const s = toS(e.p); g.beginPath(); g.moveTo(s.x - 3, s.y); g.lineTo(s.x + 3, s.y); g.moveTo(s.x, s.y - 3); g.lineTo(s.x, s.y + 3); g.stroke(); break; }
    case "text": drawText(e.p, e.h, e.att ? e.att.tag : e.text, e.rot, color); break;
    case "mesh": {
      g.beginPath();
      for (const [a, b] of meshEdges(e)) { const s1 = toS(P(e.v[a][0], e.v[a][1])), s2 = toS(P(e.v[b][0], e.v[b][1])); g.moveTo(s1.x, s1.y); g.lineTo(s2.x, s2.y); }
      g.globalAlpha *= 0.85; g.stroke(); g.globalAlpha = 1; break;
    }
    case "hatch": {
      g.beginPath();
      for (const l of e.loops) l.forEach((p, i) => { const s = toS(p); i ? g.lineTo(s.x, s.y) : g.moveTo(s.x, s.y); }), g.closePath();
      if (isWipeout(e)) { g.save(); g.fillStyle = bgNow(); g.fill("evenodd"); if (width > 1) g.stroke(); g.restore(); break; }
      const fam = PATTERNS[normPattern(e.pattern)];
      const tooDense = fam.length && Math.min(...fam.map((f) => f.s)) * e.scale * view.s < 2.5;
      if (!fam.length || tooDense) { g.save(); g.globalAlpha *= fam.length ? 0.25 : 0.45; g.fill("evenodd"); g.restore(); break; }
      g.save(); g.clip("evenodd"); g.lineWidth = 1; g.setLineDash([]); g.beginPath();
      let segs = hatchCache.get(e); if (!segs) { segs = patternSegments(e); hatchCache.set(e, segs); }
      for (const [a, b] of segs) { const s1 = toS(a), s2 = toS(b); g.moveTo(s1.x, s1.y); g.lineTo(s2.x, s2.y); }
      g.stroke(); g.restore(); break;
    }
    case "dim": {
      const d = dimGeom(e); const sg = Math.sign(e.off) || 1; const ext = e.h * 0.6;
      const seg = (a: Pt, b: Pt) => { const s1 = toS(a), s2 = toS(b); g.beginPath(); g.moveTo(s1.x, s1.y); g.lineTo(s2.x, s2.y); g.stroke(); };
      seg(e.a, P(d.d1.x + d.nx * ext * sg, d.d1.y + d.ny * ext * sg)); seg(e.b, P(d.d2.x + d.nx * ext * sg, d.d2.y + d.ny * ext * sg)); seg(d.d1, d.d2);
      for (const [p, dir] of [[d.d1, 1], [d.d2, -1]] as [Pt, number][]) {
        const a = rad(d.ang) + (dir > 0 ? 0 : Math.PI); const t = e.h * 1.2;
        const s = toS(p), q1 = toS(polar(p, t, deg(a + 0.35))), q2 = toS(polar(p, t, deg(a - 0.35)));
        g.beginPath(); g.moveTo(s.x, s.y); g.lineTo(q1.x, q1.y); g.lineTo(q2.x, q2.y); g.closePath(); g.fill();
      }
      drawText(d.textPos, e.h, fmtLen(d.len), d.textAng, color, true); break;
    }
  }
}
const hatchCache = new WeakMap<Hatch, [Pt, Pt][]>();
const BG = "#0d1014";
function drawText(p: Pt, h: number, text: string, rot: number, color: string, center = false) {
  const px = h * view.s; if (px < 2) return; const s = toS(p);
  g.save(); g.translate(s.x, s.y); g.rotate(-rad(rot)); g.fillStyle = color;
  g.font = `${px}px ui-sans-serif, system-ui, sans-serif`; g.textBaseline = "alphabetic"; g.textAlign = center ? "center" : "left";
  g.fillText(text, 0, 0); g.restore();
}

function draw() {
  const sheet = dwg.layout();
  g.setTransform(dpr, 0, 0, dpr, 0, 0); g.fillStyle = sheet ? "#2b3038" : BG; g.fillRect(0, 0, W, H);
  if (view3d !== "top" && !sheet) { draw3D(); return; }
  dashPx = view.s; lwPxPerMm = sheet ? view.s / (sheet.pu ?? 1) : 96 / 25.4;
  if (sheet) drawSheet(sheet);
  else if (toggles.grid) {
    const st = gridStep(); const tl = toW(0, 0), br = toW(W, H);
    g.lineWidth = 1;
    for (const major of [false, true]) {
      const step = major ? st * 5 : st; g.strokeStyle = major ? "#1f2630" : "#161b22"; g.beginPath();
      for (let x = Math.floor(tl.x / step) * step; x <= br.x; x += step) { const sx = Math.round(toS(P(x, 0)).x) + 0.5; g.moveTo(sx, 0); g.lineTo(sx, H); }
      for (let y = Math.floor(br.y / step) * step; y <= tl.y; y += step) { const sy = Math.round(toS(P(0, y)).y) + 0.5; g.moveTo(0, sy); g.lineTo(W, sy); }
      g.stroke();
    }
    const o = toS(P(0, 0)); g.strokeStyle = "#7a3a1a"; g.beginPath(); g.moveTo(o.x, 0); g.lineTo(o.x, H); g.moveTo(0, o.y); g.lineTo(W, o.y); g.stroke();
  }
  for (const e of drawStyledAll()) {
    if (!dwg.layer(e.layer).visible) continue;
    const isSel = sel.has(e.id), isHover = hover === e.id;
    if (isSel) { g.setLineDash([6, 4]); drawEntity(e, "#3fb6ff", 1.6); g.setLineDash([]); }
    else drawEntity(e, colorOf(e), isHover ? 2.2 : 1, true);
  }
  drawPreview(); drawLispPreview();
  if (snapHit) {
    const s = toS(snapHit.p); g.strokeStyle = "#39d98a"; g.lineWidth = 1.5; g.beginPath();
    if (snapHit.kind === "mid") { g.moveTo(s.x, s.y - 7); g.lineTo(s.x + 7, s.y + 5); g.lineTo(s.x - 7, s.y + 5); g.closePath(); }
    else if (snapHit.kind === "center") g.arc(s.x, s.y, 6, 0, Math.PI * 2);
    else if (snapHit.kind === "grid") { g.moveTo(s.x - 4, s.y); g.lineTo(s.x + 4, s.y); g.moveTo(s.x, s.y - 4); g.lineTo(s.x, s.y + 4); }
    else g.rect(s.x - 5, s.y - 5, 10, 10);
    g.stroke();
  }
  if (boxStart) {
    const crossing = boxEnd.x < boxStart.x;
    g.fillStyle = crossing ? "#39d98a18" : "#3fb6ff18"; g.strokeStyle = crossing ? "#39d98a" : "#3fb6ff"; g.setLineDash(crossing ? [5, 4] : []);
    g.fillRect(boxStart.x, boxStart.y, boxEnd.x - boxStart.x, boxEnd.y - boxStart.y); g.strokeRect(boxStart.x, boxStart.y, boxEnd.x - boxStart.x, boxEnd.y - boxStart.y); g.setLineDash([]);
  }
}

/** Paper-space sheet: the white page, then each viewport's view of model space, clipped to its frame. */
function drawSheet(L: Layout) {
  const a = toS(P(L.ox ?? 0, L.oy ?? 0)), b = toS(P((L.ox ?? 0) + L.w, (L.oy ?? 0) + L.h));
  g.fillStyle = "#0006"; g.fillRect(a.x + 5, b.y + 5, b.x - a.x, a.y - b.y);
  g.fillStyle = "#ffffff"; g.fillRect(a.x, b.y, b.x - a.x, a.y - b.y);
  const S = view.s, keep = { ...view }, model = dwg.modelEntities();
  for (const v of dwg.entities) {
    if (v.type !== "vport") continue;
    const r = vportRing(v).map(toS);
    g.save(); g.beginPath(); g.rect(r[0].x, r[2].y, r[1].x - r[0].x, r[0].y - r[2].y); g.clip();
    // model point m lands at paper c + (m - view) * k
    view.s = S * v.k; view.x = v.view.x - (v.c.x - keep.x) / v.k; view.y = v.view.y - (v.c.y - keep.y) / v.k;
    dashPx = S; // linetypes keep their paper size in every viewport (PSLTSCALE 1)
    for (const e of model) if (dwg.layer(e.layer).visible) drawStyled(e, colorOf(e));
    Object.assign(view, keep); dashPx = S; g.restore();
  }
}

/** Plain 2D outlines of an entity (for 3D views and extents). */
function polylinesOf(e: Entity): Pt[][] {
  switch (e.type) {
    case "line": return [[e.a, e.b]];
    case "circle": { const p = arcPts(e.c, e.r, 0, 360, true); return [[...p, p[0]]]; }
    case "arc": return [arcPts(e.c, e.r, e.start, e.end)];
    case "poly": return [e.closed ? [...e.pts, e.pts[0]] : e.pts];
    case "hatch": return e.loops.map((l) => [...l, l[0]]);
    case "dim": { const g2 = dimGeom(e); return [[e.a, g2.d1, g2.d2, e.b]]; }
    case "point": return [[e.p, e.p]];
    case "text": return [];
    case "mesh": return [];
    case "insert": return flatInsert(e).flatMap(polylinesOf);
    case "vport": { const r = vportRing(e); return [[...r, r[0]]]; }
  }
}
/** Shaded 3D view: meshes as lit faces (far to near), flat geometry on the ground plane. */
function draw3D() {
  const light = norm3([0.4, -0.3, 0.85]);
  const faces: { pts: Pt[]; depth: number; col: [number, number, number]; shade: number }[] = [];
  g.lineWidth = 1;
  for (const e of flatten(dwg.entities.filter((x) => layerShown(x.layer)))) {
    if (!layerShown(e.layer)) continue;
    const css = colorOf(e);
    if (e.type !== "mesh") {
      g.strokeStyle = sel.has(e.id) ? "#3fb6ff" : css; g.beginPath();
      for (const l of polylinesOf(e)) l.forEach((p, i) => { const s2 = toS(proj([p.x, p.y, 0])); i ? g.lineTo(s2.x, s2.y) : g.moveTo(s2.x, s2.y); });
      g.stroke(); continue;
    }
    const rgb = cssRGB(css);
    for (const f of e.f) {
      const vs = f.map((i) => e.v[i]);
      if (f.length === 2) { faces.push({ pts: vs.map(proj), depth: (dot3(vs[0], B.d) + dot3(vs[1], B.d)) / 2, col: rgb, shade: -1 }); continue; }
      let nx = 0, ny = 0, nz = 0;
      for (let i = 0; i < vs.length; i++) { const a = vs[i], b = vs[(i + 1) % vs.length]; nx += (a[1] - b[1]) * (a[2] + b[2]); ny += (a[2] - b[2]) * (a[0] + b[0]); nz += (a[0] - b[0]) * (a[1] + b[1]); }
      const n = norm3([nx, ny, nz]);
      faces.push({ pts: vs.map(proj), depth: vs.reduce((t, q) => t + dot3(q, B.d), 0) / vs.length, col: rgb, shade: 0.35 + 0.65 * Math.abs(dot3(n, light)) });
    }
  }
  faces.sort((a, b) => a.depth - b.depth);
  for (const f of faces) {
    g.beginPath(); f.pts.forEach((p, i) => { const s2 = toS(p); i ? g.lineTo(s2.x, s2.y) : g.moveTo(s2.x, s2.y); });
    if (f.shade < 0) { g.strokeStyle = `rgb(${f.col.join(",")})`; g.stroke(); continue; }
    g.closePath(); g.fillStyle = `rgb(${f.col.map((c) => Math.round(c * f.shade)).join(",")})`; g.fill();
    g.strokeStyle = `rgba(0,0,0,0.25)`; g.stroke();
  }
  // axis tripod
  const o = P(46, H - 46);
  for (const [v, c, t] of [[[1, 0, 0], "#ff5d5d", "X"], [[0, 1, 0], "#39d98a", "Y"], [[0, 0, 1], "#3fb6ff", "Z"]] as [V3, string, string][]) {
    const p = proj(v); g.strokeStyle = c; g.fillStyle = c; g.beginPath(); g.moveTo(o.x, o.y); g.lineTo(o.x + p.x * 28, o.y - p.y * 28); g.stroke();
    g.font = "11px sans-serif"; g.fillText(t, o.x + p.x * 34 - 3, o.y - p.y * 34 + 4);
  }
}
const cssRGB = (css: string): [number, number, number] => {
  if (css.startsWith("#")) { const n = parseInt(css.slice(1), 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; }
  const m = css.match(/hsl\(([\d.]+)/); const h = Number(m?.[1] ?? 0) / 60, c = 0.75 * 0.8, x = c * (1 - Math.abs((h % 2) - 1)), add = 0.6 - c / 2;
  const [r, gg, b] = h < 1 ? [c, x, 0] : h < 2 ? [x, c, 0] : h < 3 ? [0, c, x] : h < 4 ? [0, x, c] : h < 5 ? [x, 0, c] : [c, 0, x];
  return [r + add, gg + add, b + add].map((v) => Math.round(v * 255)) as [number, number, number];
};
function setView3d(v: ViewName) {
  view3d = v; B = basis(v);
  document.querySelectorAll<HTMLButtonElement>("[data-view]").forEach((b) => b.classList.toggle("on", b.dataset.view === v));
  if (v !== "top") { setTool("select"); $("#hint").textContent = "3D view: drag with the middle mouse or Space to pan, scroll to zoom. Switch to Top to edit."; }
  zoomExtents();
}
document.querySelectorAll<HTMLButtonElement>("[data-view]").forEach((b) => b.addEventListener("click", () => setView3d(b.dataset.view as ViewName)));

function drawPreview() {
  if (tool === "insert" && dwg.blocks[insertName]) { g.globalAlpha = 0.7; drawEntity(previewInsert(cursor), "#ff8a3d"); g.globalAlpha = 1; return; }
  if (!pts.length && tool !== "text") return;
  const c = cursor; const col = "#ff8a3d"; g.setLineDash([]);
  const L = (a: Pt, b: Pt) => drawEntity({ id: -1, layer: "", type: "line", a, b }, col);
  switch (tool) {
    case "line": L(pts[pts.length - 1], c); break;
    case "pline": drawEntity({ id: -1, layer: "", type: "poly", pts: [...pts, c], closed: false }, col); break;
    case "rect": drawEntity({ id: -1, layer: "", type: "poly", pts: [pts[0], P(c.x, pts[0].y), c, P(pts[0].x, c.y)], closed: true }, col); break;
    case "circle": drawEntity({ id: -1, layer: "", type: "circle", c: pts[0], r: dist(pts[0], c) }, col); L(pts[0], c); break;
    case "arc": if (pts.length === 1) L(pts[0], c); else { const a = arc3(pts[0], pts[1], c); if (a) drawEntity({ id: -1, layer: "", type: "arc", ...a }, col); } break;
    case "dim": if (pts.length === 1) L(pts[0], c); else drawEntity({ id: -1, layer: "", type: "dim", a: pts[0], b: pts[1], off: dimOffset(pts[0], pts[1], c), h: dimH(pts[0], pts[1]) }, col); break;
    case "measure": L(pts[0], c); drawText(mid(pts[0], c), 14 / view.s, `${fmtLen(dist(pts[0], c))}  ∠${fmtLen(norm360(deg(Math.atan2(c.y - pts[0].y, c.x - pts[0].x))))}°`, 0, col, true); break;
    case "move": case "copy": {
      const d = P(c.x - pts[0].x, c.y - pts[0].y); L(pts[0], c);
      g.globalAlpha = 0.6; for (const id of sel) { const e = dwg.get(id); if (e) drawEntity(transform(e, (p) => P(p.x + d.x, p.y + d.y)), col); } g.globalAlpha = 1; break;
    }
  }
}
const dimOffset = (a: Pt, b: Pt, c: Pt) => { const L = dist(a, b) || 1; return (-(b.y - a.y) * (c.x - a.x) + (b.x - a.x) * (c.y - a.y)) / L; };
const dimH = (a: Pt, b: Pt) => Math.max(dist(a, b) / 40, 12 / view.s);

function previewInsert(p: Pt): Insert {
  const ins = { p, sx: 1, sy: 1, rot: 0 };
  return { id: -1, layer: dwg.current, type: "insert", name: insertName, ...ins, attribs: attribsFor(dwg.blocks[insertName], ins) };
}

// ---------- snapping ----------
function updateCursor(sx: number, sy: number) {
  rawCursor = toW(sx, sy); let p = rawCursor; snapHit = null;
  if (toggles.snap && (lispWantsPoint() || (tool !== "select" && tool !== "pan"))) {
    const tol = 12 / view.s; let best = tol;
    for (const e of dwg.entities) {
      if (!dwg.layer(e.layer).visible) continue;
      for (const sp of snapPoints(e)) { const d = dist(sp.p, rawCursor); if (d < best) { best = d; snapHit = sp; } }
    }
    if (!snapHit && toggles.grid) { const st = gridStep() / 2; const gp = P(Math.round(rawCursor.x / st) * st, Math.round(rawCursor.y / st) * st); if (dist(gp, rawCursor) < 6 / view.s) snapHit = { p: gp, kind: "grid" }; }
    if (snapHit) p = snapHit.p;
  }
  const anchor = lispWantsPoint() ? lispReq!.req.base ?? undefined : pts[pts.length - 1];
  if (anchor && !snapHit && (toggles.ortho || shiftDown) && (lispWantsPoint() || ["line", "pline", "rect", "dim", "move", "copy", "measure"].includes(tool))) {
    p = Math.abs(p.x - anchor.x) > Math.abs(p.y - anchor.y) ? P(p.x, anchor.y) : P(anchor.x, p.y);
  }
  cursor = p;
  const rel = anchor ? `   Δ ${fmtLen(p.x - anchor.x)}, ${fmtLen(p.y - anchor.y)}  L ${fmtLen(dist(anchor, p))}` : "";
  $("#coords").textContent = `${fmtLen(p.x)}, ${fmtLen(p.y)}${rel}`;
}
let shiftDown = false;

function pick(p: Pt): number | null {
  const tol = 6 / view.s; let best = tol, id: number | null = null;
  for (let i = dwg.entities.length - 1; i >= 0; i--) {
    const e = dwg.entities[i]; const L = dwg.layer(e.layer); if (!L.visible || L.locked) continue;
    const d = hitDist(e, p); if (d < best) { best = d; id = e.id; }
  }
  return id;
}

// ---------- tools ----------
const PROMPTS: Record<Tool, string[]> = {
  select: ["Click objects or drag a box (right→left = crossing). Del deletes."],
  line: ["Line: first point", "Next point (Enter/right-click to finish)"],
  pline: ["Polyline: first point", "Next point (Enter to finish, type c to close)"],
  rect: ["Rectangle: first corner", "Opposite corner (or type w h)"],
  circle: ["Circle: center", "Radius (click or type a number)"],
  arc: ["Arc: start point", "Point on arc", "End point"],
  text: ["Text: insertion point"],
  dim: ["Dimension: first point", "Second point", "Dimension line position"],
  move: ["Move: base point", "Destination"],
  copy: ["Copy: base point", "Destination (keeps copying, Enter to stop)"],
  measure: ["Measure: first point", "Second point"],
  pan: ["Drag to pan. Scroll to zoom."],
  trim: ["Trim: click the pieces to cut away (Esc to stop)"],
  extend: ["Extend: click near the end to stretch (Esc to stop)"],
  offset: ["Offset: click the object (type a distance first)", "Side to offset to"],
  fillet: ["Fillet: click the first line (type a radius first)", "Click the second line"],
  hatch: ["Hatch: click inside a closed area (type a pattern or scale)"],
  insert: ["Insert: click where the block goes (Esc to stop)"],
  blockbase: ["Block: click the base point (the point you'll place it by)"],
};
function setTool(t: Tool) {
  if ((t === "move" || t === "copy") && !sel.size) { log("Select objects first, then Move/Copy.", true); t = "select"; }
  if (t === "insert" && !dwg.blocks[insertName]) { log("Pick a block in the Blocks tab first.", true); t = "select"; }
  if (t === "blockbase" && !sel.size) { log("Select the objects for the block first.", true); t = "select"; }
  tool = t; pts = []; awaitingText = null; firstPick = null;
  document.querySelectorAll<HTMLButtonElement>("#tools button").forEach((b) => b.classList.toggle("on", b.dataset.tool === t));
  cv.style.cursor = t === "pan" ? "grab" : t === "select" ? "default" : "crosshair";
  updatePrompt(); draw();
}
function updatePrompt() {
  const label = awaitingText ? "Text:" : tool === "select" ? "Command:" : tool === "insert" ? `Insert ${insertName}:` : (PROMPTS[tool][Math.min(pts.length, PROMPTS[tool].length - 1)]);
  $("#promptLabel").textContent = label.length > 46 ? label.split(" (")[0] + ":" : label;
  const extra = tool === "offset" ? `  ·  distance ${offsetDist}` : tool === "fillet" ? `  ·  radius ${filletR}` : tool === "hatch" ? `  ·  ${hatchPat}, scale ${hatchScale || "auto"}  (${patternNames.join(" ")})` : "";
  $("#hint").textContent = tool === "select" ? "" : PROMPTS[tool][Math.min(pts.length, PROMPTS[tool].length - 1)] + extra;
}

function commit(fn: () => void) { dwg.checkpoint(); fn(); changed(); }

const pickTol = () => 8 / view.s;
function report(r: { ok: boolean; msg: string }) { log(r.msg, !r.ok); }
function autoHatchScale() { const b = bbox(dwg.entities); if (!b) return 1; const target = Math.hypot(b.x1 - b.x0, b.y1 - b.y0) / 150; return roundNice(target / 3.175); }
function clickPoint(p: Pt) {
  ctx.last = p;
  switch (tool) {
    case "insert": {
      const ins = previewInsert(p); const { id: _id, ...rest } = ins;
      commit(() => dwg.add(rest)); const na = ins.attribs.length;
      log(`Placed ${insertName}${na ? ` (${na} attribute${na > 1 ? "s" : ""}: edit them in Properties)` : ""}`); break;
    }
    case "blockbase": {
      const r = runLine(ctx, `block "${newBlockName}" ${p.x},${p.y}`); report(r); changed(); setTool("select"); break;
    }
    case "trim": { dwg.checkpoint(); const r = trimAt(dwg, rawCursor, pickTol()); if (!r.ok) dwg.undo(); report(r); changed(); break; }
    case "extend": { dwg.checkpoint(); const r = extendAt(dwg, rawCursor, pickTol()); if (!r.ok) dwg.undo(); report(r); changed(); break; }
    case "offset":
      if (!firstPick) { if (pickEntity(dwg, rawCursor, pickTol(), ["line", "circle", "arc", "poly"])) { firstPick = rawCursor; pts = [rawCursor]; } else log("Offset: click a line, circle, arc or polyline", true); }
      else { dwg.checkpoint(); const r = offsetAt(dwg, offsetDist, firstPick, p, pickTol()); if (!r.ok) dwg.undo(); report(r); changed(); firstPick = null; pts = []; }
      break;
    case "fillet":
      if (!firstPick) { if (pickEntity(dwg, rawCursor, pickTol(), ["line"])) { firstPick = rawCursor; pts = [rawCursor]; } else log("Fillet: click a line", true); }
      else { dwg.checkpoint(); const r = filletAt(dwg, filletR, firstPick, rawCursor, pickTol()); if (!r.ok) dwg.undo(); report(r); changed(); firstPick = null; pts = []; }
      break;
    case "hatch": {
      const loops = boundaryAt(dwg, rawCursor); if (!loops) { log("Hatch: no closed outline around that point (closed polylines and circles count).", true); break; }
      commit(() => dwg.draw({ type: "hatch", loops, pattern: hatchPat, scale: hatchScale || autoHatchScale(), angle: 0, layer: dwg.current }));
      log(`Hatch ${hatchPat} added${loops.length > 1 ? ` with ${loops.length - 1} hole${loops.length > 2 ? "s" : ""}` : ""}`); break;
    }
    case "line": if (pts.length) commit(() => dwg.draw({ type: "line", a: pts[pts.length - 1], b: p })); pts.push(p); break;
    case "pline": pts.push(p); break;
    case "rect": if (!pts.length) pts.push(p); else { const a = pts[0]; commit(() => dwg.draw({ type: "poly", pts: [a, P(p.x, a.y), p, P(a.x, p.y)], closed: true })); pts = []; } break;
    case "circle": if (!pts.length) pts.push(p); else { const c = pts[0]; commit(() => dwg.draw({ type: "circle", c, r: dist(c, p) })); pts = []; } break;
    case "arc": if (pts.length < 2) pts.push(p); else { const a = arc3(pts[0], pts[1], p); if (a) commit(() => dwg.draw({ type: "arc", ...a })); else log("Those points are in a line.", true); pts = []; } break;
    case "text": awaitingText = p; ($("#cmd") as HTMLInputElement).focus(); break;
    case "dim": if (pts.length < 2) pts.push(p); else { const [a, b] = pts; commit(() => dwg.draw({ type: "dim", a, b, off: dimOffset(a, b, p), h: dimH(a, b) })); pts = []; } break;
    case "measure": if (!pts.length) pts.push(p); else { log(`Distance ${fmtLen(dist(pts[0], p))}, angle ${fmtLen(norm360(deg(Math.atan2(p.y - pts[0].y, p.x - pts[0].x))))}°, Δx ${fmtLen(p.x - pts[0].x)}, Δy ${fmtLen(p.y - pts[0].y)}`); pts = []; } break;
    case "move": case "copy": {
      if (!pts.length) { pts.push(p); break; }
      const d = P(p.x - pts[0].x, p.y - pts[0].y); const keep = tool === "copy";
      runLine(ctx, `${tool} ${d.x},${d.y}`); changed();
      if (!keep) setTool("select"); break;
    }
  }
  updatePrompt(); draw();
}
function finishTool() {
  if (tool === "pline" && pts.length >= 2) { const p = [...pts]; commit(() => dwg.draw({ type: "poly", pts: p, closed: false })); }
  pts = []; awaitingText = null; updatePrompt(); draw();
}

// ---------- events ----------
cv.addEventListener("contextmenu", (e) => e.preventDefault());
cv.addEventListener("mousedown", (e) => {
  const r = cv.getBoundingClientRect(); const sx = e.clientX - r.left, sy = e.clientY - r.top;
  if (e.button === 1 || tool === "pan" || spaceDown) { panning = { x: sx, y: sy, vx: view.x, vy: view.y }; cv.style.cursor = "grabbing"; e.preventDefault(); return; }
  if (lispReq && e.button === 2) { answerLisp(""); return; }
  if (lispReq && e.button === 0 && view3d === "top" && lispReq.req.kind !== "select") { updateCursor(sx, sy); lispClick(); return; }
  if (e.button === 2) { if (tool === "pline" && pts.length >= 2) finishTool(); else if (pts.length) { pts = []; updatePrompt(); draw(); } else setTool("select"); return; }
  if (view3d !== "top") { if (e.button === 0) { panning = { x: sx, y: sy, vx: view.x, vy: view.y }; cv.style.cursor = "grabbing"; } return; }
  updateCursor(sx, sy);
  if (tool === "select") {
    const id = pick(rawCursor);
    if (id !== null) { if (!e.shiftKey) sel.clear(); sel.has(id) && e.shiftKey ? sel.delete(id) : sel.add(id); showProps(); draw(); }
    else { boxStart = { x: sx, y: sy }; boxEnd = { x: sx, y: sy }; if (!e.shiftKey) { sel.clear(); showProps(); } }
    return;
  }
  clickPoint(cursor);
});
window.addEventListener("mousemove", (e) => {
  const r = cv.getBoundingClientRect(); const sx = e.clientX - r.left, sy = e.clientY - r.top;
  if (panning) { view.x = panning.vx - (sx - panning.x) / view.s; view.y = panning.vy + (sy - panning.y) / view.s; draw(); return; }
  if (boxStart) { boxEnd = { x: sx, y: sy }; draw(); return; }
  if (e.target !== cv || view3d !== "top") return;
  updateCursor(sx, sy);
  const h = tool === "select" || lispReq?.req.kind === "entity" ? pick(rawCursor) : null; hover = h;
  draw();
});
window.addEventListener("mouseup", () => {
  if (panning) { panning = null; cv.style.cursor = tool === "pan" ? "grab" : tool === "select" ? "default" : "crosshair"; return; }
  if (boxStart) {
    const a = toW(boxStart.x, boxStart.y), b = toW(boxEnd.x, boxEnd.y); const crossing = boxEnd.x < boxStart.x;
    const x0 = Math.min(a.x, b.x), x1 = Math.max(a.x, b.x), y0 = Math.min(a.y, b.y), y1 = Math.max(a.y, b.y);
    if (Math.abs(boxEnd.x - boxStart.x) + Math.abs(boxEnd.y - boxStart.y) > 4) {
      for (const e of dwg.entities) {
        const L = dwg.layer(e.layer); if (!L.visible || L.locked) continue; const bb = bbox([e])!;
        const inside = bb.x0 >= x0 && bb.x1 <= x1 && bb.y0 >= y0 && bb.y1 <= y1;
        const touches = bb.x1 >= x0 && bb.x0 <= x1 && bb.y1 >= y0 && bb.y0 <= y1;
        if (inside || (crossing && touches)) sel.add(e.id);
      }
    }
    boxStart = null; showProps(); draw();
  }
});
cv.addEventListener("wheel", (e) => {
  e.preventDefault(); const r = cv.getBoundingClientRect(); const sx = e.clientX - r.left, sy = e.clientY - r.top;
  const before = toW(sx, sy); const k = Math.exp(-e.deltaY * 0.0015); view.s = Math.min(Math.max(view.s * k, 1e-6), 1e6);
  const after = toW(sx, sy); view.x += before.x - after.x; view.y += before.y - after.y; updateCursor(sx, sy); draw();
}, { passive: false });
cv.addEventListener("dblclick", () => { if (tool === "pline") finishTool(); });

const KEYS: Record<string, Tool> = { l: "line", p: "pline", r: "rect", c: "circle", a: "arc", t: "text", d: "dim", m: "move" };
window.addEventListener("keydown", (e) => {
  shiftDown = e.shiftKey;
  const inInput = (e.target as HTMLElement).matches("input, textarea");
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") { e.preventDefault(); e.shiftKey ? dwg.redo() : dwg.undo(); sel.clear(); changed(); return; }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "y") { e.preventDefault(); dwg.redo(); changed(); return; }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") { e.preventDefault(); log(saveDXF()); return; }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "o") { e.preventDefault(); $<HTMLInputElement>("#fileInput").click(); return; }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "a" && !inInput) { e.preventDefault(); dwg.entities.forEach((x) => sel.add(x.id)); showProps(); draw(); return; }
  if (e.key === "F3") { e.preventDefault(); toggle("snap"); return; }
  if (e.key === "F7") { e.preventDefault(); toggle("grid"); return; }
  if (e.key === "F8") { e.preventDefault(); toggle("ortho"); return; }
  if (e.key === "Escape" && (lispReq || lisp.busy)) { e.preventDefault(); cancelLisp(); return; }
  if (e.key === "Escape") { if (pts.length || awaitingText) { pts = []; awaitingText = null; updatePrompt(); } else { setTool("select"); sel.clear(); showProps(); } draw(); return; }
  if (inInput) return;
  if (e.key === " " && !lispReq) { spaceDown = true; e.preventDefault(); return; }
  if (lispReq && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); answerLisp(""); return; }
  if (lisp.busy) { if (e.key.length === 1 && !e.ctrlKey && !e.metaKey) $<HTMLInputElement>("#cmd").focus(); return; }
  if (e.key === "Enter") { finishTool(); return; }
  if (e.key === "Delete" || e.key === "Backspace") { if (sel.size) { runLine(ctx, "delete"); changed(); } return; }
  if (e.key === "Home") { zoomExtents(); return; }
  if (e.shiftKey && e.key === "C") { setTool("copy"); return; }
  if (e.key === "x" && sel.size) { commit(() => { const ids = explode(dwg, new Set(sel)); sel.clear(); ids.forEach((i) => sel.add(i)); }); log("Exploded"); return; }
  if (e.shiftKey && e.key === "M") { setTool("measure"); return; }
  const t = KEYS[e.key]; if (t && !e.ctrlKey && !e.metaKey && !e.altKey) { setTool(t); return; }
  // Any other printable key goes to the command bar.
  if (e.key.length === 1 && !e.ctrlKey && !e.metaKey) { const c = $<HTMLInputElement>("#cmd"); c.focus(); }
});
window.addEventListener("keyup", (e) => { shiftDown = e.shiftKey; if (e.key === " ") spaceDown = false; });

// ---------- command bar ----------
const history: string[] = []; let hIdx = 0;
$<HTMLInputElement>("#cmd").addEventListener("keydown", (e) => {
  const inp = e.target as HTMLInputElement;
  if (e.key === "ArrowUp") { hIdx = Math.max(0, hIdx - 1); inp.value = history[hIdx] ?? ""; e.preventDefault(); return; }
  if (e.key === "ArrowDown") { hIdx = Math.min(history.length, hIdx + 1); inp.value = history[hIdx] ?? ""; e.preventDefault(); return; }
  if (e.key === "Escape") { inp.value = ""; inp.blur(); return; }
  if (e.key !== "Enter") return;
  const v = inp.value.trim(); inp.value = "";
  if (v) { history.push(v); hIdx = history.length; }
  if (lispReq) { answerLisp(v); return; }
  if (lisp.busy) { log("A LISP program is running. Press Esc to stop it.", true); return; }
  if (awaitingText) { if (v) { const p = awaitingText; const h = Math.max(dimH(p, p), 2.5); commit(() => dwg.add({ type: "text", p, h: roundNice(h), text: v, rot: 0 })); } awaitingText = null; updatePrompt(); draw(); cv.focus(); return; }
  if (v.startsWith("(") || /^![\w*:.-]+$/.test(v)) { runLisp(v.startsWith("!") ? v.slice(1) : v); return; }
  if (/^(appload|ap)$/i.test(v)) { $<HTMLInputElement>("#lspInput").click(); return; }
  if (lisp.hasCommand(v.replace(/^c:/i, "")) && !/\s/.test(v)) { runLispCommand(v.replace(/^c:/i, "")); return; }
  if (!v) { finishTool(); return; }
  if (tool === "offset" && /^[\d.]+$/.test(v)) { offsetDist = parseFloat(v); updatePrompt(); return; }
  if (tool === "fillet" && /^[\d.]+$/.test(v)) { filletR = parseFloat(v); updatePrompt(); return; }
  if (tool === "hatch") {
    if (patternNames.includes(v.toUpperCase())) { hatchPat = v.toUpperCase(); updatePrompt(); return; }
    if (/^[\d.]+$/.test(v)) { hatchScale = parseFloat(v); updatePrompt(); return; }
    if (/^auto$/i.test(v)) { hatchScale = 0; updatePrompt(); return; }
  }
  // Feed coordinates / numbers to the active tool.
  if (tool !== "select" && tool !== "pan" && !["trim", "extend", "offset", "fillet", "hatch"].includes(tool)) {
    if (tool === "pline" && /^c(lose)?$/i.test(v) && pts.length >= 2) { const p = [...pts]; commit(() => dwg.draw({ type: "poly", pts: p, closed: true })); pts = []; updatePrompt(); draw(); return; }
    if (tool === "circle" && pts.length === 1 && /^[\d.]+$/.test(v)) { const c = pts[0]; commit(() => dwg.draw({ type: "circle", c, r: parseFloat(v) })); pts = []; updatePrompt(); draw(); return; }
    if (tool === "rect" && pts.length === 1 && /^[\d.-]+\s+[\d.-]+$/.test(v)) { const [w, h] = v.split(/\s+/).map(Number); clickPoint(P(pts[0].x + w, pts[0].y + h)); return; }
    if (/^[\d.-]+$/.test(v) && pts.length) { // distance along cursor direction
      const a = pts[pts.length - 1]; const ang = Math.atan2(cursor.y - a.y, cursor.x - a.x); clickPoint(polar(a, parseFloat(v), deg(ang))); return;
    }
    const p = parsePoint(v, pts[pts.length - 1] ?? ctx.last); if (p) { clickPoint(p); return; }
  }
  // Single-letter tool shortcuts typed in the bar
  const im = v.match(/^(?:i|insert|ddinsert)(?:\s+"?([^"]+?)"?)?$/i);
  if (im) { const n = im[1] && (dwg.blocks[im[1]] ? im[1] : Object.keys(dwg.blocks).find((k) => k.toLowerCase() === im[1].toLowerCase()));
    if (n) { insertName = n; setTool("insert"); return; } if (!im[1]) { openTab("blocks"); log("Pick a block to insert, or type: insert NAME x,y"); return; } }
  if (/^(b|block|bedit)$/i.test(v)) { openTab("blocks"); log(sel.size ? "Name the block in the Blocks tab, then click its base point." : "Select the objects first, then name the block in the Blocks tab."); return; }
  const shortcut: Record<string, Tool> = { l: "line", line: "line", pl: "pline", pline: "pline", rec: "rect", rect: "rect", c: "circle", circle: "circle", a: "arc", arc: "arc", t: "text", text: "text", dim: "dim", m: "move", move: "move", co: "copy", copy: "copy", measure: "measure", di: "measure", tr: "trim", trim: "trim", ex: "extend", extend: "extend", o: "offset", offset: "offset", f: "fillet", fillet: "fillet", h: "hatch", hatch: "hatch", bh: "hatch" };
  if (shortcut[v.toLowerCase()]) { setTool(shortcut[v.toLowerCase()]); return; }
  const r = runLine(ctx, v); log(`> ${v}`); if (r.msg) log(r.msg, !r.ok); changed();
});
const roundNice = (h: number) => { const p = Math.pow(10, Math.floor(Math.log10(h))); return Math.round(h / p) * p; };

function log(msg: string, err = false) {
  const el = $("#log"); const span = document.createElement("div"); span.className = err ? "err" : "ok"; span.textContent = msg; el.appendChild(span);
  while (el.childNodes.length > 200) el.removeChild(el.firstChild!); el.scrollTop = el.scrollHeight;
}

// ---------- toggles, menus, tabs ----------
function toggle(k: keyof typeof toggles) { toggles[k] = !toggles[k]; document.querySelector(`[data-tog=${k}]`)!.classList.toggle("on", toggles[k]); draw(); }
document.querySelectorAll<HTMLButtonElement>("[data-tog]").forEach((b) => b.addEventListener("click", () => toggle(b.dataset.tog as keyof typeof toggles)));
document.querySelectorAll<HTMLButtonElement>("#tools button").forEach((b) => b.addEventListener("click", () => setTool(b.dataset.tool as Tool)));
function openTab(name: string) {
  document.querySelectorAll<HTMLButtonElement>(".tabs button").forEach((x) => x.classList.toggle("on", x.dataset.tab === name));
  document.querySelectorAll(".tab").forEach((x) => x.classList.toggle("on", x.id === "tab-" + name));
}
document.querySelectorAll<HTMLButtonElement>(".tabs button").forEach((b) => b.addEventListener("click", () => openTab(b.dataset.tab!)));
const ACTS: Record<string, () => void> = {
  new: () => { commit(() => dwg.clear()); sel.clear(); fileName = "Untitled.dxf"; changed(); zoomExtents(); },
  open: () => $<HTMLInputElement>("#fileInput").click(),
  save: () => log(saveDXF()),
  svg: () => download(fileName.replace(/\.\w+$/, "") + ".svg", toSVG(), "image/svg+xml"),
  undo: () => { dwg.undo(); sel.clear(); changed(); },
  redo: () => { dwg.redo(); changed(); },
  zoomext: () => zoomExtents(),
  pdf: () => openPlotDialog(),
  sample: () => { commit(() => { dwg.clear(); runScript(ctx, SAMPLE); }); sel.clear(); fileName = "sample-house.dxf"; changed(); zoomExtents(); },
};
document.querySelectorAll<HTMLButtonElement>("[data-act]").forEach((b) => b.addEventListener("click", () => ACTS[b.dataset.act!]()));

$<HTMLInputElement>("#fileInput").addEventListener("change", async (e) => {
  const f = (e.target as HTMLInputElement).files?.[0]; if (!f) return; (e.target as HTMLInputElement).value = "";
  if (/\.dwg$/i.test(f.name)) { await openDWGFile(f); return; }
  openDXFText(await f.text(), f.name);
});
// Drag & drop files onto the canvas
window.addEventListener("dragover", (e) => e.preventDefault());
window.addEventListener("drop", async (e) => { e.preventDefault(); const f = e.dataTransfer?.files[0]; if (!f) return; if (/\.dxf$/i.test(f.name)) openDXFText(await f.text(), f.name); else if (/\.dwg$/i.test(f.name)) openDWGFile(f); });

async function openDWGFile(f: File) {
  log(`Opening ${f.name}: loading the DWG reader (first time takes a few seconds)…`);
  try { const dxf = await openDWG(await f.arrayBuffer()); openDXFText(dxf, f.name.replace(/\.dwg$/i, ".dxf")); log(`Converted ${f.name} with LibreDWG. Saving writes DXF.`); }
  catch (err) { log(`Could not open ${f.name}: ${(err as Error).message}`, true); }
}

function openDXFText(text: string, name: string) {
  dwg.checkpoint(); dwg.clear(); sel.clear();
  try {
    const rep = readDXF(text, dwg); fileName = name;
    const sk = Object.entries(rep.skipped).map(([k, v]) => `${k}×${v}`).join(", ");
    const notes = [rep.inserts ? `${rep.inserts} block${rep.inserts > 1 ? "s" : ""} placed (${Object.values(dwg.blocks).filter((b) => !b.anon).length} kinds), kept as blocks` : "", rep.imageFrames ? `${rep.imageFrames} picture${rep.imageFrames > 1 ? "s" : ""} shown as frames` : "", rep.layouts ? `${rep.layouts} layout${rep.layouts > 1 ? "s" : ""}: ${dwg.layouts.map((l) => l.name).join(", ")}` : "", sk ? `not yet supported: ${sk}` : ""].filter(Boolean).join("; ");
    if (!dwg.modelEntities().length && dwg.layouts.length) dwg.setSpace(dwg.layouts[0].name);
    log(`Opened ${name}: ${rep.imported} objects, ${dwg.layers.length} layers${rep.version ? `, ${rep.version}` : ""}${notes ? `. ${notes[0].toUpperCase()}${notes.slice(1)}` : ""}`);
  } catch (err) { log(`Could not read ${name}: ${(err as Error).message}`, true); dwg.undo(); }
  changed(); zoomExtents();
}
function saveDXF(version = "2000") {
  const base = fileName.replace(/\.\w+$/, ""), r12 = /^r?12$/i.test(version);
  download(base + ".dxf", r12 ? writeDXF(dwg) : writeDXF2000(dwg), "application/dxf");
  return r12 ? `Saved ${base}.dxf as DXF R12 for older programs (model space only, no lineweights)` : `Saved ${base}.dxf (DXF 2000 with layouts, linetypes and lineweights; type save r12 for older programs)`;
}
ctx.save = (args) => saveDXF(args[0] ?? "2000");
let dlNs: Promise<any> | null = null;
function download(name: string, text: string, type: string) {
  // Inside the claude.ai demo, files go through the page's downloads capability; elsewhere a normal download.
  const host = (window as any).claude;
  if (window.self !== window.top && host?.use) {
    dlNs ??= host.use("downloads");
    dlNs!.then(async (ns: any) => {
      if (!ns) throw { code: "unavailable" };
      await ns.save({ filename: name, data: text }); log(`Saved ${name}`);
    }).catch((err: any) => {
      if (err?.code === "declined") return;
      navigator.clipboard?.writeText(text).then(() => log(`${name} copied to the clipboard (this preview can't save .${name.split(".").pop()} files; paste it into a file, or use the desktop app).`), () => log(`Could not save ${name} here. Use the desktop app or open Linea from its files.`, true));
    });
    return;
  }
  const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([text], { type })); a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
function toSVG(): string {
  const b = bbox(dwg.entities) ?? { x0: 0, y0: 0, x1: 100, y1: 100 }; const pad = (b.x1 - b.x0 + b.y1 - b.y0) * 0.03 + 1;
  const vb = [b.x0 - pad, -(b.y1 + pad), b.x1 - b.x0 + 2 * pad, b.y1 - b.y0 + 2 * pad];
  const sw = (vb[2] + vb[3]) / 1500; const out: string[] = [];
  const Y = (p: Pt) => `${p.x} ${-p.y}`;
  for (const e of flatten(dwg.entities.filter((x) => layerShown(x.layer)))) {
    if (!layerShown(e.layer)) continue; const c = colorOf(e) === "#e8ecf2" ? "#111" : colorOf(e);
    switch (e.type) {
      case "line": out.push(`<path d="M${Y(e.a)}L${Y(e.b)}" stroke="${c}"/>`); break;
      case "circle": out.push(`<circle cx="${e.c.x}" cy="${-e.c.y}" r="${e.r}" stroke="${c}"/>`); break;
      case "arc": { const s = polar(e.c, e.r, e.start), t = polar(e.c, e.r, e.end); const large = norm360(e.end - e.start) > 180 ? 1 : 0; out.push(`<path d="M${Y(s)}A${e.r} ${e.r} 0 ${large} 0 ${Y(t)}" stroke="${c}"/>`); break; }
      case "poly": out.push(`<path d="M${e.pts.map(Y).join("L")}${e.closed ? "Z" : ""}" stroke="${c}"/>`); break;
      case "text": out.push(`<text x="${e.p.x}" y="${-e.p.y}" font-size="${e.h}" fill="${c}" stroke="none" transform="rotate(${-e.rot} ${e.p.x} ${-e.p.y})">${esc(e.text)}</text>`); break;
      case "dim": { const d = dimGeom(e); out.push(`<path d="M${Y(e.a)}L${Y(d.d1)}M${Y(e.b)}L${Y(d.d2)}M${Y(d.d1)}L${Y(d.d2)}" stroke="${c}"/><text x="${d.textPos.x}" y="${-d.textPos.y}" font-size="${e.h}" text-anchor="middle" fill="${c}" stroke="none" transform="rotate(${-d.textAng} ${d.textPos.x} ${-d.textPos.y})">${fmtLen(d.len)}</text>`); break; }
      case "point": out.push(`<circle cx="${e.p.x}" cy="${-e.p.y}" r="${sw * 2}" fill="${c}"/>`); break;
      case "mesh": out.push(`<path d="${meshEdges(e).map(([a, b]) => `M${e.v[a][0]} ${-e.v[a][1]}L${e.v[b][0]} ${-e.v[b][1]}`).join("")}" stroke="${c}"/>`); break;
      case "hatch": {
        const d = e.loops.map((l) => "M" + l.map(Y).join("L") + "Z").join("");
        if (isWipeout(e)) out.push(`<path d="${d}" fill="#fff" fill-rule="evenodd" stroke="none"/>`);
        else if (e.pattern.toUpperCase() === "SOLID") out.push(`<path d="${d}" fill="${c}" fill-rule="evenodd" stroke="none" opacity="0.6"/>`);
        else out.push(`<path d="${patternSegments(e).map(([a, b]) => `M${Y(a)}L${Y(b)}`).join("")}" stroke="${c}"/>`);
        break;
      }
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${vb.join(" ")}" fill="none" stroke-width="${sw}" font-family="sans-serif"><rect x="${vb[0]}" y="${vb[1]}" width="${vb[2]}" height="${vb[3]}" fill="#fff"/>${out.join("")}</svg>`;
}
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));

// ---------- layers & properties panels ----------
const eqi = (a?: string, b?: string) => (a ?? "").toUpperCase() === (b ?? "").toUpperCase();
/** <option>s for a linetype picker. */
function ltOptions(cur: string | undefined, byLayer: boolean) {
  const names = [...(byLayer ? ["ByLayer"] : []), "Continuous", ...new Set([...dwg.linetypes.map((l) => l.name), ...STANDARD_LINETYPES])];
  const want = cur === undefined ? (byLayer ? "ByLayer" : "Continuous") : isContinuous(cur) ? "Continuous" : cur;
  return names.map((n) => `<option ${eqi(n, want) ? "selected" : ""}>${esc(n)}</option>`).join("");
}
/** <option>s for a lineweight picker: "" ByLayer, -3 Default, else mm. */
function lwOptions(cur: number | undefined, byLayer: boolean) {
  const opts: [string, string][] = [...(byLayer ? [["ByLayer", ""] as [string, string]] : []), ["Default", "-3"], ...LINEWEIGHTS.map((v) => [`${v.toFixed(2)} mm`, String(v)] as [string, string])];
  const want = cur === undefined ? (byLayer ? "" : "-3") : String(cur);
  return opts.map(([l, v]) => `<option value="${v}" ${v === want ? "selected" : ""}>${l}</option>`).join("");
}
/** Linetype picked in a list -> stored value (undefined = ByLayer). */
const ltPicked = (v: string, layer: boolean): string | undefined => (v === "ByLayer" ? undefined : v === "Continuous" ? (layer ? undefined : "CONTINUOUS") : useLinetype(dwg, v));
const lwPicked = (v: string): number | undefined => (v === "" ? undefined : Number(v));

function renderCurProps() {
  const el = $("#curProps");
  el.innerHTML = `<b>New objects</b><label for="cLt">Linetype</label><select id="cLt">${ltOptions(dwg.celtype, true)}</select>
    <label for="cLw">Lineweight</label><select id="cLw">${lwOptions(dwg.celweight, true)}</select>
    <label for="cLts" title="Global linetype scale (LTSCALE)">LT scale</label><input id="cLts" type="number" min="0" step="any" value="${dwg.ltscale}" />`;
  el.querySelector<HTMLSelectElement>("#cLt")!.addEventListener("change", (ev) => commit(() => { const v = (ev.target as HTMLSelectElement).value; dwg.celtype = v === "Continuous" ? "CONTINUOUS" : ltPicked(v, false); }));
  el.querySelector<HTMLSelectElement>("#cLw")!.addEventListener("change", (ev) => commit(() => (dwg.celweight = lwPicked((ev.target as HTMLSelectElement).value))));
  el.querySelector<HTMLInputElement>("#cLts")!.addEventListener("change", (ev) => { const v = Number((ev.target as HTMLInputElement).value); if (v > 0) commit(() => (dwg.ltscale = v)); else log("LT scale must be more than 0", true); });
}

function renderLayers() {
  renderCurProps();
  const ul = $("#layerList"); ul.innerHTML = "";
  const counts: Record<string, number> = {}; dwg.allEntities().forEach((e) => (counts[e.layer] = (counts[e.layer] ?? 0) + 1));
  for (const l of dwg.layers) {
    const li = document.createElement("li"); if (l.name === dwg.current) li.classList.add("cur");
    li.innerHTML = `<span class="sw" style="background:${aciColor(l.color)}"></span><span class="nm"></span><span class="cnt">${counts[l.name] ?? 0}</span>
      <input type="number" min="1" max="255" value="${l.color}" title="Color (1-255)" /><button class="vis">${l.visible ? "On" : "Off"}</button>
      <span class="l2"><select class="lt" title="Layer linetype">${ltOptions(l.lt, false)}</select><select class="lw" title="Layer lineweight">${lwOptions(l.lw, false)}</select><button class="plt" title="Print this layer?">${l.plot === false ? "No plot" : "Plot"}</button></span>`;
    li.querySelector(".nm")!.textContent = l.name;
    li.querySelector<HTMLSelectElement>(".lt")!.addEventListener("change", (ev) => commit(() => (l.lt = ltPicked((ev.target as HTMLSelectElement).value, true))));
    li.querySelector<HTMLSelectElement>(".lw")!.addEventListener("change", (ev) => commit(() => { const v = (ev.target as HTMLSelectElement).value; l.lw = v === "-3" ? undefined : Number(v); }));
    li.querySelector(".plt")!.addEventListener("click", () => commit(() => (l.plot === false ? delete l.plot : (l.plot = false))));
    li.addEventListener("click", (ev) => { if ((ev.target as HTMLElement).matches("input,button,select")) return; dwg.current = l.name; renderLayers(); });
    li.querySelector("input")!.addEventListener("change", (ev) => { commit(() => (l.color = Math.max(1, Math.min(255, +(ev.target as HTMLInputElement).value || 7)))); });
    li.querySelector(".vis")!.addEventListener("click", () => commit(() => (l.visible = !l.visible)));
    ul.appendChild(li);
  }
}
$("#addLayer").addEventListener("click", () => { const i = $<HTMLInputElement>("#newLayer"); const n = i.value.trim(); if (!n) return; commit(() => { dwg.layer(n); dwg.current = n; }); i.value = ""; });

let propsBusy = false;
function showProps() {
  // Replacing the panel blurs a focused field, which fires its change handler again: don't re-enter.
  if (propsBusy) return; propsBusy = true;
  try { renderProps(); } finally { propsBusy = false; }
}
function renderProps() {
  const el = $("#props");
  if (!sel.size) { el.className = "props muted"; el.textContent = "Nothing selected."; return; }
  el.className = "props";
  const ents = [...sel].map((id) => dwg.get(id)!).filter(Boolean);
  const layerOpts = dwg.layers.map((l) => `<option ${ents.every((e) => e.layer === l.name) ? "selected" : ""}>${esc(l.name)}</option>`).join("");
  let rows = `<tr><td>Selected</td><td>${ents.length} object${ents.length > 1 ? "s" : ""}</td></tr><tr><td>Layer</td><td><select id="pLayer">${!ents.every((e) => e.layer === ents[0].layer) ? "<option selected>(varies)</option>" : ""}${layerOpts}</select></td></tr>`;
  const same = <T,>(get: (e: Entity) => T) => ents.every((e) => get(e) === get(ents[0]));
  const varies = `<option value="__varies" selected>(varies)</option>`;
  rows += `<tr><td>Color</td><td><input id="pColor" value="${same((e) => e.color) ? (ents[0].color ?? "ByLayer") : ""}" placeholder="(varies)" title="1-255 or ByLayer" /></td></tr>`;
  rows += `<tr><td>Linetype</td><td><select id="pLt">${same((e) => (e.lt ?? "").toUpperCase()) ? ltOptions(ents[0].lt, true) : varies + ltOptions("__none", true)}</select></td></tr>`;
  rows += `<tr><td>Lineweight</td><td><select id="pLw">${same((e) => e.lw) ? lwOptions(ents[0].lw, true) : varies + lwOptions(-99, true)}</select></td></tr>`;
  rows += `<tr><td>LT scale</td><td><input id="pLts" value="${same((e) => e.lts ?? 1) ? ents[0].lts ?? 1 : ""}" placeholder="(varies)" /></td></tr>`;
  if (ents.length === 1) {
    const e = ents[0]; const f = (k: string, v: number | string) => `<tr><td>${k}</td><td><input data-k="${k}" value="${typeof v === "number" ? fmtLen(v) : esc(v)}" /></td></tr>`;
    rows += `<tr><td>Type</td><td>${e.type}</td></tr>`;
    if (e.type === "line") rows += f("a", `${fmtLen(e.a.x)},${fmtLen(e.a.y)}`) + f("b", `${fmtLen(e.b.x)},${fmtLen(e.b.y)}`) + `<tr><td>Length</td><td>${fmtLen(dist(e.a, e.b))}</td></tr>`;
    if (e.type === "circle" || e.type === "arc") rows += f("center", `${fmtLen(e.c.x)},${fmtLen(e.c.y)}`) + f("r", e.r);
    if (e.type === "arc") rows += f("start", e.start) + f("end", e.end);
    if (e.type === "text") rows += f("text", e.text) + f("h", e.h) + f("rot", e.rot);
    if (e.type === "poly") { let len = 0; for (let i = 0; i < e.pts.length - 1 + (e.closed ? 1 : 0); i++) len += dist(e.pts[i], e.pts[(i + 1) % e.pts.length]); rows += `<tr><td>Vertices</td><td>${e.pts.length}${e.closed ? ", closed" : ""}</td></tr><tr><td>Length</td><td>${fmtLen(len)}</td></tr>`;
      if (e.closed) { let A = 0; e.pts.forEach((p, i) => { const q = e.pts[(i + 1) % e.pts.length]; A += p.x * q.y - q.x * p.y; }); rows += `<tr><td>Area</td><td>${fmtLen(Math.abs(A) / 2)}</td></tr>`; } }
    if (e.type === "dim") rows += `<tr><td>Measured</td><td>${fmtLen(dist(e.a, e.b))}</td></tr>` + f("h", e.h);
    if (e.type === "text" && e.att) rows += `<tr><td>Attribute tag</td><td>${esc(e.att.tag)}</td></tr><tr><td>Prompt</td><td>${esc(e.att.prompt)}</td></tr>`;
    if (e.type === "insert") {
      rows += `<tr><td>Block</td><td>${esc(e.name)}</td></tr>` + f("p", `${fmtLen(e.p.x)},${fmtLen(e.p.y)}`) + f("sx", e.sx) + f("sy", e.sy) + f("rot", e.rot);
      for (const a of e.attribs) rows += `<tr><td>${esc(a.tag)}</td><td><input data-att="${esc(a.tag)}" value="${esc(a.value)}" /></td></tr>`;
    }
    if (e.type === "vport") rows += f("scale", scaleLabel(e.k * (dwg.layout()?.pu ?? 1), dwg.units)) + f("view", `${fmtLen(e.view.x)},${fmtLen(e.view.y)}`) + f("size", `${fmtLen(e.w)} x ${fmtLen(e.h)}`)
      + `<tr><td>Locked</td><td><select id="pLock"><option ${e.locked ? "" : "selected"}>No</option><option ${e.locked ? "selected" : ""}>Yes</option></select></td></tr>`;
  }
  el.innerHTML = `<table>${rows}</table>`;
  el.querySelector<HTMLSelectElement>("#pLayer")!.addEventListener("change", (ev) => { const v = (ev.target as HTMLSelectElement).value; commit(() => ents.forEach((e) => (e.layer = v))); });
  el.querySelector<HTMLInputElement>("#pColor")!.addEventListener("change", (ev) => {
    const v = (ev.target as HTMLInputElement).value.trim(); const c = Number(v);
    if (/^bylayer$/i.test(v) || v === "") commit(() => ents.forEach((e) => delete e.color)); else if (c >= 1 && c <= 255) commit(() => ents.forEach((e) => (e.color = Math.round(c)))); else log("Color: 1-255 or ByLayer", true);
  });
  el.querySelector<HTMLSelectElement>("#pLt")!.addEventListener("change", (ev) => { const v = (ev.target as HTMLSelectElement).value; if (v !== "__varies") commit(() => { const lt = ltPicked(v, false); ents.forEach((e) => (lt === undefined ? delete e.lt : (e.lt = lt))); }); });
  el.querySelector<HTMLSelectElement>("#pLw")!.addEventListener("change", (ev) => { const v = (ev.target as HTMLSelectElement).value; if (v !== "__varies") commit(() => { const lw = lwPicked(v); ents.forEach((e) => (lw === undefined ? delete e.lw : (e.lw = lw))); }); });
  el.querySelector<HTMLInputElement>("#pLts")!.addEventListener("change", (ev) => { const v = Number((ev.target as HTMLInputElement).value); if (v > 0) commit(() => ents.forEach((e) => (v === 1 ? delete e.lts : (e.lts = v)))); else log("LT scale must be more than 0", true); });
  el.querySelector<HTMLSelectElement>("#pLock")?.addEventListener("change", (ev) => { const e = ents[0] as Vport; commit(() => ((ev.target as HTMLSelectElement).value === "Yes" ? (e.locked = true) : delete e.locked)); });
  el.querySelectorAll<HTMLInputElement>("input[data-k]").forEach((inp) => inp.addEventListener("change", () => {
    const e = ents[0] as any; const k = inp.dataset.k!; const v = inp.value;
    commit(() => {
      const pt = () => { const p = parsePoint(v, P(0, 0)); if (!p) throw new Error(); return p; };
      try {
        if (k === "a" || k === "b" || k === "p") {
          const np = pt();
          if (e.type === "insert") { const d = P(np.x - e.p.x, np.y - e.p.y); for (const at of e.attribs) at.p = P(at.p.x + d.x, at.p.y + d.y); }
          e[k] = np;
        } else if ((k === "sx" || k === "sy" || k === "rot") && e.type === "insert") {
          // Rescale/rotate about the insertion point, attributes included.
          const nv = parseFloat(v); if (!isFinite(nv) || (k !== "rot" && !nv)) throw new Error();
          e[k] = k === "rot" ? norm360(nv) : nv;
          const def = dwg.blocks[e.name]; if (def) { const fresh = attribsFor(def, e); e.attribs.forEach((at: any, i: number) => { const f2 = fresh.find((q) => q.tag === at.tag) ?? fresh[i]; if (f2) { at.p = f2.p; at.h = f2.h; at.rot = f2.rot; } }); }
        } else if (k === "center") e.c = pt(); else if (k === "text") e.text = v;
        else if (k === "scale") { const kk = parseScale(v, dwg.units); if (!kk) throw new Error(); if (e.locked) log("Viewport is locked", true); else e.k = kk / (dwg.layout()?.pu ?? 1); }
        else if (k === "view") { if (e.locked) log("Viewport is locked", true); else e.view = pt(); }
        else if (k === "size") { const m = v.match(/^\s*([\d.]+)\s*[x, ]\s*([\d.]+)\s*$/i); if (!m) throw new Error(); e.w = +m[1]; e.h = +m[2]; }
        else e[k] = parseFloat(v);
      } catch { log(`Bad value for ${k}`, true); }
    });
  }));
  el.querySelectorAll<HTMLInputElement>("input[data-att]").forEach((inp) => inp.addEventListener("change", () => {
    const e = ents[0]; if (e.type !== "insert") return;
    commit(() => { for (const a of e.attribs) if (a.tag === inp.dataset.att) a.value = inp.value; });
  }));
}

// ---------- blocks panel & library ----------
const LIB_KEY = "linea.blocklib";
type LibItem = { def: BlockDef; deps: BlockDef[]; saved: string };
const readLib = (): Record<string, LibItem> => { try { return JSON.parse(localStorage.getItem(LIB_KEY) ?? "{}"); } catch { return {}; } };
const writeLib = (l: Record<string, LibItem>) => { try { localStorage.setItem(LIB_KEY, JSON.stringify(l)); } catch { log("Could not save the library (storage full?)", true); } };
/** A block plus every block it uses (so it can be carried to another drawing). */
function withDeps(name: string, table: Record<string, BlockDef>): BlockDef[] {
  const out: BlockDef[] = []; const seen = new Set<string>();
  const walk = (n: string) => { const b = table[n]; if (!b || seen.has(n)) return; seen.add(n); out.push(b); b.ents.forEach((x) => x.type === "insert" && walk(x.name)); };
  walk(name); return out;
}
/** Copy block definitions into the drawing; names already there keep the drawing's version. */
function adoptBlocks(defs: BlockDef[]) { for (const d of defs) if (!dwg.blocks[d.name]) dwg.blocks[d.name] = structuredClone(d); useBlocks(dwg); blocksChanged(); }
function startInsert(name: string) { insertName = name; setTool("insert"); }

function renderBlocks() {
  const ul = $("#blockList"); ul.innerHTML = ""; const uses = dwg.blockUses();
  const list = Object.values(dwg.blocks).filter((b) => !b.anon).sort((a, b) => a.name.localeCompare(b.name));
  if (!list.length) ul.innerHTML = `<li class="muted">No blocks yet.</li>`;
  for (const b of list) {
    const at = b.ents.filter((x) => x.type === "text" && x.att).length;
    const li = document.createElement("li");
    li.innerHTML = `<span class="nm"></span><span class="cnt">${uses[b.name] ?? 0}×${at ? ` · ${at} att` : ""}</span><button class="ins">Insert</button><button class="lib" title="Save to my library">Save</button><button class="sel" title="Select every copy">Select</button>`;
    li.querySelector(".nm")!.textContent = b.name;
    li.querySelector(".ins")!.addEventListener("click", () => startInsert(b.name));
    li.querySelector(".lib")!.addEventListener("click", () => { const l = readLib(); l[b.name] = { def: b, deps: withDeps(b.name, dwg.blocks).slice(1), saved: new Date().toISOString() }; writeLib(l); renderLib(); log(`Saved ${b.name} to your block library`); });
    li.querySelector(".sel")!.addEventListener("click", () => { sel.clear(); dwg.entities.forEach((e) => e.type === "insert" && e.name === b.name && sel.add(e.id)); showProps(); draw(); log(`${sel.size} × ${b.name} selected`); });
    ul.appendChild(li);
  }
}
function renderLib() {
  const ul = $("#libList"); ul.innerHTML = ""; const lib = readLib(); const names = Object.keys(lib).sort();
  if (!names.length) ul.innerHTML = `<li class="muted">Save blocks here to reuse them in any drawing.</li>`;
  for (const n of names) {
    const li = document.createElement("li");
    li.innerHTML = `<span class="nm"></span><button class="ins">Insert</button><button class="rm" title="Remove from library">✕</button>`;
    li.querySelector(".nm")!.textContent = n;
    li.querySelector(".ins")!.addEventListener("click", () => {
      const it = readLib()[n]; if (!it) return;
      if (dwg.blocks[n] && JSON.stringify(dwg.blocks[n].ents) !== JSON.stringify(it.def.ents)) log(`This drawing already has a different ${n}; using the drawing's version.`);
      dwg.checkpoint(); adoptBlocks([it.def, ...it.deps]); startInsert(n);
    });
    li.querySelector(".rm")!.addEventListener("click", () => { const l = readLib(); delete l[n]; writeLib(l); renderLib(); });
    ul.appendChild(li);
  }
}
$("#makeBlock").addEventListener("click", () => {
  const n = $<HTMLInputElement>("#newBlock").value.trim(); if (!n) { log("Type a block name first.", true); return; }
  if (!sel.size) { log("Select the objects for the block first.", true); return; }
  newBlockName = n.replace(/"/g, ""); setTool("blockbase");
});
$("#insertFile").addEventListener("click", () => $<HTMLInputElement>("#blockFile").click());
$<HTMLInputElement>("#blockFile").addEventListener("change", async (ev) => {
  const f = (ev.target as HTMLInputElement).files?.[0]; if (!f) return; (ev.target as HTMLInputElement).value = "";
  try {
    const text = /\.dwg$/i.test(f.name) ? await openDWG(await f.arrayBuffer()) : await f.text();
    const tmp = new Drawing(); readDXF(text, tmp); useBlocks(dwg);
    let name = f.name.replace(/\.\w+$/, "").replace(/[<>/\\":;?*|,=`]/g, "_"); const base0 = name; let k = 2; while (dwg.blocks[name]) name = `${base0}-${k++}`;
    for (const l of tmp.layers) if (!dwg.layers.some((x) => x.name === l.name)) dwg.layers.push(l);
    dwg.checkpoint();
    adoptBlocks(Object.values(tmp.blocks));
    dwg.defineBlock({ name, base: P(0, 0), ents: tmp.entities.map((e, i) => ({ ...e, id: -(i + 1) })) });
    log(`${f.name} is now block ${name} (${tmp.entities.length} objects). Click to place it.`); startInsert(name); changed();
  } catch (err) { useBlocks(dwg); log(`Could not insert ${f.name}: ${(err as Error).message}`, true); }
});

// ---------- change hook, autosave ----------
function changed() {
  const fresh = followSpace();
  for (const id of [...sel]) if (!dwg.get(id)) sel.delete(id);
  renderLayers(); renderBlocks(); showProps(); renderTabs(); draw(); if (fresh) zoomExtents();
  $("#fileName").textContent = fileName; $("#unitsLbl").textContent = dwg.units;
  clearTimeout(saveT); saveT = setTimeout(() => { try { localStorage.setItem("linea.autosave", JSON.stringify({ s: dwg.snapshot(), f: fileName })); } catch {} }, 400);
}
let saveT: ReturnType<typeof setTimeout>;
dwg.onChange = () => changed();

// ---------- layout tabs ----------
let shownSpace = MODEL; const spaceViews: Record<string, { x: number; y: number; s: number }> = {};
/** Keep a view per tab. Returns true when the tab shown has no remembered view yet (zoom to it). */
function followSpace() {
  if (dwg.space === shownSpace) return false;
  spaceViews[shownSpace] = { ...view }; shownSpace = dwg.space; pts = []; awaitingText = null; hover = null;
  if (dwg.space !== MODEL && view3d !== "top") { view3d = "top"; B = basis("top"); document.querySelectorAll<HTMLButtonElement>("[data-view]").forEach((b) => b.classList.toggle("on", b.dataset.view === "top")); }
  const v = spaceViews[dwg.space]; if (v) Object.assign(view, v);
  return !v;
}
function switchSpace(name: string) {
  if (dwg.space === (dwg.layout(name)?.name ?? MODEL) || !dwg.setSpace(name)) return; sel.clear(); changed();
  const L = dwg.layout(); if (L) log(`${L.name}: ${L.paper} sheet. Draw the title block and notes here; model space shows through the viewports. Print PDF plots this sheet at 1:1.`);
}
function renderTabs() {
  const el = $("#ltabs"); el.innerHTML = "";
  for (const name of [MODEL, ...dwg.layouts.map((l) => l.name)]) {
    const b = document.createElement("button"); b.className = dwg.space === name ? "on" : ""; b.textContent = name;
    b.title = name === MODEL ? "Model space: draw at full size" : `Layout ${name}: double-click to rename`;
    b.addEventListener("click", (ev) => { if ((ev.target as HTMLElement).classList.contains("x")) return; switchSpace(name); });
    if (name !== MODEL) {
      b.addEventListener("dblclick", () => {
        const inp = document.createElement("input"); inp.value = name; b.replaceWith(inp); inp.focus(); inp.select();
        let over = false;
        const done = (ok: boolean) => { if (over) return; over = true; const v = inp.value.trim(); if (ok && v && v !== name) { commit(() => { if (!dwg.renameLayout(name, v)) log(`Can't rename to ${v}: that name is taken`, true); }); } else renderTabs(); };
        inp.addEventListener("keydown", (ev) => { if (ev.key === "Enter") done(true); if (ev.key === "Escape") done(false); ev.stopPropagation(); });
        inp.addEventListener("blur", () => done(true));
      });
      if (dwg.space === name) {
        const x = document.createElement("span"); x.className = "x"; x.textContent = "×"; x.title = "Delete this layout (Undo brings it back)";
        x.addEventListener("click", () => { commit(() => dwg.removeLayout(name)); sel.clear(); log(`Deleted layout ${name}. Ctrl+Z to undo.`); });
        b.appendChild(x);
      }
    }
    el.appendChild(b);
  }
  const plus = document.createElement("button"); plus.textContent = "+"; plus.title = "New layout: an A3 sheet with a title block and a viewport onto the model";
  plus.addEventListener("click", () => {
    let made = ""; commit(() => { made = newLayout(dwg).name; }); switchSpace(made);
    if (!dwg.modelEntities().length) log("The model is empty, so the sheet has no viewport yet. Draw in Model, then type mview here.");
  });
  el.appendChild(plus);
}

// ---------- PDF plotting ----------
function doPlot(o: PlotOptions) {
  const L = o.layout ? dwg.layout(o.layout) : dwg.layout();
  if (o.layout && !L) throw new Error(`plot: no layout called ${o.layout}`);
  const { pdf, info } = L ? plotLayout(dwg, L) : plotPDF(dwg, { title: fileName.replace(/\.\w+$/, ""), ...o });
  download(fileName.replace(/\.\w+$/, "") + ".pdf", pdf, "application/pdf"); return `PDF ${info}`;
}
ctx.plot = (args) => doPlot(parsePlotArgs(args));
function openPlotDialog() {
  if (dwg.layout()) { try { log(doPlot({})); } catch (err) { log((err as Error).message, true); } return; } // a layout already knows its sheet
  const d = $("#plotDlg"); d.hidden = false;
  const sel = $<HTMLSelectElement>("#plotPaper"); if (!sel.options.length) sel.innerHTML = Object.keys(PAPERS).map((p) => `<option ${p === "A3" ? "selected" : ""}>${p}</option>`).join("");
  $<HTMLInputElement>("#plotTitle").value = fileName.replace(/\.\w+$/, "");
}
$("#plotGo").addEventListener("click", () => {
  const sc = $<HTMLSelectElement>("#plotScale").value;
  const msg = doPlot({ paper: $<HTMLSelectElement>("#plotPaper").value, orientation: $<HTMLSelectElement>("#plotOrient").value as PlotOptions["orientation"], scale: sc === "fit" ? "fit" : Number(sc), title: $<HTMLInputElement>("#plotTitle").value || undefined });
  log(msg); $("#plotDlg").hidden = true;
});
$("#plotCancel").addEventListener("click", () => ($("#plotDlg").hidden = true));

// ---------- Claude panel ----------
$("#runScript").addEventListener("click", () => {
  const r = runScript(ctx, $<HTMLTextAreaElement>("#script").value);
  $("#scriptOut").textContent = r.results.map((x) => `${x.ok ? "✓" : "✗"} ${x.line}${x.ok ? "" : "  → " + x.msg}`).join("\n");
  changed(); if (r.added.length) zoomExtents();
});
$("#copyPrompt").addEventListener("click", async () => {
  try { await navigator.clipboard.writeText(CLAUDE_PROMPT); $("#scriptOut").textContent = "Copied. Paste it into Claude, describe your drawing, then paste Claude's commands above and press Run."; }
  catch { $("#scriptOut").textContent = CLAUDE_PROMPT; }
});
$("#showHelp").addEventListener("click", () => ($("#scriptOut").textContent = HELP));

/** The open drawing as plain JSON, for the bridge and the in-app Claude. */
function drawingInfo(limit: number, layer?: string) {
  const ents = layer ? dwg.entities.filter((e) => e.layer.toUpperCase() === layer.toUpperCase()) : dwg.entities;
  return { units: dwg.units, current: dwg.current, layers: dwg.layers, space: dwg.space, layouts: dwg.layouts.map((l) => ({ name: l.name, paper: l.paper, w: l.w, h: l.h })), ltscale: dwg.ltscale, linetypes: dwg.linetypes, extents: bbox(dwg.entities), entities: ents.slice(0, limit), total: ents.length, selected: [...sel],
    blocks: Object.values(dwg.blocks).filter((b) => !b.anon).map((b) => ({ name: b.name, base: b.base, objects: b.ents.length, attributes: b.ents.filter((x) => x.type === "text" && x.att).map((x) => (x as any).att.tag) })) };
}

// ---------- Claude in Linea (chat with tools, user's own API key) ----------
type ClaudeCfg = { key: string; model: string; effort: Effort };
const CFG_KEY = "linea.claude";
let claudeCfg: ClaudeCfg = { key: "", model: MODELS[0].id, effort: "medium" };
try { Object.assign(claudeCfg, JSON.parse(localStorage.getItem(CFG_KEY) ?? "{}")); } catch {}
let assistant: LineaAssistant | null = null;
const fmtN = (v: number) => (Math.abs(v) >= 1000 ? v.toFixed(0) : +v.toFixed(3)).toString();
const claudeHost = {
  run: (commands: string) => { const r = runScript(ctx, commands); return { ok: r.ok, results: r.results.map((x) => ({ line: x.line, ok: x.ok, msg: x.msg })), objects: dwg.entities.length }; },
  lisp: async (code: string) => { const start = lispTranscript.length; const r = await runLisp(code, false); return { ok: r.ok, value: r.value, output: lispTranscript.slice(start).trim(), objects: dwg.entities.length }; },
  info: drawingInfo,
  summary: () => {
    const b = bbox(dwg.entities), counts: Record<string, number> = {};
    for (const e of dwg.entities) counts[e.layer] = (counts[e.layer] ?? 0) + 1;
    return [`file ${fileName}`, `units ${dwg.units}`, `space ${dwg.space === MODEL ? "Model" : dwg.space}`, `current layer ${dwg.current}`,
      `${dwg.entities.length} objects`, b ? `extents ${fmtN(b.x0)},${fmtN(b.y0)} to ${fmtN(b.x1)},${fmtN(b.y1)}` : "empty",
      `layers ${dwg.layers.map((l) => `${l.name}(${counts[l.name] ?? 0})`).join(" ")}`, sel.size ? `selected ids ${[...sel].slice(0, 50).join(",")}` : "nothing selected"].join("; ");
  },
  picture: (fit: boolean) => {
    if (fit) zoomExtents(); draw();
    // Downscale: Claude reads a 1280 px picture as well as a 4K one, for far fewer tokens.
    const k = Math.min(1, 1280 / Math.max(cv.width, cv.height)), c = document.createElement("canvas");
    c.width = Math.round(cv.width * k); c.height = Math.round(cv.height * k); c.getContext("2d")!.drawImage(cv, 0, 0, c.width, c.height);
    return c.toDataURL("image/png").split(",")[1];
  },
  beginGroup: () => dwg.beginGroup(), endGroup: () => dwg.endGroup(), changed: () => changed(),
};
function newAssistant() {
  assistant = claudeCfg.key ? new LineaAssistant(claudeHost, { apiKey: claudeCfg.key, model: claudeCfg.model, effort: claudeCfg.effort }) : null;
}
newAssistant();
function chatBubble(cls: string, text = "") {
  $("#chatEmpty").hidden = true;
  const d = document.createElement("div"); d.className = "msg " + cls; d.textContent = text; $("#chat").appendChild(d); scrollChat(); return d;
}
const scrollChat = () => { const c = $("#chat"); c.scrollTop = c.scrollHeight; };
const TOOL_LABEL: Record<string, string> = { linea_commands: "Drawing", linea_lisp: "Running LISP", get_drawing: "Reading the drawing", view_drawing: "Looking at the drawing" };
function showSettings(on = $("#claudeSettings").hidden) {
  $("#claudeSettings").hidden = !on; if (!on) return;
  const m = $<HTMLSelectElement>("#claudeModel"); if (!m.options.length) m.innerHTML = MODELS.map((x) => `<option value="${x.id}">${x.label}</option>`).join("");
  m.value = claudeCfg.model; $<HTMLSelectElement>("#claudeEffort").value = claudeCfg.effort; $<HTMLInputElement>("#claudeKey").value = claudeCfg.key;
}
function saveClaudeCfg() { try { localStorage.setItem(CFG_KEY, JSON.stringify(claudeCfg)); } catch {} }
$("#askSettings").addEventListener("click", () => showSettings());
$("#claudeSave").addEventListener("click", () => {
  const key = $<HTMLInputElement>("#claudeKey").value.trim();
  if (key && !/^sk-ant-/.test(key)) { log("That doesn't look like an Anthropic API key (they start with sk-ant-).", true); return; }
  const history = assistant?.messages.slice() ?? [];
  claudeCfg = { key, model: $<HTMLSelectElement>("#claudeModel").value, effort: $<HTMLSelectElement>("#claudeEffort").value as Effort };
  saveClaudeCfg(); newAssistant(); assistant?.messages.push(...history); showSettings(false); log(key ? "Claude is ready." : "Claude key removed.");
});
$("#claudeForget").addEventListener("click", () => { claudeCfg.key = ""; saveClaudeCfg(); newAssistant(); $<HTMLInputElement>("#claudeKey").value = ""; log("Claude key removed from this computer."); });
$("#askNew").addEventListener("click", () => { if (assistant?.busy) return; assistant?.reset(); $("#chat").querySelectorAll(".msg").forEach((x) => x.remove()); $("#chatEmpty").hidden = false; });
$("#askStop").addEventListener("click", () => assistant?.stop());
$<HTMLTextAreaElement>("#ask").addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); askClaude(); } e.stopPropagation(); });
$("#askSend").addEventListener("click", () => askClaude());
async function askClaude() {
  const box = $<HTMLTextAreaElement>("#ask"), text = box.value.trim();
  if (!text || assistant?.busy) return;
  if (!assistant) { showSettings(true); log("Add your Anthropic API key to use Claude in Linea.", true); return; }
  box.value = ""; chatBubble("user", text);
  const out = chatBubble("claude"); const wait = document.createElement("span"); wait.className = "thinking"; wait.textContent = "Thinking…"; out.appendChild(wait);
  let para: Text | null = null;
  $("#askSend").hidden = true; $("#askStop").hidden = false;
  try {
    await assistant.send(text, {
      text: (d) => { wait.remove(); if (!para) { para = document.createTextNode(""); out.appendChild(para); } para.data += d; scrollChat(); },
      tool: (name, input, result, ok) => {
        wait.remove(); para = null;
        const t = document.createElement("span"); t.className = "tool" + (ok ? "" : " bad");
        const detail = typeof input.commands === "string" ? input.commands : typeof input.code === "string" ? input.code : "";
        t.textContent = `${TOOL_LABEL[name] ?? name}${detail ? ":\n" + detail : ""}${ok ? "" : "\n" + result}`; t.title = result;
        out.appendChild(t); scrollChat();
      },
    });
    wait.remove(); if (!out.textContent) out.textContent = "Done.";
  } catch (err) {
    wait.remove(); out.classList.add("err");
    const e = err as { status?: number; message?: string };
    out.appendChild(document.createTextNode(e.status === 401 ? "\nYour API key was not accepted. Check it in ⚙." : e.status === 429 ? "\nClaude is busy or your API limit was reached. Try again in a minute." : `\n${e.message ?? String(err)}`));
  } finally { $("#askSend").hidden = false; $("#askStop").hidden = true; }
}

// ---------- Claude bridge (local MCP server) ----------
// When Linea is served by `linea-bridge` (or opened with ?bridge=http://localhost:5179),
// it long-polls for jobs from Claude and posts results back.
// Only ever talk to a bridge on this computer: a ?bridge= link pointing anywhere else
// would hand the open drawing to that server.
const loopback = (s: string | null) => { try { const u = new URL(s ?? ""); return /^https?:$/.test(u.protocol) && ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname) ? u.origin : null; } catch { return null; } };
const bridgeBase = loopback(new URLSearchParams(location.search).get("bridge")) ?? (location.protocol.startsWith("http") && location.port === "5179" ? loopback(location.origin) : null);
async function bridgeLoop() {
  if (!bridgeBase) return;
  const dot = $("#bridgeDot"), txt = $("#bridgeText");
  for (;;) {
    try {
      const r = await fetch(`${bridgeBase}/api/poll`, { cache: "no-store", headers: { "x-linea": "1" } });
      dot.classList.add("on"); txt.textContent = "Claude bridge: connected";
      if (r.status === 204) continue;
      const job = await r.json(); let result: unknown;
      try { result = await handleJob(job); } catch (err) { result = { ok: false, error: (err as Error).message }; }
      await fetch(`${bridgeBase}/api/result`, { method: "POST", headers: { "content-type": "application/json", "x-linea": "1" }, body: JSON.stringify({ id: job.id, result }) });
    } catch {
      dot.classList.remove("on"); txt.textContent = "Claude bridge: reconnecting…"; await new Promise((res) => setTimeout(res, 2000));
    }
  }
}
async function handleJob(job: { kind: string; payload?: any }) {
  switch (job.kind) {
    case "run": {
      const r = runScript(ctx, job.payload.commands); changed(); if (job.payload.zoom !== false) zoomExtents();
      log(`Claude ran ${r.results.length} command${r.results.length === 1 ? "" : "s"}`);
      return { ok: r.ok, results: r.results.map((x) => ({ line: x.line, ok: x.ok, msg: x.msg })), objects: dwg.entities.length };
    }
    case "get": return drawingInfo(job.payload?.limit ?? 500);
    case "export_dxf": return { dxf: job.payload?.version === "r12" ? writeDXF(dwg) : writeDXF2000(dwg), name: fileName };
    case "open_dxf": openDXFText(job.payload.text, job.payload.name ?? "drawing.dxf"); return { ok: true, objects: dwg.entities.length, layers: dwg.layers.length };
    case "svg": return { svg: toSVG() };
    case "lisp": {
      const start = lispTranscript.length; 
      const r = await runLisp(String(job.payload.code), false); if (job.payload.zoom) zoomExtents();
      return { ok: r.ok, value: r.value, output: lispTranscript.slice(start).trim(), objects: dwg.entities.length };
    }
    case "pdf": return { pdf: plotPDF(dwg, { title: fileName.replace(/\.\w+$/, ""), ...parsePlotArgs(job.payload?.args ?? []) }).pdf };
    case "clear": commit(() => dwg.clear()); sel.clear(); fileName = "Untitled.dxf"; changed(); return { ok: true };
    case "open_dwg": {
      const bin = Uint8Array.from(atob(job.payload.b64), (ch) => ch.charCodeAt(0));
      openDXFText(await openDWG(bin.buffer), String(job.payload.name ?? "drawing.dwg").replace(/\.dwg$/i, ".dxf"));
      return { ok: true, objects: dwg.entities.length, layers: dwg.layers.length };
    }
    default: throw new Error(`unknown job ${job.kind}`);
  }
}

// Open a file handed over as base64 (desktop app: double-click, "Open with", DXF Drafter's open_in_linea).
async function openBytes(name: string, b64: string) {
  const bin = Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0));
  if (/\.dwg$/i.test(name)) { await openDWGFile(new File([bin], name)); return; }
  openDXFText(new TextDecoder().decode(bin), name);
}

// ---------- LISP (AutoLISP-compatible, sandboxed: see src/lisp.ts) ----------
let lispReq: { req: InputRequest; resolve: (a: InputAnswer) => void; reject: (e: unknown) => void } | null = null;
let lispLine = ""; let lispTranscript = "";
const lspOut = () => $("#lspOut");
function lispConsole(text: string) {
  lispTranscript = (lispTranscript + text).slice(-20000);
  const o = lspOut(); o.textContent = (o.textContent + text).slice(-20000); o.scrollTop = o.scrollHeight;
}
function lispEmit(text: string, err = false) {
  lispConsole(text);
  if (err) { flushLispLine(); log(text.trim(), true); return; }
  const parts = (lispLine + text).split("\n"); lispLine = parts.pop()!;
  for (const l of parts) if (l.trim()) log(l);
}
function flushLispLine() { if (lispLine.trim()) log(lispLine); lispLine = ""; }
const lisp = new LineaLisp(ctx, {
  print: (t) => lispEmit(t),
  warn: (t) => lispEmit(t + "\n", true),
  input: (req) => new Promise<InputAnswer>((resolve, reject) => {
    const pending = lispLine.trim(); lispLine = "";
    if (pending && !req.prompt.trim()) req = { ...req, prompt: pending };
    lispReq = { req, resolve, reject };
    if (req.kind === "select") { setTool("select"); }
    showLispPrompt(); $<HTMLInputElement>("#cmd").focus(); draw();
  }),
  alert: (t) => { flushLispLine(); log(`⚠ ${t}`); },
  changed: () => changed(),
  zoomExtents: () => zoomExtents(),
  fileName: () => fileName,
});
function lispWantsPoint() { return !!lispReq && (lispReq.req.kind === "point" || lispReq.req.kind === "corner"); }
function showLispPrompt() {
  if (!lispReq) { updatePrompt(); return; }
  const r = lispReq.req; let label = r.prompt.replace(/\n/g, " ").trim();
  if (!label) label = r.kind === "select" ? "Select objects:" : r.kind === "entity" ? "Select object:" : r.kind === "text" ? "Enter value:" : "Specify point:";
  if (r.kind === "select") label = label.replace(/:?\s*$/, " (Enter when done):");
  $("#promptLabel").textContent = label.length > 60 ? label.slice(0, 57) + "…" : label;
  $("#hint").textContent = `LISP: ${label}${r.keywords?.length ? `  [${r.keywords.join("/")}]` : ""}  ·  Esc cancels`;
}
function answerLisp(text: string) {
  if (!lispReq) return; const { req, resolve } = lispReq; const v = text.trim();
  let ans: InputAnswer;
  if (req.kind === "select") ans = { ids: [...sel] };
  else if (req.kind === "text") ans = { text };
  else if (!v) ans = null;
  else { const p = parsePoint(v, req.base ?? ctx.last); ans = p ? { pt: p } : { text: v }; if (req.kind === "entity" && p) { const id = pick(p); ans = id !== null ? { id, pt: p } : { pt: p }; } }
  if (v) log(`${$("#promptLabel").textContent} ${v}`);
  lispReq = null; showLispPrompt(); resolve(ans); draw();
}
function lispClick() {
  if (!lispReq) return; const { req, resolve } = lispReq; let ans: InputAnswer;
  if (req.kind === "entity") { const id = pick(rawCursor); if (id === null) { log("Missed. Click on an object.", true); return; } ans = { id, pt: rawCursor }; }
  else ans = { pt: cursor };
  lispReq = null; showLispPrompt(); resolve(ans); draw();
}
function cancelLisp() {
  if (lispReq) { const r = lispReq; lispReq = null; r.reject(new LispError("Function cancelled", true)); }
  else lisp.cancel();
  showLispPrompt(); draw();
}
function drawLispPreview() {
  if (!lispReq?.req.base || !lispWantsPoint()) return;
  const a = lispReq.req.base, c = cursor, col = "#ff8a3d";
  if (lispReq.req.kind === "corner") drawEntity({ id: -1, layer: "", type: "poly", pts: [a, P(c.x, a.y), c, P(a.x, c.y)], closed: true }, col);
  else drawEntity({ id: -1, layer: "", type: "line", a, b: c }, col);
}
const consoleNL = () => { const t = lspOut().textContent ?? ""; if (t && !t.endsWith("\n")) lispConsole("\n"); };
async function runLisp(src: string, echo = true) {
  if (echo) log(`> ${src.length > 120 ? src.slice(0, 117) + "…" : src}`);
  consoleNL(); lispConsole(`> ${src.length > 300 ? src.slice(0, 297) + "…" : src}\n`);
  const r = await lisp.evaluate(src); flushLispLine(); consoleNL();
  if (r.value) { if (echo) lispEmit(r.value + "\n"); else lispConsole(r.value + "\n"); }
  showLispPrompt(); changed(); return r;
}
async function runLispCommand(name: string) {
  log(`> ${name.toUpperCase()}`); consoleNL(); lispConsole(`> ${name.toUpperCase()}\n`); const r = await lisp.runCommand(name); flushLispLine(); showLispPrompt(); changed(); return r;
}
// Loaded files are kept (like AutoCAD's Startup Suite) and loaded again next time.
type LspFile = { name: string; text: string; commands: string[] };
let lspFiles: LspFile[] = [];
try { lspFiles = JSON.parse(localStorage.getItem("linea.lisp") ?? "[]"); } catch {}
function saveLspFiles() { try { localStorage.setItem("linea.lisp", JSON.stringify(lspFiles)); } catch { log("Could not remember the LISP files (storage full).", true); } }
function renderLspFiles() {
  const ul = $("#lspFiles"); ul.innerHTML = "";
  for (const f of lspFiles) {
    const li = document.createElement("li"); li.className = "lsp-file";
    li.innerHTML = `<div class="row"><span class="nm" title="${esc(f.name)}">${esc(f.name)}</span><button title="Remove from startup">✕</button></div><div class="lsp-cmds"></div>`;
    const cmds = li.querySelector(".lsp-cmds")!;
    for (const c of f.commands) { const b = document.createElement("button"); b.textContent = c.toUpperCase(); b.title = `Run ${c.toUpperCase()}`; b.addEventListener("click", (ev) => { ev.stopPropagation(); if (!lisp.busy) runLispCommand(c); }); cmds.appendChild(b); }
    li.querySelector<HTMLButtonElement>("button[title^=Remove]")!.addEventListener("click", () => { lspFiles = lspFiles.filter((x) => x !== f); saveLspFiles(); renderLspFiles(); log(`${f.name} will not load next time.`); });
    ul.appendChild(li);
  }
}
async function loadLsp(name: string, text: string, quiet = false) {
  if (text.length > 2_000_000) { log(`${name} is too big to load (2 MB limit).`, true); return; }
  if (lisp.busy) { log("A LISP program is running. Press Esc to stop it first.", true); return; }
  const r = await lisp.load(name, text); flushLispLine();
  const f: LspFile = { name, text, commands: r.commands };
  const old = lspFiles.find((x) => x.name.toLowerCase() === name.toLowerCase());
  if (old) { f.commands = [...new Set([...old.commands, ...r.commands])]; lspFiles[lspFiles.indexOf(old)] = f; } else lspFiles.push(f);
  saveLspFiles(); renderLspFiles();
  if (!quiet) log(r.ok ? `Loaded ${name}${f.commands.length ? `: ${f.commands.map((c) => c.toUpperCase()).join(", ")}` : ""}` : `${name} loaded with errors (see above).`, !r.ok);
  changed();
}
$("#lspLoad").addEventListener("click", () => $<HTMLInputElement>("#lspInput").click());
$<HTMLInputElement>("#lspInput").addEventListener("change", async (e) => {
  const files = [...((e.target as HTMLInputElement).files ?? [])]; (e.target as HTMLInputElement).value = "";
  for (const f of files) await loadLsp(f.name, await f.text());
});
$("#lspExamples").addEventListener("click", () => loadLsp("linea-examples.lsp", EXAMPLES_LSP));
$("#lspRun").addEventListener("click", () => { if (!lisp.busy) runLisp($<HTMLTextAreaElement>("#lspCode").value); });
$("#lspClear").addEventListener("click", () => (lspOut().textContent = ""));
$<HTMLTextAreaElement>("#lspCode").addEventListener("keydown", (e) => { if ((e.ctrlKey || e.metaKey) && e.key === "Enter") { e.preventDefault(); if (!lisp.busy) runLisp((e.target as HTMLTextAreaElement).value); } });

// ---------- public API (for scripts, tests, embedding) ----------
(window as any).linea = { dwg, lisp: (code: string) => runLisp(code, false), run: (s: string | string[]) => { const r = runScript(ctx, s); changed(); return r; }, dxf: () => writeDXF(dwg), open: openDXFText, openBytes, svg: toSVG, zoomExtents, view: setView3d,
  toScreen: (x: number, y: number) => { const r = cv.getBoundingClientRect(), q = toS(P(x, y)); return { x: q.x + r.left, y: q.y + r.top }; } };
// Files the desktop shell queued before the app finished loading
for (const [n, b] of ((window as any).__lineaOpen ?? []) as [string, string][]) openBytes(n, b);
(window as any).__lineaOpen = { push: ([n, b]: [string, string]) => openBytes(n, b) };

// ---------- boot ----------
window.addEventListener("resize", resize);
resize();
try {
  const saved = localStorage.getItem("linea.autosave");
  if (saved) { const o = JSON.parse(saved); dwg.restore(o.s); fileName = o.f ?? fileName; }
} catch {}
setTool("select"); renderLib(); changed(); zoomExtents();
log(`Welcome to Linea. Type help for commands, or press L, P, R, C, A, T, D for tools.${dwg.entities.length ? "" : " Click Sample to see an example drawing."}`);
renderLspFiles();
(async () => { for (const f of [...lspFiles]) { const r = await lisp.load(f.name, f.text); flushLispLine(); f.commands = r.commands.length ? r.commands : f.commands; } renderLspFiles(); if (lspFiles.length) log(`LISP: loaded ${lspFiles.map((f) => f.name).join(", ")}`); })();
licenseGate().then(bridgeLoop);
