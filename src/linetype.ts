// Linetypes and lineweights, AutoCAD style.
// A linetype pattern is a list of lengths in drawing units at LTSCALE 1: positive = dash,
// negative = gap, 0 = dot (same as the DXF LTYPE table, code 49).
// Lineweights are in millimetres; on entities and layers `undefined` means ByLayer / Default.

export interface LtDef { name: string; desc: string; pat: number[] }

// The standard set, in inches (acad.lin). Metric drawings get the acadiso.lin values (x 25.4),
// exactly like AutoCAD's MEASUREMENT setting.
const STD: [string, string, number[]][] = [
  ["DASHED", "Dashed __ __ __ __ __ __ __ __", [0.5, -0.25]],
  ["DASHED2", "Dashed (.5x) _ _ _ _ _ _ _ _ _", [0.25, -0.125]],
  ["DASHEDX2", "Dashed (2x) ____  ____  ____", [1.0, -0.5]],
  ["HIDDEN", "Hidden __ __ __ __ __ __ __ __", [0.25, -0.125]],
  ["HIDDEN2", "Hidden (.5x) _ _ _ _ _ _ _ _ _", [0.125, -0.0625]],
  ["HIDDENX2", "Hidden (2x) ____ ____ ____ ____", [0.5, -0.25]],
  ["CENTER", "Center ____ _ ____ _ ____ _ ____", [1.25, -0.25, 0.25, -0.25]],
  ["CENTER2", "Center (.5x) ___ _ ___ _ ___ _", [0.75, -0.125, 0.125, -0.125]],
  ["CENTERX2", "Center (2x) ________  __  ________", [2.5, -0.5, 0.5, -0.5]],
  ["PHANTOM", "Phantom ______  __  __  ______", [1.25, -0.25, 0.25, -0.25, 0.25, -0.25]],
  ["PHANTOM2", "Phantom (.5x) ___ _ _ ___ _ _ ___", [0.625, -0.125, 0.125, -0.125, 0.125, -0.125]],
  ["DOT", "Dot . . . . . . . . . . . . . . .", [0, -0.25]],
  ["DOT2", "Dot (.5x) ........................", [0, -0.125]],
  ["DASHDOT", "Dash dot __ . __ . __ . __ . __", [0.5, -0.25, 0, -0.25]],
  ["DASHDOT2", "Dash dot (.5x) _._._._._._._._._", [0.25, -0.125, 0, -0.125]],
  ["BORDER", "Border __ __ . __ __ . __ __ .", [0.5, -0.25, 0.5, -0.25, 0, -0.25]],
  ["DIVIDE", "Divide ____ . . ____ . . ____", [0.5, -0.25, 0, -0.25, 0, -0.25]],
  ["FENCELINE", "Fenceline (simple) --0--0--0--", [0.25, -0.1, 0, -0.1, 0.25]],
];
export const STANDARD_LINETYPES = STD.map(([n]) => n);

/** True for the names that mean "solid line". */
export const isContinuous = (n?: string) => !n || /^(continuous|bylayer|byblock)$/i.test(n);

export const metricUnits = (units: string) => !/^(in|ft)$/.test(units);

/** A standard linetype scaled for the drawing's units (inch values, or acadiso mm values). */
export function standardLinetype(name: string, units: string): LtDef | null {
  const s = STD.find(([n]) => n === name.toUpperCase()); if (!s) return null;
  const k = metricUnits(units) ? 25.4 : 1;
  return { name: s[0], desc: s[1], pat: s[2].map((v) => Math.round(v * k * 1e4) / 1e4) };
}

/** AutoCAD's standard lineweights (mm). */
export const LINEWEIGHTS = [0, 0.05, 0.09, 0.13, 0.15, 0.18, 0.2, 0.25, 0.3, 0.35, 0.4, 0.5, 0.53, 0.6, 0.7, 0.8, 0.9, 1, 1.06, 1.2, 1.4, 1.58, 2, 2.11];
export const DEFAULT_LW = 0.25;
/** Snap to the nearest standard lineweight (DXF stores hundredths of a mm from that list). */
export const nearestLw = (mm: number) => LINEWEIGHTS.reduce((b, v) => (Math.abs(v - mm) < Math.abs(b - mm) ? v : b), LINEWEIGHTS[0]);

/**
 * Turn a DXF pattern into a canvas/PDF/SVG dash array (dash, gap, dash, gap ...), multiplied by `k`,
 * plus the dash offset to start with. Dots become `dot` long (draw them with round caps).
 * Returns null for a solid line.
 */
export function dashArray(pat: number[] | undefined, k: number, dot = 0): { a: number[]; off: number } | null {
  if (!pat || !pat.length || !pat.some((v) => v < 0)) return null;
  const out: number[] = [];
  for (const v of pat) {
    const len = v === 0 ? dot : Math.abs(v) * k, dash = v >= 0;
    const wantDash = out.length % 2 === 0;
    if (dash === wantDash) out.push(len);
    else if (out.length) out[out.length - 1] += len;
    else out.push(0, len); // starts with a gap
  }
  let off = 0;
  if (out.length % 2) { // ends on a dash: join it to the first dash and start the pattern part-way in
    if (out.length > 1) { off = out.pop()!; out[0] += off; } else out.push(0);
  }
  return { a: out, off };
}

/** Pattern repeat length (drawing units at scale 1). */
export const patternLength = (pat: number[]) => pat.reduce((t, v) => t + Math.abs(v), 0);
