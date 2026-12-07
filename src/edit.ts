// Editing geometry: intersections, trim, extend, offset, fillet, explode, hatch boundaries.
import { Drawing, Entity, NewEntity, Pt, P, dist, polar, deg, norm360, angleInArc, hitDist, arcPts, insideLoops, insertMatrix, xformEntity, propsOf } from "./model";

type Prim = { k: "seg"; a: Pt; b: Pt; i: number } | { k: "arc"; c: Pt; r: number; s: number; e: number; full: boolean; i: number };
const EPS = 1e-9;

export function prims(e: Entity): Prim[] {
  switch (e.type) {
    case "line": return [{ k: "seg", a: e.a, b: e.b, i: 0 }];
    case "circle": return [{ k: "arc", c: e.c, r: e.r, s: 0, e: 360, full: true, i: 0 }];
    case "arc": return [{ k: "arc", c: e.c, r: e.r, s: e.start, e: e.end, full: false, i: 0 }];
    case "poly": {
      const n = e.pts.length, out: Prim[] = [];
      for (let i = 0; i < n - 1 + (e.closed ? 1 : 0); i++) out.push({ k: "seg", a: e.pts[i], b: e.pts[(i + 1) % n], i });
      return out;
    }
    default: return [];
  }
}

const onArc = (p: Pt, q: Prim & { k: "arc" }) => q.full || angleInArc(deg(Math.atan2(p.y - q.c.y, p.x - q.c.x)), q.s, q.e);

/** Line (a + t(b-a)) against a circle: returns t values. */
function lineCircleT(a: Pt, b: Pt, c: Pt, r: number): number[] {
  const dx = b.x - a.x, dy = b.y - a.y, fx = a.x - c.x, fy = a.y - c.y;
  const A = dx * dx + dy * dy, B = 2 * (fx * dx + fy * dy), C = fx * fx + fy * fy - r * r;
  const D = B * B - 4 * A * C; if (D < 0 || A < EPS) return [];
  const sq = Math.sqrt(D); return D < 1e-12 ? [-B / (2 * A)] : [(-B - sq) / (2 * A), (-B + sq) / (2 * A)];
}
/** Line-line: t on first, u on second, or null if parallel. */
function lineLineTU(a: Pt, b: Pt, c: Pt, d: Pt): [number, number] | null {
  const rx = b.x - a.x, ry = b.y - a.y, sx = d.x - c.x, sy = d.y - c.y, den = rx * sy - ry * sx;
  if (Math.abs(den) < 1e-12) return null;
  const qx = c.x - a.x, qy = c.y - a.y;
  return [(qx * sy - qy * sx) / den, (qx * ry - qy * rx) / den];
}
const lerp = (a: Pt, b: Pt, t: number) => P(a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t);

export function intersect(p: Prim, q: Prim): Pt[] {
  if (p.k === "seg" && q.k === "seg") { const tu = lineLineTU(p.a, p.b, q.a, q.b); return tu && tu[0] >= -EPS && tu[0] <= 1 + EPS && tu[1] >= -EPS && tu[1] <= 1 + EPS ? [lerp(p.a, p.b, tu[0])] : []; }
  if (p.k === "arc" && q.k === "seg") return intersect(q, p);
  if (p.k === "seg" && q.k === "arc") return lineCircleT(p.a, p.b, q.c, q.r).filter((t) => t >= -EPS && t <= 1 + EPS).map((t) => lerp(p.a, p.b, t)).filter((x) => onArc(x, q));
  if (p.k === "arc" && q.k === "arc") {
    const d = dist(p.c, q.c); if (d < EPS || d > p.r + q.r + EPS || d < Math.abs(p.r - q.r) - EPS) return [];
    const a = (p.r * p.r - q.r * q.r + d * d) / (2 * d), h = Math.sqrt(Math.max(0, p.r * p.r - a * a));
    const m = P(p.c.x + (a * (q.c.x - p.c.x)) / d, p.c.y + (a * (q.c.y - p.c.y)) / d);
    const pts = h < 1e-9 ? [m] : [P(m.x + (h * (q.c.y - p.c.y)) / d, m.y - (h * (q.c.x - p.c.x)) / d), P(m.x - (h * (q.c.y - p.c.y)) / d, m.y + (h * (q.c.x - p.c.x)) / d)];
    return pts.filter((x) => onArc(x, p) && onArc(x, q));
  }
  return [];
}

/** Intersection points of an entity with every other visible entity, tagged with the primitive index. */
function cutsOn(dwg: Drawing, target: Entity, cutters?: Entity[]) {
  const mine = prims(target); const out: { p: Pt; i: number }[] = [];
  for (const o of cutters ?? dwg.entities) {
    if (o.id === target.id || !dwg.layer(o.layer).visible) continue;
    for (const q of prims(o)) for (const m of mine) for (const p of intersect(m, q)) out.push({ p, i: m.i });
  }
  return out;
}

export function pickEntity(dwg: Drawing, p: Pt, tol: number, types?: string[]): Entity | null {
  let best = tol, hit: Entity | null = null;
  for (const e of dwg.entities) {
    const L = dwg.layer(e.layer); if (!L.visible || L.locked || (types && !types.includes(e.type))) continue;
    const d = hitDist(e, p); if (d < best) { best = d; hit = e; }
  }
  return hit;
}

// ---- parameters along an entity ----
function segT(a: Pt, b: Pt, p: Pt) { const dx = b.x - a.x, dy = b.y - a.y, L = dx * dx + dy * dy; return L ? ((p.x - a.x) * dx + (p.y - a.y) * dy) / L : 0; }
const angOf = (c: Pt, p: Pt) => norm360(deg(Math.atan2(p.y - c.y, p.x - c.x)));
function polyParamNear(pts: Pt[], closed: boolean, p: Pt) {
  let best = Infinity, u = 0; const n = pts.length;
  for (let i = 0; i < n - 1 + (closed ? 1 : 0); i++) {
    const a = pts[i], b = pts[(i + 1) % n]; const t = Math.max(0, Math.min(1, segT(a, b, p)));
    const d = dist(p, lerp(a, b, t)); if (d < best) { best = d; u = i + t; }
  }
  return u;
}
function polyAt(pts: Pt[], u: number) { const n = pts.length; const i = Math.min(Math.floor(u), n - 1); const t = u - i; return t < 1e-12 ? pts[i % n] : lerp(pts[i % n], pts[(i + 1) % n], t); }
/** Sub-polyline from u0 to u1 (u1 may exceed n for closed wrap). */
function polySub(pts: Pt[], u0: number, u1: number): Pt[] {
  const n = pts.length; const out = [polyAt(pts, u0 % n)];
  for (let k = Math.floor(u0) + 1; k < u1 - 1e-9; k++) out.push(pts[k % n]);
  out.push(polyAt(pts, u1 >= n ? u1 - n : u1)); return out;
}

// ---- TRIM: remove the piece of the picked entity between its nearest cutting points ----
export function trimAt(dwg: Drawing, pick: Pt, tol: number): { ok: boolean; msg: string } {
  const e = pickEntity(dwg, pick, tol, ["line", "circle", "arc", "poly"]); if (!e) return { ok: false, msg: "trim: nothing to trim there" };
  const cuts = cutsOn(dwg, e); const out: NewEntity[] = []; const base = propsOf(e);
  const lohi = (vals: number[], v: number) => { let lo: number | null = null, hi: number | null = null; for (const x of vals) { if (x < v - 1e-9 && (lo === null || x > lo)) lo = x; if (x > v + 1e-9 && (hi === null || x < hi)) hi = x; } return [lo, hi] as const; };
  if (e.type === "line") {
    const ts = cuts.map((c) => segT(e.a, e.b, c.p)).filter((t) => t > 1e-9 && t < 1 - 1e-9);
    const [lo, hi] = lohi(ts, segT(e.a, e.b, pick));
    if (lo !== null) out.push({ ...base, type: "line", a: e.a, b: lerp(e.a, e.b, lo) });
    if (hi !== null) out.push({ ...base, type: "line", a: lerp(e.a, e.b, hi), b: e.b });
  } else if (e.type === "arc") {
    const sw = norm360(e.end - e.start) || 360; const sOf = (p: Pt) => norm360(angOf(e.c, p) - e.start) / sw;
    const ts = cuts.map((c) => sOf(c.p)).filter((t) => t > 1e-9 && t < 1 - 1e-9);
    const [lo, hi] = lohi(ts, sOf(pick));
    if (lo !== null) out.push({ ...base, type: "arc", c: e.c, r: e.r, start: e.start, end: norm360(e.start + lo * sw) });
    if (hi !== null) out.push({ ...base, type: "arc", c: e.c, r: e.r, start: norm360(e.start + hi * sw), end: e.end });
  } else if (e.type === "circle") {
    const angs = cuts.map((c) => angOf(e.c, c.p));
    if (angs.length === 1) return { ok: false, msg: "trim: a circle needs two cutting points" };
    if (angs.length >= 2) {
      const a0 = angOf(e.c, pick);
      const next = angs.reduce((b, a) => (norm360(a - a0) < norm360(b - a0) ? a : b));
      const prev = angs.reduce((b, a) => (norm360(a0 - a) < norm360(a0 - b) ? a : b));
      out.push({ ...base, type: "arc", c: e.c, r: e.r, start: next, end: prev });
    }
  } else if (e.type === "poly") {
    const n = e.pts.length; const us = cuts.map((c) => c.i + Math.max(0, Math.min(1, segT(e.pts[c.i], e.pts[(c.i + 1) % n], c.p))));
    const u0 = polyParamNear(e.pts, e.closed, pick);
    if (!e.closed) {
      const [lo, hi] = lohi(us.filter((u) => u > 1e-9 && u < n - 1 - 1e-9), u0);
      if (lo !== null) out.push({ ...base, type: "poly", pts: polySub(e.pts, 0, lo), closed: false });
      if (hi !== null) out.push({ ...base, type: "poly", pts: polySub(e.pts, hi, n - 1), closed: false });
    } else if (us.length === 1) return { ok: false, msg: "trim: a closed shape needs two cutting points" };
    else if (us.length >= 2) {
      const fwd = (u: number) => (u - u0 + n) % n;
      const next = us.reduce((b, u) => (fwd(u) < fwd(b) ? u : b)), prev = us.reduce((b, u) => (fwd(u) > fwd(b) ? u : b));
      out.push({ ...base, type: "poly", pts: polySub(e.pts, next, prev <= next ? prev + n : prev), closed: false });
    }
  }
  dwg.remove(new Set([e.id])); out.forEach((x) => dwg.add(x));
  return { ok: true, msg: out.length ? `trim: cut ${e.type}` : `trim: removed ${e.type} (nothing crossed it)` };
}

// ---- EXTEND: stretch the nearer end of a line or open polyline to the next boundary ----
export function extendAt(dwg: Drawing, pick: Pt, tol: number): { ok: boolean; msg: string } {
  const e = pickEntity(dwg, pick, tol, ["line", "poly"]); if (!e) return { ok: false, msg: "extend: pick a line or open polyline" };
  let a: Pt, b: Pt, set: (p: Pt) => void;
  if (e.type === "line") {
    const atB = dist(pick, e.b) < dist(pick, e.a); a = atB ? e.a : e.b; b = atB ? e.b : e.a;
    set = (p) => { if (atB) e.b = p; else e.a = p; };
  } else if (e.type === "poly" && !e.closed && e.pts.length >= 2) {
    const n = e.pts.length; const atEnd = dist(pick, e.pts[n - 1]) < dist(pick, e.pts[0]);
    a = atEnd ? e.pts[n - 2] : e.pts[1]; b = atEnd ? e.pts[n - 1] : e.pts[0];
    set = (p) => { if (atEnd) e.pts[n - 1] = p; else e.pts[0] = p; };
  } else return { ok: false, msg: "extend: pick a line or open polyline" };
  let best = Infinity;
  for (const o of dwg.entities) {
    if (o.id === e.id || !dwg.layer(o.layer).visible) continue;
    for (const q of prims(o)) {
      if (q.k === "seg") { const tu = lineLineTU(a, b, q.a, q.b); if (tu && tu[0] > 1 + 1e-9 && tu[1] >= -1e-9 && tu[1] <= 1 + 1e-9) best = Math.min(best, tu[0]); }
      else for (const t of lineCircleT(a, b, q.c, q.r)) if (t > 1 + 1e-9 && onArc(lerp(a, b, t), q)) best = Math.min(best, t);
    }
  }
  if (!isFinite(best)) return { ok: false, msg: "extend: no boundary in that direction" };
  set(lerp(a, b, best)); return { ok: true, msg: `extend: +${(dist(a, b) * (best - 1)).toFixed(2)}` };
}

// ---- OFFSET: parallel copy at a distance, on the side of `side` ----
export function offsetAt(dwg: Drawing, d: number, pick: Pt, side: Pt, tol: number): { ok: boolean; msg: string } {
  const e = pickEntity(dwg, pick, tol, ["line", "circle", "arc", "poly"]); if (!e) return { ok: false, msg: "offset: pick a line, circle, arc or polyline" };
  const base = propsOf(e);
  const shift = (a: Pt, b: Pt, s: number): [Pt, Pt] => { const L = dist(a, b) || 1; const nx = (-(b.y - a.y) / L) * s, ny = ((b.x - a.x) / L) * s; return [P(a.x + nx, a.y + ny), P(b.x + nx, b.y + ny)]; };
  const sideSign = (a: Pt, b: Pt) => Math.sign((b.x - a.x) * (side.y - a.y) - (b.y - a.y) * (side.x - a.x)) || 1;
  if (e.type === "line") { const [a, b] = shift(e.a, e.b, d * sideSign(e.a, e.b)); dwg.add({ ...base, type: "line", a, b }); }
  else if (e.type === "circle" || e.type === "arc") {
    const r = dist(side, e.c) > e.r ? e.r + d : e.r - d; if (r <= 0) return { ok: false, msg: "offset: distance is larger than the radius" };
    dwg.add({ ...e, id: undefined, r } as NewEntity);
  } else if (e.type === "poly") {
    const n = e.pts.length; const u = polyParamNear(e.pts, e.closed, pick); const i0 = Math.min(Math.floor(u), n - 2 + (e.closed ? 1 : 0));
    const s = d * sideSign(e.pts[i0], e.pts[(i0 + 1) % n]);
    const segs: [Pt, Pt][] = []; for (let i = 0; i < n - 1 + (e.closed ? 1 : 0); i++) segs.push(shift(e.pts[i], e.pts[(i + 1) % n], s));
    const join = (p: [Pt, Pt], q: [Pt, Pt]) => { const tu = lineLineTU(p[0], p[1], q[0], q[1]); return tu ? lerp(p[0], p[1], tu[0]) : p[1]; };
    const pts: Pt[] = [];
    if (e.closed) for (let i = 0; i < segs.length; i++) pts.push(join(segs[(i - 1 + segs.length) % segs.length], segs[i]));
    else { pts.push(segs[0][0]); for (let i = 1; i < segs.length; i++) pts.push(join(segs[i - 1], segs[i])); pts.push(segs[segs.length - 1][1]); }
    dwg.add({ ...base, type: "poly", pts, closed: e.closed });
  }
  return { ok: true, msg: `offset ${d}` };
}

// ---- FILLET: round (r > 0) or sharpen (r = 0) the corner between two lines ----
export function filletAt(dwg: Drawing, r: number, p1: Pt, p2: Pt, tol: number): { ok: boolean; msg: string } {
  const l1 = pickEntity(dwg, p1, tol, ["line"]), l2 = pickEntity(dwg, p2, tol, ["line"]);
  if (!l1 || !l2 || l1.type !== "line" || l2.type !== "line" || l1.id === l2.id) return { ok: false, msg: "fillet: pick two different lines" };
  const tu = lineLineTU(l1.a, l1.b, l2.a, l2.b); if (!tu) return { ok: false, msg: "fillet: the lines are parallel" };
  const X = lerp(l1.a, l1.b, tu[0]);
  // Keep the side of each line where it was picked.
  const keep = (l: typeof l1, pk: Pt) => {
    const dx = l.b.x - l.a.x, dy = l.b.y - l.a.y; const along = (q: Pt) => (q.x - X.x) * dx + (q.y - X.y) * dy;
    const sgn = Math.sign(along(pk)) || 1; const far = along(l.b) * sgn >= along(l.a) * sgn ? l.b : l.a;
    const L = dist(X, far) || 1; return { far, d: P((far.x - X.x) / L, (far.y - X.y) / L), len: L };
  };
  const k1 = keep(l1, p1), k2 = keep(l2, p2);
  if (r <= 0) { l1.a = X; l1.b = k1.far; l2.a = X; l2.b = k2.far; return { ok: true, msg: "fillet: corner" }; }
  const cosT = k1.d.x * k2.d.x + k1.d.y * k2.d.y; const th = Math.acos(Math.max(-1, Math.min(1, cosT)));
  if (th < 1e-6 || Math.PI - th < 1e-6) return { ok: false, msg: "fillet: the lines are in line" };
  const t = r / Math.tan(th / 2); if (t > k1.len || t > k2.len) return { ok: false, msg: "fillet: radius too big for these lines" };
  const T1 = P(X.x + k1.d.x * t, X.y + k1.d.y * t), T2 = P(X.x + k2.d.x * t, X.y + k2.d.y * t);
  const bl = Math.hypot(k1.d.x + k2.d.x, k1.d.y + k2.d.y); const h = r / Math.sin(th / 2);
  const C = P(X.x + ((k1.d.x + k2.d.x) / bl) * h, X.y + ((k1.d.y + k2.d.y) / bl) * h);
  l1.a = T1; l1.b = k1.far; l2.a = T2; l2.b = k2.far;
  const a1 = angOf(C, T1), a2 = angOf(C, T2);
  const [start, end] = norm360(a2 - a1) < 180 ? [a1, a2] : [a2, a1];
  dwg.add({ ...propsOf(l1), type: "arc", c: C, r, start, end });
  return { ok: true, msg: `fillet r=${r}` };
}

// ---- EXPLODE: polylines to lines, hatches to boundaries, blocks to their pieces ----
export function explode(dwg: Drawing, ids: Set<number>): number[] {
  const added: number[] = [];
  for (const id of ids) {
    const e = dwg.get(id); if (!e) continue; const base = propsOf(e);
    if (e.type === "poly") { const n = e.pts.length; for (let i = 0; i < n - 1 + (e.closed ? 1 : 0); i++) added.push(dwg.add({ ...base, type: "line", a: e.pts[i], b: e.pts[(i + 1) % n] }).id); }
    else if (e.type === "hatch") e.loops.forEach((l) => added.push(dwg.add({ ...base, type: "poly", pts: l, closed: true }).id));
    else if (e.type === "insert") {
      // One level, like AutoCAD: nested blocks stay blocks, attribute values become plain text.
      const def = dwg.blocks[e.name]; if (!def) continue;
      const m = insertMatrix(e, def.base);
      for (const x of def.ents) {
        if (x.type === "text" && x.att) continue;
        for (const y of xformEntity(x, m, true)) {
          const { id: _id, ...rest } = y as any;
          if (rest.layer === "0") rest.layer = e.layer;
          if (rest.color === 0) { if (e.color) rest.color = e.color; else delete rest.color; }
          added.push(dwg.add(rest).id);
        }
      }
      for (const a of e.attribs) if (!a.invisible && a.value) added.push(dwg.add({ type: "text", layer: a.layer ?? e.layer, ...(a.color ?? e.color ? { color: a.color ?? e.color } : {}), p: a.p, h: a.h, text: a.value, rot: a.rot }).id);
    }
    else continue;
    dwg.remove(new Set([id]));
  }
  return added;
}

/** Closed outlines (closed polylines and circles) as point rings, for hatching. */
export function closedLoops(dwg: Drawing, only?: Set<number>): { id: number; ring: Pt[]; area: number }[] {
  const out: { id: number; ring: Pt[]; area: number }[] = [];
  for (const e of dwg.entities) {
    if ((only && !only.has(e.id)) || !dwg.layer(e.layer).visible) continue;
    let ring: Pt[] | null = null;
    if (e.type === "poly" && (e.closed || (e.pts.length > 2 && dist(e.pts[0], e.pts[e.pts.length - 1]) < 1e-9))) ring = e.pts;
    if (e.type === "circle") ring = arcPts(e.c, e.r, 0, 360, true);
    if (!ring) continue;
    let A = 0; ring.forEach((p, i) => { const q = ring![(i + 1) % ring!.length]; A += p.x * q.y - q.x * p.y; });
    out.push({ id: e.id, ring, area: Math.abs(A) / 2 });
  }
  return out;
}

/** Find the area around a point, like a CAD "pick internal point" hatch: lines, arcs and polylines
 *  are split where they cross, then we walk the edge network to the face that holds the point.
 *  Closed shapes fully inside that face (and not holding the point) become holes. */
export function boundaryAt(dwg: Drawing, p: Pt): Pt[][] | null {
  // 1. Segments from every visible curve
  const raw: [Pt, Pt][] = [];
  for (const e of dwg.entities) {
    if (!dwg.layer(e.layer).visible) continue;
    for (const q of prims(e)) {
      if (q.k === "seg") raw.push([q.a, q.b]);
      else { const pts = arcPts(q.c, q.r, q.s, q.e, q.full); for (let i = 0; i < pts.length - 1 + (q.full ? 1 : 0); i++) raw.push([pts[i], pts[(i + 1) % pts.length]]); }
    }
  }
  if (!raw.length) return boundaryFromClosed(dwg, p);
  // 2. Only the curves near the point matter. Grow a window around it until a face is found that sits
  //    inside the window (so nothing outside it can cut that face). Big drawings stay fast this way.
  let X0 = Infinity, Y0 = Infinity, X1 = -Infinity, Y1 = -Infinity;
  for (const [a, b] of raw) { X0 = Math.min(X0, a.x, b.x); Y0 = Math.min(Y0, a.y, b.y); X1 = Math.max(X1, a.x, b.x); Y1 = Math.max(Y1, a.y, b.y); }
  const span = Math.max(X1 - X0, Y1 - Y0, 1e-9);
  for (let r = span / 4000; ; r *= 3) {
    const whole = r >= span * 2;
    const w = { x0: p.x - r, y0: p.y - r, x1: p.x + r, y1: p.y + r };
    const near = whole ? raw : raw.filter(([a, b]) => Math.max(a.x, b.x) >= w.x0 && Math.min(a.x, b.x) <= w.x1 && Math.max(a.y, b.y) >= w.y0 && Math.min(a.y, b.y) <= w.y1);
    if (near.length > 6000) break;
    const found = near.length ? faceAt(dwg, near, p) : null;
    if (found && (whole || found[0].every((q) => q.x > w.x0 && q.x < w.x1 && q.y > w.y0 && q.y < w.y1))) return found;
    if (whole) break;
  }
  return boundaryFromClosed(dwg, p);
}

function faceAt(dwg: Drawing, raw: [Pt, Pt][], p: Pt): Pt[][] | null {
  // Split at crossings
  const cuts: number[][] = raw.map(() => [0, 1]);
  for (let i = 0; i < raw.length; i++) for (let j = i + 1; j < raw.length; j++) {
    const [a, b] = raw[i], [c, d] = raw[j];
    if (Math.max(a.x, b.x) < Math.min(c.x, d.x) - 1e-9 || Math.max(c.x, d.x) < Math.min(a.x, b.x) - 1e-9 || Math.max(a.y, b.y) < Math.min(c.y, d.y) - 1e-9 || Math.max(c.y, d.y) < Math.min(a.y, b.y) - 1e-9) continue;
    const tu = lineLineTU(a, b, c, d); if (!tu) continue;
    if (tu[0] >= -1e-9 && tu[0] <= 1 + 1e-9 && tu[1] >= -1e-9 && tu[1] <= 1 + 1e-9) { cuts[i].push(tu[0]); cuts[j].push(tu[1]); }
  }
  let ext = 0; for (const [a, b] of raw) ext = Math.max(ext, Math.abs(a.x), Math.abs(a.y), Math.abs(b.x), Math.abs(b.y));
  const tol = Math.max(ext, 1) * 1e-7;
  const key = (q: Pt) => `${Math.round(q.x / tol)},${Math.round(q.y / tol)}`;
  const nodes = new Map<string, { p: Pt; out: string[] }>();
  const node = (q: Pt) => { const k = key(q); if (!nodes.has(k)) nodes.set(k, { p: q, out: [] }); return k; };
  const edges: [string, string][] = [];
  raw.forEach(([a, b], i) => {
    const ts = [...new Set(cuts[i].map((t) => Math.max(0, Math.min(1, t))))].sort((x, y) => x - y);
    for (let k = 0; k + 1 < ts.length; k++) {
      const u = node(lerp(a, b, ts[k])), v = node(lerp(a, b, ts[k + 1])); if (u === v) continue;
      if (!nodes.get(u)!.out.includes(v)) { nodes.get(u)!.out.push(v); nodes.get(v)!.out.push(u); edges.push([u, v]); }
    }
  });
  const ang = (u: string, v: string) => { const a = nodes.get(u)!.p, b = nodes.get(v)!.p; return Math.atan2(b.y - a.y, b.x - a.x); };
  // 3. Walk the face to the left of a half-edge: always take the sharpest left turn.
  const walk = (u0: string, v0: string): Pt[] | null => {
    const ring: Pt[] = []; let u = u0, v = v0;
    for (let steps = 0; steps < edges.length * 2 + 4; steps++) {
      ring.push(nodes.get(u)!.p);
      const back = ang(v, u); let best: string | null = null, bestA = Infinity;
      for (const w of nodes.get(v)!.out) { let d = back - ang(v, w); while (d <= 1e-12) d += Math.PI * 2; if (d < bestA) { bestA = d; best = w; } }
      if (!best) return null; u = v; v = best;
      if (u === u0 && v === v0) return ring;
    }
    return null;
  };
  const area = (r: Pt[]) => { let A = 0; r.forEach((q, i) => { const n = r[(i + 1) % r.length]; A += q.x * n.y - n.x * q.y; }); return A / 2; };
  // 4. Cast a ray to +x; try the hits from nearest outward until one face encloses the point.
  const hits: { t: number; u: string; v: string }[] = [];
  for (const [u, v] of edges) {
    const a = nodes.get(u)!.p, b = nodes.get(v)!.p; if ((a.y > p.y) === (b.y > p.y)) continue;
    const x = a.x + ((p.y - a.y) * (b.x - a.x)) / (b.y - a.y); if (x > p.x) hits.push({ t: x - p.x, u, v });
  }
  hits.sort((x, y) => x.t - y.t);
  for (const h of hits.slice(0, 50)) {
    const a = nodes.get(h.u)!.p, b = nodes.get(h.v)!.p;
    const [u, v] = (b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x) > 0 ? [h.u, h.v] : [h.v, h.u];
    const ring = walk(u, v);
    if (ring && ring.length >= 3 && area(ring) > 0 && insideLoops(p, [ring])) {
      const outerA = area(ring);
      const holes = closedLoops(dwg).filter((l) => l.area < outerA && l.ring.every((q) => insideLoops(q, [ring])) && !insideLoops(p, [l.ring]));
      const top = holes.filter((x) => !holes.some((o) => o !== x && o.area > x.area && x.ring.every((q) => insideLoops(q, [o.ring]))));
      return [ring, ...top.map((x) => x.ring)];
    }
  }
  return null;
}

/** Fallback: the smallest closed outline holding the point, with closed outlines inside it as holes. */
function boundaryFromClosed(dwg: Drawing, p: Pt): Pt[][] | null {
  const all = closedLoops(dwg); const holders = all.filter((l) => insideLoops(p, [l.ring])).sort((a, b) => a.area - b.area);
  const outer = holders[0]; if (!outer) return null;
  const holes = all.filter((l) => l.id !== outer.id && l.area < outer.area && l.ring.every((q) => insideLoops(q, [outer.ring])) && !insideLoops(p, [l.ring]));
  const top = holes.filter((h) => !holes.some((o) => o !== h && o.area > h.area && h.ring.every((q) => insideLoops(q, [o.ring]))));
  return [outer.ring, ...top.map((h) => h.ring)];
}
export { polar };
