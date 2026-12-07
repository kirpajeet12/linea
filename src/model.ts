// Linea drawing model: plain data, easy to serialize and to drive from Claude.
import type { LtDef } from "./linetype";

export interface Pt { x: number; y: number }

/** Common properties. Missing lt / lw / color mean ByLayer; lts is the object's own linetype scale. */
interface Base { id: number; layer: string; color?: number /* ACI override */; lt?: string; lw?: number /* mm, -3 = Default */; lts?: number }
export interface Line extends Base { type: "line"; a: Pt; b: Pt }
export interface Circle extends Base { type: "circle"; c: Pt; r: number }
/** Arc angles in degrees, counter-clockwise from start to end (same as DXF). */
export interface Arc extends Base { type: "arc"; c: Pt; r: number; start: number; end: number }
export interface Poly extends Base { type: "poly"; pts: Pt[]; closed: boolean }
/** Text. With `att` it is an attribute definition (ATTDEF): `text` is the default value and the
 *  tag is shown; inside a block it becomes a fill-in field on every insert of that block. */
export interface Text extends Base { type: "text"; p: Pt; h: number; text: string; rot: number; att?: AttDef }
export interface AttDef { tag: string; prompt: string; invisible?: boolean }
/** Aligned dimension between a and b, dimension line offset by `off` (signed, left of a->b). */
export interface Dim extends Base { type: "dim"; a: Pt; b: Pt; off: number; h: number }
export interface PointE extends Base { type: "point"; p: Pt }
/** Filled or patterned area. Loops are closed point rings; inner loops are holes (even-odd). */
export interface Hatch extends Base { type: "hatch"; loops: Pt[][]; pattern: string; scale: number; angle: number }
/** 3D mesh: vertices [x,y,z] and faces as vertex-index lists. A 2-index face is a bare edge
 *  (used for 3D lines and 3D polylines). Shown in plan in Top view and shaded in 3D views. */
export interface Mesh extends Base { type: "mesh"; v: [number, number, number][]; f: number[][] }
/** Attribute value on an insert (ATTRIB), positioned in world coordinates. */
export interface Attrib { tag: string; value: string; p: Pt; h: number; rot: number; invisible?: boolean; layer?: string; color?: number }
/** A placed block (INSERT): world = p + R(rot) * diag(sx, sy) * (local - block.base). */
export interface Insert extends Base { type: "insert"; name: string; p: Pt; sx: number; sy: number; rot: number; attribs: Attrib[] }
/** Block definition. Entities are stored in block coordinates around `base`. Entities on layer
 *  "0" take the insert's layer, and colour 0 (BYBLOCK) takes the insert's colour. */
export interface BlockDef { name: string; base: Pt; ents: Entity[]; anon?: boolean }
/** Layout viewport (paper space only): a window of size w x h centred at c on the sheet, showing
 *  model space around `view` at `k` paper units per drawing unit (1:100 in mm = 0.01). */
export interface Vport extends Base { type: "vport"; c: Pt; w: number; h: number; view: Pt; k: number; locked?: boolean }
export type Entity = Line | Circle | Arc | Poly | Text | Dim | PointE | Hatch | Mesh | Insert | Vport;
export type NewEntity = Entity extends infer E ? E extends Entity ? Omit<E, "id" | "layer"> & { layer?: string; id?: number } : never : never;

export interface Layer { name: string; color: number; visible: boolean; locked: boolean; lt?: string; lw?: number; plot?: boolean }
/** A paper-space sheet, w x h paper units (millimetres unless pu says otherwise); (ox, oy) is the sheet's lower-left corner. */
export interface Layout { name: string; paper: string; w: number; h: number; ox?: number; oy?: number; pu?: number /* mm per paper unit, 25.4 for inch layouts */; ents: Entity[] }
export const MODEL = "Model";
/** Properties a piece cut or copied from `e` keeps. */
export const propsOf = (e: Entity) => ({ layer: e.layer, ...(e.color ? { color: e.color } : {}), ...(e.lt ? { lt: e.lt } : {}), ...(e.lw !== undefined ? { lw: e.lw } : {}), ...(e.lts ? { lts: e.lts } : {}) });

export class Drawing {
  entities: Entity[] = [];
  layers: Layer[] = [{ name: "0", color: 7, visible: true, locked: false }];
  current = "0";
  units = "mm";
  /** Block definitions by name. The object is kept (mutated in place) so helpers can hold it. */
  readonly blocks: Record<string, BlockDef> = {};
  /** Loaded linetypes (the DXF LTYPE table, CONTINUOUS not included). */
  linetypes: LtDef[] = [];
  ltscale = 1;
  /** Linetype and lineweight given to newly drawn objects (undefined = ByLayer). */
  celtype?: string; celweight?: number;
  /** "Model" or the name of the layout being shown. `entities` always holds that space's objects. */
  space = MODEL;
  layouts: Layout[] = [];
  private modelStash: Entity[] = [];
  private nextId = 1;
  private undoStack: string[] = [];
  private redoStack: string[] = [];
  onChange: () => void = () => {};
  constructor() { useBlocks(this); }

  layer(name: string): Layer {
    let l = this.layers.find((x) => x.name === name);
    if (!l) { l = { name, color: 7, visible: true, locked: false }; this.layers.push(l); }
    return l;
  }

  snapshot() { return JSON.stringify({ e: this.entities, l: this.layers, c: this.current, n: this.nextId, u: this.units, b: this.blocks, x: this.extras() }); }
  restore(s: string) { this.restoreExtras(JSON.parse(s).x);
    const o = JSON.parse(s);
    this.entities = o.e; this.layers = o.l; this.current = o.c; this.nextId = o.n; this.units = o.u ?? "mm";
    this.setBlocks(o.b ?? {});
  }
  /** Replace every block definition (keeps the same object). */
  setBlocks(b: Record<string, BlockDef>) { for (const k of Object.keys(this.blocks)) delete this.blocks[k]; Object.assign(this.blocks, b); useBlocks(this); blocksChanged(); }
  /** Add or redefine a block; every insert of it updates. */
  defineBlock(def: BlockDef) { this.blocks[def.name] = def; useBlocks(this); blocksChanged(); }
  /** How many inserts of each block there are (model space and nested in other blocks). */
  blockUses(): Record<string, number> {
    const n: Record<string, number> = {};
    const walk = (ents: Entity[]) => { for (const e of ents) if (e.type === "insert") n[e.name] = (n[e.name] ?? 0) + 1; };
    walk(this.entities); for (const b of Object.values(this.blocks)) walk(b.ents);
    return n;
  }
  /** Call before every user-visible change so it can be undone. */
  checkpoint() {
    if (this.groupMark >= 0) this.undoStack.length = Math.min(this.undoStack.length, this.groupMark);
    this.undoStack.push(this.snapshot()); if (this.groupMark < 0 && this.undoStack.length > 200) this.undoStack.shift(); this.redoStack = [];
  }
  /** Make everything until endGroup() one undo step (used by LISP programs). */
  private groupMark = -1;
  beginGroup() { if (this.groupMark >= 0) return false; this.checkpoint(); this.groupMark = this.undoStack.length; return true; }
  endGroup() {
    if (this.groupMark < 0) return;
    if (this.undoStack.length >= this.groupMark) {
      this.undoStack.length = this.groupMark;
      if (this.undoStack[this.groupMark - 1] === this.snapshot()) this.undoStack.pop(); // nothing changed
    }
    this.groupMark = -1;
  }
  undo() { const s = this.undoStack.pop(); if (!s) return false; this.redoStack.push(this.snapshot()); this.restore(s); this.onChange(); return true; }
  redo() { const s = this.redoStack.pop(); if (!s) return false; this.undoStack.push(this.snapshot()); this.restore(s); this.onChange(); return true; }

  private extras() {
    return { sp: this.space, ms: this.space === MODEL ? undefined : this.modelStash, lo: this.layouts.map((L) => (L.name === this.space ? { ...L, ents: [] } : L)),
      lt: this.linetypes, lts: this.ltscale, ct: this.celtype, cw: this.celweight };
  }
  private restoreExtras(x: any) {
    this.space = x?.sp ?? MODEL; this.modelStash = x?.ms ?? []; this.layouts = x?.lo ?? [];
    this.linetypes = x?.lt ?? []; this.ltscale = x?.lts ?? 1; this.celtype = x?.ct; this.celweight = x?.cw;
  }

  // ---------- model space and layouts ----------
  /** Model-space objects, whichever space is showing. */
  modelEntities(): Entity[] { return this.space === MODEL ? this.entities : this.modelStash; }
  /** Objects of a space by name ("Model" or a layout). */
  spaceEntities(name: string): Entity[] {
    if (name === this.space) return this.entities;
    if (name === MODEL) return this.modelStash;
    return this.layouts.find((l) => l.name === name)?.ents ?? [];
  }
  /** Every object in the drawing, model space first. */
  allEntities(): Entity[] { return [MODEL, ...this.layouts.map((l) => l.name)].flatMap((n) => this.spaceEntities(n)); }
  layout(name = this.space) { return this.layouts.find((l) => l.name.toLowerCase() === name.toLowerCase()); }
  /** Show model space or a layout. Returns false when there is no such layout. */
  setSpace(name: string) {
    const target = name.toLowerCase() === MODEL.toLowerCase() ? null : this.layout(name);
    if (!target && name.toLowerCase() !== MODEL.toLowerCase()) return false;
    const to = target ? target.name : MODEL; if (to === this.space) return true;
    if (this.space === MODEL) this.modelStash = this.entities; else { const cur = this.layout(this.space); if (cur) cur.ents = this.entities; }
    this.entities = target ? target.ents : this.modelStash; this.space = to; return true;
  }
  addLayout(L: Omit<Layout, "ents"> & { ents?: Entity[] }) {
    let name = L.name; for (let i = 2; this.layout(name) || name.toLowerCase() === "model"; i++) name = `${L.name} (${i})`;
    const lay = { ents: [], ...L, name }; this.layouts.push(lay); return lay;
  }
  removeLayout(name: string) {
    const L = this.layout(name); if (!L) return false;
    if (this.space === L.name) this.setSpace(MODEL);
    this.layouts = this.layouts.filter((x) => x !== L); return true;
  }
  renameLayout(from: string, to: string) {
    const L = this.layout(from); if (!L || !to.trim() || this.layout(to) || /^model$/i.test(to)) return false;
    if (this.space === L.name) this.space = to; L.name = to; return true;
  }
  /** Linetype pattern by name, or undefined for a solid line. */
  linetype(name?: string) { return name ? this.linetypes.find((l) => l.name.toUpperCase() === name.toUpperCase()) : undefined; }

  /** Add a newly drawn object: it picks up the current linetype and lineweight. */
  draw(e: NewEntity): Entity {
    return this.add({ ...(this.celtype ? { lt: this.celtype } : {}), ...(this.celweight !== undefined ? { lw: this.celweight } : {}), ...e } as NewEntity);
  }
  add(e: NewEntity): Entity {
    const ent = { ...e, id: this.nextId++, layer: e.layer ?? this.current } as Entity;
    this.layer(ent.layer);
    this.entities.push(ent);
    return ent;
  }
  remove(ids: Set<number>) { this.entities = this.entities.filter((e) => !ids.has(e.id)); }
  clear() {
    this.entities = []; this.layers = [{ name: "0", color: 7, visible: true, locked: false }]; this.current = "0";
    this.space = MODEL; this.layouts = []; this.modelStash = []; this.linetypes = []; this.ltscale = 1; this.celtype = undefined; this.celweight = undefined;
    this.setBlocks({});
  }
  get(id: number) { return this.entities.find((e) => e.id === id); }
}

// ---------- geometry helpers ----------
export const P = (x: number, y: number): Pt => ({ x, y });
export const dist = (a: Pt, b: Pt) => Math.hypot(b.x - a.x, b.y - a.y);
export const mid = (a: Pt, b: Pt) => P((a.x + b.x) / 2, (a.y + b.y) / 2);
export const deg = (r: number) => (r * 180) / Math.PI;
export const rad = (d: number) => (d * Math.PI) / 180;
export const norm360 = (a: number) => ((a % 360) + 360) % 360;
export const polar = (c: Pt, r: number, aDeg: number) => P(c.x + r * Math.cos(rad(aDeg)), c.y + r * Math.sin(rad(aDeg)));

export function distToSeg(p: Pt, a: Pt, b: Pt) {
  const dx = b.x - a.x, dy = b.y - a.y, L = dx * dx + dy * dy;
  let t = L ? ((p.x - a.x) * dx + (p.y - a.y) * dy) / L : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}
export function angleInArc(a: number, start: number, end: number) {
  a = norm360(a); start = norm360(start); end = norm360(end);
  return start <= end ? a >= start && a <= end : a >= start || a <= end;
}
/** Circle through three points, or null when they're collinear. */
export function circle3(p1: Pt, p2: Pt, p3: Pt): { c: Pt; r: number } | null {
  const d = 2 * (p1.x * (p2.y - p3.y) + p2.x * (p3.y - p1.y) + p3.x * (p1.y - p2.y));
  if (Math.abs(d) < 1e-12) return null;
  const s1 = p1.x ** 2 + p1.y ** 2, s2 = p2.x ** 2 + p2.y ** 2, s3 = p3.x ** 2 + p3.y ** 2;
  const c = P((s1 * (p2.y - p3.y) + s2 * (p3.y - p1.y) + s3 * (p1.y - p2.y)) / d,
              (s1 * (p3.x - p2.x) + s2 * (p1.x - p3.x) + s3 * (p2.x - p1.x)) / d);
  return { c, r: dist(c, p1) };
}
/** Arc from 3 points (start, through, end). */
export function arc3(p1: Pt, p2: Pt, p3: Pt) {
  const cc = circle3(p1, p2, p3); if (!cc) return null;
  const a1 = deg(Math.atan2(p1.y - cc.c.y, p1.x - cc.c.x));
  const a2 = deg(Math.atan2(p2.y - cc.c.y, p2.x - cc.c.x));
  const a3 = deg(Math.atan2(p3.y - cc.c.y, p3.x - cc.c.x));
  // CCW from a1 to a3 must pass a2; otherwise swap.
  return angleInArc(a2, a1, a3) ? { ...cc, start: norm360(a1), end: norm360(a3) } : { ...cc, start: norm360(a3), end: norm360(a1) };
}

export function bbox(ents: Entity[]) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  const add = (p: Pt) => { x0 = Math.min(x0, p.x); y0 = Math.min(y0, p.y); x1 = Math.max(x1, p.x); y1 = Math.max(y1, p.y); };
  for (const e of ents) {
    switch (e.type) {
      case "line": add(e.a); add(e.b); break;
      case "circle": add(P(e.c.x - e.r, e.c.y - e.r)); add(P(e.c.x + e.r, e.c.y + e.r)); break;
      case "arc": add(polar(e.c, e.r, e.start)); add(polar(e.c, e.r, e.end)); for (const q of [0, 90, 180, 270]) if (angleInArc(q, e.start, e.end)) add(polar(e.c, e.r, q)); break;
      case "poly": e.pts.forEach(add); break;
      case "text": textCorners(e).forEach(add); break;
      case "dim": add(e.a); add(e.b); { const g = dimGeom(e); add(g.d1); add(g.d2); } break;
      case "point": add(e.p); break;
      case "hatch": e.loops.forEach((l) => l.forEach(add)); break;
      case "mesh": e.v.forEach((q) => add(P(q[0], q[1]))); break;
      case "insert": { const b = bbox(flatInsert(e)); if (b) { add(P(b.x0, b.y0)); add(P(b.x1, b.y1)); } else add(e.p); break; }
      case "vport": add(P(e.c.x - e.w / 2, e.c.y - e.h / 2)); add(P(e.c.x + e.w / 2, e.c.y + e.h / 2)); break;
    }
  }
  return isFinite(x0) ? { x0, y0, x1, y1 } : null;
}

/** Approximate outline of a text (0.6 h per character), rotated. */
export function textCorners(e: Text): Pt[] {
  const w = e.h * 0.6 * Math.max(1, e.text.length), c = Math.cos(rad(e.rot)), s = Math.sin(rad(e.rot));
  return [[0, 0], [w, 0], [w, e.h], [0, e.h]].map(([x, y]) => P(e.p.x + x * c - y * s, e.p.y + x * s + y * c));
}

/** Unique edges of a mesh as index pairs. */
export function meshEdges(m: Mesh): [number, number][] {
  const seen = new Set<string>(), out: [number, number][] = [];
  for (const f of m.f) for (let i = 0; i < f.length; i++) {
    if (f.length === 2 && i === 1) break;
    const a = f[i], b = f[(i + 1) % f.length]; const k = a < b ? `${a},${b}` : `${b},${a}`;
    if (!seen.has(k)) { seen.add(k); out.push([a, b]); }
  }
  return out;
}

export function dimGeom(e: Dim) {
  const L = dist(e.a, e.b) || 1;
  const nx = -(e.b.y - e.a.y) / L, ny = (e.b.x - e.a.x) / L;
  const d1 = P(e.a.x + nx * e.off, e.a.y + ny * e.off), d2 = P(e.b.x + nx * e.off, e.b.y + ny * e.off);
  const ang = deg(Math.atan2(e.b.y - e.a.y, e.b.x - e.a.x));
  const textAng = ang > 90 || ang <= -90 ? ang + 180 : ang;
  return { d1, d2, nx, ny, len: dist(e.a, e.b), ang, textAng, textPos: P((d1.x + d2.x) / 2 + nx * e.h * 0.4, (d1.y + d2.y) / 2 + ny * e.h * 0.4) };
}

/** Hit test in world units. */
export function hitDist(e: Entity, p: Pt): number {
  switch (e.type) {
    case "line": return distToSeg(p, e.a, e.b);
    case "circle": return Math.abs(dist(p, e.c) - e.r);
    case "arc": {
      const a = deg(Math.atan2(p.y - e.c.y, p.x - e.c.x));
      if (angleInArc(a, e.start, e.end)) return Math.abs(dist(p, e.c) - e.r);
      return Math.min(dist(p, polar(e.c, e.r, e.start)), dist(p, polar(e.c, e.r, e.end)));
    }
    case "poly": {
      let m = Infinity; const n = e.pts.length;
      for (let i = 0; i < n - 1 + (e.closed ? 1 : 0); i++) m = Math.min(m, distToSeg(p, e.pts[i], e.pts[(i + 1) % n]));
      return n === 1 ? dist(p, e.pts[0]) : m;
    }
    case "text": return insideLoops(p, [textCorners(e)]) ? 0 : Infinity;
    case "dim": { const g = dimGeom(e); return Math.min(distToSeg(p, g.d1, g.d2), dist(p, g.textPos)); }
    case "point": return dist(p, e.p);
    case "mesh": { let m = Infinity; for (const [a, b] of meshEdges(e)) m = Math.min(m, distToSeg(p, P(e.v[a][0], e.v[a][1]), P(e.v[b][0], e.v[b][1]))); return m; }
    case "insert": { let m = dist(p, e.p); for (const x of flatInsert(e)) m = Math.min(m, hitDist(x, p)); return m; }
    case "vport": { const r = vportRing(e); let m = Infinity; for (let i = 0; i < 4; i++) m = Math.min(m, distToSeg(p, r[i], r[(i + 1) % 4])); return m; }
    case "hatch": {
      if (insideLoops(p, e.loops)) return 0;
      let m = Infinity; for (const l of e.loops) for (let i = 0; i < l.length; i++) m = Math.min(m, distToSeg(p, l[i], l[(i + 1) % l.length]));
      return m;
    }
  }
}

/** Even-odd point-in-polygon over several rings. */
export function insideLoops(p: Pt, loops: Pt[][]) {
  let inside = false;
  for (const l of loops) for (let i = 0, j = l.length - 1; i < l.length; j = i++) {
    const a = l[i], b = l[j];
    if ((a.y > p.y) !== (b.y > p.y) && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}

export function transform(e: Entity, f: (p: Pt) => Pt, rotDeg = 0, scale = 1): Entity {
  const c = structuredClone(e) as Entity;
  switch (c.type) {
    case "line": c.a = f(c.a); c.b = f(c.b); break;
    case "circle": c.c = f(c.c); c.r *= scale; break;
    case "arc": c.c = f(c.c); c.r *= scale; c.start = norm360(c.start + rotDeg); c.end = norm360(c.end + rotDeg); break;
    case "poly": c.pts = c.pts.map(f); break;
    case "text": c.p = f(c.p); c.h *= scale; c.rot = norm360(c.rot + rotDeg); break;
    case "dim": c.a = f(c.a); c.b = f(c.b); c.off *= scale; c.h *= scale; break;
    case "point": c.p = f(c.p); break;
    case "hatch": c.loops = c.loops.map((l) => l.map(f)); c.scale *= scale; c.angle = norm360(c.angle + rotDeg); break;
    case "mesh": c.v = c.v.map(([x, y, z]) => { const q = f(P(x, y)); return [q.x, q.y, z * scale] as [number, number, number]; }); break;
    case "insert": c.p = f(c.p); c.sx *= scale; c.sy *= scale; c.rot = norm360(c.rot + rotDeg);
      for (const a of c.attribs) { a.p = f(a.p); a.h *= scale; a.rot = norm360(a.rot + rotDeg); } break;
    case "vport": { c.c = f(c.c); c.w *= Math.abs(scale); c.h *= Math.abs(scale); c.k *= Math.abs(scale); break; }
  }
  return c;
}

/** Points the cursor can snap to. */
export function snapPoints(e: Entity): { p: Pt; kind: string }[] {
  switch (e.type) {
    case "line": return [{ p: e.a, kind: "end" }, { p: e.b, kind: "end" }, { p: mid(e.a, e.b), kind: "mid" }];
    case "circle": return [{ p: e.c, kind: "center" }, ...[0, 90, 180, 270].map((a) => ({ p: polar(e.c, e.r, a), kind: "quad" }))];
    case "arc": return [{ p: e.c, kind: "center" }, { p: polar(e.c, e.r, e.start), kind: "end" }, { p: polar(e.c, e.r, e.end), kind: "end" },
      { p: polar(e.c, e.r, e.start + norm360(e.end - e.start) / 2), kind: "mid" }];
    case "poly": {
      const out = e.pts.map((p) => ({ p, kind: "end" })); const n = e.pts.length;
      for (let i = 0; i < n - 1 + (e.closed ? 1 : 0); i++) out.push({ p: mid(e.pts[i], e.pts[(i + 1) % n]), kind: "mid" });
      return out;
    }
    case "text": return [{ p: e.p, kind: "ins" }];
    case "dim": return [{ p: e.a, kind: "end" }, { p: e.b, kind: "end" }];
    case "point": return [{ p: e.p, kind: "node" }];
    case "hatch": return [];
    case "mesh": return e.v.length <= 64 ? e.v.map((q) => ({ p: P(q[0], q[1]), kind: "end" })) : [];
    case "insert": { const out = [{ p: e.p, kind: "ins" }]; for (const x of flatInsert(e)) { if (out.length > 400) break; out.push(...snapPoints(x)); } return out; }
    case "vport": return [...vportRing(e).map((p) => ({ p, kind: "end" })), { p: e.c, kind: "center" }];
  }
}

/** Tessellate a circle or arc into points (CCW). */
export function arcPts(c: Pt, r: number, start: number, end: number, full = false): Pt[] {
  const sweep = full ? 360 : norm360(end - start) || 360;
  const n = Math.max(8, Math.ceil(sweep / 5));
  const out: Pt[] = [];
  for (let i = 0; i <= n; i++) out.push(polar(c, r, start + (sweep * i) / n));
  if (full) out.pop();
  return out;
}

// AutoCAD Color Index -> CSS for the first few, grey otherwise.
const ACI: Record<number, string> = { 1: "#ff3b3b", 2: "#ffe14d", 3: "#3ddc63", 4: "#3fd5e6", 5: "#4d7cff", 6: "#ff4dd8", 7: "#e8ecf2", 8: "#8a8f99", 9: "#c0c4cc", 30: "#ff9a2e", 40: "#ffbf3b", 140: "#4dc3ff", 150: "#4d9aff", 210: "#d24dff", 250: "#5a5f66", 251: "#7a7f86", 252: "#9a9fa6", 253: "#babfc6", 254: "#dadfe6", 255: "#ffffff" };
export function aciColor(i: number) { return ACI[i] ?? (i >= 10 && i <= 249 ? `hsl(${((i - 10) / 240) * 360}, 75%, 60%)` : "#c0c4cc"); }

// ---------- blocks ----------
// Geometry helpers (bbox, hit test, snaps) need the block table but only get an entity, so the
// drawing in use registers its table here. The app has one drawing; tools that build a second one
// call useBlocks() again for the drawing they work on.
let BLOCKS: Record<string, BlockDef> = {};
let blockVer = 0;
export function useBlocks(d: { blocks: Record<string, BlockDef> }) { if (BLOCKS !== d.blocks) { BLOCKS = d.blocks; blockVer++; } }
export function blocksChanged() { blockVer++; }

/** 2D affine matrix [a, b, c, d, e, f]: x' = a x + c y + e, y' = b x + d y + f. */
export type Mat = [number, number, number, number, number, number];
export const applyM = (m: Mat, p: Pt) => P(m[0] * p.x + m[2] * p.y + m[4], m[1] * p.x + m[3] * p.y + m[5]);
export function insertMatrix(e: { p: Pt; sx: number; sy: number; rot: number }, base: Pt): Mat {
  const c = Math.cos(rad(e.rot)), s = Math.sin(rad(e.rot));
  const a = c * e.sx, b = s * e.sx, cc = -s * e.sy, d = c * e.sy;
  return [a, b, cc, d, e.p.x - (a * base.x + cc * base.y), e.p.y - (b * base.x + d * base.y)];
}
const mulM = (m: Mat, n: Mat): Mat => [m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1], m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3], m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5]];
/** Uniform scale (possibly mirrored) or null when the matrix stretches or skews. */
function similarity(m: Mat): { s: number; rot: number; flip: boolean } | null {
  const sx = Math.hypot(m[0], m[1]), sy = Math.hypot(m[2], m[3]);
  if (Math.abs(sx - sy) > 1e-9 * Math.max(1, sx) || Math.abs(m[0] * m[2] + m[1] * m[3]) > 1e-9 * Math.max(1, sx * sy)) return null;
  return { s: sx, rot: deg(Math.atan2(m[1], m[0])), flip: m[0] * m[3] - m[1] * m[2] < 0 };
}
const dirAngle = (m: Mat, aDeg: number) => deg(Math.atan2(m[1] * Math.cos(rad(aDeg)) + m[3] * Math.sin(rad(aDeg)), m[0] * Math.cos(rad(aDeg)) + m[2] * Math.sin(rad(aDeg))));

/** Map an entity through a matrix. Circles and arcs that get stretched become polylines.
 *  Nested inserts stay inserts when that is exact (keepInserts), otherwise they are expanded. */
export function xformEntity(e: Entity, m: Mat, keepInserts = false, depth = 0): Entity[] {
  const f = (p: Pt) => applyM(m, p); const sim = similarity(m); const c = structuredClone(e) as Entity;
  const sAvg = Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2])) || 1;
  switch (c.type) {
    case "line": c.a = f(c.a); c.b = f(c.b); return [c];
    case "poly": c.pts = c.pts.map(f); return [c];
    case "point": c.p = f(c.p); return [c];
    case "hatch": c.loops = c.loops.map((l) => l.map(f)); c.scale *= sAvg; c.angle = norm360(dirAngle(m, c.angle)); return [c];
    case "vport": c.c = f(c.c); c.w *= sAvg; c.h *= sAvg; c.k *= sAvg; return [c];
    case "mesh": c.v = c.v.map(([x, y, z]) => { const q = f(P(x, y)); return [q.x, q.y, z * sAvg] as [number, number, number]; }); return [c];
    case "text": c.p = f(c.p); c.h *= Math.hypot(m[2], m[3]); c.rot = norm360(dirAngle(m, c.rot)); return [c];
    case "dim": c.a = f(c.a); c.b = f(c.b); c.off *= sAvg * (sim?.flip ? -1 : 1); c.h *= sAvg; return [c];
    case "circle": case "arc": {
      if (!sim) {
        const pts = (c.type === "circle" ? arcPts(c.c, c.r, 0, 360, true) : arcPts(c.c, c.r, c.start, c.end)).map(f);
        const { c: _c, r: _r, ...rest } = c as any; delete rest.start; delete rest.end;
        return [{ ...rest, type: "poly", pts, closed: c.type === "circle" } as Entity];
      }
      if (c.type === "arc") { const s0 = dirAngle(m, c.start), s1 = dirAngle(m, c.end); [c.start, c.end] = sim.flip ? [norm360(s1), norm360(s0)] : [norm360(s0), norm360(s1)]; }
      c.c = f(c.c); c.r *= sim.s; return [c];
    }
    case "insert": {
      const def = BLOCKS[c.name]; if (!def || depth > 16) return [];
      const attribs = c.attribs.map((a) => ({ ...a, p: f(a.p), h: a.h * Math.hypot(m[2], m[3]), rot: norm360(dirAngle(m, a.rot)) }));
      if (keepInserts) {
        const im = insertMatrix(c, def.base);
        const total = mulM(m, im);
        // Exact as an insert when the combined matrix is rotation * axis scale (no skew).
        const sx = Math.hypot(total[0], total[1]), rot = deg(Math.atan2(total[1], total[0]));
        const cs = Math.cos(rad(rot)), sn = Math.sin(rad(rot));
        const sy = -sn * total[2] + cs * total[3], skew = cs * total[2] + sn * total[3];
        if (Math.abs(skew) < 1e-9 * Math.max(1, sx)) return [{ ...c, p: f(c.p), sx, sy, rot: norm360(rot), attribs }];
      }
      return flatInsert({ ...c, attribs: [] }, depth).flatMap((x) => xformEntity(x, m, false, depth + 1)).concat(attribTexts({ ...c, attribs }));
    }
  }
}

const attribTexts = (e: Insert): Entity[] => e.attribs.filter((a) => !a.invisible && a.value !== "").map((a) => ({ id: e.id, type: "text", layer: a.layer && a.layer !== "0" ? a.layer : e.layer, ...(a.color ?? e.color ? { color: a.color ?? e.color } : {}), p: a.p, h: a.h, text: a.value, rot: a.rot } as Entity));

const flatCache = new WeakMap<Insert, { v: number; k: string; ents: Entity[] }>();
// Inserts are sometimes edited in place (properties panel, attedit), so the cache checks a short key too.
const insKey = (e: Insert) => `${e.name}|${e.p.x},${e.p.y}|${e.sx},${e.sy},${e.rot}|${e.layer}|${e.color}|` + e.attribs.map((a) => `${a.value}@${a.p.x},${a.p.y},${a.h},${a.rot},${a.invisible ? 1 : 0}`).join(";");
/** World-space entities an insert shows (nested blocks expanded, attributes as text). Cached. */
export function flatInsert(e: Insert, depth = 0): Entity[] {
  const key = insKey(e); const hit = flatCache.get(e); if (hit && hit.v === blockVer && hit.k === key) return hit.ents;
  const def = BLOCKS[e.name]; const out: Entity[] = [];
  if (def && depth <= 16) {
    const m = insertMatrix(e, def.base);
    for (const x of def.ents) {
      if (x.type === "text" && x.att) continue; // attribute definitions show through the insert's values
      const parts = x.type === "insert" ? flatInsert(x, depth + 1).flatMap((y) => xformEntity(y, m)) : xformEntity(x, m);
      for (const p of parts) {
        if (p.layer === "0") p.layer = e.layer;
        if (p.color === 0) { if (e.color) p.color = e.color; else delete p.color; }
        p.id = e.id; out.push(p);
      }
    }
  }
  out.push(...attribTexts(e));
  flatCache.set(e, { v: blockVer, k: key, ents: out });
  return out;
}

/** Entities with every insert expanded (for plotting, SVG and 3D views). */
export function flatten(ents: Entity[]): Entity[] {
  return ents.flatMap((e) => (e.type === "insert" ? flatInsert(e) : [e]));
}

/** Attribute values for a new insert, from the block's attribute definitions. */
export function attribsFor(def: BlockDef, ins: { p: Pt; sx: number; sy: number; rot: number }, values: Record<string, string> = {}): Attrib[] {
  const m = insertMatrix(ins, def.base);
  return def.ents.filter((x): x is Text => x.type === "text" && !!x.att).map((x) => ({
    tag: x.att!.tag, value: values[x.att!.tag.toUpperCase()] ?? x.text, p: applyM(m, x.p), h: x.h * Math.abs(ins.sy), rot: norm360(dirAngle(m, x.rot)),
    ...(x.att!.invisible ? { invisible: true } : {}), ...(x.layer !== "0" ? { layer: x.layer } : {}),
  }));
}

/** Corners of a viewport on the sheet (CCW from lower left). */
export function vportRing(v: { c: Pt; w: number; h: number }): Pt[] {
  return [P(v.c.x - v.w / 2, v.c.y - v.h / 2), P(v.c.x + v.w / 2, v.c.y - v.h / 2), P(v.c.x + v.w / 2, v.c.y + v.h / 2), P(v.c.x - v.w / 2, v.c.y + v.h / 2)];
}
/** "1:100" style label for a viewport or plot scale (k = paper mm per drawing unit). */
export function scaleLabel(k: number, units: string) {
  const mm = ({ mm: 1, cm: 10, m: 1000, in: 25.4, ft: 304.8 } as Record<string, number>)[units] ?? 1;
  const n = mm / k; const r = (v: number) => (Math.abs(v - Math.round(v)) < 1e-6 ? String(Math.round(v)) : (Math.round(v * 100) / 100).toString());
  return n >= 1 ? `1:${r(n)}` : `${r(1 / n)}:1`;
}
/** Parse "1:100", "2:1", "100" (meaning 1:100) or "0.01x" into k for the drawing's units. */
export function parseScale(s: string, units: string): number | null {
  const mm = ({ mm: 1, cm: 10, m: 1000, in: 25.4, ft: 304.8 } as Record<string, number>)[units] ?? 1;
  let m = s.match(/^(\d*\.?\d+):(\d*\.?\d+)$/); if (m) { const a = +m[1], b = +m[2]; return a > 0 && b > 0 ? (mm * a) / b : null; }
  m = s.match(/^(\d*\.?\d+)x$/i); if (m) return +m[1] > 0 ? +m[1] : null;
  m = s.match(/^(\d*\.?\d+)$/); if (m) return +m[1] > 0 ? mm / +m[1] : null;
  return null;
}
