// Paper space: layouts (sheets), viewports onto model space, and a title block.
import { Drawing, Layout, Entity, NewEntity, Pt, P, bbox, scaleLabel, MODEL } from "./model";

export const PAPERS: Record<string, [number, number]> = { // mm, portrait
  A4: [210, 297], A3: [297, 420], A2: [420, 594], A1: [594, 841], A0: [841, 1189],
  LETTER: [215.9, 279.4], TABLOID: [279.4, 431.8], "ANSI-C": [431.8, 558.8], "ANSI-D": [558.8, 863.6],
  "ARCH-D": [609.6, 914.4], "ARCH-E1": [762, 1066.8],
};
export const UNIT_MM: Record<string, number> = { mm: 1, cm: 10, m: 1000, in: 25.4, ft: 304.8 };

/** Standard viewport scales 1:N, biggest on paper first (10:1 down to 1:10000). */
const SCALES = [0.1, 0.2, 0.5, 1, 2, 5, 10, 20, 25, 50, 75, 100, 125, 200, 250, 500, 1000, 1250, 2000, 2500, 5000, 10000];

/** Name of the standard sheet with this size (mm, either orientation), else "CUSTOM". */
export function paperFor(wmm: number, hmm: number) {
  for (const [n, [a, b]] of Object.entries(PAPERS)) if ((Math.abs(a - wmm) < 1.5 && Math.abs(b - hmm) < 1.5) || (Math.abs(a - hmm) < 1.5 && Math.abs(b - wmm) < 1.5)) return n;
  return "CUSTOM";
}

/** Sheet size in mm for a paper name and orientation. */
export function sheetSize(paper: string, orientation: "landscape" | "portrait" = "landscape"): [number, number] {
  const [a, b] = PAPERS[paper.toUpperCase()] ?? PAPERS.A3;
  return orientation === "portrait" ? [a, b] : [b, a];
}

export function nextLayoutName(dwg: Drawing) { let i = 1; while (dwg.layout(`Layout${i}`)) i++; return `Layout${i}`; }

/** The printable area inside the border and above the title block (paper units). */
export function drawingArea(L: Layout) {
  const pu = L.pu ?? 1, m = 10 / pu, tb = titleBlockHeight(L);
  const x0 = (L.ox ?? 0) + m, y0 = (L.oy ?? 0) + m + tb, x1 = (L.ox ?? 0) + L.w - m, y1 = (L.oy ?? 0) + L.h - m;
  return { x0, y0, x1, y1 };
}
const titleBlockHeight = (L: Layout) => (L.w * (L.pu ?? 1) < 300 ? 22 : 28) / (L.pu ?? 1);

/** Largest standard scale at which `ext` (drawing units) fits in a w x h window (paper units). */
export function fitScale(ext: { x0: number; y0: number; x1: number; y1: number }, w: number, h: number, units: string, pu = 1) {
  const kFit = Math.min(w / Math.max(ext.x1 - ext.x0, 1e-9), h / Math.max(ext.y1 - ext.y0, 1e-9)); // paper units per drawing unit
  const mmPerUnit = UNIT_MM[units] ?? 1;
  for (const n of SCALES) { const k = mmPerUnit / n / pu; if (k <= kFit * 1.0001) return k; }
  return kFit;
}

/** Add a viewport to the layout showing model space. Corners in paper units; scale k (paper units per drawing unit) or fit. */
export function addViewport(dwg: Drawing, L: Layout, a?: Pt, b?: Pt, k?: number | "fit", view?: Pt): Entity {
  const area = drawingArea(L);
  const lo = a && b ? P(Math.min(a.x, b.x), Math.min(a.y, b.y)) : P(area.x0 + 2, area.y0 + 2);
  const hi = a && b ? P(Math.max(a.x, b.x), Math.max(a.y, b.y)) : P(area.x1 - 2, area.y1 - 2);
  const w = hi.x - lo.x, h = hi.y - lo.y; if (w <= 0 || h <= 0) throw new Error("viewport: give two opposite corners");
  const ext = bbox(dwg.modelEntities()) ?? { x0: 0, y0: 0, x1: 100, y1: 100 };
  const kk = typeof k === "number" ? k : fitScale(ext, w * 0.95, h * 0.95, dwg.units, L.pu ?? 1);
  const v = view ?? P((ext.x0 + ext.x1) / 2, (ext.y0 + ext.y1) / 2);
  return inSpace(dwg, L.name, () => dwg.add({ type: "vport", c: P((lo.x + hi.x) / 2, (lo.y + hi.y) / 2), w, h, view: v, k: kk, layer: viewportLayer(dwg) }));
}

/** Viewport frames go on their own layer so they can be hidden or kept off the plot. */
function viewportLayer(dwg: Drawing) {
  const had = dwg.layers.some((l) => l.name === "VIEWPORTS"), l = dwg.layer("VIEWPORTS");
  if (!had) { l.color = 8; l.plot = false; } // shown on screen, left off the print
  return l.name;
}

/** Run fn with `name` as the shown space, then put the old one back. */
export function inSpace<T>(dwg: Drawing, name: string, fn: () => T): T {
  const was = dwg.space; dwg.setSpace(name);
  try { return fn(); } finally { dwg.setSpace(was); }
}

export interface TitleFields { project?: string; title?: string; number?: string; drawnBy?: string; date?: string; scale?: string }

/** Draw a border and a title block across the bottom of the sheet. Replaces an earlier Linea title block. */
export function titleBlock(dwg: Drawing, L: Layout, f: TitleFields = {}) {
  const pu = L.pu ?? 1, ox = L.ox ?? 0, oy = L.oy ?? 0, m = 10 / pu, tb = titleBlockHeight(L);
  const x0 = ox + m, y0 = oy + m, x1 = ox + L.w - m, y1 = oy + L.h - m;
  const vps = dwg.spaceEntities(L.name).filter((e) => e.type === "vport") as Extract<Entity, { type: "vport" }>[];
  const scale = f.scale ?? (vps.length ? [...new Set(vps.map((v) => scaleLabel(v.k * pu, dwg.units)))].join(", ") : "As shown");
  const date = f.date ?? new Date().toISOString().slice(0, 10);
  const layer = dwg.layer("TITLE").name;
  return inSpace(dwg, L.name, () => {
    dwg.entities = dwg.entities.filter((e) => e.layer !== "TITLE"); // redraw, don't stack
    const add = (e: NewEntity) => dwg.add({ ...e, layer } as NewEntity);
    const line = (a: Pt, b: Pt, lw?: number) => add({ type: "line", a, b, ...(lw ? { lw } : {}) });
    const text = (x: number, y: number, h: number, t: string) => add({ type: "text", p: P(x, y), h: h / pu, text: t, rot: 0 });
    add({ type: "poly", pts: [P(x0, y0), P(x1, y0), P(x1, y1), P(x0, y1)], closed: true, lw: 0.7 });
    line(P(x0, y0 + tb), P(x1, y0 + tb), 0.5);
    // Columns: project, drawing title, sheet number, scale, date
    const W = x1 - x0, cols = [0, 0.36, 0.62, 0.74, 0.86, 1].map((t) => x0 + W * t);
    for (const cx of cols.slice(1, -1)) line(P(cx, y0), P(cx, y0 + tb), 0.35);
    const lab = 2 / pu, big = (tb > 25 / pu ? 5 : 4) / pu, mid = 3 / pu, pad = 2.5 / pu;
    const cell = (i: number, label: string, value: string, h = mid) => { text(cols[i] + pad, y0 + tb - pad - lab, lab, label.toUpperCase()); text(cols[i] + pad, y0 + pad + 1 / pu, h, value); };
    text(cols[0] + pad, y0 + tb - pad - lab, lab, "PROJECT");
    text(cols[0] + pad, y0 + tb / 2 - big / 2, big, f.project ?? "Project name");
    if (f.drawnBy) text(cols[0] + pad, y0 + pad, lab, `Drawn by ${f.drawnBy}`);
    cell(1, "Drawing title", f.title ?? L.name);
    cell(2, "Sheet no.", f.number ?? `${String(dwg.layouts.indexOf(L) + 1).padStart(2, "0")}`, big);
    cell(3, "Scale", scale);
    cell(4, "Date", date);
    return dwg.entities.filter((e) => e.layer === layer).length;
  });
}

/** Make a new layout: sheet, title block and one viewport fitted to the model. */
export function newLayout(dwg: Drawing, name?: string, paper = "A3", orientation: "landscape" | "portrait" = "landscape", withViewport = true) {
  const [w, h] = sheetSize(paper, orientation);
  const L = dwg.addLayout({ name: name || nextLayoutName(dwg), paper: paper.toUpperCase() in PAPERS ? paper.toUpperCase() : "A3", w, h });
  if (withViewport && dwg.modelEntities().length) addViewport(dwg, L);
  titleBlock(dwg, L);
  return L;
}

export const isModel = (name: string) => name.toLowerCase() === MODEL.toLowerCase();
