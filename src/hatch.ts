// Hatch patterns and fill geometry, shared by the screen, DXF and PDF output.
import { Pt, P, Hatch, rad } from "./model";

/** Line families: angle in degrees, spacing in drawing units at scale 1 (AutoCAD-style imperial-inch ANSI spacing 3.175). */
export const PATTERNS: Record<string, { a: number; s: number; off?: number }[]> = {
  SOLID: [],
  ANSI31: [{ a: 45, s: 3.175 }],
  ANSI32: [{ a: 45, s: 9.525 }, { a: 45, s: 9.525, off: 2.38 }],
  ANSI37: [{ a: 45, s: 3.175 }, { a: 135, s: 3.175 }],
  LINE: [{ a: 0, s: 3.175 }],
  NET: [{ a: 0, s: 3.175 }, { a: 90, s: 3.175 }],
  CROSS: [{ a: 0, s: 6.35 }, { a: 90, s: 6.35 }],
  DIAG: [{ a: 45, s: 6.35 }],
};
export const patternNames = Object.keys(PATTERNS);
export const normPattern = (p: string) => (PATTERNS[p.toUpperCase()] ? p.toUpperCase() : "ANSI31");
/** A wipeout is a hatch that masks what is drawn before it with the background colour (AutoCAD WIPEOUT). */
export const WIPEOUT = "WIPEOUT";
export const isWipeout = (h: Hatch) => h.pattern.toUpperCase() === WIPEOUT;

/** Even-odd crossings of the infinite line p + t*d with all loop edges, sorted by t. */
function crossings(p: Pt, d: Pt, loops: Pt[][]): number[] {
  const ts: number[] = [];
  for (const l of loops) for (let i = 0; i < l.length; i++) {
    const a = l[i], b = l[(i + 1) % l.length];
    const ex = b.x - a.x, ey = b.y - a.y, den = d.x * ey - d.y * ex;
    if (Math.abs(den) < 1e-12) continue;
    const wx = a.x - p.x, wy = a.y - p.y;
    const t = (wx * ey - wy * ex) / den, u = (wx * d.y - wy * d.x) / den;
    if (u >= 0 && u < 1) ts.push(t);
  }
  return ts.sort((x, y) => x - y);
}

/** Pattern line segments clipped to the hatch area (empty for SOLID). Capped to keep huge areas fast. */
export function patternSegments(h: Hatch, maxLines = 4000): [Pt, Pt][] {
  if (isWipeout(h)) return [];
  const fam = PATTERNS[normPattern(h.pattern)]; if (!fam.length) return [];
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const l of h.loops) for (const p of l) { x0 = Math.min(x0, p.x); y0 = Math.min(y0, p.y); x1 = Math.max(x1, p.x); y1 = Math.max(y1, p.y); }
  const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2, R = Math.hypot(x1 - x0, y1 - y0) / 2 + 1e-9;
  const out: [Pt, Pt][] = [];
  for (const f of fam) {
    const s = f.s * (h.scale || 1); const a = rad(f.a + h.angle);
    const d = P(Math.cos(a), Math.sin(a)), n = P(-d.y, d.x);
    if ((2 * R) / s > maxLines) continue;
    // Anchor lines to the world origin so neighbouring hatches line up.
    const o = (f.off ?? 0) * (h.scale || 1);
    const k0 = Math.floor((cx * n.x + cy * n.y - R - o) / s), k1 = Math.ceil((cx * n.x + cy * n.y + R - o) / s);
    for (let k = k0; k <= k1; k++) {
      const dist = k * s + o; const p = P(n.x * dist, n.y * dist);
      const ts = crossings(p, d, h.loops);
      for (let i = 0; i + 1 < ts.length; i += 2) out.push([P(p.x + d.x * ts[i], p.y + d.y * ts[i]), P(p.x + d.x * ts[i + 1], p.y + d.y * ts[i + 1])]);
    }
  }
  return out;
}

/** Solid fill split into horizontal trapezoids [bl, br, tr, tl] (for DXF SOLID export). Handles holes. */
export function solidTrapezoids(loops: Pt[][]): Pt[][] {
  const ys = [...new Set(loops.flatMap((l) => l.map((p) => p.y)))].sort((a, b) => a - b);
  const edges = loops.flatMap((l) => l.map((a, i) => [a, l[(i + 1) % l.length]] as [Pt, Pt])).filter(([a, b]) => a.y !== b.y);
  const xAt = (e: [Pt, Pt], y: number) => e[0].x + ((e[1].x - e[0].x) * (y - e[0].y)) / (e[1].y - e[0].y);
  const out: Pt[][] = [];
  for (let i = 0; i + 1 < ys.length; i++) {
    const ya = ys[i], yb = ys[i + 1], ym = (ya + yb) / 2;
    const act = edges.filter(([a, b]) => Math.min(a.y, b.y) <= ym && Math.max(a.y, b.y) > ym).sort((e, f) => xAt(e, ym) - xAt(f, ym));
    for (let k = 0; k + 1 < act.length; k += 2) {
      const L = act[k], Rr = act[k + 1];
      out.push([P(xAt(L, ya), ya), P(xAt(Rr, ya), ya), P(xAt(Rr, yb), yb), P(xAt(L, yb), yb)]);
    }
  }
  return out;
}
