// DXF reader/writer for Linea. Reads ASCII DXF R12 through 2018 (the common
// entities, blocks expanded), writes clean R12 ASCII that AutoCAD, BricsCAD,
// LibreCAD, DraftSight and ezdxf all open.
import { Drawing, Entity, NewEntity, Pt, P, polar, rad, deg, norm360, dimGeom, arcPts, Hatch, MODEL, Attrib, BlockDef, useBlocks } from "./model";
import { isContinuous, standardLinetype, nearestLw, LtDef } from "./linetype";
import { paperFor } from "./layout";
import { patternSegments, solidTrapezoids, normPattern, isWipeout, WIPEOUT } from "./hatch";

type Pair = [number, string];
interface RawEnt { type: string; codes: Pair[] }

function pairs(text: string): Pair[] {
  const lines = text.split(/\r\n|\r|\n/);
  const out: Pair[] = [];
  for (let i = 0; i + 1 < lines.length; i += 2) {
    const code = parseInt(lines[i].trim(), 10);
    if (isNaN(code)) { i -= 1; continue; } // tolerate stray blank lines
    out.push([code, lines[i + 1].replace(/\s+$/, "")]);
  }
  return out;
}

function sections(ps: Pair[]) {
  const secs: Record<string, Pair[]> = {};
  for (let i = 0; i < ps.length; i++) {
    if (ps[i][0] === 0 && ps[i][1] === "SECTION" && ps[i + 1]?.[0] === 2) {
      const name = ps[i + 1][1]; const start = i + 2; let j = start;
      while (j < ps.length && !(ps[j][0] === 0 && ps[j][1] === "ENDSEC")) j++;
      secs[name] = ps.slice(start, j); i = j;
    }
  }
  return secs;
}

function splitEnts(ps: Pair[]): RawEnt[] {
  const out: RawEnt[] = []; let cur: RawEnt | null = null;
  for (const p of ps) {
    if (p[0] === 0) { cur = { type: p[1], codes: [] }; out.push(cur); }
    else cur?.codes.push(p);
  }
  return out;
}

const num = (e: RawEnt, c: number, d = 0) => { const p = e.codes.find((x) => x[0] === c); return p ? parseFloat(p[1]) : d; };
const str = (e: RawEnt, c: number, d = "") => e.codes.find((x) => x[0] === c)?.[1] ?? d;

/** Linea's own XDATA tag on an entity (we mark hatch outlines and their fill so they round-trip). */
const lineaX = (e: RawEnt): string[] | null => {
  const i = e.codes.findIndex((c) => c[0] === 1001 && c[1] === "LINEA"); if (i < 0) return null;
  return e.codes.slice(i + 1).filter((c) => c[0] >= 1000 && c[0] !== 1001).map((c) => c[1]);
};

/** Parse a HATCH entity's boundary loops (polyline and edge boundaries). */
/** World-space outline of an IMAGE or WIPEOUT: its clip boundary (in pixels, origin at the top left),
 *  or the whole picture when there is none. */
function imageRing(e: RawEnt): Pt[] {
  const ins = P(num(e, 10), num(e, 20)), u = P(num(e, 11), num(e, 21)), v = P(num(e, 12), num(e, 22));
  const w = num(e, 13, 1), h = num(e, 23, 1);
  let bp: Pt[] = [];
  for (let k = 0; k < e.codes.length; k++) if (e.codes[k][0] === 14 && e.codes[k + 1]?.[0] === 24) bp.push(P(parseFloat(e.codes[k][1]), parseFloat(e.codes[k + 1][1])));
  if (bp.length === 2) bp = [bp[0], P(bp[1].x, bp[0].y), bp[1], P(bp[0].x, bp[1].y)];
  if (bp.length < 3) bp = [P(-0.5, -0.5), P(w - 0.5, -0.5), P(w - 0.5, h - 0.5), P(-0.5, h - 0.5)];
  if (bp.length > 3 && Math.hypot(bp[0].x - bp[bp.length - 1].x, bp[0].y - bp[bp.length - 1].y) < 1e-9) bp.pop();
  return bp.map((p) => P(ins.x + u.x * (p.x + 0.5) + v.x * (h - p.y - 0.5), ins.y + u.y * (p.x + 0.5) + v.y * (h - p.y - 0.5)));
}

function hatchLoops(e: RawEnt): Pt[][] {
  const c = e.codes; let i = c.findIndex((x) => x[0] === 91); if (i < 0) return [];
  const nLoops = parseInt(c[i][1]); i++;
  const nextVal = (code: number) => { while (i < c.length && c[i][0] !== code) i++; return i < c.length ? parseFloat(c[i++][1]) : 0; };
  const loops: Pt[][] = [];
  for (let L = 0; L < nLoops && i < c.length; L++) {
    const flags = nextVal(92); const ring: Pt[] = [];
    if (flags & 2) {
      const hasBulge = nextVal(72); nextVal(73); const nv = nextVal(93);
      const vs: { p: Pt; b: number }[] = [];
      for (let k = 0; k < nv; k++) { const x = nextVal(10), y = nextVal(20); const b = hasBulge ? nextVal(42) : 0; vs.push({ p: P(x, y), b }); }
      for (let k = 0; k < vs.length; k++) { ring.push(vs[k].p); if (vs[k].b) ring.push(...bulgePts(vs[k].p, vs[(k + 1) % vs.length].p, vs[k].b).slice(0, -1)); }
    } else {
      const ne = nextVal(93);
      for (let k = 0; k < ne; k++) {
        const t = nextVal(72);
        if (t === 1) { const a = P(nextVal(10), nextVal(20)); nextVal(11); nextVal(21); ring.push(a); }
        else if (t === 2) {
          const cc = P(nextVal(10), nextVal(20)), r = nextVal(40), s0 = nextVal(50), s1 = nextVal(51), ccw = nextVal(73);
          if (ccw) ring.push(...arcPts(cc, r, s0, s1).slice(0, -1));
          else { const sw = norm360(s1 - s0) || 360, n = Math.max(8, Math.ceil(sw / 5)); for (let q = 0; q < n; q++) ring.push(polar(cc, r, -s0 - (sw * q) / n)); }
        } else if (t === 3) {
          const cc = P(nextVal(10), nextVal(20)), mx = nextVal(11), my = nextVal(21), ratio = nextVal(40), s0 = nextVal(50), s1 = nextVal(51), ccw = nextVal(73);
          const ma = Math.hypot(mx, my), ang = Math.atan2(my, mx); let a0 = rad(s0), a1 = rad(s1); if (!ccw) { a0 = -a0; a1 = -a1; }
          let sw = ccw ? a1 - a0 : a0 - a1; if (sw <= 0) sw += Math.PI * 2; const n = 48;
          for (let q = 0; q < n; q++) { const tt = a0 + (ccw ? 1 : -1) * (sw * q) / n; const lx = ma * Math.cos(tt), ly = ma * ratio * Math.sin(tt);
            ring.push(P(cc.x + lx * Math.cos(ang) - ly * Math.sin(ang), cc.y + lx * Math.sin(ang) + ly * Math.cos(ang))); }
        } else if (t === 4) {
          // Spline edge: use its control points (close enough for a fill outline).
          nextVal(94); nextVal(73); nextVal(74); const nk = nextVal(95), ncp = nextVal(96);
          for (let q = 0; q < nk; q++) nextVal(40);
          for (let q = 0; q < ncp; q++) ring.push(P(nextVal(10), nextVal(20)));
        }
      }
    }
    if (ring.length >= 3) loops.push(ring);
  }
  return loops;
}

/** Strip MTEXT inline formatting codes to plain text. */
export function mtextPlain(s: string) {
  return s.replace(/\\P/g, "\n").replace(/\\[ACcFfHhQTWp][^;]*;/g, "").replace(/\\[LlOoKk]/g, "")
    .replace(/\\S([^;]*)[\^/#]([^;]*);/g, "$1/$2").replace(/[{}]/g, "").replace(/%%[cC]/g, "Ø").replace(/%%[dD]/g, "°").replace(/%%[pP]/g, "±");
}

/** Approximate a bulged polyline segment with points (excluding start, including end). */
function bulgePts(a: Pt, b: Pt, bulge: number): Pt[] {
  if (!bulge) return [b];
  const theta = 4 * Math.atan(bulge), chord = Math.hypot(b.x - a.x, b.y - a.y);
  const r = chord / (2 * Math.sin(theta / 2));
  const m = P((a.x + b.x) / 2, (a.y + b.y) / 2);
  const h = r * Math.cos(theta / 2);
  const ux = (b.x - a.x) / chord, uy = (b.y - a.y) / chord;
  const c = P(m.x - uy * h, m.y + ux * h);
  const a0 = Math.atan2(a.y - c.y, a.x - c.x);
  const n = Math.max(4, Math.ceil(Math.abs(theta) / (Math.PI / 24)));
  const out: Pt[] = [];
  for (let i = 1; i <= n; i++) out.push(P(c.x + Math.abs(r) * Math.cos(a0 + (theta * i) / n), c.y + Math.abs(r) * Math.sin(a0 + (theta * i) / n)));
  out[out.length - 1] = b;
  return out;
}

/** Mirrored objects are often stored in a flipped coordinate system (extrusion 0,0,-1), where
 *  x runs the other way. Rewrite the common 2D ones into plain world coordinates. */
const OCS_FLIP = new Set(["LWPOLYLINE", "CIRCLE", "ARC", "TEXT", "ATTRIB", "ATTDEF", "INSERT", "SOLID", "TRACE"]);
function flipOCS(e: RawEnt): RawEnt {
  if (!OCS_FLIP.has(e.type) || !(num(e, 230, 1) < -0.999)) return e;
  const out: Pair[] = e.codes.map(([c, v]): Pair => {
    if (c >= 10 && c <= 18) return [c, String(-parseFloat(v))];
    if (c === 230) return [c, "1"];
    if (c === 42 && e.type === "LWPOLYLINE") return [c, String(-parseFloat(v))];
    if (c === 41 && e.type === "INSERT") return [c, String(-parseFloat(v))];
    if (c === 50) return [c, String(e.type === "INSERT" ? -parseFloat(v) : 180 - parseFloat(v))];
    if (c === 51) return [c, String(180 - parseFloat(v))];
    return [c, v];
  });
  if (e.type === "INSERT" && !out.some(([c]) => c === 41)) out.push([41, "-1"]);
  if (e.type === "ARC") { const a = out.find(([c]) => c === 50), b = out.find(([c]) => c === 51); if (a && b) [a[1], b[1]] = [b[1], a[1]]; }
  if (e.type === "TEXT" || e.type === "ATTRIB" || e.type === "ATTDEF") { if (!out.some(([c]) => c === 50)) out.push([50, "180"]); }
  return { type: e.type, codes: out };
}

interface Xf { f: (p: Pt) => Pt; rot: number; scale: number; layer?: string }
const v3 = (f: (p: Pt) => Pt, x: number, y: number, z: number, s: number): [number, number, number] => { const q = f(P(x, y)); return [q.x, q.y, z * s]; };
const ID: Xf = { f: (p) => p, rot: 0, scale: 1 };

export interface ImportReport { imported: number; skipped: Record<string, number>; layers: number; version: string; paperSpace: number; imageFrames: number; layouts: number; linetypes: number; blocks: number; inserts: number }

export function readDXF(text: string, dwg: Drawing): ImportReport {
  const secs = sections(pairs(text));
  const report: ImportReport = { imported: 0, skipped: {}, layers: 0, version: "", paperSpace: 0, imageFrames: 0, layouts: 0, linetypes: 0, blocks: 0, inserts: 0 };
  useBlocks(dwg);
  const hdr = secs.HEADER ?? [];
  const vi = hdr.findIndex((p) => p[0] === 9 && p[1] === "$ACADVER"); if (vi >= 0) report.version = hdr[vi + 1]?.[1] ?? "";
  const ui = hdr.findIndex((p) => p[0] === 9 && p[1] === "$INSUNITS");
  if (ui >= 0) dwg.units = ({ 1: "in", 2: "ft", 4: "mm", 5: "cm", 6: "m" } as Record<string, string>)[hdr[ui + 1]?.[1]?.trim()] ?? dwg.units;

  const hv = (name: string, code: number) => { const i = hdr.findIndex((p) => p[0] === 9 && p[1] === name); if (i < 0) return null; const p = hdr.slice(i + 1).find((q) => q[0] === code || q[0] === 9); return p && p[0] === code ? p[1] : null; };
  const lts = parseFloat(hv("$LTSCALE", 40) ?? ""); if (lts > 0) dwg.ltscale = lts;

  // Linetypes and layers
  const tbl = splitEnts(secs.TABLES ?? []);
  for (const t of tbl) if (t.type === "LTYPE" && str(t, 2) && !isContinuous(str(t, 2))) {
    const name = str(t, 2), pat = t.codes.filter((c) => c[0] === 49).map((c) => parseFloat(c[1])).filter(isFinite);
    if (!dwg.linetype(name)) { dwg.linetypes.push({ name, desc: str(t, 3), pat }); report.linetypes++; }
  }
  for (const t of tbl) if (t.type === "LAYER" && str(t, 2)) {
    const l = dwg.layer(str(t, 2)); const c = num(t, 62, 7);
    l.color = Math.abs(c) || 7; l.visible = c >= 0; report.layers++;
    const lt = str(t, 6); if (lt && !isContinuous(lt)) l.lt = lt;
    const lw = lwOf(t); if (lw !== undefined) l.lw = lw;
    if (str(t, 290).trim() === "0" || /^defpoints$/i.test(l.name)) l.plot = false;
  }
  // LibreDWG marks every layer "no plot" when it converts some older DWGs (seen on R2000 files),
  // which made their PDFs come out blank. A drawing where no layer plots is never what the author
  // meant, so trust the layers again.
  const named = tbl.filter((t) => t.type === "LAYER" && str(t, 2) && !/^defpoints$/i.test(str(t, 2))).map((t) => dwg.layer(str(t, 2)));
  if (named.length && named.every((l) => l.plot === false)) named.forEach((l) => delete l.plot);

  // Blocks
  const blocks: Record<string, { base: Pt; ents: RawEnt[]; flags: number }> = {};
  let curBlock: { base: Pt; ents: RawEnt[]; flags: number } | null = null;
  for (const e of splitEnts(secs.BLOCKS ?? [])) {
    if (e.type === "BLOCK") { curBlock = { base: P(num(e, 10), num(e, 20)), ents: [], flags: num(e, 70) }; blocks[str(e, 2)] = curBlock; }
    else if (e.type === "ENDBLK") curBlock = null;
    else curBlock?.ents.push(e);
  }

  // Where entities go: the drawing, or (while a block definition is being read) that block.
  // Linea's tagged hatch/dimension pieces are collected per target so keys can't collide.
  interface Target { ents: Entity[] | null; hatches: Map<string, NewEntity & { type: "hatch" }>; dims: Set<string> }
  let T: Target = { ents: null, hatches: new Map(), dims: new Set() };
  let blockIds = -1;
  const add = (ne: NewEntity, raw: RawEnt, xf: Xf) => {
    let layer = str(raw, 8, "0"); if (layer === "0" && xf.layer) layer = xf.layer;
    const color = raw.codes.find((p) => p[0] === 62); const c = color ? parseInt(color[1]) : undefined;
    // Inside a block, colour 0 (BYBLOCK) is kept so the insert's colour shows through.
    const col = c && c !== 256 ? { color: c } : c === 0 && T.ents ? { color: 0 } : {};
    const lt = str(raw, 6), lw = lwOf(raw), lts = num(raw, 48, 1);
    const more = { ...col, ...(lt && !/^(bylayer|byblock)$/i.test(lt) ? { lt } : {}), ...(lw !== undefined ? { lw } : {}), ...(lts > 0 && lts !== 1 ? { lts } : {}) };
    if (T.ents) { const ent = { ...ne, id: blockIds--, layer, ...more } as Entity; T.ents.push(ent); return ent; }
    const ent = dwg.add({ ...ne, layer, ...more } as NewEntity);
    report.imported++; return ent;
  };
  const flushTagged = () => { for (const h of T.hatches.values()) { const raw = (h as any)._raw; delete (h as any)._raw; add(h, raw, ID); } T.hatches.clear(); };

  /** Read a block definition into the drawing's block table (once), with any blocks it uses. */
  const defining = new Set<string>();
  const defineBlock = (name: string): boolean => {
    if (dwg.blocks[name]) return true;
    const b = blocks[name]; if (!b || defining.has(name)) return false;
    defining.add(name);
    const saved = T; const ents: Entity[] = []; T = { ents, hatches: new Map(), dims: new Set() };
    emit(b.ents, ID, 0); flushTagged();
    T = saved; defining.delete(name);
    dwg.blocks[name] = { name, base: b.base, ents, ...(name.startsWith("*") || b.flags & 1 ? { anon: true } : {}) };
    report.blocks++; return true;
  };

  const emit = (list: RawEnt[], xf: Xf, depth: number) => {
    const lineaHatches = T.hatches, lineaDims = T.dims;
    for (let i = 0; i < list.length; i++) {
      const e = flipOCS(list[i]); const f = xf.f; const s = xf.scale;
      const lx = lineaX(e);
      if (lx?.[0] === "DIM") {
        if (!lineaDims.has(lx[1])) {
          lineaDims.add(lx[1]); const v = lx.slice(2).map(parseFloat);
          if (v.length >= 6 && v.every(isFinite)) add({ type: "dim", a: f(P(v[0], v[1])), b: f(P(v[2], v[3])), off: v[4] * s, h: v[5] * s }, e, xf);
        }
        continue;
      }
      if (lx?.[0] === "FILL") { if (e.type === "POLYLINE") while (i < list.length && list[i].type !== "SEQEND") i++; continue; }
      if (lx?.[0] === "HATCH" && (e.type === "POLYLINE" || e.type === "LWPOLYLINE")) {
        // Linea writes POLYLINE; AutoCAD and ODA re-save it as LWPOLYLINE with the tag kept.
        const ring: Pt[] = [];
        if (e.type === "LWPOLYLINE") {
          for (let k = 0; k < e.codes.length; k++) if (e.codes[k][0] === 10 && e.codes[k + 1]?.[0] === 20) ring.push(f(P(parseFloat(e.codes[k][1]), parseFloat(e.codes[k + 1][1]))));
        } else {
          let j = i + 1;
          for (; j < list.length && list[j].type !== "SEQEND"; j++) if (list[j].type === "VERTEX") ring.push(f(P(num(list[j], 10), num(list[j], 20))));
          i = j;
        }
        const key = lx[1];
        if ((lx[2] ?? "").toUpperCase() === WIPEOUT) { add({ type: "hatch", loops: [ring], pattern: WIPEOUT, scale: 1, angle: 0 }, e, xf); continue; }
        let h = lineaHatches.get(key);
        if (!h) { h = { type: "hatch", loops: [], pattern: lx[2] ?? "ANSI31", scale: parseFloat(lx[3] ?? "1") || 1, angle: parseFloat(lx[4] ?? "0") || 0 } as any; lineaHatches.set(key, h!); }
        h!.loops.push(ring); (h as any)._raw = e; continue;
      }
      switch (e.type) {
        case "LINE": {
          const z0 = num(e, 30), z1 = num(e, 31);
          if (Math.abs(z0) > 1e-9 || Math.abs(z1) > 1e-9) add({ type: "mesh", v: [v3(f, num(e, 10), num(e, 20), z0, s), v3(f, num(e, 11), num(e, 21), z1, s)], f: [[0, 1]] }, e, xf);
          else add({ type: "line", a: f(P(num(e, 10), num(e, 20))), b: f(P(num(e, 11), num(e, 21))) }, e, xf);
          break;
        }
        case "MESH": {
          const c = e.codes; let k = c.findIndex((x) => x[0] === 92); if (k < 0) break;
          const nv = parseInt(c[k][1]); const v: [number, number, number][] = []; k++;
          while (v.length < nv && k < c.length) { if (c[k][0] === 10) { v.push(v3(f, parseFloat(c[k][1]), parseFloat(c[k + 1][1]), parseFloat(c[k + 2][1]), s)); k += 3; } else k++; }
          while (k < c.length && c[k][0] !== 93) k++;
          const size = k < c.length ? parseInt(c[k][1]) : 0; k++;
          const list: number[] = []; while (list.length < size && k < c.length) { if (c[k][0] === 90) list.push(parseInt(c[k][1])); k++; }
          const faces: number[][] = []; for (let q = 0; q < list.length;) { const n = list[q]; faces.push(list.slice(q + 1, q + 1 + n)); q += n + 1; }
          if (v.length && faces.length) add({ type: "mesh", v, f: faces }, e, xf); break;
        }
        case "CIRCLE": add({ type: "circle", c: f(P(num(e, 10), num(e, 20))), r: num(e, 40) * s }, e, xf); break;
        case "ARC": add({ type: "arc", c: f(P(num(e, 10), num(e, 20))), r: num(e, 40) * s, start: norm360(num(e, 50) + xf.rot), end: norm360(num(e, 51) + xf.rot) }, e, xf); break;
        case "POINT": add({ type: "point", p: f(P(num(e, 10), num(e, 20))) }, e, xf); break;
        case "LWPOLYLINE": {
          const vs: { p: Pt; b: number }[] = [];
          for (const [c, v] of e.codes) {
            if (c === 10) vs.push({ p: P(parseFloat(v), 0), b: 0 });
            else if (c === 20 && vs.length) vs[vs.length - 1].p.y = parseFloat(v);
            else if (c === 42 && vs.length) vs[vs.length - 1].b = parseFloat(v);
          }
          const closed = (num(e, 70) & 1) === 1;
          pushPoly(vs, closed, e, xf); break;
        }
        case "POLYLINE": {
          const fl = num(e, 70); let j = i + 1; const verts: RawEnt[] = [];
          for (; j < list.length && list[j].type !== "SEQEND"; j++) if (list[j].type === "VERTEX") verts.push(list[j]);
          i = j;
          if (fl & 64) { // polyface mesh
            const v: [number, number, number][] = [], faces: number[][] = [];
            for (const q of verts) {
              const vf = num(q, 70);
              if (vf & 64) v.push(v3(f, num(q, 10), num(q, 20), num(q, 30), s));
              else if (vf & 128) { const ids = [71, 72, 73, 74].map((c) => Math.abs(num(q, c))).filter((x) => x > 0).map((x) => x - 1); if (ids.length >= 2) faces.push(ids); }
            }
            if (v.length && faces.length) add({ type: "mesh", v, f: faces }, e, xf); break;
          }
          if (fl & 16) { // M x N polygon mesh
            const M = Math.max(1, num(e, 71)), N = Math.max(1, num(e, 72)); const v = verts.map((q) => v3(f, num(q, 10), num(q, 20), num(q, 30), s)); const faces: number[][] = [];
            const closeM = fl & 1, closeN = fl & 32;
            for (let a = 0; a < M - (closeM ? 0 : 1); a++) for (let b = 0; b < N - (closeN ? 0 : 1); b++) faces.push([a * N + b, a * N + ((b + 1) % N), ((a + 1) % M) * N + ((b + 1) % N), ((a + 1) % M) * N + b]);
            if (v.length) add({ type: "mesh", v, f: faces.length ? faces : v.slice(1).map((_, q) => [q, q + 1]) }, e, xf); break;
          }
          if (fl & 8) { // 3D polyline
            const v = verts.map((q) => v3(f, num(q, 10), num(q, 20), num(q, 30), s));
            const faces = v.slice(1).map((_, q) => [q, q + 1]); if (fl & 1 && v.length > 2) faces.push([v.length - 1, 0]);
            if (v.some((q) => Math.abs(q[2]) > 1e-9)) { if (faces.length) add({ type: "mesh", v, f: faces }, e, xf); break; }
          }
          pushPoly(verts.map((q) => ({ p: P(num(q, 10), num(q, 20)), b: num(q, 42) })), (fl & 1) === 1, e, xf);
          break;
        }
        case "TEXT": case "ATTRIB": {
          const al = num(e, 72) || num(e, 73);
          const p = al && e.codes.some((c) => c[0] === 11) ? P(num(e, 11), num(e, 21)) : P(num(e, 10), num(e, 20));
          add({ type: "text", p: f(p), h: num(e, 40, 2.5) * s, text: mtextPlain(str(e, 1)), rot: norm360(num(e, 50) + xf.rot) }, e, xf); break;
        }
        case "MTEXT": {
          let t = e.codes.filter((c) => c[0] === 3).map((c) => c[1]).join("") + str(e, 1);
          let rot = num(e, 50);
          if (e.codes.some((c) => c[0] === 11)) rot = deg(Math.atan2(num(e, 21), num(e, 11)));
          const lines = mtextPlain(t).split("\n"); const h = num(e, 40, 2.5);
          // Lines stack downwards relative to the text direction, so rotated notes don't overlap.
          const dx = Math.sin(rad(rot)), dy = -Math.cos(rad(rot));
          lines.forEach((ln, k) => { const d = h * (k + 1) * 1.6 - h * 0.6;
            add({ type: "text", p: f(P(num(e, 10) + dx * d, num(e, 20) + dy * d)), h: h * s, text: ln, rot: norm360(rot + xf.rot) }, e, xf); });
          break;
        }
        case "3DFACE": {
          const raw3 = [[10, 20, 30], [11, 21, 31], [12, 22, 32], [13, 23, 33]].map(([a, b, c]) => v3(f, num(e, a), num(e, b), num(e, c), s));
          const v = raw3[3].every((x, q) => Math.abs(x - raw3[2][q]) < 1e-12) ? raw3.slice(0, 3) : raw3;
          if (v.some((q) => Math.abs(q[2]) > 1e-9)) { add({ type: "mesh", v, f: [v.map((_, q) => q)] }, e, xf); break; }
          add({ type: "poly", pts: v.map((q) => P(q[0], q[1])), closed: true }, e, xf); break;
        }
        case "SOLID": case "TRACE": {
          const ps = [P(num(e, 10), num(e, 20)), P(num(e, 11), num(e, 21)), P(num(e, 13), num(e, 23)), P(num(e, 12), num(e, 22))].map(f);
          add({ type: "poly", pts: ps, closed: true }, e, xf); break;
        }
        case "ELLIPSE": {
          const c = P(num(e, 10), num(e, 20)), mx = num(e, 11), my = num(e, 21), ratio = num(e, 40, 1);
          let t0 = num(e, 41), t1 = num(e, 42, Math.PI * 2); if (t1 <= t0) t1 += Math.PI * 2;
          const ma = Math.hypot(mx, my), ang = Math.atan2(my, mx), pts: Pt[] = []; const n = 72;
          for (let k = 0; k <= n; k++) { const t = t0 + ((t1 - t0) * k) / n; const lx = ma * Math.cos(t), ly = ma * ratio * Math.sin(t);
            pts.push(f(P(c.x + lx * Math.cos(ang) - ly * Math.sin(ang), c.y + lx * Math.sin(ang) + ly * Math.cos(ang)))); }
          add({ type: "poly", pts, closed: false }, e, xf); break;
        }
        case "SPLINE": {
          // Draw through fit points if present, else the control polygon (good enough for preview).
          const fit: Pt[] = [], ctl: Pt[] = [];
          for (let k = 0; k < e.codes.length; k++) {
            const [c, v] = e.codes[k];
            if (c === 11) fit.push(P(parseFloat(v), 0)); else if (c === 21 && fit.length) fit[fit.length - 1].y = parseFloat(v);
            if (c === 10) ctl.push(P(parseFloat(v), 0)); else if (c === 20 && ctl.length) ctl[ctl.length - 1].y = parseFloat(v);
          }
          const pts = (fit.length >= 2 ? fit : ctl).map(f); if (pts.length >= 2) add({ type: "poly", pts, closed: false }, e, xf); break;
        }
        case "DIMENSION": {
          // Prefer the anonymous block (exact graphics); fall back to an aligned dim.
          const b = blocks[str(e, 2)];
          if (b && depth < 8) emit(b.ents, { ...xf, layer: str(e, 8, "0") }, depth + 1);
          else add({ type: "dim", a: f(P(num(e, 13), num(e, 23))), b: f(P(num(e, 14), num(e, 24))), off: 10 * s, h: 2.5 * s }, e, xf);
          break;
        }
        case "INSERT": {
          const name = str(e, 2); const b = blocks[name];
          // Attribute values follow the insert until SEQEND.
          const atts: RawEnt[] = [];
          if (num(e, 66) === 1) { let j = i + 1; for (; j < list.length && list[j].type !== "SEQEND"; j++) if (list[j].type === "ATTRIB") atts.push(list[j]); if (j < list.length) i = j; }
          if (!b || depth > 8) break;
          const ip = P(num(e, 10), num(e, 20)), sx = num(e, 41, 1), sy = num(e, 42, 1), r = num(e, 50);
          const cols = Math.max(1, num(e, 70, 1)), rows = Math.max(1, num(e, 71, 1)), cs = num(e, 44), rs = num(e, 45);
          // Keep it a real block reference (so it survives save) unless it's being placed through
          // another transform (inside a dimension's graphics), where we fall back to exploding.
          if (xf === ID && defineBlock(name)) {
            const layer = str(e, 8, "0");
            const attribs: Attrib[] = atts.map((a) => {
              a = flipOCS(a); const al = num(a, 72) || num(a, 74);
              const p = al && a.codes.some((c) => c[0] === 11) ? P(num(a, 11), num(a, 21)) : P(num(a, 10), num(a, 20));
              const col = a.codes.find((c) => c[0] === 62); const cc = col ? parseInt(col[1]) : 0;
              return { tag: str(a, 2), value: mtextPlain(str(a, 1)), p, h: num(a, 40, 2.5), rot: norm360(num(a, 50)),
                ...(num(a, 70) & 1 ? { invisible: true } : {}), ...(str(a, 8, layer) !== layer ? { layer: str(a, 8) } : {}), ...(cc && cc !== 256 ? { color: cc } : {}) };
            });
            for (let ci = 0; ci < cols; ci++) for (let ri = 0; ri < rows; ri++) {
              const c = Math.cos(rad(r)), sn = Math.sin(rad(r)), ox = ci * cs, oy = ri * rs;
              add({ type: "insert", name, p: P(ip.x + ox * c - oy * sn, ip.y + ox * sn + oy * c), sx, sy, rot: norm360(r), attribs: ci + ri === 0 ? attribs : [] }, e, xf);
              if (!T.ents) report.inserts++;
            }
            break;
          }
          for (let ci = 0; ci < cols; ci++) for (let ri = 0; ri < rows; ri++) {
            const inner: Xf = {
              f: (p) => { const lx = (p.x - b.base.x) * sx + ci * cs, ly = (p.y - b.base.y) * sy + ri * rs;
                const c = Math.cos(rad(r)), sn = Math.sin(rad(r)); return f(P(ip.x + lx * c - ly * sn, ip.y + lx * sn + ly * c)); },
              rot: xf.rot + r, scale: s * Math.abs(sx), layer: str(e, 8, "0") === "0" ? xf.layer : str(e, 8, "0"),
            };
            emit(b.ents, inner, depth + 1);
          }
          emit(atts, xf, depth + 1);
          break;
        }
        case "HATCH": {
          const loops = hatchLoops(e).map((l) => l.map(f)); if (!loops.length) { report.skipped.HATCH = (report.skipped.HATCH ?? 0) + 1; break; }
          const solid = num(e, 70) === 1 || /^SOLID$/i.test(str(e, 2));
          add({ type: "hatch", loops, pattern: solid ? "SOLID" : normPattern(str(e, 2, "ANSI31")), scale: (num(e, 41, 1) || 1) * s, angle: norm360(num(e, 52) + xf.rot) }, e, xf); break;
        }
        case "WIPEOUT": case "IMAGE": {
          const ring = imageRing(e).map(f);
          if (ring.length < 3) { report.skipped[e.type] = (report.skipped[e.type] ?? 0) + 1; break; }
          if (e.type === "WIPEOUT") add({ type: "hatch", loops: [ring], pattern: WIPEOUT, scale: 1, angle: 0 }, e, xf);
          else { add({ type: "poly", pts: ring, closed: true }, e, xf); report.imageFrames++; }
          break;
        }
        case "LEADER": {
          const pts: Pt[] = [];
          for (let k = 0; k < e.codes.length; k++) if (e.codes[k][0] === 10) pts.push(f(P(parseFloat(e.codes[k][1]), parseFloat(e.codes.find((c, q) => q > k && c[0] === 20)?.[1] ?? "0"))));
          if (pts.length >= 2) add({ type: "poly", pts, closed: false }, e, xf); break;
        }
        case "ATTDEF": {
          const al = num(e, 72) || num(e, 74);
          const p = al && e.codes.some((c) => c[0] === 11) ? P(num(e, 11), num(e, 21)) : P(num(e, 10), num(e, 20));
          add({ type: "text", p: f(p), h: num(e, 40, 2.5) * s, text: mtextPlain(str(e, 1)), rot: norm360(num(e, 50) + xf.rot),
            att: { tag: str(e, 2), prompt: str(e, 3), ...(num(e, 70) & 1 ? { invisible: true } : {}) } }, e, xf); break;
        }
        case "VIEWPORT": {
          // Layout viewports; id 1 is the sheet itself.
          if (dwg.space === MODEL || num(e, 69) === 1 || num(e, 68) === 0) break;
          const w = num(e, 40), h = num(e, 41); let vh = num(e, 45), view = P(num(e, 12) + num(e, 17), num(e, 22) + num(e, 27));
          if (!(vh > 0)) { const r12 = mview(e); if (r12) { vh = r12.h; view = r12.view; } }
          if (w > 0 && h > 0 && vh > 0) add({ type: "vport", c: f(P(num(e, 10), num(e, 20))), w, h, view, k: h / vh, ...((num(e, 90) & 16384) ? { locked: true } : {}) }, e, xf);
          break;
        }
        case "VERTEX": case "SEQEND": break;
        default: report.skipped[e.type] = (report.skipped[e.type] ?? 0) + 1;
      }
    }
  };

  const pushPoly = (vs: { p: Pt; b: number }[], closed: boolean, raw: RawEnt, xf: Xf) => {
    if (!vs.length) return;
    const pts: Pt[] = [vs[0].p];
    const n = vs.length;
    for (let k = 0; k < n - 1 + (closed ? 1 : 0); k++) pts.push(...bulgePts(vs[k].p, vs[(k + 1) % n].p, vs[k].b));
    if (closed && pts.length > 1) pts.pop();
    add({ type: "poly", pts: pts.map(xf.f), closed }, raw, xf);
  };

  // Linea's hatch outlines and dimension tags are numbered per space: rebuild them after each one.
  const flush = () => { flushTagged(); T.dims.clear(); };

  // Model space, then each paper-space layout on its own tab.
  const all = splitEnts(secs.ENTITIES ?? []);
  const isPaper = (e: RawEnt) => str(e, 67).trim() === "1";
  const model: RawEnt[] = [], paper: RawEnt[] = [];
  for (let i = 0, cur = model; i < all.length; i++) { // VERTEX/SEQEND follow their POLYLINE
    if (!["VERTEX", "SEQEND", "ATTRIB"].includes(all[i].type)) cur = isPaper(all[i]) ? paper : model;
    cur.push(all[i]);
  }
  emit(model, ID, 0); flush();

  const recName: Record<string, string> = {};
  for (const t of tbl) if (t.type === "BLOCK_RECORD") recName[str(t, 5).toUpperCase()] = str(t, 2);
  const layouts = splitEnts(secs.OBJECTS ?? []).filter((o) => o.type === "LAYOUT").map(layoutInfo).filter((l) => l.name && !/^model$/i.test(l.name)).sort((a, b) => a.tab - b.tab);
  const active = layouts.find((l) => /^\*paper_space$/i.test(recName[l.block] ?? ""))?.name ?? layouts[0]?.name ?? "Layout1";
  const sources = new Map<string, RawEnt[]>();
  for (let i = 0, cur: RawEnt[] = []; i < paper.length; i++) {
    if (!["VERTEX", "SEQEND", "ATTRIB"].includes(paper[i].type)) { const n = str(paper[i], 410) || active; if (!sources.has(n)) sources.set(n, []); cur = sources.get(n)!; }
    cur.push(paper[i]);
  }
  for (const l of layouts) { const bn = recName[l.block]; if (bn && /^\*paper_space\d+$/i.test(bn) && blocks[bn]) sources.set(l.name, [...(sources.get(l.name) ?? []), ...blocks[bn].ents]); }
  const meaningful = (list: RawEnt[]) => list.some((e) => !["VERTEX", "SEQEND"].includes(e.type) && !(e.type === "VIEWPORT" && num(e, 69) === 1));
  const order = [...layouts.map((l) => l.name), ...[...sources.keys()].filter((n) => !layouts.some((l) => l.name === n))];
  for (const name of order) {
    const list = sources.get(name); if (!list || !meaningful(list)) continue;
    const info = layouts.find((l) => l.name === name) ?? sheetFromLimits(hdr, list);
    const L = dwg.addLayout({ name, paper: info.paper, w: info.w, h: info.h, ox: info.ox, oy: info.oy, ...(info.pu !== 1 ? { pu: info.pu } : {}) });
    dwg.setSpace(L.name); const before = report.imported;
    emit(list, ID, 0); flush(); dwg.setSpace(MODEL);
    report.paperSpace += report.imported - before; report.layouts++;
  }
  return report;
}

/** Lineweight from group 370: mm, -3 for Default, undefined for ByLayer/ByBlock. */
function lwOf(e: RawEnt): number | undefined {
  const p = e.codes.find((c) => c[0] === 370); if (!p) return undefined;
  const v = parseInt(p[1]); return v >= 0 ? nearestLw(v / 100) : v === -3 ? -3 : undefined;
}

interface LayoutInfo { name: string; tab: number; block: string; paper: string; w: number; h: number; ox: number; oy: number; pu: number }
/** Sheet size and origin from a LAYOUT object's plot settings. */
function layoutInfo(o: RawEnt): LayoutInfo {
  const k = o.codes.findIndex((c) => c[0] === 100 && c[1] === "AcDbLayout");
  const ps: RawEnt = { type: "", codes: k >= 0 ? o.codes.slice(0, k) : o.codes }, lay: RawEnt = { type: "", codes: k >= 0 ? o.codes.slice(k) : [] };
  // mm per paper-space unit: the paper unit (72) times the plot scale. A sheet set up "1 mm = 0.25 units"
  // (142/143, or 147 when a standard scale is ticked) has paper space drawn 4x smaller than the sheet.
  const flags = num(ps, 70), ratio = flags & 16 ? num(ps, 147, 1) : num(ps, 142, 1) / (num(ps, 143, 1) || 1);
  const pu = (num(ps, 72, 1) === 0 ? 25.4 : 1) * (ratio > 0 && isFinite(ratio) ? ratio : 1), rot = num(ps, 73) % 2;
  let wmm = num(ps, 44), hmm = num(ps, 45); if (rot) [wmm, hmm] = [hmm, wmm];
  const [ml, mb, mr, mt] = [40, 41, 42, 43].map((c) => num(ps, c)), ox0 = num(ps, 46), oy0 = num(ps, 47);
  if (!(wmm > 0 && hmm > 0)) { const lim = [num(lay, 10), num(lay, 20), num(lay, 11), num(lay, 21)]; wmm = (lim[2] - lim[0]) * pu || 420; hmm = (lim[3] - lim[1]) * pu || 297; }
  const w = wmm / pu, h = hmm / pu;
  // Paper (0,0) sits at the margin plus the plot offset, unless the sheet plots a window or the
  // extents (74 = 4, or 0/1): then that area is what lands on the sheet, centred when flag 4 says so.
  let ox = (-(rot ? mb : ml) - ox0) / pu, oy = (-(rot ? mr : mb) - oy0) / pu;
  const type = num(ps, 74, 5);
  const area = type === 4 ? [num(ps, 48), num(ps, 49), num(ps, 140), num(ps, 141)] : type <= 1 ? [num(lay, 14), num(lay, 24), num(lay, 15), num(lay, 25)] : null;
  if (area && area.every((v) => Math.abs(v) < 1e19) && area[0] !== area[2] && area[1] !== area[3]) {
    const [x0, y0, x1, y1] = [Math.min(area[0], area[2]), Math.min(area[1], area[3]), Math.max(area[0], area[2]), Math.max(area[1], area[3])];
    if (flags & 4) { ox = (x0 + x1) / 2 - w / 2; oy = (y0 + y1) / 2 - h / 2; } else { ox += x0; oy += y0; }
  }
  return { name: str(lay, 1), tab: num(lay, 71), block: str(lay, 330).toUpperCase(), paper: paperFor(wmm, hmm), w, h, ox, oy, pu };
}
/** R12 and other files without LAYOUT objects: the paper limits, else the size of what's drawn. */
function sheetFromLimits(hdr: Pair[], list: RawEnt[]): LayoutInfo {
  const hv = (name: string) => { const i = hdr.findIndex((p) => p[0] === 9 && p[1] === name); return i < 0 ? null : [parseFloat(hdr[i + 1]?.[1]), parseFloat(hdr[i + 2]?.[1])]; };
  const a = hv("$PLIMMIN"), b = hv("$PLIMMAX");
  if (a && b && b[0] - a[0] > 1 && b[1] - a[1] > 1) return { name: "", tab: 0, block: "", paper: paperFor(b[0] - a[0], b[1] - a[1]), w: b[0] - a[0], h: b[1] - a[1], ox: a[0], oy: a[1], pu: 1 };
  const xs: number[] = [], ys: number[] = [];
  for (const e of list) for (let i = 0; i < e.codes.length; i++) { const c = e.codes[i][0]; if (c >= 10 && c <= 18) xs.push(parseFloat(e.codes[i][1])); if (c >= 20 && c <= 28) ys.push(parseFloat(e.codes[i][1])); }
  const x0 = Math.min(0, ...xs), y0 = Math.min(0, ...ys), w = Math.max(420, Math.max(...xs, 0) - x0), h = Math.max(297, Math.max(...ys, 0) - y0);
  return { name: "", tab: 0, block: "", paper: paperFor(w, h), w, h, ox: x0, oy: y0, pu: 1 };
}
/** View height and centre of an R12 viewport (ACAD "MVIEW" extended data). */
function mview(e: RawEnt): { h: number; view: Pt } | null {
  const i = e.codes.findIndex((c) => c[0] === 1000 && c[1] === "MVIEW"); if (i < 0) return null;
  const reals = e.codes.slice(i).filter((c) => c[0] === 1040).map((c) => parseFloat(c[1]));
  const t = e.codes.slice(i).find((c) => c[0] === 1010), ty = e.codes.slice(i).find((c) => c[0] === 1020);
  return reals.length >= 4 ? { h: reals[1], view: P(reals[2] + (t ? parseFloat(t[1]) : 0), reals[3] + (ty ? parseFloat(ty[1]) : 0)) } : null;
}

// ---------------- writer (R12) ----------------
const UNITS: Record<string, number> = { in: 1, ft: 2, mm: 4, cm: 5, m: 6 };
const f6 = (n: number) => (Math.round(n * 1e6) / 1e6).toString();

/** Linetypes the drawing uses or has loaded, standard definitions filled in for any that are missing. */
export function usedLinetypes(dwg: Drawing): LtDef[] {
  const out = [...dwg.linetypes];
  const names = new Set([...dwg.layers.map((l) => l.lt), ...dwg.allEntities().map((e) => e.lt), dwg.celtype]);
  for (const n of names) if (n && !isContinuous(n) && !out.some((l) => l.name.toUpperCase() === n.toUpperCase()))
    out.push(standardLinetype(n, dwg.units) ?? { name: n, desc: n, pat: [] });
  return out;
}
const lw100 = (lw: number) => (lw < 0 ? -3 : Math.round(lw * 100));

/**
 * DXF R12 (AC1009): opens in every CAD program. Writes model space; layouts and lineweights need
 * DXF 2000 (writeDXF2000). `r2000` adds lineweight and linetype-scale codes for that writer, and
 * `ents` writes a different list of objects (one paper space).
 */
export function writeDXF(dwg: Drawing, opts: { r2000?: boolean; ents?: Entity[] } = {}): string {
  useBlocks(dwg);
  const o: string[] = [];
  const w = (c: number, v: string | number) => o.push(String(c).padStart(3, " "), String(v));
  const props = (e: Entity) => {
    if (e.lt) w(6, isContinuous(e.lt) ? "CONTINUOUS" : e.lt);
    if (e.color != null) w(62, e.color);
    if (opts.r2000) { if (e.lw !== undefined) w(370, lw100(e.lw)); if (e.lts) w(48, f6(e.lts)); }
  };
  const ent = (type: string, e: Entity) => { w(0, type); w(8, e.layer); props(e); };
  const xy = (p: Pt, k = 0) => { w(10 + k, f6(p.x)); w(20 + k, f6(p.y)); w(30 + k, 0); };
  const txt = (p: Pt, h: number, s: string, rot: number, e: Entity) => {
    ent("TEXT", e); xy(p); w(40, f6(h)); w(1, s.replace(/\n/g, " ")); if (rot) w(50, f6(rot));
  };

  w(0, "SECTION"); w(2, "HEADER");
  w(9, "$ACADVER"); w(1, "AC1009");
  w(9, "$INSUNITS"); w(70, UNITS[dwg.units] ?? 4);
  w(9, "$LTSCALE"); w(40, f6(dwg.ltscale));
  w(0, "ENDSEC");
  w(0, "SECTION"); w(2, "TABLES");
  const lts = usedLinetypes(dwg);
  w(0, "TABLE"); w(2, "LTYPE"); w(70, lts.length + 1); w(0, "LTYPE"); w(2, "CONTINUOUS"); w(70, 0); w(3, "Solid line"); w(72, 65); w(73, 0); w(40, 0);
  for (const l of lts) { w(0, "LTYPE"); w(2, l.name); w(70, 0); w(3, l.desc); w(72, 65); w(73, l.pat.length); w(40, f6(l.pat.reduce((t, v) => t + Math.abs(v), 0))); for (const v of l.pat) w(49, f6(v)); }
  w(0, "ENDTAB");
  w(0, "TABLE"); w(2, "LAYER"); w(70, dwg.layers.length);
  for (const l of dwg.layers) { w(0, "LAYER"); w(2, l.name); w(70, 0); w(62, l.visible ? l.color : -l.color); w(6, l.lt && !isContinuous(l.lt) ? l.lt : "CONTINUOUS"); }
  w(0, "ENDTAB");
  w(0, "TABLE"); w(2, "APPID"); w(70, 1); w(0, "APPID"); w(2, "LINEA"); w(70, 0); w(0, "ENDTAB");
  w(0, "TABLE"); w(2, "STYLE"); w(70, 1); w(0, "STYLE"); w(2, "STANDARD"); w(70, 0); w(40, 0); w(41, 1); w(50, 0); w(71, 0); w(42, 2.5); w(3, "txt"); w(4, ""); w(0, "ENDTAB");
  w(0, "ENDSEC");
  let hatchNo = 0, dimNo = 0;
  const xd = (...vals: (string | number)[]) => { w(1001, "LINEA"); for (const v of vals) typeof v === "number" ? w(1040, f6(v)) : w(1000, v); };
  const writeEnt = (e: Entity) => {
    switch (e.type) {
      case "insert": {
        ent("INSERT", e); if (e.attribs.length) w(66, 1); w(2, e.name); xy(e.p);
        if (e.sx !== 1) w(41, f6(e.sx)); if (e.sy !== 1) w(42, f6(e.sy)); if (e.rot) w(50, f6(e.rot));
        if (!e.attribs.length) break;
        for (const a of e.attribs) {
          w(0, "ATTRIB"); w(8, a.layer ?? e.layer); if (a.color != null) w(62, a.color); xy(a.p); w(40, f6(a.h)); w(1, a.value.replace(/\n/g, " ")); w(2, a.tag); w(70, a.invisible ? 1 : 0); if (a.rot) w(50, f6(a.rot));
        }
        w(0, "SEQEND"); w(8, e.layer); break;
      }
      case "mesh": {
        const edges = e.f.filter((fc) => fc.length === 2), faces = e.f.filter((fc) => fc.length >= 3);
        const xyz = (q: [number, number, number], k = 0) => { w(10 + k, f6(q[0])); w(20 + k, f6(q[1])); w(30 + k, f6(q[2])); };
        const chain = !faces.length && edges.length > 1 && edges.every((ed, i) => i === 0 || ed[0] === edges[i - 1][1]);
        if (chain) {
          // one connected wire: R12 3D polyline, so it reloads as one object
          const closed = edges[edges.length - 1][1] === edges[0][0], idx = [edges[0][0], ...edges.map((ed) => ed[1])];
          if (closed) idx.pop();
          ent("POLYLINE", e); w(66, 1); w(10, 0); w(20, 0); w(30, 0); w(70, 8 | (closed ? 1 : 0));
          for (const i of idx) { w(0, "VERTEX"); w(8, e.layer); xyz(e.v[i]); w(70, 32); }
          w(0, "SEQEND"); w(8, e.layer);
        } else for (const [a, b] of edges) { ent("LINE", e); xyz(e.v[a]); xyz(e.v[b], 1); }
        if (faces.length) {
          // R12 polyface mesh; faces over 4 sides become fans with hidden inner edges.
          const quads: number[][] = [];
          for (const fc of faces) {
            if (fc.length <= 4) { quads.push(fc.map((x) => x + 1)); continue; }
            for (let k = 1; k < fc.length - 1; k++) {
              const t = [fc[0] + 1, fc[k] + 1, fc[k + 1] + 1];
              if (k > 1) t[0] = -t[0]; if (k < fc.length - 2) t[2] = -t[2]; // hide fan diagonals
              quads.push(t);
            }
          }
          ent("POLYLINE", e); w(66, 1); w(10, 0); w(20, 0); w(30, 0); w(70, 64); w(71, e.v.length); w(72, quads.length);
          for (const q of e.v) { w(0, "VERTEX"); w(8, e.layer); xyz(q); w(70, 192); }
          for (const q of quads) { w(0, "VERTEX"); w(8, e.layer); w(10, 0); w(20, 0); w(30, 0); w(70, 128); q.forEach((x, k) => w(71 + k, x)); }
          w(0, "SEQEND"); w(8, e.layer);
        }
        break;
      }
      case "hatch": {
        // R12 has no HATCH entity: write each outline as a tagged polyline (so Linea rebuilds the hatch)
        // and the fill as tagged SOLIDs or LINEs (so every other CAD program shows it).
        const key = `H${++hatchNo}`;
        for (const ring of e.loops) {
          ent("POLYLINE", e); w(66, 1); w(10, 0); w(20, 0); w(30, 0); w(70, 1); xd("HATCH", key, e.pattern, e.scale, e.angle);
          for (const p of ring) { w(0, "VERTEX"); w(8, e.layer); xy(p); }
          w(0, "SEQEND"); w(8, e.layer);
        }
        if (isWipeout(e)) break;
        if (normPattern(e.pattern) === "SOLID" || e.pattern.toUpperCase() === "SOLID") {
          for (const t of solidTrapezoids(e.loops)) { ent("SOLID", e); xy(t[0]); xy(t[1], 1); xy(t[3], 2); xy(t[2], 3); xd("FILL"); }
        } else for (const [a, b] of patternSegments(e)) { ent("LINE", e); xy(a); xy(b, 1); xd("FILL"); }
        break;
      }
      case "line": ent("LINE", e); xy(e.a); xy(e.b, 1); break;
      case "circle": ent("CIRCLE", e); xy(e.c); w(40, f6(e.r)); break;
      case "arc": ent("ARC", e); xy(e.c); w(40, f6(e.r)); w(50, f6(e.start)); w(51, f6(e.end)); break;
      case "point": ent("POINT", e); xy(e.p); break;
      case "poly":
        ent("POLYLINE", e); w(66, 1); w(10, 0); w(20, 0); w(30, 0); w(70, e.closed ? 1 : 0);
        for (const p of e.pts) { w(0, "VERTEX"); w(8, e.layer); xy(p); }
        w(0, "SEQEND"); w(8, e.layer); break;
      case "text":
        if (e.att) { ent("ATTDEF", e); xy(e.p); w(40, f6(e.h)); w(1, e.text.replace(/\n/g, " ")); w(3, e.att.prompt || e.att.tag); w(2, e.att.tag); w(70, e.att.invisible ? 1 : 0); if (e.rot) w(50, f6(e.rot)); }
        else txt(e.p, e.h, e.text, e.rot, e);
        break;
      case "dim": {
        // Written exploded (lines + text) so every reader shows it identically.
        // Each piece carries the dimension's definition so Linea rebuilds an editable dimension on reopen.
        const g = dimGeom(e); const ext = e.h * 0.6; const dk = `D${++dimNo}`;
        const tag = () => xd("DIM", dk, e.a.x, e.a.y, e.b.x, e.b.y, e.off, e.h);
        const seg = (a: Pt, b: Pt) => { ent("LINE", e); xy(a); xy(b, 1); tag(); };
        const sgn = Math.sign(e.off) || 1;
        seg(e.a, P(g.d1.x + g.nx * ext * sgn, g.d1.y + g.ny * ext * sgn));
        seg(e.b, P(g.d2.x + g.nx * ext * sgn, g.d2.y + g.ny * ext * sgn));
        seg(g.d1, g.d2);
        const t = e.h * 0.5;
        for (const [p, dir] of [[g.d1, 1], [g.d2, -1]] as [Pt, number][]) {
          const a = rad(g.ang) + (dir > 0 ? 0 : Math.PI);
          seg(polar(p, t * 2.4, deg(a + 0.35)), p); seg(polar(p, t * 2.4, deg(a - 0.35)), p);
        }
        const label = fmtLen(g.len);
        const tp = P(g.textPos.x - Math.cos(rad(g.textAng)) * label.length * e.h * 0.3, g.textPos.y - Math.sin(rad(g.textAng)) * label.length * e.h * 0.3);
        txt(tp, e.h, label, norm360(g.textAng), e); tag(); break;
      }
    }
  };
  // Block definitions, dependencies first (some readers want a block defined before it's used).
  const blockNames = Object.keys(dwg.blocks); const done = new Set<string>(); const order: BlockDef[] = [];
  const visit = (n: string, path: Set<string>) => {
    const b = dwg.blocks[n]; if (!b || done.has(n) || path.has(n)) return; path.add(n);
    for (const x of b.ents) if (x.type === "insert") visit(x.name, path);
    path.delete(n); done.add(n); order.push(b);
  };
  blockNames.forEach((n) => visit(n, new Set()));
  w(0, "SECTION"); w(2, "BLOCKS");
  for (const b of order) {
    const hasAtt = b.ents.some((x) => x.type === "text" && x.att);
    w(0, "BLOCK"); w(8, "0"); w(2, b.name); w(70, (b.anon ? 1 : 0) | (hasAtt ? 2 : 0)); xy(b.base); w(3, b.name);
    for (const x of b.ents) writeEnt(x);
    w(0, "ENDBLK"); w(8, "0");
  }
  w(0, "ENDSEC");
  w(0, "SECTION"); w(2, "ENTITIES");
  for (const e of opts.ents ?? dwg.modelEntities()) writeEnt(e);
  w(0, "ENDSEC"); w(0, "EOF");
  return o.join("\n") + "\n";
}

export const fmtLen = (n: number) => (Math.round(n * 100) / 100).toString();
